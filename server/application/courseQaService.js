// ========== 在线课程随堂弹点作业与课后问答应用服务（2026-12-13） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §9.1–§9.4。
// 职责（application 层，0 SQL / 0 网络）：
// 1) 随堂弹点作业读取（服务端锁定盲盒卷，绝不下发未分配卷防剧透）与单题保存/同步汇总进既有作业草稿
// 2) 课后提问列表/发布/回复（讲师与本人追问）/讲师精选置顶与隐藏，同事务联动站内铃铛通知
'use strict';

const { pool } = require('../db');
const txControl = require('../repositories/transactionControl');
const courseRepo = require('../repositories/courseRepository');
const qaRepo = require('../repositories/courseQaRepository');
const marketYieldRepo = require('../repositories/marketYieldRepository');
const attachmentService = require('./courseAttachmentService');
const notificationService = require('../services/notificationService');
const rules = require('../domain/courseRules');

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const result = await fn(client);
    await txControl.commit(client);
    return result;
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function createError(status, message, code, extra) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function parsePositiveId(raw, label) {
  const s = String(raw == null ? '' : raw).trim();
  if (!/^\d{1,18}$/.test(s) || BigInt(s) <= 0n) {
    throw createError(404, `${label || '资源'}不存在`);
  }
  return s;
}

async function requireWatchableLesson(actor, rawCourseId, rawLessonId, client) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId, client);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId, client);
  if (!lesson) throw createError(404, '课时不存在');
  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId, client);
  if (!rules.canWatchLesson(actor, course, lesson, ctx)) {
    throw createError(403, '当前账号无权访问该课时内容', 'lesson_access_denied');
  }
  const canManage = rules.canManageCourse(actor, course, ctx.staffRole);
  const canGrade = rules.canGradeCourse(actor, course, ctx.staffRole);
  return { courseId, lessonId, course, lesson, ctx, canManage, canGrade };
}

async function resolveExerciseLiveData(exercises, client) {
  const needCn10y = (exercises || []).some(
    (ex) => ex && Array.isArray(ex.liveMetrics) && ex.liveMetrics.includes('cn10y_bond_yield')
  );
  if (!needCn10y) return {};
  try {
    const row = await marketYieldRepo.readLatestChinaTenYearYield(client);
    if (!row || !Number.isFinite(Number(row.yield_pct)) || Number(row.yield_pct) <= 0) return {};
    const pct = Number(row.yield_pct);
    const impliedPe = (100 / pct).toFixed(1);
    const day = String(row.trade_date || '').slice(0, 10);
    return {
      cn10y_bond_yield: {
        key: 'cn10y_bond_yield',
        label: '本站最新中国 10 年期国债收益率',
        value: `${pct.toFixed(3)}%`,
        subtext: `折合市盈率约 ${impliedPe} 倍${day ? ` · 截至 ${day}` : ''}`,
      },
    };
  } catch (_) {
    return {};
  }
}

function attachLiveData(item, liveMap) {
  if (!item || !Array.isArray(item.liveMetrics) || !item.liveMetrics.length) return item;
  const list = item.liveMetrics.map((k) => liveMap[k]).filter(Boolean);
  if (list.length) item.liveData = list;
  return item;
}

// ---------- 1. 随堂弹点作业（含盲盒卷防剧透 + 汇总入主作业单） ----------

async function getLessonExercises(actor, rawCourseId, rawLessonId) {
  const { courseId, lessonId, lesson } = await requireWatchableLesson(actor, rawCourseId, rawLessonId);
  const sub = rules.actorSubjectId(actor);
  const rawList = Array.isArray(lesson.inline_exercises_json) ? lesson.inline_exercises_json : [];
  if (!rawList.length) {
    return { courseId, lessonId, items: [], completedCount: 0, totalCount: 0 };
  }

  const existingDrafts = sub ? await qaRepo.listExerciseDrafts(lessonId, sub) : [];
  const draftById = new Map(existingDrafts.map((d) => [d.exercise_id, d]));

  const liveMap = await resolveExerciseLiveData(rawList);
  const projected = [];
  for (let i = 0; i < rawList.length; i++) {
    const ex = rawList[i];
    if (!ex || !ex.id) continue;
    let draft = draftById.get(ex.id) || null;
    let assignedKey = (draft && draft.assigned_variant_key) || '';

    if (ex.type === 'dice_game' && Array.isArray(ex.variants) && ex.variants.length && !assignedKey) {
      assignedKey = rules.assignDeterministicVariantKey(sub || 'anon', lessonId, ex.id, ex.variants);
      if (sub) {
        draft = await qaRepo.ensureExerciseVariantLock(lessonId, sub, ex.id, assignedKey);
        if (draft) {
          assignedKey = draft.assigned_variant_key || assignedKey;
          draftById.set(ex.id, draft);
        }
      }
    }
    const item = attachLiveData(rules.projectExerciseForStudent(ex, assignedKey, draft), liveMap);
    if (item) projected.push(item);
  }

  const completedCount = projected.filter((p) => p.submitted).length;
  return {
    courseId,
    lessonId,
    items: projected,
    completedCount,
    totalCount: projected.length,
  };
}

async function saveLessonExerciseAnswer(actor, rawCourseId, rawLessonId, rawExerciseId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录再保存随堂练习');
  const exerciseId = String(rawExerciseId || '').trim();
  if (!exerciseId || exerciseId.length > 80) {
    throw createError(400, '随堂练习标识无效', 'invalid_exercise_id');
  }

  return withTx(async (client) => {
    const { courseId, lessonId, course, lesson, ctx } = await requireWatchableLesson(actor, rawCourseId, rawLessonId, client);
    const rawList = Array.isArray(lesson.inline_exercises_json) ? lesson.inline_exercises_json : [];
    const ex = rawList.find((item) => item && String(item.id) === exerciseId);
    if (!ex) throw createError(404, '随堂练习不存在');

    const draftsBefore = await qaRepo.listExerciseDrafts(lessonId, sub, client);
    const draftMap = new Map(draftsBefore.map((d) => [d.exercise_id, d]));
    const prev = draftMap.get(exerciseId) || null;
    let assignedKey = (prev && prev.assigned_variant_key) || '';
    if (ex.type === 'dice_game' && Array.isArray(ex.variants) && ex.variants.length && !assignedKey) {
      assignedKey = rules.assignDeterministicVariantKey(sub, lessonId, exerciseId, ex.variants);
    }

    const answerPayload = (body && body.answer && typeof body.answer === 'object') ? body.answer : {};
    const saved = await qaRepo.upsertExerciseAnswer(lessonId, sub, exerciseId, {
      assignedVariantKey: assignedKey,
      answerJson: answerPayload,
      submitted: body && body.submitted !== false,
    }, client);
    draftMap.set(exerciseId, saved);

    let syncedHomework = null;
    if (body && body.syncToHomeworkDraft) {
      const existingHw = await courseRepo.findHomeworkByLessonAndStudent(lessonId, sub, client);
      if (rules.canSubmitLessonHomework(actor, course, lesson, existingHw, ctx)) {
        const compiledMd = rules.formatInlineExercisesToHomeworkMarkdown(rawList, draftMap);
        if (existingHw) {
          if (existingHw.status === 'draft' || existingHw.status === 'needs_revision') {
            syncedHomework = await courseRepo.updateHomeworkStudentDraft(existingHw.id, {
              draftMarkdown: compiledMd,
              studentOptOutPeerShare: existingHw.student_opt_out_peer_share,
            }, client);
          }
        } else {
          syncedHomework = await courseRepo.createHomeworkRow({
            courseId,
            lessonId,
            courseTitleSnapshot: course.title,
            lessonTitleSnapshot: lesson.title,
            assignmentPromptSnapshot: lesson.assignment_prompt_md || '',
            studentSubjectId: sub,
            studentUsername: actor.username || '',
            draftMarkdown: compiledMd,
            studentOptOutPeerShare: false,
          }, client);
        }
        if (syncedHomework) {
          await attachmentService.syncMutableMarkdownRefs(client, {
            actor,
            markdown: compiledMd,
            refKind: 'student_draft',
            refId: syncedHomework.id,
            courseId,
            lessonId,
            homeworkId: syncedHomework.id,
          });
        }
      }
    }
    const liveMap = await resolveExerciseLiveData([ex], client);
    const projected = attachLiveData(rules.projectExerciseForStudent(ex, saved.assigned_variant_key || assignedKey, saved), liveMap);
    return {
      exercise: projected,
      compiledHomeworkMarkdown: rules.formatInlineExercisesToHomeworkMarkdown(rawList, draftMap),
      syncedHomeworkId: syncedHomework ? syncedHomework.id : null,
      syncedStudentRevision: syncedHomework ? Number(syncedHomework.student_revision) : null,
    };
  });
}

// ---------- 2. 课后提问与讲师答疑 ----------

async function listLessonQuestions(actor, rawCourseId, rawLessonId, query) {
  const { courseId, lessonId, canManage, canGrade } = await requireWatchableLesson(actor, rawCourseId, rawLessonId);
  const rawFilter = String((query && query.filter) || 'all').trim();
  const filter = ['all', 'pending', 'answered'].includes(rawFilter) ? rawFilter : 'all';

  const [questions, counts] = await Promise.all([
    qaRepo.listQuestionsByLesson(courseId, lessonId, { filter, limit: query && query.limit }),
    qaRepo.countQuestionsByLesson(courseId, lessonId),
  ]);
  const qIds = questions.map((q) => q.id);
  const replies = await qaRepo.listRepliesByQuestionIds(qIds);
  const repliesByQ = new Map();
  for (const r of replies) {
    if (!repliesByQ.has(r.question_id)) repliesByQ.set(r.question_id, []);
    repliesByQ.get(r.question_id).push({
      id: r.id,
      questionId: r.question_id,
      authorDisplayName: r.is_teacher ? (r.author_display_name || '讲师') : rules.maskDisplayName(r.author_display_name || r.author_username),
      isTeacher: Boolean(r.is_teacher),
      bodyText: r.body_text,
      createdAt: r.created_at,
    });
  }

  const viewerSub = rules.actorSubjectId(actor);
  const items = questions.map((q) => {
    const isMine = viewerSub && String(q.author_subject_id).toLowerCase() === viewerSub;
    return {
      id: q.id,
      courseId: q.course_id,
      lessonId: q.lesson_id,
      authorDisplayName: isMine ? (q.author_display_name || '我') : rules.maskDisplayName(q.author_display_name || q.author_username),
      isMine,
      bodyText: q.body_text,
      anchorSec: q.anchor_sec === null ? null : Number(q.anchor_sec),
      anchorSlideIndex: q.anchor_slide_index === null ? null : Number(q.anchor_slide_index),
      isPinned: Boolean(q.is_pinned),
      hasTeacherReply: Boolean(q.has_teacher_reply),
      createdAt: q.created_at,
      replies: repliesByQ.get(q.id) || [],
    };
  });

  return {
    courseId,
    lessonId,
    filter,
    counts,
    canAnswerAsTeacher: canManage || canGrade,
    canModerate: canManage || canGrade,
    items,
  };
}

async function createLessonQuestion(actor, rawCourseId, rawLessonId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录后再提问');
  const text = String((body && body.bodyText) || '').trim();
  if (!text || text.length > 2000) {
    throw createError(400, '提问内容不能为空且不能超过 2000 字', 'invalid_question_body');
  }
  let anchorSec = null;
  if (body && body.anchorSec !== undefined && body.anchorSec !== null && body.anchorSec !== '') {
    const n = Math.floor(Number(body.anchorSec));
    if (!Number.isFinite(n) || n < 0 || n > 86400) throw createError(400, '关联播放秒数无效', 'invalid_param');
    anchorSec = n;
  }
  let anchorSlideIndex = null;
  if (body && body.anchorSlideIndex !== undefined && body.anchorSlideIndex !== null && body.anchorSlideIndex !== '') {
    const n = Math.floor(Number(body.anchorSlideIndex));
    if (!Number.isFinite(n) || n < 1 || n > 500) throw createError(400, '关联 PPT 页码无效', 'invalid_param');
    anchorSlideIndex = n;
  }

  return withTx(async (client) => {
    const { courseId, lessonId, course, lesson } = await requireWatchableLesson(actor, rawCourseId, rawLessonId, client);
    const created = await qaRepo.insertQuestion({
      courseId,
      lessonId,
      authorSubjectId: sub,
      authorUsername: actor.username || '',
      bodyText: text,
      anchorSec,
      anchorSlideIndex,
    }, client);

    const recipients = await courseRepo.listNotifiableGradersForCourse(courseId, client);
    await notificationService.createCourseQuestionNotices(client, {
      questionId: created.id,
      courseId,
      lessonId,
      courseTitle: course.title,
      lessonTitle: lesson.title,
      authorSubjectId: sub,
      authorLabel: actor.nickname || actor.username || '学员',
      questionText: text,
      recipients,
    });

    return {
      id: created.id,
      courseId: created.course_id,
      lessonId: created.lesson_id,
      bodyText: created.body_text,
      anchorSec: created.anchor_sec === null ? null : Number(created.anchor_sec),
      anchorSlideIndex: created.anchor_slide_index === null ? null : Number(created.anchor_slide_index),
      isPinned: false,
      hasTeacherReply: false,
      createdAt: created.created_at,
      replies: [],
    };
  });
}

async function replyLessonQuestion(actor, rawCourseId, rawLessonId, rawQuestionId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录后再回复');
  const questionId = parsePositiveId(rawQuestionId, '提问');
  const text = String((body && body.bodyText) || '').trim();
  if (!text || text.length > 4000) {
    throw createError(400, '回复内容不能为空且不能超过 4000 字', 'invalid_reply_body');
  }

  return withTx(async (client) => {
    const { courseId, lessonId, course, lesson, canManage, canGrade } = await requireWatchableLesson(actor, rawCourseId, rawLessonId, client);
    const question = await qaRepo.findQuestionInLesson(courseId, lessonId, questionId, client);
    if (!question || question.status !== 'active') {
      throw createError(404, '提问不存在或已隐藏');
    }

    const isTeacher = canManage || canGrade;
    const isAuthor = String(question.author_subject_id).toLowerCase() === sub;
    if (!isTeacher && !isAuthor) {
      throw createError(403, '仅讲师/助教或提问者本人可回复该问题', 'reply_forbidden');
    }

    const reply = await qaRepo.insertQuestionReply({
      questionId,
      authorSubjectId: sub,
      authorUsername: actor.username || '',
      isTeacher,
      bodyText: text,
    }, client);

    if (isTeacher) {
      await qaRepo.markQuestionTeacherReplied(questionId, client);
      await notificationService.createCourseQuestionReplyNotice(client, {
        questionId,
        replyId: reply.id,
        courseId,
        lessonId,
        courseTitle: course.title,
        lessonTitle: lesson.title,
        replierSubjectId: sub,
        isTeacher: true,
        replyText: text,
        studentAccount: {
          subjectId: question.author_subject_id,
          username: question.author_username,
          status: question.author_status || 'active',
          identity: question.author_identity || '',
        },
      });
    } else {
      // 学员追问时通知本课工作人员
      const recipients = await courseRepo.listNotifiableGradersForCourse(courseId, client);
      await notificationService.createCourseQuestionNotices(client, {
        questionId,
        courseId,
        lessonId,
        courseTitle: course.title,
        lessonTitle: lesson.title,
        authorSubjectId: sub,
        authorLabel: actor.nickname || actor.username || '学员',
        questionText: '[追问] ' + text,
        recipients,
      });
    }

    return {
      id: reply.id,
      questionId: reply.question_id,
      isTeacher: Boolean(reply.is_teacher),
      bodyText: reply.body_text,
      createdAt: reply.created_at,
    };
  });
}

async function moderateLessonQuestion(actor, rawCourseId, rawLessonId, rawQuestionId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const questionId = parsePositiveId(rawQuestionId, '提问');

  return withTx(async (client) => {
    const course = await courseRepo.findCourseById(courseId, client);
    if (!course) throw createError(404, '课程不存在');
    const sub = rules.actorSubjectId(actor);
    const staffRole = await courseRepo.getCourseStaffRole(courseId, sub, client);
    if (!rules.canManageCourse(actor, course, staffRole) && !rules.canGradeCourse(actor, course, staffRole)) {
      throw createError(403, '仅本课讲师、助教或管理员可管理课后问答', 'course_qa_moderate_denied');
    }

    const question = await qaRepo.findQuestionInLesson(courseId, lessonId, questionId, client);
    if (!question) throw createError(404, '提问不存在');

    const patch = {};
    if (body && body.isPinned !== undefined) patch.isPinned = Boolean(body.isPinned);
    if (body && body.status !== undefined) {
      if (!['active', 'hidden'].includes(String(body.status))) {
        throw createError(400, '无效的问答状态', 'invalid_param');
      }
      patch.status = String(body.status);
    }

    const updated = await qaRepo.updateQuestionModeration(courseId, lessonId, questionId, patch, client);
    if (patch.status === 'hidden') {
      await notificationService.invalidateCourseQuestionNotifications(client, questionId, 'question_hidden');
    }
    return {
      id: updated.id,
      isPinned: Boolean(updated.is_pinned),
      status: updated.status,
      hasTeacherReply: Boolean(updated.has_teacher_reply),
    };
  });
}

module.exports = {
  getLessonExercises,
  saveLessonExerciseAnswer,
  listLessonQuestions,
  createLessonQuestion,
  replyLessonQuestion,
  moderateLessonQuestion,
};

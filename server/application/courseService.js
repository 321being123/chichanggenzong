// ========== 在线课程前台应用服务（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §3–§7。
// 职责（application 层，0 SQL / 0 网络）：
// 承载前台课程大厅、课程学习、学习进度、独立本人历史作业回看、作业草稿/单调轮次提交/行锁撤回/自助撤回分享、
// 以及完结同学互看（摘要分流 + 按需详情 + 看答案留痕）。
'use strict';

const db = require('../db');
const { pool } = db;
const COURSES_PUBLIC_CONFIG_KEY = 'courses_public';

async function isCoursesPublicEnabled() {
  return (await db.getConfig(COURSES_PUBLIC_CONFIG_KEY, '0')) === '1';
}
const txControl = require('../repositories/transactionControl');
const courseRepo = require('../repositories/courseRepository');
const caseLinkRepo = require('../repositories/courseLessonCaseRepository');
const attachmentService = require('./courseAttachmentService');
const notificationService = require('../services/notificationService');
const rules = require('../domain/courseRules');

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

function parseNonNegInt(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw createError(400, `${label}格式不正确`, 'invalid_param');
  }
  return n;
}

function parsePositiveInt(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw createError(400, `${label}格式不正确`, 'invalid_param');
  }
  return n;
}

// ---------- 1. 课程大厅与课程详情目录树 ----------

async function listCourses(actor) {
  const rows = await courseRepo.listPublishedCourses();
  const courseIds = rows.map((r) => r.id);
  const sub = rules.actorSubjectId(actor);
  const [accessMap, progressMap] = await Promise.all([
    courseRepo.loadViewerCourseAccessMap(actor, courseIds),
    sub ? courseRepo.listStudentCourseProgressSummary(sub, courseIds) : Promise.resolve(new Map()),
  ]);

  const items = rows.map((c) => {
    const ctx = accessMap.get(c.id) || { staffRole: null, paidMemberActive: false, courseEnrollmentActive: false };
    const prog = progressMap.get(c.id) || null;
    const hasAccess = rules.hasFormalCourseAccess(actor, c, ctx)
      || rules.canManageCourse(actor, c, ctx.staffRole)
      || rules.canGradeCourse(actor, c, ctx.staffRole);
    return {
      id: c.id,
      title: c.title,
      summary: c.summary,
      accessLevel: c.access_level,
      status: c.status,
      showBilibiliLink: c.show_bilibili_link,
      sortOrder: c.sort_order,
      lessonCount: c.lesson_count || 0,
      previewCount: c.preview_count || 0,
      publishedAt: c.published_at,
      hasAccess,
      myProgress: prog ? {
        completedLessons: prog.completed_lessons || 0,
        lastLessonId: prog.last_lesson_id || null,
        pendingHomeworkCount: prog.pending_homework_count || 0,
        passedHomeworkCount: prog.passed_homework_count || 0,
      } : null,
    };
  });

  return { items };
}

async function getCourseDetail(actor, rawCourseId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');

  const accessMap = await courseRepo.loadViewerCourseAccessMap(actor, [courseId]);
  const ctx = accessMap.get(courseId) || { staffRole: null, paidMemberActive: false, courseEnrollmentActive: false };
  const canManage = rules.canManageCourse(actor, course, ctx.staffRole);
  const canGrade = rules.canGradeCourse(actor, course, ctx.staffRole);

  if (course.status !== 'published' && !canManage) {
    throw createError(404, '课程不存在或已下架');
  }

  const sub = rules.actorSubjectId(actor);
  const [chapters, lessons, progressMap, hwMap] = await Promise.all([
    courseRepo.listChaptersByCourse(courseId, canManage),
    courseRepo.listLessonsByCourse(courseId, canManage),
    sub ? courseRepo.listStudentLessonProgress(courseId, sub) : Promise.resolve(new Map()),
    sub ? courseRepo.listStudentHomeworkStatusByCourse(courseId, sub) : Promise.resolve(new Map()),
  ]);

  const lessonsByChapter = new Map();
  for (const l of lessons) {
    const canWatch = rules.canWatchLesson(actor, course, l, ctx);
    const hw = hwMap.get(l.id) || null;
    const prog = progressMap.get(l.id) || null;
    const canSubmit = rules.canSubmitLessonHomework(actor, course, l, hw, ctx);
    const canReadPeers = rules.canReadPeerHomeworks(actor, course, l, ctx);
    const item = {
      id: l.id,
      chapterId: l.chapter_id,
      title: l.title,
      status: l.status,
      isFreePreview: l.is_free_preview,
      hasVideo: !!l.video_bvid || (l.delivery_mode === 'audio_ppt' && !!l.media_pack_key),
      deliveryMode: l.delivery_mode || 'bilibili',
      hasMediaPack: l.delivery_mode === 'audio_ppt' && !!l.media_pack_key,
      videoPage: l.video_page,
      videoDurationLabel: l.video_duration_label || '',
      assignmentMode: l.assignment_mode,
      submissionState: l.submission_state,
      allowRevisionAfterClose: l.allow_revision_after_close,
      peerShareState: l.peer_share_state,
      sortOrder: l.sort_order,
      canWatch,
      canSubmitHomework: canSubmit,
      canReadPeerHomeworks: canReadPeers,
      progressState: prog ? prog.state : 'not_started',
      myHomeworkStatus: hw ? hw.status : null,
      myHomeworkGradeLevel: hw ? hw.grade_level : null,
      myHomeworkId: hw ? hw.homework_id : null,
    };
    if (!lessonsByChapter.has(l.chapter_id)) lessonsByChapter.set(l.chapter_id, []);
    lessonsByChapter.get(l.chapter_id).push(item);
  }

  const chapterTree = chapters.map((ch) => ({
    id: ch.id,
    title: ch.title,
    status: ch.status,
    sortOrder: ch.sort_order,
    lessons: lessonsByChapter.get(ch.id) || [],
  }));

  const hasFormalAccess = rules.hasFormalCourseAccess(actor, course, ctx) || canManage || canGrade;

  return {
    course: {
      id: course.id,
      title: course.title,
      summary: course.summary,
      accessLevel: course.access_level,
      status: course.status,
      showBilibiliLink: course.show_bilibili_link,
      publishedAt: course.published_at,
      hasAccess: hasFormalAccess,
      canManage,
      canGrade,
    },
    chapters: chapterTree,
  };
}

// ---------- 2. 课时详情与学习进度 ----------

async function getLessonDetail(actor, rawCourseId, rawLessonId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');

  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId);
  const sub = rules.actorSubjectId(actor);
  const myHw = sub ? await courseRepo.findHomeworkByLessonAndStudent(lessonId, sub) : null;
  const hasOwnHistory = !!(myHw && Number(myHw.last_allocated_attempt_no) >= 1);

  if (!rules.canWatchLesson(actor, course, lesson, ctx)) {
    throw createError(403, '当前账号无权查看该课时内容', 'lesson_access_denied', {
      accessLevel: course.access_level,
      courseStatus: course.status,
      lessonStatus: lesson.status,
      hasOwnHistoryHomework: hasOwnHistory,
      ownHomeworkId: hasOwnHistory ? myHw.id : null,
    });
  }

  const [progressMap, attempts, rawCaseLinks] = await Promise.all([
    sub ? courseRepo.listStudentLessonProgress(courseId, sub) : Promise.resolve(new Map()),
    myHw ? courseRepo.listAttemptsAndReviewsByHomework(myHw.id) : Promise.resolve([]),
    caseLinkRepo.listCaseLinksByLesson(lessonId),
  ]);
  // Item 26：只返回有权读取的案例摘要；盲测课堂在身份公布前绝不泄露真实标的、加入码、班级名单或教师配置。
  const caseLinks = (rawCaseLinks || []).map(row => {
    if (row.kind === 'security') {
      return {
        id: row.id,
        sortOrder: row.sort_order,
        kind: 'security',
        instrumentId: row.instrument_id,
        canonicalCode: row.canonical_code || null,
        securityName: row.security_name || null,
        market: row.security_market || null,
        asOfDate: row.as_of_date || null,
        label: row.label || row.security_name || row.canonical_code || '证券研究案例',
        actionPath: row.canonical_code ? `/?main=stock-analysis&code=${encodeURIComponent(row.canonical_code)}` : null,
      };
    }
    const isBlindUnrevealed = row.classroom_blind_mode === true && row.classroom_identity_revealed !== true;
    return {
      id: row.id,
      sortOrder: row.sort_order,
      kind: 'classroom',
      classroomId: row.classroom_id,
      title: isBlindUnrevealed ? (row.label || '盲测模拟练习') : (row.classroom_title || row.label || '模拟股市练习'),
      mode: row.classroom_mode || null,
      status: row.classroom_status || null,
      blindMode: row.classroom_blind_mode === true,
      identityRevealed: row.classroom_identity_revealed === true,
      asOfDate: row.as_of_date || null,
      label: row.label || '',
      // 仅导航到既有课堂入口，课程权限不授予课堂成员或教师资格（加入仍需走 POST /api/classroom/:id/join）
      actionPath: row.classroom_id ? `/classroom.html?classroomId=${encodeURIComponent(row.classroom_id)}` : null,
    };
  });
  const prog = progressMap.get(lessonId) || null;
  const canSubmit = rules.canSubmitLessonHomework(actor, course, lesson, myHw, ctx);
  const canReadPeers = rules.canReadPeerHomeworks(actor, course, lesson, ctx);

  const videoObj = lesson.video_bvid
    ? {
        bvid: lesson.video_bvid,
        page: lesson.video_page,
        startSec: lesson.video_start_sec,
        durationLabel: lesson.video_duration_label || '',
        embedUrl: rules.buildBilibiliEmbedUrl({
          bvid: lesson.video_bvid,
          page: lesson.video_page,
          startSec: lesson.video_start_sec,
        }),
        watchUrl: course.show_bilibili_link
          ? rules.buildBilibiliWatchUrl({
              bvid: lesson.video_bvid,
              page: lesson.video_page,
              startSec: lesson.video_start_sec,
            })
          : null,
      }
    : null;

  const canManage = rules.canManageCourse(actor, course, ctx.staffRole);
  const canGrade = rules.canGradeCourse(actor, course, ctx.staffRole);
  let audioPptPack = null;
  if (lesson.delivery_mode === 'audio_ppt' && lesson.media_pack_key) {
    const manifest = lesson.media_manifest_json || {};
    const audio = manifest.audio || {};
    const baseMedia = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/media`;
    const segs = Array.isArray(audio.segments) ? audio.segments : [];
    const slides = Array.isArray(manifest.slides) ? manifest.slides : [];
    const rawExs = Array.isArray(lesson.inline_exercises_json) ? lesson.inline_exercises_json : [];
    audioPptPack = {
      durationSec: Number(audio.durationSec || 0),
      durationLabel: lesson.video_duration_label || rules.formatVideoDuration(audio.durationSec || 0),
      codec: audio.codec || 'audio/mp4; codecs="mp4a.40.2"',
      initUrl: `${baseMedia}/init`,
      playlistUrl: `${baseMedia}/playlist.m3u8`,
      segmentCount: segs.length,
      segments: segs.map((s, idx) => ({
        index: idx,
        url: `${baseMedia}/seg/${idx}`,
        startSec: Number(s.startSec || 0),
        endSec: Number(s.endSec || 0),
        durationSec: Number(s.durationSec || 10),
        bytes: Number(s.bytes || 0),
      })),
      slides: slides.map((s) => ({
        index: Number(s.index),
        startSec: Number(s.startSec || 0),
        endSec: Number(s.endSec || 0),
        title: String(s.title || ''),
        imageUrl: `${baseMedia}/slide/${encodeURIComponent(s.index)}`,
        thumbUrl: `${baseMedia}/thumb/${encodeURIComponent(s.index)}`,
      })),
      transcript: Array.isArray(manifest.transcript) ? manifest.transcript : [],
      handoutAnchors: Array.isArray(manifest.handoutAnchors) ? manifest.handoutAnchors : [],
      exerciseCount: rawExs.length,
    };
  }

  return {
    course: {
      id: course.id,
      title: course.title,
      accessLevel: course.access_level,
      status: course.status,
      showBilibiliLink: course.show_bilibili_link,
    },
    lesson: {
      id: lesson.id,
      courseId: lesson.course_id,
      chapterId: lesson.chapter_id,
      title: lesson.title,
      status: lesson.status,
      isFreePreview: lesson.is_free_preview,
      deliveryMode: lesson.delivery_mode || 'bilibili',
      video: videoObj,
      audioPpt: audioPptPack,
      lectureMarkdown: lesson.lecture_markdown || '',
      assignmentMode: lesson.assignment_mode,
      assignmentPromptMd: lesson.assignment_prompt_md || '',
      submissionState: lesson.submission_state,
      allowRevisionAfterClose: lesson.allow_revision_after_close,
      peerShareState: lesson.peer_share_state,
      caseLinks,
    },
    permissions: {
      canWatch: true,
      canSubmitHomework: canSubmit,
      canReadPeerHomeworks: canReadPeers,
      canManageCourse: canManage,
      canAnswerQuestions: canManage || canGrade,
      hasViewedPeers: ctx.hasViewedPeers === true,
      canManualComplete: lesson.assignment_mode !== 'required',
    },
    progress: {
      state: prog ? prog.state : 'not_started',
      firstViewedAt: prog ? prog.first_viewed_at : null,
      lastViewedAt: prog ? prog.last_viewed_at : null,
      completedAt: prog ? prog.completed_at : null,
    },
    myHomework: myHw
      ? formatOwnHomeworkPayload(myHw, attempts, actor)
      : null,
  };
}

function formatOwnHomeworkPayload(hw, attempts, actor) {
  return {
    id: hw.id,
    courseId: hw.course_id,
    lessonId: hw.lesson_id,
    courseTitle: hw.course_title_snapshot || '',
    lessonTitle: hw.lesson_title_snapshot || '',
    assignmentPromptMd: hw.assignment_prompt_snapshot || '',
    status: hw.status,
    gradeLevel: hw.grade_level,
    lastAllocatedAttemptNo: hw.last_allocated_attempt_no,
    activeAttemptNo: hw.active_attempt_no,
    latestPassedAttemptNo: hw.latest_passed_attempt_no,
    studentOptOutPeerShare: hw.student_opt_out_peer_share,
    teacherHiddenFromPeers: hw.teacher_hidden_from_peers,
    allowSubmitAfterPeerView: hw.allow_submit_after_peer_view,
    draftMarkdown: hw.draft_markdown || '',
    studentRevision: Number(hw.student_revision),
    lastSubmittedAt: hw.last_submitted_at,
    lastGradedAt: hw.last_graded_at,
    maskedAuthorName: rules.maskDisplayName(actor && actor.nickname, hw.student_username),
    attempts: (attempts || []).map((a) => ({
      id: a.id,
      attemptNo: a.attempt_no,
      attemptState: a.attempt_state,
      contentMarkdown: a.content_markdown,
      imageCount: a.image_count,
      submittedAfterPeerView: a.submitted_after_peer_view,
      submittedAt: a.submitted_at,
      withdrawnAt: a.withdrawn_at,
      latestReviewVersion: a.latest_review_version,
      latestReviewResult: a.latest_review_result,
      reviews: (a.reviews || []).map((r) => ({
        id: r.id,
        attemptNo: r.attempt_no,
        versionNo: r.version_no,
        revisionKind: r.revision_kind,
        reviewResult: r.review_result,
        reviewMarkdown: r.review_markdown,
        reviewerName: r.reviewer_nickname || r.reviewer_username,
        createdAt: r.created_at,
      })),
    })),
  };
}

async function markLessonViewed(actor, rawCourseId, rawLessonId) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');
  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId);
  if (!rules.canWatchLesson(actor, course, lesson, ctx)) {
    throw createError(403, '无权查看该课时');
  }
  const prog = await courseRepo.upsertLessonViewed(courseId, lessonId, sub);
  return {
    lessonId: prog.lesson_id,
    state: prog.state,
    firstViewedAt: prog.first_viewed_at,
    lastViewedAt: prog.last_viewed_at,
    completedAt: prog.completed_at,
  };
}

async function toggleLessonComplete(actor, rawCourseId, rawLessonId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');
  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId);
  if (!rules.canWatchLesson(actor, course, lesson, ctx)) {
    throw createError(403, '无权操作该课时进度');
  }
  if (lesson.assignment_mode === 'required') {
    throw createError(409, '本课时设有必做作业，需作业批改通过后自动标记已学完', 'required_homework_lesson');
  }
  const completed = body && typeof body.completed === 'boolean' ? body.completed : true;
  const prog = await courseRepo.setLessonCompletion(courseId, lessonId, sub, completed);
  return {
    lessonId: prog.lesson_id,
    state: prog.state,
    completedAt: prog.completed_at,
  };
}

// ---------- 3. 独立本人历史作业回看（永久有效，不随归档/会员过期失效） ----------

async function listMyHomeworks(actor) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const rows = await courseRepo.listOwnHomeworkHistory(sub);
  return {
    items: rows.map((r) => ({
      id: r.id,
      courseId: r.course_id,
      lessonId: r.lesson_id,
      courseTitle: r.course_title,
      lessonTitle: r.lesson_title,
      courseStatus: r.course_status,
      lessonStatus: r.lesson_status,
      status: r.status,
      gradeLevel: r.grade_level,
      lastAllocatedAttemptNo: r.last_allocated_attempt_no,
      activeAttemptNo: r.active_attempt_no,
      latestPassedAttemptNo: r.latest_passed_attempt_no,
      studentOptOutPeerShare: r.student_opt_out_peer_share,
      teacherHiddenFromPeers: r.teacher_hidden_from_peers,
      lastSubmittedAt: r.last_submitted_at,
      lastGradedAt: r.last_graded_at,
      updatedAt: r.updated_at,
    })),
  };
}

async function getMyHomeworkDetail(actor, rawHomeworkId) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');
  const hw = await courseRepo.findHomeworkById(homeworkId);
  if (!hw || !rules.canReadOwnHomeworkHistory(actor, hw)) {
    throw createError(404, '作业不存在或无权访问');
  }
  const attempts = await courseRepo.listAttemptsAndReviewsByHomework(hw.id);
  const course = await courseRepo.findCourseById(hw.course_id);
  const lesson = await courseRepo.findLessonInCourse(hw.course_id, hw.lesson_id);
  const userRow = await courseRepo.findUserBySubjectId(sub);
  return {
    homework: formatOwnHomeworkPayload(hw, attempts, userRow || actor),
    courseStatus: course ? course.status : 'archived',
    lessonStatus: lesson ? lesson.status : 'archived',
  };
}

// ---------- 4. 作业草稿、单调轮次提交、行锁撤回与自助撤回分享 ----------

function assertHomeworkSubmittable(actor, course, lesson, hw, ctx) {
  if (course.status !== 'published' || lesson.status !== 'published') {
    throw createError(403, '该课时当前不可提交作业', 'lesson_not_published');
  }
  if (lesson.assignment_mode !== 'optional' && lesson.assignment_mode !== 'required') {
    throw createError(400, '本课时未开放课后作业', 'assignment_disabled');
  }
  const hasFormal = rules.hasFormalCourseAccess(actor, course, ctx)
    || rules.canManageCourse(actor, course, ctx.staffRole)
    || rules.canGradeCourse(actor, course, ctx.staffRole);
  if (!hasFormal) {
    throw createError(403, '免费试看或未授权账号不能提交作业，请开通对应课程权限', 'formal_access_required');
  }
  if (hw && hw.status === 'passed') {
    throw createError(409, '本课时作业已批改通过，无需重复提交', 'already_passed');
  }
  const allowWindow = lesson.submission_state === 'open'
    || (lesson.allow_revision_after_close && hw && hw.status === 'needs_revision');
  if (!allowWindow) {
    throw createError(409, '本节作业已截止收件', 'submission_closed');
  }
  if (ctx.hasViewedPeers && !(hw && hw.allow_submit_after_peer_view)) {
    throw createError(
      409,
      '你已浏览过本节公开作业，无法直接补交；如需重做请联系课程老师单独开启补交许可',
      'peer_answers_already_viewed'
    );
  }
}

async function saveHomeworkDraft(actor, rawCourseId, rawLessonId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const expectedRevision = parseNonNegInt(body && body.expectedStudentRevision, 'expectedStudentRevision');
  const draftMarkdown = String((body && body.draftMarkdown) || '');
  if (draftMarkdown.length > 100000) {
    throw createError(400, '作业正文长度不能超过 100000 字符');
  }
  const optOut = body && typeof body.studentOptOutPeerShare === 'boolean' ? body.studentOptOutPeerShare : undefined;

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const course = await courseRepo.findCourseById(courseId, client);
    if (!course) throw createError(404, '课程不存在');
    const lesson = await courseRepo.findLessonInCourse(courseId, lessonId, client);
    if (!lesson) throw createError(404, '课时不存在');
    const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId, client);

    let hw = await courseRepo.lockHomeworkByLessonAndStudent(lessonId, sub, client);
    assertHomeworkSubmittable(actor, course, lesson, hw, ctx);

    if (!hw) {
      if (expectedRevision !== 0) {
        throw createError(409, '作业草稿版本不一致，请刷新后重试', 'revision_conflict');
      }
      hw = await courseRepo.createHomeworkRow({
        courseId,
        lessonId,
        courseTitleSnapshot: course.title,
        lessonTitleSnapshot: lesson.title,
        assignmentPromptSnapshot: lesson.assignment_prompt_md || '',
        studentSubjectId: sub,
        studentUsername: actor.username,
        studentOptOutPeerShare: optOut === true,
        draftMarkdown,
      }, client);
    } else {
      if (hw.status === 'submitted') {
        throw createError(409, '作业正在等待批改，如需修改请先撤回提交', 'homework_submitted');
      }
      if (Number(hw.student_revision) !== expectedRevision) {
        throw createError(409, '作业草稿已在其他位置更新，请刷新后重试', 'revision_conflict', {
          currentStudentRevision: Number(hw.student_revision),
        });
      }
      hw = await courseRepo.updateHomeworkStudentDraft(hw.id, {
        draftMarkdown,
        studentOptOutPeerShare: optOut,
        courseTitleSnapshot: course.title,
        lessonTitleSnapshot: lesson.title,
        assignmentPromptSnapshot: lesson.assignment_prompt_md || '',
      }, client);
    }

    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: draftMarkdown,
      refKind: 'student_draft',
      refId: hw.id,
      courseId,
      lessonId,
      homeworkId: hw.id,
    });

    await txControl.commit(client);
    const attempts = await courseRepo.listAttemptsAndReviewsByHomework(hw.id);
    return { homework: formatOwnHomeworkPayload(hw, attempts, actor) };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    if (err && err.code === '23505') {
      throw createError(409, '作业草稿已创建，请刷新后重试', 'revision_conflict');
    }
    throw err;
  } finally {
    client.release();
  }
}

async function submitHomework(actor, rawCourseId, rawLessonId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const clientRequestId = String((body && body.clientRequestId) || '').trim();
  if (!clientRequestId || clientRequestId.length > 64) {
    throw createError(400, '缺少有效的提交幂等键 clientRequestId', 'invalid_client_request_id');
  }
  const expectedRevision = parseNonNegInt(body && body.expectedStudentRevision, 'expectedStudentRevision');
  const contentMarkdown = String((body && body.contentMarkdown) || '').trim();
  if (!contentMarkdown) {
    throw createError(400, '作业正文不能为空');
  }
  if (contentMarkdown.length > 100000) {
    throw createError(400, '作业正文长度不能超过 100000 字符');
  }
  const optOut = body && typeof body.studentOptOutPeerShare === 'boolean' ? body.studentOptOutPeerShare : undefined;
  const contentHash = rules.sha256Hex(contentMarkdown);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const course = await courseRepo.findCourseById(courseId, client);
    if (!course) throw createError(404, '课程不存在');
    const lesson = await courseRepo.findLessonInCourse(courseId, lessonId, client);
    if (!lesson) throw createError(404, '课时不存在');
    const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId, client);

    let hw = await courseRepo.lockHomeworkByLessonAndStudent(lessonId, sub, client);

    // 幂等重放优先判断（防止网络超时重发被 revision_conflict 或 submitted 状态误拦）
    if (hw) {
      const existingAttempt = await courseRepo.findAttemptByClientRequest(hw.id, clientRequestId, client);
      if (existingAttempt) {
        if (existingAttempt.content_hash !== contentHash) {
          throw createError(409, '幂等键冲突：同一 clientRequestId 提交了不同内容', 'idempotency_conflict');
        }
        await txControl.commit(client);
        const attempts = await courseRepo.listAttemptsAndReviewsByHomework(hw.id);
        return {
          idempotentReplay: true,
          attemptNo: existingAttempt.attempt_no,
          homework: formatOwnHomeworkPayload(hw, attempts, actor),
        };
      }
    }

    assertHomeworkSubmittable(actor, course, lesson, hw, ctx);

    if (!hw) {
      if (expectedRevision !== 0) {
        throw createError(409, '作业版本不一致，请刷新后重试', 'revision_conflict');
      }
      hw = await courseRepo.createHomeworkRow({
        courseId,
        lessonId,
        courseTitleSnapshot: course.title,
        lessonTitleSnapshot: lesson.title,
        assignmentPromptSnapshot: lesson.assignment_prompt_md || '',
        studentSubjectId: sub,
        studentUsername: actor.username,
        studentOptOutPeerShare: optOut === true,
        draftMarkdown: '',
      }, client);
    } else {
      if (hw.status === 'submitted') {
        throw createError(409, '已有待批改的提交轮次，请等待老师批改或先撤回后再重交', 'already_submitted');
      }
      if (Number(hw.student_revision) !== expectedRevision) {
        throw createError(409, '作业已在其他位置更新，请刷新后重试', 'revision_conflict', {
          currentStudentRevision: Number(hw.student_revision),
        });
      }
    }

    const nextAttemptNo = Number(hw.last_allocated_attempt_no) + 1;
    const summary = rules.buildPlainSummary(contentMarkdown, 150);
    const imageCount = rules.countMarkdownImages(contentMarkdown);
    const submittedAfterPeerView = ctx.hasViewedPeers === true;

    const updatedHw = await courseRepo.updateHomeworkOnSubmit(hw.id, {
      nextAttemptNo,
      studentOptOutPeerShare: optOut,
      courseTitleSnapshot: course.title,
      lessonTitleSnapshot: lesson.title,
      assignmentPromptSnapshot: lesson.assignment_prompt_md || '',
    }, client);

    const attempt = await courseRepo.insertAttempt({
      homeworkId: hw.id,
      attemptNo: nextAttemptNo,
      clientRequestId,
      contentHash,
      contentMarkdown,
      contentSummary: summary,
      imageCount,
      submittedAfterPeerView,
    }, client);

    // 绑定不可变轮次永久附件引用，并释放临时学生草稿引用
    await attachmentService.bindPermanentMarkdownRefs(client, {
      actor,
      markdown: contentMarkdown,
      refKind: 'homework_attempt',
      refId: attempt.id,
      courseId,
      lessonId,
      homeworkId: hw.id,
    });
    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: '',
      refKind: 'student_draft',
      refId: hw.id,
      courseId,
      lessonId,
      homeworkId: hw.id,
    });

    // 同事务向本课开启提醒的有效批改工作人员投递工作台通知
    const graders = await courseRepo.listNotifiableGradersForCourse(courseId, client);
    const studentInfo = await courseRepo.findUserBySubjectId(sub, client);
    const noticeRes = await notificationService.createCourseHomeworkSubmitNotices(client, {
      courseId,
      lessonId,
      homeworkId: hw.id,
      attemptNo: nextAttemptNo,
      courseTitle: course.title,
      lessonTitle: lesson.title,
      studentSubjectId: sub,
      studentLabel: (studentInfo && studentInfo.nickname) || actor.username,
      recipients: graders,
    });
    if (noticeRes.notificationIds && noticeRes.notificationIds[0]) {
      await courseRepo.setAttemptSubmitNotification(attempt.id, noticeRes.notificationIds[0], client);
    }

    await txControl.commit(client);
    const attempts = await courseRepo.listAttemptsAndReviewsByHomework(updatedHw.id);
    return {
      idempotentReplay: false,
      attemptNo: nextAttemptNo,
      notifiedStaffCount: noticeRes.notified || 0,
      homework: formatOwnHomeworkPayload(updatedHw, attempts, studentInfo || actor),
    };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    // 并发首次提交撞 uq_course_homeworks_lesson_student 时，或同 client_request_id 并发撞唯一键时重查回放
    if (err && err.code === '23505') {
      const existingHw = await courseRepo.findHomeworkByLessonAndStudent(lessonId, sub);
      if (existingHw) {
        const raced = await courseRepo.findAttemptByClientRequest(existingHw.id, clientRequestId);
        if (raced && raced.content_hash === contentHash) {
          const attempts = await courseRepo.listAttemptsAndReviewsByHomework(existingHw.id);
          return {
            idempotentReplay: true,
            attemptNo: raced.attempt_no,
            homework: formatOwnHomeworkPayload(existingHw, attempts, actor),
          };
        }
      }
      throw createError(409, '提交并发冲突，请刷新后重试', 'revision_conflict');
    }
    throw err;
  } finally {
    client.release();
  }
}

async function withdrawHomework(actor, rawCourseId, rawLessonId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const targetAttemptNo = parsePositiveInt(body && body.targetAttemptNo, 'targetAttemptNo');
  const expectedRevision = parsePositiveInt(body && body.expectedStudentRevision, 'expectedStudentRevision');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const course = await courseRepo.findCourseById(courseId, client);
    if (!course) throw createError(404, '课程不存在');
    const lesson = await courseRepo.findLessonInCourse(courseId, lessonId, client);
    if (!lesson) throw createError(404, '课时不存在');

    const hw = await courseRepo.lockHomeworkByLessonAndStudent(lessonId, sub, client);
    if (!hw || String(hw.course_id) !== String(courseId)) {
      throw createError(404, '作业不存在');
    }
    if (hw.status !== 'submitted' || Number(hw.active_attempt_no) !== targetAttemptNo) {
      throw createError(409, '当前轮次状态已变更，无法撤回', 'attempt_mismatch', {
        currentStatus: hw.status,
        activeAttemptNo: hw.active_attempt_no,
      });
    }
    if (Number(hw.student_revision) !== expectedRevision) {
      throw createError(409, '作业版本已变化，请刷新后重试', 'revision_conflict', {
        currentStudentRevision: Number(hw.student_revision),
      });
    }
    if (rules.isNonEmptyTeacherDraft(hw, targetAttemptNo)) {
      throw createError(409, '老师已开始批改本轮作业，暂无法撤回', 'review_in_progress');
    }

    const attempt = await courseRepo.findAttemptByNo(hw.id, targetAttemptNo, client);
    if (!attempt || attempt.attempt_state !== 'submitted') {
      throw createError(409, '目标轮次不可撤回', 'attempt_mismatch');
    }

    await courseRepo.markAttemptWithdrawn(attempt.id, client);

    // 判断回退状态：若有更早的已打回轮次，则回退为 needs_revision 并指回该轮；否则回退为 draft 且 active_attempt_no=NULL
    const prevRevisionAttempt = await courseRepo.findLatestReviewedNeedsRevisionAttempt(hw.id, targetAttemptNo, client);
    const nextStatus = prevRevisionAttempt ? 'needs_revision' : 'draft';
    const nextActiveAttemptNo = prevRevisionAttempt ? prevRevisionAttempt.attempt_no : null;
    const restoredDraft = attempt.content_markdown || '';

    const updatedHw = await courseRepo.updateHomeworkOnWithdraw(hw.id, {
      nextStatus,
      nextActiveAttemptNo,
      restoredDraftMarkdown: restoredDraft,
    }, client);

    // 恢复临时草稿引用，确保编辑区图片可见
    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: restoredDraft,
      refKind: 'student_draft',
      refId: hw.id,
      courseId,
      lessonId,
      homeworkId: hw.id,
    });

    // 同事务失效该轮发给老师的待批改通知
    const invalidatedCount = await notificationService.invalidateCourseWorkbenchByAttempt(
      client, hw.id, targetAttemptNo, 'student_withdrawn'
    );

    await txControl.commit(client);
    const attempts = await courseRepo.listAttemptsAndReviewsByHomework(updatedHw.id);
    return {
      withdrawnAttemptNo: targetAttemptNo,
      invalidatedNotifications: invalidatedCount,
      homework: formatOwnHomeworkPayload(updatedHw, attempts, actor),
    };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updatePeerOptOut(actor, rawCourseId, rawLessonId, body) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  if (!body || typeof body.studentOptOutPeerShare !== 'boolean') {
    throw createError(400, '请传入布尔类型的 studentOptOutPeerShare 参数');
  }

  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');

  const hw = await courseRepo.findHomeworkByLessonAndStudent(lessonId, sub);
  if (!hw || !rules.canReadOwnHomeworkHistory(actor, hw)) {
    throw createError(404, '作业不存在或无权操作');
  }

  // 只修改 student_opt_out_peer_share，绝不覆盖 teacher_hidden_from_peers
  const updated = await courseRepo.updateStudentPeerOptOut(hw.id, body.studentOptOutPeerShare);
  return {
    homeworkId: updated.id,
    studentOptOutPeerShare: updated.student_opt_out_peer_share,
    teacherHiddenFromPeers: updated.teacher_hidden_from_peers,
  };
}

// ---------- 5. 完结同学互看（轻量摘要列表 + 按需单篇详情 + 浏览留痕） ----------

async function listPeerHomeworks(actor, rawCourseId, rawLessonId, query = {}) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');

  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId);
  if (!rules.canReadPeerHomeworks(actor, course, lesson, ctx)) {
    throw createError(403, '本课时未开放同学作业互看或当前账号无权浏览', 'peer_share_denied');
  }

  // 非本课老师/助教的学员浏览互看列表时写入看答案留痕
  const isStaff = rules.canManageCourse(actor, course, ctx.staffRole) || rules.canGradeCourse(actor, course, ctx.staffRole);
  if (!isStaff) {
    await courseRepo.recordPeerView(courseId, lessonId, sub);
  }

  const rows = await courseRepo.listPeerHomeworksSummary(lessonId, {
    gradeLevel: query.gradeLevel || null,
    limit: query.limit || 50,
    offset: query.offset || 0,
  });

  // 严格只返回轻量卡片（<=150字摘要 + imageCount，零全文、零图片 URL）
  return {
    lessonId: lesson.id,
    peerShareState: lesson.peer_share_state,
    items: rows.map((r) => ({
      homeworkId: r.homework_id,
      authorDisplayName: rules.maskDisplayName(r.student_nickname, r.student_username),
      gradeLevel: r.grade_level,
      lastGradedAt: r.last_graded_at,
      contentSummary: rules.buildPlainSummary(r.content_summary || '', 150),
      imageCount: r.image_count || 0,
      hasTeacherReview: r.has_teacher_review === true,
    })),
  };
}

async function getPeerHomeworkDetail(actor, rawCourseId, rawLessonId, rawHomeworkId) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) throw createError(401, '请先登录');
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');

  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await courseRepo.findLessonInCourse(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');

  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId);
  if (!rules.canReadPeerHomeworks(actor, course, lesson, ctx)) {
    throw createError(404, '该互看作业不可访问');
  }

  const isStaff = rules.canManageCourse(actor, course, ctx.staffRole) || rules.canGradeCourse(actor, course, ctx.staffRole);
  if (!isStaff) {
    await courseRepo.recordPeerView(courseId, lessonId, sub);
  }

  const detail = await courseRepo.findPeerHomeworkDetail(courseId, lessonId, homeworkId);
  if (!detail) {
    throw createError(404, '该作业不存在或未公开展示');
  }

  return {
    homework: {
      homeworkId: detail.homework_id,
      courseId: detail.course_id,
      lessonId: detail.lesson_id,
      authorDisplayName: rules.maskDisplayName(detail.student_nickname, detail.student_username),
      gradeLevel: detail.grade_level,
      lastGradedAt: detail.last_graded_at,
      attemptNo: detail.latest_passed_attempt_no,
      contentMarkdown: detail.content_markdown,
      imageCount: detail.image_count || 0,
      submittedAt: detail.submitted_at,
      latestReview: detail.review_version_no
        ? {
            versionNo: detail.review_version_no,
            revisionKind: detail.review_revision_kind,
            isErrata: detail.review_revision_kind === 'errata',
            reviewResult: detail.review_result,
            reviewMarkdown: detail.review_markdown,
            reviewerName: detail.reviewer_nickname || detail.reviewer_username,
            reviewedAt: detail.reviewed_at,
          }
        : null,
    },
  };
}

module.exports = {
  COURSES_PUBLIC_CONFIG_KEY,
  isCoursesPublicEnabled,
  listCourses,
  getCourseDetail,
  getLessonDetail,
  markLessonViewed,
  toggleLessonComplete,
  listMyHomeworks,
  getMyHomeworkDetail,
  saveHomeworkDraft,
  submitHomework,
  withdrawHomework,
  updatePeerOptOut,
  listPeerHomeworks,
  getPeerHomeworkDetail,
};

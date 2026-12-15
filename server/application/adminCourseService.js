// ========== 在线课程后台排课与作业批改工作台应用服务（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §5–§7。
// 职责（application 层，0 SQL / 0 网络）：
// 1) 课程/章节/课时排课、B站链接解析、归档禁删保护、课程级工作人员管理、单课白名单
// 2) 正交收件开关与完结互看开关（含清零门禁与显式运营例外审计）
// 3) 作业批改工作台（强制按 canGradeCourse 课程范围隔离、targetAttemptNo 行锁草稿与初评、
//    不可变勘误版本链、单篇隐藏与看答案补交特批）
'use strict';

const { pool } = require('../db');
const txControl = require('../repositories/transactionControl');
const courseRepo = require('../repositories/courseRepository');
const caseLinkRepo = require('../repositories/courseLessonCaseRepository');
const attachmentService = require('./courseAttachmentService');
const notificationService = require('../services/notificationService');
const accessControl = require('../services/accessControl');
const knowledgeSource = require('../services/knowledgeSource');
const rules = require('../domain/courseRules');

let videoMetaFetcherOverride = null;

function setVideoMetaFetcher(fn) {
  videoMetaFetcherOverride = typeof fn === 'function' ? fn : null;
}

async function fetchBilibiliDurationSafe(bvid, page) {
  if (!bvid || !rules.BVID_RE.test(bvid)) {
    return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
  }
  if (typeof videoMetaFetcherOverride === 'function') {
    try {
      const injected = await videoMetaFetcherOverride(bvid, page);
      if (injected && typeof injected === 'object') {
        if (injected.payload) {
          return rules.extractBilibiliPagelistDuration(injected.payload, page);
        }
        const label = injected.durationLabel
          ? String(injected.durationLabel).trim().slice(0, 30)
          : rules.formatVideoDuration(injected.durationSec);
        return {
          ok: Boolean(label),
          durationSec: Number.isFinite(Number(injected.durationSec)) ? Math.round(Number(injected.durationSec)) : null,
          durationLabel: label,
          partTitle: String(injected.partTitle || '').trim(),
          pageCount: Number(injected.pageCount) || 0,
        };
      }
      return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
    } catch (_) {
      return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
    }
  }
  if (process.env.NODE_ENV === 'test') {
    return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await knowledgeSource.fetchBilibiliPagelist(bvid, { signal: ctrl.signal });
    if (!res || !res.ok || !res.payload) {
      return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
    }
    return rules.extractBilibiliPagelistDuration(res.payload, page);
  } catch (_) {
    return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBilibiliVideoMeta(actor, body) {
  const canManage = rules.actorHasPerm(actor, 'course.admin_all') || rules.actorHasPerm(actor, 'course.manage');
  if (!canManage) {
    throw createError(403, '无权解析课程视频元数据', 'permission_denied', { denied: 'permission', permission: 'course.manage' });
  }
  const rawVideo = body && (body.videoInput !== undefined ? body.videoInput : body.videoBvid);
  const parsed = rules.parseBilibiliVideoInput(rawVideo, {
    videoPage: body && body.videoPage,
    videoStartSec: body && body.videoStartSec,
  });
  if (!parsed.bvid) {
    return {
      bvid: null,
      page: parsed.page,
      startSec: parsed.startSec,
      durationSec: null,
      durationLabel: '',
      partTitle: '',
      pageCount: 0,
      autoDetected: false,
    };
  }
  const meta = await fetchBilibiliDurationSafe(parsed.bvid, parsed.page);
  return {
    bvid: parsed.bvid,
    page: parsed.page,
    startSec: parsed.startSec,
    durationSec: meta.durationSec,
    durationLabel: meta.durationLabel || '',
    partTitle: meta.partTitle || '',
    pageCount: meta.pageCount || 0,
    autoDetected: Boolean(meta.ok && meta.durationLabel),
  };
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

function parsePositiveInt(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw createError(400, `${label}格式不正确`, 'invalid_param');
  }
  return n;
}

function parseNonNegInt(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw createError(400, `${label}格式不正确`, 'invalid_param');
  }
  return n;
}

function assertPerm(actor, perm) {
  if (!rules.actorHasPerm(actor, perm)) {
    throw createError(403, `无权限：需要 ${perm} 权限`, 'permission_denied', {
      denied: 'permission',
      permission: perm,
    });
  }
}

async function requireCourseManager(actor, courseId, client) {
  const course = await courseRepo.findCourseById(courseId, client);
  if (!course) throw createError(404, '课程不存在');
  const sub = rules.actorSubjectId(actor);
  const staffRole = await courseRepo.getCourseStaffRole(courseId, sub, client);
  if (!rules.canManageCourse(actor, course, staffRole)) {
    throw createError(403, '无权管理该课程（仅课程负责人或全局课程管理员可操作）', 'course_manage_denied');
  }
  return { course, staffRole };
}

async function requireCourseGrader(actor, courseId, client) {
  assertPerm(actor, 'course.grade');
  const course = await courseRepo.findCourseById(courseId, client);
  if (!course) throw createError(404, '课程不存在');
  const sub = rules.actorSubjectId(actor);
  const staffRole = await courseRepo.getCourseStaffRole(courseId, sub, client);
  if (!rules.canGradeCourse(actor, course, staffRole)) {
    throw createError(403, '无权批改该课程的作业（未被指派到该课程）', 'course_grade_denied');
  }
  return { course, staffRole };
}

// ---------- 1. 课程管理 ----------

async function listAdminCourses(actor) {
  const hasAny = rules.actorHasPerm(actor, 'course.admin_all')
    || rules.actorHasPerm(actor, 'course.manage')
    || rules.actorHasPerm(actor, 'course.grade');
  if (!hasAny) {
    throw createError(403, '无权访问在线课程后台', 'permission_denied', { denied: 'permission', permission: 'course.manage' });
  }
  const rows = await courseRepo.listAdminCoursesForActor(actor);
  const isAll = rules.actorHasPerm(actor, 'course.admin_all');
  const canGradePerm = rules.actorHasPerm(actor, 'course.grade');

  return {
    capabilities: {
      adminAll: isAll,
      canManageAny: isAll || rules.actorHasPerm(actor, 'course.manage'),
      canGradeAny: canGradePerm,
    },
    items: rows.map((c) => {
      const staffRole = c.assigned_staff_role || (isAll ? 'manager' : null);
      const canManage = rules.canManageCourse(actor, c, c.assigned_staff_role);
      const canGrade = rules.canGradeCourse(actor, c, c.assigned_staff_role);
      return {
        id: c.id,
        title: c.title,
        summary: c.summary,
        accessLevel: c.access_level,
        status: c.status,
        showBilibiliLink: c.show_bilibili_link,
        sortOrder: c.sort_order,
        revision: Number(c.revision),
        lessonCount: c.lesson_count || 0,
        pendingGradeCount: canGrade ? (c.pending_grade_count || 0) : null,
        myStaffRole: staffRole,
        canManage,
        canGrade,
        publishedAt: c.published_at,
        archivedAt: c.archived_at,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      };
    }),
  };
}

async function getAdminCourseDetail(actor, rawCourseId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const { course, staffRole } = await requireCourseManager(actor, courseId);
  const [chapters, lessons, staff, enrollments] = await Promise.all([
    courseRepo.listChaptersByCourse(courseId, true),
    courseRepo.listLessonsByCourse(courseId, true),
    courseRepo.listCourseStaff(courseId),
    courseRepo.listEnrollments(courseId),
  ]);
  const fullLessons = await Promise.all(lessons.map((l) => courseRepo.findLessonInCourse(courseId, l.id)));
  const stateCounts = await Promise.all(fullLessons.map((l) => courseRepo.countLessonHomeworkStates(l.id)));

  const lessonsByChapter = new Map();
  fullLessons.forEach((l, idx) => {
    const sc = stateCounts[idx] || { submitted_count: 0, needs_revision_count: 0, passed_count: 0, draft_count: 0 };
    const item = {
      id: l.id,
      courseId: l.course_id,
      chapterId: l.chapter_id,
      title: l.title,
      status: l.status,
      isFreePreview: l.is_free_preview,
      videoBvid: l.video_bvid,
      deliveryMode: l.delivery_mode || 'bilibili',
      hasMediaPack: l.delivery_mode === 'audio_ppt' && !!l.media_pack_key,
      mediaUpdatedAt: l.media_updated_at || null,
      videoPage: l.video_page,
      videoStartSec: l.video_start_sec,
      videoDurationLabel: l.video_duration_label || '',
      lectureMarkdown: l.lecture_markdown || '',
      assignmentMode: l.assignment_mode,
      assignmentPromptMd: l.assignment_prompt_md || '',
      submissionState: l.submission_state,
      allowRevisionAfterClose: l.allow_revision_after_close,
      submissionClosedAt: l.submission_closed_at,
      peerShareState: l.peer_share_state,
      peerSharedAt: l.peer_shared_at,
      peerShareOverrideReason: l.peer_share_override_reason || '',
      sortOrder: l.sort_order,
      revision: Number(l.revision),
      homeworkStats: {
        submitted: sc.submitted_count,
        needsRevision: sc.needs_revision_count,
        passed: sc.passed_count,
        draft: sc.draft_count,
      },
    };
    if (!lessonsByChapter.has(l.chapter_id)) lessonsByChapter.set(l.chapter_id, []);
    lessonsByChapter.get(l.chapter_id).push(item);
  });

  return {
    course: {
      id: course.id,
      title: course.title,
      summary: course.summary,
      accessLevel: course.access_level,
      status: course.status,
      showBilibiliLink: course.show_bilibili_link,
      sortOrder: course.sort_order,
      revision: Number(course.revision),
      myStaffRole: staffRole || (rules.actorHasPerm(actor, 'course.admin_all') ? 'manager' : null),
      publishedAt: course.published_at,
      archivedAt: course.archived_at,
    },
    chapters: chapters.map((ch) => ({
      id: ch.id,
      title: ch.title,
      status: ch.status,
      sortOrder: ch.sort_order,
      lessons: lessonsByChapter.get(ch.id) || [],
    })),
    staff,
    enrollments,
  };
}

async function createCourse(actor, body, reqMeta = {}) {
  const canCreate = rules.actorHasPerm(actor, 'course.admin_all') || rules.actorHasPerm(actor, 'course.manage');
  if (!canCreate) {
    throw createError(403, '无权创建课程', 'permission_denied', { denied: 'permission', permission: 'course.manage' });
  }
  const title = String((body && body.title) || '').trim();
  if (!title || title.length > 120) throw createError(400, '课程标题长度需为 1–120 字');
  const summary = String((body && body.summary) || '').trim().slice(0, 2000);
  const accessLevel = String((body && body.accessLevel) || 'paid_member');
  if (!rules.ACCESS_LEVELS.has(accessLevel)) throw createError(400, '无效的课程权限档位');
  const status = String((body && body.status) || 'draft');
  if (!rules.ENTITY_STATUSES.has(status)) throw createError(400, '无效的课程状态');
  const sortOrder = body && body.sortOrder != null ? parseInt(body.sortOrder, 10) || 0 : 0;
  const showBilibiliLink = body && typeof body.showBilibiliLink === 'boolean' ? body.showBilibiliLink : true;

  const sub = rules.actorSubjectId(actor);
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const course = await courseRepo.createCourse({
      title,
      summary,
      accessLevel,
      status,
      showBilibiliLink,
      sortOrder,
      createdBySubjectId: sub,
      createdByUsername: actor.username,
    }, client);

    // 自动绑定创建人为本课 manager
    await courseRepo.upsertCourseStaff({
      courseId: course.id,
      subjectId: sub,
      username: actor.username,
      staffRole: 'manager',
      notifyOnSubmit: true,
      grantedBySubjectId: sub,
    }, client);

    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_create',
      target: 'course:' + course.id,
      requestId: reqMeta.requestId || '',
      detail: '新建在线课程：' + title,
      metadata: { courseId: course.id, accessLevel, status },
    });

    await txControl.commit(client);
    return { course };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateCourse(actor, rawCourseId, body, reqMeta = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const patch = {};
  if (body && body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t || t.length > 120) throw createError(400, '课程标题长度需为 1–120 字');
    patch.title = t;
  }
  if (body && body.summary !== undefined) patch.summary = String(body.summary).trim().slice(0, 2000);
  if (body && body.accessLevel !== undefined) {
    if (!rules.ACCESS_LEVELS.has(body.accessLevel)) throw createError(400, '无效的课程权限档位');
    patch.accessLevel = body.accessLevel;
  }
  if (body && body.status !== undefined) {
    if (!rules.ENTITY_STATUSES.has(body.status)) throw createError(400, '无效的课程状态');
    patch.status = body.status;
  }
  if (body && typeof body.showBilibiliLink === 'boolean') patch.showBilibiliLink = body.showBilibiliLink;
  if (body && body.sortOrder !== undefined) patch.sortOrder = parseInt(body.sortOrder, 10) || 0;

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const updated = await courseRepo.updateCourse(courseId, patch, client);
    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_update',
      target: 'course:' + courseId,
      requestId: reqMeta.requestId || '',
      detail: '更新在线课程：' + updated.title,
      metadata: patch,
    });
    await txControl.commit(client);
    return { course: updated };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function deleteCourse(actor, rawCourseId, reqMeta = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const locked = await courseRepo.lockCourseById(courseId, client);
    if (!locked) throw createError(404, '课程不存在');
    const hwCount = await courseRepo.countHomeworksInCourse(courseId, client);
    if (hwCount > 0) {
      throw createError(409, '该课程已有学生作业记录，禁止物理删除，请改用「归档下架」以保护学员历史作业回看', 'has_homework_use_archive', {
        homeworkCount: hwCount,
      });
    }
    await courseRepo.deleteCourseHard(courseId, client);
    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_delete',
      target: 'course:' + courseId,
      requestId: reqMeta.requestId || '',
      detail: '删除零作业草稿课程：' + locked.title,
    });
    await txControl.commit(client);
    return { deleted: true, courseId };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- 2. 课程人员与白名单 ----------

async function searchSelectableUsers(actor, query) {
  const canSearch = rules.actorHasPerm(actor, 'course.admin_all') || rules.actorHasPerm(actor, 'course.manage');
  if (!canSearch) {
    throw createError(403, '无权搜索站内人员（需要 course.manage 或 course.admin_all 权限）', 'permission_denied', {
      denied: 'permission',
      permission: 'course.manage',
    });
  }
  const q = String((query && query.q) || '').trim().slice(0, 60);
  const limit = Math.min(Math.max(parseInt((query && query.limit) || 20, 10) || 20, 1), 30);
  const items = await courseRepo.searchActiveUsers(q, limit);
  return { items };
}

async function listStaff(actor, rawCourseId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  await requireCourseManager(actor, courseId);
  const items = await courseRepo.listCourseStaff(courseId);
  return { items };
}

async function addStaff(actor, rawCourseId, body, reqMeta = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const targetUsername = String((body && body.username) || '').trim();
  const staffRole = String((body && body.staffRole) || 'grader');
  const notifyOnSubmit = body && typeof body.notifyOnSubmit === 'boolean' ? body.notifyOnSubmit : true;
  if (!targetUsername) throw createError(400, '请输入工作人员账号用户名');
  if (!rules.STAFF_ROLES.has(staffRole)) throw createError(400, '无效的课程角色（仅支持 manager 或 grader）');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const { course } = await requireCourseManager(actor, courseId, client);
    const actorSub = rules.actorSubjectId(actor);
    if (staffRole === 'manager') {
      const canAssignManager = rules.actorHasPerm(actor, 'course.admin_all')
        || (course.created_by_subject_id && String(course.created_by_subject_id).toLowerCase() === actorSub);
      if (!canAssignManager) {
        throw createError(403, '仅全局课程管理员或课程创建人可指派新的课程负责人');
      }
    }
    const targetUser = await courseRepo.findActiveUserByUsername(targetUsername, client);
    if (!targetUser || targetUser.status !== 'active' || !targetUser.subject_id) {
      throw createError(404, '目标用户不存在或未启用');
    }
    const row = await courseRepo.upsertCourseStaff({
      courseId,
      subjectId: targetUser.subject_id,
      username: targetUser.username,
      staffRole,
      notifyOnSubmit,
      grantedBySubjectId: actorSub,
    }, client);

    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_staff_upsert',
      target: 'course:' + courseId + ':' + targetUser.username,
      requestId: reqMeta.requestId || '',
      detail: `指派课程人员 ${targetUser.username} 为 ${staffRole}`,
      metadata: { courseId, staffRole, notifyOnSubmit },
    });
    await txControl.commit(client);
    return { staff: row };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateStaff(actor, rawCourseId, rawStaffId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const staffId = parsePositiveId(rawStaffId, '工作人员记录');
  const patch = {};
  if (body && body.staffRole !== undefined) {
    if (!rules.STAFF_ROLES.has(body.staffRole)) throw createError(400, '无效的课程角色');
    patch.staffRole = body.staffRole;
  }
  if (body && typeof body.notifyOnSubmit === 'boolean') patch.notifyOnSubmit = body.notifyOnSubmit;

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const { course } = await requireCourseManager(actor, courseId, client);
    const actorSub = rules.actorSubjectId(actor);
    if (patch.staffRole === 'manager') {
      const canAssignManager = rules.actorHasPerm(actor, 'course.admin_all')
        || (course.created_by_subject_id && String(course.created_by_subject_id).toLowerCase() === actorSub);
      if (!canAssignManager) throw createError(403, '仅全局课程管理员或课程创建人可调整为课程负责人');
    }
    const updated = await courseRepo.updateCourseStaff(courseId, staffId, patch, client);
    if (!updated) throw createError(404, '工作人员记录不存在');
    await txControl.commit(client);
    return { staff: updated };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function removeStaff(actor, rawCourseId, rawStaffId, reqMeta = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const staffId = parsePositiveId(rawStaffId, '工作人员记录');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const removed = await courseRepo.deleteCourseStaff(courseId, staffId, client);
    if (!removed) throw createError(404, '工作人员记录不存在');

    // 同事务失效该员工在本课收件箱内未读的待批改工作台通知
    const invalidatedNotifications = await notificationService.invalidateCourseWorkbenchForStaff(client, {
      subjectIds: [removed.subject_id],
      courseId,
      reason: 'removed_from_course_staff',
    });

    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_staff_remove',
      target: 'course:' + courseId + ':' + removed.username,
      requestId: reqMeta.requestId || '',
      detail: `移除课程工作人员 ${removed.username}`,
      metadata: { courseId, removedRole: removed.staff_role, invalidatedNotifications },
    });
    await txControl.commit(client);
    return { removed: true, staffId, invalidatedNotifications };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listEnrollments(actor, rawCourseId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  await requireCourseManager(actor, courseId);
  const items = await courseRepo.listEnrollments(courseId);
  return { items };
}

async function addEnrollment(actor, rawCourseId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  await requireCourseManager(actor, courseId);
  const targetUsername = String((body && body.username) || '').trim();
  if (!targetUsername) throw createError(400, '请输入学员用户名');
  const user = await courseRepo.findActiveUserByUsername(targetUsername);
  if (!user || !user.subject_id) throw createError(404, '目标学员账号不存在');
  let expiresAt = null;
  if (body && body.expiresAt) {
    const d = new Date(body.expiresAt);
    if (Number.isNaN(d.getTime())) throw createError(400, '到期时间格式不正确');
    expiresAt = d.toISOString();
  }
  const enrollment = await courseRepo.upsertEnrollment({
    courseId,
    subjectId: user.subject_id,
    username: user.username,
    status: 'active',
    expiresAt,
    note: String((body && body.note) || '').trim().slice(0, 300),
    grantedBy: actor.username,
  });
  return { enrollment };
}

async function updateEnrollment(actor, rawCourseId, rawEnrollmentId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const enrollmentId = parsePositiveId(rawEnrollmentId, '白名单记录');
  await requireCourseManager(actor, courseId);
  const patch = {};
  if (body && body.status !== undefined) {
    if (body.status !== 'active' && body.status !== 'revoked') throw createError(400, '无效的白名单状态');
    patch.status = body.status;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'expiresAt')) {
    patch.expiresAtUpdated = true;
    if (!body.expiresAt) {
      patch.expiresAt = null;
    } else {
      const d = new Date(body.expiresAt);
      if (Number.isNaN(d.getTime())) throw createError(400, '到期时间格式不正确');
      patch.expiresAt = d.toISOString();
    }
  }
  if (body && body.note !== undefined) patch.note = String(body.note).trim().slice(0, 300);
  const updated = await courseRepo.updateEnrollment(courseId, enrollmentId, patch);
  if (!updated) throw createError(404, '白名单记录不存在');
  return { enrollment: updated };
}

// ---------- 3. 章节与课时 CRUD + 归档禁删 ----------

async function createChapter(actor, rawCourseId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  await requireCourseManager(actor, courseId);
  const title = String((body && body.title) || '').trim();
  if (!title || title.length > 120) throw createError(400, '章节标题长度需为 1–120 字');
  const status = String((body && body.status) || 'published');
  if (!rules.ENTITY_STATUSES.has(status)) throw createError(400, '无效的章节状态');
  const sortOrder = body && body.sortOrder != null ? parseInt(body.sortOrder, 10) || 0 : 0;
  const chapter = await courseRepo.createChapter(courseId, { title, status, sortOrder });
  return { chapter };
}

async function updateChapter(actor, rawCourseId, rawChapterId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const chapterId = parsePositiveId(rawChapterId, '章节');
  await requireCourseManager(actor, courseId);
  const patch = {};
  if (body && body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t || t.length > 120) throw createError(400, '章节标题长度需为 1–120 字');
    patch.title = t;
  }
  if (body && body.status !== undefined) {
    if (!rules.ENTITY_STATUSES.has(body.status)) throw createError(400, '无效的章节状态');
    patch.status = body.status;
  }
  if (body && body.sortOrder !== undefined) patch.sortOrder = parseInt(body.sortOrder, 10) || 0;
  const chapter = await courseRepo.updateChapter(courseId, chapterId, patch);
  if (!chapter) throw createError(404, '章节不存在');
  return { chapter };
}

async function deleteChapter(actor, rawCourseId, rawChapterId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const chapterId = parsePositiveId(rawChapterId, '章节');
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const ch = await courseRepo.findChapterInCourse(courseId, chapterId, client);
    if (!ch) throw createError(404, '章节不存在');
    const hwCount = await courseRepo.countHomeworksInChapter(chapterId, client);
    if (hwCount > 0) {
      throw createError(409, '该章节下已有学生作业记录，禁止物理删除，请改用「归档」', 'has_homework_use_archive', {
        homeworkCount: hwCount,
      });
    }
    await courseRepo.deleteChapterHard(courseId, chapterId, client);
    await txControl.commit(client);
    return { deleted: true, chapterId };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function createLesson(actor, rawCourseId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const chapterId = parsePositiveId(body && body.chapterId, '章节');
  const title = String((body && body.title) || '').trim();
  if (!title || title.length > 120) throw createError(400, '课时标题长度需为 1–120 字');
  const status = String((body && body.status) || 'draft');
  if (!rules.ENTITY_STATUSES.has(status)) throw createError(400, '无效的课时状态');
  const assignmentMode = String((body && body.assignmentMode) || 'none');
  if (!rules.ASSIGNMENT_MODES.has(assignmentMode)) throw createError(400, '无效的作业模式');

  const rawVideo = body && (body.videoInput !== undefined ? body.videoInput : body.videoBvid);
  const parsedVideo = rules.parseBilibiliVideoInput(rawVideo, {
    videoPage: body && body.videoPage,
    videoStartSec: body && body.videoStartSec,
  });

  let videoDurationLabel = String((body && body.videoDurationLabel) || '').trim().slice(0, 30);
  if (parsedVideo.bvid && !videoDurationLabel) {
    const meta = await fetchBilibiliDurationSafe(parsedVideo.bvid, parsedVideo.page);
    if (meta && meta.durationLabel) {
      videoDurationLabel = String(meta.durationLabel).trim().slice(0, 30);
    }
  }

  const lectureMarkdown = String((body && body.lectureMarkdown) || '');
  const assignmentPromptMd = String((body && body.assignmentPromptMd) || '');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const ch = await courseRepo.findChapterInCourse(courseId, chapterId, client);
    if (!ch) throw createError(404, '所属章节不存在或不属于当前课程');

    const lesson = await courseRepo.createLesson(courseId, {
      chapterId,
      title,
      status,
      isFreePreview: Boolean(body && body.isFreePreview),
      videoBvid: parsedVideo.bvid,
      videoPage: parsedVideo.page,
      videoStartSec: parsedVideo.startSec,
      videoDurationLabel,
      lectureMarkdown,
      assignmentMode,
      assignmentPromptMd,
      sortOrder: body && body.sortOrder != null ? parseInt(body.sortOrder, 10) || 0 : 0,
    }, client);

    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: lectureMarkdown,
      refKind: 'lesson_lecture',
      refId: lesson.id,
      courseId,
      lessonId: lesson.id,
    });
    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: assignmentPromptMd,
      refKind: 'lesson_prompt',
      refId: lesson.id,
      courseId,
      lessonId: lesson.id,
    });

    await txControl.commit(client);
    return { lesson };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateLesson(actor, rawCourseId, rawLessonId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');

  const patch = {};
  if (body && body.chapterId !== undefined) patch.chapterId = parsePositiveId(body.chapterId, '章节');
  if (body && body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t || t.length > 120) throw createError(400, '课时标题长度需为 1–120 字');
    patch.title = t;
  }
  if (body && body.status !== undefined) {
    if (!rules.ENTITY_STATUSES.has(body.status)) throw createError(400, '无效的课时状态');
    patch.status = body.status;
  }
  if (body && typeof body.isFreePreview === 'boolean') patch.isFreePreview = body.isFreePreview;
  if (body && body.assignmentMode !== undefined) {
    if (!rules.ASSIGNMENT_MODES.has(body.assignmentMode)) throw createError(400, '无效的作业模式');
    patch.assignmentMode = body.assignmentMode;
  }
  if (body && body.videoDurationLabel !== undefined) {
    patch.videoDurationLabel = String(body.videoDurationLabel).trim().slice(0, 30);
  }
  if (body && body.lectureMarkdown !== undefined) patch.lectureMarkdown = String(body.lectureMarkdown);
  if (body && body.assignmentPromptMd !== undefined) patch.assignmentPromptMd = String(body.assignmentPromptMd);
  if (body && body.sortOrder !== undefined) patch.sortOrder = parseInt(body.sortOrder, 10) || 0;

  const hasVideoChange = body && (
    body.videoInput !== undefined
    || body.videoBvid !== undefined
    || body.videoPage !== undefined
    || body.videoStartSec !== undefined
  );

  // 事务外预先按需补全 B 站视频时长，避免在数据库事务中持锁发起外部请求
  const explicitRawVideo = body && (body.videoInput !== undefined ? body.videoInput : body.videoBvid);
  if (explicitRawVideo !== undefined && (!patch.videoDurationLabel || patch.videoDurationLabel === '')) {
    const previewParsed = rules.parseBilibiliVideoInput(explicitRawVideo, {
      videoPage: body.videoPage,
      videoStartSec: body.videoStartSec,
    });
    if (previewParsed.bvid && (body.videoDurationLabel === undefined || String(body.videoDurationLabel).trim() === '')) {
      const meta = await fetchBilibiliDurationSafe(previewParsed.bvid, previewParsed.page);
      if (meta && meta.durationLabel) {
        patch.videoDurationLabel = String(meta.durationLabel).trim().slice(0, 30);
      }
    }
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const existing = await courseRepo.lockLessonInCourse(courseId, lessonId, client);
    if (!existing) throw createError(404, '课时不存在');

    if (body && body.expectedRevision !== undefined && body.expectedRevision !== null) {
      const expRev = Number(body.expectedRevision);
      if (!Number.isInteger(expRev) || expRev < 1) {
        throw createError(400, 'expectedRevision 必须为正整数');
      }
      if (Number(existing.revision) !== expRev) {
        throw createError(409, '课时已在其他窗口被修改，请刷新后重试', 'lesson_revision_conflict');
      }
    }

    // Item 26：可选 caseLinks 校验（未传保持原值，显式空数组解除关联，不删除原课堂场次）
    let normalizedCaseLinks = null;
    if (body && Object.prototype.hasOwnProperty.call(body, 'caseLinks')) {
      if (!Array.isArray(body.caseLinks) || body.caseLinks.length > 20) {
        throw createError(400, 'caseLinks 必须为数组且不超过 20 项');
      }
      const instIds = [];
      const roomIds = [];
      normalizedCaseLinks = body.caseLinks.map((raw, idx) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw createError(400, 'caseLinks 条目格式错误');
        }
        const kind = String(raw.kind || '').trim();
        if (kind !== 'security' && kind !== 'classroom') {
          throw createError(400, `不支持的案例类型：${kind}`);
        }
        const sortOrder = raw.sortOrder !== undefined ? parseInt(raw.sortOrder, 10) : idx;
        if (!Number.isInteger(sortOrder) || sortOrder < 0) {
          throw createError(400, 'caseLinks.sortOrder 必须为非负整数');
        }
        const asOfDate = raw.asOfDate ? String(raw.asOfDate).trim() : null;
        if (asOfDate && !/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) {
          throw createError(400, 'caseLinks.asOfDate 必须为 YYYY-MM-DD');
        }
        const label = String(raw.label || '').trim().slice(0, 120);
        if (kind === 'security') {
          const instrumentId = raw.instrumentId != null ? String(raw.instrumentId).trim() : '';
          if (!/^\d+$/.test(instrumentId)) throw createError(400, '证券案例必须提供有效的 instrumentId');
          if (raw.classroomId !== undefined && raw.classroomId !== null && raw.classroomId !== '') {
            throw createError(400, '证券案例不允许同时绑定 classroomId');
          }
          instIds.push(instrumentId);
          return { kind, sortOrder, instrumentId, classroomId: null, asOfDate, label };
        }
        const classroomId = raw.classroomId != null ? String(raw.classroomId).trim() : '';
        if (!/^\d+$/.test(classroomId)) throw createError(400, '模拟课堂案例必须提供有效的 classroomId');
        if (raw.instrumentId !== undefined && raw.instrumentId !== null && raw.instrumentId !== '') {
          throw createError(400, '模拟课堂案例不允许同时绑定 instrumentId');
        }
        roomIds.push(classroomId);
        return { kind, sortOrder, instrumentId: null, classroomId, asOfDate, label };
      });
      const sortSet = new Set(normalizedCaseLinks.map(x => x.sortOrder));
      if (sortSet.size !== normalizedCaseLinks.length) {
        throw createError(400, 'caseLinks 的 sortOrder 不能重复');
      }
      if (instIds.length) {
        const foundInst = await caseLinkRepo.findInstrumentsByIds(instIds, client);
        const foundSet = new Set(foundInst.map(r => r.instrument_id));
        const missing = instIds.filter(id => !foundSet.has(id));
        if (missing.length) throw createError(400, `关联证券不存在：${missing[0]}`);
      }
      if (roomIds.length) {
        const foundRooms = await caseLinkRepo.findClassroomsByIds(roomIds, client);
        const foundSet = new Set(foundRooms.map(r => r.classroom_id));
        const missing = roomIds.filter(id => !foundSet.has(id));
        if (missing.length) throw createError(400, `关联模拟课堂不存在：${missing[0]}`);
      }
    }

    if (patch.chapterId) {
      const ch = await courseRepo.findChapterInCourse(courseId, patch.chapterId, client);
      if (!ch) throw createError(404, '目标章节不属于当前课程');
    }

    if (hasVideoChange) {
      const rawVideo = body.videoInput !== undefined
        ? body.videoInput
        : (body.videoBvid !== undefined ? body.videoBvid : existing.video_bvid);
      const parsed = rules.parseBilibiliVideoInput(rawVideo, {
        videoPage: body.videoPage !== undefined ? body.videoPage : (body.videoInput !== undefined ? undefined : existing.video_page),
        videoStartSec: body.videoStartSec !== undefined ? body.videoStartSec : (body.videoInput !== undefined ? undefined : existing.video_start_sec),
      });
      patch.videoUpdated = true;
      patch.videoBvid = parsed.bvid;
      patch.videoPage = parsed.page;
      patch.videoStartSec = parsed.startSec;
    }

    const updated = await courseRepo.updateLesson(courseId, lessonId, patch, client);
    let savedCaseLinks = null;
    if (normalizedCaseLinks !== null) {
      savedCaseLinks = await caseLinkRepo.replaceCaseLinksForLesson(lessonId, normalizedCaseLinks, client);
    } else {
      savedCaseLinks = await caseLinkRepo.listCaseLinksByLesson(lessonId, client);
    }

    if (patch.lectureMarkdown !== undefined) {
      await attachmentService.syncMutableMarkdownRefs(client, {
        actor,
        markdown: patch.lectureMarkdown,
        refKind: 'lesson_lecture',
        refId: lessonId,
        courseId,
        lessonId,
      });
    }
    if (patch.assignmentPromptMd !== undefined) {
      await attachmentService.syncMutableMarkdownRefs(client, {
        actor,
        markdown: patch.assignmentPromptMd,
        refKind: 'lesson_prompt',
        refId: lessonId,
        courseId,
        lessonId,
      });
    }

    await txControl.commit(client);
    return { lesson: updated, caseLinks: savedCaseLinks };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function deleteLesson(actor, rawCourseId, rawLessonId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const locked = await courseRepo.lockLessonInCourse(courseId, lessonId, client);
    if (!locked) throw createError(404, '课时不存在');
    const hwCount = await courseRepo.countHomeworksInLesson(lessonId, client);
    if (hwCount > 0) {
      throw createError(409, '该课时已有学生作业记录，禁止物理删除，请改用「归档」以保留学员历史作业', 'has_homework_use_archive', {
        homeworkCount: hwCount,
      });
    }
    await courseRepo.deleteLessonHard(courseId, lessonId, client);
    await txControl.commit(client);
    return { deleted: true, lessonId };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- 4. 教学收件状态与完结互看状态正交控制（§5.2） ----------

async function setLessonSubmissionState(actor, rawCourseId, rawLessonId, body, reqMeta = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const submissionState = String((body && body.submissionState) || '');
  if (!rules.SUBMISSION_STATES.has(submissionState)) {
    throw createError(400, '无效的收件状态（仅支持 open 或 closed）');
  }
  const allowRevisionAfterClose = Boolean(body && body.allowRevisionAfterClose);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const lesson = await courseRepo.lockLessonInCourse(courseId, lessonId, client);
    if (!lesson) throw createError(404, '课时不存在');

    if (submissionState === 'open' && lesson.peer_share_state === 'shared') {
      throw createError(409, '当前已开放同学互看，请先将互看切回私密后再重新开放收件', 'cannot_reopen_while_shared');
    }
    if (submissionState === 'closed' && allowRevisionAfterClose && lesson.peer_share_state === 'shared') {
      throw createError(409, '已开放同学互看期间禁止开启「截止后补交订正」，请先切回私密', 'cannot_allow_revision_while_shared');
    }

    const updated = await courseRepo.updateLessonSubmissionState(courseId, lessonId, {
      submissionState,
      allowRevisionAfterClose: submissionState === 'closed' ? allowRevisionAfterClose : false,
    }, client);

    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_lesson_submission_state',
      target: `course:${courseId}:lesson:${lessonId}`,
      requestId: reqMeta.requestId || '',
      detail: `切换课时收件状态为 ${submissionState}`,
      metadata: { submissionState, allowRevisionAfterClose: updated.allow_revision_after_close },
    });

    await txControl.commit(client);
    return { lesson: updated };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function setLessonPeerShareState(actor, rawCourseId, rawLessonId, body, reqMeta = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const peerShareState = String((body && body.peerShareState) || '');
  if (!rules.PEER_SHARE_STATES.has(peerShareState)) {
    throw createError(400, '无效的互看状态（仅支持 private 或 shared）');
  }
  const forceOverride = Boolean(body && body.forceOverrideUnfinishedRevision);
  const overrideReason = String((body && body.overrideReason) || '').trim();

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await requireCourseManager(actor, courseId, client);
    const lesson = await courseRepo.lockLessonInCourse(courseId, lessonId, client);
    if (!lesson) throw createError(404, '课时不存在');

    if (peerShareState === 'shared') {
      const counts = await courseRepo.countLessonHomeworkStates(lessonId, client);
      const submittedCount = counts.submitted_count || 0;
      const needsRevisionCount = counts.needs_revision_count || 0;

      // 硬阻断：未截止收件、仍允许截止后订正、或仍有待老师批改作业（submittedCount > 0）一律拒绝
      if (lesson.submission_state !== 'closed' || lesson.allow_revision_after_close || submittedCount > 0) {
        throw createError(
          409,
          '开放同学互看前必须先截止收件（且关闭补交订正），并批改完所有已提交作业',
          'cannot_share_while_active',
          {
            submissionState: lesson.submission_state,
            allowRevisionAfterClose: lesson.allow_revision_after_close,
            submittedCount,
            needsRevisionCount,
          }
        );
      }

      // 逾期未订正项默认阻断；仅显式 override + 非空原因放行并留审计
      if (needsRevisionCount > 0) {
        if (!forceOverride || !overrideReason) {
          throw createError(
            409,
            `尚有 ${needsRevisionCount} 位学员处于待订正状态；如需强制开放互看，请确认并填写说明原因`,
            'cannot_share_while_active',
            {
              submittedCount,
              needsRevisionCount,
              canOverrideUnfinishedRevision: true,
            }
          );
        }
        if (overrideReason.length > 200) {
          throw createError(400, '例外开放说明不能超过 200 字');
        }
      }

      const updated = await courseRepo.updateLessonPeerShareState(courseId, lessonId, {
        peerShareState: 'shared',
        actorSubjectId: rules.actorSubjectId(actor),
        overrideReason: needsRevisionCount > 0 ? overrideReason : '',
      }, client);

      await accessControl.auditStrict(client, {
        actor: actor.username,
        action: 'course_lesson_peer_share',
        target: `course:${courseId}:lesson:${lessonId}`,
        requestId: reqMeta.requestId || '',
        detail: needsRevisionCount > 0
          ? `例外开放课时同学互看（未订正 ${needsRevisionCount} 人）：${overrideReason}`
          : '开放课时同学互看',
        metadata: {
          peerShareState: 'shared',
          submittedCount,
          needsRevisionCount,
          forceOverride: needsRevisionCount > 0,
          overrideReason: needsRevisionCount > 0 ? overrideReason : '',
        },
      });
      await txControl.commit(client);
      return { lesson: updated };
    }

    // 切回私密：仅关闭互看，submission_state 保持原状（通常为 closed）不变
    const updated = await courseRepo.updateLessonPeerShareState(courseId, lessonId, {
      peerShareState: 'private',
      actorSubjectId: null,
      overrideReason: '',
    }, client);

    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_lesson_peer_share',
      target: `course:${courseId}:lesson:${lessonId}`,
      requestId: reqMeta.requestId || '',
      detail: '关闭课时同学互看（切回私密）',
      metadata: { peerShareState: 'private', submissionStatePreserved: updated.submission_state },
    });
    await txControl.commit(client);
    return { lesson: updated };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- 5. 作业批改工作台（强制限定 course.grade 与本课指派范围） ----------

async function listWorkbenchHomeworks(actor, query = {}) {
  assertPerm(actor, 'course.grade');
  const gradableCourseIds = await courseRepo.listGradableCourseIds(actor);
  if (!gradableCourseIds.length) {
    return { items: [], counts: { submitted: 0, needs_revision: 0, passed: 0, total: 0 } };
  }

  let filterCourseId = null;
  if (query.courseId) {
    filterCourseId = parsePositiveId(query.courseId, '课程');
    if (gradableCourseIds.indexOf(filterCourseId) < 0) {
      throw createError(403, '无权查看该课程的作业工作台', 'course_grade_denied');
    }
  }
  const filterLessonId = query.lessonId ? parsePositiveId(query.lessonId, '课时') : null;
  const status = query.status ? String(query.status) : null;

  const [items, counts] = await Promise.all([
    courseRepo.listWorkbenchHomeworks({
      courseIds: gradableCourseIds,
      courseId: filterCourseId,
      lessonId: filterLessonId,
      status,
      limit: query.limit || 50,
      offset: query.offset || 0,
    }),
    courseRepo.countWorkbenchHomeworks({
      courseIds: gradableCourseIds,
      courseId: filterCourseId,
    }),
  ]);

  return {
    counts,
    items: items.map((r) => ({
      id: r.id,
      courseId: r.course_id,
      lessonId: r.lesson_id,
      courseTitle: r.course_title,
      lessonTitle: r.lesson_title,
      studentUsername: r.student_username,
      studentNickname: r.student_nickname,
      status: r.status,
      gradeLevel: r.grade_level,
      lastAllocatedAttemptNo: r.last_allocated_attempt_no,
      activeAttemptNo: r.active_attempt_no,
      studentOptOutPeerShare: r.student_opt_out_peer_share,
      teacherHiddenFromPeers: r.teacher_hidden_from_peers,
      allowSubmitAfterPeerView: r.allow_submit_after_peer_view,
      submittedAfterPeerView: r.active_submitted_after_peer_view === true,
      activeSummary: r.active_summary || '',
      activeImageCount: r.active_image_count || 0,
      lastSubmittedAt: r.last_submitted_at,
      lastGradedAt: r.last_graded_at,
      lastGradedByUsername: r.last_graded_by_username || '',
    })),
  };
}

async function getWorkbenchCounts(actor, query = {}) {
  assertPerm(actor, 'course.grade');
  const gradableCourseIds = await courseRepo.listGradableCourseIds(actor);
  let filterCourseId = null;
  if (query.courseId) {
    filterCourseId = parsePositiveId(query.courseId, '课程');
    if (gradableCourseIds.indexOf(filterCourseId) < 0) {
      throw createError(403, '无权查看该课程的待批改统计', 'course_grade_denied');
    }
  }
  const counts = await courseRepo.countWorkbenchHomeworks({
    courseIds: gradableCourseIds,
    courseId: filterCourseId,
  });
  return { counts };
}

async function getWorkbenchHomeworkDetail(actor, rawHomeworkId) {
  assertPerm(actor, 'course.grade');
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');
  const hw = await courseRepo.findHomeworkById(homeworkId);
  if (!hw) throw createError(404, '作业不存在');

  const { course, staffRole } = await requireCourseGrader(actor, hw.course_id);
  const lesson = await courseRepo.findLessonInCourse(hw.course_id, hw.lesson_id);
  const [attempts, studentUser, gradableCourseIds] = await Promise.all([
    courseRepo.listAttemptsAndReviewsByHomework(hw.id),
    courseRepo.findUserBySubjectId(hw.student_subject_id),
    courseRepo.listGradableCourseIds(actor),
  ]);
  const nextPendingHomeworkId = await courseRepo.findNextSubmittedHomeworkId({
    courseIds: gradableCourseIds,
    excludeHomeworkId: hw.id,
  });

  return {
    homework: {
      id: hw.id,
      courseId: hw.course_id,
      lessonId: hw.lesson_id,
      courseTitle: course.title,
      lessonTitle: lesson ? lesson.title : hw.lesson_title_snapshot,
      assignmentPromptMd: lesson ? (lesson.assignment_prompt_md || '') : (hw.assignment_prompt_snapshot || ''),
      studentUsername: hw.student_username,
      studentNickname: (studentUser && studentUser.nickname) || hw.student_username,
      status: hw.status,
      gradeLevel: hw.grade_level,
      lastAllocatedAttemptNo: hw.last_allocated_attempt_no,
      activeAttemptNo: hw.active_attempt_no,
      latestPassedAttemptNo: hw.latest_passed_attempt_no,
      studentOptOutPeerShare: hw.student_opt_out_peer_share,
      teacherHiddenFromPeers: hw.teacher_hidden_from_peers,
      allowSubmitAfterPeerView: hw.allow_submit_after_peer_view,
      teacherDraftAttemptNo: hw.teacher_draft_attempt_no,
      teacherDraftMd: hw.teacher_draft_md || '',
      teacherDraftResult: hw.teacher_draft_result || null,
      teacherDraftRevision: Number(hw.teacher_draft_revision),
      teacherDraftUpdatedBy: hw.teacher_draft_updated_by || '',
      teacherDraftUpdatedAt: hw.teacher_draft_updated_at,
      lastSubmittedAt: hw.last_submitted_at,
      lastGradedAt: hw.last_graded_at,
      lastGradedByUsername: hw.last_graded_by_username || '',
      canManageCourse: rules.canManageCourse(actor, course, staffRole),
      attempts: attempts.map((a) => ({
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
          reviewerUsername: r.reviewer_username,
          reviewerName: r.reviewer_nickname || r.reviewer_username,
          createdAt: r.created_at,
        })),
      })),
    },
    nextPendingHomeworkId,
  };
}

async function saveTeacherDraft(actor, rawHomeworkId, body) {
  assertPerm(actor, 'course.grade');
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');
  const targetAttemptNo = parsePositiveInt(body && body.targetAttemptNo, 'targetAttemptNo');
  const expectedRevision = parseNonNegInt(body && body.expectedTeacherDraftRevision, 'expectedTeacherDraftRevision');
  const draftMd = String((body && body.teacherDraftMd) || '');
  if (draftMd.length > 100000) throw createError(400, '评语草稿长度不能超过 100000 字符');
  const draftResult = body && body.teacherDraftResult ? String(body.teacherDraftResult) : null;
  if (draftResult && !rules.REVIEW_RESULTS.has(draftResult)) {
    throw createError(400, '无效的批改结论');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const hw = await courseRepo.lockHomeworkById(homeworkId, client);
    if (!hw) throw createError(404, '作业不存在');
    await requireCourseGrader(actor, hw.course_id, client);

    if (hw.status !== 'submitted' || Number(hw.active_attempt_no) !== targetAttemptNo) {
      throw createError(409, '目标提交轮次已变化（学员可能已撤回或重交新轮次），请刷新工作台', 'attempt_mismatch', {
        currentStatus: hw.status,
        activeAttemptNo: hw.active_attempt_no,
      });
    }
    if (Number(hw.teacher_draft_revision) !== expectedRevision) {
      throw createError(409, '批改草稿已被更新，请刷新后重试', 'revision_conflict', {
        currentTeacherDraftRevision: Number(hw.teacher_draft_revision),
      });
    }

    const isEmpty = !draftMd.trim() && !draftResult;
    const updated = await courseRepo.updateTeacherDraft(hw.id, {
      teacherDraftAttemptNo: isEmpty ? null : targetAttemptNo,
      teacherDraftMd: draftMd,
      teacherDraftResult: draftResult,
      updatedBy: actor.username,
    }, client);

    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: draftMd,
      refKind: 'teacher_draft',
      refId: hw.id,
      courseId: hw.course_id,
      lessonId: hw.lesson_id,
      homeworkId: hw.id,
    });

    await txControl.commit(client);
    return {
      homeworkId: updated.id,
      teacherDraftAttemptNo: updated.teacher_draft_attempt_no,
      teacherDraftMd: updated.teacher_draft_md,
      teacherDraftResult: updated.teacher_draft_result,
      teacherDraftRevision: Number(updated.teacher_draft_revision),
    };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function gradeHomework(actor, rawHomeworkId, body) {
  assertPerm(actor, 'course.grade');
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');
  const targetAttemptNo = parsePositiveInt(body && body.targetAttemptNo, 'targetAttemptNo');
  const expectedRevision = parseNonNegInt(body && body.expectedTeacherDraftRevision, 'expectedTeacherDraftRevision');
  const reviewClientRequestId = String((body && body.reviewClientRequestId) || '').trim();
  if (!reviewClientRequestId || reviewClientRequestId.length > 64) {
    throw createError(400, '缺少有效的批改幂等键 reviewClientRequestId', 'invalid_client_request_id');
  }
  const reviewResult = String((body && body.reviewResult) || '');
  if (!rules.REVIEW_RESULTS.has(reviewResult)) {
    throw createError(400, '无效的批改结论（仅支持 excellent / pass / needs_revision）');
  }
  const reviewMarkdown = String((body && body.reviewMarkdown) || '').trim();
  if (!reviewMarkdown) throw createError(400, '批改评语不能为空');
  if (reviewMarkdown.length > 100000) throw createError(400, '评语长度不能超过 100000 字符');

  const contentHash = rules.sha256Hex(reviewResult + '\n' + reviewMarkdown);
  const actorSub = rules.actorSubjectId(actor);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const hw = await courseRepo.lockHomeworkById(homeworkId, client);
    if (!hw) throw createError(404, '作业不存在');
    const { course } = await requireCourseGrader(actor, hw.course_id, client);
    const lesson = await courseRepo.findLessonInCourse(hw.course_id, hw.lesson_id, client);

    const attempt = await courseRepo.findAttemptByNo(hw.id, targetAttemptNo, client);
    if (!attempt) {
      throw createError(409, '目标提交轮次不存在', 'attempt_mismatch');
    }

    // 幂等重放优先判断
    const existingReview = await courseRepo.findReviewByClientRequest(attempt.id, reviewClientRequestId, client);
    if (existingReview) {
      if (existingReview.content_hash !== contentHash) {
        throw createError(409, '批改幂等键冲突：同一 reviewClientRequestId 传入了不同评语', 'idempotency_conflict');
      }
      await txControl.commit(client);
      const gradableCourseIds = await courseRepo.listGradableCourseIds(actor);
      const nextPendingHomeworkId = await courseRepo.findNextSubmittedHomeworkId({
        courseIds: gradableCourseIds,
        excludeHomeworkId: hw.id,
      });
      return {
        idempotentReplay: true,
        review: existingReview,
        homeworkStatus: hw.status,
        gradeLevel: hw.grade_level,
        nextPendingHomeworkId,
      };
    }

    if (hw.status !== 'submitted' || Number(hw.active_attempt_no) !== targetAttemptNo || attempt.attempt_state !== 'submitted') {
      throw createError(409, '目标轮次状态已变更（可能已撤回、已批改或已重交新轮次）', 'attempt_mismatch', {
        currentStatus: hw.status,
        activeAttemptNo: hw.active_attempt_no,
      });
    }
    if (Number(hw.teacher_draft_revision) !== expectedRevision) {
      throw createError(409, '批改草稿版本冲突，请刷新后重试', 'revision_conflict', {
        currentTeacherDraftRevision: Number(hw.teacher_draft_revision),
      });
    }

    const review = await courseRepo.insertReview({
      homeworkId: hw.id,
      attemptId: attempt.id,
      attemptNo: targetAttemptNo,
      versionNo: 1,
      revisionKind: 'initial',
      reviewResult,
      reviewMarkdown,
      contentHash,
      reviewerSubjectId: actorSub,
      reviewerUsername: actor.username,
      clientRequestId: reviewClientRequestId,
    }, client);

    await courseRepo.markAttemptReviewed(attempt.id, 1, reviewResult, client);

    const isNeedsRevision = reviewResult === 'needs_revision';
    const updatedHw = await courseRepo.updateHomeworkOnGrade(hw.id, {
      targetAttemptNo,
      reviewResult,
      prefillStudentDraft: isNeedsRevision ? (attempt.content_markdown || '') : '',
      reviewerSubjectId: actorSub,
      reviewerUsername: actor.username,
    }, client);

    // 绑定不可变评语永久附件引用，清空老师临时草稿引用
    await attachmentService.bindPermanentMarkdownRefs(client, {
      actor,
      markdown: reviewMarkdown,
      refKind: 'homework_review',
      refId: review.id,
      courseId: hw.course_id,
      lessonId: hw.lesson_id,
      homeworkId: hw.id,
    });
    await attachmentService.syncMutableMarkdownRefs(client, {
      actor,
      markdown: '',
      refKind: 'teacher_draft',
      refId: hw.id,
      courseId: hw.course_id,
      lessonId: hw.lesson_id,
      homeworkId: hw.id,
    });
    if (isNeedsRevision) {
      // 将被退回轮次的原文同步进 student_draft 引用，便于学生就地修订图片
      const studentActorProxy = { subjectId: hw.student_subject_id };
      await attachmentService.syncMutableMarkdownRefs(client, {
        actor: studentActorProxy,
        markdown: attempt.content_markdown || '',
        refKind: 'student_draft',
        refId: hw.id,
        courseId: hw.course_id,
        lessonId: hw.lesson_id,
        homeworkId: hw.id,
      });
    } else {
      // 通过（pass / excellent）：同事务自动标记课时 completed
      await courseRepo.setLessonCompletion(hw.course_id, hw.lesson_id, hw.student_subject_id, true, client);
    }

    // 同事务失效该轮待批改工作台通知，并向学员投递精确带 attempt 的批改通知
    await notificationService.invalidateCourseWorkbenchByAttempt(client, hw.id, targetAttemptNo, 'graded');
    const studentAccount = await courseRepo.findUserBySubjectId(hw.student_subject_id, client);
    const noticeRes = await notificationService.createCourseHomeworkReviewNotice(client, {
      courseId: hw.course_id,
      lessonId: hw.lesson_id,
      homeworkId: hw.id,
      attemptNo: targetAttemptNo,
      reviewVersionNo: 1,
      revisionKind: 'initial',
      reviewResult,
      courseTitle: course.title,
      lessonTitle: lesson ? lesson.title : hw.lesson_title_snapshot,
      studentAccount,
    });

    await txControl.commit(client);

    if (studentAccount && studentAccount.username) {
      require('../services/siteAnalytics').recordServerEvent('feature_result', {
        pageKey: 'courses.lesson', featureKey: 'courses', actionKey: 'course_homework_grade',
        resultStatus: 'delivered', targetType: 'lesson', targetCode: hw.lesson_id,
        flowType: 'course_homework', flowId: hw.id, module: 'courses',
      }, {
        targetUsername: studentAccount.username,
        dedupeKey: `hw-grade:${hw.id}:a${targetAttemptNo}`,
      }).catch(() => {});
    }

    const gradableCourseIds = await courseRepo.listGradableCourseIds(actor);
    const nextPendingHomeworkId = await courseRepo.findNextSubmittedHomeworkId({
      courseIds: gradableCourseIds,
      excludeHomeworkId: hw.id,
    });

    return {
      idempotentReplay: false,
      review,
      homeworkStatus: updatedHw.status,
      gradeLevel: updatedHw.grade_level,
      studentNotified: (noticeRes.notified || 0) > 0,
      nextPendingHomeworkId,
    };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function appendReviewErrata(actor, rawHomeworkId, body) {
  assertPerm(actor, 'course.grade');
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');
  const targetAttemptNo = parsePositiveInt(body && body.targetAttemptNo, 'targetAttemptNo');
  const expectedLatestReviewVersion = parsePositiveInt(body && body.expectedLatestReviewVersion, 'expectedLatestReviewVersion');
  const reviewClientRequestId = String((body && body.reviewClientRequestId) || '').trim();
  if (!reviewClientRequestId || reviewClientRequestId.length > 64) {
    throw createError(400, '缺少有效的勘误幂等键 reviewClientRequestId', 'invalid_client_request_id');
  }
  const reviewMarkdown = String((body && body.reviewMarkdown) || '').trim();
  if (!reviewMarkdown) throw createError(400, '勘误评语不能为空');
  if (reviewMarkdown.length > 100000) throw createError(400, '勘误评语长度不能超过 100000 字符');
  const notifyStudent = body && body.notifyStudent !== false;

  const actorSub = rules.actorSubjectId(actor);
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const hw = await courseRepo.lockHomeworkById(homeworkId, client);
    if (!hw) throw createError(404, '作业不存在');
    const { course } = await requireCourseGrader(actor, hw.course_id, client);
    const lesson = await courseRepo.findLessonInCourse(hw.course_id, hw.lesson_id, client);

    const attempt = await courseRepo.findAttemptByNo(hw.id, targetAttemptNo, client);
    if (!attempt || attempt.attempt_state !== 'reviewed' || attempt.latest_review_version < 1) {
      throw createError(409, '仅可对已发布初评的轮次追加评语勘误', 'attempt_not_reviewed');
    }

    const requestedResult = body && body.reviewResult ? String(body.reviewResult) : attempt.latest_review_result;
    if (!rules.REVIEW_RESULTS.has(requestedResult)) {
      throw createError(400, '无效的批改结论');
    }
    // passed 状态严禁降级为 needs_revision
    if (hw.status === 'passed' && requestedResult === 'needs_revision') {
      throw createError(400, '已通过作业追加勘误时禁止降级为「打回订正」', 'cannot_downgrade_passed');
    }
    // needs_revision 轮次勘误亦保持原结论，不跳过学生订正直接标通过
    if (attempt.latest_review_result === 'needs_revision' && requestedResult !== 'needs_revision') {
      throw createError(400, '已打回轮次勘误仅可补充说明，不能直接改判通过', 'cannot_upgrade_needs_revision');
    }

    const contentHash = rules.sha256Hex('errata\n' + requestedResult + '\n' + reviewMarkdown);

    const existing = await courseRepo.findReviewByClientRequest(attempt.id, reviewClientRequestId, client);
    if (existing) {
      if (existing.content_hash !== contentHash) {
        throw createError(409, '勘误幂等键冲突', 'idempotency_conflict');
      }
      await txControl.commit(client);
      return { idempotentReplay: true, review: existing };
    }

    if (Number(attempt.latest_review_version) !== expectedLatestReviewVersion) {
      throw createError(409, '该轮评语已有更新版本，请刷新后再追加勘误', 'review_version_conflict', {
        currentLatestReviewVersion: Number(attempt.latest_review_version),
      });
    }

    const nextVersion = expectedLatestReviewVersion + 1;
    const review = await courseRepo.insertReview({
      homeworkId: hw.id,
      attemptId: attempt.id,
      attemptNo: targetAttemptNo,
      versionNo: nextVersion,
      revisionKind: 'errata',
      reviewResult: requestedResult,
      reviewMarkdown,
      contentHash,
      reviewerSubjectId: actorSub,
      reviewerUsername: actor.username,
      clientRequestId: reviewClientRequestId,
    }, client);

    await courseRepo.markAttemptReviewed(attempt.id, nextVersion, requestedResult, client);

    const nextGradeLevel = (hw.status === 'passed' && Number(hw.latest_passed_attempt_no) === targetAttemptNo)
      ? requestedResult
      : null;
    await courseRepo.updateHomeworkOnErrata(hw.id, {
      nextGradeLevel,
      reviewerSubjectId: actorSub,
      reviewerUsername: actor.username,
    }, client);

    // 绑定新版勘误评语的永久附件引用（不删除旧版 v1 的永久引用，保证学生本人历史回看完整）
    await attachmentService.bindPermanentMarkdownRefs(client, {
      actor,
      markdown: reviewMarkdown,
      refKind: 'homework_review',
      refId: review.id,
      courseId: hw.course_id,
      lessonId: hw.lesson_id,
      homeworkId: hw.id,
    });

    if (notifyStudent) {
      const studentAccount = await courseRepo.findUserBySubjectId(hw.student_subject_id, client);
      await notificationService.createCourseHomeworkReviewNotice(client, {
        courseId: hw.course_id,
        lessonId: hw.lesson_id,
        homeworkId: hw.id,
        attemptNo: targetAttemptNo,
        reviewVersionNo: nextVersion,
        revisionKind: 'errata',
        reviewResult: requestedResult,
        courseTitle: course.title,
        lessonTitle: lesson ? lesson.title : hw.lesson_title_snapshot,
        studentAccount,
      });
    }

    await txControl.commit(client);
    return { idempotentReplay: false, review };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function moderateHomework(actor, rawHomeworkId, body, reqMeta = {}) {
  const homeworkId = parsePositiveId(rawHomeworkId, '作业');
  const hasHide = body && typeof body.teacherHiddenFromPeers === 'boolean';
  const hasAllowPeerSubmit = body && typeof body.allowSubmitAfterPeerView === 'boolean';
  if (!hasHide && !hasAllowPeerSubmit) {
    throw createError(400, '请指定要更新的管控开关');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const hw = await courseRepo.lockHomeworkById(homeworkId, client);
    if (!hw) throw createError(404, '作业不存在');

    if (hasHide) {
      await requireCourseGrader(actor, hw.course_id, client);
    }
    if (hasAllowPeerSubmit) {
      await requireCourseManager(actor, hw.course_id, client);
    }

    const updated = await courseRepo.updateHomeworkModeration(hw.id, {
      teacherHiddenFromPeers: hasHide ? body.teacherHiddenFromPeers : undefined,
      allowSubmitAfterPeerView: hasAllowPeerSubmit ? body.allowSubmitAfterPeerView : undefined,
    }, client);

    await accessControl.auditStrict(client, {
      actor: actor.username,
      action: 'course_homework_moderation',
      target: 'homework:' + hw.id,
      requestId: reqMeta.requestId || '',
      detail: '更新课程作业管控开关',
      metadata: {
        teacherHiddenFromPeers: updated.teacher_hidden_from_peers,
        allowSubmitAfterPeerView: updated.allow_submit_after_peer_view,
      },
    });
    await txControl.commit(client);
    return {
      homeworkId: updated.id,
      teacherHiddenFromPeers: updated.teacher_hidden_from_peers,
      allowSubmitAfterPeerView: updated.allow_submit_after_peer_view,
    };
  } catch (err) {
    await txControl.rollback(client).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  listAdminCourses,
  getAdminCourseDetail,
  createCourse,
  updateCourse,
  deleteCourse,
  searchSelectableUsers,
  resolveBilibiliVideoMeta,
  setVideoMetaFetcher,
  listStaff,
  addStaff,
  updateStaff,
  removeStaff,
  listEnrollments,
  addEnrollment,
  updateEnrollment,
  createChapter,
  updateChapter,
  deleteChapter,
  createLesson,
  updateLesson,
  deleteLesson,
  setLessonSubmissionState,
  setLessonPeerShareState,
  listWorkbenchHomeworks,
  getWorkbenchCounts,
  getWorkbenchHomeworkDetail,
  saveTeacherDraft,
  gradeHomework,
  appendReviewErrata,
  moderateHomework,
};

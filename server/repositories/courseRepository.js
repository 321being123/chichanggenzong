// ========== 在线课程与作业批改核心仓储（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §5、§6、§7.1–§7.2。
// 职责（repository 层，唯一 SQL 落点）：
// 承载 courses / course_staff_assignments / course_chapters / course_lessons /
// course_enrollments / course_lesson_progress / course_lesson_peer_views /
// course_homeworks / course_homework_attempts / course_homework_reviews 全部 SQL 读写与行锁。
'use strict';

const { pool } = require('../db/connection');
const rules = require('../domain/courseRules');

function dbOf(client) {
  return client || pool;
}

// ---------- 1. 实时访问上下文（会员有效期 / 课程员工角色 / 单课白名单 / 公开答案浏览留痕） ----------

async function isPaidMemberActive(subjectId, client) {
  if (!subjectId) return false;
  const { rows } = await dbOf(client).query(
    `SELECT 1
       FROM public.auth_member_roles mr
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
      WHERE mr.subject_id = $1::uuid
        AND (mr.role_code = 'custom.paid_member' OR mr.source = 'membership')
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      LIMIT 1`,
    [subjectId]
  );
  return rows.length > 0;
}

async function getCourseStaffRole(courseId, subjectId, client) {
  if (!courseId || !subjectId) return null;
  const { rows } = await dbOf(client).query(
    `SELECT staff_role
       FROM public.course_staff_assignments
      WHERE course_id = $1::bigint AND subject_id = $2::uuid
      LIMIT 1`,
    [courseId, subjectId]
  );
  return rows[0] ? rows[0].staff_role : null;
}

async function isCourseEnrollmentActive(courseId, subjectId, client) {
  if (!courseId || !subjectId) return false;
  const { rows } = await dbOf(client).query(
    `SELECT 1
       FROM public.course_enrollments
      WHERE course_id = $1::bigint
        AND subject_id = $2::uuid
        AND status = 'active'
        AND (expires_at IS NULL OR expires_at > now())
      LIMIT 1`,
    [courseId, subjectId]
  );
  return rows.length > 0;
}

async function hasViewedLessonPeers(lessonId, subjectId, client) {
  if (!lessonId || !subjectId) return false;
  const { rows } = await dbOf(client).query(
    `SELECT 1
       FROM public.course_lesson_peer_views
      WHERE lesson_id = $1::bigint AND viewer_subject_id = $2::uuid
      LIMIT 1`,
    [lessonId, subjectId]
  );
  return rows.length > 0;
}

// 批量加载查看者在若干课程上的实时访问上下文（供列表投影与附件鉴权使用）
async function loadViewerCourseAccessMap(actor, courseIds, client) {
  const map = new Map();
  const ids = Array.from(new Set((courseIds || []).map(String).filter(Boolean)));
  if (!ids.length) return map;

  const sub = rules.actorSubjectId(actor);
  if (!sub) {
    ids.forEach((cid) => map.set(cid, { staffRole: null, paidMemberActive: false, courseEnrollmentActive: false }));
    return map;
  }

  const db = dbOf(client);
  let paidActive;
  let staffRes;
  let enrollRes;
  if (client) {
    paidActive = await isPaidMemberActive(sub, db);
    staffRes = await db.query(
      `SELECT course_id::text AS course_id, staff_role
         FROM public.course_staff_assignments
        WHERE subject_id = $1::uuid AND course_id = ANY($2::bigint[])`,
      [sub, ids]
    );
    enrollRes = await db.query(
      `SELECT course_id::text AS course_id
         FROM public.course_enrollments
        WHERE subject_id = $1::uuid
          AND course_id = ANY($2::bigint[])
          AND status = 'active'
          AND (expires_at IS NULL OR expires_at > now())`,
      [sub, ids]
    );
  } else {
    [paidActive, staffRes, enrollRes] = await Promise.all([
      isPaidMemberActive(sub, db),
      db.query(
        `SELECT course_id::text AS course_id, staff_role
           FROM public.course_staff_assignments
          WHERE subject_id = $1::uuid AND course_id = ANY($2::bigint[])`,
        [sub, ids]
      ),
      db.query(
        `SELECT course_id::text AS course_id
           FROM public.course_enrollments
          WHERE subject_id = $1::uuid
            AND course_id = ANY($2::bigint[])
            AND status = 'active'
            AND (expires_at IS NULL OR expires_at > now())`,
        [sub, ids]
      ),
    ]);
  }

  const staffByCourse = new Map(staffRes.rows.map((r) => [r.course_id, r.staff_role]));
  const enrollSet = new Set(enrollRes.rows.map((r) => r.course_id));
  ids.forEach((cid) => {
    map.set(cid, {
      staffRole: staffByCourse.get(cid) || null,
      paidMemberActive: paidActive,
      courseEnrollmentActive: enrollSet.has(cid),
    });
  });
  return map;
}

async function loadLessonAccessContext(actor, courseId, lessonId, client) {
  const sub = rules.actorSubjectId(actor);
  if (!sub) {
    return { staffRole: null, paidMemberActive: false, courseEnrollmentActive: false, hasViewedPeers: false };
  }
  const db = dbOf(client);
  if (client) {
    const paidMemberActive = await isPaidMemberActive(sub, db);
    const staffRole = await getCourseStaffRole(courseId, sub, db);
    const courseEnrollmentActive = await isCourseEnrollmentActive(courseId, sub, db);
    const hasViewedPeers = lessonId ? await hasViewedLessonPeers(lessonId, sub, db) : false;
    return { staffRole, paidMemberActive, courseEnrollmentActive, hasViewedPeers };
  }
  const [paidMemberActive, staffRole, courseEnrollmentActive, hasViewedPeers] = await Promise.all([
    isPaidMemberActive(sub, db),
    getCourseStaffRole(courseId, sub, db),
    isCourseEnrollmentActive(courseId, sub, db),
    lessonId ? hasViewedLessonPeers(lessonId, sub, db) : Promise.resolve(false),
  ]);
  return { staffRole, paidMemberActive, courseEnrollmentActive, hasViewedPeers };
}

// ---------- 2. 课程、章节、课时查询与管理 ----------

async function findCourseById(courseId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, title, summary, access_level, status, show_bilibili_link,
            sort_order, revision::text AS revision,
            created_by_subject_id::text AS created_by_subject_id, created_by_username,
            published_at, archived_at, created_at, updated_at
       FROM public.courses
      WHERE id = $1::bigint`,
    [courseId]
  );
  return rows[0] || null;
}

async function lockCourseById(courseId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, title, summary, access_level, status, show_bilibili_link,
            sort_order, revision::text AS revision,
            created_by_subject_id::text AS created_by_subject_id, created_by_username,
            published_at, archived_at, created_at, updated_at
       FROM public.courses
      WHERE id = $1::bigint
      FOR UPDATE`,
    [courseId]
  );
  return rows[0] || null;
}

async function listPublishedCourses(client) {
  const { rows } = await dbOf(client).query(
    `SELECT c.id::text AS id, c.title, c.summary, c.access_level, c.status, c.show_bilibili_link,
            c.sort_order, c.published_at, c.created_at, c.updated_at,
            (SELECT count(*)::int FROM public.course_lessons l
              WHERE l.course_id = c.id AND l.status = 'published') AS lesson_count,
            (SELECT count(*)::int FROM public.course_lessons l
              WHERE l.course_id = c.id AND l.status = 'published' AND l.is_free_preview = TRUE) AS preview_count
       FROM public.courses c
      WHERE c.status = 'published'
      ORDER BY c.sort_order ASC, c.id ASC`
  );
  return rows;
}

async function listStudentCourseProgressSummary(subjectId, courseIds, client) {
  if (!subjectId || !courseIds.length) return new Map();
  const { rows } = await dbOf(client).query(
    `SELECT
       c.id::text AS course_id,
       (SELECT count(*)::int FROM public.course_lesson_progress p
          JOIN public.course_lessons l ON l.id = p.lesson_id
         WHERE p.subject_id = $1::uuid AND p.course_id = c.id
           AND p.state = 'completed' AND l.status = 'published') AS completed_lessons,
       (SELECT p.lesson_id::text FROM public.course_lesson_progress p
          JOIN public.course_lessons l ON l.id = p.lesson_id
         WHERE p.subject_id = $1::uuid AND p.course_id = c.id AND l.status = 'published'
         ORDER BY p.last_viewed_at DESC LIMIT 1) AS last_lesson_id,
       (SELECT count(*)::int FROM public.course_homeworks h
         WHERE h.student_subject_id = $1::uuid AND h.course_id = c.id
           AND h.status IN ('draft','needs_revision')) AS pending_homework_count,
       (SELECT count(*)::int FROM public.course_homeworks h
         WHERE h.student_subject_id = $1::uuid AND h.course_id = c.id
           AND h.status = 'passed') AS passed_homework_count
     FROM public.courses c
    WHERE c.id = ANY($2::bigint[])`,
    [subjectId, courseIds]
  );
  return new Map(rows.map((r) => [r.course_id, r]));
}

async function listChaptersByCourse(courseId, includeNonPublished, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, course_id::text AS course_id, title, status, sort_order,
            revision::text AS revision, created_at, updated_at
       FROM public.course_chapters
      WHERE course_id = $1::bigint
        AND ($2::boolean = TRUE OR status = 'published')
      ORDER BY sort_order ASC, id ASC`,
    [courseId, !!includeNonPublished]
  );
  return rows;
}

async function listLessonsByCourse(courseId, includeNonPublished, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, course_id::text AS course_id, chapter_id::text AS chapter_id,
            title, status, is_free_preview,
            delivery_mode, media_pack_key, media_updated_at,
            video_bvid, video_page, video_start_sec, video_duration_label,
            assignment_mode, submission_state, allow_revision_after_close, submission_closed_at,
            peer_share_state, peer_shared_at, peer_share_override_reason,
            sort_order, revision::text AS revision, created_at, updated_at
       FROM public.course_lessons
      WHERE course_id = $1::bigint
        AND ($2::boolean = TRUE OR status = 'published')
      ORDER BY sort_order ASC, id ASC`,
    [courseId, !!includeNonPublished]
  );
  return rows;
}

async function findChapterInCourse(courseId, chapterId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, course_id::text AS course_id, title, status, sort_order,
            revision::text AS revision, created_at, updated_at
       FROM public.course_chapters
      WHERE id = $1::bigint AND course_id = $2::bigint`,
    [chapterId, courseId]
  );
  return rows[0] || null;
}

async function findLessonInCourse(courseId, lessonId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, course_id::text AS course_id, chapter_id::text AS chapter_id,
            title, status, is_free_preview,
            delivery_mode, media_pack_key, media_manifest_json, inline_exercises_json, media_updated_at,
            video_bvid, video_page, video_start_sec, video_duration_label,
            lecture_markdown, assignment_mode, assignment_prompt_md,
            submission_state, allow_revision_after_close, submission_closed_at,
            peer_share_state, peer_shared_at, peer_shared_by_subject_id::text AS peer_shared_by_subject_id,
            peer_share_override_reason,
            sort_order, revision::text AS revision, created_at, updated_at
       FROM public.course_lessons
      WHERE id = $1::bigint AND course_id = $2::bigint`,
    [lessonId, courseId]
  );
  return rows[0] || null;
}

async function lockLessonInCourse(courseId, lessonId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, course_id::text AS course_id, chapter_id::text AS chapter_id,
            title, status, is_free_preview,
            video_bvid, video_page, video_start_sec, video_duration_label,
            lecture_markdown, assignment_mode, assignment_prompt_md,
            submission_state, allow_revision_after_close, submission_closed_at,
            peer_share_state, peer_shared_at, peer_shared_by_subject_id::text AS peer_shared_by_subject_id,
            peer_share_override_reason,
            sort_order, revision::text AS revision, created_at, updated_at
       FROM public.course_lessons
      WHERE id = $1::bigint AND course_id = $2::bigint
      FOR UPDATE`,
    [lessonId, courseId]
  );
  return rows[0] || null;
}

async function createCourse(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.courses
       (title, summary, access_level, status, show_bilibili_link, sort_order,
        created_by_subject_id, created_by_username, published_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $4 = 'published' THEN now() ELSE NULL END)
     RETURNING id::text AS id, title, summary, access_level, status, show_bilibili_link,
               sort_order, revision::text AS revision,
               created_by_subject_id::text AS created_by_subject_id, created_by_username,
               published_at, archived_at, created_at, updated_at`,
    [data.title, data.summary || '', data.accessLevel || 'paid_member', data.status || 'draft',
      data.showBilibiliLink !== false, data.sortOrder || 0,
      data.createdBySubjectId, data.createdByUsername || '']
  );
  return rows[0];
}

async function updateCourse(courseId, patch, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.courses
        SET title = COALESCE($2, title),
            summary = COALESCE($3, summary),
            access_level = COALESCE($4, access_level),
            status = COALESCE($5, status),
            show_bilibili_link = COALESCE($6, show_bilibili_link),
            sort_order = COALESCE($7, sort_order),
            published_at = CASE
              WHEN $5 = 'published' AND published_at IS NULL THEN now()
              ELSE published_at
            END,
            archived_at = CASE
              WHEN $5 = 'archived' THEN COALESCE(archived_at, now())
              WHEN $5 IN ('draft','published') THEN NULL
              ELSE archived_at
            END,
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING id::text AS id, title, summary, access_level, status, show_bilibili_link,
                sort_order, revision::text AS revision,
                created_by_subject_id::text AS created_by_subject_id, created_by_username,
                published_at, archived_at, created_at, updated_at`,
    [courseId,
      patch.title !== undefined ? patch.title : null,
      patch.summary !== undefined ? patch.summary : null,
      patch.accessLevel !== undefined ? patch.accessLevel : null,
      patch.status !== undefined ? patch.status : null,
      patch.showBilibiliLink !== undefined ? patch.showBilibiliLink : null,
      patch.sortOrder !== undefined ? patch.sortOrder : null]
  );
  return rows[0] || null;
}

async function createChapter(courseId, data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_chapters (course_id, title, status, sort_order)
     VALUES ($1::bigint, $2, $3, $4)
     RETURNING id::text AS id, course_id::text AS course_id, title, status, sort_order,
               revision::text AS revision, created_at, updated_at`,
    [courseId, data.title, data.status || 'published', data.sortOrder || 0]
  );
  return rows[0];
}

async function updateChapter(courseId, chapterId, patch, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_chapters
        SET title = COALESCE($3, title),
            status = COALESCE($4, status),
            sort_order = COALESCE($5, sort_order),
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, title, status, sort_order,
                revision::text AS revision, created_at, updated_at`,
    [chapterId, courseId,
      patch.title !== undefined ? patch.title : null,
      patch.status !== undefined ? patch.status : null,
      patch.sortOrder !== undefined ? patch.sortOrder : null]
  );
  return rows[0] || null;
}

async function createLesson(courseId, data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lessons
       (course_id, chapter_id, title, status, is_free_preview,
        video_bvid, video_page, video_start_sec, video_duration_label,
        lecture_markdown, assignment_mode, assignment_prompt_md, sort_order)
     VALUES ($1::bigint,$2::bigint,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING id::text AS id, course_id::text AS course_id, chapter_id::text AS chapter_id,
               title, status, is_free_preview,
               video_bvid, video_page, video_start_sec, video_duration_label,
               lecture_markdown, assignment_mode, assignment_prompt_md,
               submission_state, allow_revision_after_close, submission_closed_at,
               peer_share_state, peer_shared_at, peer_share_override_reason,
               sort_order, revision::text AS revision, created_at, updated_at`,
    [courseId, data.chapterId, data.title, data.status || 'draft', !!data.isFreePreview,
      data.videoBvid || null, data.videoPage || 1, data.videoStartSec || 0, data.videoDurationLabel || '',
      data.lectureMarkdown || '', data.assignmentMode || 'none', data.assignmentPromptMd || '',
      data.sortOrder || 0]
  );
  return rows[0];
}

async function updateLesson(courseId, lessonId, patch, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_lessons
        SET chapter_id = COALESCE($3::bigint, chapter_id),
            title = COALESCE($4, title),
            status = COALESCE($5, status),
            is_free_preview = COALESCE($6, is_free_preview),
            video_bvid = CASE WHEN $7::boolean THEN $8 ELSE video_bvid END,
            video_page = COALESCE($9, video_page),
            video_start_sec = COALESCE($10, video_start_sec),
            video_duration_label = COALESCE($11, video_duration_label),
            lecture_markdown = COALESCE($12, lecture_markdown),
            assignment_mode = COALESCE($13, assignment_mode),
            assignment_prompt_md = COALESCE($14, assignment_prompt_md),
            sort_order = COALESCE($15, sort_order),
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, chapter_id::text AS chapter_id,
                title, status, is_free_preview,
                video_bvid, video_page, video_start_sec, video_duration_label,
                lecture_markdown, assignment_mode, assignment_prompt_md,
                submission_state, allow_revision_after_close, submission_closed_at,
                peer_share_state, peer_shared_at, peer_share_override_reason,
                sort_order, revision::text AS revision, created_at, updated_at`,
    [lessonId, courseId,
      patch.chapterId !== undefined ? patch.chapterId : null,
      patch.title !== undefined ? patch.title : null,
      patch.status !== undefined ? patch.status : null,
      patch.isFreePreview !== undefined ? patch.isFreePreview : null,
      patch.videoUpdated === true,
      patch.videoBvid !== undefined ? patch.videoBvid : null,
      patch.videoPage !== undefined ? patch.videoPage : null,
      patch.videoStartSec !== undefined ? patch.videoStartSec : null,
      patch.videoDurationLabel !== undefined ? patch.videoDurationLabel : null,
      patch.lectureMarkdown !== undefined ? patch.lectureMarkdown : null,
      patch.assignmentMode !== undefined ? patch.assignmentMode : null,
      patch.assignmentPromptMd !== undefined ? patch.assignmentPromptMd : null,
      patch.sortOrder !== undefined ? patch.sortOrder : null]
  );
  return rows[0] || null;
}

// 归档禁删计数检查
async function countHomeworksInCourse(courseId, client) {
  const { rows } = await dbOf(client).query(
    'SELECT count(*)::int AS cnt FROM public.course_homeworks WHERE course_id = $1::bigint',
    [courseId]
  );
  return rows[0] ? rows[0].cnt : 0;
}

async function countHomeworksInChapter(chapterId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT count(*)::int AS cnt
       FROM public.course_homeworks h
       JOIN public.course_lessons l ON l.id = h.lesson_id
      WHERE l.chapter_id = $1::bigint`,
    [chapterId]
  );
  return rows[0] ? rows[0].cnt : 0;
}

async function countHomeworksInLesson(lessonId, client) {
  const { rows } = await dbOf(client).query(
    'SELECT count(*)::int AS cnt FROM public.course_homeworks WHERE lesson_id = $1::bigint',
    [lessonId]
  );
  return rows[0] ? rows[0].cnt : 0;
}

async function deleteLessonHard(courseId, lessonId, client) {
  const db = dbOf(client);
  await db.query('DELETE FROM public.course_lesson_progress WHERE lesson_id = $1::bigint', [lessonId]);
  await db.query('DELETE FROM public.course_lesson_peer_views WHERE lesson_id = $1::bigint', [lessonId]);
  await db.query(
    `DELETE FROM public.course_attachment_refs
      WHERE ref_kind IN ('lesson_lecture','lesson_prompt') AND ref_id = $1::bigint`,
    [lessonId]
  );
  const { rowCount } = await db.query(
    'DELETE FROM public.course_lessons WHERE id = $1::bigint AND course_id = $2::bigint',
    [lessonId, courseId]
  );
  return rowCount > 0;
}

async function deleteChapterHard(courseId, chapterId, client) {
  const db = dbOf(client);
  const { rows: lessons } = await db.query(
    'SELECT id::text AS id FROM public.course_lessons WHERE chapter_id = $1::bigint',
    [chapterId]
  );
  for (const l of lessons) {
    await deleteLessonHard(courseId, l.id, db);
  }
  const { rowCount } = await db.query(
    'DELETE FROM public.course_chapters WHERE id = $1::bigint AND course_id = $2::bigint',
    [chapterId, courseId]
  );
  return rowCount > 0;
}

async function deleteCourseHard(courseId, client) {
  const db = dbOf(client);
  const { rows: lessons } = await db.query(
    'SELECT id::text AS id FROM public.course_lessons WHERE course_id = $1::bigint',
    [courseId]
  );
  for (const l of lessons) {
    await deleteLessonHard(courseId, l.id, db);
  }
  await db.query('DELETE FROM public.course_chapters WHERE course_id = $1::bigint', [courseId]);
  const { rowCount } = await db.query('DELETE FROM public.courses WHERE id = $1::bigint', [courseId]);
  return rowCount > 0;
}

// ---------- 3. 课程工作人员与单课白名单 ----------

async function findActiveUserByUsername(username, client) {
  const { rows } = await dbOf(client).query(
    `SELECT username, COALESCE(NULLIF(btrim(nickname), ''), username) AS nickname,
            status, subject_id::text AS subject_id,
            COALESCE(extract(epoch FROM created_at)::text, '') AS identity
       FROM public.users
      WHERE username = $1`,
    [username]
  );
  return rows[0] || null;
}

// 供课程管理后台站内人员下拉选择器按用户名/昵称模糊搜索活跃用户（仅返回最小公开展示字段）
async function searchActiveUsers(keyword, limit, client) {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 30);
  const raw = String(keyword || '').trim().slice(0, 60);
  const escaped = raw.replace(/[\\%_]/g, (ch) => '\\' + ch);
  const containsPattern = escaped ? '%' + escaped + '%' : '';
  const prefixPattern = escaped ? escaped + '%' : '';
  const { rows } = await dbOf(client).query(
    `SELECT username,
            COALESCE(NULLIF(btrim(nickname), ''), username) AS nickname
       FROM public.users
      WHERE status = 'active'
        AND subject_id IS NOT NULL
        AND ($1::text = ''
             OR username ILIKE $2::text ESCAPE '\\'
             OR COALESCE(nickname, '') ILIKE $2::text ESCAPE '\\')
      ORDER BY
        CASE
          WHEN $1::text = '' THEN 0
          WHEN lower(username) = lower($1::text) THEN 0
          WHEN username ILIKE $3::text ESCAPE '\\' OR COALESCE(nickname, '') ILIKE $3::text ESCAPE '\\' THEN 1
          ELSE 2
        END,
        username ASC
      LIMIT $4::int`,
    [raw, containsPattern, prefixPattern, safeLimit]
  );
  return rows;
}

async function findUserBySubjectId(subjectId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT username, COALESCE(NULLIF(btrim(nickname), ''), username) AS nickname,
            status, subject_id::text AS subject_id, subject_id::text AS "subjectId",
            COALESCE(extract(epoch FROM created_at)::text, '') AS identity
       FROM public.users
      WHERE subject_id = $1::uuid`,
    [subjectId]
  );
  return rows[0] || null;
}

async function listCourseStaff(courseId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT s.id::text AS id, s.course_id::text AS course_id, s.subject_id::text AS subject_id,
            s.username, COALESCE(NULLIF(btrim(u.nickname), ''), s.username) AS nickname,
            s.staff_role, s.notify_on_submit, s.created_at, s.updated_at
       FROM public.course_staff_assignments s
       LEFT JOIN public.users u ON u.username = s.username
      WHERE s.course_id = $1::bigint
      ORDER BY CASE WHEN s.staff_role = 'manager' THEN 0 ELSE 1 END, s.id ASC`,
    [courseId]
  );
  return rows;
}

async function upsertCourseStaff(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_staff_assignments
       (course_id, subject_id, username, staff_role, notify_on_submit, granted_by_subject_id)
     VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6::uuid)
     ON CONFLICT (course_id, subject_id) DO UPDATE
       SET staff_role = EXCLUDED.staff_role,
           notify_on_submit = EXCLUDED.notify_on_submit,
           updated_at = now()
     RETURNING id::text AS id, course_id::text AS course_id, subject_id::text AS subject_id,
               username, staff_role, notify_on_submit, created_at, updated_at`,
    [data.courseId, data.subjectId, data.username, data.staffRole,
      data.notifyOnSubmit !== false, data.grantedBySubjectId || null]
  );
  return rows[0];
}

async function updateCourseStaff(courseId, staffId, patch, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_staff_assignments
        SET staff_role = COALESCE($3, staff_role),
            notify_on_submit = COALESCE($4, notify_on_submit),
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, subject_id::text AS subject_id,
                username, staff_role, notify_on_submit, created_at, updated_at`,
    [staffId, courseId,
      patch.staffRole !== undefined ? patch.staffRole : null,
      patch.notifyOnSubmit !== undefined ? patch.notifyOnSubmit : null]
  );
  return rows[0] || null;
}

async function deleteCourseStaff(courseId, staffId, client) {
  const { rows } = await dbOf(client).query(
    `DELETE FROM public.course_staff_assignments
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, subject_id::text AS subject_id,
                username, staff_role`,
    [staffId, courseId]
  );
  return rows[0] || null;
}

// 查询本课开启 notify_on_submit 且当前仍具备有效批改权（course.grade）的活跃工作人员
async function listNotifiableGradersForCourse(courseId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT s.subject_id::text AS "subjectId", u.username,
            COALESCE(extract(epoch FROM u.created_at)::text, '') AS identity
       FROM public.course_staff_assignments s
       JOIN public.users u ON u.subject_id = s.subject_id AND u.status = 'active'
      WHERE s.course_id = $1::bigint
        AND s.notify_on_submit = TRUE
        AND EXISTS (
          SELECT 1
            FROM public.auth_member_roles mr
            JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
            JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
           WHERE mr.subject_id = s.subject_id
             AND (mr.expires_at IS NULL OR mr.expires_at > now())
             AND rp.permission = 'course.grade'
        )
      ORDER BY s.subject_id ASC`,
    [courseId]
  );
  return rows;
}

async function listAdminCoursesForActor(actor, client) {
  const sub = rules.actorSubjectId(actor);
  const isAll = rules.actorHasPerm(actor, 'course.admin_all');
  const canManage = rules.actorHasPerm(actor, 'course.manage') || isAll;
  const canGrade = rules.actorHasPerm(actor, 'course.grade');

  const { rows } = await dbOf(client).query(
    `SELECT c.id::text AS id, c.title, c.summary, c.access_level, c.status, c.show_bilibili_link,
            c.sort_order, c.revision::text AS revision, c.published_at, c.archived_at,
            c.created_at, c.updated_at,
            s.staff_role AS assigned_staff_role,
            (SELECT count(*)::int FROM public.course_lessons l WHERE l.course_id = c.id) AS lesson_count,
            (SELECT count(*)::int FROM public.course_homeworks h
              WHERE h.course_id = c.id AND h.status = 'submitted') AS pending_grade_count
       FROM public.courses c
       LEFT JOIN public.course_staff_assignments s
         ON s.course_id = c.id AND s.subject_id = $1::uuid
      WHERE $2::boolean = TRUE
         OR ($3::boolean = TRUE AND s.staff_role = 'manager')
         OR ($4::boolean = TRUE AND s.staff_role IN ('manager','grader'))
      ORDER BY c.sort_order ASC, c.id DESC`,
    [sub, isAll, canManage, canGrade]
  );
  return rows;
}

// 查询当前账号可批改的课程 ID 列表（仅当持有 course.grade 时非空）
async function listGradableCourseIds(actor, client) {
  if (!rules.actorHasPerm(actor, 'course.grade')) return [];
  const sub = rules.actorSubjectId(actor);
  if (!sub) return [];
  if (rules.actorHasPerm(actor, 'course.admin_all')) {
    const { rows } = await dbOf(client).query('SELECT id::text AS id FROM public.courses ORDER BY id ASC');
    return rows.map((r) => r.id);
  }
  const { rows } = await dbOf(client).query(
    `SELECT course_id::text AS id
       FROM public.course_staff_assignments
      WHERE subject_id = $1::uuid AND staff_role IN ('manager','grader')
      ORDER BY course_id ASC`,
    [sub]
  );
  return rows.map((r) => r.id);
}

// 白名单
async function listEnrollments(courseId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT e.id::text AS id, e.course_id::text AS course_id, e.subject_id::text AS subject_id,
            e.username, COALESCE(NULLIF(btrim(u.nickname), ''), e.username) AS nickname,
            e.status, e.expires_at, e.note, e.granted_by, e.created_at, e.updated_at
       FROM public.course_enrollments e
       LEFT JOIN public.users u ON u.username = e.username
      WHERE e.course_id = $1::bigint
      ORDER BY e.id DESC`,
    [courseId]
  );
  return rows;
}

async function upsertEnrollment(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_enrollments
       (course_id, subject_id, username, status, expires_at, note, granted_by)
     VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6, $7)
     ON CONFLICT (course_id, subject_id) DO UPDATE
       SET status = EXCLUDED.status,
           expires_at = EXCLUDED.expires_at,
           note = EXCLUDED.note,
           granted_by = EXCLUDED.granted_by,
           updated_at = now()
     RETURNING id::text AS id, course_id::text AS course_id, subject_id::text AS subject_id,
               username, status, expires_at, note, granted_by, created_at, updated_at`,
    [data.courseId, data.subjectId, data.username, data.status || 'active',
      data.expiresAt || null, data.note || '', data.grantedBy || '']
  );
  return rows[0];
}

async function updateEnrollment(courseId, enrollmentId, patch, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_enrollments
        SET status = COALESCE($3, status),
            expires_at = CASE WHEN $4::boolean THEN $5 ELSE expires_at END,
            note = COALESCE($6, note),
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, subject_id::text AS subject_id,
                username, status, expires_at, note, granted_by, created_at, updated_at`,
    [enrollmentId, courseId,
      patch.status !== undefined ? patch.status : null,
      patch.expiresAtUpdated === true,
      patch.expiresAt !== undefined ? patch.expiresAt : null,
      patch.note !== undefined ? patch.note : null]
  );
  return rows[0] || null;
}

// ---------- 4. 进度与浏览留痕 ----------

async function listStudentLessonProgress(courseId, subjectId, client) {
  if (!subjectId) return new Map();
  const { rows } = await dbOf(client).query(
    `SELECT lesson_id::text AS lesson_id, state, first_viewed_at, last_viewed_at, completed_at
       FROM public.course_lesson_progress
      WHERE course_id = $1::bigint AND subject_id = $2::uuid`,
    [courseId, subjectId]
  );
  return new Map(rows.map((r) => [r.lesson_id, r]));
}

async function upsertLessonViewed(courseId, lessonId, subjectId, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lesson_progress (lesson_id, subject_id, course_id, state, first_viewed_at, last_viewed_at)
     VALUES ($1::bigint, $2::uuid, $3::bigint, 'in_progress', now(), now())
     ON CONFLICT (lesson_id, subject_id) DO UPDATE
       SET last_viewed_at = now()
     RETURNING lesson_id::text AS lesson_id, state, first_viewed_at, last_viewed_at, completed_at`,
    [lessonId, subjectId, courseId]
  );
  return rows[0];
}

async function setLessonCompletion(courseId, lessonId, subjectId, completed, client) {
  const nextState = completed ? 'completed' : 'in_progress';
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lesson_progress
       (lesson_id, subject_id, course_id, state, first_viewed_at, last_viewed_at, completed_at)
     VALUES ($1::bigint, $2::uuid, $3::bigint, $4, now(), now(), CASE WHEN $4 = 'completed' THEN now() ELSE NULL END)
     ON CONFLICT (lesson_id, subject_id) DO UPDATE
       SET state = EXCLUDED.state,
           last_viewed_at = now(),
           completed_at = CASE WHEN EXCLUDED.state = 'completed' THEN COALESCE(course_lesson_progress.completed_at, now()) ELSE NULL END
     RETURNING lesson_id::text AS lesson_id, state, first_viewed_at, last_viewed_at, completed_at`,
    [lessonId, subjectId, courseId, nextState]
  );
  return rows[0];
}

async function recordPeerView(courseId, lessonId, viewerSubjectId, client) {
  await dbOf(client).query(
    `INSERT INTO public.course_lesson_peer_views (lesson_id, viewer_subject_id, course_id, first_viewed_at, last_viewed_at)
     VALUES ($1::bigint, $2::uuid, $3::bigint, now(), now())
     ON CONFLICT (lesson_id, viewer_subject_id) DO UPDATE
       SET last_viewed_at = now()`,
    [lessonId, viewerSubjectId, courseId]
  );
}

// ---------- 5. 收件状态与互看状态双开关 ----------

async function countLessonHomeworkStates(lessonId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT
       count(*) FILTER (WHERE status = 'submitted')::int AS submitted_count,
       count(*) FILTER (WHERE status = 'needs_revision')::int AS needs_revision_count,
       count(*) FILTER (WHERE status = 'passed')::int AS passed_count,
       count(*) FILTER (WHERE status = 'draft')::int AS draft_count
       FROM public.course_homeworks
      WHERE lesson_id = $1::bigint`,
    [lessonId]
  );
  return rows[0] || { submitted_count: 0, needs_revision_count: 0, passed_count: 0, draft_count: 0 };
}

async function updateLessonSubmissionState(courseId, lessonId, { submissionState, allowRevisionAfterClose }, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_lessons
        SET submission_state = $3,
            allow_revision_after_close = $4,
            submission_closed_at = CASE WHEN $3 = 'closed' THEN COALESCE(submission_closed_at, now()) ELSE NULL END,
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, submission_state,
                allow_revision_after_close, submission_closed_at, peer_share_state,
                peer_shared_at, peer_share_override_reason, revision::text AS revision`,
    [lessonId, courseId, submissionState, !!allowRevisionAfterClose]
  );
  return rows[0] || null;
}

async function updateLessonPeerShareState(courseId, lessonId, { peerShareState, actorSubjectId, overrideReason }, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_lessons
        SET peer_share_state = $3,
            peer_shared_at = CASE WHEN $3 = 'shared' THEN now() ELSE NULL END,
            peer_shared_by_subject_id = CASE WHEN $3 = 'shared' THEN $4::uuid ELSE NULL END,
            peer_share_override_reason = CASE WHEN $3 = 'shared' THEN $5 ELSE '' END,
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, submission_state,
                allow_revision_after_close, submission_closed_at, peer_share_state,
                peer_shared_at, peer_share_override_reason, revision::text AS revision`,
    [lessonId, courseId, peerShareState, actorSubjectId || null, String(overrideReason || '').slice(0, 200)]
  );
  return rows[0] || null;
}

// ---------- 6. 作业主单、单调轮次与不可变评语版本链 ----------

const HOMEWORK_SELECT_COLS = `
  id::text AS id, course_id::text AS course_id, lesson_id::text AS lesson_id,
  course_title_snapshot, lesson_title_snapshot, assignment_prompt_snapshot,
  student_subject_id::text AS student_subject_id, student_username,
  status, grade_level,
  last_allocated_attempt_no, active_attempt_no, latest_passed_attempt_no,
  student_opt_out_peer_share, teacher_hidden_from_peers, allow_submit_after_peer_view,
  draft_markdown, student_revision::text AS student_revision,
  teacher_draft_attempt_no, teacher_draft_md, teacher_draft_result,
  teacher_draft_revision::text AS teacher_draft_revision,
  teacher_draft_updated_by, teacher_draft_updated_at,
  last_submitted_at, last_graded_at,
  last_graded_by_subject_id::text AS last_graded_by_subject_id,
  last_graded_by_username, created_at, updated_at`;

async function findHomeworkByLessonAndStudent(lessonId, studentSubjectId, client) {
  if (!lessonId || !studentSubjectId) return null;
  const { rows } = await dbOf(client).query(
    `SELECT ${HOMEWORK_SELECT_COLS}
       FROM public.course_homeworks
      WHERE lesson_id = $1::bigint AND student_subject_id = $2::uuid`,
    [lessonId, studentSubjectId]
  );
  return rows[0] || null;
}

async function lockHomeworkByLessonAndStudent(lessonId, studentSubjectId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT ${HOMEWORK_SELECT_COLS}
       FROM public.course_homeworks
      WHERE lesson_id = $1::bigint AND student_subject_id = $2::uuid
      FOR UPDATE`,
    [lessonId, studentSubjectId]
  );
  return rows[0] || null;
}

async function findHomeworkById(homeworkId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT ${HOMEWORK_SELECT_COLS}
       FROM public.course_homeworks
      WHERE id = $1::bigint`,
    [homeworkId]
  );
  return rows[0] || null;
}

async function lockHomeworkById(homeworkId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT ${HOMEWORK_SELECT_COLS}
       FROM public.course_homeworks
      WHERE id = $1::bigint
      FOR UPDATE`,
    [homeworkId]
  );
  return rows[0] || null;
}

async function listStudentHomeworkStatusByCourse(courseId, studentSubjectId, client) {
  if (!studentSubjectId) return new Map();
  const { rows } = await dbOf(client).query(
    `SELECT lesson_id::text AS lesson_id, id::text AS homework_id, status, grade_level,
            last_allocated_attempt_no, active_attempt_no
       FROM public.course_homeworks
      WHERE course_id = $1::bigint AND student_subject_id = $2::uuid`,
    [courseId, studentSubjectId]
  );
  return new Map(rows.map((r) => [r.lesson_id, r]));
}

async function createHomeworkRow(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_homeworks
       (course_id, lesson_id, course_title_snapshot, lesson_title_snapshot, assignment_prompt_snapshot,
        student_subject_id, student_username, status, student_opt_out_peer_share, draft_markdown, student_revision)
     VALUES ($1::bigint,$2::bigint,$3,$4,$5,$6::uuid,$7,'draft',$8,$9,1)
     RETURNING ${HOMEWORK_SELECT_COLS}`,
    [data.courseId, data.lessonId, data.courseTitleSnapshot || '', data.lessonTitleSnapshot || '',
      data.assignmentPromptSnapshot || '', data.studentSubjectId, data.studentUsername,
      !!data.studentOptOutPeerShare, data.draftMarkdown || '']
  );
  return rows[0];
}

async function updateHomeworkStudentDraft(homeworkId, data, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET draft_markdown = $2,
            student_opt_out_peer_share = COALESCE($3, student_opt_out_peer_share),
            course_title_snapshot = COALESCE($4, course_title_snapshot),
            lesson_title_snapshot = COALESCE($5, lesson_title_snapshot),
            assignment_prompt_snapshot = COALESCE($6, assignment_prompt_snapshot),
            student_revision = student_revision + 1,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, data.draftMarkdown,
      data.studentOptOutPeerShare !== undefined ? !!data.studentOptOutPeerShare : null,
      data.courseTitleSnapshot || null, data.lessonTitleSnapshot || null,
      data.assignmentPromptSnapshot || null]
  );
  return rows[0];
}

async function updateHomeworkOnSubmit(homeworkId, data, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET status = 'submitted',
            grade_level = NULL,
            last_allocated_attempt_no = $2,
            active_attempt_no = $2,
            student_opt_out_peer_share = COALESCE($3, student_opt_out_peer_share),
            draft_markdown = '',
            teacher_draft_attempt_no = NULL,
            teacher_draft_md = '',
            teacher_draft_result = NULL,
            course_title_snapshot = COALESCE($4, course_title_snapshot),
            lesson_title_snapshot = COALESCE($5, lesson_title_snapshot),
            assignment_prompt_snapshot = COALESCE($6, assignment_prompt_snapshot),
            student_revision = student_revision + 1,
            last_submitted_at = now(),
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, data.nextAttemptNo,
      data.studentOptOutPeerShare !== undefined ? !!data.studentOptOutPeerShare : null,
      data.courseTitleSnapshot || null, data.lessonTitleSnapshot || null,
      data.assignmentPromptSnapshot || null]
  );
  return rows[0];
}

async function updateHomeworkOnWithdraw(homeworkId, data, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET status = $2,
            active_attempt_no = $3,
            draft_markdown = $4,
            teacher_draft_attempt_no = NULL,
            teacher_draft_md = '',
            teacher_draft_result = NULL,
            student_revision = student_revision + 1,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, data.nextStatus, data.nextActiveAttemptNo, data.restoredDraftMarkdown]
  );
  return rows[0];
}

async function updateStudentPeerOptOut(homeworkId, optOut, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET student_opt_out_peer_share = $2,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, !!optOut]
  );
  return rows[0] || null;
}

async function updateTeacherDraft(homeworkId, data, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET teacher_draft_attempt_no = $2,
            teacher_draft_md = $3,
            teacher_draft_result = $4,
            teacher_draft_revision = teacher_draft_revision + 1,
            teacher_draft_updated_by = $5,
            teacher_draft_updated_at = now(),
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, data.teacherDraftAttemptNo, data.teacherDraftMd,
      data.teacherDraftResult || null, data.updatedBy || '']
  );
  return rows[0];
}

async function updateHomeworkOnGrade(homeworkId, data, client) {
  const isPassed = data.reviewResult === 'pass' || data.reviewResult === 'excellent';
  const nextStatus = isPassed ? 'passed' : 'needs_revision';
  const nextGradeLevel = isPassed ? data.reviewResult : null;
  const nextPassedAttempt = isPassed ? data.targetAttemptNo : null;

  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET status = $2,
            grade_level = $3,
            active_attempt_no = $4,
            latest_passed_attempt_no = COALESCE($5, latest_passed_attempt_no),
            draft_markdown = CASE WHEN $2 = 'needs_revision' THEN $6 ELSE '' END,
            teacher_draft_attempt_no = NULL,
            teacher_draft_md = '',
            teacher_draft_result = NULL,
            teacher_draft_revision = teacher_draft_revision + 1,
            last_graded_at = now(),
            last_graded_by_subject_id = $7::uuid,
            last_graded_by_username = $8,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, nextStatus, nextGradeLevel, data.targetAttemptNo, nextPassedAttempt,
      data.prefillStudentDraft || '', data.reviewerSubjectId, data.reviewerUsername]
  );
  return rows[0];
}

async function updateHomeworkOnErrata(homeworkId, data, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET grade_level = CASE WHEN status = 'passed' THEN COALESCE($2, grade_level) ELSE grade_level END,
            last_graded_at = now(),
            last_graded_by_subject_id = $3::uuid,
            last_graded_by_username = $4,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId, data.nextGradeLevel || null, data.reviewerSubjectId, data.reviewerUsername]
  );
  return rows[0];
}

async function updateHomeworkModeration(homeworkId, patch, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homeworks
        SET teacher_hidden_from_peers = COALESCE($2, teacher_hidden_from_peers),
            allow_submit_after_peer_view = COALESCE($3, allow_submit_after_peer_view),
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING ${HOMEWORK_SELECT_COLS}`,
    [homeworkId,
      patch.teacherHiddenFromPeers !== undefined ? !!patch.teacherHiddenFromPeers : null,
      patch.allowSubmitAfterPeerView !== undefined ? !!patch.allowSubmitAfterPeerView : null]
  );
  return rows[0] || null;
}

// 轮次与评语
async function findAttemptByClientRequest(homeworkId, clientRequestId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, homework_id::text AS homework_id, attempt_no, attempt_state,
            client_request_id, content_hash, content_markdown, content_summary, image_count,
            submitted_after_peer_view, submitted_at, withdrawn_at,
            submit_notification_id::text AS submit_notification_id,
            latest_review_version, latest_review_result
       FROM public.course_homework_attempts
      WHERE homework_id = $1::bigint AND client_request_id = $2`,
    [homeworkId, clientRequestId]
  );
  return rows[0] || null;
}

async function findAttemptByNo(homeworkId, attemptNo, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, homework_id::text AS homework_id, attempt_no, attempt_state,
            client_request_id, content_hash, content_markdown, content_summary, image_count,
            submitted_after_peer_view, submitted_at, withdrawn_at,
            submit_notification_id::text AS submit_notification_id,
            latest_review_version, latest_review_result
       FROM public.course_homework_attempts
      WHERE homework_id = $1::bigint AND attempt_no = $2`,
    [homeworkId, attemptNo]
  );
  return rows[0] || null;
}

async function findLatestReviewedNeedsRevisionAttempt(homeworkId, excludeAttemptNo, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, attempt_no
       FROM public.course_homework_attempts
      WHERE homework_id = $1::bigint
        AND attempt_no <> $2
        AND attempt_state = 'reviewed'
        AND latest_review_result = 'needs_revision'
      ORDER BY attempt_no DESC
      LIMIT 1`,
    [homeworkId, excludeAttemptNo]
  );
  return rows[0] || null;
}

async function insertAttempt(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_homework_attempts
       (homework_id, attempt_no, attempt_state, client_request_id, content_hash,
        content_markdown, content_summary, image_count, submitted_after_peer_view)
     VALUES ($1::bigint,$2,'submitted',$3,$4,$5,$6,$7,$8)
     RETURNING id::text AS id, homework_id::text AS homework_id, attempt_no, attempt_state,
               client_request_id, content_hash, content_markdown, content_summary, image_count,
               submitted_after_peer_view, submitted_at, withdrawn_at,
               submit_notification_id::text AS submit_notification_id,
               latest_review_version, latest_review_result`,
    [data.homeworkId, data.attemptNo, data.clientRequestId, data.contentHash,
      data.contentMarkdown, data.contentSummary, data.imageCount, !!data.submittedAfterPeerView]
  );
  return rows[0];
}

async function setAttemptSubmitNotification(attemptId, notificationId, client) {
  if (!notificationId) return;
  await dbOf(client).query(
    `UPDATE public.course_homework_attempts
        SET submit_notification_id = $2::bigint
      WHERE id = $1::bigint`,
    [attemptId, notificationId]
  );
}

async function markAttemptWithdrawn(attemptId, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homework_attempts
        SET attempt_state = 'withdrawn', withdrawn_at = now()
      WHERE id = $1::bigint AND attempt_state = 'submitted'
      RETURNING id::text AS id, attempt_no, attempt_state, withdrawn_at`,
    [attemptId]
  );
  return rows[0] || null;
}

async function markAttemptReviewed(attemptId, reviewVersion, reviewResult, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_homework_attempts
        SET attempt_state = 'reviewed',
            latest_review_version = $2,
            latest_review_result = $3
      WHERE id = $1::bigint
      RETURNING id::text AS id, attempt_no, attempt_state, latest_review_version, latest_review_result`,
    [attemptId, reviewVersion, reviewResult]
  );
  return rows[0] || null;
}

async function findReviewByClientRequest(attemptId, clientRequestId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, homework_id::text AS homework_id, attempt_id::text AS attempt_id,
            attempt_no, version_no, revision_kind, review_result, review_markdown,
            content_hash, reviewer_subject_id::text AS reviewer_subject_id,
            reviewer_username, client_request_id, created_at
       FROM public.course_homework_reviews
      WHERE attempt_id = $1::bigint AND client_request_id = $2`,
    [attemptId, clientRequestId]
  );
  return rows[0] || null;
}

async function insertReview(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_homework_reviews
       (homework_id, attempt_id, attempt_no, version_no, revision_kind,
        review_result, review_markdown, content_hash,
        reviewer_subject_id, reviewer_username, client_request_id)
     VALUES ($1::bigint,$2::bigint,$3,$4,$5,$6,$7,$8,$9::uuid,$10,$11)
     RETURNING id::text AS id, homework_id::text AS homework_id, attempt_id::text AS attempt_id,
               attempt_no, version_no, revision_kind, review_result, review_markdown,
               content_hash, reviewer_subject_id::text AS reviewer_subject_id,
               reviewer_username, client_request_id, created_at`,
    [data.homeworkId, data.attemptId, data.attemptNo, data.versionNo, data.revisionKind,
      data.reviewResult, data.reviewMarkdown, data.contentHash,
      data.reviewerSubjectId, data.reviewerUsername, data.clientRequestId]
  );
  return rows[0];
}

async function listAttemptsAndReviewsByHomework(homeworkId, client) {
  const db = dbOf(client);
  const [attRes, revRes] = await Promise.all([
    db.query(
      `SELECT id::text AS id, homework_id::text AS homework_id, attempt_no, attempt_state,
              content_markdown, content_summary, image_count, submitted_after_peer_view,
              submitted_at, withdrawn_at, latest_review_version, latest_review_result
         FROM public.course_homework_attempts
        WHERE homework_id = $1::bigint
        ORDER BY attempt_no ASC`,
      [homeworkId]
    ),
    db.query(
      `SELECT r.id::text AS id, r.homework_id::text AS homework_id, r.attempt_id::text AS attempt_id,
              r.attempt_no, r.version_no, r.revision_kind, r.review_result, r.review_markdown,
              r.reviewer_username,
              COALESCE(NULLIF(btrim(u.nickname), ''), r.reviewer_username) AS reviewer_nickname,
              r.created_at
         FROM public.course_homework_reviews r
         LEFT JOIN public.users u ON u.username = r.reviewer_username
        WHERE r.homework_id = $1::bigint
        ORDER BY r.attempt_no ASC, r.version_no ASC`,
      [homeworkId]
    ),
  ]);
  const revByAttempt = new Map();
  for (const r of revRes.rows) {
    if (!revByAttempt.has(r.attempt_id)) revByAttempt.set(r.attempt_id, []);
    revByAttempt.get(r.attempt_id).push(r);
  }
  return attRes.rows.map((a) => Object.assign({}, a, {
    reviews: revByAttempt.get(a.id) || [],
  }));
}

// 独立本人历史作业列表（不受课程上下架或会员到期影响）
async function listOwnHomeworkHistory(studentSubjectId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT h.id::text AS id, h.course_id::text AS course_id, h.lesson_id::text AS lesson_id,
            COALESCE(NULLIF(h.course_title_snapshot, ''), c.title, '') AS course_title,
            COALESCE(NULLIF(h.lesson_title_snapshot, ''), l.title, '') AS lesson_title,
            c.status AS course_status, l.status AS lesson_status,
            h.status, h.grade_level, h.last_allocated_attempt_no, h.active_attempt_no,
            h.latest_passed_attempt_no, h.student_opt_out_peer_share, h.teacher_hidden_from_peers,
            h.last_submitted_at, h.last_graded_at, h.updated_at
       FROM public.course_homeworks h
       LEFT JOIN public.courses c ON c.id = h.course_id
       LEFT JOIN public.course_lessons l ON l.id = h.lesson_id
      WHERE h.student_subject_id = $1::uuid
        AND h.last_allocated_attempt_no >= 1
      ORDER BY COALESCE(h.last_graded_at, h.last_submitted_at, h.updated_at) DESC, h.id DESC`,
    [studentSubjectId]
  );
  return rows;
}

// ---------- 7. 完结同学互看（摘要分流 + 单篇详情） ----------

async function listPeerHomeworksSummary(lessonId, { gradeLevel = null, limit = 50, offset = 0 } = {}, client) {
  const params = [lessonId];
  let gradeCond = '';
  if (gradeLevel === 'excellent' || gradeLevel === 'pass') {
    params.push(gradeLevel);
    gradeCond = `AND h.grade_level = $${params.length}`;
  }
  params.push(Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100));
  params.push(Math.max(parseInt(offset, 10) || 0, 0));

  const { rows } = await dbOf(client).query(
    `SELECT h.id::text AS homework_id,
            h.student_username,
            COALESCE(NULLIF(btrim(u.nickname), ''), h.student_username) AS student_nickname,
            h.grade_level,
            h.last_graded_at,
            att.content_summary,
            att.image_count,
            (att.latest_review_version > 0) AS has_teacher_review
       FROM public.course_homeworks h
       JOIN public.course_homework_attempts att
         ON att.homework_id = h.id AND att.attempt_no = h.latest_passed_attempt_no
       LEFT JOIN public.users u ON u.username = h.student_username
      WHERE h.lesson_id = $1::bigint
        AND h.status = 'passed'
        AND h.student_opt_out_peer_share = FALSE
        AND h.teacher_hidden_from_peers = FALSE
        ${gradeCond}
      ORDER BY CASE WHEN h.grade_level = 'excellent' THEN 0 ELSE 1 END,
               h.last_graded_at DESC, h.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows;
}

async function findPeerHomeworkDetail(courseId, lessonId, homeworkId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT h.id::text AS homework_id,
            h.course_id::text AS course_id,
            h.lesson_id::text AS lesson_id,
            h.student_username,
            COALESCE(NULLIF(btrim(u.nickname), ''), h.student_username) AS student_nickname,
            h.grade_level,
            h.last_graded_at,
            h.latest_passed_attempt_no,
            att.id::text AS attempt_id,
            att.content_markdown,
            att.image_count,
            att.submitted_at,
            rev.version_no AS review_version_no,
            rev.revision_kind AS review_revision_kind,
            rev.review_result AS review_result,
            rev.review_markdown AS review_markdown,
            rev.reviewer_username AS reviewer_username,
            COALESCE(NULLIF(btrim(ru.nickname), ''), rev.reviewer_username) AS reviewer_nickname,
            rev.created_at AS reviewed_at
       FROM public.course_homeworks h
       JOIN public.course_homework_attempts att
         ON att.homework_id = h.id AND att.attempt_no = h.latest_passed_attempt_no
       LEFT JOIN public.course_homework_reviews rev
         ON rev.attempt_id = att.id AND rev.version_no = att.latest_review_version
       LEFT JOIN public.users u ON u.username = h.student_username
       LEFT JOIN public.users ru ON ru.username = rev.reviewer_username
      WHERE h.id = $1::bigint
        AND h.course_id = $2::bigint
        AND h.lesson_id = $3::bigint
        AND h.status = 'passed'
        AND h.student_opt_out_peer_share = FALSE
        AND h.teacher_hidden_from_peers = FALSE`,
    [homeworkId, courseId, lessonId]
  );
  return rows[0] || null;
}

// ---------- 8. 后台批改工作台（强制限定在可批改课程 ID 集合内） ----------

async function listWorkbenchHomeworks({ courseIds, courseId = null, lessonId = null, status = null, limit = 50, offset = 0 }, client) {
  if (!courseIds || !courseIds.length) return [];
  const params = [courseIds];
  const where = ['h.course_id = ANY($1::bigint[])', 'h.last_allocated_attempt_no >= 1'];
  if (courseId) {
    params.push(courseId);
    where.push(`h.course_id = $${params.length}::bigint`);
  }
  if (lessonId) {
    params.push(lessonId);
    where.push(`h.lesson_id = $${params.length}::bigint`);
  }
  if (status && status !== 'all') {
    params.push(status);
    where.push(`h.status = $${params.length}`);
  }
  params.push(Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100));
  params.push(Math.max(parseInt(offset, 10) || 0, 0));

  const { rows } = await dbOf(client).query(
    `SELECT h.id::text AS id, h.course_id::text AS course_id, h.lesson_id::text AS lesson_id,
            COALESCE(c.title, h.course_title_snapshot, '') AS course_title,
            COALESCE(l.title, h.lesson_title_snapshot, '') AS lesson_title,
            h.student_username,
            COALESCE(NULLIF(btrim(u.nickname), ''), h.student_username) AS student_nickname,
            h.status, h.grade_level, h.last_allocated_attempt_no, h.active_attempt_no,
            h.student_opt_out_peer_share, h.teacher_hidden_from_peers, h.allow_submit_after_peer_view,
            att.submitted_after_peer_view AS active_submitted_after_peer_view,
            att.content_summary AS active_summary,
            att.image_count AS active_image_count,
            h.last_submitted_at, h.last_graded_at, h.last_graded_by_username
       FROM public.course_homeworks h
       LEFT JOIN public.courses c ON c.id = h.course_id
       LEFT JOIN public.course_lessons l ON l.id = h.lesson_id
       LEFT JOIN public.users u ON u.username = h.student_username
       LEFT JOIN public.course_homework_attempts att
         ON att.homework_id = h.id AND att.attempt_no = h.active_attempt_no
      WHERE ${where.join(' AND ')}
      ORDER BY CASE WHEN h.status = 'submitted' THEN 0 WHEN h.status = 'needs_revision' THEN 1 ELSE 2 END,
               h.last_submitted_at ASC NULLS LAST, h.id ASC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows;
}

async function countWorkbenchHomeworks({ courseIds, courseId = null }, client) {
  if (!courseIds || !courseIds.length) {
    return { submitted: 0, needs_revision: 0, passed: 0, total: 0 };
  }
  const params = [courseIds];
  let courseCond = '';
  if (courseId) {
    params.push(courseId);
    courseCond = `AND course_id = $${params.length}::bigint`;
  }
  const { rows } = await dbOf(client).query(
    `SELECT
       count(*) FILTER (WHERE status = 'submitted')::int AS submitted,
       count(*) FILTER (WHERE status = 'needs_revision')::int AS needs_revision,
       count(*) FILTER (WHERE status = 'passed')::int AS passed,
       count(*)::int AS total
       FROM public.course_homeworks
      WHERE course_id = ANY($1::bigint[])
        AND last_allocated_attempt_no >= 1
        ${courseCond}`,
    params
  );
  return rows[0] || { submitted: 0, needs_revision: 0, passed: 0, total: 0 };
}

async function findNextSubmittedHomeworkId({ courseIds, courseId = null, excludeHomeworkId = null }, client) {
  if (!courseIds || !courseIds.length) return null;
  const params = [courseIds];
  const where = ['course_id = ANY($1::bigint[])', `status = 'submitted'`];
  if (courseId) {
    params.push(courseId);
    where.push(`course_id = $${params.length}::bigint`);
  }
  if (excludeHomeworkId) {
    params.push(excludeHomeworkId);
    where.push(`id <> $${params.length}::bigint`);
  }
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id
       FROM public.course_homeworks
      WHERE ${where.join(' AND ')}
      ORDER BY last_submitted_at ASC NULLS LAST, id ASC
      LIMIT 1`,
    params
  );
  return rows[0] ? rows[0].id : null;
}

module.exports = {
  isPaidMemberActive,
  getCourseStaffRole,
  isCourseEnrollmentActive,
  hasViewedLessonPeers,
  loadViewerCourseAccessMap,
  loadLessonAccessContext,
  findCourseById,
  lockCourseById,
  listPublishedCourses,
  listStudentCourseProgressSummary,
  listChaptersByCourse,
  listLessonsByCourse,
  findChapterInCourse,
  findLessonInCourse,
  lockLessonInCourse,
  createCourse,
  updateCourse,
  createChapter,
  updateChapter,
  createLesson,
  updateLesson,
  countHomeworksInCourse,
  countHomeworksInChapter,
  countHomeworksInLesson,
  deleteLessonHard,
  deleteChapterHard,
  deleteCourseHard,
  findActiveUserByUsername,
  searchActiveUsers,
  findUserBySubjectId,
  listCourseStaff,
  upsertCourseStaff,
  updateCourseStaff,
  deleteCourseStaff,
  listNotifiableGradersForCourse,
  listAdminCoursesForActor,
  listGradableCourseIds,
  listEnrollments,
  upsertEnrollment,
  updateEnrollment,
  listStudentLessonProgress,
  upsertLessonViewed,
  setLessonCompletion,
  recordPeerView,
  countLessonHomeworkStates,
  updateLessonSubmissionState,
  updateLessonPeerShareState,
  findHomeworkByLessonAndStudent,
  lockHomeworkByLessonAndStudent,
  findHomeworkById,
  lockHomeworkById,
  listStudentHomeworkStatusByCourse,
  createHomeworkRow,
  updateHomeworkStudentDraft,
  updateHomeworkOnSubmit,
  updateHomeworkOnWithdraw,
  updateStudentPeerOptOut,
  updateTeacherDraft,
  updateHomeworkOnGrade,
  updateHomeworkOnErrata,
  updateHomeworkModeration,
  findAttemptByClientRequest,
  findAttemptByNo,
  findLatestReviewedNeedsRevisionAttempt,
  insertAttempt,
  setAttemptSubmitNotification,
  markAttemptWithdrawn,
  markAttemptReviewed,
  findReviewByClientRequest,
  insertReview,
  listAttemptsAndReviewsByHomework,
  listOwnHomeworkHistory,
  listPeerHomeworksSummary,
  findPeerHomeworkDetail,
  listWorkbenchHomeworks,
  countWorkbenchHomeworks,
  findNextSubmittedHomeworkId,
};

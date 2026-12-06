// ========== 迁移 248：在线课程与作业批改全链路表结构及通知扩展（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §7.1（原方案预计 247，因主线 0.9.6.24 占用 247 顺延至 248）。
// 原则：全部表归入 public Schema，禁止 CREATE SCHEMA；幂等可重跑；
// 凡涉及已有正式作业保护的外键一律采用 ON DELETE RESTRICT；
// 收件状态与互看状态正交分离，数据库层硬约束 peer_share_state = 'private' OR submission_state = 'closed'。
'use strict';

const { pool: defaultPool } = require('../connection');

async function migration248OnlineCourses(dbPool = defaultPool) {
  await dbPool.query(`
    -- 1. 扩展站内通知目标类型与个人提醒偏好列
    ALTER TABLE public.notifications
      DROP CONSTRAINT IF EXISTS notifications_target_kind_check;
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_target_kind_check
      CHECK (target_kind IN (
        'none','feedback','notification','article_comment','article',
        'holdings_review_report','holdings_review_workbench',
        'course_homework_review','course_homework_workbench'
      ));

    CREATE INDEX IF NOT EXISTS idx_notifications_course_homework_target
      ON public.notifications (target_kind, target_id)
      WHERE target_kind IN ('course_homework_review','course_homework_workbench');

    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS course_homework_reviewed BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS course_homework_submitted BOOLEAN NOT NULL DEFAULT TRUE;

    -- 2. 课程主表
    CREATE TABLE IF NOT EXISTS public.courses (
      id BIGSERIAL PRIMARY KEY,
      title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
      summary TEXT NOT NULL DEFAULT '',
      access_level TEXT NOT NULL DEFAULT 'paid_member'
        CHECK (access_level IN ('public','login','paid_member','enrolled_only')),
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft','published','archived')),
      show_bilibili_link BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      revision BIGINT NOT NULL DEFAULT 1,
      created_by_subject_id UUID,
      created_by_username TEXT NOT NULL DEFAULT '',
      published_at TIMESTAMPTZ,
      archived_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_courses_status_sort
      ON public.courses (status, sort_order ASC, id ASC);

    -- 3. 课程级负责人与助教范围授权表
    CREATE TABLE IF NOT EXISTS public.course_staff_assignments (
      id BIGSERIAL PRIMARY KEY,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE CASCADE,
      subject_id UUID NOT NULL,
      username TEXT NOT NULL REFERENCES public.users(username) ON DELETE CASCADE,
      staff_role TEXT NOT NULL CHECK (staff_role IN ('manager','grader')),
      notify_on_submit BOOLEAN NOT NULL DEFAULT TRUE,
      granted_by_subject_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_course_staff_course_subject UNIQUE (course_id, subject_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_staff_subject
      ON public.course_staff_assignments (subject_id, staff_role);

    -- 4. 课程章节表（ON DELETE RESTRICT 防误删含作业课程）
    CREATE TABLE IF NOT EXISTS public.course_chapters (
      id BIGSERIAL PRIMARY KEY,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
      title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
      status TEXT NOT NULL DEFAULT 'published'
        CHECK (status IN ('draft','published','archived')),
      sort_order INTEGER NOT NULL DEFAULT 0,
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_course_chapters_course_sort
      ON public.course_chapters (course_id, sort_order ASC, id ASC);

    -- 5. 课时表（视频 + 讲义 + 作业题目 + 正交收件/互看双状态）
    CREATE TABLE IF NOT EXISTS public.course_lessons (
      id BIGSERIAL PRIMARY KEY,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
      chapter_id BIGINT NOT NULL REFERENCES public.course_chapters(id) ON DELETE RESTRICT,
      title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft','published','archived')),
      is_free_preview BOOLEAN NOT NULL DEFAULT FALSE,
      video_bvid TEXT CHECK (video_bvid IS NULL OR video_bvid ~ '^BV[0-9A-Za-z]{10}$'),
      video_page INTEGER NOT NULL DEFAULT 1 CHECK (video_page >= 1 AND video_page <= 500),
      video_start_sec INTEGER NOT NULL DEFAULT 0 CHECK (video_start_sec >= 0),
      video_duration_label TEXT NOT NULL DEFAULT '',
      lecture_markdown TEXT NOT NULL DEFAULT '',
      assignment_mode TEXT NOT NULL DEFAULT 'none'
        CHECK (assignment_mode IN ('none','optional','required')),
      assignment_prompt_md TEXT NOT NULL DEFAULT '',
      submission_state TEXT NOT NULL DEFAULT 'open'
        CHECK (submission_state IN ('open','closed')),
      allow_revision_after_close BOOLEAN NOT NULL DEFAULT FALSE,
      submission_closed_at TIMESTAMPTZ,
      peer_share_state TEXT NOT NULL DEFAULT 'private'
        CHECK (peer_share_state IN ('private','shared')),
      peer_shared_at TIMESTAMPTZ,
      peer_shared_by_subject_id UUID,
      peer_share_override_reason TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT course_lessons_share_requires_closed_check
        CHECK (peer_share_state = 'private' OR submission_state = 'closed')
    );

    CREATE INDEX IF NOT EXISTS idx_course_lessons_course_chapter_sort
      ON public.course_lessons (course_id, chapter_id, sort_order ASC, id ASC);

    -- 6. 单课特批 / 训练营白名单表
    CREATE TABLE IF NOT EXISTS public.course_enrollments (
      id BIGSERIAL PRIMARY KEY,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE CASCADE,
      subject_id UUID NOT NULL,
      username TEXT NOT NULL REFERENCES public.users(username) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
      expires_at TIMESTAMPTZ,
      note TEXT NOT NULL DEFAULT '',
      granted_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_course_enrollments_course_subject UNIQUE (course_id, subject_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_enrollments_subject_active
      ON public.course_enrollments (subject_id, course_id, status, expires_at);

    -- 7. 学习进度表 & 公开答案浏览留痕表
    CREATE TABLE IF NOT EXISTS public.course_lesson_progress (
      lesson_id BIGINT NOT NULL REFERENCES public.course_lessons(id) ON DELETE RESTRICT,
      subject_id UUID NOT NULL,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
      state TEXT NOT NULL DEFAULT 'in_progress' CHECK (state IN ('in_progress','completed')),
      first_viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ,
      PRIMARY KEY (lesson_id, subject_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_lesson_progress_subject_course
      ON public.course_lesson_progress (subject_id, course_id, last_viewed_at DESC);

    CREATE TABLE IF NOT EXISTS public.course_lesson_peer_views (
      lesson_id BIGINT NOT NULL REFERENCES public.course_lessons(id) ON DELETE RESTRICT,
      viewer_subject_id UUID NOT NULL,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
      first_viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (lesson_id, viewer_subject_id)
    );

    -- 8. 作业主单表（每人每课时唯一，ON DELETE RESTRICT 永久保护本人历史）
    CREATE TABLE IF NOT EXISTS public.course_homeworks (
      id BIGSERIAL PRIMARY KEY,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
      lesson_id BIGINT NOT NULL REFERENCES public.course_lessons(id) ON DELETE RESTRICT,
      course_title_snapshot TEXT NOT NULL DEFAULT '',
      lesson_title_snapshot TEXT NOT NULL DEFAULT '',
      assignment_prompt_snapshot TEXT NOT NULL DEFAULT '',
      student_subject_id UUID NOT NULL,
      student_username TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft','submitted','needs_revision','passed')),
      grade_level TEXT
        CHECK (grade_level IS NULL OR grade_level IN ('excellent','pass')),
      last_allocated_attempt_no INTEGER NOT NULL DEFAULT 0
        CHECK (last_allocated_attempt_no >= 0),
      active_attempt_no INTEGER
        CHECK (active_attempt_no IS NULL OR (active_attempt_no >= 1 AND active_attempt_no <= last_allocated_attempt_no)),
      latest_passed_attempt_no INTEGER
        CHECK (latest_passed_attempt_no IS NULL OR (latest_passed_attempt_no >= 1 AND latest_passed_attempt_no <= last_allocated_attempt_no)),
      student_opt_out_peer_share BOOLEAN NOT NULL DEFAULT FALSE,
      teacher_hidden_from_peers BOOLEAN NOT NULL DEFAULT FALSE,
      allow_submit_after_peer_view BOOLEAN NOT NULL DEFAULT FALSE,
      draft_markdown TEXT NOT NULL DEFAULT '',
      student_revision BIGINT NOT NULL DEFAULT 1,
      teacher_draft_attempt_no INTEGER,
      teacher_draft_md TEXT NOT NULL DEFAULT '',
      teacher_draft_result TEXT
        CHECK (teacher_draft_result IS NULL OR teacher_draft_result IN ('excellent','pass','needs_revision')),
      teacher_draft_revision BIGINT NOT NULL DEFAULT 0,
      teacher_draft_updated_by TEXT NOT NULL DEFAULT '',
      teacher_draft_updated_at TIMESTAMPTZ,
      last_submitted_at TIMESTAMPTZ,
      last_graded_at TIMESTAMPTZ,
      last_graded_by_subject_id UUID,
      last_graded_by_username TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_course_homeworks_lesson_student UNIQUE (lesson_id, student_subject_id),
      CONSTRAINT course_homeworks_passed_grade_check CHECK (
        (status = 'passed' AND grade_level IS NOT NULL AND latest_passed_attempt_no IS NOT NULL)
        OR (status <> 'passed' AND grade_level IS NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_course_homeworks_workbench
      ON public.course_homeworks (course_id, status, last_submitted_at ASC);

    CREATE INDEX IF NOT EXISTS idx_course_homeworks_peer_share
      ON public.course_homeworks (lesson_id, grade_level, last_graded_at DESC)
      WHERE status = 'passed'
        AND student_opt_out_peer_share = FALSE
        AND teacher_hidden_from_peers = FALSE;

    CREATE INDEX IF NOT EXISTS idx_course_homeworks_student
      ON public.course_homeworks (student_subject_id, last_allocated_attempt_no, updated_at DESC);

    -- 9. 单调递增轮次不可变提交表
    CREATE TABLE IF NOT EXISTS public.course_homework_attempts (
      id BIGSERIAL PRIMARY KEY,
      homework_id BIGINT NOT NULL REFERENCES public.course_homeworks(id) ON DELETE RESTRICT,
      attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
      attempt_state TEXT NOT NULL DEFAULT 'submitted'
        CHECK (attempt_state IN ('submitted','withdrawn','reviewed')),
      client_request_id TEXT NOT NULL CHECK (char_length(client_request_id) BETWEEN 1 AND 64),
      content_hash CHAR(64) NOT NULL,
      content_markdown TEXT NOT NULL,
      content_summary TEXT NOT NULL DEFAULT '',
      image_count INTEGER NOT NULL DEFAULT 0 CHECK (image_count >= 0),
      submitted_after_peer_view BOOLEAN NOT NULL DEFAULT FALSE,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      withdrawn_at TIMESTAMPTZ,
      submit_notification_id BIGINT REFERENCES public.notifications(id) ON DELETE SET NULL,
      latest_review_version INTEGER NOT NULL DEFAULT 0 CHECK (latest_review_version >= 0),
      latest_review_result TEXT
        CHECK (latest_review_result IS NULL OR latest_review_result IN ('excellent','pass','needs_revision')),
      CONSTRAINT uq_course_hw_attempts_hw_no UNIQUE (homework_id, attempt_no),
      CONSTRAINT uq_course_hw_attempts_hw_req UNIQUE (homework_id, client_request_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_hw_attempts_hw_state
      ON public.course_homework_attempts (homework_id, attempt_no DESC);

    -- 10. 不可变评语与勘误版本表
    CREATE TABLE IF NOT EXISTS public.course_homework_reviews (
      id BIGSERIAL PRIMARY KEY,
      homework_id BIGINT NOT NULL REFERENCES public.course_homeworks(id) ON DELETE RESTRICT,
      attempt_id BIGINT NOT NULL REFERENCES public.course_homework_attempts(id) ON DELETE RESTRICT,
      attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
      version_no INTEGER NOT NULL CHECK (version_no >= 1),
      revision_kind TEXT NOT NULL DEFAULT 'initial'
        CHECK (revision_kind IN ('initial','errata')),
      review_result TEXT NOT NULL
        CHECK (review_result IN ('excellent','pass','needs_revision')),
      review_markdown TEXT NOT NULL,
      content_hash CHAR(64) NOT NULL,
      reviewer_subject_id UUID NOT NULL,
      reviewer_username TEXT NOT NULL,
      client_request_id TEXT NOT NULL CHECK (char_length(client_request_id) BETWEEN 1 AND 64),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_course_hw_reviews_attempt_ver UNIQUE (attempt_id, version_no),
      CONSTRAINT uq_course_hw_reviews_attempt_req UNIQUE (attempt_id, client_request_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_hw_reviews_hw_attempt_ver
      ON public.course_homework_reviews (homework_id, attempt_no DESC, version_no DESC);

    -- 11. 课程受控图片附件物理状态表 & 显式引用关系表
    CREATE TABLE IF NOT EXISTS public.course_attachments (
      id BIGSERIAL PRIMARY KEY,
      uploader_subject_id UUID NOT NULL,
      storage_key TEXT NOT NULL UNIQUE,
      sha256 CHAR(64) NOT NULL,
      byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 1048576),
      width INTEGER NOT NULL CHECK (width > 0),
      height INTEGER NOT NULL CHECK (height > 0),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','pending_delete','deleted')),
      unreferenced_since TIMESTAMPTZ DEFAULT now(),
      delete_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delete_attempts >= 0),
      last_delete_error TEXT NOT NULL DEFAULT '',
      deleted_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_course_attachments_gc
      ON public.course_attachments (status, unreferenced_since)
      WHERE status IN ('active','pending_delete');

    CREATE TABLE IF NOT EXISTS public.course_attachment_refs (
      attachment_id BIGINT NOT NULL REFERENCES public.course_attachments(id) ON DELETE RESTRICT,
      ref_kind TEXT NOT NULL CHECK (ref_kind IN (
        'lesson_lecture','lesson_prompt','student_draft','teacher_draft','homework_attempt','homework_review'
      )),
      ref_id BIGINT NOT NULL,
      course_id BIGINT NOT NULL,
      lesson_id BIGINT,
      homework_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (attachment_id, ref_kind, ref_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_attachment_refs_owner
      ON public.course_attachment_refs (ref_kind, ref_id);

    CREATE INDEX IF NOT EXISTS idx_course_attachment_refs_hw
      ON public.course_attachment_refs (homework_id)
      WHERE homework_id IS NOT NULL;
  `);
}

module.exports = {
  migration248OnlineCourses,
};

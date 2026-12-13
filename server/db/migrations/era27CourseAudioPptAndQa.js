// ========== 迁移 255：在线课程第三阶段（本机音频+2K无损PPT同步课、随堂弹点与课后答疑，2026-12-13） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §9.3。
// 原则：全部建于 public Schema，严禁 CREATE SCHEMA；幂等可重跑；
// 凡关联课程/课时且受归档禁删保护的外键一律采用 ON DELETE RESTRICT。
'use strict';

const { pool: defaultPool } = require('../connection');

async function migration255CourseAudioPptAndQa(dbPool = defaultPool) {
  await dbPool.query(`
    -- 1. 扩展 public.course_lessons 支持双交付模式（bilibili / audio_ppt）与随堂弹点配置
    ALTER TABLE public.course_lessons
      ADD COLUMN IF NOT EXISTS delivery_mode TEXT NOT NULL DEFAULT 'bilibili';
    ALTER TABLE public.course_lessons
      DROP CONSTRAINT IF EXISTS course_lessons_delivery_mode_check;
    ALTER TABLE public.course_lessons
      ADD CONSTRAINT course_lessons_delivery_mode_check
      CHECK (delivery_mode IN ('bilibili','audio_ppt'));

    ALTER TABLE public.course_lessons
      ADD COLUMN IF NOT EXISTS media_pack_key TEXT NOT NULL DEFAULT '';
    ALTER TABLE public.course_lessons
      ADD COLUMN IF NOT EXISTS media_manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE public.course_lessons
      ADD COLUMN IF NOT EXISTS inline_exercises_json JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE public.course_lessons
      ADD COLUMN IF NOT EXISTS media_updated_at TIMESTAMPTZ;

    -- 2. 课中随堂弹点作答草稿与随机盲盒卷锁定表
    CREATE TABLE IF NOT EXISTS public.course_lesson_exercise_drafts (
      lesson_id BIGINT NOT NULL REFERENCES public.course_lessons(id) ON DELETE RESTRICT,
      student_subject_id UUID NOT NULL,
      exercise_id TEXT NOT NULL CHECK (char_length(btrim(exercise_id)) BETWEEN 1 AND 80),
      assigned_variant_key TEXT NOT NULL DEFAULT '',
      answer_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      submitted_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (lesson_id, student_subject_id, exercise_id)
    );

    CREATE INDEX IF NOT EXISTS idx_course_lesson_ex_drafts_student
      ON public.course_lesson_exercise_drafts (student_subject_id, lesson_id);

    -- 3. 课后提问主表（同课有观看权学员可见 + 精选置顶 + 待回答筛选）
    CREATE TABLE IF NOT EXISTS public.course_lesson_questions (
      id BIGSERIAL PRIMARY KEY,
      course_id BIGINT NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
      lesson_id BIGINT NOT NULL REFERENCES public.course_lessons(id) ON DELETE RESTRICT,
      author_subject_id UUID NOT NULL,
      author_username TEXT NOT NULL,
      body_text TEXT NOT NULL CHECK (char_length(btrim(body_text)) BETWEEN 1 AND 2000),
      anchor_sec INTEGER CHECK (anchor_sec IS NULL OR anchor_sec >= 0),
      anchor_slide_index INTEGER CHECK (anchor_slide_index IS NULL OR anchor_slide_index >= 1),
      is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
      has_teacher_reply BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','hidden','deleted')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_course_lesson_questions_lesson_sort
      ON public.course_lesson_questions (lesson_id, is_pinned DESC, created_at DESC)
      WHERE status = 'active';

    CREATE INDEX IF NOT EXISTS idx_course_lesson_questions_pending
      ON public.course_lesson_questions (course_id, has_teacher_reply, created_at DESC)
      WHERE status = 'active';

    -- 4. 课后提问回复表
    CREATE TABLE IF NOT EXISTS public.course_lesson_question_replies (
      id BIGSERIAL PRIMARY KEY,
      question_id BIGINT NOT NULL REFERENCES public.course_lesson_questions(id) ON DELETE CASCADE,
      author_subject_id UUID NOT NULL,
      author_username TEXT NOT NULL,
      is_teacher BOOLEAN NOT NULL DEFAULT FALSE,
      body_text TEXT NOT NULL CHECK (char_length(btrim(body_text)) BETWEEN 1 AND 4000),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_course_lesson_q_replies_q
      ON public.course_lesson_question_replies (question_id, created_at ASC)
      WHERE status = 'active';

    -- 5. 扩展统一站内通知目标类型与提醒偏好列（完整保留现役全部目标类型含 security）
    ALTER TABLE public.notifications
      DROP CONSTRAINT IF EXISTS notifications_target_kind_check;
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_target_kind_check
      CHECK (target_kind IN (
        'none','feedback','notification','article_comment','article',
        'holdings_review_report','holdings_review_workbench',
        'course_homework_review','course_homework_workbench',
        'security',
        'course_lesson_question','course_lesson_question_reply'
      ));

    CREATE INDEX IF NOT EXISTS idx_notifications_course_question_target
      ON public.notifications (target_kind, target_id)
      WHERE target_kind IN ('course_lesson_question','course_lesson_question_reply');

    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS course_question_created BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS course_question_replied BOOLEAN NOT NULL DEFAULT TRUE;
  `);
}

module.exports = {
  migration255CourseAudioPptAndQa,
};

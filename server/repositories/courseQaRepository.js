// ========== 在线课程随堂弹点与课后问答数据访问层（2026-12-13） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §9.3。
// 职责：只放 SQL 与行映射，不放业务规则与权限判断。
'use strict';

const { pool } = require('../db');

function dbOf(client) {
  return client || pool;
}

// ---------- 1. 课中随堂弹点作答草稿与盲盒卷锁定 ----------

async function listExerciseDrafts(lessonId, studentSubjectId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT lesson_id::text AS lesson_id,
            student_subject_id::text AS student_subject_id,
            exercise_id, assigned_variant_key, answer_json, submitted_at, updated_at
       FROM public.course_lesson_exercise_drafts
      WHERE lesson_id = $1::bigint AND student_subject_id = $2::uuid`,
    [lessonId, studentSubjectId]
  );
  return rows;
}

async function ensureExerciseVariantLock(lessonId, studentSubjectId, exerciseId, variantKey, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lesson_exercise_drafts
       (lesson_id, student_subject_id, exercise_id, assigned_variant_key, answer_json)
     VALUES ($1::bigint, $2::uuid, $3, $4, '{}'::jsonb)
     ON CONFLICT (lesson_id, student_subject_id, exercise_id)
     DO UPDATE SET assigned_variant_key = CASE
       WHEN course_lesson_exercise_drafts.assigned_variant_key = '' THEN EXCLUDED.assigned_variant_key
       ELSE course_lesson_exercise_drafts.assigned_variant_key
     END
     RETURNING lesson_id::text AS lesson_id, exercise_id, assigned_variant_key, answer_json, submitted_at, updated_at`,
    [lessonId, studentSubjectId, exerciseId, variantKey || '']
  );
  return rows[0] || null;
}

async function upsertExerciseAnswer(lessonId, studentSubjectId, exerciseId, { assignedVariantKey, answerJson, submitted }, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lesson_exercise_drafts
       (lesson_id, student_subject_id, exercise_id, assigned_variant_key, answer_json, submitted_at, updated_at)
     VALUES ($1::bigint, $2::uuid, $3, $4, $5::jsonb, CASE WHEN $6::boolean THEN now() ELSE NULL END, now())
     ON CONFLICT (lesson_id, student_subject_id, exercise_id)
     DO UPDATE SET
       assigned_variant_key = CASE
         WHEN course_lesson_exercise_drafts.assigned_variant_key = '' THEN EXCLUDED.assigned_variant_key
         ELSE course_lesson_exercise_drafts.assigned_variant_key
       END,
       answer_json = EXCLUDED.answer_json,
       submitted_at = CASE WHEN $6::boolean THEN COALESCE(course_lesson_exercise_drafts.submitted_at, now()) ELSE course_lesson_exercise_drafts.submitted_at END,
       updated_at = now()
     RETURNING lesson_id::text AS lesson_id, exercise_id, assigned_variant_key, answer_json, submitted_at, updated_at`,
    [lessonId, studentSubjectId, exerciseId, assignedVariantKey || '', JSON.stringify(answerJson || {}), Boolean(submitted)]
  );
  return rows[0] || null;
}

// ---------- 2. 课后提问与讲师答疑 ----------

async function listQuestionsByLesson(courseId, lessonId, { filter = 'all', limit = 100 }, client) {
  const params = [courseId, lessonId];
  let extraWhere = '';
  if (filter === 'pending') {
    extraWhere = ' AND q.has_teacher_reply = FALSE';
  } else if (filter === 'answered') {
    extraWhere = ' AND q.has_teacher_reply = TRUE';
  }
  params.push(Math.max(1, Math.min(200, Number(limit) || 100)));
  const { rows } = await dbOf(client).query(
    `SELECT q.id::text AS id,
            q.course_id::text AS course_id,
            q.lesson_id::text AS lesson_id,
            q.author_subject_id::text AS author_subject_id,
            q.author_username,
            COALESCE(NULLIF(btrim(u.nickname), ''), q.author_username) AS author_display_name,
            q.body_text, q.anchor_sec, q.anchor_slide_index,
            q.is_pinned, q.has_teacher_reply, q.status,
            q.created_at, q.updated_at
       FROM public.course_lesson_questions q
       LEFT JOIN public.users u ON u.subject_id = q.author_subject_id
      WHERE q.course_id = $1::bigint
        AND q.lesson_id = $2::bigint
        AND q.status = 'active'${extraWhere}
      ORDER BY q.is_pinned DESC, q.created_at DESC, q.id DESC
      LIMIT $3`,
    params
  );
  return rows;
}

async function listRepliesByQuestionIds(questionIds, client) {
  if (!questionIds || !questionIds.length) return [];
  const { rows } = await dbOf(client).query(
    `SELECT r.id::text AS id,
            r.question_id::text AS question_id,
            r.author_subject_id::text AS author_subject_id,
            r.author_username,
            COALESCE(NULLIF(btrim(u.nickname), ''), r.author_username) AS author_display_name,
            r.is_teacher, r.body_text, r.status,
            r.created_at, r.updated_at
       FROM public.course_lesson_question_replies r
       LEFT JOIN public.users u ON u.subject_id = r.author_subject_id
      WHERE r.question_id = ANY($1::bigint[])
        AND r.status = 'active'
      ORDER BY r.created_at ASC, r.id ASC`,
    [questionIds]
  );
  return rows;
}

async function countQuestionsByLesson(courseId, lessonId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE has_teacher_reply = FALSE)::int AS pending,
            count(*) FILTER (WHERE has_teacher_reply = TRUE)::int AS answered
       FROM public.course_lesson_questions
      WHERE course_id = $1::bigint AND lesson_id = $2::bigint AND status = 'active'`,
    [courseId, lessonId]
  );
  return rows[0] || { total: 0, pending: 0, answered: 0 };
}

async function findQuestionInLesson(courseId, lessonId, questionId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT q.id::text AS id,
            q.course_id::text AS course_id,
            q.lesson_id::text AS lesson_id,
            q.author_subject_id::text AS author_subject_id,
            q.author_username,
            COALESCE(NULLIF(btrim(u.nickname), ''), q.author_username) AS author_display_name,
            u.status AS author_status,
            COALESCE(extract(epoch FROM u.created_at)::text, '') AS author_identity,
            q.body_text, q.anchor_sec, q.anchor_slide_index,
            q.is_pinned, q.has_teacher_reply, q.status,
            q.created_at, q.updated_at
       FROM public.course_lesson_questions q
       LEFT JOIN public.users u ON u.subject_id = q.author_subject_id
      WHERE q.id = $1::bigint AND q.course_id = $2::bigint AND q.lesson_id = $3::bigint`,
    [questionId, courseId, lessonId]
  );
  return rows[0] || null;
}

async function insertQuestion(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lesson_questions
       (course_id, lesson_id, author_subject_id, author_username, body_text, anchor_sec, anchor_slide_index)
     VALUES ($1::bigint, $2::bigint, $3::uuid, $4, $5, $6, $7)
     RETURNING id::text AS id, course_id::text AS course_id, lesson_id::text AS lesson_id,
               author_subject_id::text AS author_subject_id, author_username,
               body_text, anchor_sec, anchor_slide_index, is_pinned, has_teacher_reply,
               status, created_at, updated_at`,
    [
      data.courseId,
      data.lessonId,
      data.authorSubjectId,
      data.authorUsername,
      data.bodyText,
      data.anchorSec === undefined ? null : data.anchorSec,
      data.anchorSlideIndex === undefined ? null : data.anchorSlideIndex,
    ]
  );
  return rows[0];
}

async function insertQuestionReply(data, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_lesson_question_replies
       (question_id, author_subject_id, author_username, is_teacher, body_text)
     VALUES ($1::bigint, $2::uuid, $3, $4::boolean, $5)
     RETURNING id::text AS id, question_id::text AS question_id,
               author_subject_id::text AS author_subject_id, author_username,
               is_teacher, body_text, status, created_at, updated_at`,
    [data.questionId, data.authorSubjectId, data.authorUsername, Boolean(data.isTeacher), data.bodyText]
  );
  return rows[0];
}

async function markQuestionTeacherReplied(questionId, client) {
  await dbOf(client).query(
    `UPDATE public.course_lesson_questions
        SET has_teacher_reply = TRUE, updated_at = now()
      WHERE id = $1::bigint`,
    [questionId]
  );
}

async function updateQuestionModeration(courseId, lessonId, questionId, { isPinned, status }, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_lesson_questions
        SET is_pinned = COALESCE($4::boolean, is_pinned),
            status = COALESCE($5, status),
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint AND lesson_id = $3::bigint
      RETURNING id::text AS id, course_id::text AS course_id, lesson_id::text AS lesson_id,
                is_pinned, has_teacher_reply, status, updated_at`,
    [
      questionId,
      courseId,
      lessonId,
      isPinned === undefined ? null : Boolean(isPinned),
      status === undefined ? null : status,
    ]
  );
  return rows[0] || null;
}

module.exports = {
  listExerciseDrafts,
  ensureExerciseVariantLock,
  upsertExerciseAnswer,
  listQuestionsByLesson,
  listRepliesByQuestionIds,
  countQuestionsByLesson,
  findQuestionInLesson,
  insertQuestion,
  insertQuestionReply,
  markQuestionTeacherReplied,
  updateQuestionModeration,
};

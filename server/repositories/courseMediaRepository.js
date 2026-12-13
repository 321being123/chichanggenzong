// ========== 在线课程音频+PPT媒体包数据访问层（2026-12-13） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §9.3。
// 职责：只放 SQL，不放业务规则与文件 I/O。
'use strict';

const { pool } = require('../db');

function dbOf(client) {
  return client || pool;
}

async function getLessonMediaRecord(courseId, lessonId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, course_id::text AS course_id, title, status, is_free_preview,
            delivery_mode, media_pack_key, media_manifest_json, inline_exercises_json,
            video_duration_label, lecture_markdown, media_updated_at, revision::text AS revision
       FROM public.course_lessons
      WHERE id = $1::bigint AND course_id = $2::bigint`,
    [lessonId, courseId]
  );
  return rows[0] || null;
}

async function updateLessonMediaPack(courseId, lessonId, data, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_lessons
        SET delivery_mode = $3,
            media_pack_key = $4,
            media_manifest_json = $5::jsonb,
            inline_exercises_json = $6::jsonb,
            video_duration_label = COALESCE(NULLIF($7, ''), video_duration_label),
            lecture_markdown = CASE WHEN $8::boolean THEN $9 ELSE lecture_markdown END,
            media_updated_at = now(),
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, delivery_mode, media_pack_key,
                media_manifest_json, inline_exercises_json, video_duration_label,
                media_updated_at, revision::text AS revision`,
    [
      lessonId,
      courseId,
      data.deliveryMode || 'audio_ppt',
      data.mediaPackKey || '',
      JSON.stringify(data.mediaManifestJson || {}),
      JSON.stringify(data.inlineExercisesJson || []),
      data.videoDurationLabel || '',
      Boolean(data.replaceLectureMarkdown),
      data.lectureMarkdown || '',
    ]
  );
  return rows[0] || null;
}

async function updateLessonTimeline(courseId, lessonId, { mediaManifestJson, inlineExercisesJson }, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_lessons
        SET media_manifest_json = $3::jsonb,
            inline_exercises_json = $4::jsonb,
            media_updated_at = now(),
            revision = revision + 1,
            updated_at = now()
      WHERE id = $1::bigint AND course_id = $2::bigint
      RETURNING id::text AS id, course_id::text AS course_id, delivery_mode, media_pack_key,
                media_manifest_json, inline_exercises_json, media_updated_at, revision::text AS revision`,
    [
      lessonId,
      courseId,
      JSON.stringify(mediaManifestJson || {}),
      JSON.stringify(inlineExercisesJson || []),
    ]
  );
  return rows[0] || null;
}

module.exports = {
  getLessonMediaRecord,
  updateLessonMediaPack,
  updateLessonTimeline,
};

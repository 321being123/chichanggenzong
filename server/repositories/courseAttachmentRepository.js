// ========== 在线课程受控图片附件仓储（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §4.2、§4.3、§7.1。
// 职责：唯一 SQL 落点（course_attachments 与 course_attachment_refs 的插入、锁定、差量引用同步、
// 实时鉴权关联上下文查询、以及两阶段可重试垃圾回收状态机）。
'use strict';

const { pool } = require('../db/connection');

function dbOf(client) {
  return client || pool;
}

async function insertAttachment(row, client) {
  const { rows } = await dbOf(client).query(
    `INSERT INTO public.course_attachments
       (uploader_subject_id, storage_key, sha256, byte_size, width, height, status, unreferenced_since)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', now())
     RETURNING id::text AS id, uploader_subject_id::text AS uploader_subject_id,
               storage_key, sha256, byte_size, width, height, status,
               unreferenced_since, delete_attempts, last_delete_error, created_at`,
    [row.uploaderSubjectId, row.storageKey, row.sha256, row.byteSize, row.width, row.height]
  );
  return rows[0] || null;
}

async function findById(attachmentId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, uploader_subject_id::text AS uploader_subject_id,
            storage_key, sha256, byte_size, width, height, status,
            unreferenced_since, delete_attempts, last_delete_error, deleted_at, created_at
       FROM public.course_attachments
      WHERE id = $1::bigint`,
    [attachmentId]
  );
  return rows[0] || null;
}

// 锁住指定附件行（按 ID 升序避免死锁），供保存草稿/提交/发布评语前校验 status === 'active'
async function lockAttachmentsByIds(attachmentIds, client) {
  const ids = Array.from(new Set((attachmentIds || []).map(String).filter(Boolean)))
    .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : (BigInt(a) > BigInt(b) ? 1 : 0)));
  if (!ids.length) return [];
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, uploader_subject_id::text AS uploader_subject_id, status
       FROM public.course_attachments
      WHERE id = ANY($1::bigint[])
      ORDER BY id ASC
      FOR UPDATE`,
    [ids]
  );
  return rows;
}

async function listRefAttachmentIdsByOwner(refKind, refId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT attachment_id::text AS id
       FROM public.course_attachment_refs
      WHERE ref_kind = $1 AND ref_id = $2::bigint
      ORDER BY attachment_id ASC`,
    [refKind, refId]
  );
  return rows.map((r) => r.id);
}

// 差量同步可变对象引用（lesson_lecture / lesson_prompt / student_draft / teacher_draft）：
// 调用前必须已对目标附件行加锁并校验 status === 'active' 且归属合法。
async function syncMutableRefs(params, client) {
  const db = dbOf(client);
  const { refKind, refId, courseId, lessonId = null, homeworkId = null, attachmentIds = [] } = params;
  const desired = Array.from(new Set(attachmentIds.map(String).filter(Boolean)));
  const existing = await listRefAttachmentIdsByOwner(refKind, refId, db);

  const desiredSet = new Set(desired);
  const existingSet = new Set(existing);
  const toRemove = existing.filter((id) => !desiredSet.has(id));
  const toAdd = desired.filter((id) => !existingSet.has(id));

  if (toRemove.length) {
    await db.query(
      `DELETE FROM public.course_attachment_refs
        WHERE ref_kind = $1 AND ref_id = $2::bigint
          AND attachment_id = ANY($3::bigint[])`,
      [refKind, refId, toRemove]
    );
    // 被解除引用的附件若全局已无任何引用，记录 unreferenced_since（用于 48h 后回收）
    await db.query(
      `UPDATE public.course_attachments a
          SET unreferenced_since = COALESCE(a.unreferenced_since, now())
        WHERE a.id = ANY($1::bigint[])
          AND a.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM public.course_attachment_refs r WHERE r.attachment_id = a.id
          )`,
      [toRemove]
    );
  }

  if (toAdd.length) {
    await db.query(
      `INSERT INTO public.course_attachment_refs
         (attachment_id, ref_kind, ref_id, course_id, lesson_id, homework_id)
       SELECT aid, $2, $3::bigint, $4::bigint, $5::bigint, $6::bigint
         FROM unnest($1::bigint[]) AS aid
       ON CONFLICT (attachment_id, ref_kind, ref_id) DO NOTHING`,
      [toAdd, refKind, refId, courseId, lessonId, homeworkId]
    );
  }

  if (desired.length) {
    // 凡当前被引用的附件，清除 unreferenced_since，防止进入回收队列
    await db.query(
      `UPDATE public.course_attachments
          SET unreferenced_since = NULL
        WHERE id = ANY($1::bigint[]) AND status = 'active'`,
      [desired]
    );
  }

  return { added: toAdd.length, removed: toRemove.length, total: desired.length };
}

// 为不可变正式记录（homework_attempt / homework_review）追加永久引用
async function insertPermanentRefs(params, client) {
  const db = dbOf(client);
  const { refKind, refId, courseId, lessonId = null, homeworkId = null, attachmentIds = [] } = params;
  const ids = Array.from(new Set(attachmentIds.map(String).filter(Boolean)));
  if (!ids.length) return 0;

  const { rowCount } = await db.query(
    `INSERT INTO public.course_attachment_refs
       (attachment_id, ref_kind, ref_id, course_id, lesson_id, homework_id)
     SELECT aid, $2, $3::bigint, $4::bigint, $5::bigint, $6::bigint
       FROM unnest($1::bigint[]) AS aid
     ON CONFLICT (attachment_id, ref_kind, ref_id) DO NOTHING`,
    [ids, refKind, refId, courseId, lessonId, homeworkId]
  );

  await db.query(
    `UPDATE public.course_attachments
        SET unreferenced_since = NULL
      WHERE id = ANY($1::bigint[]) AND status = 'active'`,
    [ids]
  );
  return rowCount;
}

// 检查一组附件 ID 是否已经合法绑定在指定作业/课时对象上（用于编辑他人讲义或保存勘误时复用已有图片）
async function listAttachmentIdsBoundToScope(params, client) {
  const db = dbOf(client);
  const { attachmentIds = [], courseId = null, lessonId = null, homeworkId = null } = params;
  if (!attachmentIds.length) return new Set();
  const conds = ['attachment_id = ANY($1::bigint[])'];
  const values = [attachmentIds];
  if (homeworkId != null) {
    values.push(homeworkId);
    conds.push(`homework_id = $${values.length}::bigint`);
  } else if (lessonId != null) {
    values.push(lessonId);
    conds.push(`lesson_id = $${values.length}::bigint`);
  } else if (courseId != null) {
    values.push(courseId);
    conds.push(`course_id = $${values.length}::bigint`);
  }
  const { rows } = await db.query(
    `SELECT DISTINCT attachment_id::text AS id FROM public.course_attachment_refs WHERE ${conds.join(' AND ')}`,
    values
  );
  return new Set(rows.map((r) => r.id));
}

// 读取某附件的所有有效引用及其关联课程/课时/作业/轮次/评语版本上下文（供 6 项统一访问裁决函数实时判定）
async function listAttachmentRefsWithContext(attachmentId, client) {
  const { rows } = await dbOf(client).query(
    `SELECT
       r.ref_kind,
       r.ref_id::text AS ref_id,
       r.course_id::text AS course_id,
       r.lesson_id::text AS lesson_id,
       r.homework_id::text AS homework_id,
       c.status AS course_status,
       c.access_level AS course_access_level,
       l.status AS lesson_status,
       l.is_free_preview AS lesson_is_free_preview,
       l.assignment_mode AS lesson_assignment_mode,
       l.submission_state AS lesson_submission_state,
       l.allow_revision_after_close AS lesson_allow_revision_after_close,
       l.peer_share_state AS lesson_peer_share_state,
       h.student_subject_id::text AS hw_student_subject_id,
       h.status AS hw_status,
       h.last_allocated_attempt_no AS hw_last_allocated_attempt_no,
       h.latest_passed_attempt_no AS hw_latest_passed_attempt_no,
       h.student_opt_out_peer_share AS hw_student_opt_out_peer_share,
       h.teacher_hidden_from_peers AS hw_teacher_hidden_from_peers,
       att.attempt_no AS ref_attempt_no,
       att.attempt_state AS ref_attempt_state,
       rev.attempt_no AS review_attempt_no,
       rev.version_no AS review_version_no,
       rev_att.latest_review_version AS review_attempt_latest_version
     FROM public.course_attachment_refs r
     LEFT JOIN public.courses c ON c.id = r.course_id
     LEFT JOIN public.course_lessons l ON l.id = r.lesson_id
     LEFT JOIN public.course_homeworks h ON h.id = r.homework_id
     LEFT JOIN public.course_homework_attempts att
       ON r.ref_kind = 'homework_attempt' AND att.id = r.ref_id
     LEFT JOIN public.course_homework_reviews rev
       ON r.ref_kind = 'homework_review' AND rev.id = r.ref_id
     LEFT JOIN public.course_homework_attempts rev_att
       ON r.ref_kind = 'homework_review' AND rev_att.id = rev.attempt_id
     WHERE r.attachment_id = $1::bigint`,
    [attachmentId]
  );
  return rows;
}

// ---------- 两阶段可重试垃圾回收（§4.3） ----------

// 第一阶段：短事务内原子摘牌（FOR UPDATE SKIP LOCKED + 二次确认 NOT EXISTS refs -> status='pending_delete'）
async function claimUnreferencedToPendingDelete({ graceHours = 48, batchSize = 200 } = {}, client) {
  const db = dbOf(client);
  const { rows } = await db.query(
    `WITH candidates AS (
       SELECT a.id
         FROM public.course_attachments a
        WHERE a.status = 'active'
          AND COALESCE(a.unreferenced_since, a.created_at) <= now() - ($1::numeric * interval '1 hour')
          AND NOT EXISTS (
            SELECT 1 FROM public.course_attachment_refs r WHERE r.attachment_id = a.id
          )
        ORDER BY COALESCE(a.unreferenced_since, a.created_at) ASC, a.id ASC
        LIMIT $2
        FOR UPDATE OF a SKIP LOCKED
     )
     UPDATE public.course_attachments a
        SET status = 'pending_delete'
       FROM candidates c
      WHERE a.id = c.id
        AND a.status = 'active'
        AND NOT EXISTS (
          SELECT 1 FROM public.course_attachment_refs r WHERE r.attachment_id = a.id
        )
     RETURNING a.id::text AS id, a.storage_key`,
    [Number(graceHours), Math.min(Math.max(parseInt(batchSize, 10) || 200, 1), 200)]
  );
  return rows;
}

// 第二阶段读取待删盘队列（delete_attempts < maxAttempts）
async function listPendingDeleteBatch({ maxAttempts = 10, batchSize = 200 } = {}, client) {
  const { rows } = await dbOf(client).query(
    `SELECT id::text AS id, storage_key, delete_attempts
       FROM public.course_attachments
      WHERE status = 'pending_delete'
        AND delete_attempts < $1
      ORDER BY id ASC
      LIMIT $2`,
    [maxAttempts, Math.min(Math.max(parseInt(batchSize, 10) || 200, 1), 200)]
  );
  return rows;
}

async function markDeleted(attachmentId, client) {
  await dbOf(client).query(
    `UPDATE public.course_attachments
        SET status = 'deleted', deleted_at = now(), last_delete_error = ''
      WHERE id = $1::bigint AND status = 'pending_delete'`,
    [attachmentId]
  );
}

async function recordDeleteError(attachmentId, errorMessage, client) {
  const { rows } = await dbOf(client).query(
    `UPDATE public.course_attachments
        SET delete_attempts = delete_attempts + 1,
            last_delete_error = $2
      WHERE id = $1::bigint AND status = 'pending_delete'
      RETURNING id::text AS id, delete_attempts, last_delete_error`,
    [attachmentId, String(errorMessage || '').slice(0, 400)]
  );
  return rows[0] || null;
}

async function countStubbornDeleteFailures(minAttempts = 3, client) {
  const { rows } = await dbOf(client).query(
    `SELECT count(*)::int AS cnt
       FROM public.course_attachments
      WHERE status = 'pending_delete' AND delete_attempts >= $1`,
    [minAttempts]
  );
  return rows[0] ? rows[0].cnt : 0;
}

async function pruneOldDeletedTombstones(retentionDays = 30, client) {
  const { rowCount } = await dbOf(client).query(
    `DELETE FROM public.course_attachments a
      WHERE a.status = 'deleted'
        AND a.deleted_at IS NOT NULL
        AND a.deleted_at < now() - ($1::int * interval '1 day')
        AND NOT EXISTS (
          SELECT 1 FROM public.course_attachment_refs r WHERE r.attachment_id = a.id
        )`,
    [retentionDays]
  );
  return rowCount;
}

module.exports = {
  insertAttachment,
  findById,
  lockAttachmentsByIds,
  listRefAttachmentIdsByOwner,
  syncMutableRefs,
  insertPermanentRefs,
  listAttachmentIdsBoundToScope,
  listAttachmentRefsWithContext,
  claimUnreferencedToPendingDelete,
  listPendingDeleteBatch,
  markDeleted,
  recordDeleteError,
  countStubbornDeleteFailures,
  pruneOldDeletedTombstones,
};

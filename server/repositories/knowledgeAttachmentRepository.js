// ========== 知识库受控附件与多文引用仓储（2026-12-05） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §6.1–§6.2。
// 职责：只承载 knowledge_attachments 与 knowledge_attachment_refs 的标准 SQL 与行锁操作，
// 不包含文件系统 I/O、sharp 图像编码或 HTTP 协议逻辑。
'use strict';

const { pool } = require('../db');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuidList(list) {
  const seen = new Set();
  const out = [];
  (Array.isArray(list) ? list : []).forEach((v) => {
    const s = String(v || '').trim().toLowerCase();
    if (UUID_RE.test(s) && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  });
  out.sort();
  return out;
}

async function findBySubjectAndSha(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT attachment_id::text AS attachment_id,
            uploader_subject_id::text AS uploader_subject_id,
            uploader_username, storage_key, original_name, mime_type,
            byte_size, width, height, sha256, source_kind, orphaned_at, created_at
       FROM public.knowledge_attachments
      WHERE uploader_subject_id = $1::uuid AND sha256 = $2`,
    [params.uploaderSubjectId, params.sha256],
  );
  return rows[0] || null;
}

async function insertAttachment(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `INSERT INTO public.knowledge_attachments (
       attachment_id, uploader_subject_id, uploader_username, storage_key,
       original_name, mime_type, byte_size, width, height, sha256, source_kind, orphaned_at
     )
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     RETURNING attachment_id::text AS attachment_id,
               uploader_subject_id::text AS uploader_subject_id,
               uploader_username, storage_key, original_name, mime_type,
               byte_size, width, height, sha256, source_kind, orphaned_at, created_at`,
    [
      params.attachmentId,
      params.uploaderSubjectId,
      params.uploaderUsername,
      params.storageKey,
      params.originalName || '',
      params.mimeType,
      params.byteSize,
      params.width || null,
      params.height || null,
      params.sha256,
      params.sourceKind || 'upload',
    ],
  );
  return rows[0] || null;
}

// 刷新孤儿时间戳（重复上传尚未绑定的同图时刷新 48h 窗口）
async function touchOrphanedAt(params, tx) {
  const runner = tx || pool;
  await runner.query(
    `UPDATE public.knowledge_attachments
        SET orphaned_at = now()
      WHERE attachment_id = $1::uuid AND orphaned_at IS NOT NULL`,
    [params.attachmentId],
  );
}

// 实时权限查询：一次查出附件元数据与是否被任一已发布文章引用
async function findByIdWithVisibility(params, tx) {
  const runner = tx || pool;
  const id = String(params.attachmentId || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const { rows } = await runner.query(
    `SELECT ka.attachment_id::text AS attachment_id,
            ka.uploader_subject_id::text AS uploader_subject_id,
            ka.uploader_username,
            ka.storage_key,
            ka.original_name,
            ka.mime_type,
            ka.byte_size,
            ka.width,
            ka.height,
            ka.sha256,
            ka.orphaned_at,
            EXISTS (
              SELECT 1
                FROM public.knowledge_attachment_refs r
                JOIN public.articles a ON a.id = r.article_id
               WHERE r.attachment_id = ka.attachment_id
                 AND a.status = 'published'
            ) AS has_published_ref
       FROM public.knowledge_attachments ka
      WHERE ka.attachment_id = $1::uuid`,
    [id],
  );
  return rows[0] || null;
}

// 同步单篇文章引用的附件集合（在文章新建/更新同一事务内调用）：
// 1. 按确定顺序对全部涉及附件加 FOR UPDATE 排它锁，杜绝死锁以及与 48h 孤儿清理的并发竞态；
// 2. 新增绑定仅允许绑定上传者本人（uploader_subject_id === actorSubjectId）或本文章原本已绑定的附件；
// 3. 移除引用后，仅当该附件已无任何其他文章引用时才置 orphaned_at = now()。
async function syncArticleAttachments(params, tx) {
  const runner = tx || pool;
  const articleId = parseInt(params.articleId, 10);
  if (!Number.isInteger(articleId) || articleId <= 0) return { bound: [], removed: [] };

  const nextIds = normalizeUuidList(params.nextAttachmentIds);
  const actorSubjectId = params.actorSubjectId ? String(params.actorSubjectId).trim().toLowerCase() : null;

  const existingRes = await runner.query(
    `SELECT attachment_id::text AS attachment_id
       FROM public.knowledge_attachment_refs
      WHERE article_id = $1
      ORDER BY attachment_id ASC`,
    [articleId],
  );
  const existingSet = new Set(existingRes.rows.map((r) => r.attachment_id.toLowerCase()));
  const nextSet = new Set(nextIds);

  const allCandidates = normalizeUuidList([...existingSet, ...nextIds]);
  if (!allCandidates.length) return { bound: [], removed: [] };

  // 排它锁：与 cleanupOrphanKnowledgeAttachments 的 FOR UPDATE SKIP LOCKED 互斥
  const lockedRes = await runner.query(
    `SELECT attachment_id::text AS attachment_id,
            uploader_subject_id::text AS uploader_subject_id
       FROM public.knowledge_attachments
      WHERE attachment_id = ANY($1::uuid[])
      ORDER BY attachment_id ASC
      FOR UPDATE`,
    [allCandidates],
  );
  const lockedMap = new Map();
  lockedRes.rows.forEach((r) => {
    lockedMap.set(r.attachment_id.toLowerCase(), r.uploader_subject_id.toLowerCase());
  });

  const allowedToBind = [];
  for (const id of nextIds) {
    if (!lockedMap.has(id)) continue;
    if (existingSet.has(id)) {
      allowedToBind.push(id);
      continue;
    }
    const ownerSubject = lockedMap.get(id);
    if (actorSubjectId && ownerSubject === actorSubjectId) {
      allowedToBind.push(id);
    }
  }

  for (const id of allowedToBind) {
    if (!existingSet.has(id)) {
      await runner.query(
        `INSERT INTO public.knowledge_attachment_refs (article_id, attachment_id)
         VALUES ($1, $2::uuid)
         ON CONFLICT (article_id, attachment_id) DO NOTHING`,
        [articleId, id],
      );
    }
  }

  if (allowedToBind.length) {
    await runner.query(
      `UPDATE public.knowledge_attachments
          SET orphaned_at = NULL
        WHERE attachment_id = ANY($1::uuid[])
          AND orphaned_at IS NOT NULL`,
      [allowedToBind],
    );
  }

  const removed = [];
  for (const id of existingSet) {
    if (!nextSet.has(id)) removed.push(id);
  }
  if (removed.length) {
    await runner.query(
      `DELETE FROM public.knowledge_attachment_refs
        WHERE article_id = $1
          AND attachment_id = ANY($2::uuid[])`,
      [articleId, removed],
    );
    await runner.query(
      `UPDATE public.knowledge_attachments ka
          SET orphaned_at = now()
        WHERE ka.attachment_id = ANY($1::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM public.knowledge_attachment_refs r
             WHERE r.attachment_id = ka.attachment_id
          )`,
      [removed],
    );
  }

  return { bound: allowedToBind, removed };
}

// 删除文章前锁定其关联附件，返回已锁定的 attachment_id 列表
async function lockArticleAttachmentsForDelete(params, tx) {
  const runner = tx || pool;
  const articleId = parseInt(params.articleId, 10);
  if (!Number.isInteger(articleId) || articleId <= 0) return [];
  const { rows } = await runner.query(
    `SELECT ka.attachment_id::text AS attachment_id
       FROM public.knowledge_attachments ka
       JOIN public.knowledge_attachment_refs r ON r.attachment_id = ka.attachment_id
      WHERE r.article_id = $1
      ORDER BY ka.attachment_id ASC
      FOR UPDATE OF ka`,
    [articleId],
  );
  return rows.map((r) => r.attachment_id.toLowerCase());
}

// 文章删除（refs 级联清除）后，将不再被任何文章引用的附件置 orphaned_at = now()
async function markOrphanedIfUnreferenced(params, tx) {
  const runner = tx || pool;
  const ids = normalizeUuidList(params.attachmentIds);
  if (!ids.length) return 0;
  const { rowCount } = await runner.query(
    `UPDATE public.knowledge_attachments ka
        SET orphaned_at = now()
      WHERE ka.attachment_id = ANY($1::uuid[])
        AND NOT EXISTS (
          SELECT 1 FROM public.knowledge_attachment_refs r
           WHERE r.attachment_id = ka.attachment_id
        )`,
    [ids],
  );
  return rowCount || 0;
}

// 在短事务内锁定并删除超过保留窗口且零引用的孤儿附件记录，返回待删物理文件列表
async function claimAndDeleteExpiredOrphans(params, tx) {
  const runner = tx || pool;
  const graceHours = Math.max(0, Number(params.graceHours != null ? params.graceHours : 48));
  const batchSize = Math.min(Math.max(parseInt(params.batchSize, 10) || 100, 1), 500);
  const { rows } = await runner.query(
    `WITH due AS (
       SELECT ka.attachment_id
         FROM public.knowledge_attachments ka
        WHERE ka.orphaned_at IS NOT NULL
          AND ka.orphaned_at <= now() - make_interval(hours => $1)
          AND NOT EXISTS (
            SELECT 1 FROM public.knowledge_attachment_refs r
             WHERE r.attachment_id = ka.attachment_id
          )
        ORDER BY ka.orphaned_at ASC
        LIMIT $2
        FOR UPDATE OF ka SKIP LOCKED
     )
     DELETE FROM public.knowledge_attachments ka
      USING due
      WHERE ka.attachment_id = due.attachment_id
        AND NOT EXISTS (
          SELECT 1 FROM public.knowledge_attachment_refs r
           WHERE r.attachment_id = ka.attachment_id
        )
     RETURNING ka.attachment_id::text AS attachment_id, ka.storage_key`,
    [graceHours, batchSize],
  );
  return rows;
}

async function listAttachmentRefs(params, tx) {
  const runner = tx || pool;
  const id = String(params.attachmentId || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) return [];
  const { rows } = await runner.query(
    `SELECT article_id FROM public.knowledge_attachment_refs WHERE attachment_id = $1::uuid ORDER BY article_id ASC`,
    [id],
  );
  return rows.map((r) => r.article_id);
}

module.exports = {
  findBySubjectAndSha,
  insertAttachment,
  touchOrphanedAt,
  findByIdWithVisibility,
  syncArticleAttachments,
  lockArticleAttachmentsForDelete,
  markOrphanedIfUnreferenced,
  claimAndDeleteExpiredOrphans,
  listAttachmentRefs,
};

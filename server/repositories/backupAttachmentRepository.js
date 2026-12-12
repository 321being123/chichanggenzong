// 备份恢复附件对账仓储（Item 05）
// 分别查询反馈、知识与课程三类附件元数据；课程附件显式区分 status='active' 与已撤回/删除。
'use strict';

const { pool } = require('../db/connection');

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function listFeedbackAttachments(tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT id::text AS id, storage_key, size_bytes::bigint AS expected_size,
            TRIM(sha256) AS expected_sha256, (removed_at IS NULL) AS is_active
       FROM public.feedback_attachments
      ORDER BY id ASC`
  );
  return rows;
}

async function listKnowledgeAttachments(tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT attachment_id::text AS id, storage_key, byte_size::bigint AS expected_size,
            TRIM(sha256) AS expected_sha256, (orphaned_at IS NULL) AS is_active
       FROM public.knowledge_attachments
      ORDER BY created_at ASC`
  );
  return rows;
}

async function listCourseAttachments(tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT id::text AS id, storage_key, byte_size::bigint AS expected_size,
            TRIM(sha256) AS expected_sha256, status, (status = 'active') AS is_active
       FROM public.course_attachments
      ORDER BY id ASC`
  );
  return rows;
}

module.exports = {
  listFeedbackAttachments,
  listKnowledgeAttachments,
  listCourseAttachments,
};

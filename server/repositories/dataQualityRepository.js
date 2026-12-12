// 后台数据质量视图只读仓储（Item 18）
// 原则：
//   1) 以 ops.dataset_partitions 的 (dataset_code, scope_key, partition_key) 为行身份；
//   2) 一对多告警与来源记录先按作用域聚合再关联，绝不放大分区计数；
//   3) 严格只读，绝不触发外采、补数、关闭告警或发布分区。
'use strict';

const { pool } = require('../db/connection');

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function readLatestPartitionDate(tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT MAX(partition_key)::text AS latest_date FROM ops.dataset_partitions`
  );
  return rows[0] ? rows[0].latest_date : null;
}

async function listDataQualityPartitions({
  datasetCode = null,
  scopeKey = null,
  fromDate = null,
  toDate = null,
  status = null,
  limit = 100,
  offset = 0,
} = {}, tx) {
  const exec = executorOf(tx);
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const { rows } = await exec(
    `WITH agg_alerts AS (
       SELECT a.scope_key,
              COUNT(*)::int AS total_alerts,
              COUNT(*) FILTER (WHERE a.status IN ('open', 'pending', 'sending', 'failed'))::int AS active_alerts,
              ARRAY_AGG(a.alert_id::text ORDER BY a.alert_id DESC) FILTER (WHERE a.status IN ('open', 'pending', 'sending', 'failed')) AS active_alert_ids
         FROM ops.alert_notifications a
        WHERE a.scope_type = 'dataset'
        GROUP BY a.scope_key
     ),
     base AS (
       SELECT p.partition_id::text AS partition_id,
              p.dataset_code,
              p.scope_key,
              p.partition_key::text AS target_date,
              p.data_as_of::text AS data_as_of,
              p.status AS publication_status,
              p.quality_status,
              p.query_status,
              p.is_stale,
              p.stale_reason,
              p.row_count,
              p.published_at,
              p.updated_at,
              p.diagnostics,
              s.source_code,
              COALESCE(al.total_alerts, 0)::int AS total_alerts,
              COALESCE(al.active_alerts, 0)::int AS active_alerts,
              COALESCE(al.active_alert_ids, ARRAY[]::text[]) AS active_alert_ids
         FROM ops.dataset_partitions p
         LEFT JOIN ops.data_sources s ON s.source_id = p.source_id
         LEFT JOIN agg_alerts al
           ON al.scope_key = (p.dataset_code || ':' || p.scope_key || ':' || p.partition_key::text)
        WHERE ($1::text IS NULL OR p.dataset_code = $1)
          AND ($2::text IS NULL OR p.scope_key = $2)
          AND ($3::date IS NULL OR p.partition_key >= $3::date)
          AND ($4::date IS NULL OR p.partition_key <= $4::date)
          AND (
            $5::text IS NULL
            OR p.status = $5
            OR COALESCE(p.quality_status, p.diagnostics->>'quality_status', '') = $5
          )
     )
     SELECT b.*, COUNT(*) OVER ()::int AS total_count
       FROM base b
      ORDER BY b.target_date DESC, b.dataset_code ASC, b.scope_key ASC
      LIMIT $6 OFFSET $7`,
    [datasetCode || null, scopeKey || null, fromDate || null, toDate || null, status || null, safeLimit, safeOffset]
  );
  return {
    rows,
    total: rows.length ? Number(rows[0].total_count || 0) : 0,
  };
}

module.exports = {
  readLatestPartitionDate,
  listDataQualityPartitions,
};

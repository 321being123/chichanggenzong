'use strict';

// 统一失效协议权威修订号仓储（2026-12-28 全站提速方案 12.8）
// 仅承载参数化 SQL，同事务推进修订号，保证回滚不推进版本、批量轻量查询版本向量。

const { pool } = require('../db/connection');

function queryOf(executor) {
  if (typeof executor === 'function') return executor;
  if (executor && typeof executor.query === 'function') return executor.query.bind(executor);
  return pool.query.bind(pool);
}

function isoDateOrNull(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    if (!Number.isFinite(t)) return null;
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(value);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    return y && m && d ? `${y}-${m}-${d}` : null;
  }
  const s = String(value).trim();
  const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

async function bumpRevision(datasetKey, options = {}, executor = pool) {
  const key = String(datasetKey || '').trim();
  if (!key) return null;
  const run = queryOf(executor);
  const qualityStatus = String(options.qualityStatus || 'passed');
  const dataAsOf = isoDateOrNull(options.dataAsOf);
  const scopeMeta = options.scopeMeta && typeof options.scopeMeta === 'object' ? options.scopeMeta : {};
  const result = await run(
    `INSERT INTO ops.dataset_revisions (dataset_key, revision, quality_status, data_as_of, scope_meta, updated_at)
     VALUES ($1, 1, $2, $3::date, $4::jsonb, now())
     ON CONFLICT (dataset_key) DO UPDATE SET
       revision = ops.dataset_revisions.revision + 1,
       quality_status = EXCLUDED.quality_status,
       data_as_of = COALESCE(EXCLUDED.data_as_of, ops.dataset_revisions.data_as_of),
       scope_meta = ops.dataset_revisions.scope_meta || EXCLUDED.scope_meta,
       updated_at = now()
     RETURNING dataset_key, revision, quality_status, to_char(data_as_of, 'YYYY-MM-DD') AS data_as_of, scope_meta, updated_at`,
    [key, qualityStatus, dataAsOf, JSON.stringify(scopeMeta)],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

async function bumpRevisionsBatch(entries = [], executor = pool) {
  const normalized = [];
  const seen = new Set();
  for (const item of entries) {
    const key = typeof item === 'string' ? item.trim() : String(item && item.datasetKey || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      key,
      qualityStatus: typeof item === 'object' && item.qualityStatus ? String(item.qualityStatus) : 'passed',
      dataAsOf: typeof item === 'object' ? isoDateOrNull(item.dataAsOf) : null,
      scopeMeta: typeof item === 'object' && item.scopeMeta && typeof item.scopeMeta === 'object' ? item.scopeMeta : {},
    });
  }
  if (normalized.length === 0) return [];
  const run = queryOf(executor);
  const keys = normalized.map((x) => x.key);
  const qualities = normalized.map((x) => x.qualityStatus);
  const dates = normalized.map((x) => x.dataAsOf);
  const metas = normalized.map((x) => JSON.stringify(x.scopeMeta));
  const result = await run(
    `INSERT INTO ops.dataset_revisions (dataset_key, revision, quality_status, data_as_of, scope_meta, updated_at)
     SELECT u.dataset_key, 1, u.quality_status, u.data_as_of, u.scope_meta, now()
       FROM unnest($1::text[], $2::text[], $3::date[], $4::jsonb[])
         AS u(dataset_key, quality_status, data_as_of, scope_meta)
     ON CONFLICT (dataset_key) DO UPDATE SET
       revision = ops.dataset_revisions.revision + 1,
       quality_status = EXCLUDED.quality_status,
       data_as_of = COALESCE(EXCLUDED.data_as_of, ops.dataset_revisions.data_as_of),
       scope_meta = ops.dataset_revisions.scope_meta || EXCLUDED.scope_meta,
       updated_at = now()
     RETURNING dataset_key, revision, quality_status, to_char(data_as_of, 'YYYY-MM-DD') AS data_as_of, scope_meta, updated_at`,
    [keys, qualities, dates, metas],
  );
  return result && Array.isArray(result.rows) ? result.rows : [];
}

async function readRevisions(datasetKeys = [], executor = pool) {
  const keys = Array.from(new Set(
    (Array.isArray(datasetKeys) ? datasetKeys : [])
      .map((k) => String(k || '').trim())
      .filter(Boolean),
  ));
  if (keys.length === 0) return { rows: [], map: new Map() };
  const run = queryOf(executor);
  const result = await run(
    `SELECT dataset_key, revision, quality_status,
            to_char(data_as_of, 'YYYY-MM-DD') AS data_as_of,
            scope_meta, updated_at
       FROM ops.dataset_revisions
      WHERE dataset_key = ANY($1::text[])`,
    [keys],
  );
  const rows = result && Array.isArray(result.rows) ? result.rows : [];
  const map = new Map();
  for (const row of rows) {
    map.set(row.dataset_key, {
      datasetKey: row.dataset_key,
      revision: Number(row.revision || 0),
      qualityStatus: row.quality_status || 'passed',
      dataAsOf: row.data_as_of || null,
      scopeMeta: row.scope_meta || {},
      updatedAt: row.updated_at || null,
    });
  }
  return { rows, map };
}

// 单次轻量查询批量读取 revisions 与最新 dataset_partitions 版本向量（PG 权威裁决）
async function readVersionVector({ revisionKeys = [], partitionSpecs = [] } = {}, executor = pool) {
  const revKeys = Array.from(new Set(revisionKeys.map((k) => String(k || '').trim()).filter(Boolean)));
  const partCodes = [];
  const partScopes = [];
  for (const spec of partitionSpecs) {
    if (!spec || !spec.datasetCode) continue;
    partCodes.push(String(spec.datasetCode));
    partScopes.push(String(spec.scopeKey || ''));
  }
  const run = queryOf(executor);
  const result = await run(
    `WITH rev_rows AS (
       SELECT 'rev' AS kind,
              dataset_key AS k1,
              '' AS k2,
              revision::bigint AS revision,
              quality_status AS status,
              to_char(data_as_of, 'YYYY-MM-DD') AS data_as_of,
              false AS is_stale
         FROM ops.dataset_revisions
        WHERE dataset_key = ANY($1::text[])
     ),
     part_targets AS (
       SELECT u.dataset_code, u.scope_key
         FROM unnest($2::text[], $3::text[]) AS u(dataset_code, scope_key)
     ),
     part_rows AS (
       SELECT 'part' AS kind,
              p.dataset_code AS k1,
              p.scope_key AS k2,
              COALESCE(p.revision, 1)::bigint AS revision,
              p.status AS status,
              to_char(COALESCE(p.data_as_of, p.partition_key), 'YYYY-MM-DD') AS data_as_of,
              COALESCE(p.is_stale, false) AS is_stale
         FROM part_targets t
         JOIN LATERAL (
           SELECT dataset_code, scope_key, partition_key, data_as_of, status, is_stale, revision
             FROM ops.dataset_partitions
            WHERE dataset_code = t.dataset_code
              AND scope_key = t.scope_key
              AND status IN ('published', 'partial_published')
            ORDER BY partition_key DESC
            LIMIT 1
         ) p ON true
     )
     SELECT * FROM rev_rows
     UNION ALL
     SELECT * FROM part_rows`,
    [revKeys, partCodes, partScopes],
  );
  const rows = result && Array.isArray(result.rows) ? result.rows : [];
  const revisions = {};
  const partitions = {};
  for (const row of rows) {
    if (row.kind === 'rev') {
      revisions[row.k1] = {
        revision: Number(row.revision || 0),
        qualityStatus: row.status || 'passed',
        dataAsOf: row.data_as_of || null,
      };
    } else if (row.kind === 'part') {
      partitions[`${row.k1}:${row.k2}`] = {
        datasetCode: row.k1,
        scopeKey: row.k2,
        revision: Number(row.revision || 0),
        status: row.status || null,
        dataAsOf: row.data_as_of || null,
        isStale: Boolean(row.is_stale),
      };
    }
  }
  return { revisions, partitions };
}

module.exports = {
  bumpRevision,
  bumpRevisionsBatch,
  readRevisions,
  readVersionVector,
};

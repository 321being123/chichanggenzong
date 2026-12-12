// 选股中心用户配置、请求幂等绑定与主档辅助仓储（Item 16 模块拆分）
'use strict';

const { pool } = require('../../db/connection');

const MARKET_TAXONOMIES = {
  CN: ['SW2021', 'SW'],
  HK: ['HSICS', 'GICS', 'SW2021'],
};

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function readUserSettings(username, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT stock_selection_settings, stock_selection_settings_revision FROM users WHERE username = $1`, [username]);
  const row = rows[0];
  if (!row) return null;
  return {
    settings: row.stock_selection_settings || {},
    revision: Number(row.stock_selection_settings_revision || 0),
  };
}

async function readUserSettingsForUpdate(username, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT stock_selection_settings, stock_selection_settings_revision, subject_id::text AS subject_id
      FROM users WHERE username = $1 FOR UPDATE`, [username]);
  const row = rows[0];
  if (!row) return null;
  return {
    settings: row.stock_selection_settings || {},
    revision: Number(row.stock_selection_settings_revision || 0),
    subjectId: row.subject_id,
  };
}

async function readUserSubjectId(username, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`SELECT subject_id::text AS subject_id FROM users WHERE username = $1`, [username]);
  return rows[0] ? rows[0].subject_id : null;
}

async function findPersonalRunByRequestId({ username, subjectId, requestId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT run_id, market, input_hash, input_manifest, settings_revision, supersedes_run_id,
           position_ratio, budget_ratio, owner_subject_id::text AS owner_subject_id
      FROM analytics.stock_selection_runs
     WHERE request_id = $2 AND run_kind = 'personal'
       AND (
         ($3::uuid IS NOT NULL AND owner_subject_id = $3::uuid)
         OR ($3::uuid IS NULL AND owner_subject_id IS NULL AND owner_username = $1)
       )
     ORDER BY run_id DESC LIMIT 1`, [username || null, requestId, subjectId || null]);
  return rows[0] || null;
}

async function findStockSelectionRequestBinding({ username, subjectId, requestId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT b.binding_id, b.run_id, b.input_hash, b.owner_subject_id::text AS owner_subject_id,
           r.market, r.input_manifest, r.settings_revision, r.supersedes_run_id, r.position_ratio, r.budget_ratio
      FROM analytics.stock_selection_request_bindings b
      JOIN analytics.stock_selection_runs r ON r.run_id = b.run_id
     WHERE b.owner_username = $1
       AND b.client_request_id = $2
       AND ($3::uuid IS NOT DISTINCT FROM b.owner_subject_id)
     ORDER BY b.binding_id DESC LIMIT 1`, [username, requestId, subjectId || null]);
  return rows[0] || null;
}

async function bindStockSelectionRequest({ username, subjectId, requestId, inputHash, runId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    INSERT INTO analytics.stock_selection_request_bindings
      (owner_username, owner_subject_id, client_request_id, input_hash, run_id)
    VALUES ($1,$2::uuid,$3,$4,$5)
    ON CONFLICT DO NOTHING
    RETURNING binding_id, run_id, input_hash`, [username, subjectId || null, requestId, inputHash, runId]);
  if (rows[0]) return rows[0];
  return findStockSelectionRequestBinding({ username, subjectId, requestId }, tx);
}

async function saveUserSettings({ username, settings, expectedRevision, expectedSubjectId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    UPDATE users
       SET stock_selection_settings = $2::jsonb,
           stock_selection_settings_revision = stock_selection_settings_revision + 1
     WHERE username = $1 AND stock_selection_settings_revision = $3
       AND ($4::uuid IS NULL OR subject_id = $4::uuid)
     RETURNING stock_selection_settings_revision`, [username, JSON.stringify(settings), expectedRevision, expectedSubjectId || null]);
  if (!rows.length) {
    const error = new Error('设置已被其他窗口修改，请刷新后重试');
    error.status = 409;
    error.code = 'STOCK_SELECTION_SETTINGS_REVISION_CONFLICT';
    throw error;
  }
  return { settings, revision: Number(rows[0].stock_selection_settings_revision) };
}

async function saveInputGapQueue({ market, payload }, tx) {
  const exec = executorOf(tx);
  const scope = `selection_inputs:${market}`;
  const { rows } = await exec(
    `SELECT cursor_id FROM ops.sync_cursors WHERE scope_key = $1 AND dataset_code = 'gap_queue' LIMIT 1`, [scope]);
  if (rows.length) {
    await exec(
      `UPDATE ops.sync_cursors SET cursor_payload = $2::jsonb, last_attempt_at = now(), updated_at = now() WHERE cursor_id = $1`,
      [rows[0].cursor_id, JSON.stringify(payload)]);
    return rows[0].cursor_id;
  }
  const inserted = await exec(
    `INSERT INTO ops.sync_cursors (scope_key, dataset_code, last_attempt_at, cursor_payload, last_error, retry_count, updated_at)
     VALUES ($1, 'gap_queue', now(), $2::jsonb, '', 0, now()) RETURNING cursor_id`,
    [scope, JSON.stringify(payload)]);
  return inserted.rows[0].cursor_id;
}

async function readInputGapQueue({ market }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT cursor_payload, last_attempt_at FROM ops.sync_cursors
      WHERE scope_key = $1 AND dataset_code = 'gap_queue' LIMIT 1`, [`selection_inputs:${market}`]);
  return rows[0] || null;
}

async function hasCompletedQuarterRun({ market, quarter }, tx) {
  if (!market || !quarter) return false;
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT 1 AS hit
      FROM analytics.stock_selection_runs r
     WHERE r.market = $1
       AND r.quarter = $2
       AND r.run_kind = 'quarterly'
       AND r.owner_username IS NULL
       AND (
         r.published_at IS NOT NULL
         OR (r.execution_status = 'succeeded'
             AND r.business_status IN ('market_closed', 'no_eligible_member', 'insufficient_candidates'))
       )
     LIMIT 1`, [market, quarter]);
  return rows.length > 0;
}

async function resolveInstrumentsByCodes({ market, codes = [] }, tx) {
  const list = Array.from(new Set((codes || []).map(code => String(code || '').trim().toUpperCase()).filter(Boolean)));
  if (!list.length) return [];
  const bare = list.map(code => code.split('.')[0]);
  const padded = bare.map(code => (/^\d+$/.test(code) ? code.padStart(5, '0') : code));
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT i.instrument_id, i.canonical_code AS code,
           CASE WHEN i.name ~ '[一-龥]' THEN i.name
                ELSE COALESCE(NULLIF(q_zh.name, ''), i.name) END AS name,
           i.market, i.asset_class,
           i.list_date::text AS list_date, i.delist_date::text AS delist_date
      FROM core.instruments i
      LEFT JOIN LATERAL (
        SELECT q.name FROM market_quote_cache q
         WHERE i.market = 'HK' AND i.canonical_code LIKE '%.HK' AND q.source = 'tencent'
           AND q.symbol = 'hk' || substring(i.canonical_code from 1 for 5)
           AND q.name ~ '[一-龥]'
         ORDER BY q.fetched_at DESC LIMIT 1
      ) q_zh ON true
     WHERE i.market = $1
       AND (i.canonical_code = ANY($2::text[])
            OR split_part(i.canonical_code, '.', 1) = ANY($3::text[])
            OR split_part(i.canonical_code, '.', 1) = ANY($4::text[]))`,
  [market, list, bare, padded]);
  return rows;
}

async function listIndustryOptions({ market }, tx) {
  const key = String(market || '').toUpperCase();
  const taxonomies = MARKET_TAXONOMIES[key];
  if (!taxonomies) {
    const error = new Error('市场参数不合法');
    error.status = 400;
    throw error;
  }
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT n.industry_code AS code, n.industry_name AS name,
           t.taxonomy_code AS system, t.version, n.level
      FROM core.industry_nodes n
      JOIN core.industry_taxonomies t ON t.taxonomy_id = n.taxonomy_id
     WHERE t.taxonomy_code = ANY($1::text[]) AND n.level = 1
     ORDER BY array_position($1::text[], t.taxonomy_code), n.industry_code`, [taxonomies]);
  return rows;
}

module.exports = {
  readUserSettings,
  readUserSettingsForUpdate,
  readUserSubjectId,
  findPersonalRunByRequestId,
  findStockSelectionRequestBinding,
  bindStockSelectionRequest,
  saveUserSettings,
  saveInputGapQueue,
  readInputGapQueue,
  hasCompletedQuarterRun,
  resolveInstrumentsByCodes,
  listIndustryOptions,
};

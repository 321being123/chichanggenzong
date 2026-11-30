'use strict';

const { pool } = require('../db/connection');

const DAILY_COLS = [
  'trade_date', 'instrument_id', 'model_version', 'model_year', 'formula_version', 'feature_version',
  'universe_version', 'quote_date', 'quote_lag_days', 'close', 'conversion_value', 'bond_value',
  'conversion_premium_pct', 'anchor_value', 'remaining_years',
  'conversion_value_volatility_60d', 'neutral_market_extra', 'predicted_relative_extra',
  'fair_price', 'fair_price_low', 'fair_price_high', 'absolute_deviation_pct',
  'valuation_percentile', 'market_heat_pct', 'relative_market_deviation_pct',
  'base_evaluation', 'eval_class', 'safety_level', 'historical_safety', 'credit_warning',
  'final_evaluation', 'confidence_level', 'data_status', 'diagnostics',
];

function execOf(tx) {
  return tx && typeof tx.query === 'function' ? tx : pool;
}

async function readActiveModel(tx) {
  const { rows } = await execOf(tx).query(
    `SELECT model_version, model_file_rel_path, model_sha256, yearly_metadata
       FROM analytics.convertible_bond_valuation_models
      WHERE is_active = true
      ORDER BY created_at DESC
      LIMIT 1`
  );
  return rows[0] || null;
}

async function readValuationCursor(tx) {
  const { rows } = await execOf(tx).query(
    `SELECT last_success_date::text AS last_success_date
       FROM ops.sync_cursors
      WHERE scope_key = 'convertible_bond_valuation'
        AND dataset_code = 'daily_valuation'
      LIMIT 1`
  );
  return rows[0]?.last_success_date ? String(rows[0].last_success_date).slice(0, 10) : null;
}

async function readValuationGapDates(tx) {
  const { rows } = await execOf(tx).query(
    `WITH market_dates AS (
       SELECT DISTINCT trade_date::date AS trade_date
         FROM market.convertible_bond_daily_metrics
        WHERE trade_date >= DATE '2021-01-01'
     ), valuation_dates AS (
       SELECT DISTINCT trade_date::date AS trade_date
         FROM analytics.convertible_bond_valuation_daily
        WHERE trade_date >= DATE '2021-01-01'
     )
     SELECT m.trade_date::text AS trade_date
       FROM market_dates m
       LEFT JOIN valuation_dates v ON v.trade_date = m.trade_date
      WHERE v.trade_date IS NULL
      ORDER BY m.trade_date`
  );
  return rows.map((r) => String(r.trade_date).slice(0, 10));
}

async function readDailyFacts({ startDate = null } = {}, tx) {
  const exec = execOf(tx);
  const { rows } = startDate
    ? await exec.query(
        `SELECT i.instrument_id,
                i.canonical_code AS ts_code,
                m.trade_date::text AS trade_date,
                m.close::float8 AS close,
                m.conversion_value::float8 AS conversion_value,
                m.conversion_premium_pct::float8 AS conversion_premium_pct,
                m.bond_value::float8 AS bond_value,
                p.maturity_date::text AS maturity_date,
                p.maturity_call_price AS maturity_call_price
           FROM market.convertible_bond_daily_metrics m
           JOIN core.instruments i ON i.instrument_id = m.instrument_id
           LEFT JOIN fundamental.convertible_bond_profiles p ON p.instrument_id = m.instrument_id
          WHERE m.trade_date >= $1::date
          ORDER BY i.canonical_code, m.trade_date`,
        [startDate]
      )
    : await exec.query(
        `SELECT i.instrument_id,
                i.canonical_code AS ts_code,
                m.trade_date::text AS trade_date,
                m.close::float8 AS close,
                m.conversion_value::float8 AS conversion_value,
                m.conversion_premium_pct::float8 AS conversion_premium_pct,
                m.bond_value::float8 AS bond_value,
                p.maturity_date::text AS maturity_date,
                p.maturity_call_price AS maturity_call_price
           FROM market.convertible_bond_daily_metrics m
           JOIN core.instruments i ON i.instrument_id = m.instrument_id
           LEFT JOIN fundamental.convertible_bond_profiles p ON p.instrument_id = m.instrument_id
          ORDER BY i.canonical_code, m.trade_date`
      );
  return rows;
}

async function readLatestSafetyRecords(tx) {
  const { rows } = await execOf(tx).query(
    `SELECT data FROM bond_safety_snapshots ORDER BY id DESC LIMIT 1`
  );
  const raw = rows[0]?.data;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : JSON.parse(raw);
}

async function readHistoricalSafetyRecordsAsOf(asOfDate, tx) {
  const { rows } = await execOf(tx).query(
    `SELECT data
       FROM analytics.bond_safety_snapshot_history
      WHERE snapshot_date <= $1::date
      ORDER BY snapshot_date DESC
      LIMIT 1`,
    [asOfDate]
  );
  const raw = rows[0]?.data;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : JSON.parse(raw);
}

async function readRatingsRows(tx) {
  const { rows } = await execOf(tx).query(
    `SELECT i.canonical_code AS ts_code,
            r.rating_date::text AS rating_date,
            r.rating,
            r.rating_outlook,
            r.rating_type,
            r.raw_payload,
            r.announced_at::text AS announced_at
       FROM fundamental.convertible_bond_ratings r
       JOIN core.instruments i ON i.instrument_id = r.instrument_id
      WHERE r.rating IS NOT NULL AND r.rating <> ''
      ORDER BY i.canonical_code, r.rating_date`
  );
  return rows;
}

async function readBondProfiles({ historical = false } = {}, tx) {
  const exec = execOf(tx);
  const { rows } = historical
    ? await exec.query(
        `SELECT i.canonical_code,
                p.maturity_date::text AS maturity_date,
                p.conv_end_date::text AS conv_end_date,
                p.conv_stop_date::text AS conv_stop_date,
                COALESCE(p.cb_type, 'CB') AS cb_type,
                COALESCE(s.status, 'listed') AS stock_status,
                s.delist_date::text AS stock_delist_date,
                i.list_date::text AS bond_list_date,
                i.delist_date::text AS bond_delist_date,
                i.status AS bond_status
           FROM fundamental.convertible_bond_profiles p
           JOIN core.instruments i ON i.instrument_id = p.instrument_id
           LEFT JOIN core.instruments s ON s.instrument_id = p.stock_instrument_id`
      )
    : await exec.query(
        `SELECT i.canonical_code,
                p.maturity_date::text AS maturity_date,
                p.conv_end_date::text AS conv_end_date,
                COALESCE(c.last_conversion_date, p.conv_stop_date)::text AS conv_stop_date,
                COALESCE(p.cb_type, 'CB') AS cb_type,
                COALESCE(s.status, 'listed') AS stock_status,
                s.delist_date::text AS stock_delist_date,
                i.list_date::text AS bond_list_date,
                i.delist_date::text AS bond_delist_date,
                i.status AS bond_status
           FROM fundamental.convertible_bond_profiles p
           JOIN core.instruments i ON i.instrument_id = p.instrument_id
           LEFT JOIN core.instruments s ON s.instrument_id = p.stock_instrument_id
           LEFT JOIN analytics.convertible_bond_call_latest c ON c.instrument_id = p.instrument_id`
      );
  const out = {};
  for (const row of rows) {
    out[row.canonical_code] = {
      maturity_date: row.maturity_date,
      conv_end_date: row.conv_end_date,
      conv_stop_date: row.conv_stop_date,
      cb_type: row.cb_type,
      stock_status: row.stock_status,
      stock_delist_date: row.stock_delist_date,
      bond_list_date: row.bond_list_date,
      bond_delist_date: row.bond_delist_date,
      bond_status: row.bond_status,
    };
  }
  return out;
}

async function readPreviousValuationCount(tradeDate, tx) {
  const { rows } = await execOf(tx).query(
    `SELECT COUNT(*)::int AS cnt
       FROM analytics.convertible_bond_valuation_daily
      WHERE trade_date = (
        SELECT MAX(trade_date)
          FROM analytics.convertible_bond_valuation_daily
         WHERE trade_date < $1::date
      )`,
    [tradeDate]
  );
  return Number(rows[0]?.cnt || 0);
}

async function readAlertContext(tradeDate, modelVersion, tx) {
  const exec = execOf(tx);
  const { rows: prevDateRows } = await exec.query(
    `SELECT trade_date::text AS trade_date
       FROM analytics.convertible_bond_valuation_daily
      WHERE trade_date < $1::date
      ORDER BY trade_date DESC
      LIMIT 1`,
    [tradeDate]
  );
  const prevDate = prevDateRows[0]?.trade_date ? String(prevDateRows[0].trade_date).slice(0, 10) : null;
  const prevSnapshots = {};
  if (prevDate) {
    const { rows: snapRows } = await exec.query(
      `SELECT instrument_id, eval_class, valuation_percentile, safety_level, data_status,
              final_evaluation, model_version, credit_warning
         FROM analytics.convertible_bond_valuation_daily
        WHERE trade_date = $1::date`,
      [prevDate]
    );
    for (const r of snapRows) {
      prevSnapshots[String(r.instrument_id)] = {
        eval: r.eval_class,
        pct: r.valuation_percentile != null ? Number(r.valuation_percentile) : null,
        safety: r.safety_level,
        status: r.data_status,
        final: r.final_evaluation,
        mv: r.model_version,
        credit: r.credit_warning,
      };
    }
  }
  const { rows: latestMarketRows } = await exec.query(
    `SELECT MAX(trade_date)::text AS latest_market FROM market.convertible_bond_daily_metrics`
  );
  const latestMarket = latestMarketRows[0]?.latest_market
    ? String(latestMarketRows[0].latest_market).slice(0, 10)
    : '';
  const { rows: cycRows } = await exec.query(
    `SELECT cycle_level FROM analytics.convertible_bond_cycle_daily WHERE trade_date = $1::date`,
    [tradeDate]
  );
  const marketCycle = cycRows[0]?.cycle_level || null;
  let prevMarketCycle = null;
  if (prevDate) {
    const { rows: prevCycRows } = await exec.query(
      `SELECT cycle_level FROM analytics.convertible_bond_cycle_daily WHERE trade_date = $1::date`,
      [prevDate]
    );
    prevMarketCycle = prevCycRows[0]?.cycle_level || null;
  }
  const { rows: alertRows } = await exec.query(
    `SELECT instrument_id, alert_type, current_state
       FROM analytics.convertible_bond_valuation_alerts
      WHERE is_active AND (model_version = $1 OR model_version IS NULL)`,
    [modelVersion]
  );
  const activeAlerts = {};
  for (const a of alertRows) {
    const key = String(a.instrument_id);
    if (!activeAlerts[key]) activeAlerts[key] = [];
    activeAlerts[key].push({ alert_type: a.alert_type, current_state: a.current_state });
  }
  return { prevSnapshots, latestMarket, marketCycle, prevMarketCycle, activeAlerts };
}

async function upsertValuationDailyRows(tx, rows) {
  const persistable = (rows || []).filter((r) => r.instrument_id != null);
  if (!persistable.length) return 0;
  const exec = execOf(tx);
  const colSql = [...DAILY_COLS, 'calculated_at'].join(', ');
  const placeholders = [...DAILY_COLS.map((_, idx) => `$${idx + 1}`), 'now()'].join(', ');
  const updateSql = DAILY_COLS
    .filter((c) => c !== 'trade_date' && c !== 'instrument_id' && c !== 'model_version')
    .map((c) => `${c} = EXCLUDED.${c}`)
    .concat(['calculated_at = now()'])
    .join(', ');
  const upsertSql = `
    INSERT INTO analytics.convertible_bond_valuation_daily (${colSql})
    VALUES (${placeholders})
    ON CONFLICT (trade_date, instrument_id, model_version) DO UPDATE SET ${updateSql}
  `;
  const ids = [];
  for (const row of persistable) {
    const params = DAILY_COLS.map((c) => (row[c] === undefined ? null : row[c]));
    await exec.query(upsertSql, params);
    ids.push(Number(row.instrument_id));
  }
  const tradeDate = persistable[0].trade_date;
  const modelVersion = persistable[0].model_version;
  await exec.query(
    `DELETE FROM analytics.convertible_bond_valuation_daily
      WHERE trade_date = $1::date AND model_version = $2 AND NOT (instrument_id = ANY($3::bigint[]))`,
    [tradeDate, modelVersion, ids]
  );
  await exec.query(
    `DELETE FROM analytics.convertible_bond_valuation_daily
      WHERE trade_date = $1::date AND model_version <> $2`,
    [tradeDate, modelVersion]
  );
  return ids.length;
}

async function applyAlertTransitions(tx, transitions) {
  const exec = execOf(tx);
  for (const t of transitions || []) {
    if (t.action === 'trigger') {
      await exec.query(
        `UPDATE analytics.convertible_bond_valuation_alerts
            SET is_active = false, resolved_at = now()
          WHERE instrument_id = $1 AND alert_type = $2 AND is_active`,
        [t.instrument_id, t.alert_type]
      );
      await exec.query(
        `INSERT INTO analytics.convertible_bond_valuation_alerts
           (instrument_id, trade_date, alert_type, alert_level, previous_state,
            current_state, trigger_payload, model_version, is_active, created_at)
         VALUES ($1, $2::date, $3, $4, $5, $6, $7::jsonb, $8, true, now())`,
        [
          t.instrument_id,
          t.trade_date,
          t.alert_type,
          t.alert_level,
          t.previous_state || '',
          t.current_state,
          JSON.stringify(t.trigger_payload || {}),
          t.model_version,
        ]
      );
    } else if (t.action === 'recover') {
      await exec.query(
        `UPDATE analytics.convertible_bond_valuation_alerts
            SET is_active = false, resolved_at = now()
          WHERE instrument_id = $1 AND alert_type = $2 AND is_active`,
        [t.instrument_id, t.resolve_alert_type]
      );
      await exec.query(
        `INSERT INTO analytics.convertible_bond_valuation_alerts
           (instrument_id, trade_date, alert_type, alert_level, previous_state,
            current_state, trigger_payload, model_version, is_active, created_at)
         VALUES ($1, $2::date, $3, $4, $5, $6, $7::jsonb, $8, false, now())`,
        [
          t.instrument_id,
          t.trade_date,
          t.alert_type,
          t.alert_level || '信息',
          t.previous_state || '',
          t.current_state,
          JSON.stringify(t.trigger_payload || {}),
          t.model_version,
        ]
      );
    }
  }
}

async function advanceValuationCursor(tx, tradeDate, { monotonic = false } = {}) {
  const exec = execOf(tx);
  if (monotonic) {
    await exec.query(
      `UPDATE ops.sync_cursors
          SET last_success_date = GREATEST(COALESCE(last_success_date, $1::date), $1::date)
        WHERE scope_key = 'convertible_bond_valuation' AND dataset_code = 'daily_valuation'`,
      [tradeDate]
    );
    return;
  }
  await exec.query(
    `UPDATE ops.sync_cursors
        SET last_success_date = $1::date,
            last_attempt_at = now(),
            last_error = '',
            retry_count = 0,
            updated_at = now()
      WHERE scope_key = 'convertible_bond_valuation' AND dataset_code = 'daily_valuation'`,
    [tradeDate]
  );
}

module.exports = {
  readActiveModel,
  readValuationCursor,
  readValuationGapDates,
  readDailyFacts,
  readLatestSafetyRecords,
  readHistoricalSafetyRecordsAsOf,
  readRatingsRows,
  readBondProfiles,
  readPreviousValuationCount,
  readAlertContext,
  upsertValuationDailyRows,
  applyAlertTransitions,
  advanceValuationCursor,
};

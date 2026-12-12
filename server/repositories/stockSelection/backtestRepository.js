// 选股中心回测与历史对比基线仓储（Item 16 模块拆分 + Item 23 变化基线查询）
'use strict';

const { pool } = require('../../db/connection');

const EFFECTIVE_CANDIDATE_RUN_SQL = `CASE WHEN r.input_manifest ? 'candidateSourceRunId'
  THEN (r.input_manifest->>'candidateSourceRunId')::bigint
  ELSE r.run_id END`;

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function insertBacktest(tx, backtest) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    INSERT INTO analytics.stock_selection_backtests
      (market, strategy_id, start_date, end_date, currency, status, input_hash, execution_model_version,
       cost_version, benchmark_code, benchmark_return_type, parameters, metrics, diagnostics)
    VALUES ($1,$2,$3::date,$4::date,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb)
    RETURNING backtest_id`, [
    backtest.market, backtest.strategyId, backtest.startDate, backtest.endDate, backtest.currency || 'LOCAL',
    backtest.status, backtest.inputHash, backtest.executionModelVersion, backtest.costVersion,
    backtest.benchmarkCode, backtest.benchmarkReturnType || 'price', JSON.stringify(backtest.parameters || {}),
    JSON.stringify(backtest.metrics || {}), JSON.stringify(backtest.diagnostics || {}),
  ]);
  return Number(rows[0].backtest_id);
}

async function insertBacktestPeriods(tx, backtestId, periods) {
  if (!periods.length) return;
  const exec = executorOf(tx);
  const chunkSize = 500;
  for (let i = 0; i < periods.length; i += chunkSize) {
    const chunk = periods.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    let p = 1;
    chunk.forEach(row => {
      values.push(`($${p++},$${p++}::date,$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
      params.push(backtestId, row.tradeDate, row.nav, row.cashWeight, row.turnover, row.fees,
        row.dividendIncome, row.benchmarkNav, row.unpricedCount || 0, row.runId || null);
    });
    await exec(`
      INSERT INTO analytics.stock_selection_backtest_periods
        (backtest_id, trade_date, nav, cash_weight, turnover, fees, dividend_income, benchmark_nav, unpriced_count, run_id)
      VALUES ${values.join(',')}
      ON CONFLICT (backtest_id, trade_date) DO NOTHING`, params);
  }
}

async function findBacktest(backtestId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`SELECT * FROM analytics.stock_selection_backtests WHERE backtest_id = $1`, [backtestId]);
  return rows[0] || null;
}

async function listBacktests({ market, limit, offset }, tx) {
  const exec = executorOf(tx);
  const params = [];
  let where = '';
  if (market) { params.push(market); where = `WHERE market = $${params.length}`; }
  params.push(limit, offset);
  const { rows } = await exec(`
    SELECT backtest_id, market, start_date::text AS start_date, end_date::text AS end_date, currency, status,
           execution_model_version, cost_version, benchmark_code, benchmark_return_type,
           metrics, diagnostics, created_at, COUNT(*) OVER () AS total
      FROM analytics.stock_selection_backtests
      ${where}
     ORDER BY created_at DESC, backtest_id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { rows, total: rows.length ? Number(rows[0].total) : 0 };
}

async function previousPublishedRun({ market, asOfDate, excludeRunId, periodType = 'quarter', sourceRunId = null, strategyId = null }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
      SELECT r.run_id, r.market, r.strategy_id, s.version AS strategy_version, s.strategy_code, r.run_kind,
             r.period_type, r.period_key, r.quarter, r.as_of_date::text AS as_of_date,
             r.revision, r.selected_count, r.valuation_method,
             r.position_ratio, r.budget_ratio, r.input_manifest, r.is_shadow
        FROM analytics.stock_selection_runs r
        LEFT JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
       WHERE r.market = $1 AND r.published_at IS NOT NULL
         AND r.period_type = $4 AND r.run_id <> $3
         AND ($5::bigint IS NULL OR r.run_id = $5)
         AND ($6::bigint IS NULL OR r.strategy_id = $6)
         AND ($2::date IS NULL OR r.as_of_date < $2::date)
       ORDER BY r.period_start DESC NULLS LAST, r.as_of_date DESC, r.revision DESC, r.run_id DESC LIMIT 1
    `, [market, asOfDate || null, excludeRunId, periodType, sourceRunId, strategyId]);
  return rows[0] || null;
}

// Item 23：查找同市场、同策略、同周期类型、非影子的上一期正式发布批次（优先读 publications 指针）。
async function findPreviousComparablePublishedRun({ market, strategyId, periodType, asOfDate, excludeRunId, isShadow = false }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
      SELECT r.run_id, r.market, r.strategy_id, s.version AS strategy_version, s.strategy_code, r.run_kind,
             r.period_type, r.period_key, r.quarter, r.as_of_date::text AS as_of_date,
             r.revision, r.selected_count, r.valuation_method,
             r.position_ratio, r.budget_ratio, r.input_manifest, r.is_shadow,
             p.pointer_revision
        FROM analytics.stock_selection_publications p
        JOIN analytics.stock_selection_runs r ON r.run_id = p.run_id
        LEFT JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
       WHERE p.market = $1
         AND p.strategy_id = $2
         AND p.period_type = $3
         AND r.run_id <> $4
         AND COALESCE(r.is_shadow, false) = $6
         AND r.as_of_date <= $5::date
       ORDER BY r.as_of_date DESC, p.pointer_revision DESC, r.run_id DESC
       LIMIT 1`,
  [market, strategyId, periodType, excludeRunId, asOfDate, isShadow === true]);
  if (rows[0]) return rows[0];
  return previousPublishedRun({ market, asOfDate, excludeRunId, periodType, strategyId }, tx);
}

async function previousPublishedMembers(options, tx) {
  const previous = await previousPublishedRun(options, tx);
  if (!previous) return { run: null, rows: [] };
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT r.run_id, r.market, r.run_kind, r.period_type, r.period_key,
           m.instrument_id, c.code, c.name, r.quarter, r.as_of_date::text AS as_of_date
      FROM analytics.stock_selection_portfolio_members m
      JOIN analytics.stock_selection_runs r ON r.run_id = m.run_id
      JOIN analytics.stock_selection_candidates c
        ON c.run_id = ${EFFECTIVE_CANDIDATE_RUN_SQL}
       AND c.instrument_id = m.instrument_id
     WHERE m.run_id = $1`, [previous.run_id]);
  return { run: previous, rows };
}

async function previousPersonalRun({ market, sourceRunId, excludeRunId, ownerUsername, ownerSubjectId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
      SELECT r.run_id, r.market, r.strategy_id, s.version AS strategy_version, s.strategy_code, r.run_kind,
             r.period_type, r.period_key, r.quarter, r.as_of_date::text AS as_of_date,
             r.revision, r.selected_count, r.valuation_method,
             r.position_ratio, r.budget_ratio, r.input_manifest, r.created_at
        FROM analytics.stock_selection_runs r
        LEFT JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
       WHERE r.market = $1 AND r.run_kind = 'personal'
         AND ($2::bigint IS NULL OR r.supersedes_run_id = $2)
         AND r.run_id <> $3
         AND (r.created_at, r.run_id) < (SELECT created_at, run_id FROM analytics.stock_selection_runs WHERE run_id = $3)
         AND (
           ($4::uuid IS NOT NULL AND r.owner_subject_id = $4::uuid)
           OR ($4::uuid IS NULL AND r.owner_subject_id IS NULL AND r.owner_username = $5)
         )
       ORDER BY r.created_at DESC NULLS LAST, r.run_id DESC LIMIT 1
    `, [market, sourceRunId || null, excludeRunId, ownerSubjectId || null, ownerUsername || null]);
  return rows[0] || null;
}

async function previousPersonalMembers(options, tx) {
  const previous = await previousPersonalRun(options, tx);
  if (!previous) return { run: null, rows: [] };
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT r.run_id, r.market, r.run_kind, r.period_type, r.period_key,
           m.instrument_id, c.code, c.name, r.quarter, r.as_of_date::text AS as_of_date
      FROM analytics.stock_selection_portfolio_members m
      JOIN analytics.stock_selection_runs r ON r.run_id = m.run_id
      JOIN analytics.stock_selection_candidates c
        ON c.run_id = ${EFFECTIVE_CANDIDATE_RUN_SQL}
       AND c.instrument_id = m.instrument_id
     WHERE m.run_id = $1`, [previous.run_id]);
  return { run: previous, rows };
}

async function listBacktestPeriods({ backtestId, limit, offset }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT trade_date::text AS trade_date, nav, cash_weight, turnover, fees, dividend_income, benchmark_nav, unpriced_count,
           COUNT(*) OVER () AS total
      FROM analytics.stock_selection_backtest_periods
     WHERE backtest_id = $1
     ORDER BY trade_date
     LIMIT $2 OFFSET $3`, [backtestId, limit, offset]);
  return { rows, total: rows.length ? Number(rows[0].total) : 0 };
}

module.exports = {
  insertBacktest,
  insertBacktestPeriods,
  findBacktest,
  listBacktests,
  previousPublishedRun,
  findPreviousComparablePublishedRun,
  previousPublishedMembers,
  previousPersonalRun,
  previousPersonalMembers,
  listBacktestPeriods,
};

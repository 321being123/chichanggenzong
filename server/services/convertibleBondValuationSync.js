'use strict';

const path = require('path');
const { z } = require('zod');
const { withTransaction } = require('../db/transaction');
const { runPythonOperator } = require('./pythonRunner');
const repository = require('../repositories/convertibleBondValuationSyncRepository');

const INFER_SCRIPT = path.join(__dirname, '..', 'scripts', 'cb_valuation_infer.py');
const DAILY_WINDOW_DAYS = 150;

const dailyRowSchema = z.object({
  trade_date: z.string(),
  instrument_id: z.number().nullable(),
  model_version: z.string(),
  model_year: z.number().nullable().optional(),
  formula_version: z.string().nullable().optional(),
  feature_version: z.string().nullable().optional(),
  universe_version: z.string().nullable().optional(),
  quote_date: z.string().nullable().optional(),
  quote_lag_days: z.number().nullable().optional(),
  close: z.number().nullable().optional(),
  conversion_value: z.number().nullable().optional(),
  bond_value: z.number().nullable().optional(),
  conversion_premium_pct: z.number().nullable().optional(),
  anchor_value: z.number().nullable().optional(),
  remaining_years: z.number().nullable().optional(),
  conversion_value_volatility_60d: z.number().nullable().optional(),
  neutral_market_extra: z.number().nullable().optional(),
  predicted_relative_extra: z.number().nullable().optional(),
  fair_price: z.number().nullable().optional(),
  fair_price_low: z.number().nullable().optional(),
  fair_price_high: z.number().nullable().optional(),
  absolute_deviation_pct: z.number().nullable().optional(),
  valuation_percentile: z.number().nullable().optional(),
  market_heat_pct: z.number().nullable().optional(),
  relative_market_deviation_pct: z.number().nullable().optional(),
  base_evaluation: z.string().nullable().optional(),
  eval_class: z.string().nullable().optional(),
  safety_level: z.string().nullable().optional(),
  historical_safety: z.string().nullable().optional(),
  credit_warning: z.string().nullable().optional(),
  final_evaluation: z.string().nullable().optional(),
  confidence_level: z.string().nullable().optional(),
  data_status: z.string().nullable().optional(),
  diagnostics: z.string().nullable().optional(),
}).passthrough();

const alertTransitionSchema = z.object({
  action: z.enum(['trigger', 'recover']),
  instrument_id: z.number(),
  trade_date: z.string(),
  resolve_alert_type: z.string().optional(),
  alert_type: z.string(),
  alert_level: z.string(),
  previous_state: z.string().nullable().optional(),
  current_state: z.string(),
  trigger_payload: z.record(z.string(), z.unknown()).optional(),
  model_version: z.string().nullable().optional(),
  is_active: z.boolean(),
});

const operatorOutputSchema = z.object({
  ok: z.literal(true),
  target_date: z.string(),
  backfill_batches: z.array(z.object({
    trade_date: z.string(),
    is_historical: z.boolean(),
    rows: z.array(dailyRowSchema),
  })),
  target_rows: z.array(dailyRowSchema),
  alert_transitions: z.array(alertTransitionSchema),
});

function dailyWindowStart(baseDate = new Date()) {
  const dt = new Date(baseDate.getTime() - DAILY_WINDOW_DAYS * 24 * 3600 * 1000);
  return dt.toISOString().slice(0, 10);
}

function latestUsableTradeDateFromFacts(facts) {
  const byDate = new Map();
  for (const r of facts || []) {
    const d = String(r.trade_date || '').slice(0, 10);
    if (!d) continue;
    let stat = byDate.get(d);
    if (!stat) {
      stat = { total: 0, ok: 0 };
      byDate.set(d, stat);
    }
    stat.total += 1;
    if (r.close != null && Number(r.close) > 0 && r.conversion_value != null && Number(r.conversion_value) > 0) {
      stat.ok += 1;
    }
  }
  const dates = Array.from(byDate.keys()).sort();
  for (let i = dates.length - 1; i >= 0; i -= 1) {
    const d = dates[i];
    const s = byDate.get(d);
    if (s.total > 0 && (s.ok / s.total) >= 0.80) return d;
  }
  return null;
}

async function validateSnapshotBeforePersist(tx, rows, { isHistorical = false } = {}) {
  const persistable = (rows || []).filter((r) => r.instrument_id != null);
  if (!persistable.length) throw new Error('估值结果为空，拒绝发布');
  const ids = persistable.map((r) => r.instrument_id);
  if (new Set(ids).size !== ids.length) throw new Error('估值结果含重复转债，拒绝发布');
  const tradeDate = persistable[0].trade_date;
  const modelVersion = persistable[0].model_version;
  if (!modelVersion || persistable.some((r) => r.trade_date !== tradeDate || r.model_version !== modelVersion)) {
    throw new Error('估值日期或模型版本不一致，拒绝发布');
  }
  const valued = persistable.filter(
    (r) => (r.data_status === '完整' || r.data_status === '行情非当日') && r.fair_price != null
  ).length;
  const coverage = valued / persistable.length;
  if (!isHistorical && coverage < 0.80) {
    throw new Error(`正式估值覆盖率仅 ${(coverage * 100).toFixed(1)}%，低于80%，拒绝发布`);
  }
  const prevTotal = await repository.readPreviousValuationCount(tradeDate, tx);
  if (prevTotal >= 100 && persistable.length < prevTotal * 0.80) {
    throw new Error(`估值数量由上一交易日 ${prevTotal} 只降至 ${persistable.length} 只，拒绝发布`);
  }
}

async function runDailyValuation(reason = 'scheduled', expectedDate = null, deps = {}) {
  const repo = deps.repository || repository;
  const runOperator = deps.runPythonOperator || runPythonOperator;
  const runInTx = deps.withTransaction || withTransaction;

  const model = await repo.readActiveModel();
  if (!model) throw new Error('尚未启用估值模型，请先运行 train 并 enable');

  const windowStart = dailyWindowStart();
  let facts = await repo.readDailyFacts({ startDate: windowStart });
  let latest = latestUsableTradeDateFromFacts(facts);
  if (!latest) throw new Error('没有核心字段完整的可转债行情日，等待上游补齐');

  const [gapDates, lastSuccess] = await Promise.all([
    repo.readValuationGapDates(),
    repo.readValuationCursor(),
  ]);
  const internalGaps = gapDates.filter((d) => d <= latest);
  if ((lastSuccess && lastSuccess < windowStart) || internalGaps.length > 0) {
    facts = await repo.readDailyFacts({ startDate: null });
    latest = latestUsableTradeDateFromFacts(facts);
    if (!latest) throw new Error('没有核心字段完整的可转债行情日，等待上游补齐');
  }

  const allDates = Array.from(new Set(facts.map((r) => String(r.trade_date).slice(0, 10)))).sort();
  let backfillDates = [];
  const gapsUpToLatest = gapDates.filter((d) => d <= latest);
  if (gapsUpToLatest.length > 0) {
    const startGap = gapsUpToLatest[0];
    backfillDates = allDates.filter((d) => d >= startGap && d <= latest);
  } else if (lastSuccess) {
    backfillDates = allDates.filter((d) => d > lastSuccess && d < latest);
  }

  const [safetyRecords, ratingsRows, onlineProfiles, histProfiles, alertContext] = await Promise.all([
    repo.readLatestSafetyRecords(),
    repo.readRatingsRows(),
    repo.readBondProfiles({ historical: false }),
    repo.readBondProfiles({ historical: true }),
    repo.readAlertContext(latest, model.model_version),
  ]);

  const safetyByDate = {};
  for (const d of backfillDates) {
    safetyByDate[d] = await repo.readHistoricalSafetyRecordsAsOf(d);
  }

  const operatorResult = await runOperator({
    script: INFER_SCRIPT,
    args: [],
    timeoutMs: 15 * 60 * 1000,
    stdinPayload: {
      mode: 'refresh',
      facts,
      model,
      safety_records: safetyRecords,
      safety_by_date: safetyByDate,
      ratings_rows: ratingsRows,
      profiles: onlineProfiles,
      historical_profiles: histProfiles,
      backfill_dates: backfillDates,
      target_date: latest,
      generate_alerts: true,
      prev_snapshots: alertContext.prevSnapshots,
      active_alerts: alertContext.activeAlerts,
      market_cycle: alertContext.marketCycle,
      prev_market_cycle: alertContext.prevMarketCycle,
      expected_market_str: expectedDate || alertContext.latestMarket || latest,
    },
    outputSchema: operatorOutputSchema,
  });

  await runInTx(async (tx) => {
    let lastBackfillOk = null;
    for (const batch of operatorResult.backfill_batches) {
      await validateSnapshotBeforePersist(tx, batch.rows, { isHistorical: true });
      await repo.upsertValuationDailyRows(tx, batch.rows);
      lastBackfillOk = batch.trade_date;
    }
    if (lastBackfillOk) {
      await repo.advanceValuationCursor(tx, lastBackfillOk, { monotonic: true });
    }
    await validateSnapshotBeforePersist(tx, operatorResult.target_rows, { isHistorical: false });
    await repo.upsertValuationDailyRows(tx, operatorResult.target_rows);
    await repo.applyAlertTransitions(tx, operatorResult.alert_transitions);
    await repo.advanceValuationCursor(tx, operatorResult.target_date, { monotonic: false });
  });

  const valuedCount = operatorResult.target_rows.filter(
    (r) => r.data_status === '完整' || r.data_status === '行情非当日'
  ).length;
  const snapshotTotal = operatorResult.target_rows.filter((r) => r.instrument_id != null).length;
  return {
    ok: true,
    targetDate: operatorResult.target_date,
    valuedCount,
    snapshotTotal,
    backfillCount: operatorResult.backfill_batches.length,
    alertTransitionCount: operatorResult.alert_transitions.length,
    detail: `${reason}: target=${operatorResult.target_date}, valued=${valuedCount}/${snapshotTotal}, backfill=${operatorResult.backfill_batches.length}, alerts=${operatorResult.alert_transitions.length}`,
  };
}

module.exports = {
  runDailyValuation,
  validateSnapshotBeforePersist,
  latestUsableTradeDateFromFacts,
  operatorOutputSchema,
};

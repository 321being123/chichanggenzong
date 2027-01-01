// PB 投影同步编排（2026-11-27）。
//
// 职责：把 6 类源表变动收敛为「整月重算」，不让任何调用方在应用层做 listed_days /
// exempt_days 的逐日加减。SQL 全部在 pbProjectionRepository，本文件 0 SQL。
//
// 触发面：
//   1) 日常估值入库        → syncValuations({ instrumentIds, dates })
//   2) 历史估值补录/修订/删除 → syncValuations / fullRebuild
//   3) market.trade_calendar → syncCalendarChange({ months })
//   4) market.stock_suspend_calendar → syncSuspendChange({ months })
//   5) core.instruments 主档/合并 → syncInstrumentChange({ instrumentIds })
//   6) ops.data_sources 变更 → detectDataSourceChange 标记 pending，fullRebuild 消费
//
// 读写隔离：所有写操作使用短事务；对账/回填按批提交并让出 I/O。
'use strict';

const { withTransaction } = require('../db/transaction');
const repository = require('../repositories/pbProjectionRepository');
const jobAlertMailer = require('./jobAlertMailer');
const { publishDatasetPartition } = require('./datasetPartitions');
const { projectionReadEnabled } = require('../domain/pbProjectionConfig');

// 来源指纹按市场隔离：CN 的全量重建只更新 CN 水位，不能用 CN 指纹掩盖 HK 的来源变更。
const SOURCE_FINGERPRINT_SCOPE_PREFIX = 'pb_projection:source_fingerprint';
const RECONCILE_SCOPE = 'pb_projection:reconcile';
const RECONCILE_ROTATION_SCOPE_PREFIX = 'pb_projection:reconcile_rotation:';
const RECONCILE_ALGORITHM_VERSION = 'v1';
const RECONCILE_INTERVAL_DAYS = 7;
const PENDING_SCOPE_PREFIX = 'pb_projection:pending_full_rebuild:';
// 单次对账自动修复的安全上限：凌晨清理任务内逐月短事务，超过此数量只标记待全量重建。
const MAX_RECONCILE_REPAIR_MONTHS = 6;
const RECONCILE_REPAIR_SLEEP_MS = 60;

const crypto = require('crypto');

function weekStartMonday(dateText) {
  const clean = String(dateText || todayShanghai()).slice(0, 10);
  const d = new Date(`${clean}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return clean;
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

// Item 14：分层确定性抽样算法（纯函数，便于单测验证）
// 默认每市场 20 样本：固定基准 4 + 修订/异常 4 + 特殊生命周期 2 + 轮换 10（去重后由轮换池补足）。
function selectStratifiedReconcileSamples({
  candidates = [],
  sampleSize = 20,
  lastCursorId = 0,
  annualCoveredIds = [],
} = {}) {
  const limit = Math.max(Number(sampleSize) || 20, 1);
  const sorted = [...candidates]
    .filter(c => c && Number.isFinite(Number(c.instrumentId)))
    .sort((a, b) => a.instrumentId - b.instrumentId);

  const candidateDigest = crypto
    .createHash('sha256')
    .update(sorted.map(c => c.instrumentId).join(','))
    .digest('hex')
    .slice(0, 16);

  if (!sorted.length) {
    return {
      samples: [],
      candidateCount: 0,
      candidateDigest,
      nextCursorId: lastCursorId || 0,
      insufficientCandidates: true,
    };
  }

  if (sorted.length <= limit) {
    const samples = sorted.map((c, idx) => ({
      instrumentId: c.instrumentId,
      reason: 'insufficient_candidates',
      ordinal: idx + 1,
    }));
    return {
      samples,
      candidateCount: sorted.length,
      candidateDigest,
      nextCursorId: sorted[sorted.length - 1].instrumentId,
      insufficientCandidates: sorted.length < limit,
    };
  }

  const fixedQuota = Math.min(4, limit);
  const revisedQuota = Math.min(4, Math.max(0, limit - fixedQuota));
  const lifecycleQuota = Math.min(2, Math.max(0, limit - fixedQuota - revisedQuota));

  const picked = [];
  const pickedSet = new Set();
  const add = (id, reason) => {
    if (picked.length >= limit || pickedSet.has(id)) return false;
    pickedSet.add(id);
    picked.push({ instrumentId: id, reason, ordinal: picked.length + 1 });
    return true;
  };

  // 1) 固定基准 4：均匀分布锚点（首、1/3、2/3、尾）
  if (fixedQuota > 0) {
    const anchorIndices = fixedQuota === 1
      ? [0]
      : Array.from({ length: fixedQuota }, (_, i) => Math.round((i * (sorted.length - 1)) / (fixedQuota - 1)));
    for (const idx of anchorIndices) add(sorted[idx].instrumentId, 'fixed');
  }

  // 2) 修订或异常 4
  let revAdded = 0;
  for (const c of sorted) {
    if (revAdded >= revisedQuota) break;
    if (c.isRevisedOrAbnormal && add(c.instrumentId, 'revised_or_abnormal')) revAdded += 1;
  }

  // 3) 特殊生命周期 2（退市、窗口内新上市、仅投影侧残留）
  let lifeAdded = 0;
  for (const c of sorted) {
    if (lifeAdded >= lifecycleQuota) break;
    if (c.isSpecialLifecycle && add(c.instrumentId, 'lifecycle')) lifeAdded += 1;
  }

  // 4) 稳定轮换（游标后升序 + 尾部回绕；优先年度尚未覆盖对象）
  const coveredSet = new Set((annualCoveredIds || []).map(Number));
  const cursorNum = Number(lastCursorId) || 0;
  const afterCursor = sorted.filter(c => c.instrumentId > cursorNum);
  const wrapBefore = sorted.filter(c => c.instrumentId <= cursorNum);
  const rotationOrder = afterCursor.concat(wrapBefore);

  const uncoveredFirst = rotationOrder.filter(c => !coveredSet.has(c.instrumentId));
  const coveredFallback = rotationOrder.filter(c => coveredSet.has(c.instrumentId));
  const rotationQueue = uncoveredFirst.concat(coveredFallback);

  let nextCursorId = cursorNum;
  for (const c of rotationQueue) {
    if (picked.length >= limit) break;
    if (add(c.instrumentId, 'rotating')) {
      nextCursorId = c.instrumentId;
    }
  }

  return {
    samples: picked,
    candidateCount: sorted.length,
    candidateDigest,
    nextCursorId,
    insufficientCandidates: false,
  };
}

function todayShanghai() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(Number(ms) || 0, 0)));
}

function marketScope(market) {
  return `pb_projection:${String(market || '').toUpperCase()}`;
}

function normalizeDates(dates) {
  return Array.from(new Set((dates || [])
    .map(value => String(value || '').slice(0, 10))
    .filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)))).sort();
}

function normalizeMarketCode(market) {
  const raw = String(market || '').trim().toUpperCase();
  return ['CN', 'HK'].includes(raw) ? raw : null;
}

function monthRange(year, month) {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { start, end };
}

function monthsEndingAt(endDate, count) {
  const date = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return [];
  const months = [];
  for (let index = 0; index < count; index += 1) {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    months.push({ year, month });
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - 1);
  }
  return months.reverse();
}

function sourceFingerprintScope(market) {
  return `${SOURCE_FINGERPRINT_SCOPE_PREFIX}:${String(market || 'CN').toUpperCase()}`;
}

async function readSourceFingerprintState(market = 'CN', tx) {
  // 兼容旧签名 readSourceFingerprintState(tx)：未显式传市场时按 CN。
  if (market && typeof market === 'object') { tx = market; market = 'CN'; }
  const scopeKey = sourceFingerprintScope(market);
  const [current, cursor] = await Promise.all([
    repository.readDataSourceFingerprint(tx),
    repository.readLatestCursorValue({ scopeKey }, tx),
  ]);
  return {
    fingerprint: current.fingerprint,
    previous: cursor ? cursor.dataset_code : null,
    changed: !cursor || cursor.dataset_code !== current.fingerprint,
  };
}

async function rememberSourceFingerprint(market = 'CN', fingerprint, tx) {
  // 兼容旧签名 rememberSourceFingerprint(fingerprint, tx)：未显式传市场时按 CN。
  let targetMarket = market;
  let targetFingerprint = fingerprint;
  let targetTx = tx;
  if (typeof fingerprint !== 'string' && !['CN', 'HK'].includes(String(market || '').toUpperCase())) {
    targetTx = fingerprint;
    targetFingerprint = market;
    targetMarket = 'CN';
  }
  if (typeof targetFingerprint !== 'string' || !targetFingerprint) return;
  await repository.upsertCursorValue({
    scopeKey: sourceFingerprintScope(targetMarket), datasetCode: targetFingerprint,
  }, targetTx);
}

async function markPendingFullRebuild(market, reason, tx) {
  await repository.upsertCursorValue({
    scopeKey: `${PENDING_SCOPE_PREFIX}${String(market || '').toUpperCase()}`,
    datasetCode: String(reason || 'data_source_changed').slice(0, 200),
  }, tx);
}

async function readPendingFullRebuild(market, tx) {
  return repository.readLatestCursorValue({
    scopeKey: `${PENDING_SCOPE_PREFIX}${String(market || '').toUpperCase()}`,
  }, tx);
}

/**
 * 日常/历史估值写入后的同步。`dates` 只需传本次实际写入的交易日；
 * 受影响月份按这些日期所在自然月整月重算。
 *
 * 重要：不得用 min(dates)~max(dates) 生成连续月份。稀疏补录（例如只补 2016-01 与
 * 2026-01 两个点）必须只重算这两个月，绝不把中间 10 年做成一次全市场大事务。
 * 每个月独立短事务提交，并在月间让出 I/O。
 */
async function syncValuations({ market, dates, instrumentIds = null, tx = null, checkSource = true, sleepMs = 40 } = {}) {
  // 市场必须规范为 CN/HK；上游可能传「主板」「创业板」等原始板块名，不能把市场原值直接丢给 SQL。
  const normalizedMarket = normalizeMarketCode(market);
  if (!normalizedMarket) return { ok: true, skipped: 'invalid_market', market };
  market = normalizedMarket;
  const list = normalizeDates(dates);
  if (!list.length) return { ok: true, skipped: 'no_dates', market };
  const byMonth = new Map();
  for (const date of list) {
    const key = date.slice(0, 7);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push(date);
  }
  const affectedMonths = Array.from(byMonth.keys()).sort().map(key => {
    const [year, month] = key.split('-').map(Number);
    return { year, month };
  });
  const runSourceCheck = async client => {
    if (!checkSource) return false;
    const source = await readSourceFingerprintState(market, client);
    if (source.changed) await markPendingFullRebuild(market, 'data_source_changed', client);
    return source.changed;
  };

  // 调用方已持有事务时保持同一事务语义（由调用方决定提交边界），但仍按实际月份拆分重建范围。
  if (tx) {
    const sourceChanged = await runSourceCheck(tx);
    const result = { picked: 0, marketDates: 0, summaries: 0, months: affectedMonths.length };
    for (const item of affectedMonths) {
      const monthDates = byMonth.get(`${item.year}-${String(item.month).padStart(2, '0')}`);
      const fromDate = monthDates[0];
      const toDate = monthDates[monthDates.length - 1];
      const part = await repository.rebuildProjectionRange({
        market, fromDate, toDate, months: [item], instrumentIds,
      }, tx);
      result.picked += Number(part.picked || 0);
      result.marketDates += Number(part.marketDates || 0);
      result.summaries += Number(part.summaries || 0);
      await repository.writeSyncCursor({
        scopeKey: marketScope(market), datasetCode: 'pb_projection', lastSuccessDate: toDate,
      }, tx);
    }
    return { ok: true, market, fromDate: list[0], toDate: list[list.length - 1], ...result, sourceChanged };
  }

  const sourceChanged = await withTransaction(client => runSourceCheck(client));
  const result = { picked: 0, marketDates: 0, summaries: 0, months: affectedMonths.length };
  for (const [index, item] of affectedMonths.entries()) {
    const monthDates = byMonth.get(`${item.year}-${String(item.month).padStart(2, '0')}`);
    const fromDate = monthDates[0];
    const toDate = monthDates[monthDates.length - 1];
    const part = await withTransaction(async client => {
      const value = await repository.rebuildProjectionRange({
        market, fromDate, toDate, months: [item], instrumentIds,
      }, client);
      await repository.writeSyncCursor({
        scopeKey: marketScope(market), datasetCode: 'pb_projection', lastSuccessDate: toDate,
      }, client);
      return value;
    });
    result.picked += Number(part.picked || 0);
    result.marketDates += Number(part.marketDates || 0);
    result.summaries += Number(part.summaries || 0);
    if (sleepMs > 0 && index < affectedMonths.length - 1) await sleep(sleepMs);
  }
  return { ok: true, market, fromDate: list[0], toDate: list[list.length - 1], ...result, sourceChanged };
}

/**
 * 兼容入口：摄取链路只关心「尽力同步」，投影失败不能回滚已经落库的标准事实。
 * 失败必须留日志并进入下一次 reconcile，不允许静默当作成功。
 */
async function safeSyncValuations(options = {}) {
  // 单测里大量服务被整体 mock；默认不在 test 环境触发真实连接，避免无关用例被数据库拖住。
  // 等价/集成测试需要真实同步时显式设置 PB_PROJECTION_SYNC_IN_TESTS=1 或直接调 syncValuations。
  if (process.env.NODE_ENV === 'test' && String(process.env.PB_PROJECTION_SYNC_IN_TESTS || '') !== '1') {
    return { ok: true, skipped: 'test_env', market: options.market };
  }
  try {
    return await syncValuations(options);
  } catch (error) {
    console.warn('[pbProjection] 估值同步失败，保留待对账重算：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

/** 交易日历变更：listed_days 依赖开市日，必须整月重算受影响月份。 */
async function syncCalendarChange({ market, months, tx = null } = {}) {
  const rawMonths = Array.isArray(months) ? months : [];
  const list = repository.uniqueMonthList(rawMonths);
  if (!list.length) {
    // 传了月份却一个都解析不出来 → 入参格式错误（需 { year, month } 对象），不能静默当作空操作。
    if (rawMonths.length) throw new Error('months 需为 { year, month } 对象数组');
    return { ok: true, skipped: 'no_months', market };
  }
  return withTransaction(async client => {
    let rows = 0;
    for (const item of list) {
      rows += await repository.rebuildMonthlySummaryMonth({
        market, year: item.year, month: item.month,
      }, client);
    }
    const last = list[list.length - 1];
    await repository.writeSyncCursor({
      scopeKey: marketScope(market), datasetCode: 'pb_projection',
      lastSuccessDate: monthRange(last.year, last.month).end,
    }, client);
    return { ok: true, market, months: list.length, rows };
  }, { tx });
}

/** 停牌日历变更：exempt_days 依赖停牌与当日 PB 的差集，同样整月重算。 */
async function syncSuspendChange({ market, months, tx = null } = {}) {
  return syncCalendarChange({ market, months, tx });
}

function testSkipSafeSync(kind, options) {
  if (process.env.NODE_ENV === 'test' && String(process.env.PB_PROJECTION_SYNC_IN_TESTS || '') !== '1') {
    return { ok: true, skipped: 'test_env', kind, market: options.market };
  }
  return null;
}

async function safeSyncCalendarChange(options = {}) {
  const skip = testSkipSafeSync('calendar', options);
  if (skip) return skip;
  try {
    return await syncCalendarChange(options);
  } catch (error) {
    console.warn('[pbProjection] 交易日历变更同步失败，保留待对账重算：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

async function safeSyncSuspendChange(options = {}) {
  const skip = testSkipSafeSync('suspend', options);
  if (skip) return skip;
  try {
    return await syncSuspendChange(options);
  } catch (error) {
    console.warn('[pbProjection] 停牌日历变更同步失败，保留待对账重算：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

async function safeSyncInstrumentChange(options = {}) {
  const skip = testSkipSafeSync('instrument', options);
  if (skip) return skip;
  try {
    return await syncInstrumentChange(options);
  } catch (error) {
    console.warn('[pbProjection] 证券主档变更同步失败，保留待对账重算：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

async function applyStaleListDateRepair({ market, instrumentIds = null }, client) {
  const repaired = await repository.repairStalePreListingMonthlySummary({ market, instrumentIds }, client);
  let listingMonthRows = 0;
  if (repaired.listingMonthTargets.length) {
    const byMonth = new Map();
    for (const item of repaired.listingMonthTargets) {
      const key = `${item.year}-${String(item.month).padStart(2, '0')}`;
      if (!byMonth.has(key)) byMonth.set(key, { year: item.year, month: item.month, ids: new Set() });
      byMonth.get(key).ids.add(item.instrumentId);
    }
    for (const group of byMonth.values()) {
      listingMonthRows += await repository.rebuildMonthlySummaryMonth({
        market, year: group.year, month: group.month, instrumentIds: Array.from(group.ids),
      }, client);
    }
  }
  return {
    preListingUpdated: repaired.preListingUpdated,
    preListingInstruments: repaired.preListingInstrumentIds.length,
    listingMonthUpdated: listingMonthRows,
    listingMonthTargets: repaired.listingMonthTargets.length,
  };
}

/**
 * 清理因新股 list_date 从 NULL 补齐或后移导致的上市前脏月汇总与上市当月漂移。
 * 覆盖 Node 与 Python 所有写入 core.instruments.list_date 的路径；无漂移时零写入。
 */
async function syncStaleListDateSummaries({ market, instrumentIds = null, tx = null } = {}) {
  const normalizedMarket = String(market || '').toUpperCase();
  if (!['CN', 'HK'].includes(normalizedMarket)) return { ok: true, skipped: 'invalid_market', market };
  return withTransaction(async client => {
    const stats = await applyStaleListDateRepair({ market: normalizedMarket, instrumentIds }, client);
    return { ok: true, market: normalizedMarket, ...stats };
  }, { tx });
}

async function safeSyncStaleListDateSummaries(options = {}) {
  const skip = testSkipSafeSync('list_date', options);
  if (skip) return skip;
  try {
    return await syncStaleListDateSummaries(options);
  } catch (error) {
    console.warn('[pbProjection] 上市日漂移月汇总同步失败，保留待对账重算：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

/**
 * 新股/主档变更后的历史空月汇总补齐：证券进入主档后，对账窗口内应有每月一行汇总。
 * 只补投影表确实缺失的月份（已存在的月份一动不动），避免新增股票反复触发上百条缺行差异。
 */
async function ensureInstrumentMonthlyCoverage({ market, instrumentIds = null, tx = null, years = 10, asOfDate = null } = {}) {
  const normalizedMarket = String(market || '').toUpperCase();
  if (!['CN', 'HK'].includes(normalizedMarket)) return { ok: true, skipped: 'invalid_market', market };
  const ids = Array.isArray(instrumentIds)
    ? Array.from(new Set(instrumentIds.map(id => Number(id)).filter(Number.isFinite)))
    : [];
  if (!ids.length) return { ok: true, skipped: 'no_instruments', market: normalizedMarket, months: 0, rows: 0 };
  return withTransaction(async client => {
    const latest = await repository.latestCompleteMonth({ market: normalizedMarket }, client);
    const latestEnd = latest ? monthRange(latest.year, latest.month).end : null;
    // 回放历史业务日时窗口上界按业务日所在月份，不能拿全库最新估值月（否则 2017 年回放会补成 2016-12～2026-11）。
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(asOfDate || '')) ? String(asOfDate) : null;
    const asOfEnd = asOf ? monthRange(Number(asOf.slice(0, 4)), Number(asOf.slice(5, 7))).end : null;
    let windowEnd = latestEnd;
    if (asOfEnd) windowEnd = latestEnd && latestEnd < asOfEnd ? latestEnd : asOfEnd;
    if (!windowEnd) return { ok: true, market: normalizedMarket, skipped: 'no_complete_month', months: 0, rows: 0 };
    const months = monthsEndingAt(windowEnd, Math.max(Number(years) || 10, 1) * 12);
    const missing = await repository.listMissingMonthlySummaryMonths({
      market: normalizedMarket, months, instrumentIds: ids,
    }, client);
    const byMonth = new Map();
    for (const row of missing || []) {
      const key = `${row.cal_year}-${String(row.cal_month).padStart(2, '0')}`;
      if (!byMonth.has(key)) byMonth.set(key, new Set());
      byMonth.get(key).add(Number(row.instrument_id));
    }
    let rows = 0;
    let filledMonths = 0;
    for (const [key, idSet] of Array.from(byMonth.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      const [year, month] = key.split('-').map(Number);
      if (!Number.isFinite(year) || !Number.isFinite(month)) continue;
      rows += await repository.rebuildMonthlySummaryMonth({
        market: normalizedMarket, year, month, instrumentIds: Array.from(idSet),
      }, client);
      filledMonths += 1;
    }
    return { ok: true, market: normalizedMarket, instruments: ids.length, months: filledMonths, rows };
  }, { tx });
}

/**
 * 近期新上市证券的历史空月补齐（日终兜底入口）：只处理近 N 天进入主档的新股，
 * 只补投影表缺失的月份，已有汇总的月份不动。
 */
async function ensureRecentListedCoverage({ market, days = 180, asOfDate = null } = {}) {
  const normalizedMarket = String(market || '').toUpperCase();
  if (!['CN', 'HK'].includes(normalizedMarket)) return { ok: true, skipped: 'invalid_market', market };
  // 以任务业务日（回放历史日）为准，不能用系统当天判断「近期上市」。
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(asOfDate || '')) ? String(asOfDate) : todayShanghai();
  const ids = await repository.listRecentlyListedInstruments({ market: normalizedMarket, days, asOfDate: asOf });
  if (!ids.length) return { ok: true, market: normalizedMarket, asOfDate: asOf, instruments: 0, months: 0, rows: 0 };
  // 窗口上界同样按业务日，回放历史日才能补齐当时应有的月份窗口。
  return { ...(await ensureInstrumentMonthlyCoverage({ market: normalizedMarket, instrumentIds: ids, asOfDate: asOf })), asOfDate: asOf };
}

async function safeEnsureInstrumentMonthlyCoverage(options = {}) {
  const skip = testSkipSafeSync('instrument_months', options);
  if (skip) return skip;
  try {
    return await ensureInstrumentMonthlyCoverage(options);
  } catch (error) {
    console.warn('[pbProjection] 新股历史空月补齐失败，保留待对账修复：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

async function safeEnsureRecentListedCoverage(options = {}) {
  const skip = testSkipSafeSync('recent_months', options);
  if (skip) return skip;
  try {
    return await ensureRecentListedCoverage(options);
  } catch (error) {
    console.warn('[pbProjection] 近期新股空月补齐失败，保留待对账修复：', error.message);
    return { ok: false, error: error.message, market: options.market };
  }
}

/**
 * 证券主档变更（list_date 纠错、市场/资产类别修正、证券合并）。
 * 即使新股尚未有 daily_valuations，也必须先清零上市日前已写脏的 listed_days 并校正上市当月。
 */
async function syncInstrumentChange({ market, instrumentIds, tx = null } = {}) {
  const ids = Array.isArray(instrumentIds) ? instrumentIds : [];
  if (!ids.length) return { ok: true, skipped: 'no_instruments', market };
  return withTransaction(async client => {
    const staleRepair = await applyStaleListDateRepair({ market, instrumentIds: ids }, client);
    const bounds = await repository.getInstrumentValuationBounds({ market, instrumentIds: ids }, client);
    const start = bounds.min_list_date && bounds.min_list_date < bounds.min_date ? bounds.min_list_date : bounds.min_date;
    if (!start || !bounds.max_date) {
      // 新股尚未有估值数据：仍按对账窗口补齐历史空月汇总，避免上市后一次性冒出上百条缺行差异。
      const coverage = await ensureInstrumentMonthlyCoverage({ market, instrumentIds: ids, tx: client });
      return {
        ok: true,
        market,
        instruments: ids.length,
        months: 0,
        rows: staleRepair.preListingUpdated + staleRepair.listingMonthUpdated,
        coverage,
        ...staleRepair,
        ...(staleRepair.preListingUpdated || staleRepair.listingMonthUpdated ? {} : { skipped: 'no_data' }),
      };
    }
    // 合并会把估值行搬到存续证券名下，必须重算 picked 与市场估值日；
    // 只改 list_date 时重算 picked 结果不变，代价可控。
    await repository.rebuildPickedRange({
      market, fromDate: bounds.min_date, toDate: bounds.max_date, instrumentIds: ids,
    }, client);
    await repository.rebuildMarketTradeDates({
      market, fromDate: bounds.min_date, toDate: bounds.max_date,
    }, client);
    const months = repository.monthsBetween(start, bounds.max_date);
    let rows = 0;
    for (const item of months) {
      rows += await repository.rebuildMonthlySummaryMonth({
        market, year: item.year, month: item.month, instrumentIds: ids,
      }, client);
    }
    const last = months[months.length - 1];
    await repository.writeSyncCursor({
      scopeKey: marketScope(market), datasetCode: 'pb_projection',
      lastSuccessDate: monthRange(last.year, last.month).end,
    }, client);
    // 估值起点之前的对账窗口月份同样要补齐空月，避免新股历史覆盖天数出现缺口。
    const coverage = await ensureInstrumentMonthlyCoverage({ market, instrumentIds: ids, tx: client });
    return {
      ok: true,
      market,
      instruments: ids.length,
      months: months.length,
      rows: rows + staleRepair.preListingUpdated,
      coverage,
      ...staleRepair,
    };
  }, { tx });
}

/**
 * 按月分批全量重建（首次回填与选源规则变更共用）。
 * 每月独立短事务 + 游标持久化 + 批次间 sleep，断开可续跑，避免长事务拖 WAL。
 */
async function fullRebuild({ market, fromDate, toDate, sleepMs = 120, onProgress = null } = {}) {
  const months = repository.monthsBetween(fromDate, toDate);
  if (!months.length) return { ok: true, skipped: 'no_months', market };
  const bounds = await repository.getMarketValuationBounds({ market });
  // 只有覆盖该市场全部估值日期，才能证明选源指纹变化后的历史投影已整体重建。
  const fullRange = Boolean(bounds.min_date && bounds.max_date
    && fromDate <= bounds.min_date && toDate >= bounds.max_date);
  let rebuilt = 0;
  let lastMonth = null;
  for (const item of months) {
    const range = monthRange(item.year, item.month);
    const result = await withTransaction(async client => {
      const value = await repository.rebuildProjectionRange({
        market, fromDate: range.start, toDate: range.end, months: [item],
      }, client);
      await repository.writeSyncCursor({
        scopeKey: marketScope(market), datasetCode: 'pb_projection',
        lastSuccessDate: range.end,
      }, client);
      return value;
    });
    rebuilt += 1;
    lastMonth = item;
    if (typeof onProgress === 'function') onProgress({ market, month: item, rebuilt, total: months.length, result });
    if (sleepMs > 0 && rebuilt < months.length) await sleep(sleepMs);
  }
  if (fullRange) {
    const source = await readSourceFingerprintState(market);
    if (source.fingerprint) await rememberSourceFingerprint(market, source.fingerprint);
    await repository.deleteCursorScope({
      scopeKey: `${PENDING_SCOPE_PREFIX}${String(market || '').toUpperCase()}`,
    });
  }
  return { ok: true, market, months: months.length, lastMonth, fullRange };
}

/** 消费 6 类触发面留下的待全量重建标记；没有标记时为空操作。 */
async function runPendingFullRebuilds({ markets = ['CN', 'HK'], sleepMs = 120 } = {}) {
  const results = [];
  for (const market of markets) {
    const pending = await readPendingFullRebuild(market);
    if (!pending) continue;
    const bounds = await repository.getMarketValuationBounds({ market });
    if (!bounds.min_date || !bounds.max_date) continue;
    const result = await fullRebuild({
      market, fromDate: bounds.min_date, toDate: bounds.max_date, sleepMs,
    });
    results.push({ market, reason: pending.dataset_code, ...result });
  }
  return results;
}

const NUMERIC_FIELDS = new Set([
  'listed_days', 'exempt_days', 'covered_days', 'observed_days', 'non_positive_days', 'invalid_days',
  'max_pb', 'max_positive_pb', 'min_positive_pb', 'series_rows',
]);
const DATE_FIELDS = new Set(['min_pb_date', 'max_pb_date', 'effective_start']);
const SUMMARY_FIELDS = [
  'listed_days', 'exempt_days', 'covered_days', 'observed_days', 'non_positive_days', 'invalid_days',
  'max_pb', 'max_positive_pb', 'min_positive_pb', 'min_pb_date', 'max_pb_date', 'effective_start',
  'series_digest', 'series_rows',
];

function normalizeField(field, value) {
  if (value === undefined || value === null || value === '') return null;
  if (DATE_FIELDS.has(field)) return String(value).slice(0, 10);
  if (field === 'series_digest') return String(BigInt(String(value)));
  if (NUMERIC_FIELDS.has(field)) {
    const num = Number(value);
    return Number.isFinite(num) ? num.toFixed(10) : String(value);
  }
  return String(value);
}

function compareRecords(raw, projected) {
  const diffs = [];
  for (const field of SUMMARY_FIELDS) {
    const left = normalizeField(field, raw ? raw[field] : null);
    const right = normalizeField(field, projected ? projected[field] : null);
    if (left !== right) diffs.push({ field, raw: left, projected: right });
  }
  return diffs;
}

function recordKey(row) {
  return `${row.instrument_id}:${row.cal_year}-${String(row.cal_month).padStart(2, '0')}`;
}

function pickedKey(row) {
  return `${row.instrument_id}:${row.trade_date}`;
}

function marketDateKey(row) {
  return String(row.trade_date).slice(0, 10);
}

/**
 * 逐月短事务修复：每修 1 个月提交 1 次，并在月间 sleep 让出 I/O。
 * 禁止把全部脏月份塞进同一个大事务——凌晨清理任务不能长期占用连接与 WAL。
 */
async function repairDirtyMonths({ market, monthKeys, sleepMs = RECONCILE_REPAIR_SLEEP_MS } = {}) {
  const keys = Array.from(new Set(monthKeys || [])).sort();
  for (const [index, key] of keys.entries()) {
    const [year, month] = key.split('-').map(Number);
    const range = monthRange(year, month);
    await withTransaction(async client => {
      await repository.rebuildProjectionRange({
        market, fromDate: range.start, toDate: range.end, months: [{ year, month }],
      }, client);
    });
    if (sleepMs > 0 && index < keys.length - 1) await sleep(sleepMs);
  }
  return keys.length;
}

/**
 * 缺行定向补齐：原始口径有、投影表缺行的月份，只为缺失的证券补建该月汇总。
 * 与"值差异需整月重算"分开：缺行通常只是新股上市前历史空月未生成，量小，
 * 不能因为缺行月数多就升级成全库重建（pending_full_rebuild）。
 */
async function repairMissingSummaryRows({ market, missingByMonth, sleepMs = RECONCILE_REPAIR_SLEEP_MS } = {}) {
  const entries = Array.from((missingByMonth || new Map()).entries())
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  let rows = 0;
  for (const [index, [ym, ids]] of entries.entries()) {
    const [year, month] = String(ym).split('-').map(Number);
    if (!Number.isFinite(year) || !Number.isFinite(month)) continue;
    const instrumentIds = Array.from(ids || []).filter(id => Number.isFinite(id));
    if (!instrumentIds.length) continue;
    rows += await withTransaction(async client => repository.rebuildMonthlySummaryMonth({
      market, year, month, instrumentIds,
    }, client));
    if (sleepMs > 0 && index < entries.length - 1) await sleep(sleepMs);
  }
  return rows;
}

// 原失败范围回溯：优先用分区诊断记录的冻结证券与窗口。
// 诊断已带任一维（证券清单或月份窗口）时只认这份范围——残缺（只剩一维）不得拿冻结样本补另一维；
// 两维皆空才视为旧版无清单记录，回溯「原失败分区所在周」的冻结样本（核实周次、截止月与 v1 算法版本）；
// 跨周、同周多组/歧义或缺失一律不采用，保留失败状态。
async function resolveRecoveryScope({ market, diagnostics, partitionKey }) {
  let scope = diagnostics && Array.isArray(diagnostics.scope_instruments)
    ? Array.from(new Set(diagnostics.scope_instruments.map(Number).filter(Number.isFinite))) : [];
  let months = diagnostics && Array.isArray(diagnostics.window_months)
    ? Array.from(new Set(diagnostics.window_months.map(String).filter(ym => /^\d{4}-\d{2}$/.test(ym)))) : [];
  const hasAnyScopeInfo = scope.length > 0 || months.length > 0;
  if (!hasAnyScopeInfo && typeof repository.readFrozenReconcileWindowForWeek === 'function') {
    const originalWeekStart = weekStartMonday(partitionKey);
    let frozen = null;
    try {
      frozen = await repository.readFrozenReconcileWindowForWeek({ market, weekStart: originalWeekStart });
    } catch (_) {
      frozen = null;
    }
    const usable = frozen && !frozen.ambiguous
      && String(frozen.weekStart || '') === originalWeekStart
      && String(frozen.algorithmVersion || '') === 'v1'
      && /^\d{4}-\d{2}$/.test(String(frozen.cutoffMonth || ''));
    if (usable && Array.isArray(frozen.instrumentIds) && frozen.instrumentIds.length) {
      scope = frozen.instrumentIds;
      const cutoff = String(frozen.cutoffMonth);
      months = monthsEndingAt(monthRange(Number(cutoff.slice(0, 4)), Number(cutoff.slice(5, 7))).end, 120)
        .map(item => `${item.year}-${String(item.month).padStart(2, '0')}`);
    }
  }
  return {
    scope,
    months,
    monthObjs: months.map(ym => ({ year: Number(ym.slice(0, 4)), month: Number(ym.slice(5, 7)) })),
  };
}

// 复验原失败范围是否真的恢复：必须核齐「证券×月份」，并复核月汇总、每日选源与市场估值日。
// 空结果（如原证券已不存在）、局部覆盖、来源仍错，都不算恢复。
async function verifyRecoveryScope({ market, scope, months, monthObjs }) {
  if (!scope.length || !months.length) return { ok: false, reason: 'no_original_scope' };
  const [raw, projected] = await Promise.all([
    repository.loadRawMonthlyAggregates({ market, months: monthObjs, instrumentIds: scope }),
    repository.loadProjectedMonthlyRows({ market, months: monthObjs, instrumentIds: scope }),
  ]);
  const rawMap = new Map(raw.map(row => [recordKey(row), row]));
  const projectedMap = new Map(projected.map(row => [recordKey(row), row]));
  const expected = scope.length * months.length;
  if (rawMap.size < expected || projectedMap.size < expected) {
    return { ok: false, reason: 'coverage_incomplete', rawCount: rawMap.size, projectedCount: projectedMap.size, expected };
  }
  let dataDiffs = 0;
  for (const key of new Set([...rawMap.keys(), ...projectedMap.keys()])) {
    if (compareRecords(rawMap.get(key), projectedMap.get(key)).length) dataDiffs += 1;
  }
  if (dataDiffs) return { ok: false, reason: 'monthly_diff_remaining', diffCount: dataDiffs };

  // 每日选源与市场估值日也必须一并复核：月汇总数值相同不代表来源选对。
  const latestYm = months.slice().sort()[months.length - 1];
  const latestRange = monthRange(Number(latestYm.slice(0, 4)), Number(latestYm.slice(5, 7)));
  const [rawPicked, projectedPicked] = await Promise.all([
    repository.loadRawPickedRange({ market, fromDate: latestRange.start, toDate: latestRange.end, instrumentIds: scope }),
    repository.loadProjectedPickedRange({ market, fromDate: latestRange.start, toDate: latestRange.end, instrumentIds: scope }),
  ]);
  const rawPickedMap = new Map(rawPicked.map(row => [pickedKey(row), row]));
  const projectedPickedMap = new Map(projectedPicked.map(row => [pickedKey(row), row]));
  let pickedDiffs = 0;
  for (const key of new Set([...rawPickedMap.keys(), ...projectedPickedMap.keys()])) {
    const left = rawPickedMap.get(key);
    const right = projectedPickedMap.get(key);
    const same = left && right
      && String(left.pb) === String(right.pb)
      && Number(left.source_id) === Number(right.source_id);
    if (!same) pickedDiffs += 1;
  }
  const [rawDates, projectedDates] = await Promise.all([
    repository.loadRawMarketDates({ market, fromDate: latestRange.start, toDate: latestRange.end }),
    repository.loadProjectedMarketDates({ market, fromDate: latestRange.start, toDate: latestRange.end }),
  ]);
  const rawDateMap = new Map(rawDates.map(row => [marketDateKey(row), row]));
  const projectedDateMap = new Map(projectedDates.map(row => [marketDateKey(row), row]));
  let dateDiffs = 0;
  for (const key of new Set([...rawDateMap.keys(), ...projectedDateMap.keys()])) {
    const left = rawDateMap.get(key);
    const right = projectedDateMap.get(key);
    if (!left || !right || Number(left.instrument_count) !== Number(right.instrument_count)) dateDiffs += 1;
  }
  if (pickedDiffs || dateDiffs) return { ok: false, reason: 'daily_source_or_market_date_diff', pickedDiffs, dateDiffs };
  return { ok: true };
}

// 当日分区已有未收口失败记录时，本次要判 passed 之前必须先确认原失败范围真的恢复；
// 不能用另一个（或更小的）范围的成功覆盖掉旧失败。
// 读取旧状态失败（抛错/接口不可用）不等于「没有旧失败」：必须保留原分区与诊断，等待下次有效复核。
async function checkPriorDayFailureCleared({ market, partitionKey }) {
  if (typeof repository.readPbProjectionPartitionState !== 'function') {
    return { ok: false, reason: 'prior_state_unavailable' };
  }
  let prior = null;
  try {
    prior = await repository.readPbProjectionPartitionState({ market, partitionKey });
  } catch (error) {
    return { ok: false, reason: 'prior_state_read_failed', error: error && error.message };
  }
  if (!prior) return { ok: true };
  const pending = prior.status !== 'published' || prior.isStale === true
    || (prior.qualityStatus && prior.qualityStatus !== 'passed');
  if (!pending) return { ok: true };
  const scopeInfo = await resolveRecoveryScope({ market, diagnostics: prior.diagnostics, partitionKey });
  const verify = await verifyRecoveryScope({ market, ...scopeInfo });
  return verify.ok ? { ok: true } : { ok: false, reason: verify.reason || 'prior_failure_not_cleared' };
}

/**
 * 每周抽样对账：按市场抽 20 只跨 10 年 + 最新完整月全量，逐字段比对原始口径。
 * diff > 0 时记录告警并标脏重算；通过水位写入 ops.sync_cursors。
 * 非生产环境默认跳过；可由 options.force 或 PB_PROJECTION_RECONCILE_ENABLED=1 显式执行。
 * instrumentIds/latestMonth/monthList 仅用于隔离库确定性回归（把抽样、最新月与月份范围
 * 收窄到夹具），生产周任务不传这些参数，仍按市场全量抽样。
 */
async function reconcilePbProjectionSample({ markets = ['CN', 'HK'], sampleSize = 20, years = 10, force = false, enabled = null, instrumentIds = null, latestMonth = null, monthList = null, weekStart = null, runId = null } = {}) {
  // 调用方可显式传 enabled（storageRetention 按运行环境决定）；直接调用时仍保留
  // force 或 PB_PROJECTION_RECONCILE_ENABLED=1 的显式入口，避免在开发/测试环境误扫全库。
  const active = Boolean(force) || enabled === true
    || (enabled === null && String(process.env.PB_PROJECTION_RECONCILE_ENABLED || '') === '1');
  if (!active) {
    return { ok: true, skipped: true, reason: 'reconcile_disabled', at: todayShanghai() };
  }
  const scopedIds = Array.isArray(instrumentIds) && instrumentIds.length
    ? Array.from(new Set(instrumentIds.map(id => Number(id)).filter(Number.isFinite))) : null;
  const cursor = await repository.readSyncCursor({ scopeKey: RECONCILE_SCOPE, datasetCode: 'pb_projection' });
  if (!force && cursor && cursor.last_success_date) {
    const last = new Date(`${cursor.last_success_date}T00:00:00Z`).getTime();
    if (Number.isFinite(last) && Date.now() - last < RECONCILE_INTERVAL_DAYS * 86400000) {
      return { ok: true, skipped: true, reason: 'reconcile_not_due', lastSuccess: cursor.last_success_date };
    }
  }

  const today = todayShanghai();
  const roundWeekStart = weekStart ? String(weekStart).slice(0, 10) : weekStartMonday(today);
  const currentYear = Number(roundWeekStart.slice(0, 4));
  const report = { ok: true, at: today, weekStart: roundWeekStart, markets: {}, diffCount: 0, repairedMonths: 0 };
  for (const market of markets) {
    // 本轮该市场是否出现「分区写入失败」：失败时不得推进成功水位与抽样轮换进度。
    let marketPublishFailed = false;
    // 未完成首次回填时绝不自动触发全库 120 个月重建：凌晨对账只负责发现漂移，
    // 不能把"投影还没回填"误判成"整库都脏"。
    const initialized = await repository.projectionInitialized({ market, instrumentIds: scopedIds });
    if (!initialized.summaryRows || !initialized.hasCursor) {
      report.markets[market] = {
        checked: 0, diffCount: 0, skipped: 'projection_not_initialized',
        summaryRows: initialized.summaryRows, hasCursor: initialized.hasCursor,
      };
      continue;
    }
    const latest = latestMonth || await repository.latestCompleteMonth({ market });
    if (!latest) {
      report.markets[market] = { checked: 0, diffCount: 0, skipped: 'no_complete_month' };
      continue;
    }
    const latestEnd = monthRange(latest.year, latest.month).end;
    const cutoffMonth = `${latest.year}-${String(latest.month).padStart(2, '0')}`;
    const months = Array.isArray(monthList) && monthList.length
      ? monthList
      : monthsEndingAt(latestEnd, Math.max(Number(years) || 10, 1) * 12);
    const windowFrom = months.length ? monthRange(months[0].year, months[0].month).start : latestEnd;
    const windowTo = months.length ? monthRange(months[months.length - 1].year, months[months.length - 1].month).end : latestEnd;

    let sampleIds = scopedIds;
    let samplingMeta = null;
    const rotationScopeKey = `${RECONCILE_ROTATION_SCOPE_PREFIX}${String(market).toUpperCase()}`;
    if (!sampleIds) {
      const existingFrozen = await repository.readFrozenReconcileSamples({
        market, weekStart: roundWeekStart, algorithmVersion: RECONCILE_ALGORITHM_VERSION, cutoffMonth,
      });
      const rotationCursorRow = await repository.readLatestCursorValue({ scopeKey: rotationScopeKey });
      const startCursorId = rotationCursorRow && Number.isFinite(Number(rotationCursorRow.dataset_code))
        ? Number(rotationCursorRow.dataset_code) : 0;
      const candidates = await repository.listReconcileCandidates({ market, fromDate: windowFrom, toDate: windowTo });
      if (existingFrozen.length) {
        sampleIds = existingFrozen.map(item => item.instrumentId);
        const rotatingItems = existingFrozen.filter(item => item.reason === 'rotating');
        const endCursorId = rotatingItems.length
          ? rotatingItems[rotatingItems.length - 1].instrumentId
          : (sampleIds[sampleIds.length - 1] || startCursorId);
        const annualCovered = await repository.listAnnualCoveredInstrumentIds({ market, year: currentYear });
        samplingMeta = {
          reusedFrozenRound: true,
          algorithmVersion: RECONCILE_ALGORITHM_VERSION,
          cutoffMonth,
          eligibleCandidateCount: candidates.length,
          selectedCount: sampleIds.length,
          annualUniqueCoveredCount: annualCovered.length,
          rotationStartCursor: startCursorId,
          rotationEndCursor: endCursorId,
          reasons: existingFrozen.map(item => ({ instrumentId: item.instrumentId, reason: item.reason })),
        };
      } else {
        const annualCoveredBefore = await repository.listAnnualCoveredInstrumentIds({ market, year: currentYear });
        const selection = selectStratifiedReconcileSamples({
          candidates,
          sampleSize,
          lastCursorId: startCursorId,
          annualCoveredIds: annualCoveredBefore,
        });
        if (selection.samples.length) {
          const saved = await repository.saveFrozenReconcileSamples({
            market,
            weekStart: roundWeekStart,
            algorithmVersion: RECONCILE_ALGORITHM_VERSION,
            cutoffMonth,
            runId,
            candidateDigest: selection.candidateDigest,
            samples: selection.samples,
          });
          sampleIds = saved.map(item => item.instrumentId);
          const annualCoveredAfter = await repository.listAnnualCoveredInstrumentIds({ market, year: currentYear });
          samplingMeta = {
            reusedFrozenRound: false,
            algorithmVersion: RECONCILE_ALGORITHM_VERSION,
            cutoffMonth,
            candidateDigest: selection.candidateDigest,
            eligibleCandidateCount: selection.candidateCount,
            selectedCount: sampleIds.length,
            insufficientCandidates: selection.insufficientCandidates,
            annualUniqueCoveredCount: annualCoveredAfter.length,
            rotationStartCursor: startCursorId,
            rotationEndCursor: selection.nextCursorId,
            reasons: saved.map(item => ({ instrumentId: item.instrumentId, reason: item.reason })),
          };
        } else {
          sampleIds = [];
          samplingMeta = {
            reusedFrozenRound: false,
            algorithmVersion: RECONCILE_ALGORITHM_VERSION,
            cutoffMonth,
            eligibleCandidateCount: 0,
            selectedCount: 0,
            annualUniqueCoveredCount: annualCoveredBefore.length,
            rotationStartCursor: startCursorId,
            rotationEndCursor: startCursorId,
            reasons: [],
          };
        }
      }
    }
    if (!sampleIds.length) {
      report.markets[market] = { checked: 0, diffCount: 0, skipped: 'no_sample', sampling: samplingMeta };
      continue;
    }
    const [rawRows, projectedRows] = await Promise.all([
      repository.loadRawMonthlyAggregates({ market, months, instrumentIds: sampleIds }),
      repository.loadProjectedMonthlyRows({ market, months, instrumentIds: sampleIds }),
    ]);
    const rawMap = new Map(rawRows.map(row => [recordKey(row), row]));
    const projectedMap = new Map(projectedRows.map(row => [recordKey(row), row]));
    const keys = new Set([...rawMap.keys(), ...projectedMap.keys()]);
    const diffs = [];
    const dirty = new Set();
    // 值差异（两侧都有、字段不一致）与缺行（原始口径有、投影缺行）分开：
    // 缺行只按证券×月份定向补齐，不占用整月重算上限，也不会把单只新股放大成全库重建。
    const valueDirty = new Set();
    const missingByMonth = new Map();
    for (const key of keys) {
      const rawRow = rawMap.get(key);
      const projectedRow = projectedMap.get(key);
      const item = compareRecords(rawRow, projectedRow);
      if (!item.length) continue;
      diffs.push({ key, diffs: item });
      const sep = key.indexOf(':');
      const instrumentId = Number(key.slice(0, sep));
      const ym = key.slice(sep + 1);
      if (rawRow && !projectedRow && Number.isFinite(instrumentId) && /^\d{4}-\d{2}$/.test(ym)) {
        if (!missingByMonth.has(ym)) missingByMonth.set(ym, new Set());
        missingByMonth.get(ym).add(instrumentId);
      } else {
        valueDirty.add(ym);
      }
      dirty.add(ym);
    }

    // 最新完整月全市场：不只抽样 20 只，确保该月所有证券的 15 项汇总都能被发现漂移。
    // 这是周度对账最重的一段（约 5,700 行/市场），但只针对一个月，成本可控。
    const [rawLatest, projectedLatest] = await Promise.all([
      repository.loadRawMonthlyAggregates({ market, months: [{ year: latest.year, month: latest.month }], instrumentIds: scopedIds ? sampleIds : null }),
      repository.loadProjectedMonthlyRows({ market, months: [{ year: latest.year, month: latest.month }], instrumentIds: scopedIds ? sampleIds : null }),
    ]);
    const rawLatestMap = new Map(rawLatest.map(row => [recordKey(row), row]));
    const projectedLatestMap = new Map(projectedLatest.map(row => [recordKey(row), row]));
    const latestYm = `${latest.year}-${String(latest.month).padStart(2, '0')}`;
    for (const key of new Set([...rawLatestMap.keys(), ...projectedLatestMap.keys()])) {
      const rawRow = rawLatestMap.get(key);
      const projectedRow = projectedLatestMap.get(key);
      const item = compareRecords(rawRow, projectedRow);
      if (item.length) {
        diffs.push({ key: `latest:${key}`, diffs: item });
        dirty.add(latestYm);
        const sep = key.indexOf(':');
        const instrumentId = Number(key.slice(0, sep));
        // 最新完整月里也可能只是「新股缺行」：同样走定向补齐，不整月全市场重建。
        if (rawRow && !projectedRow && Number.isFinite(instrumentId)) {
          if (!missingByMonth.has(latestYm)) missingByMonth.set(latestYm, new Set());
          missingByMonth.get(latestYm).add(instrumentId);
        } else {
          valueDirty.add(latestYm);
        }
      }
    }

    // 明细选源与市场估值日也做窗口级抽样（最新完整月），防止 summary 正确但底层选源漂移。
    const range = monthRange(latest.year, latest.month);
    const [rawPicked, projectedPicked, rawDates, projectedDates] = await Promise.all([
      repository.loadRawPickedRange({ market, fromDate: range.start, toDate: range.end, instrumentIds: sampleIds }),
      repository.loadProjectedPickedRange({ market, fromDate: range.start, toDate: range.end, instrumentIds: sampleIds }),
      scopedIds ? [] : repository.loadRawMarketDates({ market, fromDate: range.start, toDate: range.end }),
      scopedIds ? [] : repository.loadProjectedMarketDates({ market, fromDate: range.start, toDate: range.end }),
    ]);
    const rawPickedMap = new Map(rawPicked.map(row => [pickedKey(row), row]));
    const projectedPickedMap = new Map(projectedPicked.map(row => [pickedKey(row), row]));
    for (const key of new Set([...rawPickedMap.keys(), ...projectedPickedMap.keys()])) {
      const left = rawPickedMap.get(key);
      const right = projectedPickedMap.get(key);
      const same = left && right
        && String(left.pb) === String(right.pb)
        && Number(left.source_id) === Number(right.source_id);
      if (!same) {
        diffs.push({ key: `picked:${key}`, diffs: [{ field: 'picked', raw: left || null, projected: right || null }] });
        const pickedYm = `${latest.year}-${String(latest.month).padStart(2, '0')}`;
        dirty.add(pickedYm);
        valueDirty.add(pickedYm);
      }
    }
    const rawDateMap = new Map(rawDates.map(row => [marketDateKey(row), row]));
    const projectedDateMap = new Map(projectedDates.map(row => [marketDateKey(row), row]));
    for (const key of new Set([...rawDateMap.keys(), ...projectedDateMap.keys()])) {
      const left = rawDateMap.get(key);
      const right = projectedDateMap.get(key);
      if (!left || !right || Number(left.instrument_count) !== Number(right.instrument_count)) {
        diffs.push({ key: `market_date:${key}`, diffs: [{ field: 'market_date', raw: left || null, projected: right || null }] });
        const dateYm = `${latest.year}-${String(latest.month).padStart(2, '0')}`;
        dirty.add(dateYm);
        valueDirty.add(dateYm);
      }
    }

    if (dirty.size) {
      report.diffCount += diffs.length;
      const dirtyMonths = Array.from(dirty).sort();
      const valueDirtyMonths = Array.from(valueDirty).sort();
      // 只有真实值差异才受"单次自动修复上限"约束；缺行按月定向补证券，代价小、不升级全库重建。
      const pendingFullRebuild = valueDirtyMonths.length > MAX_RECONCILE_REPAIR_MONTHS;
      let repaired = 0;
      let repairedMissing = 0;
      let staleListDateRepair = null;
      let postRepairDiffs = diffs;
      if (pendingFullRebuild) {
        // 超过安全上限时不在凌晨清理任务里连续修几十个月，只标记待全量重建并告警。
        await markPendingFullRebuild(market, 'reconcile_dirty_months_exceeded');
      } else {
        if (valueDirtyMonths.length) {
          repaired = await repairDirtyMonths({ market, monthKeys: valueDirtyMonths });
          report.repairedMonths += repaired;
        }
        const pendingMissing = new Map();
        for (const [ym, ids] of missingByMonth.entries()) {
          // 已被整月重算覆盖的月份不再重复补
          if (!valueDirty.has(ym)) pendingMissing.set(ym, ids);
        }
        if (pendingMissing.size) {
          repairedMissing = await repairMissingSummaryRows({ market, missingByMonth: pendingMissing });
          report.repairedMissingMonths = Number(report.repairedMissingMonths || 0) + repairedMissing;
        }
        staleListDateRepair = await syncStaleListDateSummaries({ market, instrumentIds: scopedIds });
        // 逐月修复后立即做只读复验：复验范围必须与修复范围一致，不能一律扩成全市场。
        //  · 值差异月份：按原抽样证券复核；
        //  · 最新完整月：保留全市场复核；
        //  · 定向补齐的缺行：只复核实际补过的证券×月份。
        const verifyScopes = [];
        const valueMonthsWithoutLatest = valueDirtyMonths.filter((ym) => ym !== latestYm);
        if (valueMonthsWithoutLatest.length) {
          verifyScopes.push({ months: valueMonthsWithoutLatest, instrumentIds: sampleIds });
        }
        if (valueDirtyMonths.includes(latestYm)) {
          verifyScopes.push({ months: [latestYm], instrumentIds: null });
        }
        for (const [ym, ids] of pendingMissing.entries()) {
          verifyScopes.push({ months: [ym], instrumentIds: Array.from(ids) });
        }
        postRepairDiffs = [];
        for (const scope of verifyScopes) {
          const monthObjs = scope.months.map(ym => {
            const [year, month] = ym.split('-').map(Number);
            return { year, month };
          });
          const [postRaw, postProjected] = await Promise.all([
            repository.loadRawMonthlyAggregates({ market, months: monthObjs, instrumentIds: scope.instrumentIds }),
            repository.loadProjectedMonthlyRows({ market, months: monthObjs, instrumentIds: scope.instrumentIds }),
          ]);
          const postRawMap = new Map(postRaw.map(row => [recordKey(row), row]));
          const postProjectedMap = new Map(postProjected.map(row => [recordKey(row), row]));
          for (const key of new Set([...postRawMap.keys(), ...postProjectedMap.keys()])) {
            const item = compareRecords(postRawMap.get(key), postProjectedMap.get(key));
            if (item.length) postRepairDiffs.push({ key: `post_repair:${key}`, diffs: item });
          }
        }
        // 每日选源与市场估值日同样要复核：月汇总数值一致不代表来源选对（如 shape 修复后 source_id 仍错）。
        const [postPickedRaw, postPickedProjected] = await Promise.all([
          repository.loadRawPickedRange({ market, fromDate: range.start, toDate: range.end, instrumentIds: sampleIds }),
          repository.loadProjectedPickedRange({ market, fromDate: range.start, toDate: range.end, instrumentIds: sampleIds }),
        ]);
        const postPickedRawMap = new Map(postPickedRaw.map(row => [pickedKey(row), row]));
        const postPickedProjectedMap = new Map(postPickedProjected.map(row => [pickedKey(row), row]));
        for (const key of new Set([...postPickedRawMap.keys(), ...postPickedProjectedMap.keys()])) {
          const left = postPickedRawMap.get(key);
          const right = postPickedProjectedMap.get(key);
          const same = left && right
            && String(left.pb) === String(right.pb)
            && Number(left.source_id) === Number(right.source_id);
          if (!same) postRepairDiffs.push({ key: `post_repair:picked:${key}`, diffs: [{ field: 'picked', raw: left || null, projected: right || null }] });
        }
        if (!scopedIds) {
          const [postRawDates, postProjectedDates] = await Promise.all([
            repository.loadRawMarketDates({ market, fromDate: range.start, toDate: range.end }),
            repository.loadProjectedMarketDates({ market, fromDate: range.start, toDate: range.end }),
          ]);
          const postRawDateMap = new Map(postRawDates.map(row => [marketDateKey(row), row]));
          const postProjectedDateMap = new Map(postProjectedDates.map(row => [marketDateKey(row), row]));
          for (const key of new Set([...postRawDateMap.keys(), ...postProjectedDateMap.keys()])) {
            const left = postRawDateMap.get(key);
            const right = postProjectedDateMap.get(key);
            if (!left || !right || Number(left.instrument_count) !== Number(right.instrument_count)) {
              postRepairDiffs.push({ key: `post_repair:market_date:${key}`, diffs: [{ field: 'market_date', raw: left || null, projected: right || null }] });
            }
          }
        }
      }
      let unresolved = pendingFullRebuild || postRepairDiffs.length > 0;
      let priorUnconfirmed = false;
      // 当日分区原本就是失败状态时，本次即使自己（或更小范围）核对通过，也要先确认原失败范围已恢复。
      if (!unresolved) {
        const priorCheck = await checkPriorDayFailureCleared({ market, partitionKey: report.at });
        if (!priorCheck.ok) {
          unresolved = true;
          priorUnconfirmed = true;
        }
      }
      const partitionKey = report.at;
      const datasetScopeKey = `pb_projection:${market}:${partitionKey}`;
      if (unresolved) {
        // 原失败范围尚未确认恢复时不改写旧分区与诊断（避免用本次更小的范围覆盖原失败证据）。
        if (!priorUnconfirmed) {
        // A-28：同日再次失败时，保留前一次未解决范围的并集（证券与月份）；
        // 只修好本轮新出现的差异不能把上一次的失败证据一起清掉。
        let failureScope = sampleIds;
        let failureMonths = months.map(item => `${item.year}-${String(item.month).padStart(2, '0')}`);
        try {
          const prior = await repository.readPbProjectionPartitionState({ market, partitionKey });
          const priorPending = prior && (prior.status !== 'published' || prior.isStale === true
            || (prior.qualityStatus && prior.qualityStatus !== 'passed'));
          const priorDiag = prior && prior.diagnostics ? prior.diagnostics : null;
          if (priorPending && priorDiag) {
            const prevScope = Array.isArray(priorDiag.scope_instruments)
              ? priorDiag.scope_instruments.map(Number).filter(Number.isFinite) : [];
            const prevMonths = Array.isArray(priorDiag.window_months)
              ? priorDiag.window_months.map(String).filter(ym => /^\d{4}-\d{2}$/.test(ym)) : [];
            if (prevScope.length) failureScope = Array.from(new Set([...prevScope, ...failureScope]));
            if (prevMonths.length) failureMonths = Array.from(new Set([...prevMonths, ...failureMonths])).sort();
          }
        } catch (_) { /* 读不到旧失败证据时仍以本轮范围落失败态，不判成功 */ }
        try {
          await publishDatasetPartition('pb_projection', market, {
            partitionKey,
            dataAsOf: partitionKey,
            status: 'rejected',
            isStale: false,
            rowCount: keys.size,
            diagnostics: {
              table: 'analytics.instrument_pb_monthly_summary',
              reason: 'pb_projection_reconcile',
              query_status: 'success',
              quality_status: 'failed',
              diff_count: postRepairDiffs.length || diffs.length,
              initial_diff_count: diffs.length,
              repaired_months: repaired,
              repaired_missing_months: repairedMissing,
              dirty_months: dirtyMonths.length,
              pending_full_rebuild: pendingFullRebuild,
              // 累计所有未解决对象与窗口：后续恢复必须按同一范围全部复验通过，不能由别的证券/月份代过。
              scope_instruments: failureScope,
              window_months: failureMonths,
            },
          });
        } catch (error) {
          marketPublishFailed = true;
          console.warn('[pbProjection] 对账失败分区记录失败：', error.message);
        }
        try {
          const remainingCount = pendingFullRebuild ? diffs.length : postRepairDiffs.length;
          await jobAlertMailer.sendAlert({
            alertKey: `dataset:${datasetScopeKey}`,
            alertType: 'data_quality',
            severity: 'warning',
            jobCode: 'system_retention',
            scopeType: 'dataset',
            scopeKey: datasetScopeKey,
            subject: `PB 投影抽样对账发现 ${remainingCount} 项未收口差异（${market}）`,
            summary: `市场 ${market} 抽样 ${sampleIds.length} 只、${months.length} 个月；初检差异 ${diffs.length} 项，`
              + (pendingFullRebuild
                ? `值差异脏月 ${valueDirtyMonths.length} 个超过单次自动修复上限 ${MAX_RECONCILE_REPAIR_MONTHS}，已标记 pending_full_rebuild，等待全量重建。`
                : `已逐月标脏重算 ${repaired} 个月${repairedMissing ? `、按证券定向补齐缺行 ${repairedMissing} 个月` : ''}，复验仍余 ${postRepairDiffs.length} 项差异。`)
              + `前 10 项：${JSON.stringify((pendingFullRebuild ? diffs : postRepairDiffs).slice(0, 10))}`,
          });
        } catch (error) {
          console.warn('[pbProjection] 对账告警记录失败：', error.message);
        }
        }
      } else {
        try {
          await publishDatasetPartition('pb_projection', market, {
            partitionKey,
            dataAsOf: partitionKey,
            status: 'published',
            isStale: false,
            rowCount: keys.size,
            diagnostics: {
              table: 'analytics.instrument_pb_monthly_summary',
              reason: 'pb_projection_reconcile_repaired',
              query_status: 'success',
              quality_status: 'passed',
              diff_count: 0,
              initial_diff_count: diffs.length,
              repaired_months: repaired,
              repaired_missing_months: repairedMissing,
              post_repair_diff_count: 0,
              pre_listing_repaired: staleListDateRepair ? staleListDateRepair.preListingUpdated : 0,
            },
          });
        } catch (error) {
          marketPublishFailed = true;
          console.warn('[pbProjection] 对账自愈分区发布失败：', error.message);
        }
      }
      if (!unresolved && !marketPublishFailed && samplingMeta && samplingMeta.rotationEndCursor != null) {
        await repository.upsertCursorValue({
          scopeKey: rotationScopeKey,
          datasetCode: String(samplingMeta.rotationEndCursor),
        });
      }
      report.markets[market] = {
        checked: keys.size,
        latestChecked: rawLatestMap.size,
        pickedChecked: rawPicked.length,
        diffCount: diffs.length,
        postRepairDiffCount: pendingFullRebuild ? diffs.length : postRepairDiffs.length,
        repairedMonths: repaired,
        repairedMissingMonths: repairedMissing,
        preListingRepaired: staleListDateRepair ? staleListDateRepair.preListingUpdated : 0,
        dirtyMonths: dirtyMonths.length,
        pendingFullRebuild,
        unresolved,
        priorFailureUnconfirmed: priorUnconfirmed,
        publishFailed: marketPublishFailed,
        sampling: samplingMeta,
        samples: diffs.slice(0, 20),
      };
      continue;
    }
    // 当日分区若原本是失败状态，先确认原失败范围真的恢复，否则不得改成 published。
    let priorUnconfirmed = false;
    const priorCheck = await checkPriorDayFailureCleared({ market, partitionKey: report.at });
    if (!priorCheck.ok) priorUnconfirmed = true;
    if (!priorUnconfirmed) {
      try {
        await publishDatasetPartition('pb_projection', market, {
          partitionKey: report.at,
          dataAsOf: report.at,
          status: 'published',
          isStale: false,
          rowCount: keys.size,
          diagnostics: {
            table: 'analytics.instrument_pb_monthly_summary',
            reason: 'pb_projection_reconcile',
            query_status: 'success',
            quality_status: 'passed',
            diff_count: 0,
            checked: keys.size,
            latest_checked: rawLatestMap.size,
          },
        });
      } catch (error) {
        marketPublishFailed = true;
        console.warn('[pbProjection] 对账通过分区发布失败：', error.message);
      }
    }
    // 历史失败分区的恢复：按原失败时的冻结对象与窗口重新复验（旧诊断缺范围时回退当周冻结样本）；
    // 必须核齐证券×月份、月汇总与每日选源/市场估值日均一致；限定范围对账不得代替全市场恢复证据。
    const recoveredPartitions = [];
    let recoveryReadFailed = false;
    if (!marketPublishFailed && !scopedIds && !priorUnconfirmed) {
      const rejectedPartitions = await repository.listRejectedPbProjectionPartitions({ market });
      for (const oldKey of rejectedPartitions) {
        let diag = null;
        let diagReadFailed = false;
        try {
          diag = await repository.readPbProjectionPartitionDiagnostics({ market, partitionKey: oldKey });
        } catch (error) {
          // 读取原诊断失败不能当成「无清单」去回退样本：保留失败状态并暂停成功水位与轮换。
          diagReadFailed = true;
          recoveryReadFailed = true;
          console.warn('[pbProjection] 历史失败分区诊断读取失败，保留原状态：', error.message);
        }
        if (diagReadFailed) continue;
        const scopeInfo = await resolveRecoveryScope({ market, diagnostics: diag, partitionKey: oldKey });
        const verify = await verifyRecoveryScope({ market, ...scopeInfo });
        if (!verify.ok) continue;
        try {
          await publishDatasetPartition('pb_projection', market, {
            partitionKey: oldKey,
            dataAsOf: report.at,
            status: 'published',
            isStale: false,
            rowCount: keys.size,
            diagnostics: {
              table: 'analytics.instrument_pb_monthly_summary',
              reason: 'pb_projection_reconcile_recovered',
              query_status: 'success',
              quality_status: 'passed',
              diff_count: 0,
              reconciled_at: report.at,
              recovery_scope_instruments: scopeInfo.scope.length,
              recovery_window_months: scopeInfo.months.length,
            },
          });
          recoveredPartitions.push(oldKey);
        } catch (error) {
          marketPublishFailed = true;
          console.warn('[pbProjection] 历史失败分区恢复发布失败：', error.message);
        }
      }
    }
    // 所有相关发布都成功后才推进抽样轮换进度（历史恢复诊断读取失败/发布失败同样不得推进）。
    if (!marketPublishFailed && !priorUnconfirmed && !recoveryReadFailed && samplingMeta && samplingMeta.rotationEndCursor != null) {
      await repository.upsertCursorValue({
        scopeKey: rotationScopeKey,
        datasetCode: String(samplingMeta.rotationEndCursor),
      });
    }
    report.markets[market] = {
      checked: keys.size,
      latestChecked: rawLatestMap.size,
      pickedChecked: rawPicked.length,
      diffCount: diffs.length,
      postRepairDiffCount: 0,
      repairedMonths: 0,
      unresolved: priorUnconfirmed || recoveryReadFailed,
      priorFailureUnconfirmed: priorUnconfirmed,
      recoveryReadFailed,
      publishFailed: marketPublishFailed,
      recoveredPartitions,
      sampling: samplingMeta,
      samples: diffs.slice(0, 20),
    };
  }
  // 有市场尚未回填、存在未收口差异或分区写入失败时不推进对账成功水位：失败/部分成功不得写成功证据。
  const uninitialized = Object.values(report.markets)
    .some(item => item && item.skipped === 'projection_not_initialized');
  const hasUnresolved = Object.values(report.markets)
    .some(item => item && item.unresolved === true);
  const publishFailed = Object.values(report.markets)
    .some(item => item && item.publishFailed === true);
  if (uninitialized || hasUnresolved || publishFailed) {
    report.lastSuccessCursorSkipped = true;
    report.reason = uninitialized ? 'projection_not_initialized'
      : (hasUnresolved ? 'unresolved_diffs' : 'partition_publish_failed');
    if (hasUnresolved || publishFailed) report.ok = false;
    if (markets.every(market => report.markets[market] && report.markets[market].skipped === 'projection_not_initialized')) {
      report.skipped = 'projection_not_initialized';
    }
    return report;
  }
  await repository.writeSyncCursor({
    scopeKey: RECONCILE_SCOPE, datasetCode: 'pb_projection',
    lastSuccessDate: report.at,
  });
  return report;
}

module.exports = {
  projectionReadEnabled,
  todayShanghai,
  weekStartMonday,
  selectStratifiedReconcileSamples,
  monthRange,
  monthsEndingAt,
  syncValuations,
  safeSyncValuations,
  syncCalendarChange,
  safeSyncCalendarChange,
  syncSuspendChange,
  safeSyncSuspendChange,
  syncInstrumentChange,
  safeSyncInstrumentChange,
  ensureInstrumentMonthlyCoverage,
  ensureRecentListedCoverage,
  safeEnsureInstrumentMonthlyCoverage,
  safeEnsureRecentListedCoverage,
  repairMissingSummaryRows,
  syncStaleListDateSummaries,
  safeSyncStaleListDateSummaries,
  fullRebuild,
  runPendingFullRebuilds,
  reconcilePbProjectionSample,
  readSourceFingerprintState,
  rememberSourceFingerprint,
  sourceFingerprintScope,
  markPendingFullRebuild,
  SOURCE_FINGERPRINT_SCOPE: SOURCE_FINGERPRINT_SCOPE_PREFIX,
  SOURCE_FINGERPRINT_SCOPE_PREFIX,
  RECONCILE_SCOPE,
  RECONCILE_ROTATION_SCOPE_PREFIX,
  RECONCILE_ALGORITHM_VERSION,
  MAX_RECONCILE_REPAIR_MONTHS,
  PENDING_SCOPE_PREFIX,
};

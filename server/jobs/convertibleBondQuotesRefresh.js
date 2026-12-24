'use strict';

// #314 & F-08：交易时段定时批量刷新上市可转债与对应正股的共享实时行情缓存（market_quote_cache）。
// 按唯一标准证券代码统计有效新报价（严禁用 Map.size 双计裸代码与标准代码，也不得把旧缓存冒充新取得）。
const { getMarketState, shanghaiDateTime } = require('../services/marketState');
const { readRealtimeQuotes, readCachedRealtimeQuotes } = require('../dataAccess/marketDatasets');
const { latestReadableTradeDate, latestTradeDate, fetchUniverseRows } = require('../services/convertibleBondListService');
const { normalizeBondCode } = require('../services/convertibleBondAnalysisCore');
const { stockMarketCode } = require('../services/convertibleBondQuotes');
const { getExternalCallStats } = require('../services/externalCallGuard');
const { MAX_BATCH_SIZE: TENCENT_MAX_BATCH_SIZE } = require('../services/tencentQuote');

const JOB_CODE = 'convertible_bond_quotes_refresh';
const BOND_QUOTE_MAX_AGE_MS = 5 * 60 * 1000;

function isWithinQuoteRefreshWindow(state, clock) {
  const hhmm = String(clock || '').slice(0, 5);
  if (!state || state.status !== 'open') return false;
  if (state.isTradingNow === true) return true;
  if (hhmm >= '11:30' && hhmm <= '11:35') return true;
  if (hhmm >= '15:00' && hhmm <= '15:05') return true;
  return false;
}

// F-08：校验报价是否属于当前交易日且符合当前交易/休市/收盘窗口时效，拒绝昨日及盘中过期报价冒充刷新成功。
function isQuoteValidForWindow(quoteMs, { nowMs, businessDate, state, clock }) {
  if (!Number.isFinite(quoteMs) || quoteMs > nowMs + 60 * 1000) return { ok: false, reason: 'future_or_invalid' };
  const quoteParts = shanghaiDateTime(new Date(quoteMs));
  if (quoteParts.businessDate !== businessDate) return { ok: false, reason: 'wrong_day' };
  const quoteClock = String(quoteParts.time || '').slice(0, 5);
  const currentClock = String(clock || '').slice(0, 5);
  if (state && state.isTradingNow === true) {
    return (nowMs - quoteMs) <= BOND_QUOTE_MAX_AGE_MS
      ? { ok: true, reason: 'realtime' }
      : { ok: false, reason: 'stale_intraday' };
  }
  if (currentClock >= '11:30' && currentClock <= '11:35') {
    return quoteClock >= '11:25'
      ? { ok: true, reason: 'lunch_last' }
      : { ok: false, reason: 'stale_lunch' };
  }
  if (currentClock >= '15:00' && currentClock <= '15:05') {
    return quoteClock >= '14:55'
      ? { ok: true, reason: 'close' }
      : { ok: false, reason: 'stale_close' };
  }
  return (nowMs - quoteMs) <= BOND_QUOTE_MAX_AGE_MS
    ? { ok: true, reason: 'fresh' }
    : { ok: false, reason: 'stale' };
}

function quoteEntryForCode(quotesMap, canonicalCode) {
  if (!quotesMap || typeof quotesMap.get !== 'function') return null;
  const bare = String(canonicalCode).split('.')[0];
  return quotesMap.get(canonicalCode) || quotesMap.get(bare) || null;
}

async function runConvertibleBondQuotesRefresh(reason = 'scheduled', context = {}, deps = {}) {
  const now = context.now ? new Date(context.now) : new Date();
  const nowMs = now.getTime();
  const getState = deps.getMarketState || getMarketState;
  const loadDate = deps.loadDate || (async () => (await latestReadableTradeDate()) || (await latestTradeDate()));
  const loadUniverse = deps.loadUniverse || fetchUniverseRows;
  const fetchQuotes = deps.readRealtimeQuotes || readRealtimeQuotes;
  const readCached = deps.readCachedRealtimeQuotes || readCachedRealtimeQuotes;
  const getCallStats = deps.getExternalCallStats || getExternalCallStats;

  const { businessDate, time } = shanghaiDateTime(now);
  const state = await getState({ market: 'CN', businessDate, time });
  if (!isWithinQuoteRefreshWindow(state, time) && context.force !== true) {
    return {
      ok: true,
      status: 'skipped',
      skipped: true,
      reason: 'non_trading_window',
      skipDatasetPublication: true,
      publishDatasetCodes: [],
      skipReason: `当前非可转债交易时段（${businessDate} ${time}），跳过盘中行情刷新`,
      externalCalls: 0,
      count: 0,
    };
  }

  const tradeDate = await loadDate();
  if (!tradeDate) {
    return {
      ok: true,
      status: 'skipped',
      skipped: true,
      reason: 'no_universe_date',
      skipDatasetPublication: true,
      publishDatasetCodes: [],
      skipReason: '暂无可转债行情基准日期，跳过盘中行情刷新',
      externalCalls: 0,
      count: 0,
    };
  }

  const universe = await loadUniverse(tradeDate);
  const codes = [...new Set(
    (universe || []).flatMap(row => [
      normalizeBondCode(row.canonical_code || row.bond_code),
      stockMarketCode(row.stock_code),
    ]).filter(Boolean)
  )];
  if (!codes.length) {
    return {
      ok: true,
      status: 'skipped',
      skipped: true,
      reason: 'empty_universe',
      skipDatasetPublication: true,
      publishDatasetCodes: [],
      skipReason: '当前无上市可转债样本',
      externalCalls: 0,
      count: 0,
    };
  }

  const beforeCached = typeof readCached === 'function'
    ? await readCached(codes).catch(() => new Map())
    : new Map();
  const callsBefore = Number((getCallStats() || {}).total || 0);
  const quotes = await fetchQuotes({ codes, businessDate, force: true });
  const callsAfter = Number((getCallStats() || {}).total || 0);
  const observedCalls = Math.max(0, callsAfter - callsBefore);
  const externalCalls = (observedCalls > 0 || !deps.readRealtimeQuotes || deps.getExternalCallStats)
    ? observedCalls
    : Math.ceil(codes.length / TENCENT_MAX_BATCH_SIZE);

  // 按唯一标准证券身份统计本次有效新报价、旧缓存回退、过期及缺失数量
  let freshCount = 0;
  let staleCacheCount = 0;
  let expiredCount = 0;
  let missingCount = 0;
  for (const code of codes) {
    const q = quoteEntryForCode(quotes, code);
    const price = q ? Number(q.price) : NaN;
    const quoteMs = q && q.quote_time ? Date.parse(q.quote_time) : NaN;
    if (!q || !Number.isFinite(price) || price <= 0 || !Number.isFinite(quoteMs) || quoteMs > nowMs + 60 * 1000) {
      missingCount += 1;
      continue;
    }
    const prev = quoteEntryForCode(beforeCached, code);
    const prevFetchedMs = prev && prev.fetched_at ? Date.parse(prev.fetched_at) : NaN;
    const qFetchedMs = q.fetched_at ? Date.parse(q.fetched_at) : NaN;
    const prevQuoteMs = prev && prev.quote_time ? Date.parse(prev.quote_time) : NaN;
    const isFromCacheOnly = q.fromCache === true
      || (Number.isFinite(prevFetchedMs) && Number.isFinite(qFetchedMs) && qFetchedMs <= prevFetchedMs
        && Number.isFinite(prevQuoteMs) && quoteMs <= prevQuoteMs);
    if (isFromCacheOnly) {
      staleCacheCount += 1;
      continue;
    }
    const freshnessCheck = isQuoteValidForWindow(quoteMs, { nowMs, businessDate, state, clock: time });
    if (!freshnessCheck.ok) {
      expiredCount += 1;
      continue;
    }
    freshCount += 1;
  }

  const ok = freshCount > 0;
  const status = freshCount === 0
    ? 'failed'
    : (freshCount < codes.length ? 'partial' : 'succeeded');
  return {
    ok,
    status,
    businessDate,
    tradeDate,
    requestedCount: codes.length,
    receivedCount: freshCount,
    staleCacheCount,
    expiredCount,
    missingCount,
    reason,
    externalCalls,
    externalSources: ['tencent'],
    dataAsOf: businessDate,
    ...(ok ? {} : { error: `未获取到任何有效新报价（请求 ${codes.length} 只，旧缓存 ${staleCacheCount} 只，过期 ${expiredCount} 只，缺失 ${missingCount} 只）` }),
  };
}

module.exports = {
  JOB_CODE,
  BOND_QUOTE_MAX_AGE_MS,
  isWithinQuoteRefreshWindow,
  isQuoteValidForWindow,
  runConvertibleBondQuotesRefresh,
};

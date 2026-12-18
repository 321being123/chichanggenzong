// 行情来源监控汇总（方案第 6 节 P2）：从已有运行证据聚合，不新建采样表。
// 口径：按来源、市场、品种分别汇总证券数、报价时间差、旧缓存/旧报价与备源接管；
// 统计不到的证据（本轮请求数、解析拒绝明细）明确标记不可用，不编造 100%。
'use strict';

const repo = require('../repositories/quoteSourceMonitorRepository');
const classifyCode = require('../../public/js/code-classify');
const { MARKET_INDICES } = require('../domain/marketIndexCatalog');

const STALE_FETCH_SECONDS = 30 * 60;
const QUOTE_AGE_SECONDS = 15 * 60;

const HK_INDEX_SYMBOLS = new Set(MARKET_INDICES.filter(item => item.market === 'HK' && item.tencentCode).map(item => item.tencentCode));
const CN_INDEX_SYMBOLS = new Set(MARKET_INDICES.filter(item => item.market === 'CN' && item.tencentCode).map(item => item.tencentCode));

function classifyVariety(row) {
  const symbol = String(row.symbol || '');
  if (HK_INDEX_SYMBOLS.has(symbol)) return 'hk_index';
  if (CN_INDEX_SYMBOLS.has(symbol)) return 'cn_index';
  if (/^hk\d{5}$/.test(symbol)) return 'hk_stock';
  const info = classifyCode(String(row.code || '')) || {};
  if (info.subtype === '可转债') return 'convertible_bond';
  if (info.subtype === 'ETF' || info.subtype === '债券基金' || info.subtype === 'LOF') return 'fund_etf';
  if (info.subtype === '股票') return 'stock';
  return 'other';
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function summarizeGroup(rows, nowMs) {
  const lags = [];
  let latestQuote = null;
  let oldestQuote = null;
  let latestFetched = null;
  let validPriceCount = 0;
  let staleFetchCount = 0;
  let agedQuoteCount = 0;
  let futureQuoteCount = 0;
  for (const row of rows) {
    const quoteMs = row.quote_time ? new Date(row.quote_time).getTime() : NaN;
    const fetchedMs = row.fetched_at ? new Date(row.fetched_at).getTime() : NaN;
    if (Number(row.price) > 0) validPriceCount += 1;
    if (Number.isFinite(quoteMs)) {
      if (latestQuote == null || quoteMs > latestQuote) latestQuote = quoteMs;
      if (oldestQuote == null || quoteMs < oldestQuote) oldestQuote = quoteMs;
      if (quoteMs > nowMs) futureQuoteCount += 1;
      if (quoteMs < nowMs - QUOTE_AGE_SECONDS * 1000) agedQuoteCount += 1;
      if (Number.isFinite(fetchedMs) && fetchedMs >= quoteMs) lags.push((fetchedMs - quoteMs) / 1000);
    }
    if (Number.isFinite(fetchedMs)) {
      if (latestFetched == null || fetchedMs > latestFetched) latestFetched = fetchedMs;
      if (fetchedMs < nowMs - STALE_FETCH_SECONDS * 1000) staleFetchCount += 1;
    }
  }
  lags.sort((a, b) => a - b);
  return {
    securities: rows.length,
    validPriceCount,
    latestQuoteTime: latestQuote == null ? null : new Date(latestQuote).toISOString(),
    oldestQuoteTime: oldestQuote == null ? null : new Date(oldestQuote).toISOString(),
    latestFetchedAt: latestFetched == null ? null : new Date(latestFetched).toISOString(),
    lagSeconds: {
      median: round1(percentile(lags, 0.5)),
      p90: round1(percentile(lags, 0.9)),
      max: round1(lags.length ? lags[lags.length - 1] : null),
    },
    staleFetchCount,
    agedQuoteCount,
    futureQuoteCount,
  };
}

async function readMarketPhases(now) {
  try {
    const states = await require('../services/marketState').getCurrentMarketStates(now);
    const markets = {};
    for (const [market, state] of Object.entries(states.markets || {})) {
      markets[market] = {
        status: state.status || 'unknown',
        sessionType: state.sessionType == null ? null : state.sessionType,
        closeTime: state.closeTime == null ? null : state.closeTime,
        isTradingNow: Boolean(state.isTradingNow),
        isAfterMarketClose: Boolean(state.isAfterMarketClose),
        closeQuoteTime: state.closeQuoteTime == null ? null : state.closeQuoteTime,
      };
    }
    return { businessDate: states.businessDate, time: states.time, markets };
  } catch (_) {
    return null;
  }
}

async function getQuoteSourceMonitor({ now = new Date() } = {}) {
  const [rows, circuits, marketPhases] = await Promise.all([
    repo.listRealtimeQuoteCacheRows(),
    repo.listOpenExternalCircuits(),
    readMarketPhases(now),
  ]);
  const nowMs = now.getTime();
  const buckets = new Map();
  for (const row of rows) {
    const source = String(row.source || 'unknown');
    const market = String(row.market || '').toLowerCase() || 'unknown';
    const variety = classifyVariety(row);
    const key = `${source}|${market}|${variety}`;
    if (!buckets.has(key)) buckets.set(key, { source, market, variety, rows: [] });
    buckets.get(key).rows.push(row);
  }
  const groups = [...buckets.values()]
    .map(bucket => ({
      source: bucket.source,
      market: bucket.market,
      variety: bucket.variety,
      takeover: bucket.source !== 'tencent',
      ...summarizeGroup(bucket.rows, nowMs),
    }))
    .sort((a, b) => (a.source.localeCompare(b.source) || a.market.localeCompare(b.market) || a.variety.localeCompare(b.variety)));

  const summary = {
    totalSecurities: rows.length,
    tencentSecurities: rows.filter(row => row.source === 'tencent').length,
    backupSecurities: rows.filter(row => row.source !== 'tencent').length,
  };

  return {
    generatedAt: new Date(nowMs).toISOString(),
    thresholds: { staleFetchSeconds: STALE_FETCH_SECONDS, quoteAgeSeconds: QUOTE_AGE_SECONDS },
    marketPhases,
    summary,
    groups,
    circuits: circuits.map(item => ({
      source: item.source,
      apiName: item.api_name,
      status: item.state,
      errorCode: item.error_code || null,
      errorType: item.error_type || null,
      detail: item.detail ? String(item.detail).slice(0, 200) : null,
      openedAt: toIso(item.opened_at),
      recoverAt: toIso(item.recover_at),
      lastSuccessAt: toIso(item.last_success_at),
      updatedAt: toIso(item.updated_at),
    })),
    unavailableMetrics: [
      { key: 'effectiveCoverage', available: false, reason: '每轮请求的去重证券数未落库（历史不可恢复），需后续采样后再计算' },
      { key: 'identityRejected', available: false, reason: '报价解析拒绝明细当前只在内存丢弃，未落库统计' },
    ],
  };
}

module.exports = {
  STALE_FETCH_SECONDS,
  QUOTE_AGE_SECONDS,
  classifyVariety,
  getQuoteSourceMonitor,
};

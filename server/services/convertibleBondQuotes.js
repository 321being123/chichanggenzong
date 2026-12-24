'use strict';

const { readCachedRealtimeQuotes, readRealtimeQuotes } = require('../dataAccess/marketDatasets');
const { canonicalizeSecurityCode } = require('./securityIdentity');
const { isoDate, normalizeBondCode } = require('./convertibleBondAnalysisCore');

const BOND_QUOTE_AUTO_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
let inFlightRefresh = null;
let lastAutoRefreshAtMs = 0;

function getBondQuoteAutoRefreshState(now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'number' ? now : Date.parse(now));
  const coolingDown = Number.isFinite(nowMs)
    && lastAutoRefreshAtMs > 0
    && (nowMs - lastAutoRefreshAtMs) < BOND_QUOTE_AUTO_REFRESH_COOLDOWN_MS;
  return {
    inFlight: Boolean(inFlightRefresh),
    lastAutoRefreshAtMs,
    coolingDown,
    cooldownMs: BOND_QUOTE_AUTO_REFRESH_COOLDOWN_MS,
  };
}

function __resetBondQuoteRefreshStateForTest() {
  inFlightRefresh = null;
  lastAutoRefreshAtMs = 0;
}

// 2026-12-24 方案 A：公开共享可转债实时行情缓存按需刷新。
// - refresh=false：纯读本地缓存（零外采）；
// - refresh=true && auto=true：5 分钟冷却 + 进程内单飞锁，避免并发打开页面重复外采；
// - refresh=true && auto=false（手动点击刷新）：复用单飞锁合并并发，不受自动冷却限制。
async function readBondQuoteSnapshot(codes, { refresh = false, auto = false, now = new Date() } = {}) {
  const uniqueCodes = [...new Set(codes.filter(Boolean))];
  const cached = await readCachedRealtimeQuotes(uniqueCodes).catch(() => new Map());
  if (!refresh || !uniqueCodes.length) return { cached, fresh: new Map(), error: null };
  const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'number' ? now : Date.parse(now));
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (inFlightRefresh) {
    try {
      const fresh = await inFlightRefresh;
      return { cached, fresh, error: null, coalesced: true };
    } catch (error) {
      return { cached, fresh: new Map(), error, coalesced: true };
    }
  }
  if (auto && lastAutoRefreshAtMs > 0 && (safeNowMs - lastAutoRefreshAtMs) < BOND_QUOTE_AUTO_REFRESH_COOLDOWN_MS) {
    return { cached, fresh: new Map(), error: null, skippedByCooldown: true };
  }
  const request = readRealtimeQuotes({ codes: uniqueCodes, force: true });
  inFlightRefresh = request;
  try {
    const fresh = await request;
    lastAutoRefreshAtMs = safeNowMs;
    return { cached, fresh, error: null };
  } catch (error) {
    return { cached, fresh: new Map(), error };
  } finally {
    if (inFlightRefresh === request) inFlightRefresh = null;
  }
}

// 日线与盘中报价比较交易时刻，行情取回时间不参与排序；严格拒绝未来报价（> now + 60s）。
function selectBondMarketQuote({ cached, fresh }, code, closeDate, options = {}) {
  if (!code) return null;
  const day = isoDate(closeDate);
  if (!day) return null;
  const nowInput = options && options.now !== undefined ? options.now : Date.now();
  const nowMs = nowInput instanceof Date ? nowInput.getTime() : (typeof nowInput === 'number' ? nowInput : Date.parse(nowInput));
  const maxAllowedQuoteMs = Number.isFinite(nowMs) ? nowMs + 60 * 1000 : Infinity;
  let newestTime = Date.parse(day + 'T15:00:00+08:00');
  let newest = null;
  for (const source of [cached, fresh]) {
    if (!source || typeof source.get !== 'function') continue;
    const quote = source.get(code);
    const quoteTime = quote && Date.parse(quote.quote_time);
    const price = quote && Number(quote.price);
    if (
      Number.isFinite(price) && price > 0
      && Number.isFinite(quoteTime)
      && quoteTime <= maxAllowedQuoteMs
      && quoteTime > newestTime
    ) {
      newestTime = quoteTime;
      newest = quote;
    }
  }
  return newest ? {
    price: Number(newest.price),
    change: newest.change == null ? null : Number(newest.change),
    quote_time: new Date(newestTime).toISOString(),
    source: newest.source_code || newest.source || 'tencent',
  } : null;
}

function stockMarketCode(code) {
  return code && canonicalizeSecurityCode(code, 'stock');
}

async function attachBondMarketQuotes(rows, closeDate, { includeStock = false, now = new Date() } = {}) {
  const inputs = rows.map(row => ({
    row,
    code: normalizeBondCode(row.ts_code || row.bond_code || row.security_code),
    stockCode: includeStock ? stockMarketCode(row.stock_code) : null,
  }));
  const quotes = await readBondQuoteSnapshot(inputs.flatMap(({ code, stockCode }) => [code, stockCode]));
  return inputs.map(({ row, code, stockCode }) => {
    const quote = selectBondMarketQuote(quotes, code, row.market_trade_date || closeDate, { now });
    const stockQuote = selectBondMarketQuote(quotes, stockCode, row.stock_trade_date || closeDate, { now });
    return quote || stockQuote ? { ...row, market_quote: quote, stock_market_quote: stockQuote } : row;
  });
}

module.exports = {
  BOND_QUOTE_AUTO_REFRESH_COOLDOWN_MS,
  getBondQuoteAutoRefreshState,
  __resetBondQuoteRefreshStateForTest,
  readBondQuoteSnapshot,
  selectBondMarketQuote,
  stockMarketCode,
  attachBondMarketQuotes,
};

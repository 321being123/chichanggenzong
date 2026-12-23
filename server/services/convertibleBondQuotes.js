'use strict';

const { readCachedRealtimeQuotes, readRealtimeQuotes } = require('../dataAccess/marketDatasets');
const { canonicalizeSecurityCode } = require('./securityIdentity');
const { isoDate, normalizeBondCode } = require('./convertibleBondAnalysisCore');

async function readBondQuoteSnapshot(codes, { refresh = false } = {}) {
  const uniqueCodes = [...new Set(codes.filter(Boolean))];
  const cached = await readCachedRealtimeQuotes(uniqueCodes).catch(() => new Map());
  if (!refresh || !uniqueCodes.length) return { cached, fresh: new Map(), error: null };
  try {
    const fresh = await readRealtimeQuotes({ codes: uniqueCodes, force: true });
    return { cached, fresh, error: null };
  } catch (error) {
    return { cached, fresh: new Map(), error };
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

module.exports = { readBondQuoteSnapshot, selectBondMarketQuote, stockMarketCode, attachBondMarketQuotes };

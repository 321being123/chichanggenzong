const https = require('https');
const { loadCache, saveCache } = require('../repositories/tencentQuoteCacheRepository');
const { withExternalCallGuard } = require('./externalCallGuard');
const classifyCode = require('../../public/js/code-classify');
const { withQuoteFreshness } = require('../domain/quoteFreshness');
const {
  resolveCanonicalCode,
  resolveInstrument,
  resolveProviderCode,
  ensureInstrumentIdentity,
} = require('./securityIdentity');

const SOURCE = 'tencent';
const DEFAULT_TTL_MS = 60 * 1000;
const MAX_BATCH_SIZE = 80;

function normalizeCode(rawCode) {
  return String(rawCode || '').trim().toUpperCase()
    .replace(/\.(SH|SZ|BJ|HK)$/i, '')
    .replace(/^(SH|SZ|BJ|HK)/i, '');
}

function describeTencentCode(rawCode) {
  const original = String(rawCode || '').trim().toUpperCase();
  const code = normalizeCode(original);
  if (!code) return null;
  const explicit = ((original.match(/^(SH|SZ|BJ|HK)/i) || original.match(/\.(SH|SZ|BJ|HK)$/i)) || [])[1];
  let market = explicit ? explicit.toLowerCase() : '';
  if (!market && /^\d{5}$/.test(code)) market = 'hk';
  if (!market && /^\d{6}$/.test(code)) {
    const info = classifyCode(code);
    market = info && info.market === 'kcb' ? 'sh' : (info && info.market) || '';
  }
  if (!['sh', 'sz', 'bj', 'hk'].includes(market)) return null;
  // 港股字母指数（HSI/HSCEI/HSTECH）不是五码规则的数字证券，不能 padStart 成 00HSI。
  const normalized = market === 'hk'
    ? (/^\d+$/.test(code) ? code.padStart(5, '0') : code.toUpperCase())
    : code.padStart(6, '0');
  return { code: normalized, market, symbol: market + normalized };
}

function isConvertibleBondCode(rawCode) {
  const code = normalizeCode(rawCode);
  return /^\d{6}$/.test(code) && /^(110|111|113|118|123|127|128)/.test(code);
}

function isFundEtfCode(rawCode) {
  return classifyCode.isFundEtfCode(normalizeCode(rawCode));
}

function quoteLookupKeys(item) {
  if (!item || !item.code || !item.market) return [];
  return [item.code, `${item.code}.${item.market.toUpperCase()}`];
}

function parseQuoteTime(value) {
  const text = String(value || '');
  if (/^\d{14}$/.test(text)) {
    return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(8, 10)}:${text.slice(10, 12)}:${text.slice(12, 14)}+08:00`;
  }
  const hk = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  return hk ? `${hk[1]}-${hk[2]}-${hk[3]}T${hk[4]}:${hk[5]}:${hk[6]}+08:00` : null;
}

const isHkStock = symbol => /^hk\d{5}$/.test(symbol);
// 仅这三个港股指数使用实时前缀 r_hk 与备源；其他港股字母代码不因本规则改变来源。
const HK_INDEX_QUOTE_SYMBOLS = new Set(['hkHSI', 'hkHSCEI', 'hkHSTECH']);
const isHkIndexSymbol = symbol => HK_INDEX_QUOTE_SYMBOLS.has(String(symbol || ''));
const isHkRealtimeSymbol = symbol => isHkStock(symbol) || isHkIndexSymbol(symbol);

function normalizeTencentSymbol(rawSymbol) {
  const s = String(rawSymbol || '').trim();
  const stripped = /^r_/i.test(s) ? s.slice(2) : s;
  const hkAlpha = stripped.match(/^hk([a-zA-Z]+)$/i);
  if (hkAlpha) return 'hk' + hkAlpha[1].toUpperCase();
  if (/^r_hk\d{5}$/i.test(s)) return s.slice(2).toLowerCase();
  return stripped.toLowerCase();
}

const INDEX_QUOTE_DESCRIPTORS = new Map([
  ['SH000001', { code: '000001', market: 'sh', symbol: 'sh000001' }],
  ['000001.SH', { code: '000001', market: 'sh', symbol: 'sh000001' }],
  ['SH000985', { code: '000985', market: 'sh', symbol: 'sh000985' }],
  ['000985.CSI', { code: '000985', market: 'sh', symbol: 'sh000985' }],
  ['SZ399001', { code: '399001', market: 'sz', symbol: 'sz399001' }],
  ['399001.SZ', { code: '399001', market: 'sz', symbol: 'sz399001' }],
  ['SH000300', { code: '000300', market: 'sh', symbol: 'sh000300' }],
  ['000300.SH', { code: '000300', market: 'sh', symbol: 'sh000300' }],
  ['SZ399006', { code: '399006', market: 'sz', symbol: 'sz399006' }],
  ['399006.SZ', { code: '399006', market: 'sz', symbol: 'sz399006' }],
  ['SH000688', { code: '000688', market: 'sh', symbol: 'sh000688' }],
  ['000688.SH', { code: '000688', market: 'sh', symbol: 'sh000688' }],
  ['BJ899050', { code: '899050', market: 'bj', symbol: 'bj899050' }],
  ['899050.BJ', { code: '899050', market: 'bj', symbol: 'bj899050' }],
  ['HKHSI', { code: 'HSI', market: 'hk', symbol: 'hkHSI' }],
  ['HSI', { code: 'HSI', market: 'hk', symbol: 'hkHSI' }],
  ['HKHSCEI', { code: 'HSCEI', market: 'hk', symbol: 'hkHSCEI' }],
  ['HSCEI', { code: 'HSCEI', market: 'hk', symbol: 'hkHSCEI' }],
  ['HKHSTECH', { code: 'HSTECH', market: 'hk', symbol: 'hkHSTECH' }],
  ['HSTECH', { code: 'HSTECH', market: 'hk', symbol: 'hkHSTECH' }],
]);

// 常见指数 7 个境内指数的实时代码白名单（与常见指数目录一致）。
const CN_INDEX_QUOTE_SYMBOLS = new Set([...INDEX_QUOTE_DESCRIPTORS.values()]
  .filter(item => ['sh', 'sz', 'bj'].includes(item.market))
  .map(item => item.symbol));

// 备源准入：A 股个股（沪深北/科创板/创业板）、常见境内指数、可转债及场内基金（ETF/LOF/REITs）。
// 转债与基金已三源实测：价格单位与精度一致，停牌转债的新浪零值由正价过滤拒绝；信用债等未准入品种不改来源。
function isCnFallbackSymbol(symbol) {
  if (CN_INDEX_QUOTE_SYMBOLS.has(symbol)) return true;
  const match = /^(sh|sz|bj)(\d{6})$/.exec(String(symbol || ''));
  if (!match) return false;
  const info = classifyCode(match[2]) || {};
  const classifiedMarket = info.market === 'kcb' ? 'sh' : info.market;
  if (classifiedMarket !== match[1]) return false;
  return info.subtype === '股票' || info.subtype === '可转债' || info.subtype === 'ETF';
}
function isFallbackSymbol(symbol) {
  return isHkRealtimeSymbol(symbol) || isCnFallbackSymbol(symbol);
}

const _inflightBatches = new Map();

function parseTencentQuoteText(text) {
  const quotes = new Map();
  const regex = /v_([^=]+)="([^"]*)"/g;
  let match;
  while ((match = regex.exec(String(text || '')))) {
    const symbol = normalizeTencentSymbol(match[1]);
    const parts = match[2].split('~');
    const price = Number(parts[3]);
    if (!Number.isFinite(price) || price <= 0) continue;
    const quote_time = parseQuoteTime(parts[30]);
    // 报价时刻必须可解析且不来自未来；代码还须与返回行真实代码一致，拒绝错码行。
    const quoteTimeMs = Date.parse(quote_time || '');
    if (!Number.isFinite(quoteTimeMs) || quoteTimeMs > Date.now()) continue;
    const matchedCode = /^(sh|sz|bj|hk)\d+$/i.test(symbol) || /^hk[a-zA-Z]+$/.test(symbol);
    if (matchedCode && String(parts[2] || '').toUpperCase() !== symbol.slice(2).toUpperCase()) continue;
    if (isHkRealtimeSymbol(symbol)) {
      if (quotes.has(symbol) && Date.parse(quotes.get(symbol).quote_time) >= Date.parse(quote_time)) continue;
    }
    const prevClose = parts[4] === '' || parts[4] == null ? null : Number(parts[4]);
    const change = parts[32] === '' || parts[32] == null ? null : Number(parts[32]);
    const described = describeTencentCode(symbol);
    quotes.set(symbol, {
      symbol,
      code: described ? described.code : (parts[2] || symbol.replace(/^[a-z]+/i, '')),
      market: described ? described.market : symbol.slice(0, 2).toLowerCase(),
      name: parts[1] || '',
      price,
      prev_close: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
      change: Number.isFinite(change) ? change : null,
      quote_time,
      source: SOURCE,
    });
  }
  return quotes;
}

function requestText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: 6000,
      headers: { Referer: 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0' },
    }, (resp) => {
      const chunks = [];
      resp.on('data', chunk => chunks.push(chunk));
      resp.on('end', () => {
        if (resp.statusCode === 429 || resp.statusCode >= 500) {
          const error = new Error(`Tencent HTTP ${resp.statusCode}`);
          error.code = resp.statusCode === 429 ? 'RATE_LIMIT' : 'UPSTREAM_5XX';
          error.errorType = resp.statusCode === 429 ? 'rate_limit' : 'network';
          error.source = SOURCE;
          return reject(error);
        }
        const buffer = Buffer.concat(chunks);
        try { resolve(new TextDecoder('gbk').decode(buffer)); }
        catch (_) { resolve(buffer.toString('utf8')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Tencent quote timeout')); });
  });
}

async function resolveTencentDescriptor(rawCode) {
  const original = String(rawCode || '').trim().toUpperCase();
  if (!original) return null;
  // 常见指数（含港股字母指数与中证/北证指数）直接命中实测核验的腾讯代码映射。
  if (INDEX_QUOTE_DESCRIPTORS.has(original)) return INDEX_QUOTE_DESCRIPTORS.get(original);

  try {
    let symbol = null;
    const sourceInstrument = /^(SH|SZ|BJ|HK)\d{5,6}$/i.test(original)
      ? await resolveInstrument({ sourceCode: SOURCE, identifierType: 'quote_symbol', identifierValue: original })
      : null;
    if (sourceInstrument) {
      symbol = await resolveProviderCode({ instrumentId: sourceInstrument.instrument_id, sourceCode: SOURCE, identifierType: 'quote_symbol' });
    } else {
      const assetClass = isConvertibleBondCode(original) ? 'convertible_bond' : (isFundEtfCode(original) ? 'fund' : 'stock');
      const canonical = await resolveCanonicalCode(original, assetClass);
      if (canonical) symbol = await resolveProviderCode({ canonicalCode: canonical, sourceCode: SOURCE, identifierType: 'quote_symbol' });
      // 港股 IPO 新发现代码可能尚未完成 provider identifier 回填；
      // 港股代码格式本身已能唯一确定腾讯 hk#####，允许本次先取行情并由缓存沉淀名称。
      if (!symbol && canonical && /\.HK$/i.test(canonical)) {
        symbol = describeTencentCode(canonical)?.symbol || null;
      }
    }
    // 历史持仓可能早于统一证券主档迁移，基金/ETF 因不在 stock_basic 中尤其常见。
    // 先由统一身份写入口补齐最小主档和腾讯映射，再继续走同一映射读取链路。
    if (!symbol && isFundEtfCode(original)) {
      const canonical = await resolveCanonicalCode(original, 'fund');
      if (canonical) {
        try {
          const fallbackDescriptor = describeTencentCode(canonical);
          await ensureInstrumentIdentity({
            canonicalCode: canonical,
            assetClass: 'fund',
            market: 'CN',
            exchangeCode: canonical.endsWith('.SH') ? 'SSE' : 'SZSE',
            currencyCode: 'CNY',
            rawData: { identity_backfill: 'tencent_quote_fund_etf' },
            companyName: '',
            // 基金不在 Tushare stock_basic 中，补主档时只写已验证的腾讯映射，
            // 避免把基金代码伪装成 Tushare 股票代码供其他链路误用。
            identifiers: fallbackDescriptor ? [[SOURCE, 'quote_symbol', fallbackDescriptor.symbol]] : [],
          });
          symbol = await resolveProviderCode({ canonicalCode: canonical, sourceCode: SOURCE, identifierType: 'quote_symbol' });
        } catch (_) {}
        // 数据库暂不可用时仍允许本次行情直连腾讯；成功值会按正常路径进入缓存。
        if (!symbol) symbol = describeTencentCode(canonical)?.symbol || null;
      }
    }
    if (!symbol) return null;
    if (String(symbol).toLowerCase() === 'hkHSI'.toLowerCase()) return { code: 'HSI', market: 'hk', symbol: 'hkHSI' };
    return describeTencentCode(symbol);
  } catch (_) {
    return null;
  }
}

async function fetchTencentQuotes(rawCodes, options = {}) {
  const resolved = await Promise.all((rawCodes || []).map(resolveTencentDescriptor));
  const descriptors = Array.from(new Map(resolved.filter(Boolean).map(item => [item.symbol, item])).values());
  if (!descriptors.length) return new Map();
  const symbols = descriptors.map(item => item.symbol);
  const fallbackPolicy = options.hkPolicy;
  const fallback = symbols.some(isFallbackSymbol) && fallbackPolicy;
  const cached = await loadCache(symbols, fallback ? fallbackPolicy.sources : undefined);
  const ttlMs = Math.max(1000, Number(options.ttlMs || process.env.TENCENT_QUOTE_TTL_MS) || DEFAULT_TTL_MS);
  const force = options.force === true;
  // cacheOnly：只读已落库的最后成功报价，零外采（休市时页面展示最近收盘用）。
  const cacheOnly = options.cacheOnly === true;
  const now = Date.now();
  const staleSymbols = cacheOnly ? [] : force ? symbols : symbols.filter(symbol => {
    const row = cached.get(symbol);
    return !row || !row.fetched_at || now - new Date(row.fetched_at).getTime() >= ttlMs;
  });
  const fresh = new Map(cached);

  // r_ 用于港股个股与三个白名单港股指数。业务日任务同时核对普通腾讯报价，缓存仍按同一 symbol 保存。
  const dual = options.businessDate && staleSymbols.some(isHkStock);
  const limit = dual ? MAX_BATCH_SIZE / 2 : MAX_BATCH_SIZE;
  for (let start = 0; start < staleSymbols.length; start += limit) {
    const batch = staleSymbols.slice(start, start + limit);
    const wire = batch.flatMap(s => {
      if (isHkIndexSymbol(s)) return ['r_' + s];
      if (!isHkStock(s)) return [s];
      return dual ? ['r_' + s, s] : ['r_' + s];
    });
    const flightKey = (force ? 'F:' : 'N:') + [...wire].sort().join(',');
    let received = new Map();
    let blocked;
    try {
      let reqPromise = _inflightBatches.get(flightKey);
      if (!reqPromise) {
        reqPromise = (async () => {
          const text = await withExternalCallGuard(
            SOURCE,
            `quote:${wire.join(',')}`,
            options.businessDate || process.env.JOB_BUSINESS_DATE,
            () => requestText('https://qt.gtimg.cn/q=' + wire.join(','))
          );
          const received = parseTencentQuoteText(text);
          for (const symbol of received.keys()) if (!batch.includes(symbol)) received.delete(symbol);
          await saveCache(received);
          return received;
        })().finally(() => {
          _inflightBatches.delete(flightKey);
        });
        _inflightBatches.set(flightKey, reqPromise);
      }
      received = await reqPromise;
    } catch (error) {
      if (['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'CIRCUIT_OPEN', 'DATASET_LOCKED'].includes(error?.code)) blocked = error;
      if (['CANCELLED', 'DEADLINE_EXCEEDED', 'JOB_BUDGET_EXCEEDED'].includes(error?.code)) throw error;
      // 使用数据库中的最后成功值；没有缓存的代码由调用方判定为失败。
    }
    const fallbackBatch = fallback ? batch.filter(isFallbackSymbol) : [];
    if (blocked && !fallbackBatch.length) throw blocked;
    const merge = rows => rows.forEach((quote, symbol) => {
      const previousTime = new Date(fresh.get(symbol)?.quote_time).getTime();
      if (!Number.isFinite(previousTime) || Date.parse(quote.quote_time) >= previousTime) fresh.set(symbol, quote);
    });
    merge(received);
    if (fallbackBatch.length) {
      await fallbackPolicy.fill({ symbols: fallbackBatch, received, fresh, merge, force });
      if (blocked && fallbackBatch.every(s => !fresh.has(s))) throw blocked;
    }
  }

  const result = new Map();
  const codeCount = new Map();
  for (const item of descriptors) codeCount.set(item.code, (codeCount.get(item.code) || 0) + 1);
  descriptors.forEach(item => {
    const rawQuote = fresh.get(item.symbol) || fresh.get(item.symbol.toLowerCase());
    if (rawQuote && rawQuote.price > 0) {
      // 统一标注报价日期与今日涨跌：报价日期不是参照业务日（默认今天）时 todayChange 为 null。
      const quote = withQuoteFreshness(rawQuote, options.businessDate);
      const keys = quoteLookupKeys(item);
      // 同一裸代码命中多个市场/身份（如 000001.SZ 与 000001.SH）时只保留标准键，
      // 禁止裸代码键按写入先后归属其中一只证券。
      (codeCount.get(item.code) > 1 ? keys.slice(1) : keys).forEach(key => result.set(key, quote));
    }
  });
  return result;
}

// 港股日 K 线（腾讯 web.ifzq），供港股日线覆盖补齐使用。
function requestTencentHkKline(symbol, startDate, endDate) {
  const code = String(symbol || '').replace(/\.HK$/i, '').padStart(5, '0');
  const url = `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${encodeURIComponent(`hk${code},day,${startDate},${endDate},500`)}`;
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      timeout: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode !== 200) {
          const error = new Error(`Tencent HK K 线 HTTP ${response.statusCode}`);
          error.code = response.statusCode === 429 ? 'RATE_LIMIT' : 'UPSTREAM_ERROR';
          return reject(error);
        }
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (payload.code !== 0) throw new Error(payload.msg || 'Tencent HK K 线返回错误');
          resolve(payload);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Tencent HK K 线请求超时')));
    request.on('error', reject);
  });
}

module.exports = {
  normalizeCode,
  describeTencentCode,
  isConvertibleBondCode,
  isFundEtfCode,
  parseQuoteTime,
  parseTencentQuoteText,
  quoteLookupKeys,
  fetchTencentQuotes,
  requestTencentHkKline,
};

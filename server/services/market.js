// ===================== 行情服务层（原 server.js 中的行情代理逻辑集中于此） =====================
const { pool } = require('../db/connection');
const CoreDate = require('../../public/shared/core-date.js');
const { tushareQuery } = require('./tushare');
const { isCnTradingDate, getMarketState, shanghaiDateTime } = require('./marketState');
const repository = require('../repositories/marketRepository.js');
const {
  isConvertibleBondCode,
  normalizeCode,
} = require('./tencentQuote');
// 实时报价属于「行情数据集」：经数据层中立入口取，缓存与来源策略在数据层内决定。
// 这里只保留行情门面的业务导出（按代码取价、批量报价、日期校验等）。
function fetchQuotes(codes, options = {}) {
  return require('../dataAccess/marketDatasets').readRealtimeQuotes({ codes, options });
}
const { canonicalizeSecurityCode } = require('./securityIdentity');

function readCachedBondQuotes(codes) {
  const canonical = codes.map(code => canonicalizeSecurityCode(code, 'convertible_bond'));
  return require('../dataAccess/marketDatasets').readCachedRealtimeQuotes(canonical);
}
const classifyCode = require('../../public/js/code-classify');
const { todayChangeOf } = require('../domain/quoteFreshness');

// 通用 HTTPS GET（支持 gbk 解码）：网络请求统一走 marketHttpSource 适配器。
const { httpsGet } = require('./marketHttpSource');
const { loadInstrumentCache, saveInstrumentCache } = require('../repositories/marketRepository.js');

// ===================== Tushare 数据层（A股优先数据源） =====================
// 港股实时 / 恒生指数 / 汇率：Tushare 2000积分无权限，仍走腾讯。
// 响应格式化与日期归一放在 services/tushareFormat（零 I/O 的底层工具），这里只转出，
// 避免数据层为了拿这几个纯函数而反向依赖行情服务（曾因此挡住行情门面的收口）。
const tushareFormat = require('./tushareFormat');
const { tsRows, tsDateStr, normDate, parseStrictFiniteNumber, parseStrictPositiveNumber, strictYmd } = tushareFormat;

// 行情时间统一换算为北京时间日期，供收盘价落库前做事实日期校验。
function quoteDateCN(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function validateDailyPriceBatch(dateStr, prices) {
  const date = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '收盘价日期格式错误' };
  const candidates = (prices || []).filter(item => item && item.code);
  const marketByCode = new Map(candidates.map(item => {
    const code = String(item.code).trim().toUpperCase();
    const info = classifyCode(code, item.name) || {};
    return [code, info.isHK || info.market === 'hk' || String(item.quote_currency || '').toUpperCase() === 'HKD' ? 'HK' : 'CN'];
  }));
  const invalidCodes = candidates.filter(item => quoteDateCN(item && item.quote_time) !== date)
    .map(item => String(item.code || '')).filter(Boolean);
  const hkCodes = [...marketByCode.entries()].filter(([, market]) => market === 'HK').map(([code]) => code);
  if (hkCodes.length) {
    const hkState = await getMarketState({ market: 'HK', businessDate: date, time: '12:00' });
    if (hkState.status !== 'open') invalidCodes.push(...hkCodes);
  }
  const cnCodes = [...marketByCode.entries()].filter(([, market]) => market === 'CN').map(([code]) => code);
  if (cnCodes.length && !isCnTradingDate(date)) invalidCodes.push(...cnCodes);
  const uniqueInvalidCodes = [...new Set(invalidCodes)];
  if (uniqueInvalidCodes.length) {
    return { ok: false, error: '收盘价日期与证券所属市场的交易日或行情时间不一致', invalidCodes: uniqueInvalidCodes };
  }
  return { ok: true, date };
}

function normalizeDailyQuoteRow(row, expectedTradeDate = null) {
  const rawDate = row && row.trade_date != null ? row.trade_date : null;
  const rowYmd = rawDate !== null
    ? strictYmd(rawDate)
    : (row && row.quote_time ? strictYmd(row.quote_time, { allowIsoTimestamp: true }) : null);
  const expectedYmd = expectedTradeDate ? strictYmd(expectedTradeDate) : null;
  // F-05：拒绝缺失日期、非法日期及与目标交易日不符的行进入内存与缓存。
  if (rawDate !== null && !rowYmd) {
    return { close: null, pre_close: null, pct_chg: null, quote_time: null };
  }
  if (expectedYmd && (!rowYmd || rowYmd !== expectedYmd)) {
    return { close: null, pre_close: null, pct_chg: null, quote_time: null };
  }
  const rawClose = row && row.close != null ? row.close : (row && row.price != null ? row.price : null);
  const close = parseStrictPositiveNumber(rawClose);
  const rawPct = row && row.pct_chg != null ? row.pct_chg : (row && row.change_pct != null ? row.change_pct : null);
  const pctChg = close !== null ? parseStrictFiniteNumber(rawPct) : null;
  let preClose = close !== null && row && row.pre_close != null ? parseStrictPositiveNumber(row.pre_close) : null;
  if (preClose === null && close !== null && pctChg !== null && pctChg !== -100) {
    const derived = close / (1 + pctChg / 100);
    preClose = Number.isFinite(derived) && derived > 0 ? derived : null;
  }
  return {
    close,
    pre_close: preClose,
    pct_chg: pctChg,
    quote_time: close !== null ? (row && row.quote_time ? row.quote_time : tushareTradeTime(rowYmd)) : null,
  };
}

/* loadInstrumentCache 已迁入 server/repositories/marketRepository.js */

/* saveInstrumentCache 已迁入 server/repositories/marketRepository.js */

const DAILY_CACHE_TTL_MS = 12 * 3600 * 1000;

// F-05：按证券逐条核验缓存新鲜度与交易日期，严禁用整集合最新 fetched_at 让历史脏缓存（如 2018-01-02）死灰复燃。
async function loadDailyCache(expectedTradeDate = null) {
  try {
    const { rows } = await repository.select_market_quote_cache();
    const nowMs = Date.now();
    const expectedYmd = expectedTradeDate ? strictYmd(expectedTradeDate) : null;
    const map = new Map();
    let newest = 0;
    for (const row of rows || []) {
      if (!row || !row.ts_code) continue;
      const fetchedAtMs = new Date(row.fetched_at).getTime() || 0;
      if (!fetchedAtMs || nowMs - fetchedAtMs >= DAILY_CACHE_TTL_MS) continue;
      const normalized = normalizeDailyQuoteRow(row, expectedYmd);
      if (normalized.close === null) continue;
      map.set(row.ts_code, normalized);
      if (fetchedAtMs > newest) newest = fetchedAtMs;
    }
    return { map, newest };
  } catch (_) {
    return { map: new Map(), newest: 0 };
  }
}

function tushareTradeTime(tradeDate) {
  const ymd = strictYmd(tradeDate);
  if (!ymd) return null;
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T15:00:00+08:00`;
}

async function saveDailyCache(rows, expectedTradeDate = null) {
  try {
    const expectedYmd = expectedTradeDate ? strictYmd(expectedTradeDate) : null;
    const validRows = (rows || []).reduce((acc, row) => {
      if (!row || !row.ts_code) return acc;
      const rowYmd = strictYmd(row.trade_date);
      if (!rowYmd || (expectedYmd && rowYmd !== expectedYmd)) return acc;
      const close = parseStrictPositiveNumber(row.close);
      if (close === null) return acc;
      const pctChg = parseStrictFiniteNumber(row.pct_chg);
      acc.push({ ...row, trade_date: rowYmd, close, pct_chg: pctChg, quote_time: tushareTradeTime(rowYmd) });
      return acc;
    }, []);
    if (!validRows.length) return;
    await repository.saveDailyQuoteCache(validRows);
  } catch (_) {}
}

// 任意代码 → Tushare ts_code（A股/港股/可转债/ETF/REITs）
function toTsCode(code) {
  const c = (code || '').trim().toUpperCase().replace(/\s/g, '');
  if (!c) return c;
  const assetClass = isConvertibleBondCode(c) ? 'convertible_bond' : 'stock';
  return canonicalizeSecurityCode(c, assetClass) || c;
}

// ============ 行情缓存 single-flight（P1-4）============
// 冷缓存并发时，多个请求会各自打穿上游 Tushare（刷新期间 map 仍为空）。
// 用 single-flight：同一刷新期间所有调用复用同一个 Promise；上游失败设短时负缓存，
// 避免失败风暴反复打穿。state 结构：{ map, ts, inflight, failedAt }
const NEG_TTL_MS = 60 * 1000; // 失败负缓存：1 分钟内不再重试
function withSingleFlight(state, ttlMs, loader) {
  const now = Date.now();
  // 命中有效缓存
  if (state.map && state.map.size && now - state.ts < ttlMs) return Promise.resolve(state.map);
  // 短时负缓存：上次刷新失败未久，直接复用空结果，避免重复打穿上游
  if (state.failedAt && now - state.failedAt < NEG_TTL_MS) return Promise.resolve(state.map || new Map());
  // 已有在途刷新：复用同一 Promise（single-flight 核心）
  if (state.inflight) return state.inflight;
  state.inflight = (async () => {
    try {
      const map = await loader();
      state.map = map;
      state.ts = Date.now();
      state.failedAt = 0;
      return map;
    } catch (e) {
      state.failedAt = Date.now();
      if (e && ['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'CIRCUIT_OPEN', 'DATASET_LOCKED', 'AUTH_ERROR', 'PERMISSION_DENIED', 'INVALID_PARAMETER'].includes(e.code)) throw e;
      return state.map || new Map();
    } finally {
      state.inflight = null;
    }
  })();
  return state.inflight;
}

// 缓存：全市场名称 ts_code→name（加载一次后长期有效）
let TS_NAMES = { map: null, ts: 0, inflight: null, failedAt: 0 };
function ensureTsNames() {
  return withSingleFlight(TS_NAMES, 30 * 24 * 3600 * 1000, async () => {
    const cached = await loadInstrumentCache();
    if (cached.map.size && Date.now() - cached.newest < 30 * 24 * 3600 * 1000) return cached.map;
    const d = await require('../dataAccess/marketDatasets').readSecurityMaster({ listStatuses: ['L'], fields: 'ts_code,name' });
    const rows = tsRows(d);
    if (!rows.length) return cached.map;
    const m = new Map();
    rows.forEach(r => { if (r.ts_code) m.set(r.ts_code, r.name); });
    await saveInstrumentCache(rows);
    return m;
  });
}

// 缓存：日线（每日批量一次，按证券逐条校验交易日期与新鲜度）ts_code→{close,pre_close,pct_chg}
let TS_DAILY = { map: null, ts: 0, day: null, inflight: null, failedAt: 0 };
function ensureTsDaily() {
  const td = tsDateStr(new Date());
  if (TS_DAILY.day && TS_DAILY.day !== td) {
    TS_DAILY = { map: null, ts: 0, day: td, inflight: null, failedAt: 0 };
  }
  return withSingleFlight(TS_DAILY, DAILY_CACHE_TTL_MS, async () => {
    const cached = await loadDailyCache(td);
    TS_DAILY.day = td;
    if (cached.map.size) return cached.map;
    const rows = await require('../dataAccess/marketDatasets')
      .readStockDailyByDate({ tradeDate: td, fields: 'ts_code,trade_date,close,pre_close,pct_chg' });
    if (!rows.length) return cached.map;
    const map = new Map();
    rows.forEach(r => {
      if (!r || !r.ts_code) return;
      const normalized = normalizeDailyQuoteRow(r, td);
      if (normalized.close !== null) map.set(r.ts_code, normalized);
    });
    await saveDailyCache(rows, td);
    return map;
  });
}

// 备用：分钟级实时价（60秒）ts_code→close；页面批量行情统一走腾讯，避免触发 rt_min 频率限制。
// 仅供需要分钟数据的专项任务调用，不作为普通页面行情入口。
let TS_RT = { map: null, ts: 0, inflight: null, failedAt: 0 };
function ensureTsRealtime(codes) {
  return withSingleFlight(TS_RT, 60000, async () => {
    const aShare = [...new Set((codes || []).map(toTsCode))]
      .filter(c => c.endsWith('.SH') || c.endsWith('.SZ') || c.endsWith('.BJ'));
    if (!aShare.length) return TS_RT.map || new Map();
    // 分钟线属于「行情数据集」：只向数据层要，来源与请求形状由数据层负责。
    return require('../dataAccess/marketDatasets').readMinuteQuotes({ codes: aShare, freq: '1MIN' });
  });
}

function pickMatchedQuote(quotes, rawCode, tsCode) {
  if (!quotes || typeof quotes.get !== 'function') return null;
  const exact = quotes.get(tsCode);
  if (exact) return exact;
  const expectedMarket = /\.(SH|SZ|BJ|HK)$/i.test(String(tsCode || ''))
    ? String(tsCode).split('.').pop().toLowerCase()
    : '';
  const fallback = quotes.get(rawCode) || quotes.get(normalizeCode(rawCode));
  if (!fallback) return null;
  if (expectedMarket && fallback.market && String(fallback.market).toLowerCase() !== expectedMarket) {
    return null;
  }
  return fallback;
}

function hasValidPositivePrice(value) {
  return parseStrictPositiveNumber(value) !== null;
}

function hasValidQuotePrice(quote) {
  return Boolean(quote && hasValidPositivePrice(quote.price));
}

// 可复用的行情查询函数（单只：A股优先腾讯实时，缺价统一回退Tushare日线，港股/转债/基金走实时/缓存）
async function fetchQuoteByCode(code, options = {}) {
  const c = code.trim().toUpperCase().replace(/\s/g, '');
  if (!c) return null;
  if (c === '404002') return { price: null, name: '搜特退债', code: c, change: null };

  const tsCode = toTsCode(c);
  if (tsCode.endsWith('.HK') || isConvertibleBondCode(c) || classifyCode.isFundEtfCode(c)) {
    try {
      const quotes = await (isConvertibleBondCode(c) ? readCachedBondQuotes([c]) : fetchQuotes([c]));
      const quote = pickMatchedQuote(quotes, c, tsCode);
      if (!quote) return null;
      const validPrice = hasValidQuotePrice(quote);
      return {
        price: validPrice ? Number(quote.price) : null,
        name: quote.name || normalizeCode(c),
        code: normalizeCode(c),
        change: validPrice ? todayChangeOf(quote) : null,
        quote_time: validPrice ? quote.quote_time : null,
        source: validPrice ? quote.source : null,
      };
    } catch (_) {
      return null;
    }
  }

  // A股实时价格和涨跌幅必须来自同一条腾讯行情，避免用盘中价搭配旧日线 pre_close 算错方向。
  let liveQuote = null;
  try {
    const liveQuotes = await fetchQuotes([c]);
    liveQuote = pickMatchedQuote(liveQuotes, c, tsCode);
  } catch (_) {
    // 腾讯限流、熔断或临时网络失败时继续走 Tushare 日线回退。
  }
  if (hasValidQuotePrice(liveQuote)) {
    return { price: Number(liveQuote.price), name: liveQuote.name || c, code: normalizeCode(c), change: todayChangeOf(liveQuote), quote_time: liveQuote.quote_time, source: liveQuote.source };
  }

  const caller = String(options.caller || 'market.fetchQuoteByCode').slice(0, 64);
  console.info(JSON.stringify({
    event: 'quote_fallback', caller, market: 'CN', tradeDate: todayCN(),
    missingNameCount: liveQuote && String(liveQuote.name || '').trim() ? 0 : 1,
    missingPriceCount: 1, reason: 'realtime_price_missing',
  }));
  // 腾讯临时不可用或返回空价时，保留原 Tushare 日线回退；辅助数据失败不阻断请求。
  const [names, daily] = await Promise.all([
    liveQuote && String(liveQuote.name || '').trim() ? Promise.resolve(new Map()) : ensureTsNames().catch(() => new Map()),
    ensureTsDaily().catch(() => new Map()),
  ]);
  const d = daily.get(tsCode);
  const name = (liveQuote && liveQuote.name) || names.get(tsCode) || '';
  if (d && hasValidPositivePrice(d.close)) {
    const dailyChange = d.pct_chg != null && !isNaN(d.pct_chg) ? todayChangeOf({ change: d.pct_chg, quote_time: d.quote_time }) : null;
    return { price: Number(d.close), name, code: c, change: dailyChange,
      quote_time: d.quote_time || null, source: 'tushare_daily' };
  }
  // 有名称但无价格（停牌/数据延迟）：尝试腾讯 fallback
  if (name) {
    try {
      const quotes = await fetchQuotes([c]);
      const quote = pickMatchedQuote(quotes, c, tsCode);
      if (hasValidQuotePrice(quote)) return { price: Number(quote.price), name: name || quote.name || c, code: normalizeCode(c), change: todayChangeOf(quote), quote_time: quote.quote_time, source: quote.source };
    } catch (_) {}
    // fallback 也拿不到有效正价格：仅返回名称（供前端自动填充）
    return { price: null, name, code: c, change: null, quote_time: null, source: null };
  }
  // 无数据（如新股）：fallback 腾讯实时
  try {
    const quotes = await fetchQuotes([c]);
    const quote = quotes.get(normalizeCode(c));
    if (hasValidQuotePrice(quote)) return { price: Number(quote.price), name: quote.name || c, code: normalizeCode(c), change: todayChangeOf(quote), quote_time: quote.quote_time, source: quote.source };
  } catch (_) {}
  return null;
}

// 页面统一批量行情入口：一批证券最多触发一次腾讯请求，Tushare 日线仅作普通 A 股回退。
async function fetchQuotesByCodes(codes, options = {}) {
  const requested = [...new Set((codes || []).map(c => String(c || '').trim().toUpperCase()).filter(Boolean))];
  const result = {};
  if (!requested.length) return result;
  const stockCodes = [], fundCodes = [], bondCodes = [], hkCodes = [];
  requested.forEach(c => {
    if (toTsCode(c).endsWith('.HK')) hkCodes.push(c);
    else if (isConvertibleBondCode(c)) bondCodes.push(c);
    else if (classifyCode.isFundEtfCode(c)) fundCodes.push(c);
    else stockCodes.push(c);
  });
  const liveBondCodes = options.force === true ? bondCodes : [];
  const caller = String(options.caller || 'market.fetchQuotesByCodes').slice(0, 64);
  const [tencent, cachedBonds] = await Promise.all([
    fetchQuotes(stockCodes.concat(fundCodes, liveBondCodes, hkCodes), options).catch(() => new Map()),
    readCachedBondQuotes(bondCodes).catch(() => new Map()),
  ]);
  // 优先复用实时接口返回的名称与价格；仅在存在缺失时才经统一 single-flight 补充 Tushare 主档/日线，
  // 避免正常行情刷新无谓触发额外外部调用。
  const missingNameStocks = stockCodes.filter(c => {
    const q = pickMatchedQuote(tencent, c, toTsCode(c));
    return !q || !String(q.name || '').trim();
  });
  const missingPriceStocks = stockCodes.filter(c => {
    const q = pickMatchedQuote(tencent, c, toTsCode(c));
    return !hasValidQuotePrice(q);
  });
  const today = todayCN();
  if (missingNameStocks.length || missingPriceStocks.length) {
    console.info(JSON.stringify({
      event: 'quote_fallback',
      caller,
      market: 'CN',
      tradeDate: today,
      missingNameCount: missingNameStocks.length,
      missingPriceCount: missingPriceStocks.length,
      reason: missingPriceStocks.length ? 'realtime_price_missing' : 'realtime_name_missing',
    }));
  }
  const [names, daily] = await Promise.all([
    missingNameStocks.length ? ensureTsNames().catch(() => new Map()) : Promise.resolve(new Map()),
    missingPriceStocks.length ? ensureTsDaily().catch(() => new Map()) : Promise.resolve(new Map()),
  ]);
  stockCodes.forEach(c => {
    const ts = toTsCode(c);
    const d = daily.get(ts);
    const quote = pickMatchedQuote(tencent, c, ts);
    const useLivePrice = hasValidQuotePrice(quote);
    const useDailyFallback = !useLivePrice && Boolean(d && hasValidPositivePrice(d.close));
    const price = useLivePrice ? Number(quote.price) : (useDailyFallback ? Number(d.close) : null);
    // 今日涨跌与时间来源必须跟随实际采用的价格来源，严禁混用实时空值对象与日线备用价（F-05）。
    const quoteChange = useLivePrice ? todayChangeOf(quote, today) : null;
    const dailyChange = useDailyFallback && d.pct_chg != null && !isNaN(d.pct_chg)
      ? todayChangeOf({ change: d.pct_chg, quote_time: d.quote_time }, today) : null;
    const change = useLivePrice ? quoteChange : (useDailyFallback ? dailyChange : null);
    const changeSource = useLivePrice && quoteChange != null
      ? (quote.source || null)
      : (useDailyFallback && dailyChange != null ? 'tushare_daily' : null);
    const finalSource = useLivePrice ? (quote.source || 'tencent') : (useDailyFallback ? 'tushare_daily' : null);
    const finalQuoteTime = useLivePrice ? quote.quote_time : (useDailyFallback ? (d.quote_time || null) : null);
    result[c] = {
      price: price != null && !isNaN(price) ? price : null,
      name: (quote && quote.name) || names.get(ts) || '', code: c,
      change: change != null && !isNaN(change) ? change : null,
      quote_time: finalQuoteTime,
      source: finalSource,
      changeSource,
      market: quote && quote.market ? quote.market : 'cn',
      symbol: quote && quote.symbol ? quote.symbol : ts,
    };
  });
  fundCodes.concat(bondCodes, hkCodes).forEach(c => {
    const ts = toTsCode(c);
    const quote = pickMatchedQuote(tencent, c, ts) || cachedBonds.get(ts);
    const validPrice = hasValidQuotePrice(quote);
    const quoteChange = validPrice ? todayChangeOf(quote, today) : null;
    result[c] = quote ? {
      price: validPrice ? Number(quote.price) : null, name: quote.name || c, code: normalizeCode(c), change: quoteChange,
      quote_time: validPrice ? quote.quote_time : null, source: validPrice ? quote.source : null,
      changeSource: quoteChange != null ? (quote.source || null) : null,
      market: quote.market || (ts.endsWith('.HK') ? 'hk' : 'cn'),
      symbol: quote.symbol || ts,
    } : { price: null, name: '', code: c, change: null, changeSource: null };
  });
  if (requested.includes('404002')) result['404002'] = { price: null, name: '搜特退债', code: '404002', change: 0 };
  return result;
}

// 东八区日期 YYYYMMDD（Tushare 参数专用，避免服务器非东八区时差一天）
// 东八区（北京时间）日期 YYYY-MM-DD
// 避免服务器时区非东八区时，净值日期 / 交易日期差一天（尤其凌晨）
// 与原前端 public/js/utils.js 的 todayCN 保持一致（修复原 server.js 调用未定义 todayCN 的缺陷）
function todayCN() {
  return CoreDate.todayInZone('Asia/Shanghai');
}

// 今日涨跌的展示市场范围：A 股与港股各按自己的交易日历分别判定，
// 内地休市、香港开市时仍取港股行情；香港日历缺失（unknown）不算开市，不把未知状态当交易日。
async function positionChangeMarketsForToday(date, now = new Date()) {
  const cn = isCnTradingDate(date);
  let hk = false;
  try {
    const clock = shanghaiDateTime(now).time;
    const state = await getMarketState({ market: 'HK', businessDate: date, time: clock });
    hk = Boolean(state && state.status === 'open');
  } catch (_) {
    hk = false;
  }
  return { CN: Boolean(cn), HK: hk };
}

// 持仓所属市场（.HK 后缀、5 位港股代码、港股 market/subtype 或港币报价均属港股）。
function holdingMarketOf(position) {
  if (!position) return 'CN';
  const code = String(position.code || '').trim();
  if (/\.HK$/i.test(code) || /^\d{5}$/.test(code)) return 'HK';
  if (classifyCode.isHkMarketOrSubtype(position)) return 'HK';
  if (String(position.quoteCurrency || position.quote_currency || '').toUpperCase() === 'HKD') return 'HK';
  return 'CN';
}

module.exports = {
  httpsGet, tushareQuery, tsRows, toTsCode,
  ensureTsNames, ensureTsDaily, ensureTsRealtime,
  withSingleFlight, NEG_TTL_MS,
  fetchQuoteByCode, fetchQuotesByCodes, pickMatchedQuote, tsDateStr, normDate, todayCN,
  quoteDateCN, isCnTradingDate, validateDailyPriceBatch, normalizeDailyQuoteRow,
  positionChangeMarketsForToday, holdingMarketOf,
};

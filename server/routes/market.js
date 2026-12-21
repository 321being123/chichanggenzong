// ========== 行情代理路由 ==========
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requireLogin } = require('../middleware/auth');
const { fetchQuoteByCode, fetchQuotesByCodes, tsDateStr } = require('../services/market');
const { resolveInstrument, resolveProviderCode } = require('../services/securityIdentity');
const { getCurrentMarketStates, getMarketState } = require('../services/marketState');

router.get('/quote/:code', requireLogin, asyncHandler(async (req, res) => {
  const code = req.params.code.trim().toUpperCase().replace(/\s/g, '');
  if (!code) return res.json({ price: null });
  res.json(await fetchQuoteByCode(code) || { price: null, code });
}));

// 手动刷新行情：绕过腾讯行情缓存，A股/可转债/港股统一取最新报价，Tushare 日线仅作回退
router.get('/quotes', requireLogin, asyncHandler(async (req, res) => {
  const codes = (req.query.codes || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  res.json(await fetchQuotesByCodes(codes, { force: true }));
}));

router.get('/market-state', requireLogin, asyncHandler(async (req, res) => {
  const date = String(req.query.date || '').trim();
  const time = String(req.query.time || '').trim();
  const market = String(req.query.market || '').trim().toUpperCase();
  if (date || time || market) {
    if (!date || !time || !['CN', 'HK'].includes(market)) {
      return res.status(400).json({ error: '指定查询需要同时提供 date、time 和 market（CN/HK）' });
    }
    return res.json(await getMarketState({ market, businessDate: date, time }));
  }
  res.json(await getCurrentMarketStates());
}));

// 普通读取走最近有效缓存；港股交易时段的持仓刷新才显式请求实时汇率。
const { getCurrentFxRateSnapshot, ensureRealtimeHkRate, isHkTradingTime } = require('../jobs/hkRate');
const { waitWithBudget, createInFlightMerger } = require('../services/interactiveBudget');
// 交互等待预算：实时汇率超过该时长仍未确认就先返回最近确认值，并标明更新中；共享请求继续执行，不因单个请求超时取消。
const HK_RATE_INTERACTIVE_WAIT_MS = Math.min(Math.max(Number(process.env.HK_RATE_INTERACTIVE_WAIT_MS) || 1500, 100), 10000);
const hkRateInflight = createInFlightMerger();
const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
function fakeRateNotice() {
  // 不再用 0.868 兼容值冒充已确认汇率：没有可用快照时明确返回 confirmed=false 且 rate=null。
  return { rate: null, source: 'none', realtime: false, updating: false, confirmed: false, rateDate: null, fetchedAt: null };
}
async function cachedRatePayload(extra) {
  const snapshot = await getCurrentFxRateSnapshot().catch(() => null);
  if (!snapshot || !(snapshot.rate > 0)) return Object.assign(fakeRateNotice(), extra || {});
  const today = SHANGHAI_DATE_FMT.format(new Date());
  return Object.assign({
    rate: snapshot.rate,
    source: 'global_cache',
    realtime: false,
    updating: false,
    confirmed: true,
    stale: String(snapshot.rateDate || '') !== today,
    rateDate: snapshot.rateDate || null,
    fetchedAt: snapshot.fetchedAt || null,
  }, extra || {});
}
router.get('/hkrate', requireLogin, asyncHandler(async (req, res) => {
  const realtimeRequested = String(req.query.realtime || '') === '1';
  if (realtimeRequested && await isHkTradingTime(new Date(), { allowUnknown: true })) {
    const shanghaiDay = SHANGHAI_DATE_FMT.format(new Date());
    const outcome = await waitWithBudget(
      hkRateInflight.run(`HKD:CNY:realtime:${shanghaiDay}`, () => ensureRealtimeHkRate()),
      HK_RATE_INTERACTIVE_WAIT_MS
    );
    if (outcome.value && outcome.value.rate > 0) {
      return res.json({
        rate: outcome.value.rate,
        source: 'realtime_cache',
        realtime: true,
        updating: false,
        confirmed: true,
        stale: false,
        rateDate: outcome.value.rateDate || null,
        fetchedAt: outcome.value.fetchedAt || null,
      });
    }
    // 未在交互预算内确认或实时源失败：立即返回最近确认值并标明是否仍在后台更新，不阻断估值与页面刷新。
    return res.json(await cachedRatePayload({ updating: outcome.pending === true }));
  }
  res.json(await cachedRatePayload());
}));

// 指数K线数据代理（多源：A股三指数走新浪，恒生走腾讯 web.ifzq 历史日K）
// 注：东方财富(push2his)对腾讯云IP封禁，故改用新浪/腾讯源
router.get('/kline', requireLogin, asyncHandler(async (req, res) => {
  const { secid, days } = req.query;
  if (!secid) return res.json([]);
  const requestedSecid = String(secid).trim();
  let instrument = null;
  if (/^\d{5,6}\.(SH|SZ|BJ|HK)$/i.test(requestedSecid)) {
    instrument = await resolveInstrument({ canonicalCode: requestedSecid }).catch(() => null);
  } else if (/^[a-z]{2}\d{6}$/i.test(requestedSecid) || /^hkHSI$/i.test(requestedSecid)) {
    instrument = await resolveInstrument({ sourceCode: 'sina', identifierType: 'symbol', identifierValue: requestedSecid }).catch(() => null);
  }
  const tencentSymbol = instrument
    ? await resolveProviderCode({ instrumentId: instrument.instrument_id, sourceCode: 'tencent', identifierType: 'quote_symbol' }).catch(() => null)
    : null;
  try {
    // 指数 K 线：只向数据层要「指数收盘序列」，主备来源（官方 / Tushare / 腾讯 / 新浪）由数据层决定。
    const { readIndexCloseSeries } = require('../dataAccess/marketDatasets');
    const daysWanted = Math.min(Math.max(parseInt(days) || 365, 250), 2500);
    const endDate = tsDateStr(new Date());
    const startDate = tsDateStr(new Date(Date.now() - Math.ceil(daysWanted * 1.6) * 86400000));
    if (requestedSecid === 'hkHSI' || tencentSymbol === 'hkHSI') {
      const series = await readIndexCloseSeries({ tsCode: 'HSI', market: 'hk', startDate, endDate });
      return res.json(series.slice(-Math.min(daysWanted, 1500)));
    }
    // A股指数：前端传标准代码，供应商代码只从映射表读取。
    const tsCode = instrument
      ? await resolveProviderCode({ instrumentId: instrument.instrument_id, sourceCode: 'tushare', identifierType: 'ts_code' }).catch(() => null)
      : null;
    if (tsCode) {
      const series = await readIndexCloseSeries({ tsCode, market: 'cn', startDate, endDate });
      return res.json(series);
    }
    return res.json([]);
  } catch (e) {}
  res.json([]);
}));

module.exports = router;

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
  res.json(await fetchQuoteByCode(code, { caller: 'route:/api/quote' }) || { price: null, code });
}));

// 手动刷新行情：绕过腾讯行情缓存，A股/可转债/港股统一取最新报价，Tushare 日线仅作回退
router.get('/quotes', requireLogin, asyncHandler(async (req, res) => {
  const codes = (req.query.codes || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  res.json(await fetchQuotesByCodes(codes, { force: true, caller: 'route:/api/quotes' }));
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
const {
  getCurrentFxRateSnapshot,
  ensureRealtimeHkRate,
  isHkTradingTime,
  getRealtimeRefreshStatus,
  REALTIME_RATE_MAX_AGE_MS,
} = require('../jobs/hkRate');
const { waitWithBudget, createInFlightMerger } = require('../services/interactiveBudget');
// 交互等待预算：仅在当日缺少可信快照时使用；当日已有可信快照但超过 5 分钟时先返回并异步单飞刷新。
const HK_RATE_INTERACTIVE_WAIT_MS = Math.min(Math.max(Number(process.env.HK_RATE_INTERACTIVE_WAIT_MS) || 1500, 100), 10000);
const hkRateInflight = createInFlightMerger();
const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
function fakeRateNotice() {
  // 不再用 0.868 兼容值冒充已确认汇率：没有可用快照时明确返回 confirmed=false 且 rate=null。
  return { rate: null, source: 'none', realtime: false, updating: false, confirmed: false, stale: true, refreshStatus: 'unconfirmed', rateDate: null, fetchedAt: null };
}
function snapshotToPayload(snapshot, today, extra) {
  if (!snapshot || !(snapshot.rate > 0)) return Object.assign(fakeRateNotice(), extra || {});
  const fetchedMs = snapshot.fetchedAt ? new Date(snapshot.fetchedAt).getTime() : NaN;
  const sameDay = String(snapshot.rateDate || '') === today;
  const freshWindow = sameDay && Number.isFinite(fetchedMs) && (Date.now() - fetchedMs) >= 0 && (Date.now() - fetchedMs) < (REALTIME_RATE_MAX_AGE_MS || 5 * 60 * 1000);
  const bg = typeof getRealtimeRefreshStatus === 'function' ? getRealtimeRefreshStatus(today) : null;
  return Object.assign({
    rate: snapshot.rate,
    source: freshWindow ? 'realtime_cache' : 'global_cache',
    realtime: freshWindow,
    updating: false,
    confirmed: true,
    stale: !sameDay || !freshWindow,
    sameDay,
    refreshStatus: freshWindow ? 'fresh' : (bg && bg.status === 'failed' ? 'failed' : 'stale'),
    lastRefreshError: bg && bg.status === 'failed' ? bg.lastError : null,
    rateDate: snapshot.rateDate || null,
    fetchedAt: snapshot.fetchedAt || null,
  }, extra || {});
}
async function cachedRatePayload(extra) {
  const today = SHANGHAI_DATE_FMT.format(new Date());
  const snapshot = await getCurrentFxRateSnapshot().catch(() => null);
  return snapshotToPayload(snapshot, today, extra);
}
router.get('/hkrate', requireLogin, asyncHandler(async (req, res) => {
  const realtimeRequested = String(req.query.realtime || '') === '1';
  const today = SHANGHAI_DATE_FMT.format(new Date());
  if (realtimeRequested && await isHkTradingTime(new Date(), { allowUnknown: true })) {
    const snapshot = await getCurrentFxRateSnapshot().catch(() => null);
    const fetchedMs = snapshot && snapshot.fetchedAt ? new Date(snapshot.fetchedAt).getTime() : NaN;
    const sameDay = Boolean(snapshot && snapshot.rate > 0 && String(snapshot.rateDate || '') === today);
    const maxAgeMs = REALTIME_RATE_MAX_AGE_MS || 5 * 60 * 1000;
    const isFreshSameDay = sameDay && Number.isFinite(fetchedMs) && (Date.now() - fetchedMs) >= 0 && (Date.now() - fetchedMs) < maxAgeMs;

    // 1. 当日 5 分钟有效快照：直接返回，零等待零外采
    if (isFreshSameDay) {
      return res.json(snapshotToPayload(snapshot, today, {
        source: 'realtime_cache',
        realtime: true,
        updating: false,
        stale: false,
        refreshStatus: 'fresh',
      }));
    }

    const inflightKey = `HKD:CNY:realtime:${today}`;
    // 2. 当日已有可信快照但已超过 5 分钟：立即返回最近可信值，同时在许可窗口内异步单飞刷新（处理异步失败并自动释放在途键）
    if (sameDay) {
      hkRateInflight.run(inflightKey, () => ensureRealtimeHkRate({ expectedDate: today })).catch(() => {});
      return res.json(snapshotToPayload(snapshot, today, {
        source: 'global_cache',
        realtime: false,
        updating: true,
        stale: true,
        refreshStatus: 'updating',
      }));
    }

    // 3. 当日无可用快照：保留有界等待（默认 <= 1.5s），超时或失败返回最近确认值并标明状态
    const sharedPromise = hkRateInflight.run(inflightKey, () => ensureRealtimeHkRate({ expectedDate: today }));
    sharedPromise.catch(() => {});
    const outcome = await waitWithBudget(sharedPromise, HK_RATE_INTERACTIVE_WAIT_MS);
    if (outcome.value && outcome.value.rate > 0) {
      return res.json({
        rate: outcome.value.rate,
        source: 'realtime_cache',
        realtime: true,
        updating: false,
        confirmed: true,
        stale: false,
        sameDay: String(outcome.value.rateDate || '') === today,
        refreshStatus: 'fresh',
        rateDate: outcome.value.rateDate || null,
        fetchedAt: outcome.value.fetchedAt || null,
      });
    }
    const fallbackSnapshot = await getCurrentFxRateSnapshot().catch(() => snapshot);
    return res.json(snapshotToPayload(fallbackSnapshot, today, {
      updating: outcome.pending === true,
      refreshStatus: outcome.pending ? 'updating' : 'failed',
    }));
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

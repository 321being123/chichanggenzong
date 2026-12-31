// @test-tier: pure
'use strict';

const assert = require('assert');
const express = require('express');
const { withExpressBridge } = require('./helpers/regression-harness');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');

async function testBondListDailyBaseAndIntradayTableReuse() {
  const repo = require('../repositories/convertibleBondListServiceRepository');
  const revRepo = require('../repositories/datasetRevisionRepository');
  const partitions = require('../services/datasetPartitions');
  const redemption = require('../services/convertibleBondRedemptionService');
  const cbQuotes = require('../services/convertibleBondQuotes');
  const marketState = require('../services/marketState');
  const bondSafetyRepo = require('../repositories/bondSafetyServiceRepository');

  const orig = {
    fetchUniverseRows: repo.fetchUniverseRows,
    fetchStockHistory: repo.fetchStockHistory,
    fetchCoupons: repo.fetchCoupons,
    fetchBondHistoricalMinClose: repo.fetchBondHistoricalMinClose,
    selectMetrics: repo.select_analytics_convertible_bond_list_metrics_daily_1,
    selectSafety: repo.select_bond_safety_snapshots,
    selectMaxDate: repo.select_market_convertible_bond_daily_metrics,
    selectPublished: repo.select_analytics_convertible_bond_list_metrics_daily,
    readVersionVector: revRepo.readVersionVector,
    getLatestReadablePartition: partitions.getLatestReadablePartition,
    getLatestCallStateMap: redemption.getLatestCallStateMap,
    readBondQuoteSnapshot: cbQuotes.readBondQuoteSnapshot,
    getMarketState: marketState.getMarketState,
    getLatestSnapshot: bondSafetyRepo.getLatestSnapshot,
  };

  let dailyRev = 1;
  let universeCalls = 0;
  let stockHistoryCalls = 0;
  let couponCalls = 0;
  let liveBondPrice = 112.5;
  let liveStockPrice = 10.0;
  let liveQuoteTime = '2026-12-28T10:15:00+08:00';

  const sampleUniverse = [
    {
      instrument_id: 1001,
      canonical_code: '110001.SH',
      bond_short_name: '测试转债甲',
      instrument_name: '测试转债甲',
      stock_instrument_id: 2001,
      stock_code: '600001.SH',
      stock_name: '测试正股甲',
      trade_date: '2026-12-25',
      stock_trade_date: '2026-12-25',
      close: 110.0,
      stock_close: 9.8,
      stock_prev_close: 9.7,
      stock_pb: 1.5,
      current_conv_price: 10.0,
      conversion_value: 98.0,
      conversion_premium_pct: 12.24,
      bond_value: 95.0,
      newest_rating: 'AA',
      maturity_date: '2029-12-28',
      value_date: '2023-12-28',
      remain_size: 500000000,
      coupon_rate: 1.5,
      rate_clause: '0.5%,1.0%,1.5%,2.0%,2.5%,3.0%',
      maturity_call_price: 110,
      raw_payload: { pct_chg: 0.5, amount: 12000 },
    },
    {
      instrument_id: 1002,
      canonical_code: '123002.SZ',
      bond_short_name: '测试转债乙',
      instrument_name: '测试转债乙',
      stock_instrument_id: 2002,
      stock_code: '300002.SZ',
      stock_name: '测试正股乙',
      trade_date: '2026-12-25',
      stock_trade_date: '2026-12-25',
      close: 105.0,
      stock_close: 20.0,
      stock_prev_close: 19.5,
      stock_pb: 2.1,
      current_conv_price: 20.0,
      conversion_value: 100.0,
      conversion_premium_pct: 5.0,
      bond_value: 92.0,
      newest_rating: 'AA-',
      maturity_date: '2030-06-30',
      value_date: '2024-06-30',
      remain_size: 300000000,
      coupon_rate: 1.2,
      rate_clause: '0.4%,0.8%,1.2%,1.6%,2.0%,2.5%',
      maturity_call_price: 108,
      raw_payload: { pct_chg: 1.2, amount: 8000 },
    },
  ];

  try {
    repo.fetchUniverseRows = async () => { universeCalls += 1; return sampleUniverse.map(r => ({ ...r })); };
    repo.fetchStockHistory = async () => {
      stockHistoryCalls += 1;
      return new Map([
        ['2001', Array.from({ length: 30 }, (_, i) => ({ trade_date: `2026-11-${String(i + 1).padStart(2, '0')}`, close: 9.5 + i * 0.02 }))],
        ['2002', Array.from({ length: 30 }, (_, i) => ({ trade_date: `2026-11-${String(i + 1).padStart(2, '0')}`, close: 19.5 + i * 0.03 }))],
      ]);
    };
    repo.fetchCoupons = async () => { couponCalls += 1; return new Map(); };
    repo.fetchBondHistoricalMinClose = async () => new Map([
      ['1001', { prev_min_close: 101, history_days: 60 }],
      ['1002', { prev_min_close: 99, history_days: 60 }],
    ]);
    repo.select_analytics_convertible_bond_list_metrics_daily_1 = async () => ({ rows: [] });
    repo.select_bond_safety_snapshots = async () => ({ rows: [] });
    repo.select_market_convertible_bond_daily_metrics = async () => ({ rows: [{ d: '2026-12-25' }] });
    repo.select_analytics_convertible_bond_list_metrics_daily = async () => ({ rows: [{ d: '2026-12-25' }] });
    revRepo.readVersionVector = async () => ({
      revisions: { [DATASET_REVISION_KEYS.BOND_LIST_DAILY]: { revision: dailyRev, qualityStatus: 'passed', dataAsOf: '2026-12-25' } },
      partitions: { 'bond_daily:CN': { revision: 1, status: 'published', dataAsOf: '2026-12-25', isStale: false } },
    });
    partitions.getLatestReadablePartition = async () => ({ partition_key: '2026-12-25', status: 'published', diagnostics: {} });
    redemption.getLatestCallStateMap = async () => new Map();
    marketState.getMarketState = async () => ({ status: 'open', isTradingNow: true, isAfterMarketClose: false, businessDate: '2026-12-28', time: '10:16' });
    cbQuotes.readBondQuoteSnapshot = async () => ({
      cached: new Map([
        ['110001.SH', { price: liveBondPrice, change: 2.27, quote_time: liveQuoteTime, source: 'tencent' }],
        ['600001.SH', { price: liveStockPrice, change: 3.09, quote_time: liveQuoteTime, source: 'tencent' }],
      ]),
      fresh: new Map(),
      error: null,
    });

    // 重载服务让其使用打桩仓储（保留模块内已绑定引用则直接清除缓存后调用）
    delete require.cache[require.resolve('../services/convertibleBondListService')];
    const svc = require('../services/convertibleBondListService');
    svc.resetBondListCacheForTest();

    // 1. 并发 4 路读取：日频基座与整表构建只查一次库
    const [r1, r2, r3, r4] = await Promise.all([
      svc.getBondList({ now: '2026-12-28T10:16:00+08:00' }),
      svc.getBondList({ query: '110001', limit: 1, now: '2026-12-28T10:16:00+08:00' }),
      svc.getBondList({ now: '2026-12-28T10:16:00+08:00' }),
      svc.getBondList({ query: '123002', now: '2026-12-28T10:16:00+08:00' }),
    ]);
    assert.strictEqual(universeCalls, 1, '同版本并发应只读取一次主档');
    assert.strictEqual(stockHistoryCalls, 1, '同版本并发应只读取一次正股历史');
    assert.strictEqual(couponCalls, 1, '同版本并发应只读取一次票息');
    assert.strictEqual(r1.count, 2);
    assert.strictEqual(r2.count, 1);
    assert.strictEqual(r2.data[0].bond_code, '110001');
    assert.strictEqual(r4.count, 1);
    assert.strictEqual(r4.data[0].bond_code, '123002');
    assert.strictEqual(r3.count, 2, '带筛选查询绝不得污染后续无筛选查询');

    // 2. 热读：stockHistory 与 coupons 调用次数零增长
    const hot = await svc.getBondList({ now: '2026-12-28T10:17:00+08:00' });
    assert.strictEqual(universeCalls, 1);
    assert.strictEqual(stockHistoryCalls, 1);
    assert.strictEqual(couponCalls, 1);
    assert.strictEqual(hot.data[0].price, 112.5);
    assert.strictEqual(hot.data[0].quote_age_seconds, 120, '动态报价年龄必须随当前时间现算');

    // 3. 反例：同时间戳改价（quote_time 未变但 price 变化）必须重算整表，但仍复用日频基座（0 次 stockHistory/coupons）
    liveBondPrice = 118.0;
    const sameTsUpdated = await svc.getBondList({ now: '2026-12-28T10:17:10+08:00' });
    assert.strictEqual(sameTsUpdated.data[0].price, 118.0, '同时间改价必须立即反映新价格');
    assert.strictEqual(stockHistoryCalls, 1, '报价变动但日频未变时不应重查正股历史');
    assert.strictEqual(couponCalls, 1, '报价变动但日频未变时不应重查票息');

    // 4. 反例：正股独自更新必须更新转股价值
    liveStockPrice = 11.0;
    const stockOnlyUpdated = await svc.getBondList({ now: '2026-12-28T10:17:20+08:00' });
    assert.strictEqual(stockOnlyUpdated.data[0].stock_price, 11.0);
    assert.ok(Math.abs(stockOnlyUpdated.data[0].conversion_value - 110) < 1e-9);

    // 5. 日频修订号推进必须失效并重建日频基座
    dailyRev = 2;
    await svc.getBondList({ now: '2026-12-28T10:17:30+08:00' });
    assert.strictEqual(universeCalls, 2, '日频修订号变化后必须重建日频基座');
    assert.strictEqual(stockHistoryCalls, 2);
  } finally {
    repo.fetchUniverseRows = orig.fetchUniverseRows;
    repo.fetchStockHistory = orig.fetchStockHistory;
    repo.fetchCoupons = orig.fetchCoupons;
    repo.fetchBondHistoricalMinClose = orig.fetchBondHistoricalMinClose;
    repo.select_analytics_convertible_bond_list_metrics_daily_1 = orig.selectMetrics;
    repo.select_bond_safety_snapshots = orig.selectSafety;
    repo.select_market_convertible_bond_daily_metrics = orig.selectMaxDate;
    repo.select_analytics_convertible_bond_list_metrics_daily = orig.selectPublished;
    revRepo.readVersionVector = orig.readVersionVector;
    partitions.getLatestReadablePartition = orig.getLatestReadablePartition;
    redemption.getLatestCallStateMap = orig.getLatestCallStateMap;
    cbQuotes.readBondQuoteSnapshot = orig.readBondQuoteSnapshot;
    marketState.getMarketState = orig.getMarketState;
    bondSafetyRepo.getLatestSnapshot = orig.getLatestSnapshot;
    delete require.cache[require.resolve('../services/convertibleBondListService')];
  }
}

async function testCommonIndicesHistoryReuse() {
  const strategyRepo = require('../repositories/marketStrategyRepository');
  const revRepo = require('../repositories/datasetRevisionRepository');
  const marketDatasets = require('../dataAccess/marketDatasets');
  const marketState = require('../services/marketState');
  const marketStateRepo = require('../repositories/marketStateRepository');
  const svc = require('../services/marketCycleIndicesService');

  const orig = {
    readAllIndicesHistory: strategyRepo.readAllIndicesHistory,
    readChina10yYieldHistory: strategyRepo.readChina10yYieldHistory,
    readIndicesWatermark: strategyRepo.readIndicesWatermark,
    readChina10yYieldWatermark: strategyRepo.readChina10yYieldWatermark,
    readRevisions: revRepo.readRevisions,
    readRealtimeQuotes: marketDatasets.readRealtimeQuotes,
    getCurrentMarketStates: marketState.getCurrentMarketStates,
    readHkCalendarWatermark: marketStateRepo.readHkCalendarWatermark,
  };

  let histCalls = 0;
  let yieldCalls = 0;
  let histRev = 1;
  let realtimePrice = 4100;
  const recentFetchedAt = new Date(Date.now() - 60 * 1000).toISOString();

  try {
    svc.resetRefreshCooldownForTest();
    strategyRepo.readAllIndicesHistory = async () => {
      histCalls += 1;
      return [
        { index_code: 'CSI300', date: '2026-12-25', close: 3900, pe: 12.1, pb: 1.3 },
        { index_code: 'CSI300', date: '2026-12-26', close: 4000, pe: 12.5, pb: 1.35 },
      ];
    };
    strategyRepo.readChina10yYieldHistory = async () => {
      yieldCalls += 1;
      return [{ date: '2026-12-26', close: 1.72 }];
    };
    strategyRepo.readIndicesWatermark = async () => ({ latest_date: '2026-12-26', latest_ingested: '2026-12-26T18:00:00Z' });
    strategyRepo.readChina10yYieldWatermark = async () => ({ latest_date: '2026-12-26', latest_ingested: '2026-12-26T18:00:00Z' });
    revRepo.readRevisions = async () => ({
      map: new Map([
        [DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY, { revision: histRev }],
        [DATASET_REVISION_KEYS.COMMON_INDICES_CN10Y, { revision: 1 }],
        [DATASET_REVISION_KEYS.COMMON_INDICES_QUOTES, { revision: 1 }],
      ]),
    });
    marketStateRepo.readHkCalendarWatermark = async () => ({ rows: [{ cnt: 31, open_cnt: 22, half_cnt: 1, latest_ingested: '2026-12-26T18:00:00Z' }] });
    marketState.getCurrentMarketStates = async () => ({
      businessDate: '2026-12-28',
      time: '10:30',
      markets: {
        CN: { status: 'open', isTradingNow: true, isAfterMarketClose: false, businessDate: '2026-12-28', time: '10:30' },
        HK: { status: 'closed', isTradingNow: false, isAfterMarketClose: false, businessDate: '2026-12-28', time: '10:30' },
      },
    });
    marketDatasets.readRealtimeQuotes = async () => new Map([
      ['sh000300', { price: realtimePrice, change: 2.5, quote_time: '2026-12-28T10:29:00+08:00', fetched_at: recentFetchedAt, source: 'tencent' }],
    ]);

    // 1. 首次调用构建历史基座，再次调用热命中零历史查询
    const ov1 = await svc.getIndicesOverview();
    const csi1 = ov1.indices.find(i => i.storageCode === 'CSI300');
    assert.strictEqual(csi1.displayClose, 4100);
    assert.strictEqual(histCalls, 1);
    assert.strictEqual(yieldCalls, 1);

    // 实时报价变动仅叠加，不重读历史
    realtimePrice = 4150;
    const ov2 = await svc.getIndicesOverview();
    const csi2 = ov2.indices.find(i => i.storageCode === 'CSI300');
    assert.strictEqual(csi2.displayClose, 4150);
    assert.strictEqual(csi2.pe, csi1.pe, '盘中叠加不得篡改历史 PE 估值');
    assert.strictEqual(histCalls, 1, '历史未变不得重读全历史');
    assert.strictEqual(yieldCalls, 1);

    // 2. 水位版本不再含每分钟变化桶（连续两次在缓存未到期内完全一致）
    const wm1 = await svc.getWatermarkVersion();
    const wm2 = await svc.getWatermarkVersion();
    assert.strictEqual(wm1, wm2);
    assert.ok(!/\|rt\|\d{7,}\|/.test(wm1), '水位版本不得依赖分钟桶击穿 ETag');

    // 3. 历史修订号推进后立即失效重建
    histRev = 2;
    await svc.getIndicesOverview();
    assert.strictEqual(histCalls, 2, '历史修订号推进后必须重建历史基座');
  } finally {
    strategyRepo.readAllIndicesHistory = orig.readAllIndicesHistory;
    strategyRepo.readChina10yYieldHistory = orig.readChina10yYieldHistory;
    strategyRepo.readIndicesWatermark = orig.readIndicesWatermark;
    strategyRepo.readChina10yYieldWatermark = orig.readChina10yYieldWatermark;
    revRepo.readRevisions = orig.readRevisions;
    marketDatasets.readRealtimeQuotes = orig.readRealtimeQuotes;
    marketState.getCurrentMarketStates = orig.getCurrentMarketStates;
    marketStateRepo.readHkCalendarWatermark = orig.readHkCalendarWatermark;
    svc.resetRefreshCooldownForTest();
  }
}

async function testHkRateStaleWhileRevalidateRoute() {
  const hkRate = require('../jobs/hkRate');
  const authMod = require('../middleware/auth');
  const orig = {
    getCurrentFxRateSnapshot: hkRate.getCurrentFxRateSnapshot,
    ensureRealtimeHkRate: hkRate.ensureRealtimeHkRate,
    isHkTradingTime: hkRate.isHkTradingTime,
    getRealtimeRefreshStatus: hkRate.getRealtimeRefreshStatus,
    requireLogin: authMod.requireLogin,
  };

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  let currentSnapshot = null;
  let ensureCalls = 0;
  let ensureDelayMs = 40;
  let ensureShouldFail = false;

  try {
    authMod.requireLogin = (req, _res, next) => { req.session = { user: 'tester' }; next(); };
    hkRate.isHkTradingTime = async () => true;
    hkRate.getCurrentFxRateSnapshot = async () => currentSnapshot;
    hkRate.getRealtimeRefreshStatus = () => ({ status: ensureShouldFail ? 'failed' : 'idle', lastError: ensureShouldFail ? 'upstream_503' : null });
    hkRate.ensureRealtimeHkRate = async () => {
      ensureCalls += 1;
      await new Promise((r) => setTimeout(r, ensureDelayMs));
      if (ensureShouldFail) throw new Error('upstream_503');
      currentSnapshot = { rate: 0.9234, rateDate: today, fetchedAt: new Date().toISOString() };
      return { ok: true, rate: 0.9234, rateDate: today, fetchedAt: currentSnapshot.fetchedAt };
    };

    delete require.cache[require.resolve('../routes/market')];
    const marketRouter = require('../routes/market');

    await withExpressBridge((app) => {
      app.use((req, _res, next) => { req.session = { user: 'tester' }; next(); });
      app.use('/api', marketRouter);
    }, async ({ fetch }) => {
      const fetchJson = async (url) => {
        const res = await fetch(url);
        return { status: res.status, body: await res.json() };
      };
      // 1. 当日 5 分钟内有效快照：零外采、立返 fresh
      currentSnapshot = { rate: 0.9188, rateDate: today, fetchedAt: new Date(Date.now() - 60 * 1000).toISOString() };
      const fresh = await fetchJson('/api/hkrate?realtime=1');
      assert.strictEqual(fresh.status, 200);
      assert.strictEqual(fresh.body.rate, 0.9188);
      assert.strictEqual(fresh.body.realtime, true);
      assert.strictEqual(fresh.body.updating, false);
      assert.strictEqual(fresh.body.refreshStatus, 'fresh');
      assert.strictEqual(ensureCalls, 0, '5 分钟内有效快照不得触发外采');

      // 2. 当日快照已过期（10 分钟前）：不阻塞，立返可信旧值 + updating=true，且并发只触发一次后台刷新
      currentSnapshot = { rate: 0.9150, rateDate: today, fetchedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
      ensureDelayMs = 120;
      const t0 = Date.now();
      const [stale1, stale2] = await Promise.all([
        fetchJson('/api/hkrate?realtime=1'),
        fetchJson('/api/hkrate?realtime=1'),
      ]);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 100, `已有当日可信快照应立即返回不等待上游（实测 ${elapsed}ms）`);
      assert.strictEqual(stale1.body.rate, 0.9150);
      assert.strictEqual(stale1.body.confirmed, true);
      assert.strictEqual(stale1.body.stale, true);
      assert.strictEqual(stale1.body.updating, true);
      assert.strictEqual(stale1.body.refreshStatus, 'updating');
      assert.strictEqual(stale2.body.updating, true);
      assert.strictEqual(ensureCalls, 1, '同日并发过期刷新必须单飞合并为 1 次');

      // 等待后台刷新完成后再查，立得新值
      await new Promise((r) => setTimeout(r, 180));
      const refreshed = await fetchJson('/api/hkrate?realtime=1');
      assert.strictEqual(refreshed.body.rate, 0.9234);
      assert.strictEqual(refreshed.body.refreshStatus, 'fresh');

      // 3. 普通查询（无 realtime=1）零外采
      const beforeNormal = ensureCalls;
      const normal = await fetchJson('/api/hkrate');
      assert.strictEqual(normal.status, 200);
      assert.strictEqual(ensureCalls, beforeNormal, '普通查询不得触发外采');

      // 4. 当日无可用快照且源失败：不伪造 0.868 正式资格
      currentSnapshot = null;
      ensureDelayMs = 10;
      ensureShouldFail = true;
      const missing = await fetchJson('/api/hkrate?realtime=1');
      assert.strictEqual(missing.body.rate, null);
      assert.strictEqual(missing.body.confirmed, false);
      assert.strictEqual(missing.body.refreshStatus, 'failed');
    });
  } finally {
    authMod.requireLogin = orig.requireLogin;
    hkRate.getCurrentFxRateSnapshot = orig.getCurrentFxRateSnapshot;
    hkRate.ensureRealtimeHkRate = orig.ensureRealtimeHkRate;
    hkRate.isHkTradingTime = orig.isHkTradingTime;
    hkRate.getRealtimeRefreshStatus = orig.getRealtimeRefreshStatus;
    delete require.cache[require.resolve('../routes/market')];
  }
}

async function main() {
  await testBondListDailyBaseAndIntradayTableReuse();
  await testCommonIndicesHistoryReuse();
  await testHkRateStaleWhileRevalidateRoute();
  console.log('OK perf-bond-indices-hkrate.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

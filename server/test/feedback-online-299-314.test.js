'use strict';

// 线上反馈 #299 / #302 / #303 / #306 / #311 / #312 / #313 / #314 跨层接缝回归测试（第二轮强化：覆盖 F-01~F-08 全反例）
// 遵循 site-regression-test 规范：零源码正则伪测试，全部走真实函数/路由/JSDOM/toxicity 夹具。
const assert = require('assert');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  assertSettledUI,
} = require('./helpers/regression-harness');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n   -> ${err && err.stack ? err.stack : err}`);
  }
}

(async () => {
  // ===== 1. #313 新股上市首日报价默认调用路径 =====
  await test('#313 attachFirstDayPerformance 默认路径调用 readRealtimeQuotes 并透传 businessDate/force', async () => {
    const marketDatasetsPath = require.resolve('../dataAccess/marketDatasets');
    const ipoIntradayPath = require.resolve('../services/ipoIntraday');
    const marketDatasets = require(marketDatasetsPath);
    const origRead = marketDatasets.readRealtimeQuotes;
    const calls = [];
    marketDatasets.readRealtimeQuotes = async (args) => {
      calls.push(args);
      return new Map();
    };
    delete require.cache[ipoIntradayPath];
    const { attachFirstDayPerformance } = require(ipoIntradayPath);
    try {
      const now = new Date('2026-12-23T02:15:00.000Z');
      const rows = [
        { instrument_id: 9001, security_code: '301999', listing_date: '2026-12-23', issue_price: 20, ld_close_change: null },
        { instrument_id: 9002, security_code: '603999', listing_date: '2026-12-20', issue_price: 15, ld_close_change: 45.2 },
      ];
      const out = await attachFirstDayPerformance(rows, 'CN', {
        now,
        refresh: true,
        force: true,
        resolve: async ({ instrumentId }) => (instrumentId === 9001 ? 'sz301999' : null),
        query: async () => ({
          rows: [{ symbol: 'sz301999', price: 32, quote_time: '2026-12-23T02:14:30.000Z' }],
        }),
      });
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(calls[0].codes, ['301999']);
      assert.strictEqual(calls[0].businessDate, '2026-12-23');
      assert.strictEqual(calls[0].force, true);
      assert.strictEqual(out[0].first_day_basis, 'intraday');
      assert.strictEqual(out[0].first_day_price, 32);
      assert.strictEqual(out[0].first_day_return, 60);
      assert.strictEqual(out[0].first_day_profit, 6000);
      assert.strictEqual(out[0].first_day_refresh_failed, false);
      assert.strictEqual(out[1].first_day_basis, 'close');
      assert.strictEqual(out[1].first_day_return, 45.2);
    } finally {
      marketDatasets.readRealtimeQuotes = origRead;
      delete require.cache[ipoIntradayPath];
    }
  });

  // ===== 2. #306 + F-01 错误标签基金纠偏 + 脏证券 ID 拦截 + 裸代码多候选禁止取第一条 =====
  await test('#306/F-01 错误标签纠偏、脏指数 ID 拒绝及 buildInstrumentIdMap 同码消歧', async () => {
    const repo = require('../repositories/effectivePriceRepository');
    const origDaily = repo.listRecentDailyPriceCandidates;
    const origCache = repo.listQuoteCacheCandidates;
    const origPos = repo.listPositionPriceCache;
    const origInst = repo.listInstrumentIdentityCandidates;
    const origJobs = repo.listCloseJobStatuses;
    const marketState = require('../services/marketState');
    const origMarketState = marketState.getMarketState;
    const epPath = require.resolve('../services/effectivePrice');
    const { pool } = require('../db');
    const origPoolQuery = pool.query;
    const { buildInstrumentIdMap } = require('../db/accounts');
    const today = require('../../public/shared/core-date').todayInZone('Asia/Shanghai');
    const nowAt = new Date(`${today}T02:35:00.000Z`);

    const masterRows = [
      { instrument_id: 1001, canonical_code: '161226.SZ', name: '国投白银LOF', asset_class: 'fund', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sz161226' },
      { instrument_id: 1002, canonical_code: '160719.SZ', name: '嘉实黄金LOF', asset_class: 'fund', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sz160719' },
      { instrument_id: 2002, canonical_code: '000001.SH', name: '上证指数', asset_class: 'index', market: 'CN', exchange_code: 'SSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sh000001' },
      { instrument_id: 2001, canonical_code: '000001.SZ', name: '平安银行', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sz000001' },
    ];

    marketState.getMarketState = async ({ market, businessDate, time }) => ({
      market, businessDate, status: 'open', sessionType: 'full_day', closeTime: '15:00',
      isOpen: true, isTradingNow: true, isAfterMarketClose: false,
    });
    delete require.cache[epPath];
    const { resolveEffectivePrices, priceKey } = require(epPath);
    repo.listRecentDailyPriceCandidates = async () => ({
      rows: [
        { code: '161226', market: 'CN', date: '2026-12-22', price: 1.289, quality: 'confirmed', is_final: true, source: 'market_close_task:LOF/ETF' },
        { code: '160719', market: 'CN', date: '2026-12-22', price: 1.500, quality: 'confirmed', is_final: true, source: 'market_close_task:LOF/ETF' },
        { code: '000001', market: 'CN', date: '2026-12-22', price: 11.2, quality: 'confirmed', is_final: true, source: 'market_close_task:A股' },
      ],
    });
    repo.listQuoteCacheCandidates = async () => ({
      rows: [
        { code: '161226', symbol: 'sz161226', source: 'tencent', market: 'sz', name: '国投白银LOF', price: 1.268, change: -1.63, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) },
        { code: '160719', symbol: 'sz160719', source: 'tencent', market: 'sz', name: '嘉实黄金LOF', price: 1.522, change: 1.47, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) },
        { code: '000001', symbol: 'sh000001', source: 'tencent', market: 'sh', name: '上证指数', price: 3400, change: 0.5, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) },
        { code: '000001', symbol: 'sz000001', source: 'tencent', market: 'sz', name: '平安银行', price: 11.45, change: 2.23, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) },
        { code: '000001.SH', symbol: 'sh000001', source: 'tencent', market: 'sh', name: '上证指数', price: 3400, change: 0.5, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) },
        { code: '000001.SZ', symbol: 'sz000001', source: 'tencent', market: 'sz', name: '平安银行', price: 11.45, change: 2.23, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) },
      ],
    });
    repo.listPositionPriceCache = async () => ({ rows: [] });
    repo.listCloseJobStatuses = async () => ({ rows: [] });
    repo.listInstrumentIdentityCandidates = async () => ({ rows: masterRows });
    pool.query = async () => ({ rows: masterRows });

    try {
      // F-01 核心反例：即使平安银行持仓携带了被污染的上证指数 instrumentId=2002，也严禁估值为 3400 点！
      const res = await resolveEffectivePrices({
        username: 'tester',
        accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today,
        at: nowAt.toISOString(),
        mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [
          { code: '161226', name: '国投白银LOF', market: '沪市', subtype: '股票', instrumentId: 1001 },
          { code: '160719', name: '嘉实黄金LOF', market: '沪市', subtype: '股票' },
          { code: '000001', name: '平安银行', market: '深市', subtype: '股票', instrumentId: 2002 },
        ],
      });
      assert.strictEqual(res.prices.get(priceKey('CN', '161226')).price, 1.268);
      assert.strictEqual(res.prices.get(priceKey('CN', '161226')).labelCorrected, true);
      assert.strictEqual(res.prices.get(priceKey('CN', '160719')).price, 1.522);
      assert.strictEqual(res.prices.get(priceKey('CN', '000001')).price, 11.45, 'F-01：平安银行即使被错挂指数 ID 也必须取平安银行 11.45，严禁取上证指数 3400');

      // buildInstrumentIdMap：裸代码多候选返回 null，完整持仓对象精确隔离股票与指数
      const bareMap = await buildInstrumentIdMap(['000001']);
      assert.strictEqual(bareMap.get('000001'), null, 'F-01：裸代码存在多候选时禁止取第一条');

      const objMap = await buildInstrumentIdMap([
        { id: 'pos-bank', code: '000001', name: '平安银行', market: '深市', subtype: '股票' },
        { id: 'pos-idx', code: '000001', name: '上证指数', market: '沪市', subtype: '指数' },
      ]);
      assert.strictEqual(objMap.get('pos-bank'), 2001);
      assert.strictEqual(objMap.get('pos-idx'), 2002);

      // 名称冲突不得纠偏猜配
      const conflictRes = await resolveEffectivePrices({
        username: 'tester',
        accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today,
        at: nowAt.toISOString(),
        mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '161226', name: '平安银行', market: '沪市', subtype: '股票' }],
      });
      assert.strictEqual(conflictRes.prices.get(priceKey('CN', '161226')).priceKind, 'stale_close');

      // ===== Round-2 F-01 核心反例 1：平安银行错标沪市、无 subtype，严禁绑到 000001.SH 上证指数 3400 =====
      const wrongMarketBankMap = await buildInstrumentIdMap([
        { id: 'pos-wrong-bank', code: '000001', name: '平安银行', market: '沪市', subtype: '' },
      ]);
      assert.strictEqual(wrongMarketBankMap.get('pos-wrong-bank'), null, 'F-01：平安银行错标沪市时不得绑定 000001.SH 上证指数');

      const wrongMarketBankRes = await resolveEffectivePrices({
        username: 'tester',
        accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today,
        at: nowAt.toISOString(),
        mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '000001', name: '平安银行', market: '沪市', subtype: '' }],
      });
      assert.strictEqual(wrongMarketBankRes.prices.size, 0, 'F-01：名称冲突时不得返回上证指数 3400 或任意猜配价格');
      assert.strictEqual(wrongMarketBankRes.status.complete, false, 'F-01：名称冲突时必须标记估值不完整');
      assert.strictEqual(wrongMarketBankRes.missing[0].reason, 'identity_conflict');

      // ===== Round-2 F-01 核心反例 2：同账户同时持有平安银行与上证指数（正序 / 逆序 / 单侧缺价 / 双侧缺价 / 恢复） =====
      const { subjectLookupKey } = require('../services/effectivePrice');
      const bankSub = { code: '000001', name: '平安银行', market: '深市', subtype: '股票', instrumentId: 2001 };
      const idxSub = { code: '000001', name: '上证指数', market: '沪市', subtype: '指数', instrumentId: 2002 };

      for (const pair of [[bankSub, idxSub], [idxSub, bankSub]]) {
        const bothRes = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode: 'current',
          query: async () => ({ rows: [] }),
          subjects: pair,
        });
        assert.strictEqual(bothRes.prices.get(subjectLookupKey(bankSub, pair)).price, 11.45, 'F-01：同码正逆序平安银行必须保持 11.45');
        assert.strictEqual(bothRes.prices.get(subjectLookupKey(idxSub, pair)).price, 3400, 'F-01：同码正逆序上证指数必须保持 3400');
        assert.notStrictEqual(subjectLookupKey(bankSub, pair), subjectLookupKey(idxSub, pair));
      }

      // 单侧缺价：仅保留平安银行行情，且注入平安银行 position_cache；上证指数不得借用平安银行 daily 或 position_cache
      const savedCacheFn = repo.listQuoteCacheCandidates;
      const savedPosFn = repo.listPositionPriceCache;
      repo.listQuoteCacheCandidates = async () => ({
        rows: [{ code: '000001', symbol: 'sz000001', source: 'tencent', market: 'sz', name: '平安银行', price: 11.45, change: 2.23, quote_time: new Date(`${today}T02:30:00.000Z`), fetched_at: new Date(`${today}T02:30:05.000Z`) }],
      });
      repo.listPositionPriceCache = async () => ({
        rows: [{ code: '000001', name: '平安银行', price: 11.45, quantity: 100, subtype: '股票', instrument_id: 2001 }],
      });
      try {
        const oneMissing = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode: 'current',
          query: async () => ({ rows: [] }),
          subjects: [bankSub, idxSub],
        });
        assert.strictEqual(oneMissing.prices.get(subjectLookupKey(bankSub, [bankSub, idxSub])).price, 11.45);
        assert.strictEqual(oneMissing.prices.get(subjectLookupKey(idxSub, [bankSub, idxSub])), undefined, 'F-01：上证指数缺价时严禁借用平安银行 11.45');
        assert.strictEqual(oneMissing.status.complete, false);
      } finally {
        repo.listQuoteCacheCandidates = savedCacheFn;
        repo.listPositionPriceCache = savedPosFn;
      }

      // 双侧缺价：无行情无日线无持仓价 -> 全部 missing
      const savedDailyFn = repo.listRecentDailyPriceCandidates;
      repo.listQuoteCacheCandidates = async () => ({ rows: [] });
      repo.listRecentDailyPriceCandidates = async () => ({ rows: [] });
      try {
        const bothMissing = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode: 'current',
          query: async () => ({ rows: [] }),
          subjects: [bankSub, idxSub],
        });
        assert.strictEqual(bothMissing.prices.size, 0);
        assert.strictEqual(bothMissing.missing.length, 2);
        assert.strictEqual(bothMissing.status.complete, false);
      } finally {
        repo.listQuoteCacheCandidates = savedCacheFn;
        repo.listRecentDailyPriceCandidates = savedDailyFn;
      }
    } finally {
      repo.listRecentDailyPriceCandidates = origDaily;
      repo.listQuoteCacheCandidates = origCache;
      repo.listPositionPriceCache = origPos;
      repo.listInstrumentIdentityCandidates = origInst;
      repo.listCloseJobStatuses = origJobs;
      marketState.getMarketState = origMarketState;
      delete require.cache[epPath];
      pool.query = origPoolQuery;
    }
  });

  // ===== 3. #311 + F-06 收盘过渡期及未确认日价（candidate / is_final=false）严格降级 =====
  await test('#311/F-06 15:23 收盘过渡期与未确认日价不得提升为正式收盘价或完整估值', async () => {
    const repo = require('../repositories/effectivePriceRepository');
    const origDaily = repo.listRecentDailyPriceCandidates;
    const origCache = repo.listQuoteCacheCandidates;
    const origPos = repo.listPositionPriceCache;
    const origInst = repo.listInstrumentIdentityCandidates;
    const origJobs = repo.listCloseJobStatuses;
    const marketState = require('../services/marketState');
    const origMarketState = marketState.getMarketState;
    const epPath = require.resolve('../services/effectivePrice');
    const today = require('../../public/shared/core-date').todayInZone('Asia/Shanghai');

    marketState.getMarketState = async ({ market, businessDate, time }) => ({
      market, businessDate, status: 'open', sessionType: 'full_day', closeTime: '15:00',
      isOpen: true, isTradingNow: false, isAfterMarketClose: time >= '15:00',
    });
    delete require.cache[epPath];
    const { resolveEffectivePrices, priceKey } = require(epPath);
    repo.listPositionPriceCache = async () => ({ rows: [] });
    repo.listInstrumentIdentityCandidates = async () => ({
      rows: [{ instrument_id: 3001, canonical_code: '600519.SH', name: '贵州茅台', asset_class: 'stock', market: 'CN', exchange_code: 'SSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sh600519' }],
    });
    repo.listCloseJobStatuses = async () => ({ rows: [{ job_code: 'market_close:A股', status: 'pending' }] });

    try {
      // 反例 A：当日已有 candidate 日价，同时有实时报价 -> 必须使用 after_close_pending 且 complete=false
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [
          { code: '600519', market: 'CN', date: today, price: 1510, quality: 'candidate', is_final: false, source: 'market_close_task:A股' },
          { code: '600519', market: 'CN', date: '2026-12-22', price: 1500, quality: 'confirmed', is_final: true, source: 'market_close_task:A股' },
        ],
      });
      repo.listQuoteCacheCandidates = async () => ({
        rows: [{ code: '600519', symbol: 'sh600519', source: 'tencent', market: 'sh', name: '贵州茅台', price: 1523.5, change: 1.57, quote_time: new Date(`${today}T07:00:02.000Z`), fetched_at: new Date(`${today}T07:05:00.000Z`) }],
      });
      const candRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: `${today}T07:23:00.000Z`, mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '600519', name: '贵州茅台', market: '沪市', subtype: '股票', instrumentId: 3001 }],
      });
      assert.strictEqual(candRes.prices.get(priceKey('CN', '600519')).price, 1523.5);
      assert.strictEqual(candRes.prices.get(priceKey('CN', '600519')).priceKind, 'after_close_pending');
      assert.strictEqual(candRes.status.complete, false);

      // 反例 B：当日已有 confirmed 但 is_final=false（无实时报价） -> 严禁标为完整估值
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '600519', market: 'CN', date: today, price: 1520, quality: 'confirmed', is_final: false, source: 'market_close_task:A股' }],
      });
      repo.listQuoteCacheCandidates = async () => ({ rows: [] });
      const nonFinalRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: `${today}T07:23:00.000Z`, mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '600519', name: '贵州茅台', market: '沪市', subtype: '股票', instrumentId: 3001 }],
      });
      assert.strictEqual(nonFinalRes.prices.get(priceKey('CN', '600519')).priceKind, 'after_close_pending');
      assert.strictEqual(nonFinalRes.status.complete, false, 'F-06：confirmed 但 is_final=false 不得判为完整估值');

      // 正式 confirmed + is_final=true -> 切换为正式 close 且 complete=true
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '600519', market: 'CN', date: today, price: 1524, quality: 'confirmed', is_final: true, source: 'market_close_task:A股' }],
      });
      const finalRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: `${today}T07:35:00.000Z`, mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '600519', name: '贵州茅台', market: '沪市', subtype: '股票', instrumentId: 3001 }],
      });
      assert.strictEqual(finalRes.prices.get(priceKey('CN', '600519')).priceKind, 'close');
      assert.strictEqual(finalRes.status.complete, true);
    } finally {
      repo.listRecentDailyPriceCandidates = origDaily;
      repo.listQuoteCacheCandidates = origCache;
      repo.listPositionPriceCache = origPos;
      repo.listInstrumentIdentityCandidates = origInst;
      repo.listCloseJobStatuses = origJobs;
      marketState.getMarketState = origMarketState;
      delete require.cache[epPath];
    }
  });

  // ===== 4. #302 + F-05 仅补取缺失、cacheOnly 零外采、价格与涨跌同报价绑定 =====
  await test('#302/F-05 cacheOnly 零外采且严禁旧价配新涨跌', async () => {
    const marketSvc = require('../services/market');
    const origMarkets = marketSvc.positionChangeMarketsForToday;
    const origFetch = marketSvc.fetchQuotesByCodes;
    const origToday = marketSvc.todayCN;
    const routePath = require.resolve('../routes/accounts');
    const requestedBatches = [];
    marketSvc.todayCN = () => '2026-12-23';
    marketSvc.positionChangeMarketsForToday = async () => ({ CN: true, HK: true });
    marketSvc.fetchQuotesByCodes = async (codes) => {
      requestedBatches.push([...codes]);
      return { '161226': { price: 1.400, change: 8.61, quote_time: '2026-12-23T10:35:00+08:00', source: 'tencent' } };
    };
    delete require.cache[routePath];
    const accountsRouter = require(routePath);
    try {
      // cacheOnly=true 绝不调用 fetchQuotesByCodes
      const cacheOut = await accountsRouter.loadAccountWithIntradayQuotes(
        { session: { user: 'tester' } },
        TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        async () => ({
          positions: [{ code: '161226', market: 'CN', subtype: 'LOF', price: 1.268, priceKind: 'realtime', priceTradeDate: '2026-12-23', closeConfirmationStatus: 'intraday_quote_pending' }],
        }),
        { cacheOnly: true }
      );
      assert.strictEqual(requestedBatches.length, 0, 'F-05：cacheOnly 模式不得触发任何外部行情请求');
      assert.strictEqual(cacheOut.preloadedQuotes.cacheOnly, true);

      // 价格 1.268 与行情 1.400 不一致时，严禁把 8.61% 涨跌混搭到 1.268 上
      const mismatchOut = await accountsRouter.loadAccountWithIntradayQuotes(
        { session: { user: 'tester' } },
        TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        async () => ({
          positions: [{ code: '161226', market: 'CN', subtype: 'LOF', price: 1.268, priceKind: 'realtime', priceTradeDate: '2026-12-23', priceQuoteAt: '2026-12-23T10:30:00+08:00', closeConfirmationStatus: 'intraday_quote_pending' }],
        }),
        { timeoutMs: 500 }
      );
      const repoAcct = require('../repositories/accountsRepository');
      const origBroker = repoAcct.readAccountBroker;
      const origDailyAt = repoAcct.listDailyPricesAt;
      const origRecentNav = repoAcct.listRecentNavDates;
      repoAcct.readAccountBroker = async () => null;
      repoAcct.listDailyPricesAt = async () => [];
      repoAcct.listRecentNavDates = async () => [];
      try {
        await accountsRouter.attachHoldingViewExtras(
          { session: { user: 'tester' } },
          TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          mismatchOut.result,
          mismatchOut.preloadedQuotes
        );
        assert.strictEqual(mismatchOut.result.changes['161226'], undefined, 'F-05：价格与涨跌来源报价不一致时禁止混用');
      } finally {
        repoAcct.readAccountBroker = origBroker;
        repoAcct.listDailyPricesAt = origDailyAt;
        repoAcct.listRecentNavDates = origRecentNav;
      }
      // F-05 Round-2 反例：无昨收（position_cache / missing / 零价）且不含 intraday_quote_pending 也必须纳入首次预热并重算估值
      let loadCount = 0;
      const fetchedBatches2 = [];
      marketSvc.fetchQuotesByCodes = async (codes) => {
        fetchedBatches2.push([...codes]);
        return {
          '301111': { price: 1.42, change: 5.1, quote_time: '2026-12-23T10:40:00+08:00', source: 'tencent' },
          '301222': { price: 12.8, change: 2.3, quote_time: '2026-12-23T10:40:00+08:00', source: 'tencent' },
          '301333': { price: 8.5, change: -0.5, quote_time: '2026-12-23T10:40:00+08:00', source: 'tencent' },
        };
      };
      delete require.cache[routePath];
      const accountsRouter2 = require(routePath);
      const newHoldingsOut = await accountsRouter2.loadAccountWithIntradayQuotes(
        { session: { user: 'tester' } },
        TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        async () => {
          loadCount += 1;
          if (loadCount === 1) {
            return {
              positions: [
                { code: '301111', market: 'CN', subtype: '股票', price: 1.26, priceKind: 'position_cache', closeConfirmationStatus: null },
                { code: '301222', market: 'CN', subtype: '股票', price: null, priceKind: 'missing', closeConfirmationStatus: null },
                { code: '301333', market: 'CN', subtype: '股票', price: 0, priceKind: 'stale_close', closeConfirmationStatus: null },
              ],
            };
          }
          return {
            positions: [
              { code: '301111', market: 'CN', subtype: '股票', price: 1.42, priceKind: 'realtime', priceTradeDate: '2026-12-23' },
              { code: '301222', market: 'CN', subtype: '股票', price: 12.8, priceKind: 'realtime', priceTradeDate: '2026-12-23' },
              { code: '301333', market: 'CN', subtype: '股票', price: 8.5, priceKind: 'realtime', priceTradeDate: '2026-12-23' },
            ],
          };
        },
        { timeoutMs: 500 }
      );
      assert.strictEqual(fetchedBatches2.length, 1, 'F-05：无昨收持仓必须进入批量预热');
      assert.deepStrictEqual(fetchedBatches2[0].sort(), ['301111', '301222', '301333']);
      assert.strictEqual(loadCount, 2, 'F-05：预热取到当日有效行情后必须重新执行统一估值 loader');
      assert.strictEqual(newHoldingsOut.result.positions[0].price, 1.42);
      assert.strictEqual(newHoldingsOut.result.positions[1].price, 12.8);
      assert.strictEqual(newHoldingsOut.result.positions[2].price, 8.5);
    } finally {
      marketSvc.positionChangeMarketsForToday = origMarkets;
      marketSvc.fetchQuotesByCodes = origFetch;
      marketSvc.todayCN = origToday;
      delete require.cache[routePath];
    }
  });

  // ===== 5. F-02 备用行情（新浪/雪球）严禁写入正式收盘价 =====
  await test('#312/F-02 非腾讯备用来源在收盘任务中必须降级为 candidate 且保留真实来源证据', async () => {
    const { qualifyCloseQuote, quoteNeedsCloseRefresh, buildCloseRecord } = require('../jobs/marketClose');
    const state = { market: 'CN', status: 'open', closeTime: '15:00', isAfterMarketClose: true };
    const sinaQual = qualifyCloseQuote(state, '2026-12-23T15:01:00+08:00', '2026-12-23', '15:00', '2026-12-23T15:30:00+08:00', 'sina');
    assert.strictEqual(sinaQual.quality, 'candidate');
    assert.strictEqual(sinaQual.isFinal, null);
    assert.strictEqual(sinaQual.reason, 'quote_source_not_admitted');
    assert.strictEqual(quoteNeedsCloseRefresh({ price: 7.77, quote_time: '2026-12-23T15:01:00+08:00', source: 'xueqiu' }, state, '2026-12-23', '2026-12-23T15:30:00+08:00'), true);
    const rec = buildCloseRecord({
      row: { code: '161226', name: '国投白银LOF', price: 7.77, quote_time: '2026-12-23T15:01:00+08:00', quote_source: 'sina', quote_symbol: 'sz161226' },
      market: 'CN', label: 'LOF/ETF', state, cnDate: '2026-12-23', now: '2026-12-23T15:30:00+08:00',
    });
    assert.strictEqual(rec.quality, 'candidate');
    assert.strictEqual(rec.is_final, null);
    assert.strictEqual(rec.evidence.quoteSource, 'sina');
    assert.strictEqual(rec.evidence.priceBasis, 'quote_candidate');
  });

  // ===== 6. #314 + F-08 盘后/午休/未来报价分类与双键去重计数 =====
  await test('#314/F-08 盘后滞后报价不误标实时、拒绝未来报价、双键 Map 按唯一证券准确判状态', async () => {
    const { classifyBondQuoteFreshness } = require('../services/convertibleBondListService');
    const { runConvertibleBondQuotesRefresh } = require('../jobs/convertibleBondQuotesRefresh');
    const tradingState = { status: 'open', isTradingNow: true, isAfterMarketClose: false };
    const lunchState = { status: 'open', isTradingNow: false, isAfterMarketClose: false };
    const afterCloseState = { status: 'open', isTradingNow: false, isAfterMarketClose: true };

    assert.strictEqual(classifyBondQuoteFreshness({ quote_time: '2026-12-23T02:00:00.000Z' }, { now: '2026-12-23T07:23:00.000Z', marketState: afterCloseState }).freshness, 'delayed', 'F-08：盘后 10:00 报价不得标为 close/realtime');
    assert.strictEqual(classifyBondQuoteFreshness({ quote_time: '2026-12-23T05:59:00.000Z' }, { now: '2026-12-23T07:23:00.000Z', marketState: afterCloseState }).freshness, 'delayed', 'F-08：盘后 13:59 报价不得标为 close/realtime');
    assert.strictEqual(classifyBondQuoteFreshness({ quote_time: '2026-12-23T07:00:05.000Z' }, { now: '2026-12-23T07:23:00.000Z', marketState: afterCloseState }).freshness, 'close');
    assert.strictEqual(classifyBondQuoteFreshness({ quote_time: '2026-12-23T03:29:00.000Z' }, { now: '2026-12-23T04:00:00.000Z', marketState: lunchState }).freshness, 'lunch_last');
    assert.strictEqual(classifyBondQuoteFreshness({ quote_time: '2026-12-23T09:00:00.000Z' }, { now: '2026-12-23T06:00:00.000Z', marketState: tradingState, hasDailyPrice: true }).freshness, 'daily', 'F-08：未来报价必须拒绝');

    const universe = [{ canonical_code: '113050.SH', stock_code: '601669.SH' }];
    const oldTime = '2026-12-23T05:50:00.000Z';
    const newTime = '2026-12-23T06:00:00.000Z';
    // 双键模拟（与真实 tencentQuote 一致）
    const dualMap = (entries) => {
      const m = new Map();
      for (const [k, v] of entries) {
        m.set(k, v);
        m.set(k.split('.')[0], v);
      }
      return m;
    };
    const oldCached = dualMap([
      ['113050.SH', { price: 110, quote_time: oldTime, fetched_at: oldTime }],
      ['601669.SH', { price: 5.0, quote_time: oldTime, fetched_at: oldTime }],
    ]);

    const allStale = await runConvertibleBondQuotesRefresh('scheduled', { now: newTime }, {
      getMarketState: async () => tradingState,
      loadDate: async () => '2026-12-22',
      loadUniverse: async () => universe,
      readCachedRealtimeQuotes: async () => oldCached,
      readRealtimeQuotes: async () => oldCached,
    });
    assert.strictEqual(allStale.ok, false, 'F-08：全为旧缓存时不得返回成功');
    assert.strictEqual(allStale.status, 'failed');
    assert.strictEqual(allStale.receivedCount, 0);

    const partialRes = await runConvertibleBondQuotesRefresh('scheduled', { now: newTime }, {
      getMarketState: async () => tradingState,
      loadDate: async () => '2026-12-22',
      loadUniverse: async () => universe,
      readCachedRealtimeQuotes: async () => oldCached,
      readRealtimeQuotes: async () => dualMap([
        ['113050.SH', { price: 112, quote_time: newTime, fetched_at: newTime }],
        ['601669.SH', { price: 5.0, quote_time: oldTime, fetched_at: oldTime }],
      ]),
    });
    assert.strictEqual(partialRes.ok, true);
    assert.strictEqual(partialRes.status, 'partial');
    assert.strictEqual(partialRes.receivedCount, 1, 'F-08：双键 Map 只得计 1 个唯一新报价证券');

    // ===== Round-2 F-08 反例 1：selectBondMarketQuote 拒绝未来报价（10:05 拒绝 13:59，改用合法 10:04:57） =====
    const { selectBondMarketQuote } = require('../services/convertibleBondQuotes');
    const now1005 = '2026-12-23T02:05:00.000Z'; // 10:05+08
    const futureQuote = { price: 888, change: 10, quote_time: '2026-12-23T05:59:00.000Z', fetched_at: now1005 }; // 13:59+08
    const validQuote = { price: 105.5, change: 1.2, quote_time: '2026-12-23T02:04:57.000Z', fetched_at: now1005 }; // 10:04:57+08
    assert.strictEqual(
      selectBondMarketQuote({ cached: new Map([['113050.SH', futureQuote]]), fresh: new Map() }, '113050.SH', '2026-12-22', { now: now1005 }),
      null,
      'F-08：仅存在未来报价时必须拒绝并返回 null'
    );
    const recovered = selectBondMarketQuote(
      { cached: new Map([['113050.SH', futureQuote]]), fresh: new Map([['113050.SH', validQuote]]) },
      '113050.SH', '2026-12-22', { now: now1005 }
    );
    assert.strictEqual(recovered.price, 105.5, 'F-08：合法新报价必须覆盖被污染的未来缓存报价');
    assert.strictEqual(
      classifyBondQuoteFreshness({ quote_time: '2026-12-22T07:01:00.000Z' }, { now: '2026-12-23T07:23:00.000Z', marketState: afterCloseState }).freshness,
      'delayed',
      'F-08：昨日 15:01 报价在今日盘后必须判为 delayed 而非 close'
    );

    // ===== Round-2 F-08 反例 2：bondListShowUpdated 按真实分类数量显示，禁止虚报实时 =====
    const blEnv = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body><div id="bond-list-updated"></div><div id="bond-list-stale"></div><div id="bond-list-rating-menu"></div><div id="bond-list-safety-menu"></div></body></html>',
      scripts: ['shared/bond-list-contract.js', 'js/presenters/bond-list-presenter.js', 'js/bond-list.js'],
      globals: { escapeHtml: s => String(s || ''), showToast: () => {} },
    });
    blEnv.window.bondListState.rows = [{}, {}];
    blEnv.window.bondListShowUpdated({
      trade_date: '2026-12-22', total: 2, quote_status: 'partial',
      bond_quote_count: 1, quote_realtime_count: 1, quote_lunch_last_count: 0, quote_close_count: 0, quote_delayed_count: 0, quote_daily_count: 1, quote_missing_count: 0,
      quote_time: '2026-12-23T02:04:57.000Z',
    });
    const txt1 = blEnv.document.getElementById('bond-list-updated').textContent;
    assert.ok(txt1.includes('1/2 条为实时') && !txt1.includes('2/2'), `F-08：1实时+1未来(日线)必须显示 1/2，实际: ${txt1}`);

    blEnv.window.bondListShowUpdated({
      trade_date: '2026-12-22', total: 2, quote_status: 'partial',
      bond_quote_count: 1, quote_realtime_count: 0, quote_lunch_last_count: 1, quote_close_count: 0, quote_delayed_count: 0, quote_daily_count: 1, quote_missing_count: 0,
      quote_time: '2026-12-23T03:30:00.000Z',
    });
    const txt2 = blEnv.document.getElementById('bond-list-updated').textContent;
    assert.ok(!txt2.includes('条为实时') && txt2.includes('午休最后价 1 只'), `F-08：1午休最后价+1日线不得报为实时，实际: ${txt2}`);

    blEnv.window.bondListShowUpdated({
      trade_date: '2026-12-22', total: 2, quote_status: 'partial',
      bond_quote_count: 1, quote_realtime_count: 0, quote_lunch_last_count: 0, quote_close_count: 1, quote_delayed_count: 0, quote_daily_count: 1, quote_missing_count: 0,
      quote_time: '2026-12-23T07:00:05.000Z',
    });
    const txt3 = blEnv.document.getElementById('bond-list-updated').textContent;
    assert.ok(!txt3.includes('条为实时') && txt3.includes('收盘 1 只'), `F-08：1收盘+1日线不得报为实时，实际: ${txt3}`);
    blEnv.close();

    // ===== Round-2 F-08 反例 3：14:00 刷新任务拒绝昨日 15:01 / 今日 10:01 过期报价，且 65 只证券仅计 1 次外采 =====
    const at1400 = '2026-12-23T06:00:00.000Z'; // 14:00+08
    const threeUniverse = [
      { canonical_code: '113050.SH', stock_code: '601669.SH' },
      { canonical_code: '113051.SH', stock_code: null },
    ];
    const yestRes = await runConvertibleBondQuotesRefresh('scheduled', { now: at1400 }, {
      getMarketState: async () => tradingState,
      loadDate: async () => '2026-12-22',
      loadUniverse: async () => threeUniverse,
      readCachedRealtimeQuotes: async () => new Map(),
      readRealtimeQuotes: async () => dualMap([
        ['113050.SH', { price: 112, quote_time: '2026-12-22T07:01:00.000Z', fetched_at: at1400 }],
        ['601669.SH', { price: 5.1, quote_time: '2026-12-22T07:01:00.000Z', fetched_at: at1400 }],
        ['113051.SH', { price: 108, quote_time: '2026-12-22T07:01:00.000Z', fetched_at: at1400 }],
      ]),
    });
    assert.strictEqual(yestRes.ok, false, 'F-08：昨日 15:01 报价不得使 14:00 刷新任务成功');
    assert.strictEqual(yestRes.status, 'failed');
    assert.strictEqual(yestRes.receivedCount, 0);
    assert.strictEqual(yestRes.expiredCount, 3);

    const stale1001Res = await runConvertibleBondQuotesRefresh('scheduled', { now: at1400 }, {
      getMarketState: async () => tradingState,
      loadDate: async () => '2026-12-22',
      loadUniverse: async () => threeUniverse,
      readCachedRealtimeQuotes: async () => new Map(),
      readRealtimeQuotes: async () => dualMap([
        ['113050.SH', { price: 112, quote_time: '2026-12-23T02:01:00.000Z', fetched_at: at1400 }],
        ['601669.SH', { price: 5.1, quote_time: '2026-12-23T02:01:00.000Z', fetched_at: at1400 }],
        ['113051.SH', { price: 108, quote_time: '2026-12-23T02:01:00.000Z', fetched_at: at1400 }],
      ]),
    });
    assert.strictEqual(stale1001Res.ok, false, 'F-08：今日 10:01 报价在 14:00 不得使刷新任务成功');
    assert.strictEqual(stale1001Res.status, 'failed');
    assert.strictEqual(stale1001Res.receivedCount, 0);
    assert.strictEqual(stale1001Res.expiredCount, 3);

    const universe65 = Array.from({ length: 65 }, (_, i) => ({
      canonical_code: `113${String(100 + i)}.SH`,
      stock_code: null,
    }));
    let callCounter = 0;
    const calls65Res = await runConvertibleBondQuotesRefresh('scheduled', { now: at1400 }, {
      getMarketState: async () => tradingState,
      loadDate: async () => '2026-12-22',
      loadUniverse: async () => universe65,
      readCachedRealtimeQuotes: async () => new Map(),
      getExternalCallStats: () => ({ total: callCounter }),
      readRealtimeQuotes: async () => {
        callCounter += 1;
        return new Map(universe65.map(u => [u.canonical_code, { price: 110, quote_time: at1400, fetched_at: at1400 }]));
      },
    });
    assert.strictEqual(calls65Res.externalCalls, 1, 'F-08：65 只证券实际 1 次外采请求时必须记为 1');
    assert.strictEqual(calls65Res.status, 'succeeded');
  });

  // ===== 7. #312 + F-07 现役 adminPaintJobs 批次关联展示 =====
  await test('#312/F-07 现役 adminPaintJobs 正确关联同批次等待共享行情与后续重试成功', async () => {
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body><table><tbody id="jobs-tbody"></tbody><tbody id="jobs-slots-tbody"></tbody><tbody id="jobs-alerts-tbody"></tbody><tbody id="jobs-alert-history-tbody"></tbody></table><div id="job-worker-status"></div><div id="jobs-summary"></div></body></html>',
      scripts: ['js/admin.js', 'js/views/admin-jobs-view.js', 'js/views/admin-settings-content-view.js'],
      globals: { escapeHtml: s => String(s || ''), showToast: () => {}, checkAuth: async () => false },
    });
    env.window.adminPaintJobs([
      { counts: [], alerts: [], workers: [], health: { emailConfigured: true } },
      { list: [] },
      {
        recent: [
          { id: 2, job: 'market_close:A股', slot_id: 99, attempt_no: 2, status: 'done', trigger_type: 'auto_retry', started_at: '2026-12-23T07:31:00Z', finished_at: '2026-12-23T07:31:05Z', detail: 'ok' },
          { id: 1, job: 'market_close:A股', slot_id: 99, attempt_no: 1, status: 'waiting_lock', trigger_type: 'scheduled', started_at: '2026-12-23T07:30:00Z', finished_at: '2026-12-23T07:30:02Z', detail: 'DATASET_LOCKED' },
        ],
      },
      { list: [] },
      { list: [] },
    ]);
    const html = env.document.getElementById('jobs-tbody').innerHTML;
    assert.ok(html.includes('已自动重试成功'), `现役表格缺少已自动重试成功状态: ${html}`);
    assert.ok(html.includes('同批已重试成功'), `现役表格缺少同批次关联提示: ${html}`);
    assert.ok(html.includes('批次#99'));
    assertSettledUI(env);
    env.close();

    // F-07 Round-2 反例：跨进程协调锁超时后必须抛 DATASET_LOCKED，严禁无锁继续采集
    const { pool } = require('../db');
    const mcRepo = require('../repositories/marketCloseRepository');
    const { withCrossProcessQuoteLock } = require('../jobs/marketClose');
    const origConnect = pool.connect;
    const origTryLock = mcRepo.tryAcquireQuoteLock;
    let released = false;
    let fnCalled = false;
    pool.connect = async () => ({ release: () => { released = true; } });
    mcRepo.tryAcquireQuoteLock = async () => ({ rows: [{ ok: false }] });
    try {
      let caught = null;
      try {
        await withCrossProcessQuoteLock('tencent_quote:2026-12-23:CN', async () => {
          fnCalled = true;
          return 'should-not-run';
        }, { waitMs: 60, pollMs: 15 });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'F-07：未获得协调锁时必须抛错而非无锁执行');
      assert.strictEqual(caught.code, 'DATASET_LOCKED');
      assert.strictEqual(caught.retryable, true);
      assert.strictEqual(fnCalled, false, 'F-07：未获锁严禁调用采集函数');
      assert.strictEqual(released, true, 'F-07：超时后必须释放数据库连接');
    } finally {
      pool.connect = origConnect;
      mcRepo.tryAcquireQuoteLock = origTryLock;
    }
  });

  // ===== 8. #299 + F-03/F-04 新股提醒调度、跨周末措辞与接口 =====
  await test('#299/F-03/F-04 盘前独立调度、跨周末文案与应用层接缝', async () => {
    const { previousCnTradingDate, buildIpoListingReminderPlan } = require('../application/ipoListingReminderService');
    const { getJobDefinition } = require('../services/jobDefinitions');
    const ipoDef = getJobDefinition('ipo_calendar_refresh');
    assert.ok(
      (ipoDef.additionalSchedules || []).some(s => s.mode === 'listing_reminders' && s.hour === 8 && s.minute === 15),
      'F-04：必须注册 08:15 盘前独立提醒调度'
    );
    // F-04 Round-2 反例：08:15 listing_reminders 槽位必须解除晚间日报的三个当日数据集依赖
    assert.deepStrictEqual(ipoDef.modeDependencyCodes?.listing_reminders, []);
    assert.deepStrictEqual(ipoDef.modeDatasetDependencies?.listing_reminders, []);
    assert.deepStrictEqual(ipoDef.modeReadinessDatasetDependencies?.listing_reminders, []);
    const { datasetDependencyState } = require('../services/jobScheduleSlots');
    const reminderSlot = { job_code: 'ipo_calendar_refresh', request_payload: { mode: 'listing_reminders' }, business_date: '2026-12-23' };
    const dsState = await datasetDependencyState(reminderSlot, ipoDef);
    assert.strictEqual(dsState.ready, true, 'F-04：listing_reminders 领取时不得被日报数据集阻塞');
    assert.strictEqual(dsState.hasRequirements, false);
    const rsState = await datasetDependencyState(reminderSlot, ipoDef, { readiness: true });
    assert.strictEqual(rsState.ready, true, 'F-04：listing_reminders 就绪检查也不得被日报数据集阻塞');
    assert.strictEqual(rsState.hasRequirements, false);
    assert.strictEqual(previousCnTradingDate('2026-12-28'), '2026-12-25');
    const monSample = [
      { instrument_id: 5001, security_code: '301888', security_name: '周一新股', market_code: 'CN', ipo_status: 'listed', listing_date: '2026-12-28', listing_date_is_estimated: false },
    ];
    const friEve = buildIpoListingReminderPlan(monSample, new Date('2026-12-25T10:30:00.000Z'));
    assert.strictEqual(friEve.length, 1);
    assert.ok(friEve[0].summary.includes('下一交易日'), `F-04：周五晚间提醒周一上市应表述为下一交易日，实际为: ${friEve[0].summary}`);

    const tueSample = [
      { instrument_id: 5002, security_code: '301889', security_name: '周二新股', market_code: 'CN', ipo_status: 'listed', listing_date: '2026-12-29', listing_date_is_estimated: false },
    ];
    const monEve = buildIpoListingReminderPlan(tueSample, new Date('2026-12-28T10:30:00.000Z'));
    assert.ok(monEve[0].summary.includes('明日'));

    // 真实 Express + client.js 订阅接口验证
    const subSvc = require('../application/securityEventSubscriptionService');
    const origRead = subSvc.read;
    const origSave = subSvc.save;
    const { pool } = require('../db');
    const origPoolQuery = pool.query;
    let store = { revision: 0, rules: [] };
    subSvc.read = async () => ({ revision: store.revision, rules: [...store.rules] });
    subSvc.save = async (_sid, { expectedRevision, rules }) => {
      assert.strictEqual(expectedRevision, store.revision);
      store = { revision: store.revision + 1, rules: [...rules] };
      return store;
    };
    pool.query = async (sql) => {
      if (String(sql).includes('FROM users')) {
        return { rows: [{ username: 'tester', role: 'user', status: 'active', auth_version: 1, permissions: [], subject_identity: TOXIC_FIXTURES.HEX64_SUBJECT_ID }] };
      }
      return { rows: [] };
    };
    try {
      const ipoRouter = require('../routes/ipo');
      await withExpressBridge(
        (app) => {
          app.use('/api/ipo', (req, _res, next) => {
            req.session = { user: 'tester', subjectId: TOXIC_FIXTURES.HEX64_SUBJECT_ID, authVersion: 1 };
            next();
          }, ipoRouter);
        },
        async (bridge) => {
          const env = bootFrontendEnv({
            html: '<!DOCTYPE html><html><body></body></html>',
            scripts: ['js/api/client.js'],
            fetch: bridge.fetch,
          });
          const r1 = await env.window.siteApi.post('/api/ipo/listing-reminders/5001', { subscribed: true });
          assert.strictEqual(r1.ok, true);
          assert.strictEqual(r1.payload.subscribed, true);
          const r2 = await env.window.siteApi.get('/api/ipo/listing-reminders');
          assert.deepStrictEqual(r2.payload.instrumentIds, ['5001']);
          env.close();
        }
      );
    } finally {
      pool.query = origPoolQuery;
      subSvc.read = origRead;
      subSvc.save = origSave;
    }
  });

  // ===== 9. #303 金额分组实时示例与今日涨跌口径提示 =====
  await test('#303 buildChangeTipHtml 清晰提示当前千分位/万分位显示方式', async () => {
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body></body></html>',
      scripts: ['js/utils.js', 'shared/core-tables.js'],
      globals: { escapeHtml: s => String(s || ''), fmt: v => String(v) },
    });
    env.window.setAmountGroupSize(4);
    const tip4 = env.window.buildChangeTipHtml(1234.56, 1.41, 1000, 0, 234.56, null, 0, null, false, [], null, { complete: true });
    assert.ok(tip4.includes('万分位') && tip4.includes('1,2345.67'));
    env.window.setAmountGroupSize(3);
    const tip3 = env.window.buildChangeTipHtml(1234.56, 1.41, 1000, 0, 234.56, null, 0, null, false, [], null, { complete: true });
    assert.ok(tip3.includes('千分位') && tip3.includes('12,345.67'));
    assertSettledUI(env);
    env.close();
  });

  // ===== 10. 港股 00819 与 A 股 000819 跨市场严格身份核验 + 统一归一 + 脏 ID 顺序无关 + 前端冲突优先级 =====
  await test('F-01~F-09 港股 00819/00700/000001 统一形近字与繁简归一、无效名拦截、双向补零反例、完整导入链路与前端休市/原因区分', async () => {
    const repo = require('../repositories/effectivePriceRepository');
    const origDaily = repo.listRecentDailyPriceCandidates;
    const origCache = repo.listQuoteCacheCandidates;
    const origPos = repo.listPositionPriceCache;
    const origInst = repo.listInstrumentIdentityCandidates;
    const origJobs = repo.listCloseJobStatuses;
    const marketState = require('../services/marketState');
    const origMarketState = marketState.getMarketState;
    const { pool } = require('../db');
    const origPoolQuery = pool.query;
    const secId = require('../services/securityIdentity');
    const epPath = require.resolve('../services/effectivePrice');
    const accDbPath = require.resolve('../db/accounts');
    const today = require('../../public/shared/core-date').todayInZone('Asia/Shanghai');
    const nowAt = new Date(`${today}T03:00:00.000Z`);

    const masterRows = [
      { instrument_id: 14519, canonical_code: '00819.HK', name: '天能动力', asset_class: 'stock', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'hk00819' },
      { instrument_id: 155714, canonical_code: '000819.SZ', name: '岳阳兴长', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sz000819' },
      { instrument_id: 70001, canonical_code: '00700.HK', name: '腾讯控股', asset_class: 'stock', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'hk00700' },
      { instrument_id: 70002, canonical_code: '000700.SZ', name: '模塑科技', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sz000700' },
      { instrument_id: 2001, canonical_code: '000001.SZ', name: '平安银行', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sz000001' },
      { instrument_id: 2002, canonical_code: '000001.SH', name: '上证指数', asset_class: 'index', market: 'CN', exchange_code: 'SSE', currency_code: 'CNY', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'sh000001' },
    ];
    marketState.getMarketState = async ({ market, businessDate }) => ({
      market, businessDate, status: 'open', sessionType: 'full_day', closeTime: '16:00',
      isOpen: true, isTradingNow: true, isAfterMarketClose: false,
    });
    // effectivePrice/accounts 在加载时会解构捕获 getMarketState，重加载以确保走本用例时钟与开市状态。
    delete require.cache[epPath];
    delete require.cache[accDbPath];
    const { resolveEffectivePrices, priceKey, subjectLookupKey } = require(epPath);
    const { applyUnifiedValuation, buildInstrumentIdMap } = require(accDbPath);
    const defaultDailyRows = [
      { code: '00819', market: 'HK', date: '2026-12-23', price: 2.895, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' },
      { code: '000819', market: 'CN', date: '2026-12-23', price: 11.01, quality: 'confirmed', is_final: true, source: 'market_close_task:A股' },
      { code: '00700', market: 'HK', date: '2026-12-23', price: 340, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' },
      { code: '000001', market: 'CN', date: '2026-12-23', price: 11.2, quality: 'confirmed', is_final: true, source: 'market_close_task:A股' },
    ];
    const defaultCacheRows = [
      { code: '00819', symbol: 'hk00819', source: 'tencent', market: 'hk', name: '天能动力', price: 2.94, change: 1.55, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) },
      { code: '000819', symbol: 'sz000819', source: 'tencent', market: 'sz', name: '岳阳兴长', price: 10.91, change: -0.91, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) },
      { code: '00700', symbol: 'hk00700', source: 'tencent', market: 'hk', name: '腾讯控股', price: 345, change: 1.47, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) },
      { code: '000700', symbol: 'sz000700', source: 'tencent', market: 'sz', name: '模塑科技', price: 18.53, change: 0.2, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) },
      { code: '000001', symbol: 'sz000001', source: 'tencent', market: 'sz', name: '平安银行', price: 11.45, change: 2.23, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) },
      { code: '000001', symbol: 'sh000001', source: 'tencent', market: 'sh', name: '上证指数', price: 3400, change: 0.5, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) },
    ];
    repo.listRecentDailyPriceCandidates = async () => ({ rows: defaultDailyRows });
    repo.listQuoteCacheCandidates = async () => ({ rows: defaultCacheRows });
    repo.listPositionPriceCache = async () => ({ rows: [] });
    repo.listCloseJobStatuses = async () => ({ rows: [] });
    repo.listInstrumentIdentityCandidates = async () => ({ rows: masterRows });
    pool.query = async () => ({ rows: masterRows });

    try {
      // 1) F-05/F-07 统一名称归一直接断言（含无效空归一名称与单字子串拦截）
      assert.strictEqual(secId.namesCompatible('天能动\u30ab', '天能动力'), true);
      assert.strictEqual(secId.namesCompatible('天能動力', '天能动力'), true);
      assert.strictEqual(secId.namesCompatible('岳陽興長', '天能动力'), false);
      assert.strictEqual(secId.namesCompatible('中国移动', '天能动力'), false);
      assert.strictEqual(secId.namesCompatible('模塑科枝', '腾讯控股'), false);
      assert.strictEqual(secId.namesCompatible('模塑科枝', '模塑科技'), false);
      for (const bad of ['ST', '退', '港股', 'N', 'C', 'A']) {
        assert.strictEqual(secId.namesCompatible(bad, '天能动力'), false, `F-07 无效/过短名称不得兼容: ${bad}`);
        assert.strictEqual(secId.namesCompatible(bad, '上证指数'), false, `F-07 无效/过短名称不得兼容: ${bad}`);
      }
      assert.strictEqual(secId.namesCompatible('', '天能动力'), true, '原始名称真正为空表示未提供名称证据');

      // 2) F-03 完整六位补零代码导入链路 normalizeImportedItems + detectCodeNameConflicts
      const imported = await secId.normalizeImportedItems([
        { code: '000819', name: '天能动\u30ab', market: '港股', quantity: 100 },
        { code: '000819', name: '天能動力', market: '港股', quantity: 100 },
        { code: '00819', name: '岳陽興長', market: '港股', quantity: 100 },
        { code: '000819', name: '中国移动', market: '港股', quantity: 100 },
        { code: '000819', name: 'ST', market: '港股', quantity: 100 },
      ], async () => ({ rows: masterRows }));
      assert.strictEqual(imported[0].code, '00819', 'F-03 六位补零+OCR假名应自动转为 00819');
      assert.strictEqual(Boolean(imported[0]._identityConflict), false);
      assert.strictEqual(imported[1].code, '00819', 'F-03 六位补零+繁体应自动转为 00819');
      assert.strictEqual(Boolean(imported[1]._identityConflict), false);
      assert.strictEqual(Boolean(imported[2]._identityConflict), true, 'F-03 00819 冒名岳陽興長必须标冲突');
      assert.strictEqual(Boolean(imported[3]._identityConflict), true, 'F-03 000819 冒名中国移动必须标冲突');
      assert.strictEqual(Boolean(imported[4]._identityConflict), true, 'F-07 无效名称 ST 必须标冲突');

      // 3) F-01/F-07 正向允许与全量反向毒丸拦截（含 ST/退/港股/N/C 与股票/指数同码）
      const positiveCases = [
        { code: '00819', name: '天能动力', instrumentId: 14519 },
        { code: '00819', name: '天能动\u30ab', instrumentId: 14519 },
        { code: '00819', name: '天能動力' },
      ];
      for (const s of positiveCases) {
        const res = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode: 'current',
          query: async () => ({ rows: [] }),
          subjects: [{ ...s, market: '港股', subtype: '股票' }],
        });
        assert.strictEqual(res.prices.get(priceKey('HK', '00819')).price, 2.94, `${s.code} ${s.name}`);
        assert.strictEqual(res.prices.get(priceKey('HK', '00819')).instrumentId, 14519);
        assert.strictEqual(res.missing.length, 0);
      }

      const imposterCases = [
        { code: '00819', name: '岳阳兴长', market: '港股', subtype: '股票', instrumentId: 14519 },
        { code: '00819', name: '岳陽興長', market: '港股', subtype: '股票', instrumentId: 14519 },
        { code: '00819', name: '中国移动', market: '港股', subtype: '股票', instrumentId: 14519 },
        { code: '000819', name: '岳阳兴長', market: '港股', subtype: '股票' },
        { code: '00700', name: '模塑科技', market: '港股', subtype: '股票' },
        { code: '00700', name: '模塑科枝', market: '港股', subtype: '股票' },
        // F-07 无效剥离名称（无 ID）
        { code: '00819', name: 'ST', market: '港股', subtype: '股票' },
        { code: '00819', name: '退', market: '港股', subtype: '股票' },
        { code: '00819', name: '港股', market: '港股', subtype: '股票' },
        { code: '00819', name: 'N', market: '港股', subtype: '股票' },
        { code: '00819', name: 'C', market: '港股', subtype: '股票' },
        // F-07 股票/指数同码 000001 无效名称严禁取上证指数 3400
        { code: '000001', name: 'ST', market: '沪市', subtype: '' },
        { code: '000001', name: '退', market: '沪市', subtype: '' },
        { code: '000001', name: '港股', market: '沪市', subtype: '' },
        // F-08 反向跨市场错标：000819 标为深市但名称为天能动力（无ID/港股ID/A股ID）
        { code: '000819', name: '天能动力', market: '深市', subtype: '股票' },
        { code: '000819', name: '天能动\u30ab', market: '深市', subtype: '股票', instrumentId: 14519 },
        { code: '000819', name: '天能動力', market: '深市', subtype: '股票', instrumentId: 155714 },
        { code: '000819', name: '中国移动', market: '深市', subtype: '股票' },
      ];
      for (const s of imposterCases) {
        const pos = [{ id: `imp-${s.code}`, code: s.code, name: s.name, market: s.market, subtype: s.subtype, instrument_id: s.instrumentId || null, quantity: 6000, price: 2.895 }];
        const val = await applyUnifiedValuation({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          positions: pos, query: async () => ({ rows: [] }),
          hkRate: 0.9, hkRateConfirmed: true, asOf: today,
        });
        assert.strictEqual(pos[0].price, null, `F-01/07/08 不得取价: ${s.code} ${s.market} ${s.name}`);
        assert.strictEqual(pos[0].priceMissingReason, 'identity_conflict', `应标 identity_conflict: ${s.code} ${s.market} ${s.name}`);
        assert.strictEqual(val.marketValue, 0, `不得计入市值: ${s.code} ${s.market} ${s.name}`);
        assert.strictEqual(val.valuation.complete, false, `不得标完整: ${s.code} ${s.market} ${s.name}`);
        assert.strictEqual(val.valuation.missingCount, 1, `F-06 缺价不得重复计数: ${s.code} ${s.market} ${s.name}`);
      }
      // 正常深市 000819 岳阳兴长仍正常取价 10.91
      const validSzRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '000819', name: '岳阳兴长', market: '深市', subtype: '股票' }],
      });
      assert.strictEqual(validSzRes.prices.get(priceKey('CN', '000819')).price, 10.91);

      // buildInstrumentIdMap 同口径校验
      const idMap = await buildInstrumentIdMap([
        { id: 'ok-kana', code: '00819', name: '天能动\u30ab', market: '港股', subtype: '股票' },
        { id: 'ok-trad', code: '00819', name: '天能動力', market: '港股', subtype: '股票' },
        { id: 'bad-trad', code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' },
        { id: 'bad-st', code: '00819', name: 'ST', market: '港股', subtype: '股票' },
        { id: 'bad-rev', code: '000819', name: '天能动力', market: '深市', subtype: '股票' },
        { id: 'bad-typo', code: '00700', name: '模塑科枝', market: '港股', subtype: '股票' },
      ]);
      assert.strictEqual(idMap.get('ok-kana'), 14519);
      assert.strictEqual(idMap.get('ok-trad'), 14519);
      assert.strictEqual(idMap.get('bad-trad'), null);
      assert.strictEqual(idMap.get('bad-st'), null);
      assert.strictEqual(idMap.get('bad-rev'), null);
      assert.strictEqual(idMap.get('bad-typo'), null);

      // 4) F-02 同批脏 ID 正反顺序结果完全一致
      const goodSub = { code: '00819', name: '天能动力', market: '港股', subtype: '股票', instrumentId: 14519 };
      const badSub = { code: '00819', name: '岳阳兴长', market: '港股', subtype: '股票', instrumentId: 14519 };
      for (const pair of [[goodSub, badSub], [badSub, goodSub]]) {
        const bothRes = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode: 'current',
          query: async () => ({ rows: [] }),
          subjects: pair,
        });
        assert.strictEqual(bothRes.prices.get(subjectLookupKey(goodSub, pair)).price, 2.94);
        assert.strictEqual(bothRes.prices.has(subjectLookupKey(badSub, pair)), false);
        assert.strictEqual(bothRes.status.complete, false);
        assert.strictEqual(bothRes.status.missingCount, 1);
      }

      // 5) F-08 单侧主档与无主档组合：
      // 5a) 仅有 000819.SZ 缺 00819.HK 时，返回 identity_master_missing 并阻断日价回退
      repo.listInstrumentIdentityCandidates = async () => ({ rows: masterRows.filter(r => r.instrument_id !== 14519) });
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '00819', market: 'HK', date: today, price: 2.895, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' }],
      });
      const missingHkMasterRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '00819', name: '天能动力', market: '港股', subtype: '股票' }],
      });
      assert.strictEqual(missingHkMasterRes.prices.size, 0);
      assert.strictEqual(missingHkMasterRes.status.complete, false);
      assert.strictEqual(missingHkMasterRes.missing[0].reason, 'identity_master_missing');

      // 5b) 仅有 00819.HK 缺 000819.SZ 时，岳陽興長仍必须被拦截（同批天能动力正常取 2.94）
      repo.listInstrumentIdentityCandidates = async () => ({ rows: masterRows.filter(r => r.instrument_id !== 155714) });
      repo.listRecentDailyPriceCandidates = async () => ({ rows: defaultDailyRows });
      const hkOnlyPair = [
        { code: '00819', name: '天能动力', market: '港股', subtype: '股票' },
        { code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' },
      ];
      const hkOnlyRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: hkOnlyPair,
      });
      assert.strictEqual(hkOnlyRes.prices.get(subjectLookupKey(hkOnlyPair[0], hkOnlyPair)).price, 2.94);
      assert.strictEqual(hkOnlyRes.prices.has(subjectLookupKey(hkOnlyPair[1], hkOnlyPair)), false);
      assert.strictEqual(hkOnlyRes.missing[0].reason, 'identity_conflict');

      // 5c) 两个主档均不存在时，实时缓存中名称为天能动力也不得被岳陽興長借用
      repo.listInstrumentIdentityCandidates = async () => ({ rows: [] });
      const noMasterRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' }],
      });
      assert.strictEqual(noMasterRes.prices.size, 0);
      assert.strictEqual(noMasterRes.status.complete, false);
      assert.strictEqual(noMasterRes.missing[0].reason, 'identity_conflict');

      // 5d) F-08 残留：两主档均无、无实时缓存、仅存在 confirmed 日价（以及叠加前一日未确认岳陽興長 candidate 日价、正反序）时，
      // 均不得以 岳陽興長 取得 2.91 或标完整
      repo.listQuoteCacheCandidates = async () => ({ rows: [] });
      const todayTianNengDaily = { code: '00819', name: '天能动力', market: 'HK', date: today, price: 2.91, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' };
      const prevYueYangCand = { code: '00819', name: '岳陽興長', market: 'HK', date: '2026-12-23', price: 9.90, quality: 'candidate', is_final: false, source: 'market_close_task:港股' };
      for (const dailySet of [[todayTianNengDaily], [todayTianNengDaily, prevYueYangCand], [prevYueYangCand, todayTianNengDaily]]) {
        repo.listRecentDailyPriceCandidates = async () => ({ rows: dailySet });
        for (const mode of ['current', 'historical']) {
          const noMasterDaily = await resolveEffectivePrices({
            username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
            asOf: today, at: nowAt.toISOString(), mode,
            query: async () => ({ rows: [] }),
            subjects: [{ code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' }],
          });
          assert.strictEqual(noMasterDaily.prices.size, 0, `F-08 无主档无缓存 ${mode} (${dailySet.length}) 不得取日价 2.91`);
          assert.strictEqual(noMasterDaily.status.complete, false);
          assert.strictEqual(noMasterDaily.missing[0].reason, 'identity_conflict');
        }
      }
      // 日价无 name 且无主档时，跨市场 5 位代码同样不得提升为完整估值
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '00819', market: 'HK', date: today, price: 2.91, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' }],
      });
      const noMasterNamelessDaily = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' }],
      });
      assert.strictEqual(noMasterNamelessDaily.prices.size, 0);
      assert.strictEqual(noMasterNamelessDaily.status.complete, false);
      assert.strictEqual(noMasterNamelessDaily.missing[0].reason, 'identity_master_missing');

      // 5d-2) F-08 第五轮补齐：无主档时实时行情名称为空（99887）、私有锚点（nav_import_anchor）与持仓缓存（positions.price）均须拦截
      repo.listInstrumentIdentityCandidates = async () => ({ rows: [] });
      repo.listRecentDailyPriceCandidates = async () => ({ rows: [] });
      repo.listQuoteCacheCandidates = async () => ({
        rows: [{ code: '99887', symbol: 'hk99887', source: 'tencent', market: 'hk', name: '', price: 2.91, change: 0, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) }],
      });
      const emptyCacheNameRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '99887', name: '岳陽興長', market: '港股', subtype: '股票' }],
      });
      assert.strictEqual(emptyCacheNameRes.prices.size, 0, 'F-08 无主档空名称实时行情不得取价');
      assert.strictEqual(emptyCacheNameRes.status.complete, false);
      assert.strictEqual(emptyCacheNameRes.missing[0].reason, 'identity_master_missing');
      // 私有导入锚点与持仓缓存名称冲突均须拦截
      repo.listQuoteCacheCandidates = async () => ({ rows: [] });
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '00819', name: '天能动力', market: 'HK', date: today, price: 2.91, quality: 'confirmed', is_final: true, source: 'nav_import_anchor', username: 'tester', account_name: TOXIC_FIXTURES.HEX64_ACCOUNT_ID }],
      });
      for (const mode of ['current', 'historical']) {
        const anchorRes = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode,
          query: async () => ({ rows: [] }),
          subjects: [{ code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' }],
        });
        assert.strictEqual(anchorRes.prices.size, 0, `F-08 私有锚点名称冲突(${mode})不得返回参考价`);
        assert.strictEqual(anchorRes.missing[0].reason, 'identity_conflict');
      }
      repo.listRecentDailyPriceCandidates = async () => ({ rows: [] });
      repo.listPositionPriceCache = async () => ({
        rows: [{ code: '00819', name: '天能动力', price: 2.91, quantity: 100, subtype: '港股' }],
      });
      const posCacheConflictRes = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '00819', name: '岳陽興長', market: '港股', subtype: '股票' }],
      });
      assert.strictEqual(posCacheConflictRes.prices.size, 0, 'F-08 持仓缓存名称冲突不得返回参考价');
      assert.strictEqual(posCacheConflictRes.missing[0].reason, 'identity_conflict');
      repo.listPositionPriceCache = async () => ({ rows: [] });

      // SQL 仿真查询器：严格按 SQL 参数（codeSet/nameSet/table）过滤，严禁无条件返回全量主档掩盖漏查。
      const sqlFaithfulQuery = (instrumentsData, cacheData = [], dailyData = []) => async (sql, params = []) => {
        const s = String(sql || '');
        if (/FROM core\.instruments/i.test(s)) {
          const digitsParam = new Set((params[0] || []).map(String));
          const namesParam = new Set((params[1] || []).map(v => String(v).replace(/\s+/g, '')));
          return {
            rows: instrumentsData.filter(r => {
              const d = String(r.canonical_code || '').replace(/\D/g, '');
              const n = String(r.name || '').replace(/\s+/g, '');
              return digitsParam.has(d) || namesParam.has(n);
            }),
          };
        }
        if (/FROM market_quote_cache/i.test(s)) {
          const codes = new Set((params[0] || []).map(String));
          const mkts = new Set((params[1] || []).map(v => String(v).toLowerCase()));
          return {
            rows: cacheData.filter(r => codes.has(String(r.code)) && mkts.has(String(r.market || '').toLowerCase()) && r.name)
              .map(r => ({ name: r.name })),
          };
        }
        if (/FROM daily_prices/i.test(s)) {
          const codes = new Set((params[0] || []).map(String));
          const mkt = String(params[1] || '').toUpperCase();
          return {
            rows: dailyData.filter(r => codes.has(String(r.code)) && String(r.market || '').toUpperCase() === mkt
              && r.quality === 'confirmed' && r.is_final === true && r.name)
              .map(r => ({ name: r.name })),
          };
        }
        return { rows: [] };
      };

      // 5e) F-10 同名 A/H 双上市（海信家电/三花智控/钧达股份）：明确 .SZ/深市/CNY 或无港股提示时严禁改为港股；
      // 矛盾输入（000921.SZ+深市+HKD / 000921.SZ+港股+HKD / 00921.HK+深市+CNY）在 applyTrade 写入前必须拒绝且零写库！
      const dualMasters = [
        { canonical_code: '000921.SZ', name: '海信家电', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { canonical_code: '00921.HK', name: '海信家电', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
        { canonical_code: '002050.SZ', name: '三花智控', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { canonical_code: '02050.HK', name: '三花智控', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
        { canonical_code: '002865.SZ', name: '钧达股份', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { canonical_code: '02865.HK', name: '钧达股份', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
      ];
      const dualQuery = sqlFaithfulQuery(dualMasters);
      const dualImported = await secId.normalizeImportedItems([
        { code: '000921.SZ', name: '海信家电', market: '深市', quote_currency: 'CNY' },
        { code: '000921.SZ', name: '海信家電', market: '深市', quote_currency: 'CNY' },
        { code: '002050.SZ', name: '三花智控', market: '深市', quote_currency: 'CNY' },
        { code: '002865.SZ', name: '钧达股份', market: '深市', quote_currency: 'CNY' },
        { code: '000921', name: '海信家电' },
        { code: '000921', name: '海信家电', market: '港股', quote_currency: 'HKD' },
      ], dualQuery);
      assert.strictEqual(dualImported[0].code, '000921', 'F-10 000921.SZ 海信家电不得转港股');
      assert.strictEqual(dualImported[1].code, '000921', 'F-10 000921.SZ 海信家電不得转港股');
      assert.strictEqual(dualImported[2].code, '002050', 'F-10 002050.SZ 三花智控不得转港股');
      assert.strictEqual(dualImported[3].code, '002865', 'F-10 002865.SZ 钧达股份不得转港股');
      assert.strictEqual(dualImported[4].code, '000921', 'F-10 无明确港股提示的同名双上市不得转港股');
      assert.strictEqual(dualImported[5].code, '00921', 'F-10 明确港股/HKD 时允许归一为 00921');
      assert.strictEqual(dualImported[5].quote_currency, 'HKD');

      const { applyTrade } = require('../services/tradeLedger');
      let tradeDbWrites = 0;
      const fakeClient = {
        query: async (sql) => {
          if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(String(sql || ''))) tradeDbWrites++;
          return { rows: [] };
        },
      };
      for (const badTrade of [
        { code: '000921.SZ', name: '海信家电', market: '深市', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today },
        { code: '000921.SZ', name: '海信家电', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today },
        { code: '000921.SZ', name: '海信家电', market: '沪市', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 100, date: today },
        { code: '00921.HK', name: '海信家电', market: '深市', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 100, date: today },
        { code: '600000', name: '浦发银行', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today },
        { code: '600000', name: '浦发银行', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today },
      ]) {
        await assert.rejects(
          () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, badTrade, fakeClient, 0),
          (err) => err && err.status === 400 && /冲突/.test(err.message),
          `F-10 矛盾交易必须在写库前拒绝: ${badTrade.code} ${badTrade.market} ${badTrade.quote_currency}`
        );
      }
      assert.strictEqual(tradeDbWrites, 0, 'F-10 矛盾交易不得触发任何数据库写入');

      // F-10 裸代码与主档市场冲突（600000 浦发银行+未填市场+HKD / 000819 岳阳兴长+港股+HKD / 00819 天能动力+深市+CNY）
      const bareConflictQuery = sqlFaithfulQuery([
        { canonical_code: '600000.SH', name: '浦发银行', market: 'CN', exchange_code: 'SSE', currency_code: 'CNY' },
        { canonical_code: '000819.SZ', name: '岳阳兴长', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { canonical_code: '00819.HK', name: '天能动力', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
      ]);
      const bareConflicts = await secId.detectCodeNameConflicts([
        { code: '600000', name: '浦发银行', quote_currency: 'HKD' },
        { code: '600000', name: '浦发银行', market: '港股', quote_currency: 'HKD' },
        { code: '000819', name: '岳阳兴长', market: '港股', quote_currency: 'HKD' },
        { code: '00819', name: '天能动力', market: '深市', quote_currency: 'CNY' },
        { code: '600000', name: '浦发银行', market: '沪市', quote_currency: 'CNY' },
      ], bareConflictQuery);
      assert.strictEqual(Boolean(bareConflicts[0]._identityConflict), true, 'F-10 600000 浦发银行 + HKD 必须阻断');
      assert.strictEqual(Boolean(bareConflicts[1]._identityConflict), true, 'F-10 600000 浦发银行 + 港股 + HKD 必须阻断');
      assert.strictEqual(Boolean(bareConflicts[2]._identityConflict), true, 'F-10 000819 岳阳兴长 + 港股 + HKD 必须阻断');
      assert.strictEqual(Boolean(bareConflicts[3]._identityConflict), true, 'F-10 00819 天能动力 + 深市 + CNY 必须阻断');
      assert.strictEqual(Boolean(bareConflicts[4]._identityConflict), false, 'F-10 600000 浦发银行 + 沪市 + CNY 正常放行');

      // 5f) F-11 跨语种英文主档（07489.HK 岚图汽车 vs VOYAH Automotive ...）：
      // 通过 SQL 仿真查询验证导入、buildInstrumentIdMap、当前估值与历史估值全链路一致；冒名 中国移动 与未确认别名仍拒绝！
      const voyahMaster = [
        { instrument_id: 16231, canonical_code: '07489.HK', name: 'VOYAH Automotive Technology Co., Ltd. - H Shares', asset_class: 'stock', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD', source_code: 'tencent', identifier_type: 'quote_symbol', identifier_value: 'hk07489' },
      ];
      const voyahCache = [{ code: '07489', symbol: 'hk07489', source: 'tencent', market: 'hk', name: '岚图汽车', price: 1.19, change: 3.93, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) }];
      const voyahDaily = [{ code: '07489', name: '岚图汽车', market: 'HK', date: '2026-12-23', price: 1.145, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' }];
      const voyahSqlQuery = sqlFaithfulQuery(voyahMaster, voyahCache, voyahDaily);
      repo.listInstrumentIdentityCandidates = async () => ({ rows: voyahMaster });
      repo.listQuoteCacheCandidates = async () => ({ rows: voyahCache });
      repo.listRecentDailyPriceCandidates = async () => ({ rows: voyahDaily });
      const prevPoolQuery = pool.query;
      pool.query = async (sql, params) => {
        const s = String(sql || '');
        if (/FROM core\.instruments/i.test(s)) return { rows: voyahMaster };
        return voyahSqlQuery(sql, params);
      };
      try {
        const voyahIdMap = await buildInstrumentIdMap([
          { id: 'v-ok', code: '07489', name: '岚图汽车', market: '港股', subtype: '股票' },
          { id: 'v-bad', code: '07489', name: '中国移动', market: '港股', subtype: '股票' },
        ]);
        assert.strictEqual(voyahIdMap.get('v-ok'), 16231, 'F-11 buildInstrumentIdMap 应通过可信别名关联 16231');
        assert.strictEqual(voyahIdMap.get('v-bad'), null, 'F-11 冒名中国移动不得关联 16231');
      } finally {
        pool.query = prevPoolQuery;
      }
      const voyahImport = await secId.normalizeImportedItems([
        { code: '07489', name: '岚图汽车', market: '港股' },
        { code: '07489', name: '中国移动', market: '港股' },
      ], voyahSqlQuery);
      assert.strictEqual(Boolean(voyahImport[0]._identityConflict), false, 'F-11 导入应放行有可信别名佐证的 07489 岚图汽车');
      assert.strictEqual(Boolean(voyahImport[1]._identityConflict), true, 'F-11 导入必须拦截冒名 07489 中国移动');

      const voyahOk = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '07489', name: '岚图汽车', market: '港股', subtype: '股票', instrumentId: 16231 }],
      });
      assert.strictEqual(voyahOk.prices.get(priceKey('HK', '07489')).price, 1.19, 'F-11 岚图汽车英文主档+中文缓存佐证必须正常取价');
      assert.strictEqual(voyahOk.prices.get(priceKey('HK', '07489')).instrumentId, 16231);
      const voyahHist = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: '2026-12-23', at: '2026-12-23T09:00:00.000Z', mode: 'historical',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '07489', name: '岚图汽车', market: '港股', subtype: '股票', instrumentId: 16231 }],
      });
      assert.strictEqual(voyahHist.prices.get(priceKey('HK', '07489')).price, 1.145, 'F-11 岚图汽车历史估值应正常取价');
      // 未确认 candidate 日价不得作为英文主档跨语种别名佐证
      repo.listQuoteCacheCandidates = async () => ({ rows: [] });
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '07489', name: '岚图汽车', market: 'HK', date: '2026-12-23', price: 1.145, quality: 'candidate', is_final: false, source: 'market_close_task:港股' }],
      });
      const voyahUnconfirmedAlias = await resolveEffectivePrices({
        username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        asOf: today, at: nowAt.toISOString(), mode: 'current',
        query: async () => ({ rows: [] }),
        subjects: [{ code: '07489', name: '岚图汽车', market: '港股', subtype: '股票', instrumentId: 16231 }],
      });
      assert.strictEqual(voyahUnconfirmedAlias.prices.size, 0, 'F-08/F-11 未确认 candidate 日价不得为英文主档背书');
      assert.strictEqual(voyahUnconfirmedAlias.missing[0].reason, 'identity_conflict');

      // 5g) F-12 混合名称歧义检查（SQL 严格按参数过滤）：单独导入、批量、反序均拦截，且携带 ID 也不得绕过
      repo.listInstrumentIdentityCandidates = async () => ({ rows: masterRows });
      repo.listQuoteCacheCandidates = async () => ({ rows: defaultCacheRows });
      repo.listRecentDailyPriceCandidates = async () => ({ rows: defaultDailyRows });
      const strictMasterSql = sqlFaithfulQuery(masterRows);
      for (const mixedItem of [
        { code: '00819', name: '天能动力岳阳兴长', market: '港股' },
        { code: '00819', name: '岳阳兴长天能动力', market: '港股' },
        { code: '000819', name: '天能動力/岳陽興長', market: '港股' },
      ]) {
        const mixedWithId = await resolveEffectivePrices({
          username: 'tester', accountName: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          asOf: today, at: nowAt.toISOString(), mode: 'current',
          query: async () => ({ rows: [] }),
          subjects: [{ ...mixedItem, subtype: '股票', instrumentId: 14519 }],
        });
        assert.strictEqual(mixedWithId.prices.size, 0, `F-12 携带 ID 也不得绕过混合名称检查: ${mixedItem.code} ${mixedItem.name}`);
        assert.strictEqual(mixedWithId.status.complete, false);
        assert.strictEqual(mixedWithId.missing[0].reason, 'identity_ambiguous');

        const soloImp = await secId.normalizeImportedItems([mixedItem], strictMasterSql);
        assert.strictEqual(Boolean(soloImp[0]._identityConflict), true, `F-12 单条导入(真实 SQL 参数过滤)必须拦截混合名称: ${mixedItem.code} ${mixedItem.name}`);
        const batchFwd = await secId.normalizeImportedItems([mixedItem, { code: '000819', name: '岳阳兴长', market: '深市' }], strictMasterSql);
        const batchRev = await secId.normalizeImportedItems([{ code: '000819', name: '岳阳兴长', market: '深市' }, mixedItem], strictMasterSql);
        assert.strictEqual(Boolean(batchFwd[0]._identityConflict), true, 'F-12 批量正序必须拦截');
        assert.strictEqual(Boolean(batchRev[1]._identityConflict), true, 'F-12 批量反序必须拦截');
      }

      // 6) F-04/F-09 前端持仓表接缝：脚本加载后再设置 marketStateSnapshot（避免 utils.js 重置为 null），
      // 断言休市真生效且三类冲突文案准确区分、涨跌/盈亏/市值/比例全部为 --
      const uiPositions = [
        { id: 'pos-imp', code: '00819', name: '岳陽興長', market: '港股', subtype: '股票', quantity: 6000, price: null, priceKind: 'missing', priceMissingReason: 'identity_conflict' },
        { id: 'pos-mm', code: '00819', name: '天能动力', market: '港股', subtype: '股票', quantity: 6000, price: null, priceKind: 'missing', priceMissingReason: 'identity_master_missing' },
        { id: 'pos-amb', code: '00001', name: '混合名称', market: '深市', subtype: '股票', quantity: 100, price: null, priceKind: 'missing', priceMissingReason: 'identity_ambiguous' },
        { id: 'pos-miss', code: '09999', name: '无价港股', market: '港股', subtype: '股票', quantity: 100, price: null, priceKind: 'missing', priceMissingReason: 'price_not_recorded' },
      ];
      for (const hkStatus of ['open', 'closed']) {
        const env = bootFrontendEnv({
          html: '<!DOCTYPE html><html><body><div id="positions-table"></div></body></html>',
          scripts: ['shared/core-date.js', 'js/utils.js', 'shared/core-tables.js'],
          globals: {
            data: { cash: 0, hkRate: 0.9, positions: uiPositions },
            priceChangeMap: { '00819': 1.55, '00001': 2.0 },
            calcSummary: () => ({ total: 0 }),
            getMarketValue: () => 0,
            fmt: n => '¥' + Number(n).toFixed(2),
            fmtQty: n => String(n),
            getTypeTag: () => '',
            getSubtypeTag: () => '',
            sortState: { col: null, dir: 'asc' },
            BusinessTable: { attach() {} },
          },
        });
        // 在 utils.js 加载完成后注入快照，避免被 var/let 初始化覆盖为 null。
        const activeDate = env.window.todayCN();
        env.window.eval(`marketStateSnapshot = ${JSON.stringify({
          businessDate: activeDate,
          markets: { CN: { businessDate: activeDate, status: hkStatus }, HK: { businessDate: activeDate, status: hkStatus } },
        })};`);
        if (hkStatus === 'closed') {
          assert.strictEqual(env.window.getPositionTodayChange(uiPositions[3]), 0, '休市夹具必须真正生效');
        }
        env.window.renderPositionsTable('positions-table');
        const rows = env.document.querySelectorAll('#positions-table tbody tr');
        assert.strictEqual(rows.length, 4);
        assert.ok(rows[0].cells[3].textContent.includes('待核对') && rows[0].cells[3].textContent.includes('名称与主档不一致'), hkStatus);
        assert.ok(rows[1].cells[3].textContent.includes('待核对') && rows[1].cells[3].textContent.includes('暂无对应市场证券资料'), hkStatus);
        assert.ok(rows[2].cells[3].textContent.includes('待核对') && rows[2].cells[3].textContent.includes('证券身份待确认'), hkStatus);
        for (let i = 0; i < 3; i++) {
          assert.strictEqual(rows[i].cells[4].textContent.trim(), '--', `F-04 ${hkStatus} row ${i} 不得显示涨跌`);
          assert.strictEqual(rows[i].cells[5].textContent.trim(), '--', `F-04 ${hkStatus} row ${i} 不得显示今日盈亏`);
          assert.strictEqual(rows[i].cells[7].textContent.trim(), '--', `F-04 ${hkStatus} row ${i} 市值应为 --`);
          assert.strictEqual(rows[i].cells[8].textContent.trim(), '--', `F-04 ${hkStatus} row ${i} 比例应为 --`);
        }
      assert.strictEqual(rows[3].cells[3].textContent.includes('⟳ 无价'), true);
      if (hkStatus === 'open') assert.ok(rows[3].cells[4].textContent.includes('⟳ 无跌'));
      assertSettledUI(env);
      env.close();
      }
      // 6) 第六轮回归：
      // 6a) F-10 裸代码交易所与 CN/A股 市场提示校验（导入与交易一致）
      const r6Masters = [
        { instrument_id: 155714, canonical_code: '000819.SZ', name: '岳阳兴长', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { instrument_id: 14519, canonical_code: '00819.HK', name: '天能动力', asset_class: 'stock', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
        { instrument_id: 20001, canonical_code: '000921.SZ', name: '海信家电', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { instrument_id: 20002, canonical_code: '00921.HK', name: '海信家电', asset_class: 'stock', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
        { instrument_id: 2001, canonical_code: '000001.SZ', name: '平安银行', asset_class: 'stock', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' },
        { instrument_id: 2002, canonical_code: '000001.SH', name: '上证指数', asset_class: 'index', market: 'CN', exchange_code: 'SSE', currency_code: 'CNY' },
      ];
      const r6Query = sqlFaithfulQuery(r6Masters);
      const r6Checks = await secId.detectCodeNameConflicts([
        { code: '000819', name: '岳阳兴长', market: '沪市', quote_currency: 'CNY' },
        { code: '000921', name: '海信家电', market: '沪市', quote_currency: 'CNY' },
        { code: '000001', name: '平安银行', market: '沪市', quote_currency: 'CNY' },
        { code: '000819', name: '天能动力', market: 'A股' },
        { code: '000819', name: '天能动力', market: 'CN' },
        { code: '000001', name: '平安银行', market: '深市', quote_currency: 'CNY' },
        { code: '000001', name: '上证指数', market: '沪市', quote_currency: 'CNY' },
      ], r6Query);
      assert.strictEqual(Boolean(r6Checks[0]._identityConflict), true, 'F-10 000819 岳阳兴长 + 沪市 必须阻断');
      assert.strictEqual(Boolean(r6Checks[1]._identityConflict), true, 'F-10 000921 海信家电 + 沪市 必须阻断');
      assert.strictEqual(Boolean(r6Checks[2]._identityConflict), true, 'F-10 000001 平安银行 + 沪市 必须阻断');
      assert.strictEqual(Boolean(r6Checks[3]._identityConflict), true, 'F-10 000819 天能动力 + A股 必须阻断');
      assert.strictEqual(Boolean(r6Checks[4]._identityConflict), true, 'F-10 000819 天能动力 + CN 必须阻断');
      assert.strictEqual(Boolean(r6Checks[5]._identityConflict), false, 'F-10 000001 平安银行 + 深市 正常放行');
      assert.strictEqual(Boolean(r6Checks[6]._identityConflict), false, 'F-10 000001 上证指数 + 沪市 正常放行');
      const r6ImpA = await secId.normalizeImportedItems([
        { code: '000819', name: '天能动力', market: 'A股' },
        { code: '000819', name: '天能动力', market: 'CN' },
      ], r6Query);
      assert.strictEqual(r6ImpA[0].code, '000819', 'F-10 000819 天能动力 + A股 不得自动转港股 00819');
      assert.strictEqual(r6ImpA[1].code, '000819', 'F-10 000819 天能动力 + CN 不得自动转港股 00819');

      // 6b) F-10 已有持仓下的跨市场连续交易隔离（buy/sell/open/adjust、空名称、name===code、双向 A/H）
      const makeLedgerClient = (initialPositions, initialTrades = []) => {
        const positions = initialPositions.map(p => ({ ...p }));
        const trades = initialTrades.map(t => ({ ...t }));
        const writes = [];
        const client = {
          query: async (sql, params = []) => {
            const s = String(sql || '').trim();
            if (/FROM core\.instruments/i.test(s)) return r6Query(sql, params);
            if (/SELECT id FROM trades WHERE id=/i.test(s)) {
              return { rows: trades.filter(t => t.id === params[0]) };
            }
            if (/SELECT id FROM accounts WHERE/i.test(s)) {
              return { rows: [{ id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID }] };
            }
            if (/SELECT id, code, name, market, subtype, type, instrument_id, quantity\s+FROM positions/i.test(s)) {
              return { rows: positions.filter(p => p.code === params[2]).map(p => ({ ...p })) };
            }
            if (/SELECT COALESCE\(SUM\(quantity\), 0\) AS qty FROM positions/i.test(s)) {
              const matched = positions.filter(p => p.code === params[2] && (
                /market='港股' OR subtype='港股'/.test(s)
                  ? (p.market === '港股' || p.subtype === '港股')
                  : (/COALESCE\(market, ''\) <> '港股'/.test(s)
                    ? (p.market !== '港股' && p.subtype !== '港股')
                    : true)
              ));
              return { rows: [{ qty: matched.reduce((sum, p) => sum + Number(p.quantity || 0), 0) }] };
            }
            if (/SELECT rate::float8 AS rate FROM market\.fx_rates/i.test(s)) {
              return { rows: [{ rate: 0.873 }] };
            }
            if (/INSERT INTO trades/i.test(s)) {
              writes.push({ op: 'insert_trade', code: params[9], market: params[24], dir: params[11] });
              trades.push({
                id: params[0], code: params[9], name: params[10], direction: params[11],
                price: params[12], quantity: params[13], amount: params[14],
                market: params[24], subtype: params[25], trade_date: params[6], executed_at: params[7],
                date: params[4], created_at: params[5],
              });
              return { rowCount: 1, rows: [] };
            }
            if (/SELECT id, direction, price, quantity/i.test(s) && /FROM trades/i.test(s)) {
              const matched = trades.filter(t => t.code === params[2] && (
                /market='港股' OR subtype='港股'/.test(s)
                  ? (t.market === '港股' || t.subtype === '港股')
                  : (/COALESCE\(market, ''\) <> '港股'/.test(s)
                    ? (t.market !== '港股' && t.subtype !== '港股')
                    : true)
              ));
              return { rows: matched };
            }
            if (/UPDATE positions SET quantity=/i.test(s)) {
              writes.push({ op: 'update_pos', code: params[2], qty: params[3], market: params[9] });
              const target = positions.find(p => p.code === params[2] && (
                /market='港股' OR subtype='港股'/.test(s)
                  ? (p.market === '港股' || p.subtype === '港股')
                  : (/COALESCE\(market, ''\) <> '港股'/.test(s)
                    ? (p.market !== '港股' && p.subtype !== '港股')
                    : true)
              ));
              if (target) {
                target.quantity = params[3];
                target.cost = params[4];
                if (params[5]) target.name = params[5];
                if (params[9]) target.market = params[9];
                if (params[10] != null) target.instrument_id = params[10];
              }
              return { rowCount: target ? 1 : 0, rows: [] };
            }
            if (/DELETE FROM positions/i.test(s) && !/id <>/i.test(s)) {
              writes.push({ op: 'delete_pos', code: params[2] });
              return { rowCount: 1, rows: [] };
            }
            if (/INSERT INTO account_data|UPDATE account_data|UPDATE accounts/i.test(s)) {
              writes.push({ op: 'bump_ver' });
              return { rowCount: 1, rows: [] };
            }
            if (/SELECT .* FROM cash_flows|SELECT .* FROM accounts/i.test(s)) {
              return { rows: [] };
            }
            return { rows: [] };
          },
        };
        return { client, positions, trades, writes };
      };
      // 场景 A：已有 000819.SZ 岳阳兴长 100 股，跨市场空名/代码名 buy/sell/open/adjust 必须全拒且零写入
      const prevEffList = repo.listInstrumentIdentityCandidates;
      repo.listInstrumentIdentityCandidates = async () => ({ rows: r6Masters });
      try {
        for (const bad of [
          { code: '000819', name: '', market: '港股', quote_currency: 'HKD', direction: 'sell', price: 10, quantity: 100, date: today },
          { code: '000819', name: '000819', market: '港股', quote_currency: 'HKD', direction: 'sell', price: 10, quantity: 50, date: today },
          { code: '000819', name: '', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '000819', name: '', market: '港股', quote_currency: 'HKD', direction: 'open', price: 10, quantity: 50, date: today },
          { code: '000819', name: '', market: '港股', quote_currency: 'HKD', direction: 'adjust', price: 10, quantity: 50, date: today },
        ]) {
          const mockA = makeLedgerClient(
            [{ id: 'p-cn', code: '000819', name: '岳阳兴长', market: '深市', subtype: '股票', type: '股权', instrument_id: 155714, quantity: 100 }],
            [{ id: 't-cn', code: '000819', name: '岳阳兴长', direction: 'buy', price: 10, quantity: 100, amount: 1000, market: '深市', subtype: '股票', trade_date: today }]
          );
          await assert.rejects(
            () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, bad, mockA.client, 1),
            (err) => err && err.status === 400 && /冲突|不符/.test(err.message),
            `F-10 场景 A 必须拒绝跨市场 ${bad.direction} (name='${bad.name}')`
          );
          assert.strictEqual(mockA.writes.length, 0, `F-10 场景 A ${bad.direction} 必须零写入`);
          assert.strictEqual(mockA.positions[0].quantity, 100);
          assert.strictEqual(mockA.positions[0].market, '深市');
          assert.strictEqual(mockA.positions[0].instrument_id, 155714);
        }
        // 场景 B：已有 00819.HK 天能动力 100 股，跨市场空名 A 股卖出必须全拒且零写入
        const mockB = makeLedgerClient(
          [{ id: 'p-hk', code: '00819', name: '天能动力', market: '港股', subtype: '股票', type: '股权', instrument_id: 14519, quantity: 100 }],
          [{ id: 't-hk', code: '00819', name: '天能动力', direction: 'buy', price: 10, quantity: 100, amount: 1000, market: '港股', subtype: '股票', trade_date: today }]
        );
        await assert.rejects(
          () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '00819', name: '', market: '深市', quote_currency: 'CNY', direction: 'sell', price: 10, quantity: 100, date: today }, mockB.client, 1),
          (err) => err && err.status === 400 && /冲突|不符/.test(err.message),
          'F-10 场景 B 港股持仓不得被 A 股空名卖出清仓'
        );
        assert.strictEqual(mockB.writes.length, 0, 'F-10 场景 B 必须零写入');
        // 正常对照：同市场空名卖出 50 股仍兼容通过，不改写主档 ID 与名称（无 .catch 吞错）
        const mockOk = makeLedgerClient(
          [{ id: 'p-cn', code: '000819', name: '岳阳兴长', market: '深市', subtype: '股票', type: '股权', instrument_id: 155714, quantity: 100 }],
          [{ id: 't-cn', code: '000819', name: '岳阳兴长', direction: 'buy', price: 10, quantity: 100, amount: 1000, market: '深市', subtype: '股票', trade_date: today }]
        );
        const origOkQuery = mockOk.client.query;
        mockOk.client.query = async (sql, params = []) => {
          const s = String(sql || '').trim();
          if (/SELECT cash_base/i.test(s)) return { rows: [{ cash_base: 1000000, hk_rate: 0.873 }] };
          if (/SELECT .* FROM cash_flows/i.test(s)) return { rows: [] };
          if (/FROM trades/i.test(s) && !/SELECT id FROM trades|INSERT INTO trades|SELECT id, direction, price, quantity/i.test(s)) {
            return { rows: mockOk.trades };
          }
          return origOkQuery(sql, params);
        };
        const rOkSell = await applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '000819', name: '', market: '深市', quote_currency: 'CNY', direction: 'sell', price: 10, quantity: 50, date: today }, mockOk.client, 1);
        assert.strictEqual(rOkSell.ok, true, 'F-10 同市场空名半仓卖出必须正常返回 ok: true');
        assert.strictEqual(mockOk.positions[0].quantity, 50, 'F-10 同市场空名半仓卖出必须正常扣减至 50');
        assert.strictEqual(mockOk.positions[0].market, '深市');
        assert.strictEqual(mockOk.positions[0].name, '岳阳兴长');
        assert.strictEqual(mockOk.positions[0].instrument_id, 155714);
      } finally {
        repo.listInstrumentIdentityCandidates = prevEffList;
      }

      // 6c) F-08 持仓名与价格名同时为空且无主档（跨市场 99887）时，全部价格源必须返回 identity_master_missing
      repo.listInstrumentIdentityCandidates = async () => ({ rows: [] });
      repo.listQuoteCacheCandidates = async () => ({
        rows: [{ code: '99887', symbol: 'hk99887', source: 'tencent', market: 'hk', name: '', price: 2.91, change: 0, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) }],
      });
      repo.listRecentDailyPriceCandidates = async () => ({ rows: [] });
      repo.listPositionPriceCache = async () => ({ rows: [] });
      const emptyBothCache = await resolveEffectivePrices({
        mode: 'current', asOf: today, at: `${today}T03:00:00.000Z`,
        subjects: [{ code: '99887', name: '', market: 'HK', subtype: '股票' }],
        query: async () => ({ rows: [] }),
      });
      assert.strictEqual(emptyBothCache.missing.length, 1, 'F-08 双方空名+实时缓存必须阻断完整估值');
      assert.strictEqual(emptyBothCache.missing[0].reason, 'identity_master_missing');

      repo.listQuoteCacheCandidates = async () => ({ rows: [] });
      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '99887', name: '', market: 'HK', date: '2026-12-23', price: 2.91, quality: 'confirmed', is_final: true, source: 'market_close_task:港股' }],
      });
      for (const m of ['current', 'historical']) {
        const emptyBothDaily = await resolveEffectivePrices({
          mode: m, asOf: '2026-12-23', now: new Date('2026-12-23T10:00:00.000Z'),
          subjects: [{ code: '99887', name: '', market: 'HK', subtype: '股票' }],
          query: async () => ({ rows: [] }),
        });
        assert.strictEqual(emptyBothDaily.missing.length, 1, `F-08 双方空名+确认日价(${m})必须阻断完整估值`);
        assert.strictEqual(emptyBothDaily.missing[0].reason, 'identity_master_missing');
      }

      repo.listRecentDailyPriceCandidates = async () => ({
        rows: [{ code: '99887', name: '', market: 'HK', date: '2026-12-23', price: 2.88, quality: 'derived', is_final: false, source: 'nav_import_anchor', username: 'tester', account_name: 'a' }],
      });
      const emptyBothAnchor = await resolveEffectivePrices({
        mode: 'current', asOf: '2026-12-23', now: new Date('2026-12-23T10:00:00.000Z'),
        username: 'tester', accountName: 'a',
        subjects: [{ code: '99887', name: '', market: 'HK', subtype: '股票' }],
        query: async () => ({ rows: [] }),
      });
      assert.strictEqual(emptyBothAnchor.missing.length, 1, 'F-08 双方空名+私有锚点必须阻断');
      assert.strictEqual(emptyBothAnchor.missing[0].reason, 'identity_master_missing');

      repo.listRecentDailyPriceCandidates = async () => ({ rows: [] });
      repo.listPositionPriceCache = async () => ({
        rows: [{ code: '99887', name: '', market: '港股', subtype: '股票', quantity: 100, price: 2.77 }],
      });
      const emptyBothPos = await resolveEffectivePrices({
        mode: 'current', asOf: today, at: `${today}T03:00:00.000Z`,
        username: 'tester', accountName: 'a',
        subjects: [{ code: '99887', name: '', market: 'HK', subtype: '股票' }],
        query: async () => ({ rows: [] }),
      });
      assert.strictEqual(emptyBothPos.missing.length, 1, 'F-08 双方空名+持仓缓存必须阻断');
      assert.strictEqual(emptyBothPos.missing[0].reason, 'identity_master_missing');

      // 正常对照：主档已确认（00819.HK 14519）时，空名称持仓仍可正常估值
      repo.listInstrumentIdentityCandidates = async () => ({ rows: [r6Masters[1]] });
      repo.listQuoteCacheCandidates = async () => ({
        rows: [{ code: '00819', symbol: 'hk00819', source: 'tencent', market: 'hk', name: '', price: 2.94, change: 0, quote_time: new Date(`${today}T02:56:38.000Z`), fetched_at: new Date(`${today}T02:57:00.000Z`) }],
      });
      const verifiedEmptyOk = await resolveEffectivePrices({
        mode: 'current', asOf: today, at: `${today}T03:00:00.000Z`,
        subjects: [{ code: '00819', name: '', market: 'HK', subtype: '股票', instrumentId: 14519 }],
        query: async () => ({ rows: [] }),
      });
      assert.strictEqual(verifiedEmptyOk.missing.length, 0, 'F-08 主档已确认时无名称持仓仍应正常估值');
      assert.strictEqual(verifiedEmptyOk.prices.get(priceKey('HK', '00819')).price, 2.94);

      // 7) 第七轮回归（F-10-A / F-10-B / F-10-C / F-10-D）：
      // 7a) F-10-A 未识别/不兼容市场（美股/us/场外基金/现金）严禁借用或清仓港股持仓
      const prevEffList7 = repo.listInstrumentIdentityCandidates;
      repo.listInstrumentIdentityCandidates = async () => ({ rows: r6Masters });
      try {
        for (const badOther of [
          { code: '00819', name: '天能动力', market: '美股', direction: 'sell', price: 10, quantity: 100, date: today },
          { code: '00819', name: '', market: '美股', direction: 'sell', price: 10, quantity: 100, date: today },
          { code: '00819', name: '00819', market: 'us', direction: 'sell', price: 10, quantity: 100, date: today },
          { code: '00819', name: '', subtype: '场外基金', direction: 'sell', price: 10, quantity: 100, date: today },
          { code: '00819', name: '', subtype: '现金', direction: 'sell', price: 10, quantity: 100, date: today },
          { code: '00819', name: '天能动力', market: '美股', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '00819', name: '天能动力', market: '美股', direction: 'adjust', price: 10, quantity: 50, date: today },
          { code: '00819', name: '天能动力', market: '美股', direction: 'open', price: 10, quantity: 50, date: today },
        ]) {
          const m = makeLedgerClient(
            [{ id: 'p-hk', code: '00819', name: '天能动力', market: '港股', subtype: '股票', type: '股权', instrument_id: 14519, quantity: 100 }],
            [{ id: 't-hk', code: '00819', name: '天能动力', direction: 'buy', price: 10, quantity: 100, amount: 1000, market: '港股', subtype: '股票', trade_date: today }]
          );
          await assert.rejects(
            () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, badOther, m.client, 1),
            (err) => err && err.status === 400 && /冲突|不符/.test(err.message),
            `F-10-A 必须拒绝跨资产/未识别市场 ${badOther.direction} (${badOther.market || badOther.subtype})`
          );
          assert.strictEqual(m.writes.length, 0, 'F-10-A 不得触发任何写入');
          assert.strictEqual(m.positions[0].quantity, 100);
          assert.strictEqual(m.positions[0].market, '港股');
        }

        // 7b) F-10-B SQL 市场族谓词与 7c) 历史六位补零 HK 代码参数范围实测验证
        const repoLedger = require('../repositories/tradeLedgerRepository');
        const evalMarketPredicate = (row, sql) => {
          const m = String(row.market || '').trim().toLowerCase();
          const sub = String(row.subtype || '').trim().toLowerCase();
          const isHk = ['港股', 'hk', 'hkex', 'sehk'].includes(m)
            || ['港股', 'hk', 'hkex', 'sehk'].includes(sub)
            || (m === '' && !['美股', 'us', '现金', '场外基金'].includes(sub) && /^\d{5}$/.test(String(row.code || '')));
          const isUs = ['美股', 'us', 'usa', 'nasdaq', 'nyse'].includes(m) || ['美股', 'us'].includes(sub);
          const isCash = sub === '现金' || m === '现金';
          const isOtc = sub === '场外基金' || m === '场外基金';
          if (/code = ANY\(\$3::text\[\]\)/.test(sql)) return isHk;
          if (/\bNOT \(/.test(sql)) return !isHk && !isUs && !isCash && !isOtc;
          return true;
        };
        const matchesCodeParam = (code, param) => Array.isArray(param) ? param.includes(code) : code === param;
        const legacyHkRows = [
          { code: '00819', market: '港股', subtype: '股票', quantity: 10 },
          { code: '00819', market: 'hk', subtype: '股票', quantity: 20 },
          { code: '00819', market: 'HK', subtype: '股票', quantity: 30 },
          { code: '00819', market: 'HKEX', subtype: '股票', quantity: 40 },
          { code: '00819', market: '', subtype: '股票', quantity: 50 },
          { code: '000819', market: '港股', subtype: '股票', quantity: 60 },
          { code: '000819', market: '深市', subtype: '股票', quantity: 999 }, // A 股岳阳兴长，绝不得被 HK 合并！
        ];
        const hkQty = await repoLedger.heldQuantity({
          query: async (sql, params) => ({
            rows: [{
              qty: legacyHkRows
                .filter(r => matchesCodeParam(r.code, params[2]) && evalMarketPredicate(r, String(sql)))
                .reduce((s, r) => s + r.quantity, 0),
            }],
          }),
        }, 'tester', 'acc', '00819', 'HK');
        assert.strictEqual(hkQty, 210, 'F-10-B/C heldQuantity(00819, HK) 必须聚合全部历史 HK 标签与六位 HK 行，且严格排除深市 000819');

        // 7c) F-10-C 同一证券 000819/00819（港股）归一为单条五位持仓且历史六位交易/持仓不漏算（无吞错）
        const sharedPos = [];
        const sharedTrades = [];
        const makeDualCodeClient = (posStore, tradeStore) => ({
          query: async (sql, params = []) => {
            const s = String(sql || '').trim();
            if (/FROM core\.instruments/i.test(s)) return r6Query(sql, params);
            if (/SELECT id FROM trades WHERE id=/i.test(s)) return { rows: tradeStore.filter(t => t.id === params[0]) };
            if (/SELECT id FROM accounts WHERE/i.test(s)) return { rows: [{ id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID }] };
            if (/SELECT cash_base/i.test(s)) return { rows: [{ cash_base: 1000000, hk_rate: 0.873 }] };
            if (/SELECT .* FROM cash_flows/i.test(s)) return { rows: [] };
            if (/SELECT id, code, name, market, subtype, type, instrument_id, quantity\s+FROM positions/i.test(s)) {
              return { rows: posStore.filter(p => matchesCodeParam(p.code, params[2]) && evalMarketPredicate(p, s)).map(p => ({ ...p })) };
            }
            if (/SELECT COALESCE\(SUM\(quantity\), 0\) AS qty FROM positions/i.test(s)) {
              return { rows: [{ qty: posStore.filter(p => matchesCodeParam(p.code, params[2]) && evalMarketPredicate(p, s)).reduce((sum, p) => sum + Number(p.quantity || 0), 0) }] };
            }
            if (/SELECT rate::float8 AS rate FROM market\.fx_rates/i.test(s)) return { rows: [{ rate: 0.873 }] };
            if (/INSERT INTO trades/i.test(s)) {
              tradeStore.push({ id: params[0], code: params[9], name: params[10], direction: params[11], price: params[12], quantity: params[13], amount: params[14], quote_currency: params[15], fx_rate_to_cny: params[16], amount_cny: params[17], commission: params[19], stamp_tax: params[20], transfer_fee: params[21], other_fee: params[22], market: params[24], subtype: params[25], trade_date: params[6], executed_at: params[7], date: params[4], created_at: params[5] });
              return { rowCount: 1, rows: [] };
            }
            if (/SELECT id, direction, price, quantity/i.test(s) && /FROM trades/i.test(s)) {
              return { rows: tradeStore.filter(t => matchesCodeParam(t.code, params[2]) && evalMarketPredicate(t, s)) };
            }
            if (/FROM trades/i.test(s)) {
              return { rows: tradeStore };
            }
            if (/INSERT INTO positions/i.test(s)) {
              posStore.push({ id: params[0], code: params[4], name: params[5], quantity: params[7], cost: params[8], market: params[10], subtype: params[11], instrument_id: params[12] });
              return { rowCount: 1, rows: [] };
            }
            if (/UPDATE positions SET quantity=/i.test(s)) {
              const matched = posStore.filter(p => matchesCodeParam(p.code, params[2]) && evalMarketPredicate(p, s));
              matched.forEach(tgt => { tgt.quantity = params[3]; tgt.cost = params[4]; if (params[5]) tgt.name = params[5]; if (params[10] != null) tgt.instrument_id = params[10]; });
              return { rowCount: matched.length, rows: [] };
            }
            if (/DELETE FROM positions/i.test(s) && /id <>/i.test(s)) {
              const matched = posStore.filter(p => matchesCodeParam(p.code, params[2]) && evalMarketPredicate(p, s));
              if (matched.length > 1) {
                for (let i = 1; i < matched.length; i++) {
                  const idx = posStore.indexOf(matched[i]);
                  if (idx >= 0) posStore.splice(idx, 1);
                }
              }
              return { rowCount: Math.max(0, matched.length - 1), rows: [] };
            }
            if (/DELETE FROM positions/i.test(s)) {
              const matched = posStore.filter(p => matchesCodeParam(p.code, params[2]) && evalMarketPredicate(p, s));
              matched.forEach(tgt => { const idx = posStore.indexOf(tgt); if (idx >= 0) posStore.splice(idx, 1); });
              return { rowCount: matched.length, rows: [] };
            }
            return { rowCount: 1, rows: [] };
          },
        });
        const dualCodeClient = makeDualCodeClient(sharedPos, sharedTrades);
        // 歧义六位代码 000819 + 无有效名称 + 港股（主档同时存在 000819.SZ 与 00819.HK）必须拒绝，严禁拆成两份持仓
        await assert.rejects(
          () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '000819', name: '000819', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today }, dualCodeClient, 0),
          (err) => err && err.status === 400 && /冲突|不符/.test(err.message),
          'F-10-C 歧义 000819 + 代码名 + 港股 必须拒绝且不得生成重复持仓'
        );
        assert.strictEqual(sharedPos.length, 0);
        // 确认属于同一 00819.HK 的 000819/00819（含正确名称）必须统一归一到单条五位 00819 持仓（无吞错）
        const r7c1 = await applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '000819', name: '天能动力', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today }, dualCodeClient, 0);
        const r7c2 = await applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '00819', name: '天能动力', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today }, dualCodeClient, 0);
        assert.strictEqual(r7c1.ok, true);
        assert.strictEqual(r7c2.ok, true);
        assert.strictEqual(sharedPos.length, 1, 'F-10-C 000819/00819 港股不得拆成两份持仓');
        assert.strictEqual(sharedPos[0].code, '00819');
        assert.strictEqual(sharedPos[0].quantity, 200);
        assert.strictEqual(sharedPos[0].name, '天能动力');
        assert.strictEqual(String(sharedPos[0].instrument_id), '14519');

        // 历史六位港股交易与持仓 + 新五位港股卖出 50 → 必须剩余 50 股且单条持仓，不得误删
        const histPos = [{ id: 'p-old-6', code: '000819', name: '天能动力', market: '港股', subtype: '股票', type: '股权', instrument_id: 14519, quantity: 100, cost: 10 }];
        const histTrades = [{ id: 't-old-6', code: '000819', name: '天能动力', direction: 'buy', price: 10, quantity: 100, amount: 1000, quote_currency: 'HKD', fx_rate_to_cny: 0.873, amount_cny: 873, market: '港股', subtype: '股票', trade_date: today }];
        const histClient = makeDualCodeClient(histPos, histTrades);
        const rHistSell = await applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '00819', name: '天能动力', market: '港股', quote_currency: 'HKD', direction: 'sell', price: 10, quantity: 50, date: today }, histClient, 0);
        assert.strictEqual(rHistSell.ok, true);
        assert.strictEqual(histPos.length, 1, 'F-10-C 历史六位 HK 持仓卖出 50 股后仍应保持单条');
        assert.strictEqual(histPos[0].quantity, 50, 'F-10-C 历史六位 HK 交易+持仓卖出 50 股后必须剩余 50 股');

        // 首次建仓 name === code 不得把代码写入 positions.name（且验证新写入交易参与重算）
        const codeNamePos = [];
        const codeNameTrades = [];
        const codeNameClient = makeDualCodeClient(codeNamePos, codeNameTrades);
        const rCodeName = await applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '00819', name: '00819', market: '港股', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 100, date: today }, codeNameClient, 0);
        assert.strictEqual(rCodeName.ok, true);
        assert.strictEqual(codeNamePos.length, 1);
        assert.strictEqual(codeNamePos[0].name, '', 'F-10-D 首次建仓 name===code 不得将代码写入 positions.name');

        // 7a-2) F-10-A 市场与资产细类同时填写且冲突（如 深市 + 现金 / 深市 + 场外基金）必须拒绝且零写入
        for (const badSub of [
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '现金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '场外基金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '现金', quote_currency: 'CNY', direction: 'sell', price: 10, quantity: 50, date: today },
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '场外基金', quote_currency: 'CNY', direction: 'open', price: 10, quantity: 50, date: today },
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '现金', quote_currency: 'CNY', direction: 'adjust', price: 10, quantity: 50, date: today },
        ]) {
          const m = makeLedgerClient(
            [{ id: 'p-cn', code: '000819', name: '岳阳兴长', market: '深市', subtype: '股票', type: '股权', instrument_id: 155714, quantity: 100 }],
            [{ id: 't-cn', code: '000819', name: '岳阳兴长', direction: 'buy', price: 10, quantity: 100, amount: 1000, market: '深市', subtype: '股票', trade_date: today }]
          );
          await assert.rejects(
            () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, badSub, m.client, 1),
            (err) => err && err.status === 400 && /冲突/.test(err.message),
            `F-10-A 必须拒绝市场与细类冲突 ${badSub.direction} (${badSub.market}+${badSub.subtype})`
          );
          assert.strictEqual(m.writes.length, 0);
          assert.strictEqual(m.positions[0].quantity, 100);
          assert.strictEqual(m.positions[0].subtype, '股票');
        }
        // 首次建仓也必须拒绝 深市 + 现金 / 场外基金
        for (const badFirst of [
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '现金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '000819', name: '岳阳兴长', market: '深市', subtype: '场外基金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
        ]) {
          const m = makeLedgerClient([], []);
          await assert.rejects(
            () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, badFirst, m.client, 0),
            (err) => err && err.status === 400 && /冲突/.test(err.message),
            `F-10-A 首次建仓必须拒绝 ${badFirst.market}+${badFirst.subtype}`
          );
          assert.strictEqual(m.writes.length, 0);
        }
      } finally {
        repo.listInstrumentIdentityCandidates = prevEffList7;
      }

      // 7d) F-10-D 首次建仓空名/代码名/无主档/美股提示/错误交易所后缀冲突（导入与交易一致）
      const r7Opening = await secId.detectCodeNameConflicts([
        { code: '000921', name: '', market: '沪市', quote_currency: 'CNY' },
        { code: '000921', name: '000921', market: '沪市', quote_currency: 'CNY' },
        { code: '000819', name: '', market: '沪市', quote_currency: 'CNY' },
        { code: '00819.HK', name: '', market: 'CN', quote_currency: 'HKD' },
        { code: '99887', name: '岳阳兴长', market: '港股', quote_currency: 'HKD' },
        { code: '000921', name: '', market: '深市', quote_currency: 'CNY' },
        { code: '00819', name: '天能动力', market: '美股' },
        { code: '00819', name: '天能动力', market: 'us', quote_currency: 'USD' },
        { code: '000921.SH', name: '', market: '沪市', quote_currency: 'CNY' },
        { code: '000819.SH', name: '' },
        { code: '000921.SZ', name: '', market: '深市', quote_currency: 'CNY' },
      ], r6Query);
      assert.strictEqual(Boolean(r7Opening[0]._identityConflict), true, 'F-10-D 000921 空名+沪市 必须阻断');
      assert.strictEqual(Boolean(r7Opening[1]._identityConflict), true, 'F-10-D 000921 代码名+沪市 必须阻断');
      assert.strictEqual(Boolean(r7Opening[2]._identityConflict), true, 'F-10-D 000819 空名+沪市 必须阻断');
      assert.strictEqual(Boolean(r7Opening[3]._identityConflict), true, 'F-10-D 00819.HK 空名+CN+HKD 必须阻断');
      assert.strictEqual(Boolean(r7Opening[4]._identityConflict), true, 'F-10-D 无主档 99887 + 岳阳兴长 必须阻断');
      assert.strictEqual(Boolean(r7Opening[5]._identityConflict), false, 'F-10-D 000921 空名+深市 正常放行');
      assert.strictEqual(Boolean(r7Opening[6]._identityConflict), true, 'F-10-D 00819 天能动力 + 美股 必须阻断');
      assert.strictEqual(Boolean(r7Opening[7]._identityConflict), true, 'F-10-D 00819 天能动力 + us + USD 必须阻断');
      assert.strictEqual(Boolean(r7Opening[8]._identityConflict), true, 'F-10-D 000921.SH 空名 + 沪市 必须阻断');
      assert.strictEqual(Boolean(r7Opening[9]._identityConflict), true, 'F-10-D 000819.SH 空名 必须阻断');
      assert.strictEqual(Boolean(r7Opening[10]._identityConflict), false, 'F-10-D 000921.SZ 空名 + 深市 正常放行');

      // 8) 第九轮回归：
      // 8a) 显式后缀 + 非交易所细类（现金/场外基金）必须阻断且零写入
      const prevEffList9 = repo.listInstrumentIdentityCandidates;
      repo.listInstrumentIdentityCandidates = async () => ({ rows: r6Masters });
      try {
        for (const badSuffixSub of [
          { code: '000819.SZ', name: '岳阳兴长', market: '深市', subtype: '现金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '000819.SZ', name: '岳阳兴长', market: '深市', subtype: '场外基金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '600000.SH', name: '浦发银行', market: '沪市', subtype: '现金', quote_currency: 'CNY', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '00819.HK', name: '天能动力', market: '港股', subtype: '现金', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 50, date: today },
          { code: '000819', name: '天能动力', market: '港股', subtype: '现金', quote_currency: 'HKD', direction: 'buy', price: 10, quantity: 50, date: today },
        ]) {
          const m9 = makeLedgerClient([], []);
          await assert.rejects(
            () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, badSuffixSub, m9.client, 0),
            (err) => err && err.status === 400 && /冲突/.test(err.message),
            `F-10-A 带后缀/归一代码+细类冲突必须阻断: ${badSuffixSub.code} ${badSuffixSub.market} ${badSuffixSub.subtype}`
          );
          assert.strictEqual(m9.writes.length, 0);
        }

        // 8b) 倒序补录早于买入日期的卖出必须回滚（不得造成现金增加、持仓不变）
        const backMock = makeLedgerClient(
          [{ id: 'p-bd', code: '000819', name: '岳阳兴长', market: '深市', subtype: '股票', type: '股权', instrument_id: 155714, quantity: 100, cost: 10 }],
          [{ id: 't-bd-buy', code: '000819', name: '岳阳兴长', direction: 'buy', price: 10, quantity: 100, amount: 1000, market: '深市', subtype: '股票', trade_date: '2026-12-20', executed_at: '2026-12-20 10:00:00', date: '2026-12-20' }]
        );
        const origBackQuery = backMock.client.query;
        backMock.client.query = async (sql, params = []) => {
          const res = await origBackQuery(sql, params);
          // 模拟真实 PostgreSQL ORDER BY trade_date_d ASC
          if (/ORDER BY trade_date_d ASC/i.test(String(sql || '')) && Array.isArray(res.rows)) {
            res.rows = [...res.rows].sort((a, b) => String(a.trade_date || a.date).localeCompare(String(b.trade_date || b.date)));
          }
          return res;
        };
        await assert.rejects(
          () => applyTrade('tester', TOXIC_FIXTURES.HEX64_ACCOUNT_ID, { code: '000819', name: '岳阳兴长', market: '深市', quote_currency: 'CNY', direction: 'sell', price: 10, quantity: 50, date: '2026-12-19' }, backMock.client, 1),
          (err) => err && err.status === 400 && /无法安全重放/.test(err.message),
          'F-10-A 补录早于买入日期的卖出必须回滚'
        );

        // 8c) F-10-B 真实 SQL 断言：heldQuantity(00819, HK) 发出的 SQL 必须同时含 code = ANY($3::text[]) 与 HK 市场过滤（防破坏性回归）
        const ledgerRepo = require('../repositories/tradeLedgerRepository');
        let realHeldSql = '';
        let realHeldParams = null;
        await ledgerRepo.heldQuantity({
          query: async (sql, params) => { realHeldSql = String(sql); realHeldParams = params; return { rows: [{ qty: 210 }] }; },
        }, 'tester', 'acc', '00819', 'HK');
        assert.match(realHeldSql, /code\s*=\s*ANY\(\$3::text\[\]\)/i, 'heldQuantity(HK) 必须按五/六位代码数组查询');
        assert.match(realHeldSql, /'港股',\s*'hk',\s*'hkex',\s*'sehk'/i, 'heldQuantity(HK) 必须包含真实港股市场 SQL 谓词，防删除谓词后漏网');
        assert.deepStrictEqual(realHeldParams[2], ['00819', '000819']);

        // 8d) F-10-C 导入幂等查重（select_trades_3）必须支持 000819 ↔ 00819（HK）
        let realDupSql = '';
        let realDupParams = null;
        await ledgerRepo.select_trades_3(['tester', 'acc', 'batch-1', '00819', '2026-12-20', 'buy', 10, 100], {
          query: async (sql, params) => { realDupSql = String(sql); realDupParams = params; return { rows: [{ id: 'dup-1' }] }; },
        }, 'HK');
        assert.match(realDupSql, /code\s*=\s*ANY\(\$4::text\[\]\)/i);
        assert.match(realDupSql, /'港股',\s*'hk',\s*'hkex',\s*'sehk'/i);
        assert.deepStrictEqual(realDupParams[3], ['00819', '000819']);

        // 8e) F-10-C 行情刷新（update_positions_1）必须按市场族隔离（防止深市价 77 写入历史六位 HK 持仓）
        let realPriceSql = '';
        await ledgerRepo.update_positions_1([77, 'tester', 'acc', '000819'], {
          query: async (sql) => { realPriceSql = String(sql); return { rowCount: 1, rows: [] }; },
        }, 'CN');
        assert.match(realPriceSql, /\bNOT\s*\(/i, 'update_positions_1(CN) 必须排除港股/美股/现金/场外基金行');
      } finally {
        repo.listInstrumentIdentityCandidates = prevEffList9;
      }

      // 8f) F-10-D 美股市场族识别正确（美股/US/NASDAQ/NYSE/US+USD）且 000819 天能动力 + USD 不被改写为 HKD
      for (const usHint of [{ market: '美股' }, { market: 'US' }, { market: 'NASDAQ' }, { market: 'NYSE' }, { market: 'US', currency: 'USD' }]) {
        const h = secId.explicitIdentityHintsOf('AAPL', usHint);
        assert.strictEqual(h.conflict, false, `US 提示不应误判冲突: ${JSON.stringify(usHint)}`);
        assert.strictEqual(h.market, 'US', `US 提示应解析为 US 而非 CN: ${JSON.stringify(usHint)}`);
      }
      const usdNorm = await secId.normalizeImportedItems([{ code: '000819', name: '天能动力', quote_currency: 'USD' }], r6Query);
      assert.strictEqual(usdNorm[0].quote_currency, 'USD', 'F-10-D 导入规范化不得将 USD 覆盖为 HKD');
      assert.strictEqual(Boolean(usdNorm[0]._identityConflict), true, 'F-10-D 000819 天能动力 + USD 必须报冲突');
    } finally {
      repo.listRecentDailyPriceCandidates = origDaily;
      repo.listQuoteCacheCandidates = origCache;
      repo.listPositionPriceCache = origPos;
      repo.listInstrumentIdentityCandidates = origInst;
      repo.listCloseJobStatuses = origJobs;
      marketState.getMarketState = origMarketState;
      pool.query = origPoolQuery;
      delete require.cache[epPath];
      delete require.cache[accDbPath];
    }
  });

  console.log(`\nfeedback-online-299-314: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})().catch(err => {
  console.error('UNHANDLED:', err);
  process.exit(1);
});

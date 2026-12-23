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
    const { resolveEffectivePrices, priceKey } = require('../services/effectivePrice');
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
    const { resolveEffectivePrices, priceKey } = require('../services/effectivePrice');
    const today = require('../../public/shared/core-date').todayInZone('Asia/Shanghai');

    marketState.getMarketState = async ({ market, businessDate, time }) => ({
      market, businessDate, status: 'open', sessionType: 'full_day', closeTime: '15:00',
      isOpen: true, isTradingNow: false, isAfterMarketClose: time >= '15:00',
    });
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
      scripts: ['js/admin.js'],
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

  console.log(`\nfeedback-online-299-314: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})().catch(err => {
  console.error('UNHANDLED:', err);
  process.exit(1);
});

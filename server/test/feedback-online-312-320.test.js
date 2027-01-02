// @test-tier: pure
'use strict';

// 线上反馈 #312 / #315 / #318 / #319 / #320 跨层接缝回归测试
// 遵循 site-regression-test 规范：走真实函数、Express/JSDOM 接缝与毒性边界夹具，零纯源码正则伪测试。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { TOXIC_FIXTURES, withExpressBridge } = require('./helpers/regression-harness');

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
  // ===== 1. #320 持仓涨跌绑定规则（真实 attachHoldingViewExtras / canBindPositionChange） =====
  await test('#320 attachHoldingViewExtras 严格区分已确认正式收盘价与盘中/未确认/缺失/异源报价', async () => {
    const accountsRouter = require('../routes/accounts');
    const marketSvc = require('../services/market');
    const accountsRepo = require('../repositories/accountsRepository');
    const cbValSvc = require('../services/convertibleBondValuationService');
    const CoreDate = require('../../public/shared/core-date.js');

    const origBroker = accountsRepo.readAccountBroker;
    const origListDaily = accountsRepo.listDailyPricesAt;
    const origNavDates = accountsRepo.listRecentNavDates;
    const origCbVal = cbValSvc.getValuationByCodes;
    const origToday = marketSvc.todayCN;

    const today = '2026-12-25';
    const pgTodayDate = new Date(`${today}T00:00:00+08:00`);
    const origNow = Date.now;
    Date.now = () => Date.parse(`${today}T21:30:00+08:00`);

    accountsRepo.readAccountBroker = async () => ({ broker: 'other', import_unit: 'sheet' });
    accountsRepo.listDailyPricesAt = async () => [];
    accountsRepo.listRecentNavDates = async () => [];
    cbValSvc.getValuationByCodes = async () => ({});

    try {
      const req = { session: { user: TOXIC_FIXTURES.HEX64_ACCOUNT_ID } };
      const preloadedQuotes = {
        changeToday: today,
        changeMarkets: { CN: true, HK: true },
        quotes: {
          // 1) 已确认正式收盘价，盘后时间后移 72 分钟（15:02:57 -> 16:14:57）
          '600582': { price: 5.28, change: -0.75, quote_time: `${today}T16:14:57+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh600582' },
          // 2) 真实平盘 0%
          '600000': { price: 10.0, change: 0, quote_time: `${today}T16:14:00+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh600000' },
          // 3) 同日不同价
          '600741': { price: 16.80, change: 0.90, quote_time: `${today}T16:14:49+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh600741' },
          // 4) 未确认日价（close + candidate + isFinal=false）
          '601398': { price: 6.10, change: 1.20, quote_time: `${today}T16:14:00+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh601398' },
          // 5) 缺失报价时间
          '600036': { price: 35.0, change: 0.50, quote_time: null, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh600036' },
          // 6) 缺失报价价格
          '601318': { price: null, change: 0.80, quote_time: `${today}T16:14:00+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh601318' },
          // 7) 腾讯收盘价混入日线兜底涨跌 tushare_daily
          '600519': { price: 1500, change: 1.11, quote_time: `${today}T16:14:00+08:00`, source: 'tencent', changeSource: 'tushare_daily', market: 'sh', symbol: 'sh600519' },
          // 8) 盘中实时价同价异时（相差 2 秒）
          '000672': { price: 12.05, change: -0.58, quote_time: `${today}T14:30:02+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz000672' },
          // 9) 午休最后价同价异时（相差 5 秒）
          '127049': { price: 100.199, change: 0.11, quote_time: `${today}T11:30:05+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz127049' },
          // 10) 收盘待确认价缺失 priceQuoteAt
          '110085': { price: 94.189, change: -0.36, quote_time: `${today}T15:05:12+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh110085' },
          // 11) 跨日报价（昨日）
          '601766': { price: 6.73, change: 1.20, quote_time: '2026-12-24T15:00:00+08:00', source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh601766' },
          // 12) 同码不同交易所（000001.SH vs sz000001）
          '000001.SH': { price: 3557.74, change: -0.72, quote_time: `${today}T16:14:27+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz000001' },
          // 13) 历史回退价 stale_close
          '600219': { price: 4.16, change: -0.72, quote_time: `${today}T16:14:46+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh600219' },
          // 14) 正式收盘价但缺少 priceIsFinal（未显式 true）
          '600866': { price: 4.14, change: 0.49, quote_time: `${today}T16:14:52+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sh', symbol: 'sh600866' },
          // 15) F-01：裸代码持仓（沪市）配深市 sz000001
          '000001': { price: 11.5, change: -1.2, quote_time: `${today}T16:14:00+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz000001' },
          // 16) F-01/#306：历史错标（沪市）经主档纠偏为 161226.SZ（priceLabelCorrected=true）配 sz161226
          '161226': { price: 1.266, change: -0.86, quote_time: `${today}T16:14:09+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz161226' },
          // 17) F-02：PG Date 带毫秒，相差 1.8s（>1s，必须拦截）
          '000719': { price: 13.72, change: 0.29, quote_time: `${today}T14:29:59.100+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz000719' },
          // 18) F-02：PG Date 带毫秒，相差 150ms（<=1s，必须放行）
          '123151': { price: 115.569, change: -0.81, quote_time: `${today}T14:30:01.050+08:00`, source: 'tencent', changeSource: 'tencent', market: 'sz', symbol: 'sz123151' },
          // 19) F-05：港股无 priceQuoteAt，16:02（早于 CAS 16:08）必须拦截
          '00700': { price: 420.0, change: 1.5, quote_time: `${today}T16:02:00+08:00`, source: 'tencent', changeSource: 'tencent', market: 'hk', symbol: 'hk00700' },
          // 20) F-05：港股无 priceQuoteAt，16:09（>= CAS 16:08）必须放行
          '01919': { price: 18.28, change: 0.05, quote_time: `${today}T16:09:00+08:00`, source: 'tencent', changeSource: 'tencent', market: 'hk', symbol: 'hk01919' },
        },
      };
      const result = {
        positions: [
          { code: '600582', market: '沪市', price: 5.28, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: pgTodayDate, priceQuoteAt: `${today}T15:02:57+08:00`, priceSource: 'market_close_task:A股' },
          { code: '600000', market: '沪市', price: 10.0, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '600741', market: '沪市', price: 16.71, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:49+08:00`, priceSource: 'market_close_task:A股' },
          { code: '601398', market: '沪市', price: 6.10, priceKind: 'close', priceQuality: 'candidate', priceIsFinal: false, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '600036', market: '沪市', price: 35.0, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '601318', market: '沪市', price: 50.0, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '600519', market: '沪市', price: 1500, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '000672', market: '深市', price: 12.05, priceKind: 'realtime', priceQuality: 'candidate', priceIsFinal: false, priceTradeDate: today, priceQuoteAt: `${today}T14:30:00+08:00`, priceSource: 'market_quote_cache:tencent' },
          { code: '127049', market: '深市', price: 100.199, priceKind: 'intraday_last', priceQuality: 'candidate', priceIsFinal: false, priceTradeDate: today, priceQuoteAt: `${today}T11:30:00+08:00`, priceSource: 'market_quote_cache:tencent' },
          { code: '110085', market: '沪市', price: 94.189, priceKind: 'after_close_pending', priceQuality: 'candidate', priceIsFinal: false, priceTradeDate: today, priceQuoteAt: null, priceSource: 'market_quote_cache:tencent' },
          { code: '601766', market: '沪市', price: 6.73, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '000001.SH', market: '沪市', price: 3557.74, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '600219', market: '沪市', price: 4.16, priceKind: 'stale_close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '600866', market: '沪市', price: 4.14, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: undefined, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '000001', market: '沪市', subtype: '指数', price: 11.5, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:00+08:00`, priceSource: 'market_close_task:A股' },
          { code: '161226', market: '沪市', subtype: '股票', price: 1.266, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: `${today}T15:02:09+08:00`, priceSource: 'market_close_task:LOF/ETF', priceCanonicalCode: '161226.SZ', priceExchange: 'SZSE', priceLabelCorrected: true },
          { code: '000719', market: '深市', price: 13.72, priceKind: 'realtime', priceQuality: 'candidate', priceIsFinal: false, priceTradeDate: today, priceQuoteAt: new Date(`${today}T14:30:00.900+08:00`), priceSource: 'market_quote_cache:tencent' },
          { code: '123151', market: '深市', price: 115.569, priceKind: 'realtime', priceQuality: 'candidate', priceIsFinal: false, priceTradeDate: today, priceQuoteAt: new Date(`${today}T14:30:00.900+08:00`), priceSource: 'market_quote_cache:tencent' },
          { code: '00700', market: '港股', price: 420.0, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: null, priceSource: 'market_close_task:港股' },
          { code: '01919', market: '港股', price: 18.28, priceKind: 'close', priceQuality: 'confirmed', priceIsFinal: true, priceTradeDate: today, priceQuoteAt: null, priceSource: 'market_close_task:港股' },
        ],
      };

      assert.ok(CoreDate.dateInZone(pgTodayDate, 'Asia/Shanghai') === today);
      await accountsRouter.attachHoldingViewExtras(req, '本人账户', result, preloadedQuotes);
      const ch = result.changes;
      assert.strictEqual(ch['600582'], -0.75, '已确认正式收盘价同日同价可信来源允许盘后时间后移');
      assert.strictEqual(ch['600000'], 0, '真实平盘 0% 必须保留');
      assert.strictEqual(ch['600741'], undefined, '同日不同价必须拦截');
      assert.strictEqual(ch['601398'], undefined, '未确认日价（candidate / isFinal=false）不得放宽');
      assert.strictEqual(ch['600036'], undefined, '缺失报价时间必须拦截');
      assert.strictEqual(ch['601318'], undefined, '缺失报价价格必须拦截');
      assert.strictEqual(ch['600519'], undefined, '日线兜底涨跌 tushare_daily 不得混搭腾讯收盘价');
      assert.strictEqual(ch['000672'], undefined, '盘中实时价同价异时(>1s)必须拦截');
      assert.strictEqual(ch['127049'], undefined, '午休最后价同价异时(>1s)必须拦截');
      assert.strictEqual(ch['110085'], undefined, '收盘待确认价缺 priceQuoteAt 必须拦截');
      assert.strictEqual(ch['601766'], undefined, '跨日报价必须拦截');
      assert.strictEqual(ch['000001.SH'], undefined, '同码不同交易所（.SH vs sz）必须拦截');
      assert.strictEqual(ch['600219'], undefined, '历史回退价 stale_close 必须拦截');
      assert.strictEqual(ch['600866'], undefined, '缺 priceIsFinal===true 的 close 必须拦截');
      assert.strictEqual(ch['000001'], undefined, 'F-01：裸代码沪市持仓必须拦截深市 sz000001');
      assert.strictEqual(ch['161226'], -0.86, 'F-01/#306：主档纠偏后的 161226.SZ 必须放行 sz161226');
      assert.strictEqual(ch['000719'], undefined, 'F-02：PG Date 毫秒差 1.8s（>1s）必须拦截');
      assert.strictEqual(ch['123151'], -0.81, 'F-02：PG Date 毫秒差 150ms（<=1s）必须放行');
      assert.strictEqual(ch['00700'], undefined, 'F-05：港股缺 priceQuoteAt 时 16:02 早于 CAS 16:08 必须拦截');
      assert.strictEqual(ch['01919'], 0.05, 'F-05：港股缺 priceQuoteAt 时 16:09 >= CAS 16:08 必须放行');
    } finally {
      Date.now = origNow;
      accountsRepo.readAccountBroker = origBroker;
      accountsRepo.listDailyPricesAt = origListDaily;
      accountsRepo.listRecentNavDates = origNavDates;
      cbValSvc.getValuationByCodes = origCbVal;
      marketSvc.todayCN = origToday;
    }
  });

  // ===== 2. #312 withCrossProcessQuoteLock 连接失败禁止无锁采集 =====
  await test('#312 withCrossProcessQuoteLock 在数据库连接失败或缺失时拒绝无锁执行并抛 DATASET_LOCKED', async () => {
    const dbMod = require('../db');
    const origConnect = dbMod.pool.connect;
    const mcPath = require.resolve('../jobs/marketClose');
    delete require.cache[mcPath];
    const { withCrossProcessQuoteLock } = require(mcPath);

    try {
      // 场景 A：pool.connect() 抛错
      let executed = false;
      dbMod.pool.connect = async () => { throw new Error('ECONNREFUSED'); };
      await assert.rejects(
        () => withCrossProcessQuoteLock('2026-12-25:A股', async () => { executed = true; return 'bad'; }),
        err => err && err.code === 'DATASET_LOCKED' && err.retryable === true && err.errorType === 'in_progress'
      );
      assert.strictEqual(executed, false, '连接失败时严禁执行无锁采集回调');

      // 场景 B：pool.connect 不存在
      dbMod.pool.connect = undefined;
      await assert.rejects(
        () => withCrossProcessQuoteLock('2026-12-25:A股', async () => { executed = true; return 'bad'; }),
        err => err && err.code === 'DATASET_LOCKED' && err.retryable === true
      );
      assert.strictEqual(executed, false, '缺少 connect 入口时严禁执行无锁采集回调');

      // 场景 C（F-08）：releaseQuoteLock 抛错时必须向 client.release(err) 传入错误以销毁连接
      const mcRepo = require('../repositories/marketCloseRepository');
      const origTryAcquire = mcRepo.tryAcquireQuoteLock;
      const origReleaseLock = mcRepo.releaseQuoteLock;
      let releaseArg = 'NOT_CALLED';
      dbMod.pool.connect = async () => ({
        release: (arg) => { releaseArg = arg; },
      });
      mcRepo.tryAcquireQuoteLock = async () => ({ rows: [{ ok: true }] });
      mcRepo.releaseQuoteLock = async () => { throw new Error('lock_release_network_error'); };
      try {
        const out = await withCrossProcessQuoteLock('2026-12-25:A股', async () => 'ok');
        assert.strictEqual(out, 'ok');
        assert.ok(releaseArg instanceof Error, `F-08：解锁失败时必须传 Error 给 client.release，实际: ${releaseArg}`);
      } finally {
        mcRepo.tryAcquireQuoteLock = origTryAcquire;
        mcRepo.releaseQuoteLock = origReleaseLock;
      }
    } finally {
      dbMod.pool.connect = origConnect;
      delete require.cache[mcPath];
    }
  });

  // ===== 3. #315 后台任务用途与大白话错误翻译 =====
  await test('#315 admin.js 覆盖全部 41 个注册任务用途说明并大白话翻译 8 类报错', async () => {
    const { JOB_DEFINITIONS } = require('../services/jobDefinitions');
    const adminCode = fs.readFileSync(path.join(__dirname, '../../public/js/views/admin-jobs-view.js'), 'utf8');
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const ctx = vm.createContext({
      window: dom.window,
      document: dom.window.document,
      console,
      navigator: dom.window.navigator,
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      Date,
      Intl,
      escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      fmtTime: (v) => String(v || ''),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    // 抽取 admin.js 的字典与纯函数区间（不含启动监听）
    const startIdx = adminCode.indexOf('const JOB_LABELS = {');
    const endIdx = adminCode.indexOf('function adminSetManualJobBusy');
    assert.ok(startIdx > 0 && endIdx > startIdx, '应定位到 admin.js 任务文案段');
    vm.runInContext(adminCode.slice(startIdx, endIdx), ctx);

    const missingPurposes = [];
    for (const def of JOB_DEFINITIONS) {
      const label = ctx.jobLabel(def.jobCode);
      const purpose = ctx.jobPurpose(def.jobCode);
      assert.ok(label && label !== def.jobCode, `任务 ${def.jobCode} 应有中文名称，实际: ${label}`);
      if (!purpose || !purpose[0] || !purpose[1]) missingPurposes.push(def.jobCode);
    }
    assert.deepStrictEqual(missingPurposes, [], `存在缺失用途说明的任务: ${missingPurposes.join(', ')}`);
    assert.ok(ctx.jobLabel('convertible_bond_quotes_refresh').includes('已停排'), '停排任务名应标明已停排');
    assert.ok(ctx.jobPurpose('convertible_bond_quotes_refresh')[0].includes('已停排'), '停排任务用途应标明已停排');

    const samples = [
      'convertible_bond_quotes_refresh/core 未登记可跳过发布，不能以 skipDatasetPublication 绕过发布门禁',
      'market_close:LOF/ETF/core 未登记可跳过发布，不能以 skipDatasetPublication 绕过发布门禁',
      'market_close:A股/core 未登记可跳过发布，不能以 skipDatasetPublication 绕过发布门禁',
      'exchange_announcements_sync/ipo_evening 未登记可跳过发布，不能以 skipDatasetPublication 绕过发布门禁',
      'non_trading_window',
      'DATASET_LOCKED',
      'DATASET_INCOMPLETE',
      'JOB_FAILED',
      'prediction_ready 阶段未完成：二级行业待补 1 项',
    ];
    for (const raw of samples) {
      const shown = ctx.translateJobText(raw);
      assert.ok(!/skipDatasetPublication|non_trading_window|DATASET_LOCKED|DATASET_INCOMPLETE|JOB_FAILED|prediction_ready|ipo_evening|convertible_bond_quotes_refresh\/core|market_close:/.test(shown),
        `翻译后不应暴露原始代码: "${raw}" -> "${shown}"`);
      assert.ok(!shown.includes('该后台任务'), `已知任务不应回退「该后台任务」: "${raw}" -> "${shown}"`);
    }
    // F-03：保护 SQL schema.table，不得把 core.instruments 改写成「核心数据同步.instruments」（Permission denied 为既有翻译）
    assert.strictEqual(ctx.translateJobText('permission denied for table core.instruments'), '权限不足 for table core.instruments');
    assert.strictEqual(ctx.translateJobText('core.company_controllers 缺少记录'), 'core.company_controllers 缺少记录');
  });

  // ===== 4. #318 个股分析基本信息六类紧凑布局与组件隔离 =====
  await test('#318 个股分析基本信息按六类渲染、港股隔离 A 股字段且不影响共用指标组件', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '../../public/js/stock-analysis.js'), 'utf8');
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const w = dom.window;
    w.escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    w.fmtGroupedNumber = (v, d) => Number(v).toFixed(d);
    w.AppTooltip = {};
    w.BusinessTable = { attach() {} };
    w.stockAnalysisRenderValuationChart = () => {};
    w.stockAnalysisState = { detail: null };
    w.eval(js);

    // 港股夹具（含估算分红、区间年化、缺数原因）
    w.stockAnalysisRender({
      market: 'HK',
      ts_code: '00700.HK',
      name: '腾讯控股',
      as_of: '2026-12-24',
      list_date: '2004-06-16',
      display: {
        market: 'HK',
        currency: 'HKD',
        report_currency: 'CNY',
        currency_label: '港元 (HKD)',
        report_currency_label: '人民币 (CNY)',
        field_status: {
          pb_ex_goodwill: { reason: 'goodwill_not_collected' },
        },
      },
      industry_info: { name: '互联网', level: '二级', system: '申万2021' },
      actual_controller: { name: '待核实', type: '' },
      valuation: {
        pe_ttm: 18.5,
        pe_static: 19.2,
        pe_forecast: 16.8,
        pe_three_year_avg: 20.1,
        pb: 3.4,
        pb_ex_goodwill: null,
        dividend_yield: 0.012,
        payout_ratio: 0.25,
        cumulative_payout_ratio: 0.18,
        average_dividend_yield: 0.01,
        dividend_is_estimated: true,
        roe: 21.5,
        roa: 12.1,
        annualized_return_since_listing: 0.15,
        return_start_mode: 'range',
        return_start_date: '2016-12-24',
        market_cap: 3.5e12,
        circulating_market_cap: null,
      },
      latest_report: { end_date: '20260930', type: '三季报', ann_date: '20261113' },
      performance_forecast: null,
      stability: {},
      growth: {},
      safety: { net_cash: 1e11, cash_ratio: 0.5 },
      cashflow: { fcf_latest: 1.5e11 },
      events: [],
      data_quality: {},
    });

    const valRoot = w.document.getElementById('stock-analysis-valuation');
    const headings = Array.from(valRoot.querySelectorAll('h4')).map(h => h.textContent.trim());
    assert.deepStrictEqual(headings, ['公司资料', '估值水平', '分红与股息', '盈利与回报', '市值结构', '报告与预期']);
    assert.ok(valRoot.querySelectorAll('.stock-analysis-info-list').length === 6, '基本信息区应为 6 组紧凑列表');
    assert.strictEqual(valRoot.querySelectorAll('.stock-analysis-metric').length, 0, '基本信息区不应再使用旧大卡片');
    assert.ok(!valRoot.textContent.includes('A股市值'), '港股不得渲染 A股市值');
    assert.ok(!valRoot.textContent.includes('自由流通市值'), '港股不得渲染自由流通市值');
    assert.ok(valRoot.textContent.includes('估算'), '港股估算分红必须保留可见「估算」标识');
    assert.ok(valRoot.textContent.includes('区间年化'), '区间年化必须保留可见标识');
    assert.ok(valRoot.textContent.includes('缺数'), '缺数指标必须保留可见「缺数」标识');
    // 确认共用 stockAnalysisMetric 的安全性/现金流未被改坏
    assert.ok(w.document.getElementById('stock-analysis-safety').querySelectorAll('.stock-analysis-metric').length > 0, '财务安全性应继续使用原共用组件');
    assert.ok(w.document.getElementById('stock-analysis-cashflow').querySelectorAll('.stock-analysis-metric').length > 0, '现金流应继续使用原共用组件');

    // F-07：仅 d.market === 'HK'（缺失 display.market）时同样不得渲染 A股市值 / 自由流通市值
    w.stockAnalysisRender({
      market: 'HK',
      ts_code: '00700.HK',
      name: '腾讯控股',
      as_of: '2026-12-24',
      list_date: '2004-06-16',
      display: { currency: 'HKD', report_currency: 'CNY' },
      industry_info: { name: '互联网', level: '二级', system: '申万2021' },
      actual_controller: { name: '待核实', type: '' },
      valuation: { market_cap: 3.5e12, circulating_market_cap: null },
      latest_report: {},
      performance_forecast: null,
      stability: {},
      growth: {},
      safety: {},
      cashflow: {},
      events: [],
      data_quality: {},
    });
    assert.ok(!valRoot.textContent.includes('A股市值'), 'F-07：缺 display.market 的港股不得渲染 A股市值');
    assert.ok(!valRoot.textContent.includes('自由流通市值'), 'F-07：缺 display.market 的港股不得渲染自由流通市值');
  });

  // ===== 5. #319 /api/stock-selection/screen 真实接缝 + requestTiming 分阶段计时（F-04/F-06） =====
  await test('#319 POST /api/stock-selection/screen 走真实 screenStocksRealtime 与 attachCandidateExtras 记录分阶段耗时并脱敏', async () => {
    const express = require('express');
    const requestTiming = require('../services/requestTiming');
    const svcPath = require.resolve('../services/stockSelectionService');
    const routePath = require.resolve('../routes/stockSelection');
    const repo = require('../repositories/stockSelectionRepository');
    const txMod = require('../db/transaction');
    const authMw = require('../middleware/auth');

    const origCreateExec = txMod.createReadOnlyTimeoutExecutor;
    const origRequireLogin = authMw.requireLogin;
    const origInfo = console.info;
    const origMethods = {};
    // 反馈 F-01：本用例验证路由分阶段耗时与脱敏，不构造全市场覆盖数据；完整性门控在此替身为就绪。
    const readinessMod = require('../services/stockSelectionReadiness');
    const origAssessPeriodReadiness = readinessMod.assessPeriodReadiness;
    readinessMod.assessPeriodReadiness = async () => ({
      ready: true, readinessStatus: 'ready', missingDatasets: [], missingDomains: [], evidence: {},
    });
    const stubRepo = {
      loadSelectionPartitionWatermark: async () => 'wm-test-1',
      loadMarketValuation: async () => ({ trade_date: '2026-12-24', pe: 12.5, pb: 1.4 }),
      loadUniverse: async () => ([
        { instrument_id: 101, company_id: 201, code: '600001', name: '测试甲', market: 'CN', exchange_code: 'SSE', list_date: '2010-01-01', current_pb: 1.2, pb: 1.2, pe_ttm: 10, total_market_cap: 1e10, close: 10 },
      ]),
      loadPbWindow: async () => ({ byInstrument: new Map(), expectedDays: 0 }),
      loadEquityFacts: async () => new Map(),
      loadAnnualProfits: async () => new Map(),
      loadDividendWindow: async () => new Map(),
      loadAnnualDividends: async () => new Map(),
      loadIndustries: async () => new Map(),
      loadTtmInputs: async () => new Map(),
      loadFxRatesForPairs: async () => new Map(),
      loadPbMissingDaysForCodes: async () => new Map(),
      loadMemberFundamentals: async () => new Map(),
      loadCandidateIndicatorAnnual: async () => [],
      loadCandidatePbPercentiles: async () => [],
      loadCandidateLatestCloses: async () => [],
      loadCandidateLatestMarketCaps: async () => [],
      // 反馈 F-01（第三/四轮）：输入版本与目标日版本读取替身，本用例禁止触达数据库。
      loadSelectionInputVersions: async () => ({ token: 'stub-input-version', values: {} }),
      lockSelectionInputVersions: async () => ({ token: 'stub-input-version', values: {} }),
      loadSelectionInputDateVersions: async () => ({ token: 'stub-date-version', rowCount: 0, totalVersion: '0' }),
    };
    for (const [k, fn] of Object.entries(stubRepo)) {
      origMethods[k] = repo[k];
      repo[k] = fn;
    }

    const capturedLogs = [];
    let capturedTiming = null;
    const secretExcludedCode = 'EXCL_SECRET_999';
    txMod.createReadOnlyTimeoutExecutor = () => ({ isParallelReadPool: true, async query() { return { rows: [] }; } });
    authMw.requireLogin = (req, res, next) => next();

    const prevSlowMs = process.env.SCREEN_SLOW_LOG_MS;
    const prevEnabled = process.env.STOCK_SELECTION_REALTIME;
    process.env.SCREEN_SLOW_LOG_MS = 'invalid_not_a_number';
    process.env.STOCK_SELECTION_REALTIME = '1';
    console.info = (...args) => capturedLogs.push(args.join(' '));

    delete require.cache[svcPath];
    delete require.cache[routePath];
    const svc = require(svcPath);
    const origGetSettings = svc.getSettings;
    svc.resetScreenStateForTests();
    svc.getSettings = async () => ({ settings: { positionRatioA: 1, excludedCodesA: [secretExcludedCode] } });
    const selectionRouter = require(routePath);
    const app = express();
    app.use(express.json());
    app.use(requestTiming.begin);
    app.use((req, res, next) => {
      req.session = { user: TOXIC_FIXTURES.HEX64_ACCOUNT_ID };
      res.on('finish', () => { capturedTiming = requestTiming.summary(req.timing); });
      next();
    });
    app.use('/api/stock-selection', selectionRouter);

    try {
      await withExpressBridge(app, async ({ baseUrl }) => {
        // 先验证 SCREEN_SLOW_LOG_MS 非数字不会变 NaN 静默失活（回退默认 2000ms，不打慢日志）
        const resp0 = await fetch(`${baseUrl}/api/stock-selection/screen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ market: 'CN', asOfDate: '2026-12-24' }),
        });
        assert.strictEqual(resp0.status, 200, `期望 200 实际 ${resp0.status}: ${await resp0.clone().text()}`);
        assert.ok(capturedTiming.phases.screen_settings > 0, '真实路由应记录 screen_settings');
        assert.ok(capturedTiming.phases.screen_watermark > 0, '真实服务应记录 screen_watermark');
        assert.ok(capturedTiming.phases.screen_compute >= 0, '真实服务应记录 screen_compute');
        assert.ok(capturedTiming.phases.screen_hydrate >= 0, '真实服务应记录 screen_hydrate');
        assert.ok(capturedTiming.phases.screen_members >= 0, '真实服务应记录 screen_members');
        assert.ok(capturedTiming.phases.screen_extras_total >= 0, '真实服务应记录 screen_extras_total');
        assert.ok(capturedTiming.phases.screen_serialize >= 0, '真实路由应记录 screen_serialize');
        assert.strictEqual(capturedLogs.find(line => line.includes('screen_slow')), undefined, 'SCREEN_SLOW_LOG_MS 非数字时应回退默认 2000ms，不误打慢日志');

        // 设为 0 验证真实 screen_slow 结构化日志输出且脱敏（不含账号和排除代码）
        process.env.SCREEN_SLOW_LOG_MS = '0';
        const resp1 = await fetch(`${baseUrl}/api/stock-selection/screen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ market: 'CN', asOfDate: '2026-12-24' }),
        });
        assert.strictEqual(resp1.status, 200);
        const body = await resp1.json();
        assert.strictEqual(body.ok, true);
      });
      const slowLog = capturedLogs.find(line => line.includes('screen_slow'));
      assert.ok(slowLog, '设为 0 后应输出真实 screen_slow 结构化日志');
      const parsed = JSON.parse(slowLog.slice(slowLog.indexOf('{')));
      assert.strictEqual(parsed.market, 'CN');
      assert.strictEqual(parsed.asOfDate, '2026-12-24');
      assert.strictEqual(typeof parsed.extrasMissCount, 'number');
      assert.ok(parsed.phases && parsed.phases.screen_watermark !== undefined, 'screen_slow 应包含真实 screen_watermark 阶段');
      assert.ok(!slowLog.includes(TOXIC_FIXTURES.HEX64_ACCOUNT_ID), '慢请求日志不得泄露账号标识');
      assert.ok(!slowLog.includes(secretExcludedCode), '慢请求日志不得泄露用户排除清单');
    } finally {
      readinessMod.assessPeriodReadiness = origAssessPeriodReadiness;
      svc.getSettings = origGetSettings;
      txMod.createReadOnlyTimeoutExecutor = origCreateExec;
      authMw.requireLogin = origRequireLogin;
      console.info = origInfo;
      for (const [k, fn] of Object.entries(origMethods)) repo[k] = fn;
      if (prevSlowMs === undefined) delete process.env.SCREEN_SLOW_LOG_MS;
      else process.env.SCREEN_SLOW_LOG_MS = prevSlowMs;
      if (prevEnabled === undefined) delete process.env.STOCK_SELECTION_REALTIME;
      else process.env.STOCK_SELECTION_REALTIME = prevEnabled;
      svc.resetScreenStateForTests();
      delete require.cache[routePath];
      delete require.cache[svcPath];
    }
  });

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();

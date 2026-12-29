'use strict';
// 市场周期「常见指数」实时链路行为回归（2026-12-05 线上：常见指数不实时更新）。
// 根因：marketState.getCurrentMarketStates() 返回 { businessDate, time, markets: { CN, HK } }，
// 服务却直接读 states.CN，开盘判定恒为 false，实时行情从未请求；缓存读回的 Date 型报价时间
// 也会让日期校验失效。另补：休市/日终入库前用缓存里更晚的收盘报价补位，零外采。
// 本文件用 require 缓存替身驱动真实 getIndicesOverview / getWatermarkVersion，不连库、不外采。
const assert = require('assert');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const resolve = rel => require.resolve(path.join(SERVER, rel));

const calls = [];
let currentStates = null;
let cacheRows = new Map();
let liveRows = new Map();

function stub(rel, exportsObj) {
  const id = resolve(rel);
  require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj };
}

function historyRows() {
  const codes = ['000001.SH', '000985', '399001.SZ', 'CSI300', '399006.SZ', '000688.SH', '899050.BJ', 'HSI', 'HSCEI', 'HSTECH'];
  const rows = [];
  for (const code of codes) {
    rows.push({ index_code: code, date: '2026-12-02', close: 100, pe: 10, pb: 1 });
    rows.push({ index_code: code, date: '2026-12-03', close: 110, pe: 11, pb: 1.1 });
  }
  return rows;
}

stub('repositories/marketStrategyRepository.js', {
  readAllIndicesHistory: async () => historyRows(),
  readIndicesWatermark: async () => ({ latest_date: '2026-12-03', latest_ingested: '2026-12-04 01:07:00' }),
});
stub('services/marketState.js', {
  getCurrentMarketStates: async () => currentStates,
});
stub('dataAccess/marketDatasets.js', {
  readRealtimeQuotes: async (args) => {
    calls.push(args);
    return args.cacheOnly ? cacheRows : liveRows;
  },
});

const svc = require('../services/marketCycleIndicesService');

function marketsShape(cn, hk) {
  return { businessDate: cn.businessDate, time: cn.time, markets: { CN: cn, HK: hk } };
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  calls.length = 0;
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}: ${e.stack || e.message}`); }
}

(async () => {
  console.log('=== 常见指数实时链路行为回归 ===');

  await test('normalizeMarketStates 拆开 markets 嵌套结构，兼容旧平铺结构', () => {
    const cn = { status: 'open', isTradingNow: true };
    assert.strictEqual(svc.normalizeMarketStates({ markets: { CN: cn } }).CN, cn);
    assert.strictEqual(svc.normalizeMarketStates({ CN: cn }).CN, cn);
    assert.strictEqual(svc.normalizeMarketStates(null).HK.status, 'unknown');
  });

  await test('盘中（真实 markets 结构）必须请求实时行情并覆盖日涨跌', async () => {
    currentStates = marketsShape(
      { status: 'open', isTradingNow: true, isAfterMarketClose: false, time: '10:05', businessDate: '2026-12-04' },
      { status: 'open', isTradingNow: true, isAfterMarketClose: false, time: '10:05', businessDate: '2026-12-04' },
    );
    liveRows = new Map([
      ['000001.SH', { price: 121, change: 10, quote_time: '2026-12-04T10:05:00+08:00', source: 'tencent' }],
      // 缓存表读回的 Date 型报价时间也必须被正确识别为当日
      ['HSI', { price: 130, change: 18.18, quote_time: new Date('2026-12-04T02:05:00Z'), source: 'tencent' }],
    ]);
    const overview = await svc.getIndicesOverview();
    const live = calls.find(c => !c.cacheOnly);
    assert.ok(live, '开盘后必须发起实时行情读取（修复前因读不到 states.CN 永不触发）');
    assert.strictEqual(live.codes.length, 10, '10 只指数均应进入实时列表');
    assert.strictEqual(overview.marketOpen, true);
    assert.strictEqual(overview.hasRealtime, true);
    const sh = overview.indices.find(i => i.indexCode === '000001.SH');
    assert.strictEqual(sh.isRealtime, true);
    assert.strictEqual(sh.displayClose, 121);
    assert.strictEqual(sh.periods['1d'].pct, 10);
    const hsi = overview.indices.find(i => i.indexCode === 'HSI');
    assert.strictEqual(hsi.isRealtime, true, 'Date 型报价时间应按上海时区判为当日');
    assert.strictEqual(hsi.displayTime, '2026-12-04 10:05');
  });

  await test('跨日旧报价不得冒充当日实时', async () => {
    currentStates = marketsShape(
      { status: 'open', isTradingNow: true, time: '10:05', businessDate: '2026-12-04' },
      { status: 'open', isTradingNow: true, time: '10:05', businessDate: '2026-12-04' },
    );
    liveRows = new Map([['000001.SH', { price: 121, change: 10, quote_time: new Date('2026-12-03T07:00:00Z') }]]);
    const overview = await svc.getIndicesOverview();
    const sh = overview.indices.find(i => i.indexCode === '000001.SH');
    assert.strictEqual(sh.isRealtime, false, '前一日缓存报价不能当作当日实时');
    assert.strictEqual(sh.latestClose, 110);
  });

  await test('休市且历史库未落最近交易日：只读缓存补位最近收盘，零外采', async () => {
    currentStates = marketsShape(
      { status: 'closed', isTradingNow: false, isAfterMarketClose: false, time: '00:20', businessDate: '2026-12-05' },
      { status: 'closed', isTradingNow: false, isAfterMarketClose: false, time: '00:20', businessDate: '2026-12-05' },
    );
    cacheRows = new Map([
      ['000001.SH', { price: 121, change: 10, quote_time: new Date('2026-12-04T08:14:27Z') }],
      ['HSI', { price: 99, change: -10, quote_time: '2026-12-03T16:08:00+08:00' }], // 不晚于历史，不补位
    ]);
    const overview = await svc.getIndicesOverview();
    assert.ok(calls.length > 0 && calls.every(c => c.cacheOnly === true), '休市只允许 cacheOnly 读取，禁止外采');
    assert.strictEqual(overview.hasRealtime, false);
    const sh = overview.indices.find(i => i.indexCode === '000001.SH');
    assert.strictEqual(sh.latestDate, '2026-12-04');
    assert.strictEqual(sh.latestClose, 121);
    assert.strictEqual(sh.historyLatestDate, '2026-12-03');
    assert.strictEqual(sh.closeSource, 'quote_cache');
    assert.strictEqual(sh.periods['1d'].pct, 10);
    assert.strictEqual(sh.latestPe, 11, '补位收盘不含估值，PE 仍取最近有效值');
    assert.strictEqual(overview.asOfDate, '2026-12-04');
    const hsi = overview.indices.find(i => i.indexCode === 'HSI');
    assert.strictEqual(hsi.latestDate, '2026-12-03');
    assert.ok(!hsi.closeSource);
  });

  await test('休市 ETag 纳入缓存最后报价时间，开盘 ETag 按报价到期状态滚动且不受分钟桶无故击穿', async () => {
    currentStates = marketsShape(
      { status: 'closed', time: '00:20', businessDate: '2026-12-05' },
      { status: 'closed', time: '00:20', businessDate: '2026-12-05' },
    );
    cacheRows = new Map([['000001.SH', { price: 121, quote_time: new Date('2026-12-04T08:14:27Z') }]]);
    const closed = await svc.getWatermarkVersion();
    assert.match(closed, /\|closed\|q:2026-12-04 16:14:27$/);
    assert.ok(calls.every(c => c.cacheOnly === true), '休市计算 ETag 不得外采');
    currentStates = marketsShape(
      { status: 'open', isTradingNow: true, time: '10:05', businessDate: '2026-12-04' },
      { status: 'closed', time: '10:05', businessDate: '2026-12-04' },
    );
    const openWm = await svc.getWatermarkVersion();
    assert.match(openWm, /\|rt\|cn:1\|/, '开盘后 ETag 必须进入实时展示版本');
    assert.match(openWm, /\|exp:\d+\|/, '实时缓存缺失/过期时应标记到期以触发一次受控刷新');
  });

  await test('发布功能验收探针：开盘无实时判 FUNC_FAIL，开盘有实时判 FUNC_OK，休市判 FUNC_CLOSED', async () => {
    stub('repositories/tencentQuoteCacheRepository.js', { loadCache: async () => new Map(), saveCache: async () => {} });
    const { evaluateIndicesAcceptance } = require('../scripts/acceptMarketCycleIndices');
    const openState = { status: 'open', isTradingNow: true, time: '10:05', businessDate: '2026-12-04' };
    const closedState = { status: 'closed', time: '00:20', businessDate: '2026-12-05' };
    const mk = (isRealtime, latestDate = '2026-12-03') => ({
      marketOpen: true,
      indices: require('../domain/marketIndexCatalog').MARKET_INDICES.map(m => ({ indexCode: m.indexCode, isRealtime, latestDate })),
    });
    const bad = evaluateIndicesAcceptance({ states: { CN: openState, HK: openState }, overview: mk(false) });
    assert.strictEqual(bad.verdict, 'FUNC_FAIL', '修复前生产形态（开盘却无实时）必须判失败');
    assert.strictEqual(bad.failures.length, 10);
    assert.strictEqual(evaluateIndicesAcceptance({ states: { CN: openState, HK: openState }, overview: mk(true) }).verdict, 'FUNC_OK');
    assert.strictEqual(evaluateIndicesAcceptance({ states: { CN: openState, HK: openState }, overview: mk(false, '2026-12-04') }).verdict, 'FUNC_OK', '已落当日收盘可不走实时');
    const closed = evaluateIndicesAcceptance({ states: { CN: closedState, HK: closedState }, overview: { ...mk(false), marketOpen: false } });
    assert.strictEqual(closed.verdict, 'FUNC_CLOSED');
    const noFlag = evaluateIndicesAcceptance({ states: { CN: openState, HK: closedState }, overview: { ...mk(true), marketOpen: false } });
    assert.ok(noFlag.failures.includes('overview_marketOpen_false'));
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed) process.exit(1);
})();

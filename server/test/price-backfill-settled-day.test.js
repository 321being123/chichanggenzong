// 补价守卫：历史日线接口在盘中会返回「当日未完成 K 线」（收盘＝最新价），
// 这条行绝不能当终盘收盘价落库，否则会被共享复用扩散成全账户的错基准。
// 事故来源：2026-11-27 港股 14 只被写成盘中价，基准总资产少记约 6,460 元。
// 收盘后仍必须允许补当天（导入补行情、收盘任务重试都依赖它）。
const assert = require('assert');

function cnToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}
function shift(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

const TODAY = cnToday();
const HISTORY_DAY = shift(TODAY, -3);
const FUTURE_DAY = shift(TODAY, 1);

// 先替换落库函数再加载 replayNav：它在模块顶部解构 saveDailyPrices，
// 之后再改导出不会影响已解构的引用。
const db = require('../db');
const saved = [];
db.saveDailyPrices = async (username, accountName, date, rows) => {
  saved.push({ date, rows });
  return rows.map(row => ({ ...row, written: true }));
};

const navRepo = require('../repositories/navAttributionRepository');
let sharedRangeRows = [];
let sharedAtRows = [];
navRepo.listSharedConfirmedRange = async () => ({ rows: sharedRangeRows });
navRepo.listSharedConfirmedAt = async () => ({ rows: sharedAtRows });

const datasets = require('../dataAccess/marketDatasets');
let seriesRows = [];
// 港股走 readStockDailySeries，A 股/基金/转债走 readHistoricalCloseSeries，两条都要守。
datasets.readStockDailySeries = async () => seriesRows;
datasets.readHistoricalCloseSeries = async () => seriesRows;

const replay = require('../jobs/replayNav');

function savedDates() {
  return saved.map(item => item.date).sort();
}
function resetCollector() {
  saved.length = 0;
}
// 盘中/收盘后的判定是纯函数，直接注入时刻，不依赖测试运行时间。
function at(dateText, clock) {
  return new Date(`${dateText}T${clock}:00+08:00`);
}

(async () => {
  const position = { subtype: '港股' };

  // 0) 时点判定：历史日恒可用，未来日恒不可用，当天按各市场收盘时点
  assert.strictEqual(replay.isSettledBusinessDay(HISTORY_DAY, 'HK'), true, '历史日一律已收盘');
  assert.strictEqual(replay.isSettledBusinessDay(FUTURE_DAY, 'CN'), false, '未来日不得写入');
  assert.strictEqual(replay.isSettledBusinessDay(TODAY, 'CN', at(TODAY, '14:59')), false, 'A 股 15:30 前不算终盘');
  assert.strictEqual(replay.isSettledBusinessDay(TODAY, 'CN', at(TODAY, '15:30')), true, 'A 股 15:30 后可写当天');
  assert.strictEqual(replay.isSettledBusinessDay(TODAY, 'HK', at(TODAY, '15:30')), false, '港股 16:30 前不算终盘');
  assert.strictEqual(replay.isSettledBusinessDay(TODAY, 'HK', at(TODAY, '16:30')), true, '港股 16:30 后可写当天');

  // 1) 直采日线：历史日写入，未来日（接口异常多给的日期）必须被丢弃
  seriesRows = [
    { trade_date: HISTORY_DAY.replace(/-/g, ''), close: 1.135, source_code: 'tencent_day', price_adjust: 'none' },
    { trade_date: FUTURE_DAY.replace(/-/g, ''), close: 1.11, source_code: 'tencent_day', price_adjust: 'none' },
  ];
  sharedRangeRows = [];
  sharedAtRows = [];
  resetCollector();
  await replay.backfillDailyPrices('u1', 'A1', '00570', HISTORY_DAY, FUTURE_DAY, position);
  assert.deepStrictEqual(savedDates(), [HISTORY_DAY], '只允许写终盘已确定的交易日');
  assert.strictEqual(saved[0].rows[0].price, 1.135, '历史日必须保留真实收盘价');

  // 2) 共享复用：收盘任务写好的当天确认价可以复用（导入补行情依赖这条）
  sharedRangeRows = [
    { date: HISTORY_DAY, code: '00570', market: 'HK', price: 1.135, quality: 'confirmed', is_final: true, source: 'shared_close' },
  ];
  seriesRows = [];
  resetCollector();
  await replay.backfillDailyPrices('u1', 'A1', '00570', HISTORY_DAY, HISTORY_DAY, position);
  assert.deepStrictEqual(savedDates(), [HISTORY_DAY], '共享确认价仍按原语义复用');

  // 3) 单日目标在未来：整条链路都不写
  seriesRows = [
    { trade_date: FUTURE_DAY.replace(/-/g, ''), close: 1.11, source_code: 'tencent_day', price_adjust: 'none' },
  ];
  sharedRangeRows = [];
  sharedAtRows = [];
  resetCollector();
  const written = await replay.backfillDailyPrices('u1', 'A1', '00570', FUTURE_DAY, FUTURE_DAY, position, { businessDate: FUTURE_DAY });
  assert.strictEqual(written, false, '没有可写的终盘价时必须如实返回未写入');
  assert.deepStrictEqual(savedDates(), [], '未来日不得写入任何价格行');

  // 4) A 股同一守卫：Tushare 多给的未来行也不能当收盘价
  seriesRows = [
    { trade_date: HISTORY_DAY.replace(/-/g, ''), close: 5.12, source_code: 'tushare', price_adjust: 'none' },
    { trade_date: FUTURE_DAY.replace(/-/g, ''), close: 5.30, source_code: 'tushare', price_adjust: 'none' },
  ];
  sharedRangeRows = [];
  sharedAtRows = [];
  resetCollector();
  await replay.backfillDailyPrices('u1', 'A1', '600582', HISTORY_DAY, FUTURE_DAY, { subtype: '沪市' });
  assert.deepStrictEqual(savedDates(), [HISTORY_DAY], 'A 股同样只写终盘已确定的交易日');

  console.log('补价交易日守卫回归通过');
})().catch(error => { console.error(error); process.exitCode = 1; });

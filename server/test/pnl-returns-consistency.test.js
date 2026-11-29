// 线上反馈 #130（后半）：盈亏概览与收益页必须用同一套区间收益口径。
// 覆盖：区间收益金额（扣净入金）、收益率（净值比例、剔除出入金）、两处同区间结果一致、
// 切换收益周期后金额随之变化、今日净值未就绪时不编造、不足一分不显示 -¥0.00。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const coreDateSrc = fs.readFileSync(path.join(ROOT, 'public/shared/core-date.js'), 'utf8');
const utilsSrc = fs.readFileSync(path.join(ROOT, 'public/js/utils.js'), 'utf8');
const coreTables = fs.readFileSync(path.join(ROOT, 'public/shared/core-tables.js'), 'utf8');
const coreReturns = fs.readFileSync(path.join(ROOT, 'public/shared/core-returns.js'), 'utf8');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('PASS'); console.log('  [PASS] ' + name); }
  catch (e) { results.push('FAIL'); console.log('  [FAIL] ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

// 造一份含净值与出入金的账户数据，模拟「上月最后一天 → 本月至今」
const rows = [
  { date: '2025-06-30', totalAsset: 80000, nav: 0.8 },   // 更早的历史，用来区分「全部」与「本月」的起点
  { date: '2026-10-30', totalAsset: 100000, nav: 1.0 },
  { date: '2026-11-02', totalAsset: 101000, nav: 1.01 },
  { date: '2026-11-10', totalAsset: 103900, nav: 1.039 },  // 当天入金 2000
  { date: '2026-11-27', totalAsset: 104600, nav: 1.046 },
  { date: '2026-11-29', totalAsset: 102500, nav: 1.02345 },
];
const cashFlows = [{ date: '2026-11-10', amount: 2000, flow_type: 'external_transfer' }];

function boot(today) {
  const dom = new JSDOM(
    '<div id="returns-section"></div><div id="pnl-overview"></div><div id="stats-container"></div>',
    { url: 'http://localhost/', runScripts: 'outside-only' }
  );
  const w = dom.window;
  w.data = {
    positions: [], cash: 0, cashType: '现金',
    navHistory: rows, performanceHistory: rows, cashFlows: cashFlows, indexHistory: [],
    navAttribution: {},
  };
  w.getPerformanceNavHistory = () => rows;
  w.NavMath = { isExternalTransfer: (cf) => cf && cf.flow_type === 'external_transfer' };
  w.calcSummary = () => ({ total: 102500, equityVal: 0, debtVal: 0, cash: 0, equityPct: 0, debtPct: 0, cashPct: 0 });
  w.escapeHtml = (s) => String(s == null ? '' : s);
  w.showToast = () => {};
  // jsdom 没有 canvas 实现，图表只需占位，断言只关心统计数字
  w.HTMLCanvasElement.prototype.getContext = function () { return {}; };
  w.Chart = function () { this.data = { datasets: [] }; };
  w.Chart.prototype.destroy = function () {};
  w.Chart.prototype.update = function () {};
  w.eval(coreDateSrc); // todayCN 等日期工具（utils 顶层依赖）
  w.eval(utilsSrc);    // fmt / fmtQty / 分组设置
  w.eval(coreTables);
  w.eval(coreReturns);
  // 必须在脚本执行后再覆盖：core-date 会定义真实 todayCN，先设会被覆盖
  w.todayCN = () => today;
  return w;
}

(async () => {
  await check('区间金额 = 期末总资产 − 基准总资产 − 净入金', () => {
    const w = boot('2026-11-29');
    const r = w.computePeriodReturn('2026-11-01', '2026-11-29');
    // 基准取 10-30（区间起点之前最后一条），区间内入金 2000
    assert.strictEqual(r.baseDate, '2026-10-30');
    assert.strictEqual(r.endDate, '2026-11-29');
    assert.strictEqual(r.netFlow, 2000);
    assert.strictEqual(r.amount, 102500 - 100000 - 2000);
  });

  await check('区间收益率用净值比例，剔除出入金影响', () => {
    const w = boot('2026-11-29');
    const r = w.computePeriodReturn('2026-11-01', '2026-11-29');
    assert.ok(Math.abs(r.pct - (1.02345 / 1.0 - 1)) < 1e-9, '收益率必须是期末净值÷基准净值−1');
    // 若用金额/期初资产，2000 入金会把收益率算高；这里必须与净值口径一致
    const naive = r.amount / (100000 + 2000);
    assert.ok(Math.abs(r.pct - naive) > 0.005, '净值口径与金额口径不应相同，防止退回旧算法');
  });

  await check('盈亏概览与收益页同区间给出同一个金额与百分比', () => {
    const w = boot('2026-11-29');
    const pnl = w.computePnlBetween('2026-11-01', '2026-11-29');
    w.switchReturnMode('mtd'); // 顶层 let 不挂 window，必须走切换函数
    const retText = w.document.getElementById('ret-total-return').textContent;
    const retPct = w.document.getElementById('ret-total-return-pct').textContent;
    assert.strictEqual(retText, w.pnlValueText(pnl).replace('+', ''), '收益页金额必须等于盈亏概览同区间金额');
    assert.strictEqual(retPct, '+' + (pnl.pct * 100).toFixed(2) + '%', '收益率口径必须一致');
  });

  await check('切换收益周期：金额随区间变化，不再固定为全历史', () => {
    const w = boot('2026-11-29');
    w.switchReturnMode('mtd');
    const mtd = w.document.getElementById('ret-total-return').textContent;
    w.switchReturnMode('all');
    const all = w.document.getElementById('ret-total-return').textContent;
    assert.notStrictEqual(mtd, all, '不同区间必须给出不同金额');
    // 「全部」以最早一条为基准：102500 − 80000 − 2000 = 20500
    assert.strictEqual(all, '¥20,500.00');
  });

  await check('今日净值未就绪时显示缺失，不拿上一日冒充', () => {
    const w = boot('2026-11-30'); // 今天没有净值记录，最后一条是 11-29
    const r = w.computePeriodReturn('2026-11-01', '2026-11-30');
    assert.strictEqual(r.amount, null);
    assert.strictEqual(r.reason, '今日净值未就绪');
    w.switchReturnMode('mtd');
    assert.strictEqual(w.document.getElementById('ret-total-return').textContent, '—');
  });

  await check('不足一分的残值按 0 显示，不出现 -¥0.00', () => {
    const w = boot('2026-11-29');
    assert.strictEqual(w.pnlValueText({ amount: -0.001 }), '¥0.00');
    assert.strictEqual(w.pnlValueText({ amount: 0.004 }), '¥0.00');
    assert.ok(w.pnlValueText({ amount: -12.345 }).startsWith('-'));
  });

  await check('收益页统计与盈亏概览共用同一函数（静态契约）', () => {
    assert.ok(/computePeriodReturn\(range\.start, range\.end\)/.test(coreReturns), '收益页必须调用 computePeriodReturn');
    assert.ok(/function computePnlBetween\(startDate, endDate\) \{\s*return computePeriodReturn\(startDate, endDate\);/.test(coreTables), 'computePnlBetween 必须是同一口径的兼容入口');
    assert.ok(!/last\.nav - 1\) \* 100/.test(coreReturns), '收益率不得再退回“全历史净值−1”');
  });

  const failed = results.filter(function (r) { return r === 'FAIL'; }).length;
  console.log('pnl-returns-consistency: ' + (results.length - failed) + ' 项通过，' + failed + ' 项失败');
  if (failed) process.exit(1);
})();

const assert = require('assert');
const { buildAnalysis } = require('../domain/stockValuation');
const repository = require('../repositories/stockAnalysisRepository');
const { STOCK_FORMULA_VERSION } = require('../services/analysisFreshness');
const {
  finite, normalizeStockCode, isOrdinaryAStock, stockExchange, growthMetric, threeYearAverageGrowth, percentile, quantile, selectDividendPlans, selectLatestByPeriod, eventRefreshStart, mergeOfficialEventSources, getSnapshot,
} = require('../services/stockAnalysis');

function close(actual, expected, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} != ${expected}`);
}

assert.strictEqual(finite(null), null);
assert.strictEqual(finite(''), null);
assert.strictEqual(finite('-12.5'), -12.5);

assert.strictEqual(normalizeStockCode('600519'), '600519.SH');
assert.strictEqual(normalizeStockCode('000001.sz'), '000001.SZ');
assert.strictEqual(normalizeStockCode('920002'), '920002.BJ');
assert.strictEqual(isOrdinaryAStock('600519.SH'), true);
assert.strictEqual(isOrdinaryAStock('920002.BJ'), true);
assert.strictEqual(isOrdinaryAStock('113575.SH'), false);
assert.strictEqual(isOrdinaryAStock('00700.HK'), false);
assert.strictEqual(stockExchange('600519.SH'), 'SH');
assert.strictEqual(stockExchange('000001.SZ'), 'SZ');
assert.strictEqual(stockExchange('920002.BJ'), 'BJ');

const cagr = growthMetric(100, 121, 2);
close(cagr.value, 0.1);
assert.strictEqual(cagr.method, 'CAGR');

const signed = growthMetric(100, -20, 3);
close(signed.value, -1.2);
assert.strictEqual(signed.method, '带符号变化率，非CAGR');
assert.strictEqual(growthMetric(0, -20, 3).value, null);
close(threeYearAverageGrowth(10, 20).value, 1);
close(threeYearAverageGrowth(-10, -5).value, -0.5);
assert.strictEqual(threeYearAverageGrowth(0, 20).value, null);
assert.strictEqual(eventRefreshStart('20260723','20260723'), '20260716');
assert.strictEqual(eventRefreshStart(null,'20260723'), '20250723');
assert.throws(() => mergeOfficialEventSources([
  {status:'rejected',reason:new Error('巨潮失败')},{status:'fulfilled',value:[]}
]), /部分失败且未返回公告/);
assert.strictEqual(mergeOfficialEventSources([
  {status:'rejected',reason:new Error('交易所失败')},
  {status:'fulfilled',value:[{is_official:true,event_date:'20260723',title:'公告',url:'u'}]}
]).length, 1);

const positive = percentile(3, [-1, 1, 2, 3, 4, null]);
close(positive.value, 2 / 3);
assert.strictEqual(positive.samples, 4);
close(percentile(1.1, [2.1,1.1,3.1,5.1,4.1,6.1,8.1,7.1,9.1,10.1,11.1]).value, 0);
close(percentile(3.1, [2.1,1.1,3.1,5.1,4.1,6.1,8.1,7.1,9.1,10.1,11.1]).value, 0.2);
close(percentile(11.1, [2.1,1.1,3.1,5.1,4.1,6.1,8.1,7.1,9.1,10.1,11.1]).value, 1);

const peHistory = [-10, -100, -20, -30, -25, -80, -70, 10, -50, 5, -5, 1];
close(percentile(-25, peHistory, 'pe').value, 8 / 11);
assert.strictEqual(percentile(-25, peHistory, 'pe').samples, 12);
assert.strictEqual(quantile(peHistory, 0.2, 'pe'), 10);
assert.strictEqual(quantile(peHistory, 0.5, 'pe'), -70);
assert.strictEqual(quantile(peHistory, 0.8, 'pe'), -25);

const dividendPlans=selectDividendPlans([
  {end_date:'20251231',ann_date:'20260301',div_proc:'预案',cash_div_tax:1},
  {end_date:'20251231',ann_date:'20260630',div_proc:'股东大会通过',cash_div_tax:1},
  {end_date:'20241231',ann_date:'20250301',div_proc:'实施',cash_div_tax:.8},
  {end_date:'20250630',ann_date:'20250801',div_proc:'预案',cash_div_tax:0}
]);
assert.strictEqual(dividendPlans.length,2);
assert.strictEqual(dividendPlans.find(row=>row.end_date==='20251231').div_proc,'股东大会通过');

const selected = selectLatestByPeriod([
  { end_date:'20251231', ann_date:'20260301', report_type:'2', value:'parent' },
  { end_date:'20251231', ann_date:'20260220', report_type:'1', value:'consolidated' },
  { end_date:'20251231', ann_date:'20270101', report_type:'1', value:'future' },
], '20260719');
assert.strictEqual(selected.get('20251231').value, 'consolidated');

const annual = [2025, 2024, 2023, 2021, 2020, 2015].map(year => ({
  end_date: `${year}1231`, ann_date: `${year + 1}0301`, n_income_attr_p: year === 2025 ? 200 : 100,
}));
function buildGrowth(current, previous, previousDate = '20250930') {
  return buildAnalysis({
    meta: { ts_code: '600519.SH', name: '测试股票' },
    income: [...annual, { end_date: '20260930', ann_date: '20261030', n_income_attr_p: current },
      { end_date: previousDate, ann_date: '20251030', n_income_attr_p: previous }],
    indicators: [...annual.map(row => ({ ...row, profit_dedt: row.n_income_attr_p })),
      { end_date: '20260930', ann_date: '20261030', profit_dedt: current },
      { end_date: previousDate, ann_date: '20251030', profit_dedt: previous }],
    balance: [], cashflow: [], dividends: [], forecasts: [], valuations: [], events: [],
  }, { today: '20261202' }).growth;
}
const missing = buildGrowth(null, 100);
for (const metric of ['parent', 'deducted']) {
  assert.strictEqual(missing.periods[3][metric].value, null);
  assert.match(missing.periods[3][metric].method, /缺少2022年/);
  close(missing.periods[5][metric].value, Math.pow(2, 1 / 5) - 1);
  close(missing.periods[10][metric].value, Math.pow(2, 1 / 10) - 1);
  assert.strictEqual(missing.latest_interim_yoy[metric], null);
  assert.match(missing.latest_interim_yoy[`${metric}_method`], /缺少2026三季报/);
  assert.strictEqual(buildGrowth('0', 100).latest_interim_yoy[metric], -1);
  assert.strictEqual(buildGrowth(40, -100).latest_interim_yoy[metric], 1.4);
  assert.match(buildGrowth(100, 0).latest_interim_yoy[`${metric}_method`], /同期利润为 0/);
  assert.match(buildGrowth(100, '').latest_interim_yoy[`${metric}_method`], /缺少2025三季报/);
  assert.match(buildGrowth(100, 50, '20250630').latest_interim_yoy[`${metric}_method`], /缺少2025三季报/);
}

async function checkSnapshotFallback() {
  const oldGrowth = buildGrowth(0, 100);
  const snapshot = { payload: { growth: oldGrowth }, formula_bundle_version: '1' };
  const originalRead = repository.readLatestSnapshot;
  const originalFreshness = repository.readSnapshotFreshnessInputs;
  repository.readLatestSnapshot = async () => snapshot;
  repository.readSnapshotFreshnessInputs = async () => ({});
  try {
    const legacy = await getSnapshot('600519.SH');
    assert.strictEqual(legacy.growth.periods[5].parent.value, null);
    assert.strictEqual(legacy.growth.latest_interim_yoy.parent, null);
    assert.strictEqual(legacy.growth.latest_interim_yoy.deducted, null);
    assert.strictEqual(legacy.growth.ten_year_average, oldGrowth.ten_year_average);
    assert.strictEqual(oldGrowth.latest_interim_yoy.parent, -1);
    snapshot.formula_bundle_version = STOCK_FORMULA_VERSION;
    const current = await getSnapshot('600519.SH');
    assert.strictEqual(current.growth.latest_interim_yoy.parent, -1);
    assert.strictEqual(current.growth.periods[5].parent.value, oldGrowth.periods[5].parent.value);
  } finally {
    repository.readLatestSnapshot = originalRead;
    repository.readSnapshotFreshnessInputs = originalFreshness;
  }
}

checkSnapshotFallback().then(() => console.log('stock-analysis tests passed'), error => {
  console.error(error);
  process.exitCode = 1;
});

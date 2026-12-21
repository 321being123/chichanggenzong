const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..', '..');
const utils = fs.readFileSync(path.join(root, 'public', 'js', 'utils.js'), 'utf8');
const quote = fs.readFileSync(path.join(root, 'public', 'shared', 'core-quote.js'), 'utf8');
const returns = fs.readFileSync(path.join(root, 'public', 'shared', 'core-returns.js'), 'utf8');
const tables = fs.readFileSync(path.join(root, 'public', 'shared', 'core-tables.js'), 'utf8');
const context = {
  data: {
    hkRate: 0.9,
    cash: 200,
    authoritativeCash: 200,
    authoritativePositionValue: 800,
    authoritativeTotalAsset: 1000,
    totalAssetSource: 'system_calculated',
    positions: [
      { code: '600000', type: '股权', subtype: '沪市', price: 10, quantity: 50 },
      { code: '00700', type: '股权', subtype: '港股', price: 50, quantity: 10 }
    ]
  },
  console,
  window: {},
  document: { querySelector: function() { return null; }, addEventListener: function() {} }
};
vm.createContext(context);
vm.runInContext(utils, context);
vm.runInContext(tables, context);

const before = context.getSystemPositionValue();
assert.strictEqual(before, 950, '刷新前系统持仓市值错误');
context.data.positions[0].price = 11;
context.data.positions[1].price = 52;
context.applyAuthoritativeMarketDelta(before);
assert.strictEqual(context.data.authoritativePositionValue, 1018, '导入次日起必须直接采用系统绝对持仓市值');
assert.strictEqual(context.data.authoritativeTotalAsset, 1218, '总资产必须等于系统持仓市值加权威现金');
assert.strictEqual(context.calcSummary().total, 1218, '页面汇总仍在使用导入时点差额');

context.data.totalAssetSource = 'broker_exact';
context.data.authoritativePositionValue = 800;
context.data.authoritativeTotalAsset = 1000;
context.applyAuthoritativeMarketDelta(1018);
assert.strictEqual(context.data.authoritativePositionValue, 800, '导入当天无新行情变化时必须保留券商持仓总值');

context.data = {
  hkRate: 0.9,
  cash: 200,
  positions: [{ type: '股权', subtype: '沪市', price: 10, quantity: 50 }]
};
assert.strictEqual(context.calcSummary().total, 700, '普通账户总资产必须等于实时持仓市值加现金');

// 统一估值：刷新链路必须是「取行情 → 整批重读服务端 → 记录净值 → 重绘」，浏览器不再提交持仓价。
const refreshStart = quote.indexOf('async function refreshAllPrices');
const reloadAt = quote.indexOf('await loadData(currentAccount)', refreshStart);
const loadHoldingsAt = quote.indexOf('await loadHoldingsData(currentAccount)', refreshStart);
const navAt = quote.indexOf('await recordNav()', refreshStart);
const renderAt = quote.indexOf('renderAll();', refreshStart);
const attributionRenderAt = quote.indexOf('renderStats();', refreshStart);
assert.ok(reloadAt >= 0 && loadHoldingsAt >= 0, '刷新后必须整批重读服务端统一估值（优先持仓精简读取）');
assert.ok(!quote.includes('window.holdingsQuoteApi.savePrices('), '浏览器不得再提交持仓价格');
assert.ok(navAt > refreshStart && navAt > reloadAt && navAt > loadHoldingsAt, '净值必须在服务端估值返回后记录');
assert.ok(renderAt > refreshStart && attributionRenderAt > refreshStart, '估值确认后必须重绘总资产与归因');
const finalRenderAt = quote.indexOf('renderAll();', quote.indexOf('renderStats();', refreshStart));
assert.ok(finalRenderAt < navAt, 'F-12：确认估值必须先绘制，再独立执行净值保存');
assert.ok(!quote.includes(': 0.868') && quote.includes('data.hkRateConfirmed = false'), '汇率未确认时必须保留账户上一份展示值并标记未确认，不得用 0.868 兼容值冒充');
assert.ok(returns.includes('data.navAttribution = _j2.data.navAttribution'), '记录净值后未同步最新导入口径归因');
assert.ok(tables.includes('导入口径切换差异') && tables.includes('importBasisAdjustment'), '涨跌浮框未展示首次口径切换差异');
assert.strictEqual(context.countTradingDaysBetween('2026-08-15', '2026-08-17'), 0, '周末不应被算作完整交易日');
assert.strictEqual(context.countTradingDaysBetween('2026-08-13', '2026-08-17'), 1, '周四到周一应识别中间的周五交易日');
assert.strictEqual(context.quoteDateCN('2026-08-24T15:00:00+08:00'), '2026-08-24', '行情日期必须按北京时间解析');
assert.strictEqual(context.isTradingDateCN('2026-08-22'), false, '页面不得在周末写入收盘价');
assert.ok(tables.includes('liveAttribution.complete === true') && tables.includes('liveAttribution.currentDate === todayCN()'),
  '今日涨跌应按服务端跨市场归因状态判断');
assert.ok(quote.includes('marketOpenToday && quoteIsToday'), '只有该证券所属市场今天开市且报价属于当日时才显示涨跌');
assert.ok(quote.includes('var quoteDate = quoteDateCN(result.quote_time)') && quote.includes('var quoteIsToday = quoteDate === today'), '页面必须验证行情时间属于当天后才能写收盘价');
assert.ok(quote.includes('fetchQuoteBatch') && quote.includes('retryCodes'), '持仓刷新必须使用有界批量重试');
assert.ok(!quote.includes('return await fetchQuote(c, true)'), '持仓批量失败后不得退化成逐只行情请求');
assert.ok(!quote.includes('syncIndexPoints().catch(function(){});'), '持仓刷新不得在浏览器侧同步外部指数行情');
assert.ok(!returns.includes('/api/kline') && !returns.includes('fetchIndexKline'), '收益图缺失指数快照时不得在页面侧回源外部行情');
const home = fs.readFileSync('public/js/home-dashboard.js', 'utf8');
assert.ok(home.includes('data.totalAsset') && home.includes("data.valuation.complete === false"),
  '首页必须消费服务端总资产与完整性状态，不能只用前端累加金额');
assert.ok(!home.includes('homeSetText(\'home-total-asset\', fmt(summary.total))'),
  '首页总资产不得再直接显示前端自算结果');
assert.ok(!quote.includes('saveDailyPricesToDB') && !quote.includes("holdingsQuoteApi.saveDailyPrices"), '浏览器不得再写收盘价：收盘事实只能由服务端收盘任务落库');
assert.ok(quote.includes('await loadData(currentAccount)') && quote.includes('renderAll()'), '刷新成功后必须整批重读服务端统一估值结果，不再保留浏览器自算资产');
assert.ok(quote.includes('validatedPriceQuotes.set(c,'), '同一证券多条持仓只记录一份行情（按代码去重）');
assert.ok(!quote.includes('position.price = price'), '浏览器不得再改写持仓价：同批价格由服务端统一返回');
const incompleteTip = context.buildChangeTipHtml(100, 1, 0, 0, null, null, null, null, true);
assert.ok(incompleteTip.includes('归因不完整，未进行明细加总'), '归因不完整时必须明确提示未进行明细加总');
assert.ok(!incompleteTip.includes('合计 = 股价影响 + 汇率影响'), '归因不完整时不得伪装成明细已闭合');
const partialTip = context.buildChangeTipHtml(100, 1, null, null, null, null, null, null, true, ['404002'], 'missing_exact_price_or_fx');
assert.ok(partialTip.includes('404002') && partialTip.includes('—'), '归因不完整时必须显示缺失标的并以破折号表示未计算项');
const driftTip = context.buildChangeTipHtml(100, 1, 70, 20, 0, null, 10, null, false);
assert.ok(driftTip.includes('未归因差额') && driftTip.includes('合计 = 股价影响 + 汇率影响 + 其他变动 + 未归因差额'), '存在明显残差时必须在浮框中展示并纳入合计');
const incompleteValuationTip = context.buildChangeTipHtml(102, 1, 180, 22, 0, null, 0, null, false, [], null, { complete: false, missingCount: 2 });
assert.ok(incompleteValuationTip.includes('当前估值不完整') && incompleteValuationTip.includes('2 只证券'), '价格证据不足时必须显式说明缺失范围，而不是用校准金额凑平');
assert.ok(!incompleteValuationTip.includes('休市行情校准'), '统一估值后不得再出现休市行情校准项');
const completeValuationTip = context.buildChangeTipHtml(102, 1, 180, 22, 0, null, 0, null, false, [], null, { complete: true, missingCount: 0 });
assert.ok(!completeValuationTip.includes('当前估值不完整'), '估值完整时不得提示缺失');
// #176：显示仍按估算规则加 ≈，只有失败才报告收盘价未确认。
const pendingValuation = {
  complete: false, missingCount: 0, untrustedCodes: ['CN|600519', 'HK|00700'],
  reasonCodes: ['price_not_confirmed', 'price_date_before_expected_close'],
  prices: {
    'CN|600519': { closeConfirmationStatus: 'close_updating' },
    'HK|00700': { closeConfirmationStatus: 'intraday_quote_pending' },
  },
};
const pendingTip = context.buildChangeTipHtml(100, 1, 0, 0, null, null, null, null, false, [], null, pendingValuation);
assert.ok(pendingTip.includes('行情更新中，按最近收盘价估算'));
assert.ok(!pendingTip.includes('u-badge-warn') && !pendingTip.includes('未确认'));
pendingValuation.prices['HK|00700'].closeConfirmationStatus = 'close_update_failed';
const marketFailure = context.valuationIncompleteText(pendingValuation);
assert.ok(marketFailure.includes('更新失败，今日收盘价未确认 1 只：00700'));
assert.ok(marketFailure.includes('今日收盘价更新中 1 只：600519'));

// #225：即便旧快照或混装退市固定价携带 price_manual_delisted，也不得被误判为估值不完整；
// 且纯收盘更新中时不在总资产卡片正文铺写长提示，改为头部备注图标浮框展示。
const delistedMixedCloseValuation = {
  complete: false, missingCount: 0, untrustedCodes: ['CN|127089'],
  reasonCodes: ['price_date_before_expected_close', 'price_manual_delisted', 'price_not_confirmed'],
  prices: {
    'CN|404002': { quality: 'manual_delisted', priceKind: 'manual_delisted' },
    'CN|127089': { closeConfirmationStatus: 'close_updating', tradeDate: '2026-12-04', expectedCloseDate: '2026-12-07' },
  },
};
assert.strictEqual(context.valuationOnlyCloseUpdates(delistedMixedCloseValuation), true,
  '含可信退市固定价的正常收盘更新中必须识别为仅收盘更新');
assert.strictEqual(context.valuationCloseNoteText(delistedMixedCloseValuation),
  '今日收盘价更新中，暂按最近收盘价计算，仅供参考');
assert.ok(context.valuationCloseNoteIconHtml(delistedMixedCloseValuation).includes('stat-note-tip app-help'));

// 2026-11-22（#42）：有价格但资格不可信时按类别和证券代码说明，逐只使用自己的价格日与预期收盘日。
const mixedValuation = {
  complete: false, missingCount: 3, untrustedCount: 2,
  untrustedCodes: ['CN|600519', 'SZ|000001'],
  prices: {
    'CN|600519': { tradeDate: '2026-10-29', quality: 'stale_reference', priceKind: 'stale_close', expectedCloseDate: '2026-11-20' },
    'SZ|000001': { tradeDate: '2026-11-19', quality: 'derived_reference', priceKind: 'derived_close', expectedCloseDate: '2026-11-21' },
  },
  missing: [
    { code: '600036', reason: 'position_price_missing' },
    { code: '00700', reason: 'position_fx_missing' },
    { code: '601318', reason: 'position_price_missing' },
  ],
  conflicts: [{ code: '600000', date: '2026-11-20', priceCount: 2 }],
  reasonCodes: ['price_date_before_expected_close', 'position_fx_missing'],
};
const mixedValuationTip = context.buildChangeTipHtml(102, 1, 180, 22, 0, null, 0, null, false, [], null, mixedValuation);
assert.ok(mixedValuationTip.includes('缺价 2 只：600036、601318'), '缺价必须列出受影响代码');
assert.ok(mixedValuationTip.includes('港币汇率未确认 1 只：00700'), '港币汇率缺口必须单列');
assert.ok(mixedValuationTip.includes('跨账户价格冲突 1 只：600000 2026-11-20'), '跨账户冲突必须单列并带日期');
assert.ok(mixedValuationTip.includes('未确认历史价 1 只：600519 2026-10-29（应为 2026-11-20）'), '历史价必须带真实价日和该证券预期收盘日');
assert.ok(mixedValuationTip.includes('未确认参考价 1 只：000001 2026-11-19（应为 2026-11-21）'), '派生参考价不能混成历史价，预期日必须逐只');
assert.ok(!mixedValuationTip.includes('600519 2026-10-29（应为 2026-11-21）'), '单只证券不得混用其它市场的预期日期');
assert.ok(context.valuationIncompleteText({ complete: false, missingCount: 4, missing: [
  { code: '600036', reason: 'position_price_missing' }, { code: '600037', reason: 'position_price_missing' },
  { code: '600038', reason: 'position_price_missing' }, { code: '600039', reason: 'position_price_missing' },
] }).includes('等 1 只'), '代码列表必须截断并标出剩余数量');
const reasonOnlyText = context.valuationIncompleteText({ complete: false, reasonCodes: ['fx_rate_fallback', 'cross_account_price_conflict'] });
assert.ok(reasonOnlyText.includes('港币汇率未确认') && reasonOnlyText.includes('跨账户价格冲突'), '只有原因码时也必须区分汇率与冲突');
assert.ok(!reasonOnlyText.includes('历史价'), '不能把所有不完整原因都说成历史价');
assert.strictEqual(context.valuationIncompleteText({ complete: true }), '', '估值完整时不得生成原因说明');

const summaryElements = new Map();
const statsContainer = { innerHTML: '', querySelector: () => null };
context.document.getElementById = id => {
  if (id === 'stats-container') return statsContainer;
  if (!summaryElements.has(id)) summaryElements.set(id, {
    textContent: '', innerHTML: '', style: {}, removeAttribute() {},
  });
  return summaryElements.get(id);
};
context.todayCN = () => '2026-09-28';
context.bindChangeTip = () => {};
context.data = {
  cash: 4002,
  positions: [],
  navHistory: [
    { date: '2026-09-23', totalAsset: 400 },
    { date: '2026-09-24', totalAsset: 400 },
  ],
  navAttribution: {
    complete: false, reason: 'missing_intermediate_snapshot',
    currentDate: '2026-09-28', missingMarketDate: '2026-09-25', missingMarket: 'HK',
  },
};
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').textContent, '-',
  '港股开市中间日缺少快照时页面不得按 A 股日历显示多日变化');
context.data.navAttribution = {
  complete: true, currentDate: '2026-09-28', totalChange: 20, previousTotalAsset: 3982,
};
context.renderStats();
assert.ok(summaryElements.get('stat-change').innerHTML.includes('20.00'),
  '页面应直接展示完整的服务端跨市场归因变化');

context.todayCN = () => '2026-10-11';
context.marketStateSnapshot = { businessDate: '2026-10-11', markets: {
  CN: { businessDate: '2026-10-11', status: 'closed' },
  HK: { businessDate: '2026-10-11', status: 'closed' },
} };
context.data.positions = [{ code: '600000', subtype: '沪市', quantity: 1 }, { code: '00700', subtype: '港股', quantity: 1 }];
context.data.navAttribution = { complete: false, currentDate: '2026-10-11' };
const beforeClosedRender = JSON.stringify(context.data);
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').textContent, '-', '休市缺少完整归因仍为缺失');
assert.strictEqual(summaryElements.get('stat-change').onclick, null, '休市展示零不绑定缺失归因浮框');
assert.strictEqual(JSON.stringify(context.data), beforeClosedRender, '休市展示不得改写资产或归因');
for (const status of ['open', 'unknown']) {
  context.marketStateSnapshot.markets.HK.status = status;
  context.renderStats();
  assert.strictEqual(summaryElements.get('stat-change').textContent, '-', '部分开市或日历未知不得补零');
}
context.marketStateSnapshot.markets.HK.status = 'closed';
context.marketStateSnapshot.businessDate = '2026-10-10';
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').textContent, '-', '旧日期状态不得补零');
context.marketStateSnapshot.businessDate = '2026-10-11';
context.data.positions.push({ subtype: '美股', quantity: 1 });
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').textContent, '-', '未支持的市场不能套用CN休市');
context.data.positions = [];
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').textContent, '-', '纯现金账户缺少归因也不能猜0');
context.data.navAttribution = { complete: true, currentDate: '2026-10-11', totalChange: 12, previousTotalAsset: 3990 };
context.renderStats();
assert.ok(summaryElements.get('stat-change').innerHTML.includes('12.00'), '非交易日汇率等真实收益不能清零');
context.data.navAttribution.totalChange = 0;
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').innerHTML, '<span data-style="color:#d93025;">0</span>', '当日真实金额为0才显示红色0');
context.data.navAttribution.totalChange = null;
context.renderStats();
assert.strictEqual(summaryElements.get('stat-change').textContent, '-', '空金额不得转成0');
context.data.navAttribution.totalChange = -12;
context.renderStats();
assert.ok(summaryElements.get('stat-change').innerHTML.includes('#137333') && summaryElements.get('stat-change').innerHTML.includes('12.00'), '休市负汇率差照常绿色');
context.data.navAttribution.totalChange = 12;
context.marketStateSnapshot.markets.CN.status = 'open';
context.renderStats();
assert.ok(summaryElements.get('stat-change').innerHTML.includes('12.00'), '交易日完整归因正常展示');

console.log('holdings summary refresh tests passed');

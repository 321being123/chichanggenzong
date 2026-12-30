// 上市可转债列表：派生指标和页面接入回归测试。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const svc = require('../services/convertibleBondListService');
const { annualizedVolatility, cashflowsToDate, yieldToMaturity, blackScholesConvertible, remainingYears } = require('../services/convertibleBondAnalysis');

const tests = [];
function check(name, fn) {
  try { fn(); tests.push(['PASS', name]); console.log('  [PASS] ' + name); }
  catch (error) { tests.push(['FAIL', name + ' :: ' + error.message]); console.log('  [FAIL] ' + name + ' :: ' + error.message); }
}

check('每日列表指标使用固定公式版本并返回 Excel 核心字段', () => {
  const row = {
    instrument_id: 1, trade_date: '2026-08-14', stock_instrument_id: 2,
    close: 110, conversion_value: 100, conversion_premium_pct: 10, bond_value: 95,
    raw_payload: { amount: '10000', pct_chg: '1.20' }, current_conv_price: 10,
    stock_close: 20, stock_prev_close: 19.5, stock_market_cap: 1000000000,
    stock_dividend_yield: 0.02, maturity_date: '2030-08-14', value_date: '2024-08-14',
    remain_size: 100000000, rate_clause: '第一年0.20%，第二年0.40%',
    profile_payload: { put_clause: '最后两个计息年度内，连续30个交易日低于转股价的70%' },
    financial_data: { total_assets: 1000, total_liability: 500 },
    fund_ratio: 0.03, newest_rating: 'AA', stock_pb: 1.2,
  };
  const metrics = svc.calculateRow(row, new Map([['2', Array.from({ length: 40 }, (_, i) => ({ trade_date: '2026-07-' + String(i + 1).padStart(2, '0'), close: 20 + i * 0.01 }))]]), []);
  assert.strictEqual(metrics.formula_version, svc.FORMULA_VERSION);
  assert.ok(metrics.theoretical_option_value == null || metrics.theoretical_option_value >= 0);
  assert.ok(Math.abs(metrics.double_low - 120) < 0.0001, '双低应按价格+溢价率×100');
  assert.ok(Math.abs(metrics.asset_liability_ratio - 0.5) < 0.0001);
  assert.ok(Math.abs(metrics.bond_market_cap_ratio - 0.1) < 0.0001);
});

check('换手率按 Excel 的万元、百元面值和百分比口径计算', () => {
  const row = {
    trade_date: '2026-08-14', close: 110, conversion_value: 100, bond_value: 95,
    raw_payload: { amount: '10000' }, current_conv_price: 10, stock_close: 20,
    stock_market_cap: 1000000000, maturity_date: '2030-08-14', value_date: '2024-08-14',
    remain_size: 100000000, financial_data: { total_assets: 1000, total_liability: 500 },
    fund_ratio: 0.03, profile_payload: {}, maturity_call_price: '110',
  };
  const metrics = svc.calculateRow(row, new Map([['undefined', []]]), []);
  assert.ok(Math.abs(metrics.turnover_rate - (10000 * 10000 * 100 / 110 / 100000000)) < 1e-12);
});

check('波动率按真实交易日排序，历史日期计算可复现', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    trade_date: new Date(Date.UTC(2026, 0, i + 1)), close: 100 + i * 0.25,
  })).reverse();
  const expectedRows = rows.slice().sort((a, b) => a.trade_date - b.trade_date);
  const returns = expectedRows.slice(1).map((row, i) => Math.log(row.close / expectedRows[i].close));
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + Math.pow(value - mean, 2), 0) / (returns.length - 1);
  const expected = Math.sqrt(variance) * Math.sqrt(250);
  assert.ok(Math.abs(annualizedVolatility(rows) - expected) < 1e-12);
});

check('理论偏离度和到期收益率使用附件口径及实际赎回价', () => {
  const row = {
    trade_date: '2026-08-14', close: 110, conversion_value: 100, bond_value: 95,
    raw_payload: { amount: '10000' }, current_conv_price: 10, stock_close: 20, stock_dividend_yield: 0.02,
    stock_market_cap: 1000000000, maturity_date: '2027-08-14', value_date: '2024-08-14',
    remain_size: 100000000, rate_clause: '第一年0.20%，第二年0.40%', coupon_rate: 0.2,
    profile_payload: {}, maturity_call_price: '110', financial_data: { total_assets: 1000, total_liability: 500 },
    fund_ratio: 0.03,
  };
  const history = Array.from({ length: 40 }, (_, i) => ({ trade_date: `2026-07-${String(i + 1).padStart(2, '0')}`, close: 20 + i * 0.01 }));
  const metrics = svc.calculateRow(row, new Map([['undefined', history]]), []);
  assert.ok(metrics.theoretical_value > 0);
  assert.ok(Math.abs(metrics.theoretical_option_value - blackScholesConvertible(20, 10, remainingYears(row.maturity_date, new Date('2026-08-14T00:00:00+08:00')), metrics.stock_volatility, 0.015, 0.02)) < 1e-9);
  assert.ok(Math.abs(metrics.theoretical_deviation_pct - (row.close - metrics.theoretical_value) / row.close) < 1e-12);
  const profile = { value_date: row.value_date, maturity_date: row.maturity_date, rate_clause: row.rate_clause, coupon_rate: row.coupon_rate };
  const expected = yieldToMaturity(row.close, cashflowsToDate(profile, [], row.maturity_date, false, 110, row.trade_date));
  assert.ok(Math.abs(metrics.maturity_yield_pre_tax - expected) < 1e-12);
});

check('历史计算使用交易日作为估值时点，并保留基金报告日期', () => {
  const profile = { value_date: '2024-08-14', maturity_date: '2027-08-14', rate_clause: '' };
  const flows = cashflowsToDate(profile, [], '2027-08-14', false, 100, '2026-08-14');
  assert.ok(Math.abs(flows[flows.length - 1].years - 365 / 365.25) < 1e-10);
  const row = {
    trade_date: '2026-08-14', close: 100, conversion_value: 100, bond_value: 95,
    raw_payload: { amount: '10000' }, current_conv_price: 10, stock_close: 20,
    stock_market_cap: 1000000000, maturity_date: '2030-08-14', value_date: '2024-08-14',
    remain_size: 100000000, profile_payload: {}, financial_data: { total_assets: 1000, total_liability: 500 },
    fund_ratio: 0.03, fund_report_date: new Date('2026-06-30T00:00:00.000Z'),
  };
  const metrics = svc.calculateRow(row, new Map([['undefined', []]]), []);
  assert.strictEqual(metrics.fund_report_date, '2026-06-30');
});

check('前端含上市转债子页、脚本和只读接口', () => {
  const root = path.join(__dirname, '..', '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public', 'js', 'bond-list.js'), 'utf8');
  // 批次4：列表已拆为 View（渲染）与 Presenter（状态/取数），取数断言指向 presenter。
  const presenter = fs.readFileSync(path.join(root, 'public', 'js', 'presenters', 'bond-list-presenter.js'), 'utf8');
  assert.ok(html.includes('data-sub="list"') && html.includes('id="sub-bond-list"'));
  assert.ok(html.indexOf('data-sub="list"') < html.indexOf('data-sub="safety"'), '上市可转债未放在二级导航第一项');
  assert.ok(html.includes('js/bond-list.js'));
  assert.ok(html.includes('id="bond-list-refresh"'), '列表缺少手动刷新按钮');
  assert.ok(presenter.includes('/api/bond-analysis/bonds'));
  assert.ok(js.includes('BOND_LIST_COLUMNS'));
  const contract = fs.readFileSync(path.join(root, 'public', 'shared', 'bond-list-contract.js'), 'utf8');
  assert.ok(/\[['"]safety['"],\s*['"]安全性['"]\]/.test(contract) && js.includes('bondListSafety'), '列表缺少债券安全性列');
  assert.ok(html.indexOf('shared/bond-list-contract.js') >= 0
    && html.indexOf('shared/bond-list-contract.js') < html.indexOf('js/bond-list.js'), '列表列与筛选排序契约必须先于列表脚本加载');
  const sharedMarks = fs.readFileSync(path.join(root, 'public', 'shared', 'bond-marks.js'), 'utf8');
  assert.ok(/bondLifecycleMark\(\s*(row|\{[\s\S]*?call_status:\s*row\.call_status[\s\S]*?maturity_date:\s*row\.maturity_date[\s\S]*?\})\s*\)/.test(js)
    && sharedMarks.includes('call_status') && sharedMarks.includes('bond-lifecycle-mark-call') && sharedMarks.includes('bond-lifecycle-mark-maturity'), '上市列表转债名称缺少强赎/临近到期标识');
  ['最快回售触发日', '最快回售剩余年限', '预期回售到账日', '回售到账税前收益', '回售到账税后收益'].forEach(function(title) {
    assert.ok(!js.includes("'" + title + "'"), '列表仍展示已取消列：' + title);
  });
  assert.ok(js.includes('BOND_LIST_REFRESH_MS') && js.includes('setInterval') && presenter.includes('refresh=1'), '列表缺少15分钟快照重读和手动行情刷新');
  assert.ok(js.includes('loadBondList(false, true)'), '列表定时器必须只重读数据库快照');
  assert.ok(!js.includes('if (!bondListState.loaded) forceRefresh = true'), '列表首开不得强制刷新外部行情');
  assert.ok(js.includes('bondListRefresh'), '列表缺少手动刷新函数');
  assert.ok(js.includes('bond-list-up') && js.includes('bond-list-down'), '涨跌幅缺少红涨绿跌样式');
  assert.ok(js.includes('biz-sort-indicator') && js.includes('aria-sort="'), '列表表头缺少正逆序标识或排序状态');
  assert.ok(js.includes("var cls = 'sortable'") && js.includes('is-sorted'), '列表选中排序列缺少表头区分');
  const sharedCss = fs.readFileSync(path.join(root, 'public', 'shared', 'style.css'), 'utf8');
  const sharedTable = fs.readFileSync(path.join(root, 'public', 'shared', 'business-table.js'), 'utf8');
  assert.ok(sharedCss.includes('.biz-table th.sortable') && sharedCss.includes('cursor: pointer') && sharedCss.includes('.biz-table th.is-sorted'), '共享表格缺少手势光标和选中列样式');
  assert.ok(sharedCss.includes('.biz-table-head-label { display: inline-block;') && !sharedCss.includes('min-width: 60px; max-width: 88px'), '共享表格表头不得主动预留固定列宽');
  assert.ok(sharedTable.includes('biz-table-head-label') && sharedTable.includes('normalizeHeaders') && sharedTable.includes('splitLongHeaderLabel') && sharedTable.includes('Math.ceil(chars.length / 2)'), '共享表格必须统一按中点处理长标题换行');
  assert.ok(sharedCss.includes('.biz-sort-indicator { position: absolute;') && sharedCss.includes('left: 50%'), '排序图标未固定在标题上方，可能导致列宽变化');
  assert.ok(js.includes('bond-list-stale') && js.includes('data.stale'));
  const css = fs.readFileSync(path.join(root, 'public', 'css', 'bond-safety.css'), 'utf8');
  assert.ok(js.includes('bondListFloatingHead') && js.includes('bondListSyncFloatingHead'), '列表缺少滚动吸顶表头逻辑');
  assert.ok(css.includes('#sub-bond-list .table-wrap { overflow:visible; }') && css.includes('.bond-list-floating-head { position:fixed;') && css.includes('min-height:40px;'), '列表标题未固定到二级导航下方');
  assert.ok(js.includes("document.querySelector('#main-bond-safety > .bond-header')"), '固定表头取错二级导航');
  assert.ok(js.includes('bondListFloatingScroll') && js.includes('bondListSyncFloatingScroll'), '列表左右滚动条未固定在窗口底部');
  assert.ok(js.includes("event.target.id === 'bond-list-floating-scroll'"), '底部滚动条事件被全局滚动监听覆盖');
  assert.ok(css.includes('.bond-list-floating-scroll { position:fixed; bottom:0;'), '底部横向滚动条缺少固定样式');
  assert.ok(css.includes('.bond-list-up { color:var(--up);') && css.includes('.bond-list-down { color:var(--down);'), '涨跌幅颜色未按红涨绿跌设置');
});

check('接口路由在单债动态参数之前注册', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'routes', 'bondAnalysis.js'), 'utf8');
  assert.ok(source.indexOf("router.get('/bonds'") < source.indexOf("router.get('/:code'"));
});

check('列表发布失败时使用事务回滚并保留上一份快照', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'services', 'convertibleBondListService.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8');
  assert.ok(source.includes('txControl.begin(client)'));
  assert.ok(source.includes('txControl.rollback(client)'));
  assert.ok(source.includes('ON CONFLICT(trade_date,instrument_id,formula_version) DO UPDATE'));
  assert.ok(source.includes('latestPublishedTradeDate'));
  // 2026-10-31 直连清零：报价取数改经数据层 readRealtimeQuotes（供应商适配在数据层之后）；
  // 断言仍是"列表行情会刷新且可强制刷新"。
  assert.ok(source.includes('readBondQuoteSnapshot') && source.includes('refreshQuotes'));
  assert.ok(source.includes('stale'));
});

check('上市列表复用安全性快照并保留四档评级', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'services', 'convertibleBondListService.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8');
  assert.ok(source.includes('latestSafetyRatings') && source.includes('bond_safety_snapshots'), '列表未读取安全性快照');
  assert.ok(source.includes("safety: safetyRatings.get(bondCode)"), '列表未返回安全性字段');
  assert.ok(!source.includes("addMissing('expected_put_payment_date'") && !source.includes("addMissing('put_yield_pre_tax'") && !source.includes("addMissing('put_yield_after_tax'"), '已取消回售列仍影响完整性判定');
  assert.ok(source.includes('LIST_IGNORED_MISSING_FIELDS') && source.includes('const missing = Array.isArray(rawDiagnostics.missing)'), '历史指标未按当前展示列重新判定完整性');
});

check('资产负债率缓存缺资产时会进入补拉队列，临期高溢价债券收益率可计算', () => {
  const tushare = fs.readFileSync(path.join(__dirname, '..', 'services', 'bondSafetyTushare.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'bondSafetyTushareRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'bondSafetyTushareRepository.js'), 'utf8');
  assert.ok(tushare.includes('finite(cached.data.total_assets) == null'), '财务缓存缺资产时不会补拉');
  const highPremiumYield = yieldToMaturity(149.25, [{ years: 0.02737850787132101, amount: 108 }]);
  assert.ok(highPremiumYield != null && highPremiumYield < -0.99, '临期高溢价收益率仍返回空值');
});

// 2026-10-31 反馈 #17：岭南发债（128044.SZ）已到期，但主档到期日/转股截止日/退市日全空，status 仍为 listed，
// 行情源对僵尸债仍返回当日冻结价（open/high/low=0、vol=0），列表只按“当日有行情”判定，于是混入上市列表。
check('列表 universe 排除生命周期不可判定的债券（反馈 #17）', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8');
  assert.ok(/p\.maturity_date IS NOT NULL OR p\.conv_end_date IS NOT NULL OR b\.delist_date IS NOT NULL/.test(source),
    'fetchUniverseRows 必须要求到期日/转股截止日/退市日至少一项存在，否则生命周期缺失的僵尸债会凭当日行情混入');
  assert.ok(/async function fetchLifecycleUndetermined/.test(source), '需提供被排除债券清单查询，供质量登记追溯');
});

check('被排除债券登记为可追溯的数据质量问题，而不是页面按名称隐藏（反馈 #17）', () => {
  const service = fs.readFileSync(path.join(__dirname, '..', 'services', 'convertibleBondListService.js'), 'utf8');
  assert.ok(/recordLifecycleIssues\(date\)/.test(service), 'buildDailyMetrics 应登记生命周期缺失问题');
  assert.ok(/issueType: 'lifecycle_missing'/.test(service), '质量问题类型必须固定可查询');
  assert.ok(/fetchLifecycleUndetermined/.test(service), '登记范围应来自同一守门查询');
});

check('主同步回写已退市债生命周期，不靠人工补公告（反馈 #17 根治）', () => {
  const sync = fs.readFileSync(path.join(__dirname, '..', 'services', 'convertibleBondAnalysisSync.js'), 'utf8');
  const repo = fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondAnalysisSyncRepository.js'), 'utf8');
  assert.ok(/isDelistedBond\(row, targetTradeDate\)/.test(sync), '主同步必须用 cb_basic 挑出已退市债');
  assert.ok(/updateBondLifecycleFacts/.test(sync) && /updateBondLifecycleFacts/.test(repo), '已退市债的生命周期事实必须回写主档');
  assert.ok(/status=CASE WHEN f\.delist_date IS NOT NULL AND f\.delist_date <= \$2::date THEN 'delisted'/.test(repo),
    '摘牌日已过的债券状态应落成 delisted');
});

// 2026-11-10 反馈 #32：列表首次打开要 5 秒以上。根因是正股最近两条行情用窗口函数对每只正股
// 的完整历史排序后再取 rn=1/2，单次请求约 12 万页缓冲；必须改成 LIMIT 2 的局部取数。
check('列表正股行情只取最近两条，不再对全历史做窗口排序（反馈 #32）', () => {
  const repo = fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8');
  const fnAt = repo.indexOf('async function fetchUniverseRows');
  assert.ok(fnAt > 0, '必须能找到 fetchUniverseRows');
  const body = repo.slice(fnAt, repo.indexOf('async function fetchLifecycleUndetermined'));
  assert.ok(/ORDER BY trade_date DESC,source_id DESC LIMIT 2/.test(body),
    '正股行情子查询必须按日期倒序 LIMIT 2 取最近两条');
  assert.ok(!/ROW_NUMBER\(\) OVER \(ORDER BY trade_date DESC,source_id DESC\)/.test(body),
    '不得再对正股完整历史做窗口排序，否则首次列表会回退到秒级全历史扫描');
});

check('#85 历史新低聚合限定目标转债集合与严格排除当日，且不含拉黑（反馈 #85）', () => {
  const repo = fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8');
  const service = fs.readFileSync(path.join(__dirname, '..', 'services', 'convertibleBondListService.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'bond-list.js'), 'utf8');
  const fnStart = repo.indexOf('async function fetchBondHistoricalMinClose');
  const fnEnd = repo.indexOf('async function fetchUniverseRows');
  assert.ok(fnStart > 0 && fnEnd > fnStart, '必须存在 fetchBondHistoricalMinClose');
  const fnBody = repo.slice(fnStart, fnEnd);
  assert.ok(/(?:instrument_id\s*=\s*ANY\(\$1::bigint\[\]\)|unnest\(\$1::bigint\[\]\))/.test(fnBody), '历史最低收盘价聚合必须限定在目标 instrument_id 集合，禁止全表扫描');
  assert.ok(/trade_date\s*<\s*\$2::date/.test(fnBody), '历史最低收盘价基准窗口必须严格排除当日');
  assert.ok(/historyDays >= 20/.test(service) && /bondPrice < prevMinClose/.test(service), '历史新低必须要求 >=20 天历史且严格小于前低');
  assert.ok(!html.includes('显示已拉黑') && !js.includes('显示已拉黑'), '按用户决策暂不支持拉黑功能');
  for (const id of ['bond-filter-price-min', 'bond-filter-price-max', 'bond-filter-remain-max', 'bond-filter-cap-ratio-max',
    'bond-filter-debt-ratio-max', 'bond-filter-premium-max', 'bond-filter-ytm-min', 'bond-filter-years-min',
    'bond-filter-years-max', 'bond-filter-rating-btn', 'bond-filter-hist-low', 'bond-list-filter-apply', 'bond-list-filter-reset']) {
    assert.ok(html.includes(id), `index.html 应包含筛选控件 ${id}`);
  }
  assert.ok(js.includes('bondListMatchesCommittedFilters'), 'bond-list.js 应实现多条件筛选函数');
});

check('#85 多条件筛选边界、空值排除与历史新低严格小于前低', () => {
  const vm = require('vm');
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'bond-list.js'), 'utf8');
  const sandbox = {
    window: { BondListContract: { COLUMNS: [] } },
    document: {},
    bondListState: { rows: [], filtered: [], sortKey: 'double_low', sortDir: 1 },
    escapeHtml: (s) => String(s || ''),
  };
  vm.runInNewContext(js, sandbox);
  const fn = sandbox.bondListMatchesCommittedFilters;
  const hitRow = {
    price: 105, remain_size: 3.5, bond_market_cap_ratio: 0.12, asset_liability_ratio: 0.45,
    conversion_premium: 0.25, maturity_yield_pre_tax: 0.02, remaining_years: 3.5, rating: 'AA',
    is_historical_low: true, historical_low_status: 'hit',
  };
  const nullRow = { ...hitRow, asset_liability_ratio: null };
  const flatRow = { ...hitRow, is_historical_low: false, historical_low_status: 'not_hit' };
  const filters = {
    priceMin: 100, priceMax: 110, remainMax: 5, capRatioMax: 15, debtRatioMax: 50,
    premiumMax: 30, ytmMin: 1.5, yearsMin: 2, yearsMax: 5, selectedRatings: ['AA', 'AAA'], histLow: true,
  };
  assert.strictEqual(fn(hitRow, filters), true);
  assert.strictEqual(fn(nullRow, filters), false, '已填数值条件时 null 字段不得命中');
  assert.strictEqual(fn(flatRow, filters), false, '平前低/未创历史新低不得命中');
  assert.strictEqual(fn({ ...hitRow, rating: 'A+' }, filters), false, '未选中评级不得命中');
});

check('#95 评级下拉复选框不得被筛选输入框样式撑大', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'css', 'bond-safety.css'), 'utf8');
  assert.ok(css.includes('.bond-filter-field input:not([type="checkbox"])'), '筛选框样式必须排除 checkbox');
  assert.ok(css.includes('.bond-filter-rating-item input[type="checkbox"]') && css.includes('width:16px'), '评级下拉复选框必须固定 16px 尺寸');
});

require('node:test')('自动读取最新本地行情，手动刷新不以旧报价覆盖，收盘后使用更新的日价', async () => {
  const { createRequire } = require('module');
  const { runInNewContext } = require('vm');
  const servicePath = path.join(__dirname, '..', 'services', 'convertibleBondListService.js');
  const realRequire = createRequire(servicePath);
  const repositoryPath = '../repositories/convertibleBondListServiceRepository.js';
  let externalCalls = 0;
  const row = {
    instrument_id: 1, canonical_code: '113070.SH', trade_date: '2026-12-02',
    close: 118, stock_instrument_id: 2, stock_code: '600001.SH',
    stock_trade_date: '2026-12-02', stock_close: 11, current_conv_price: 10,
  };
  const cache = new Map();
  const fresh = new Map();
  const quote = (time, price) => ({ price, quote_time: '2026-12-03T' + time + ':00+08:00' });
  const module = { exports: {} };
  runInNewContext(fs.readFileSync(servicePath, 'utf8') + '\nmodule.exports.loadIntradayContext = loadIntradayContext;', {
    module,
    require(id) {
      if (id === './convertibleBondQuotes') return {
        ...realRequire(id),
        readBondQuoteSnapshot: async (codes, { refresh }) => {
          if (refresh) externalCalls++;
          return { cached: cache, fresh: refresh ? fresh : new Map(), error: null };
        },
      };
      if (id === repositoryPath) return {
        fetchStockHistory: async () => new Map(), fetchCoupons: async () => new Map(),
      };
      return realRequire(id);
    },
  });
  const getRow = async (force) => (await module.exports.loadIntradayContext([row], force)).rows[0];
  fresh.set('113070.SH', quote('14:15', 123));
  cache.set('600001.SH', quote('14:15', 12));
  assert.strictEqual((await getRow(true)).row.close, 123);
  assert.strictEqual(externalCalls, 1);

  cache.set('113070.SH', quote('14:15', 123));
  assert.strictEqual((await getRow()).row.close, 123);
  cache.set('113070.SH', quote('14:19', 125));
  cache.set('600001.SH', quote('14:19', 12.5));
  const auto = (await getRow()).row;
  assert.strictEqual(auto.close, 125);
  assert.strictEqual(auto.stock_close, 12.5);
  assert.strictEqual(auto.conversion_value, 125);
  assert.strictEqual(externalCalls, 1, '自动刷新只读本地');
  assert.strictEqual((await getRow(true)).row.close, 125, '上游旧报价不能覆盖缓存新报价');

  row.trade_date = row.stock_trade_date = '2026-12-03';
  row.close = 126;
  row.stock_close = 12.6;
  const closing = await getRow();
  assert.strictEqual(closing.row.close, 126);
  assert.strictEqual(closing.live, false);
});

require('node:test')('手动刷新后仍按原定时点读取更新的本地行情', async () => {
  const { runInNewContext } = require('vm');
  const presenterPath = path.join(__dirname, '..', '..', 'public', 'js', 'presenters', 'bond-list-presenter.js');
  const urls = [];
  let now = 1_000_000;
  const sandbox = {
    Date: { now: () => now },
    BOND_LIST_REFRESH_MS: 15 * 60 * 1000,
    bondListApplyFilters() {},
    bondListSetRefreshButton() {},
    bondListShowUpdated() {},
    bondListShowError(error) { throw error; },
    bondListStartAutoRefresh() {},
    window: { siteApi: { async get(url) {
      urls.push(url);
      return { ok: true, payload: { data: [{ price: url.includes('refresh=1') ? 123 : 125 }] } };
    } } },
  };
  runInNewContext(fs.readFileSync(presenterPath, 'utf8'), sandbox);
  await sandbox.loadBondList(true);
  now += 4 * 60 * 1000;
  await sandbox.loadBondList(false);
  assert.strictEqual(urls.length, 1, '普通页面重入仍复用已有展示');
  await sandbox.loadBondList(false, true);
  assert.strictEqual(urls.length, 2);
  assert.ok(!urls[1].includes('refresh=1'));
  assert.strictEqual(sandbox.bondListState.rows[0].price, 125);
});

require('node:test')('手动采集后的同一份报价由不同页面读出，市场与日线时点保持一致', async () => {
  const { createRequire } = require('module');
  const { runInNewContext } = require('vm');
  const servicePath = path.join(__dirname, '..', 'services', 'convertibleBondQuotes.js');
  const realRequire = createRequire(servicePath);
  const cache = new Map();
  const code = '113070.SH';
  let providerCalls = 0;
  const result = { price: 125, change: 1.6, quote_time: '2026-12-03T14:19:00+08:00' };
  const module = { exports: {} };
  runInNewContext(fs.readFileSync(servicePath, 'utf8'), {
    module,
    require(id) {
      if (id === '../dataAccess/marketDatasets') return {
        readCachedRealtimeQuotes: async () => new Map(cache),
        readRealtimeQuotes: async ({ codes, force }) => {
          assert.strictEqual(force, true);
          assert.strictEqual(codes.length, 1);
          assert.strictEqual(codes[0], code);
          providerCalls++;
          cache.set(code, result);
          return new Map(cache);
        },
      };
      return realRequire(id);
    },
  });
  const { attachBondMarketQuotes, readBondQuoteSnapshot, selectBondMarketQuote } = module.exports;
  const closeDate = '2026-12-02';
  const listed = selectBondMarketQuote(await readBondQuoteSnapshot([code, code], { refresh: true }), code, closeDate);
  const [details] = await attachBondMarketQuotes([{ ts_code: code }], closeDate);
  const [safety] = await attachBondMarketQuotes([{ bond_code: '113070' }], closeDate, { includeStock: true });
  const [monitor] = await attachBondMarketQuotes([{ ts_code: code, market_trade_date: closeDate }], '2026-12-03');
  for (const view of [details, safety, monitor]) assert.deepStrictEqual(view.market_quote, listed);
  assert.strictEqual(listed.price, 125);
  assert.strictEqual(listed.change, 1.6);
  assert.strictEqual(listed.quote_time, '2026-12-03T06:19:00.000Z');
  const [close] = await attachBondMarketQuotes([{ ts_code: code, market_trade_date: '2026-12-03' }], closeDate);
  assert.strictEqual(close.market_quote, undefined, '盘中行情不可盖过晚于它的日线收盘');
  assert.strictEqual(providerCalls, 1);
});

require('node:test')('方案A：shouldAutoRefreshBondQuotes 仅在交易窗口且缓存过期未冷却时返回 true', () => {
  const { shouldAutoRefreshBondQuotes } = require('../services/convertibleBondListService');
  const tradingNow = new Date('2026-12-24T10:00:00+08:00');
  const tradingState = { status: 'open', isTradingNow: true };
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 100,
    realtimeCount: 0, missingOrDailyCount: 100, latestQuoteMs: null,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '盘中无实时行情且未冷却应触发自动刷新');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 100,
    realtimeCount: 95, delayedCount: 2, missingOrDailyCount: 3,
    latestQuoteMs: tradingNow.getTime() - 2 * 60 * 1000,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), false, '5 分钟内已有新鲜实时批次不得重复自动刷新');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 100,
    realtimeCount: 0, missingOrDailyCount: 100,
    autoRefreshState: { coolingDown: true, inFlight: false },
  }), false, '冷却期内不得重复自动刷新');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 100,
    realtimeCount: 0, missingOrDailyCount: 100,
    autoRefreshState: { coolingDown: false, inFlight: true },
  }), false, '正在刷新中不得重复提示自动刷新');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'open', isTradingNow: false },
    now: new Date('2026-12-24T20:00:00+08:00'), totalCount: 100,
    realtimeCount: 0, missingOrDailyCount: 100,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), false, '非交易时段不得自动刷新');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'open', isTradingNow: false },
    now: new Date('2026-12-24T11:32:00+08:00'), totalCount: 100,
    lunchLastCount: 0, missingOrDailyCount: 100,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '午休初段缺上午终价允许刷新一次');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'open', isTradingNow: false },
    now: new Date('2026-12-24T15:02:00+08:00'), totalCount: 100,
    closeCount: 0, missingOrDailyCount: 100,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '收盘初段缺收盘价允许刷新一次');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'closed', isTradingNow: false },
    now: new Date('2026-12-26T10:00:00+08:00'), totalCount: 100,
    realtimeCount: 0, missingOrDailyCount: 100,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), false, '周末休市不得自动刷新');
});

require('node:test')('方案A：readBondQuoteSnapshot 并发单飞合并 + 5 分钟自动冷却 + 手动强刷', async () => {
  const { createRequire } = require('module');
  const { runInNewContext } = require('vm');
  const servicePath = path.join(__dirname, '..', 'services', 'convertibleBondQuotes.js');
  const realRequire = createRequire(servicePath);
  const code = '113070.SH';
  let providerCalls = 0;
  let releasePending;
  const mod = { exports: {} };
  runInNewContext(fs.readFileSync(servicePath, 'utf8'), {
    module: mod,
    require(id) {
      if (id === '../dataAccess/marketDatasets') return {
        readCachedRealtimeQuotes: async () => new Map(),
        readRealtimeQuotes: async () => {
          providerCalls++;
          await new Promise(resolve => { releasePending = resolve; });
          return new Map([[code, { price: 120 + providerCalls, quote_time: '2026-12-24T10:00:00+08:00' }]]);
        },
      };
      return realRequire(id);
    },
  });
  const { readBondQuoteSnapshot, __resetBondQuoteRefreshStateForTest } = mod.exports;
  __resetBondQuoteRefreshStateForTest();
  const t0 = new Date('2026-12-24T10:00:00+08:00');
  const p1 = readBondQuoteSnapshot([code], { refresh: true, auto: true, now: t0 });
  const p2 = readBondQuoteSnapshot([code], { refresh: true, auto: true, now: t0 });
  const p3 = readBondQuoteSnapshot([code], { refresh: true, auto: false, now: t0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(providerCalls, 1, '并发请求必须单飞合并为 1 次外采');
  releasePending();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.strictEqual(r1.fresh.get(code).price, 121);
  assert.strictEqual(r2.coalesced, true);
  assert.strictEqual(r3.coalesced, true);

  // 2 分钟后的自动刷新命中冷却，零外采
  const cooled = await readBondQuoteSnapshot([code], { refresh: true, auto: true, now: new Date(t0.getTime() + 2 * 60 * 1000) });
  assert.strictEqual(cooled.skippedByCooldown, true);
  assert.strictEqual(providerCalls, 1, '5 分钟冷却期内 auto 刷新不得外采');

  // 2 分钟后的手动强刷不受自动冷却限制
  const manualP = readBondQuoteSnapshot([code], { refresh: true, auto: false, now: new Date(t0.getTime() + 2 * 60 * 1000) });
  await new Promise(resolve => setImmediate(resolve));
  releasePending();
  const manualRes = await manualP;
  assert.strictEqual(providerCalls, 2, '手动强刷不受自动冷却限制');
  assert.strictEqual(manualRes.fresh.get(code).price, 122);

  // 超过 5 分钟后自动刷新再次允许触发
  const afterP = readBondQuoteSnapshot([code], { refresh: true, auto: true, now: new Date(t0.getTime() + 8 * 60 * 1000) });
  await new Promise(resolve => setImmediate(resolve));
  releasePending();
  await afterP;
  assert.strictEqual(providerCalls, 3, '超过 5 分钟冷却后自动刷新应重新生效');
});

require('node:test')('方案A：前端打开列表秒开本地缓存后自动补一次 refresh=1&auto=1 且不死循环', async () => {
  const { runInNewContext } = require('vm');
  const presenterPath = path.join(__dirname, '..', '..', 'public', 'js', 'presenters', 'bond-list-presenter.js');
  const urls = [];
  const renderedPrices = [];
  const sandbox = {
    Date: { now: () => 2_000_000 },
    BOND_LIST_REFRESH_MS: 5 * 60 * 1000,
    bondListApplyFilters() {},
    bondListSetRefreshButton() {},
    bondListShowUpdated(data) { renderedPrices.push(data.data[0].price); },
    bondListShowError(error) { throw error; },
    bondListStartAutoRefresh() {},
    window: { siteApi: { async get(url) {
      urls.push(url);
      if (url.includes('auto=1')) {
        // 即使服务端依然返回 should_auto_refresh: true，前端也绝不得死循环。
        return { ok: true, payload: { data: [{ price: 130 }], should_auto_refresh: true } };
      }
      return { ok: true, payload: { data: [{ price: 120 }], should_auto_refresh: true } };
    } } },
  };
  runInNewContext(fs.readFileSync(presenterPath, 'utf8'), sandbox);
  await sandbox.loadBondList(false);
  assert.deepStrictEqual(urls, [
    '/api/bond-analysis/bonds?limit=1000',
    '/api/bond-analysis/bonds?limit=1000&refresh=1&auto=1',
  ]);
  assert.deepStrictEqual(renderedPrices, [120, 130], '须先渲染缓存再自动更新为最新价');
});

require('node:test')('#314：少数持仓转债新鲜报价不得遮蔽其余滞后转债的自动刷新，且全量刷新后由冷却期防重复', async () => {
  const { createRequire } = require('module');
  const { runInNewContext } = require('vm');
  const { shouldAutoRefreshBondQuotes, BOND_QUOTE_FRESH_COVERAGE_MIN_RATIO } = require('../services/convertibleBondListService');
  const tradingNow = new Date('2026-12-28T14:03:00+08:00');
  const tradingState = { status: 'open', isTradingNow: true };
  assert.strictEqual(BOND_QUOTE_FRESH_COVERAGE_MIN_RATIO, 0.8);

  // 复现 2026-12-28 14:03 线上实测：持仓页仅刷新 10 只转债，其余 291 只仍停在 11:34
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 301,
    realtimeCount: 10, delayedCount: 291, missingOrDailyCount: 0,
    latestQuoteMs: Date.parse('2026-12-28T06:00:48.000Z'),
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '仅 10/301 新鲜时不得视为全市场已刷新');

  // 80% 覆盖阈值边界验证
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 301,
    realtimeCount: 240, delayedCount: 61, missingOrDailyCount: 0,
    latestQuoteMs: tradingNow.getTime() - 60 * 1000,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '240/301 (79.7%) 低于阈值仍应补刷一次');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: tradingNow, totalCount: 301,
    realtimeCount: 241, delayedCount: 60, missingOrDailyCount: 0,
    latestQuoteMs: tradingNow.getTime() - 60 * 1000,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), false, '241/301 (80.1%) 达到阈值且在 5 分钟内不得重复刷');

  // 午休初段与收盘初段同样不得被少数新鲜报价遮蔽
  const lunchNow = new Date('2026-12-28T11:32:00+08:00');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'open', isTradingNow: false }, now: lunchNow, totalCount: 301,
    lunchLastCount: 10, delayedCount: 291, missingOrDailyCount: 0,
    latestQuoteMs: lunchNow.getTime() - 60 * 1000,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '午休初段仅 10/301 为午间终价时应允许刷新');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'open', isTradingNow: false }, now: lunchNow, totalCount: 301,
    lunchLastCount: 290, delayedCount: 11, missingOrDailyCount: 0,
    latestQuoteMs: lunchNow.getTime() - 60 * 1000,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), false, '午休初段多数已取得午间终价时不再自动刷新');
  const closeNow = new Date('2026-12-28T15:02:00+08:00');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: { status: 'open', isTradingNow: false }, now: closeNow, totalCount: 301,
    closeCount: 10, delayedCount: 291, missingOrDailyCount: 0,
    latestQuoteMs: closeNow.getTime() - 60 * 1000,
    autoRefreshState: { coolingDown: false, inFlight: false },
  }), true, '收盘初段仅 10/301 为收盘价时应允许刷新');

  // 跨服务接缝验证：触发一次全量刷新后，即使市场低流动导致仅 10/301 为新鲜成交，
  // 5 分钟冷却期也必须阻止重复外采；冷却期过后再次允许刷新。
  const quotesPath = path.join(__dirname, '..', 'services', 'convertibleBondQuotes.js');
  const realRequire = createRequire(quotesPath);
  let providerCalls = 0;
  const mod = { exports: {} };
  runInNewContext(fs.readFileSync(quotesPath, 'utf8'), {
    module: mod,
    require(id) {
      if (id === '../dataAccess/marketDatasets') return {
        readCachedRealtimeQuotes: async () => new Map(),
        readRealtimeQuotes: async () => {
          providerCalls += 1;
          return new Map([['110081.SH', { price: 69.2, quote_time: tradingNow.toISOString() }]]);
        },
      };
      return realRequire(id);
    },
  });
  const { readBondQuoteSnapshot, getBondQuoteAutoRefreshState, __resetBondQuoteRefreshStateForTest } = mod.exports;
  __resetBondQuoteRefreshStateForTest();
  await readBondQuoteSnapshot(['110081.SH'], { refresh: true, auto: true, now: tradingNow });
  assert.strictEqual(providerCalls, 1);
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: new Date(tradingNow.getTime() + 2 * 60 * 1000), totalCount: 301,
    realtimeCount: 10, delayedCount: 291, missingOrDailyCount: 0,
    latestQuoteMs: tradingNow.getTime(),
    autoRefreshState: getBondQuoteAutoRefreshState(new Date(tradingNow.getTime() + 2 * 60 * 1000)),
  }), false, '全量刷新后 5 分钟冷却期内即使覆盖率仍低也不得重复外采');
  assert.strictEqual(shouldAutoRefreshBondQuotes({
    marketState: tradingState, now: new Date(tradingNow.getTime() + 6 * 60 * 1000), totalCount: 301,
    realtimeCount: 10, delayedCount: 291, missingOrDailyCount: 0,
    latestQuoteMs: tradingNow.getTime(),
    autoRefreshState: getBondQuoteAutoRefreshState(new Date(tradingNow.getTime() + 6 * 60 * 1000)),
  }), true, '超过 5 分钟冷却期且覆盖率仍不足时允许再次补刷');
});

const pass = tests.filter(item => item[0] === 'PASS').length;
const fail = tests.filter(item => item[0] === 'FAIL').length;
console.log('\n===== convertible-bond-list 测试汇总 =====');
console.log('PASS=' + pass + '  FAIL=' + fail);
if (fail) process.exit(1);

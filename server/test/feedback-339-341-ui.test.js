// @test-tier: pure
// 线上反馈 #339 / #341 回归：
// #341 选股行操作按钮走全站公共浮框（.app-help + data-help），不再用浏览器原生 title；
// #339 可转债周期状态容器为空时不占位（数据加载完成后不再留 40px 空白）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');

function loadStockSelectionDom() {
  const view = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stock-selection.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="ss-candidates"></div></body></html>', { pretendToBeVisual: true });
  const context = {
    window: dom.window,
    document: dom.window.document,
    fmtMoney: (n, ccy) => (ccy === 'HKD' ? 'HK$' : '¥') + Number(n).toFixed(2),
    escapeHtml: s => String(s),
  };
  vm.createContext(context);
  vm.runInContext(view, context);
  return { dom, context };
}

const baseCandidate = {
  instrumentId: 101,
  code: '00819.HK',
  name: '天能动力',
  selectionOrder: 1,
  industry: { code: 'I', name: '工业', system: 'SW', version: '2021' },
  currentPrice: 2.87,
  priceCurrency: 'HKD',
  totalMarketCap: 3250000000,
  totalMarketCapCurrency: 'HKD',
  roe: 8.48,
  roa: 3.01,
  currentPb: 0.162,
  historicalPbMin: 0.1,
  historicalPbMax: 0.9,
  pbPositiveExtremaRatio: 9,
  pbPercentile: 12.3,
  currentPe: 3.14,
  pbPeProduct: null,
  dividendYield: 0.125,
  equityCny: 16000000000,
  pbRank: 1,
  peRank: 2,
  dividendRank: 3,
  totalScore: 6,
  filterStatus: 'PASS',
  personalExclusionReasons: [],
  exclusionReasons: [],
};

test('#341 选股行操作按钮与行业缺失提示统一使用公共浮框，且不再带原生 title', () => {
  const { dom, context } = loadStockSelectionDom();
  const excludedCandidate = { ...baseCandidate, personalExclusionReasons: ['user_excluded_instrument'] };
  const noIndustryCandidate = { ...baseCandidate, instrumentId: 102, code: '600000.SH', name: '浦发银行', industry: null };
  context.ssRenderCandidates({
    viewMode: 'realtime',
    strategyCode: 'investment_essentials_adapted_v2',
    candidates: [excludedCandidate, noIndustryCandidate],
    candidateTotal: 2,
  });
  const doc = dom.window.document;
  const rows = doc.querySelectorAll('#ss-candidates tbody tr');
  assert.equal(rows.length, 2, '必须渲染两行候选');

  const restoreBtn = rows[0].querySelector('[data-ss-action="restore-instrument"]');
  const excludeIndustryBtn = rows[0].querySelector('[data-ss-action="exclude-industry"]');
  assert.ok(restoreBtn, '排除过的股票必须给出恢复按钮');
  assert.ok(excludeIndustryBtn, '有行业的股票必须给出排除行业按钮');
  for (const [label, btn, expected] of [
    ['恢复股票', restoreBtn, '取消对该股票的排除'],
    ['排除行业', excludeIndustryBtn, '排除该股票所属行业，后续个人筛选结果将排除该行业'],
  ]) {
    assert.ok(btn.classList.contains('app-help'), `${label}按钮必须接入公共浮框类 app-help`);
    assert.equal(btn.getAttribute('data-help'), expected, `${label}按钮浮框文案必须明确说明后果`);
    assert.equal(btn.hasAttribute('title'), false, `${label}按钮不得再用浏览器原生 title 提示`);
  }

  // 未排除股票：排除股票按钮的浮框文案 + 行为属性仍保留。
  const plainRow = rows[1].querySelector('[data-ss-action="exclude-instrument"]');
  assert.ok(plainRow, '未排除股票必须给出排除股票按钮');
  assert.ok(plainRow.classList.contains('app-help'), '排除股票按钮必须接入公共浮框');
  assert.equal(plainRow.getAttribute('data-help'), '排除该股票，后续个人筛选结果将不再包含它');
  assert.equal(plainRow.hasAttribute('title'), false, '排除股票按钮不得再用原生 title');

  // 行业信息缺失：不允许再出现 title 提示，改为公共浮框与无障碍标签。
  const missingIndustry = rows[1].querySelector('.ss-disabled-note');
  assert.ok(missingIndustry, '行业缺失必须保留占位文字');
  assert.ok(missingIndustry.classList.contains('app-help'), '行业缺失提示必须使用公共浮框');
  assert.equal(missingIndustry.getAttribute('data-help'), '暂无有效行业信息，无法按行业排除');
  assert.equal(missingIndustry.hasAttribute('title'), false, '行业缺失提示不得再用原生 title');
  assert.ok(/行业信息缺失/.test(missingIndustry.getAttribute('aria-label') || ''), '行业缺失提示须保留无障碍标签');
});

test('#339 可转债周期状态容器为空时隐藏占位，标题与指标卡片间距统一', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'bond-cycle.css'), 'utf8');
  const html = `<!doctype html><html><head><style>${css}</style></head><body>
    <div class="bond-cycle-status" id="bond-cycle-status"></div>
    <div class="bond-cycle-status" id="bond-cycle-status-filled">加载中...</div>
  </body></html>`;
  const dom = new JSDOM(html);
  const win = dom.window;
  const empty = win.document.getElementById('bond-cycle-status');
  const filled = win.document.getElementById('bond-cycle-status-filled');
  const emptyStyle = win.getComputedStyle(empty);
  const filledStyle = win.getComputedStyle(filled);
  assert.equal(emptyStyle.display, 'none', '空状态容器必须不占位（隐藏整个容器）');
  assert.notEqual(filledStyle.display, 'none', '有状态文字时状态容器必须照常显示');
  assert.ok(/margin:\s*0 0 16px/.test(css), '状态容器与下方指标卡片的间距统一为 16px（不再上下各 20px）');
  assert.ok(/@media \(max-width:760px\)[\s\S]*\.bond-cycle-status\s*\{[^}]*margin-bottom:\s*12px/.test(css),
    '手机端状态容器间距统一为 12px');
  assert.ok(/@media \(max-width:760px\)[\s\S]*\.bond-cycle-hero\s*\{[^}]*margin-bottom:\s*12px/.test(css),
    '手机端空态隐藏状态容器时，标题区与下方指标卡的实际间距也必须为 12px');
});

test('F-07 触屏首次点按只显示操作说明不改偏好，且提供独立说明入口', () => {
  const { dom, context } = loadStockSelectionDom();
  const calls = [];
  const shows = [];
  context.window.StockSelectionPresenter = {
    excludeTarget: (kind) => calls.push(['exclude', kind]),
    restoreExclusion: (kind) => calls.push(['restore', kind]),
    excludeTargetByNode: () => {},
  };
  context.window.AppTooltip = { show: (target) => shows.push(target && target.getAttribute && target.getAttribute('data-ss-action')), hide() {} };
  context.window.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {} });
  context.ssInitView();
  context.ssRenderCandidates({
    viewMode: 'realtime',
    strategyCode: 'investment_essentials_adapted_v2',
    candidates: [{ ...baseCandidate }],
    candidateTotal: 1,
  });
  const doc = dom.window.document;
  const btn = doc.querySelector('[data-ss-action="exclude-instrument"]');
  assert.ok(btn, '必须渲染排除股票按钮');

  // 触屏第一次点按：只显示说明，不执行排除
  btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(calls.length, 0, '触屏首次点按查看说明不得触发排除');
  assert.deepEqual(shows, ['exclude-instrument'], '触屏首次点按必须显示说明浮框');

  // 触屏第二次点按：才真正执行
  btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(calls, [['exclude', 'instrument']], '触屏第二次点按才执行排除');

  // 独立说明入口：点它只显示说明，没有业务动作属性
  const help = doc.querySelector('.ss-row-help');
  assert.ok(help, '每行必须提供独立的操作说明入口');
  assert.ok(help.classList.contains('app-help'), '说明入口必须接入公共浮框');
  assert.ok(help.getAttribute('data-help'), '说明入口必须带说明文案');
  assert.equal(help.hasAttribute('data-ss-action'), false, '说明入口不得带业务动作');
  assert.equal(calls.length, 1, '触及说明入口不得产生新的排除动作');

  // 鼠标环境：一次点击即生效（保持原有桌面体验）
  const desktop = loadStockSelectionDom();
  const deskCalls = [];
  desktop.context.window.StockSelectionPresenter = {
    excludeTarget: (kind) => deskCalls.push(['exclude', kind]),
    restoreExclusion: () => {},
  };
  desktop.context.window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
  desktop.context.ssInitView();
  desktop.context.ssRenderCandidates({
    viewMode: 'realtime', strategyCode: 'investment_essentials_adapted_v2',
    candidates: [{ ...baseCandidate }], candidateTotal: 1,
  });
  desktop.dom.window.document.querySelector('[data-ss-action="exclude-instrument"]')
    .dispatchEvent(new desktop.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(deskCalls, [['exclude', 'instrument']], '鼠标环境一次点击即应执行排除');
});

test('F-06 强赎日期单元格：实施公告已存在但日期待解析时显示「实施公告待解析」', () => {
  const rm = fs.readFileSync(path.join(ROOT, 'public', 'js', 'bond-redemption.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const context = {
    window: dom.window, document: dom.window.document,
    escapeHtml: (s) => String(s == null ? '' : s), bondLifecycleMark: () => '',
  };
  vm.createContext(context);
  vm.runInContext(rm, context);
  const pendingRow = {
    business_status: 'announced', official_status: 'exercise',
    last_trade_date: null, last_conversion_date: null, pending_parse: true,
  };
  const pendingImpl = {
    business_status: 'announced', official_status: 'implementation',
    last_trade_date: null, last_conversion_date: null, pending_parse: true,
  };
  assert.ok(/实施公告待解析/.test(context.bondRedemptionCell(pendingRow, 'last_trade_date')),
    '已决定强赎且标记待解析时，停止交易日必须显示「实施公告待解析」');
  assert.ok(/实施公告待解析/.test(context.bondRedemptionCell(pendingImpl, 'last_conversion_date')),
    '已进入实施阶段且标记待解析时，停止转股日必须显示「实施公告待解析」');
  const plainPending = {
    business_status: 'announced', official_status: 'exercise',
    last_trade_date: null, last_conversion_date: null,
  };
  assert.ok(/待实施公告披露/.test(context.bondRedemptionCell(plainPending, 'last_trade_date')),
    '没有实施公告时仍显示「待实施公告披露」');
  const statusHtml = context.bondRedemptionStatus('announced', pendingImpl);
  assert.ok(/实施公告待解析/.test(statusHtml), '状态列也要提示实施公告待解析');
  const ddl = {
    business_status: 'announced', official_status: 'implementation',
    last_trade_date: null, last_conversion_date: null,
    announcement_details: { pending_parse: true },
  };
  assert.ok(/实施公告待解析/.test(context.bondRedemptionCell(ddl, 'last_trade_date')),
    '后端 announcement_details.pending_parse 也必须被识别');
});

test('F-06（第二轮）真实视图状态为 incomplete 时，状态列与名称旁都必须提示「实施公告待解析」', () => {
  const marks = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'bond-marks.js'), 'utf8');
  const redemption = fs.readFileSync(path.join(ROOT, 'public', 'js', 'bond-redemption.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const context = {
    window: dom.window, self: dom.window, document: dom.window.document,
    escapeHtml: (s) => String(s == null ? '' : s),
    CoreDate: { todayInZone: () => '2027-01-02', normalizeBusinessDate: (v) => v },
  };
  vm.createContext(context);
  vm.runInContext(marks, context);
  // bond-marks 挂在 self（DOM window）上；redemption 里按全局函数名 bare 调用，这里同步到全局。
  context.bondLifecycleMark = dom.window.bondLifecycleMark;
  vm.runInContext(redemption, context);
  // 真实数据库视图：实施公告事件存在但解析未完成 → business_status=incomplete、official_status=implementation，
  // 只有停止交易日、缺停止转股日。
  const row = {
    business_status: 'incomplete', official_status: 'implementation',
    last_trade_date: '2026-12-25', last_conversion_date: null, pending_parse: true,
  };
  const statusHtml = context.bondRedemptionStatus('incomplete', row);
  assert.ok(/实施公告待解析/.test(statusHtml), 'incomplete 状态列必须提示实施公告待解析，不能只说数据不完整');
  const nameHtml = context.bondRedemptionCell(row, 'bond_name');
  assert.ok(/bond-lifecycle-mark/.test(nameHtml), '债券名称旁必须出现生命周期标记');
  assert.ok(/实施公告待解析/.test(nameHtml), '债券名称旁的标记必须提示实施公告待解析');
  // 已知日期仍正常显示，缺失的那一列显示待解析提示。
  assert.ok(/2026年12月25日/.test(context.bondRedemptionCell(row, 'last_trade_date')), '已知的停止交易日必须照常显示');
  assert.ok(/实施公告待解析/.test(context.bondRedemptionCell(row, 'last_conversion_date')), '缺失的停止转股日必须显示实施公告待解析');
  // 补齐日期后提示自动消失并恢复正常状态。
  const recovered = {
    business_status: 'announced', official_status: 'implementation',
    last_trade_date: '2026-12-25', last_conversion_date: '2026-12-30', pending_parse: false,
  };
  assert.ok(!/实施公告待解析/.test(context.bondRedemptionStatus('announced', recovered)), '日期补齐后状态列不再提示待解析');
  assert.ok(!/实施公告待解析/.test(context.bondRedemptionCell(recovered, 'bond_name')), '日期补齐后名称旁不再提示待解析');
});

test('F-07（第二轮）支持触摸的电脑使用鼠标点击时，一次点击即执行排除（混合设备）', () => {
  const { dom, context } = loadStockSelectionDom();
  const calls = [];
  context.window.StockSelectionPresenter = {
    excludeTarget: (kind) => calls.push(['exclude', kind]),
    restoreExclusion: () => {},
  };
  // 设备支持触摸（maxTouchPoints > 0、主指针 coarse），但本次输入明确是鼠标。
  context.window.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {} });
  Object.defineProperty(context.window.navigator, 'maxTouchPoints', { value: 5, configurable: true });
  context.ssInitView();
  context.ssRenderCandidates({
    viewMode: 'realtime', strategyCode: 'investment_essentials_adapted_v2',
    candidates: [{ ...baseCandidate }], candidateTotal: 1,
  });
  const btn = dom.window.document.querySelector('[data-ss-action="exclude-instrument"]');
  assert.ok(btn, '必须渲染排除股票按钮');
  const mouseEvent = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
  Object.defineProperty(mouseEvent, 'pointerType', { value: 'mouse', configurable: true });
  btn.dispatchEvent(mouseEvent);
  assert.deepEqual(calls, [['exclude', 'instrument']], '明确鼠标输入的混合设备必须一次点击即执行排除，不需要点击两次');
});

test('F-06（第三轮）公告性质与解析进度分开：只有提前赎回才显示「已决定强赎」，到期兑付与待确认不误报', () => {
  const marks = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'bond-marks.js'), 'utf8');
  const redemption = fs.readFileSync(path.join(ROOT, 'public', 'js', 'bond-redemption.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const context = {
    window: dom.window, self: dom.window, document: dom.window.document,
    escapeHtml: (s) => String(s == null ? '' : s),
    CoreDate: { todayInZone: () => '2027-01-02', normalizeBusinessDate: (v) => v },
  };
  vm.createContext(context);
  vm.runInContext(marks, context);
  context.bondLifecycleMark = dom.window.bondLifecycleMark;
  vm.runInContext(redemption, context);
  const dateCases = [
    { last_trade_date: '2026-12-25', last_conversion_date: null },
    { last_trade_date: null, last_conversion_date: '2026-12-30' },
    { last_trade_date: null, last_conversion_date: null },
  ];
  for (const dates of dateCases) {
    const early = {
      business_status: 'incomplete', official_status: 'implementation', pending_parse: true,
      announcement_details: { call_kind: 'early' }, ...dates,
    };
    const earlyStatus = context.bondRedemptionStatus('incomplete', early);
    assert.ok(/已决定强赎/.test(earlyStatus) && /实施公告待解析/.test(earlyStatus), '提前强赎未解析完整时必须显示已决定强赎 + 待解析');
    const earlyName = context.bondRedemptionCell(early, 'bond_name');
    assert.ok(/已决定强赎/.test(earlyName) && /实施公告待解析/.test(earlyName), '提前强赎名称旁也显示已决定强赎待解析');

    const maturity = {
      business_status: 'incomplete', official_status: 'implementation', pending_parse: true,
      announcement_details: { call_kind: 'maturity' }, ...dates,
    };
    const maturityStatus = context.bondRedemptionStatus('incomplete', maturity);
    assert.ok(!/已决定强赎/.test(maturityStatus), '正常到期兑付不得显示已决定强赎');
    assert.ok(/到期兑付/.test(maturityStatus) && /实施公告待解析/.test(maturityStatus), '到期兑付必须显示自身性质 + 待解析');
    const maturityName = context.bondRedemptionCell(maturity, 'bond_name');
    assert.ok(!/已决定强赎/.test(maturityName), '到期兑付名称旁不得误报已决定强赎');
    assert.ok(/到期兑付/.test(maturityName), '到期兑付名称旁必须保留到期兑付提示');

    const unconfirmed = {
      business_status: 'incomplete', official_status: 'implementation', pending_parse: true,
      announcement_details: { call_kind: 'unconfirmed' }, ...dates,
    };
    const unconfirmedStatus = context.bondRedemptionStatus('incomplete', unconfirmed);
    assert.ok(!/已决定强赎/.test(unconfirmedStatus), '赎回方式未确认不得显示已决定强赎');
    assert.ok(/赎回方式待确认/.test(unconfirmedStatus) && /实施公告待解析/.test(unconfirmedStatus), '未确认必须显示赎回方式待确认 + 待解析');
    const unconfirmedName = context.bondRedemptionCell(unconfirmed, 'bond_name');
    assert.ok(!/已决定强赎/.test(unconfirmedName), '未确认名称旁不得误报已决定强赎');
    assert.ok(/赎回方式待确认/.test(unconfirmedName), '未确认名称旁必须显示赎回方式待确认');
  }
  // 日期齐全后的终态保持各自名称。
  const maturityDone = { business_status: 'maturity_redeem', official_status: 'implementation', announcement_details: { call_kind: 'maturity' }, last_trade_date: '2026-12-25', last_conversion_date: '2026-12-30' };
  assert.ok(/已公告到期兑付/.test(context.bondRedemptionStatus('maturity_redeem', maturityDone)), '到期兑付完成态必须是已公告到期兑付');
  const unconfirmedDone = { business_status: 'redemption_unconfirmed', official_status: 'implementation', announcement_details: { call_kind: 'unconfirmed' }, last_trade_date: '2026-12-25', last_conversion_date: '2026-12-30' };
  assert.ok(/赎回方式待确认/.test(context.bondRedemptionStatus('redemption_unconfirmed', unconfirmedDone)), '未确认完成态必须是赎回方式待确认');
});

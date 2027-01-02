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
});

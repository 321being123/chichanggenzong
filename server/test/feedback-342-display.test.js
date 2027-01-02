// @test-tier: pure
// 反馈 #342 第二步回归：选股结果头部分开显示「原始股票 / 可评估 / 符合要求 / 入选」，
// 并给出暂不可评估的股票数与缺口原因（可展开查看样例）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');

function loadDom() {
  const view = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stock-selection.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="ss-run-header"></div></body></html>', { pretendToBeVisual: true });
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

test('#342 选股结果头显示原始/可评估/符合要求/入选四口径，并说明暂不可评估原因', () => {
  const { dom, context } = loadDom();
  context.ssRenderRealtimeHeader({
    asOfDate: '2026-12-29',
    scheme: 'investment_essentials_adapted_v2',
    portfolio: { members: new Array(30).fill(0) },
    realtimeMeta: {
      asOfDate: '2026-12-29',
      computedAt: '2026-12-30T01:30:00.000Z',
      durationMs: 1200,
      summary: {
        rosterCount: 5752,
        universeCount: 395,
        unavailableCount: 5357,
        unavailableReasons: { no_recent_bars: 5300, never_had_market_data: 57 },
        unavailableSample: [{ code: '000001.SZ', reason: 'no_recent_bars' }, { code: '600000.SH', reason: 'never_had_market_data' }],
        passedCount: 320,
        selectedCount: 30,
      },
      quality: {},
      gate: { status: 'ok' },
    },
  });
  const header = dom.window.document.getElementById('ss-run-header');
  const text = header.textContent;
  assert.ok(/原始股票\s*5752\s*只/.test(text), '必须显示原始股票数（目标日名单）');
  assert.ok(/可评估\s*395\s*只/.test(text), '必须单独显示可评估股票数');
  assert.ok(/符合要求\s*320\s*只/.test(text), '必须显示符合要求数');
  assert.ok(/入选\s*30\s*只/.test(text), '必须显示入选数');
  const details = header.querySelector('details.ss-unavailable-detail');
  assert.ok(details, '有暂不可评估股票时必须给出可展开的原因说明');
  assert.ok(/另有\s*5357\s*只暂不可评估/.test(details.querySelector('summary').textContent), '折叠标题须说明暂不可评估数量');
  const body = details.querySelector('.ss-unavailable-body').textContent;
  assert.ok(/近 60 天没有行情\s*5300\s*只/.test(body), '原因必须按缺口类别给出数量');
  assert.ok(/从未有过行情\s*57\s*只/.test(body), '从未有行情的数量必须单列');
  assert.ok(body.includes('000001.SZ') && body.includes('600000.SH'), '必须给出缺口样例代码');
  assert.ok(!/undefined|NaN|\[object/.test(text), '渲染文本不得出现 undefined/NaN/[object');
});

test('#342 全部股票可评估时不显示缺口说明', () => {
  const { dom, context } = loadDom();
  context.ssRenderRealtimeHeader({
    asOfDate: '2026-12-30',
    scheme: 'investment_essentials_adapted_v2',
    portfolio: { members: [] },
    realtimeMeta: {
      asOfDate: '2026-12-30',
      summary: { rosterCount: 5000, universeCount: 5000, unavailableCount: 0, passedCount: 100, selectedCount: 0 },
      quality: {},
    },
  });
  const header = dom.window.document.getElementById('ss-run-header');
  assert.equal(header.querySelector('details.ss-unavailable-detail'), null, '没有缺口时不得渲染缺口说明');
  assert.ok(/原始股票\s*5000\s*只/.test(header.textContent) && /可评估\s*5000\s*只/.test(header.textContent));
});

test('F-02（第二轮）数据未就绪：保留真实原始股票数，并按真实缺失域说明（估值缺口不冒充缺行情）', () => {
  const { dom, context } = loadDom();
  context.ssRenderRealtimeHeader({
    asOfDate: '2026-12-31',
    scheme: 'investment_essentials_adapted_v1',
    portfolio: { members: [] },
    realtimeMeta: {
      asOfDate: '2026-12-31',
      status: 'not_ready',
      missingDomains: ['cn_valuation'],
      gate: { eligible: false, status: 'data_not_ready' },
      summary: {
        rosterCount: 5752, barCount: 5752, universeCount: 0, unavailableCount: 5752, passedCount: 0, selectedCount: 0,
        missingDomains: ['cn_valuation'],
      },
      quality: { missingDomains: ['cn_valuation'] },
    },
  });
  const text = dom.window.document.getElementById('ss-run-header').textContent;
  assert.ok(/原始股票\s*5752\s*只/.test(text), '未就绪时仍必须显示真实原始股票数，不得显示 0 只');
  assert.ok(/估值未采全/.test(text), '必须按真实缺失域提示当日估值未采全');
  assert.ok(!/缺少近期行情/.test(text), '估值缺口不得被解释成缺少近期行情');
  assert.ok(!/undefined|NaN|\[object/.test(text), '渲染文本不得出现 undefined/NaN/[object');

  const { dom: dom2, context: context2 } = loadDom();
  context2.ssRenderRealtimeHeader({
    asOfDate: '2026-12-31',
    scheme: 'investment_essentials_adapted_v2',
    portfolio: { members: [] },
    realtimeMeta: {
      asOfDate: '2026-12-31',
      status: 'not_ready',
      missingDomains: ['cn_daily_bars', 'cn_required_datasets'],
      gate: { eligible: false, status: 'data_not_ready' },
      summary: { rosterCount: 5752, universeCount: 0, unavailableCount: 5752, selectedCount: 0, missingDomains: ['cn_daily_bars', 'cn_required_datasets'] },
      quality: {},
    },
  });
  const blockedText = dom2.window.document.getElementById('ss-run-header').textContent;
  assert.ok(/原始股票\s*5752\s*只/.test(blockedText), '分区未就绪时同样保留原始股票数');
  assert.ok(/当日行情未采全/.test(blockedText), '行情缺口必须提示当日行情未采全');
  assert.ok(/暂不生成|不生成组合/.test(blockedText), '必须明确说明本次不生成组合与候选');
});


test('F-02（第三轮）覆盖查询失败/超时：数量显示暂无法获取，不显示 0 只、不误报缺行情', () => {
  const { dom, context } = loadDom();
  context.ssRenderRealtimeHeader({
    asOfDate: '2026-12-31',
    scheme: 'investment_essentials_adapted_v1',
    portfolio: { members: [] },
    realtimeMeta: {
      asOfDate: '2026-12-31',
      status: 'not_ready',
      missingDomains: ['cn_coverage_unavailable'],
      gate: { eligible: false, status: 'data_not_ready' },
      summary: { rosterCount: null, coverageKnown: false, missingDomains: ['cn_coverage_unavailable'] },
      quality: { rosterCount: null, coverageKnown: false, missingDomains: ['cn_coverage_unavailable'] },
    },
  });
  const text = dom.window.document.getElementById('ss-run-header').textContent;
  assert.ok(/暂无法获取/.test(text), '数量未知时必须显示暂无法获取');
  assert.ok(!/原始股票\s*0\s*只/.test(text), '数量未知时不得显示 0 只');
  assert.ok(/完整性检查失败|超时/.test(text), '必须说明是数据完整性检查失败/超时');
  assert.ok(!/当日行情未采全/.test(text), '覆盖查询失败不得冒充已证实缺行情');
  assert.ok(!/null|undefined|NaN/.test(text), '渲染文本不得出现 null/undefined/NaN');
});

// @test-tier: pure
// 12.2 客户端相对耗时：perf_timing 事件白名单、属性白名单（仅档位）、档位边界、退出统计不上报。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
process.env.SITE_ANALYTICS_SECRET = 'a'.repeat(32);
const analytics = require('../services/siteAnalytics');
const Catalog = require('../../public/shared/analytics-catalog');

// A. 事件白名单与属性白名单
assert.ok(Catalog.EVENTS.perf_timing && Catalog.EVENTS.perf_timing.clientAllowed === true
  && Catalog.EVENTS.perf_timing.serverOnly === false, 'perf_timing 必须是客户端可上报、非服务端专属事件');
const accepted = analytics.sanitizeEvent({
  event_id: 'perf-event-0001', event_name: 'perf_timing', page_key: 'feedback.list',
  properties: { flow: 'feedback_submit', click_to_request: '300_1000', request_to_response: '1000_3000', response_to_render: '0_100', raw_ms: 1234, stage: 'x' },
});
assert.ok(!accepted.error, 'perf_timing 应被服务端接受：' + accepted.error);
assert.strictEqual(accepted.properties.flow, 'feedback_submit');
assert.strictEqual(accepted.properties.click_to_request, '300_1000');
assert.strictEqual(accepted.properties.request_to_response, '1000_3000');
assert.strictEqual(accepted.properties.response_to_render, '0_100');
assert.strictEqual(Object.prototype.hasOwnProperty.call(accepted.properties, 'raw_ms'), false, '不得保存毫秒原值');
assert.strictEqual(Object.prototype.hasOwnProperty.call(accepted.properties, 'stage'), false, '未登记字段不得保存');
const invalidProps = analytics.sanitizeEvent({
  event_id: 'perf-event-0002', event_name: 'perf_timing', page_key: 'feedback.list',
  properties: { flow: 'password_input', click_to_request: '999999', request_to_response: '12345' },
});
assert.ok(invalidProps.error, '非法流程与档位必须拒绝，不能以空属性入库');
const noStage = analytics.sanitizeEvent({
  event_id: 'perf-event-0003', event_name: 'perf_timing', page_key: 'feedback.list',
  properties: { flow: 'feedback_submit' },
});
assert.ok(noStage.error, '只有流程没有任何档位必须拒绝');
const badStage = analytics.sanitizeEvent({
  event_id: 'perf-event-0004', event_name: 'perf_timing', page_key: 'feedback.list',
  properties: { flow: 'feedback_submit', click_to_request: '300_1000', request_to_response: '999999' },
});
assert.ok(badStage.error, '任一档位不在白名单必须拒绝');
const topLevelMs = analytics.sanitizeEvent({
  event_id: 'perf-event-0005', event_name: 'perf_timing', page_key: 'feedback.list',
  duration_ms: 1234, properties: { flow: 'feedback_submit', click_to_request: '300_1000' },
});
assert.ok(topLevelMs.error, '顶层 duration_ms 精确耗时必须拒绝');
const topLevelSpan = analytics.sanitizeEvent({
  event_id: 'perf-event-0006', event_name: 'perf_timing', page_key: 'feedback.list',
  started_at: new Date().toISOString(), ended_at: new Date().toISOString(),
  properties: { flow: 'feedback_submit', click_to_request: '300_1000' },
});
assert.ok(topLevelSpan.error, '顶层起止时间必须拒绝');

// B. 遥测脚本：档位边界、属性构造
const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?main=feedback', runScripts: 'outside-only' });
dom.window.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
dom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'analytics-catalog.js'), 'utf8'));
dom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'telemetry.js'), 'utf8'));
const telemetry = dom.window.SiteTelemetry;
const bucket = telemetry.perfBucket;
assert.strictEqual(bucket(-1), '');
assert.strictEqual(bucket(NaN), '');
assert.strictEqual(bucket(0), '0_100');
assert.strictEqual(bucket(99.9), '0_100');
assert.strictEqual(bucket(100), '100_300');
assert.strictEqual(bucket(299), '100_300');
assert.strictEqual(bucket(300), '300_1000');
assert.strictEqual(bucket(999), '300_1000');
assert.strictEqual(bucket(1000), '1000_3000');
assert.strictEqual(bucket(2999), '1000_3000');
assert.strictEqual(bucket(3000), '3000_10000');
assert.strictEqual(bucket(9999), '3000_10000');
assert.strictEqual(bucket(10000), '10000_plus');
assert.strictEqual(bucket(120000), '10000_plus');

const props = telemetry.buildPerfProperties('feedback_submit', {
  click_to_request: 50, request_to_response: 250, response_to_render: 800, render_to_confirm: 5000, raw: 1,
});
assert.deepStrictEqual(JSON.parse(JSON.stringify(props)), {
  flow: 'feedback_submit', click_to_request: '0_100', request_to_response: '100_300',
  response_to_render: '300_1000', render_to_confirm: '3000_10000',
});
assert.strictEqual(telemetry.buildPerfProperties('unknown_flow', { click_to_request: 50 }), null, '非白名单流程不得构造');
assert.strictEqual(telemetry.buildPerfProperties('feedback_submit', { click_to_request: NaN }), null, '无有效档位不得上报');
dom.window.close();

// C. 退出统计后不构造上报
const optDom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/', runScripts: 'outside-only' });
optDom.window.localStorage.setItem('site_analytics_opt_out', '1');
optDom.window.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
optDom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'analytics-catalog.js'), 'utf8'));
optDom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'telemetry.js'), 'utf8'));
assert.strictEqual(optDom.window.SiteTelemetry.trackPerf('feedback_submit', { click_to_request: 50 }, { page_key: 'feedback.list' }), null,
  '用户退出统计后不得上报耗时');
optDom.window.close();

// D. 2026-12-28 Item 12：扩展流程与端到端分档阶段单源一致（analytics-catalog ↔ telemetry ↔ siteAnalytics）
const newFlows = ['holdings_enter', 'nav_save', 'bond_list_load', 'indices_overview_load', 'stock_selection_screen', 'deeplink_open'];
for (const flow of newFlows) {
  const res = analytics.sanitizeEvent({
    event_id: `perf-ext-${flow}`,
    event_name: 'perf_timing',
    page_key: 'holdings.dashboard',
    properties: {
      flow,
      intent_to_trusted: '300_1000',
      intent_to_fresh: '1000_3000',
      intent_to_confirmed: '3000_10000',
      account_name: 'secret_acct',
      security_code: '600519.SH',
    },
  });
  assert.ok(!res.error, `扩展流程 ${flow} 应被服务端接受: ${res.error}`);
  assert.strictEqual(res.properties.flow, flow);
  assert.strictEqual(res.properties.intent_to_trusted, '300_1000');
  assert.strictEqual(res.properties.intent_to_fresh, '1000_3000');
  assert.strictEqual(res.properties.intent_to_confirmed, '3000_10000');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(res.properties, 'account_name'), false, '不得保留账户名');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(res.properties, 'security_code'), false, '不得保留证券代码');
}

const dom2 = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?main=holdings', runScripts: 'outside-only' });
dom2.window.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
dom2.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'analytics-catalog.js'), 'utf8'));
dom2.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'telemetry.js'), 'utf8'));
const extProps = dom2.window.SiteTelemetry.buildPerfProperties('holdings_enter', {
  intent_to_trusted: 420,
  intent_to_fresh: 1500,
  intent_to_confirmed: 3500,
  raw_ms: 420,
});
assert.deepStrictEqual(JSON.parse(JSON.stringify(extProps)), {
  flow: 'holdings_enter',
  intent_to_trusted: '300_1000',
  intent_to_fresh: '1000_3000',
  intent_to_confirmed: '3000_10000',
});
dom2.window.close();

// E. 2026-12-29 F-07：真实前端业务入口（bond-list / market-cycle-indices）端到端触发 trackPerf，
// 确认单次操作只上报 1 次、落入白名单桶且经服务端 sanitizeEvent 校验通过、零私人字段。
(async () => {
  const recordedEvents = [];
  const dom3 = new JSDOM('<!doctype html><body><div id="home-mvi-cards"></div></body>', {
    url: 'https://example.test/?main=home',
    runScripts: 'outside-only',
  });
  const w = dom3.window;
  w.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
  w.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'analytics-catalog.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'telemetry.js'), 'utf8'));
  const origTrackPerf = w.SiteTelemetry.trackPerf;
  w.SiteTelemetry.trackPerf = (flow, timings, opts) => {
    const props = origTrackPerf(flow, timings, opts);
    if (props) recordedEvents.push({ flow, props: JSON.parse(JSON.stringify(props)), opts });
    return props;
  };
  w.siteApi = {
    createRequestScope: () => ({
      run: async (fn) => ({ stale: false, result: await fn({}) }),
    }),
    get: async (url) => {
      if (url.includes('/indices/overview')) return { ok: true, status: 200, payload: { asOfDate: '2026-12-29', indices: [] } };
      if (url.includes('/bond-analysis/bonds')) return { ok: true, status: 200, payload: { trade_date: '2026-12-29', data: [] } };
      return { ok: true, status: 200, payload: {} };
    },
  };
  w.BOND_LIST_REFRESH_MS = 60000;
  w.bondListSetRefreshButton = () => {};
  w.bondListShowUpdated = () => {};
  w.bondListApplyFilters = () => {};
  w.bondListStartAutoRefresh = () => {};
  w.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'presenters', 'market-cycle-indices-presenter.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'presenters', 'bond-list-presenter.js'), 'utf8'));

  await w.loadMarketCycleIndices(true, { skipHistory: true });
  await w.loadBondList(true, false, false);

  assert.strictEqual(recordedEvents.filter((e) => e.flow === 'indices_overview_load').length, 1, '常见指数加载应精确上报 1 次');
  assert.strictEqual(recordedEvents.filter((e) => e.flow === 'indices_overview_load')[0].props.outcome, 'ok');
  assert.ok(recordedEvents.filter((e) => e.flow === 'indices_overview_load')[0].props.intent_to_trusted);
  assert.strictEqual(recordedEvents.filter((e) => e.flow === 'bond_list_load').length, 1, '可转债列表加载应精确上报 1 次');

  // F-07 第二轮：stale / 503 / timeout / abort / rejected 均精确上报 1 次且 stale 不计 intent_to_trusted
  const cases = [
    { name: 'stale', impl: async () => ({ ok: true, status: 200, payload: { asOfDate: '2026-12-28', stale: true, indices: [] } }), expected: 'stale', forbidTrusted: true },
    { name: 'http503', impl: async () => ({ ok: false, status: 503, payload: {} }), expected: 'error', forbidTrusted: true },
    { name: 'http403', impl: async () => ({ ok: false, status: 403, payload: {} }), expected: 'rejected', forbidTrusted: true },
    { name: 'timeout', impl: async () => { const e = new Error('request timeout'); e.code = 'TIMEOUT'; throw e; }, expected: 'timeout', forbidTrusted: true },
    { name: 'abort', impl: async () => { const e = new Error('aborted'); e.aborted = true; throw e; }, expected: 'aborted', forbidTrusted: true },
  ];
  for (const c of cases) {
    const before = recordedEvents.length;
    w.siteApi.get = c.impl;
    await w.loadMarketCycleIndices(true, { skipHistory: true });
    const added = recordedEvents.slice(before).filter((e) => e.flow === 'indices_overview_load');
    assert.strictEqual(added.length, 1, `场景 ${c.name} 必须精确上报 1 次`);
    assert.strictEqual(added[0].props.outcome, c.expected, `场景 ${c.name} outcome 应为 ${c.expected}`);
    if (c.forbidTrusted) assert.strictEqual(added[0].props.intent_to_trusted, undefined, `场景 ${c.name} 不得上报 intent_to_trusted`);
  }

  // F-07 第二轮扩展：bond_list_load 同样覆盖 stale / http503 / http403 / timeout / abort，均精确上报 1 次且不误计 intent_to_trusted
  w.bondListShowError = () => {};
  const bondCases = [
    { name: 'bond_stale', impl: async () => ({ ok: true, status: 200, payload: { trade_date: '2026-12-28', stale: true, data: [] } }), expected: 'stale', forbidTrusted: true },
    { name: 'bond_http503', impl: async () => ({ ok: false, status: 503, payload: {} }), expected: 'error', forbidTrusted: true },
    { name: 'bond_http403', impl: async () => ({ ok: false, status: 403, payload: {} }), expected: 'rejected', forbidTrusted: true },
    { name: 'bond_timeout', impl: async () => { const e = new Error('request timeout'); e.code = 'TIMEOUT'; throw e; }, expected: 'timeout', forbidTrusted: true },
    { name: 'bond_abort', impl: async () => { const e = new Error('aborted'); e.aborted = true; throw e; }, expected: 'aborted', forbidTrusted: true },
  ];
  for (const c of bondCases) {
    const before = recordedEvents.length;
    w.siteApi.get = c.impl;
    await w.loadBondList(true, false, false);
    const added = recordedEvents.slice(before).filter((e) => e.flow === 'bond_list_load');
    assert.strictEqual(added.length, 1, `场景 ${c.name} 必须精确上报 1 次`);
    assert.strictEqual(added[0].props.outcome, c.expected, `场景 ${c.name} outcome 应为 ${c.expected}`);
    if (c.forbidTrusted) assert.strictEqual(added[0].props.intent_to_trusted, undefined, `场景 ${c.name} 不得上报 intent_to_trusted`);
  }

  for (const ev of recordedEvents) {
    const sanitized = analytics.sanitizeEvent({
      event_id: `f07-e2e-${ev.flow}-${ev.props.outcome || 'ok'}`,
      event_name: 'perf_timing',
      page_key: ev.opts.page_key || 'home',
      properties: ev.props,
    });
    assert.ok(!sanitized.error, `业务入口上报事件 ${ev.flow}/${ev.props.outcome} 必须通过服务端校验: ${sanitized.error}`);
  }
  dom3.window.close();
  console.log('perf-timing: 事件白名单、档位边界、属性白名单、Item 12 扩展流程、F-07 真实业务入口与退出不上报通过');
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

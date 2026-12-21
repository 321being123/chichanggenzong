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

console.log('perf-timing: 事件白名单、档位边界、属性白名单与退出不上报通过');

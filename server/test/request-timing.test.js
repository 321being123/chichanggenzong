// @test-tier: pure
// 请求内分段计时：单调时钟累计阶段；无上下文静默跳过；aborted 标记；访问日志慢请求附带 phases。
const assert = require('assert');
const { EventEmitter } = require('events');
process.env.REQUEST_TIMING_DETAIL_MS = '0';
const timing = require('../services/requestTiming');
const { accessLog } = require('../middleware/errorHandler');

// A. 无请求上下文时静默跳过，不抛错、不写入任何全局状态
assert.strictEqual(timing.current(), null);
timing.add('db', 100);
timing.addSince('db', 0);

// B. 中间件建立上下文并累计同名阶段；summary 返回单调耗时与阶段合计
const req = { headers: {}, method: 'GET', path: '/api/demo', id: 'rid-timing-1' };
const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined });
let entered = false;
timing.begin(req, res, function () {
  entered = true;
  assert.ok(timing.current(), '请求上下文必须存在');
  timing.add('db', 12.34);
  timing.add('db', 7.66);
  timing.add('session', 3);
  timing.add('bad', NaN);
  timing.addSince('guardWait', timing.nowMs() - 5);
});
assert.ok(entered, 'begin 必须继续调用 next');
const summary = timing.summary(req.timing);
assert.ok(summary.totalMs >= 0, '总耗时必须为非负单调毫秒');
assert.strictEqual(summary.phases.db, 20, '同名阶段必须累计（12.34+7.66）');
assert.strictEqual(summary.phases.session, 3);
assert.ok(summary.phases.guardWait >= 4.9, 'addSince 必须记录经过的单调时长');
assert.strictEqual(Object.prototype.hasOwnProperty.call(summary.phases, 'bad'), false, '非法耗时不记录');
assert.strictEqual(summary.aborted, false);

// C. 客户端提前断开：未 finish 就 close 必须标记 aborted
const abortReq = { headers: {}, method: 'GET', path: '/api/demo', id: 'rid-timing-2' };
const abortRes = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined });
let abortStore = null;
timing.begin(abortReq, abortRes, function () { abortStore = timing.current(); });
abortRes.emit('close');
assert.strictEqual(abortStore.aborted, true, '未完成即断开必须标记 aborted');
assert.ok(Number.isFinite(abortStore.endedAt), 'close 必须定住结束时刻');

// D. 访问日志：附带请求内分段耗时（不再只靠 Date.now）
const logReq = { headers: { 'x-request-id': '0123456789abcdef0123456789abcdef' }, method: 'GET', path: '/api/demo', ip: '127.0.0.1', id: 'rid-timing-3' };
const logRes = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined });
timing.begin(logReq, logRes, function () {
  timing.add('db', 15);
  timing.add('session', 2);
});
accessLog(logReq, logRes, () => {});
const captured = [];
const originalLog = console.log;
console.log = function (tag, line) { captured.push({ tag, line }); };
try {
  logRes.emit('finish');
} finally {
  console.log = originalLog;
}
const accessLine = captured.map(x => x.tag === '[access]' && JSON.parse(x.line)).find(Boolean);
assert.ok(accessLine, '访问日志必须输出 [access] 结构化行');
assert.strictEqual(accessLine.rid, 'rid-timing-3', '访问日志必须带请求号');
assert.strictEqual(typeof accessLine.durMs, 'number', 'durMs 必须是单调计时数值');
assert.strictEqual(accessLine.phases.db, 15, '慢请求访问日志必须附带 db 阶段');
assert.strictEqual(accessLine.phases.session, 2, '慢请求访问日志必须附带 session 阶段');
assert.strictEqual(accessLine.aborted, false);

console.log('request-timing: 上下文累计、断开标记与访问日志阶段摘要通过');

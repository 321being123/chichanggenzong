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

// E. 客户端断开（未 finish 直接 close）：必须留下且只留下 1 条访问日志，标记 aborted
{
  const dReq = { headers: {}, method: 'GET', path: '/api/demo', ip: '127.0.0.1', id: 'rid-timing-4' };
  const dRes = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined });
  let store = null;
  timing.begin(dReq, dRes, function () { store = timing.current(); });
  accessLog(dReq, dRes, () => {});
  const out = [];
  const olog = console.log; const oerr = console.error;
  console.log = function (tag, line) { out.push({ tag, line }); };
  console.error = function (tag, line) { out.push({ tag, line }); };
  try {
    dRes.emit('close');
    dRes.emit('close');
    dRes.emit('finish');
  } finally { console.log = olog; console.error = oerr; }
  const lines = out.map(x => x.tag === '[access]' && JSON.parse(x.line)).filter(Boolean);
  assert.strictEqual(lines.length, 1, '断开请求必须且只能结算一次访问日志');
  assert.strictEqual(lines[0].aborted, true, '断开请求的访问日志必须标记 aborted');
  assert.strictEqual(lines[0].rid, 'rid-timing-4');
  assert.strictEqual(store.aborted, true, '请求上下文同步标记 aborted');
}

// F. 正常 finish 后再 close 也只结算一次
{
  const nReq = { headers: {}, method: 'GET', path: '/api/demo', ip: '127.0.0.1', id: 'rid-timing-5' };
  const nRes = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined });
  timing.begin(nReq, nRes, function () {});
  accessLog(nReq, nRes, () => {});
  const out = [];
  const olog = console.log; const oerr = console.error;
  console.log = function (tag, line) { out.push({ tag, line }); };
  console.error = function (tag, line) { out.push({ tag, line }); };
  try {
    nRes.emit('finish');
    nRes.emit('close');
  } finally { console.log = olog; console.error = oerr; }
  const lines = out.map(x => x.tag === '[access]' && JSON.parse(x.line)).filter(Boolean);
  assert.strictEqual(lines.length, 1, 'finish 后 close 不得重复记录访问日志');
  assert.strictEqual(lines[0].aborted, false, '正常结束不得标记 aborted');
}

// G. measure 记录异步阶段并在失败时照常抛出（取源抛错仍留痕）
(async () => {
  let recorded = null;
  await new Promise((resolve, reject) => {
    timing.begin({ headers: {}, method: 'GET', path: '/api/guard', id: 'rid-timing-6' }, new EventEmitter(), async () => {
      try {
        await timing.measure('source', async () => { await new Promise(r => setTimeout(r, 15)); throw new Error('upstream boom'); });
        reject(new Error('应抛出原错误'));
      } catch (e) {
        if (e.message !== 'upstream boom') return reject(e);
        recorded = timing.summary(timing.current());
        resolve();
      }
    });
  });
  assert.ok(recorded.phases.source >= 10, '取源抛错时 source 阶段仍必须记录，实际 ' + JSON.stringify(recorded.phases));
  assert.ok(timing.measure('x', async () => 42) instanceof Promise, '无请求上下文时 measure 透传 Promise');
  console.log('request-timing: 上下文累计、断开标记、单次结算、失败留痕与访问日志阶段摘要通过');
})().catch((e) => { console.error(e); process.exit(1); });

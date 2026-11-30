'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { respondRouteError } = require('../routes/lib/routeError');

async function main() {
  console.log('=== 序 5 回归（FIX-20 / FIX-22 / FIX-23 / 构建产物）===');

  // FIX-20: 500 错误绝不泄露 SQL / 数据库表名细节；4xx 保留业务语义
  let captured = null;
  const mockRes = {
    status(code) {
      return { json(body) { captured = { code, body }; } };
    },
  };
  respondRouteError(mockRes, new Error('relation "secret_table" does not exist'));
  assert.equal(captured.code, 500);
  assert.doesNotMatch(captured.body.error, /secret_table|relation/i);
  assert.equal(captured.body.code, 'INTERNAL_ERROR');

  const bizErr = Object.assign(new Error('版本号冲突'), { status: 409, code: 'VERSION_CONFLICT' });
  respondRouteError(mockRes, bizErr);
  assert.equal(captured.code, 409);
  assert.equal(captured.body.error, '版本号冲突');
  assert.equal(captured.body.code, 'VERSION_CONFLICT');
  console.log('  ✓ FIX-20 路由 500 脱敏与 4xx 业务错误保留通过');

  // FIX-22: RequestScope 取消在途旧请求 + fetchResponse 保留遥测头
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:3000/', runScripts: 'dangerously' });
  const win = dom.window;
  win.SiteTelemetry = { getHeaders: (h) => Object.assign({ 'X-Trace-Id': 'trace-123' }, h || {}) };
  let lastFetchOpts = null;
  win.fetch = async (_url, opts) => {
    lastFetchOpts = opts;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const clientSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'api', 'client.js'), 'utf8');
  win.eval(clientSrc);

  await win.siteApi.fetchResponse('/api/health', { headers: { 'X-Custom': '1' } });
  assert.equal(lastFetchOpts.headers['X-Trace-Id'], 'trace-123', 'fetchResponse 必须保留遥测头');
  assert.equal(lastFetchOpts.headers['X-Custom'], '1');

  const scope = win.siteApi.createRequestScope({ username: 'u1', viewId: 'holdings' });
  let firstSignal = null;
  let resolveFirst;
  const p1 = scope.run(({ signal }) => {
    firstSignal = signal;
    return new Promise((resolve) => { resolveFirst = resolve; });
  });
  const p2 = scope.run(async ({ signal }) => {
    assert.equal(firstSignal.aborted, true, '新请求启动时旧在途请求必须被 abort');
    assert.equal(signal.aborted, false);
    return 'fresh-data';
  });
  resolveFirst('stale-data');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.stale, true);
  assert.equal(r1.result, null);
  assert.equal(r2.stale, false);
  assert.equal(r2.result, 'fresh-data');
  console.log('  ✓ FIX-22 RequestScope 在途取消与 fetchResponse 遥测头保留通过');

  // FIX-23: session.js document click 单实例委托静态断言
  const sessionSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'session.js'), 'utf8');
  assert.match(sessionSrc, /__userMenuDocClickBound/);
  console.log('  ✓ FIX-23 session.js 单实例 document 事件委托断言通过');

  // shared/pure 物理模块可独立加载
  const pure = require('../../shared/pure');
  assert.equal(typeof pure.coreFees.calcTradeFees, 'function');
  assert.equal(typeof pure.navMath.chainNav, 'function');
  assert.equal(typeof pure.coreDate.dateInZone, 'function');
  console.log('  ✓ shared/pure 物理纯模块加载通过');

  console.log('序 5 回归完成：4 项通过');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

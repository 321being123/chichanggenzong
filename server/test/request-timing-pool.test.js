// 12.2 计时与访问日志跨层回归：真实连接池等待/查询计时、断开与早期拒绝只记录一次日志且路径脱敏。
// 连不上本地 PostgreSQL 时明确标记跳过（不视为通过）。
const assert = require('assert');
const http = require('http');
const express = require('express');
const { EventEmitter } = require('events');

async function main() {
  const timing = require('../services/requestTiming');
  const { requestId, accessLog, errorHandler } = require('../middleware/errorHandler');
  let pool;
  try {
    pool = require('../db/connection').pool;
    await pool.query('SELECT 1');
  } catch (error) {
    console.log('--- 计时与连接池跨层回归 ---');
    console.log('SKIP：本地 PostgreSQL 不可用（' + error.message + '），本文件未验证。');
    return;
  }

  const runInContext = (path, fn) => new Promise((resolve, reject) => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined });
    timing.begin({ headers: {}, method: 'GET', path, id: 'pool-test' }, res, () => {
      Promise.resolve().then(fn).then((value) => {
        const summary = timing.summary(timing.current());
        resolve({ value, summary });
      }, reject);
    });
  });

  // A. pool.query 内部取连接等待与查询本身都计入计时
  {
    const { summary } = await runInContext('/api/db', async () => {
      await pool.query('SELECT 1 AS n');
    });
    assert.ok(summary.phases.db > 0, 'pool.query 必须在 db 阶段留痕');
    assert.ok(Object.prototype.hasOwnProperty.call(summary.phases, 'dbWait') && summary.phases.dbWait >= 0, 'pool.query 的连接等待必须计入 dbWait（回调式取连接路径）');
    console.log('  ✓ pool.query 等待与查询计时');
  }

  // B. 显式借连接：等待 + 多次查询；归还后不重复计时
  {
    const { summary } = await runInContext('/api/db2', async () => {
      const client = await pool.connect();
      try {
        await client.query('SELECT 1');
        await client.query('SELECT 2');
      } finally { client.release(); }
    });
    assert.ok(summary.phases.dbWait > 0 && summary.phases.db > 0, '显式借连接必须同时记录 dbWait 与 db');
    console.log('  ✓ 显式借还连接计时');
  }

  // C. 查询失败也记录 db，且连接池可继续使用
  {
    let failed = false;
    const { summary } = await runInContext('/api/db3', async () => {
      try { await pool.query('SELECT * FROM nonexistent_table_for_timing_test'); } catch (_) { failed = true; }
    });
    assert.ok(failed, '测试查询应失败');
    assert.ok(summary.phases.db > 0 && Object.prototype.hasOwnProperty.call(summary.phases, 'dbWait'), '查询失败仍须记录等待与执行阶段');
    await pool.query('SELECT 1');
    console.log('  ✓ 查询失败留痕且连接池可用');
  }

  // D. 入口中间件与真实 Express 组合：早期解析拒绝也带请求号、留下访问日志、路径不含查询串
  const app = express();
  app.use(timing.begin);
  app.use(requestId);
  app.use(accessLog);
  app.use(express.json({ limit: '1kb', verify(req, res, buf) {
    if (req.path === '/api/bad') { const err = new Error('bad json'); err.status = 400; throw err; }
    if (buf.length > 0) return;
  } }));
  app.post('/api/bad', (req, res) => res.json({ ok: true }));
  app.get('/api/hang', () => { /* 永不响应，等待客户端断开 */ });
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const logs = [];
  const olog = console.log; const oerr = console.error;
  console.log = function (tag, line) { if (tag === '[access]') logs.push(JSON.parse(line)); };
  console.error = function (tag, line) { if (tag === '[access]') logs.push(JSON.parse(line)); };
  try {
    // D1. 正常请求 + 查询串脱敏 + finish 后 close 只记录一次
    const r1 = await fetch(`http://127.0.0.1:${port}/api/bad?secret=abc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    assert.strictEqual(r1.status, 400);
    const body1 = await r1.json();
    assert.ok(body1.rid, '早期解析错误响应必须带请求号');
    assert.strictEqual(r1.headers.get('x-request-id'), body1.rid, '响应头请求号必须与错误体一致');
    await new Promise(r => setTimeout(r, 50));
    const one = logs.filter(l => l.rid === body1.rid);
    assert.strictEqual(one.length, 1, '早期拒绝也必须且只能留下 1 条访问日志');
    assert.strictEqual(one[0].path, '/api/bad', '访问日志路径不得包含查询串');
    assert.strictEqual(one[0].status, 400);
    console.log('  ✓ 早期拒绝带请求号并记录访问日志（路径脱敏）');

    // D2. 客户端断开：未 finish 的请求也必须留下且只留下 1 条 aborted 日志
    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/api/hang?token=xyz`, { signal: controller.signal }).catch(() => {});
    await new Promise(r => setTimeout(r, 120));
    controller.abort();
    await pending;
    await new Promise(r => setTimeout(r, 120));
    const aborted = logs.filter(l => l.path === '/api/hang');
    assert.strictEqual(aborted.length, 1, '断开请求必须且只能记录 1 条访问日志');
    assert.strictEqual(aborted[0].aborted, true, '断开请求必须标记 aborted');
    console.log('  ✓ 客户端断开留痕且单次结算');
  } finally {
    console.log = olog; console.error = oerr;
    await new Promise(resolve => server.close(resolve));
  }
  // E. F-06：客户端中断必须按 4xx 类统计，不能算作 2xx 成功
  {
    const siteAnalytics = require('../services/siteAnalytics');
    const fakeReq = { originalUrl: '/api/abort-check', url: '/api/abort-check', method: 'GET', headers: {}, timing: { aborted: true } };
    const fakeRes = { statusCode: 200, writableEnded: false };
    const recorded = siteAnalytics.recordAppRequest(fakeReq, fakeRes, Date.now());
    assert.ok(recorded && recorded.routeKey === '/api/abort-check');
    await siteAnalytics.flushRuntimeMinute({ force: true });
    const rows = await pool.query("SELECT status_2xx, status_4xx FROM ops.site_runtime_minute WHERE layer='app' AND route_key='/api/abort-check' ORDER BY runtime_id DESC LIMIT 1");
    assert.ok(rows.rows[0], '中断请求必须写入运行采样（需测试库启用站点统计）');
    assert.strictEqual(Number(rows.rows[0].status_2xx), 0, '客户端中断不得计入 2xx 成功');
    assert.strictEqual(Number(rows.rows[0].status_4xx), 1, '客户端中断应计入 4xx 类中断');
    await pool.query("DELETE FROM ops.site_runtime_minute WHERE layer='app' AND route_key='/api/abort-check'");
    console.log('  ✓ 客户端中断不计为 2xx 成功');
  }

  await pool.end().catch(() => {});
  console.log('request-timing-pool: 连接池等待、失败留痕、早期拒绝、断开日志与中断统计通过');
}

main().catch((error) => { console.error(error && error.stack || error); process.exit(1); });

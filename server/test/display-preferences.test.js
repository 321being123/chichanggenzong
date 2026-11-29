// 线上反馈 #130：金额显示设置（千分位 / 万分位）
// 覆盖：个人中心入口与全局格式化函数、JSDOM 分组输出、数据层默认值与持久化、接口鉴权与参数校验。
// 缺库时打印 DISPLAY-PREF-SKIP 并跳过运行态（静态断言仍执行）。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const express = require('express');
const { testSession } = require('./helpers/session-subject');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { pool, runMigrations } = require('../db');
const { readDisplayPreferences, saveDisplayPreferences } = require('../db/displayPreferences');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('PASS'); console.log('  [PASS] ' + name); }
  catch (e) { results.push('FAIL'); console.log('  [FAIL] ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

const ROOT = path.join(__dirname, '..', '..');
function readSrc(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

(async () => {
  // ===== 静态断言（不依赖数据库）=====
  const indexHtml = readSrc('public/index.html');
  const utilsSrc = readSrc('public/js/utils.js');
  const profileRoute = readSrc('server/routes/profile.js');

  await check('个人中心存在「金额显示设置」卡片与两个选项', () => {
    assert.ok(indexHtml.includes('id="profile-display-card"'), '缺少金额显示设置卡片');
    assert.ok(indexHtml.includes('name="amount-group" value="3"'), '缺少千分位选项');
    assert.ok(indexHtml.includes('name="amount-group" value="4"'), '缺少万分位选项');
    assert.ok(indexHtml.includes('（默认）'), '千分位必须标注为默认');
  });

  await check('全局格式化统一走分组函数，默认千分位', () => {
    assert.ok(/var amountGroupSize = 3;/.test(utilsSrc), '默认分组位数必须是 3');
    assert.ok(/function groupDigits\(/.test(utilsSrc), '缺少 groupDigits');
    assert.ok(/function setAmountGroupSize\(/.test(utilsSrc), '缺少 setAmountGroupSize');
    assert.ok(/fmt\(n\)[\s\S]{0,600}groupDigits\(intStr\)/.test(utilsSrc), 'fmt 必须使用 groupDigits');
    assert.ok(/fmtQty\(n\)[\s\S]{0,400}groupDigits\(intStr\)/.test(utilsSrc), 'fmtQty 必须使用 groupDigits');
  });

  await check('接口存在且按登录用户读写', () => {
    assert.ok(profileRoute.includes("router.get('/profile/display'"), '缺少 GET /profile/display');
    assert.ok(profileRoute.includes("router.put('/profile/display'"), '缺少 PUT /profile/display');
    assert.ok(profileRoute.includes("requireLogin"), '显示设置接口必须要求登录');
  });

  // ===== 前端格式化行为（JSDOM）=====
  function loadUtils(groupSize) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
    const w = dom.window;
    if (groupSize) w.localStorage.setItem('portfolio.amountGroupSize', String(groupSize));
    w.eval(utilsSrc);
    return w;
  }

  await check('默认（千分位）输出每三位分组', () => {
    const w = loadUtils();
    assert.strictEqual(w.getAmountGroupSize(), 3);
    assert.strictEqual(w.fmt(1234567.89), '¥1,234,567.89');
    assert.strictEqual(w.fmtQty(28064), '28,064');
    assert.strictEqual(w.fmtGroupedNumber(1234567.891, 2), '1,234,567.89');
  });

  await check('切换万分位后输出每四位分组', () => {
    const w = loadUtils();
    w.setAmountGroupSize(4);
    assert.strictEqual(w.getAmountGroupSize(), 4);
    assert.strictEqual(w.fmt(1234567.89), '¥123,4567.89');
    assert.strictEqual(w.fmtQty(28064), '2,8064');
    assert.strictEqual(w.fmtGroupedNumber(-12345678, 0), '-1234,5678');
    assert.strictEqual(w.localStorage.getItem('portfolio.amountGroupSize'), '4', '选择必须写入本地缓存');
  });

  await check('本地缓存的值在下次打开时生效（未登录也有正确首屏）', () => {
    const w = loadUtils(4);
    assert.strictEqual(w.getAmountGroupSize(), 4);
    assert.strictEqual(w.fmtQty(28064), '2,8064');
  });

  await check('非法值一律回落千分位，且不打乱小数位', () => {
    const w = loadUtils();
    w.setAmountGroupSize(7);
    assert.strictEqual(w.getAmountGroupSize(), 3);
    assert.strictEqual(w.fmtGroupedNumber(1234.5, 2, { trimZeros: true }), '1,234.5');
    assert.strictEqual(w.fmtGroupedNumber(1234, 0, { trimZeros: true }), '1,234');
  });

  // ===== 运行态（需要数据库）=====
  let hasDb = true;
  try { await pool.query('SELECT 1'); } catch (e) { hasDb = false; }
  if (!hasDb) {
    console.log('DISPLAY-PREF-SKIP (no database)');
    const failedStatic = results.filter(function (r) { return r === 'FAIL'; }).length;
    console.log('display-preferences: ' + (results.length - failedStatic) + ' 项通过，' + failedStatic + ' 项失败（跳过运行态）');
    if (failedStatic) process.exit(1);
    process.exit(0);
  }
  try { await runMigrations(); } catch (e) { /* 交由后续查询暴露 */ }

  const username = 'display_pref_user';
  await pool.query('DELETE FROM users WHERE username=$1', [username]);
  await pool.query(
    "INSERT INTO users (username, password, accounts, role, status, auth_version, permissions) VALUES ($1,'x','[]','user','active',1,'{}')",
    [username]
  );

  const app = express();
  app.use(express.json());
  app.use(async function (req, res, next) {
    try {
      const u = req.headers['x-test-user'];
      if (u === username) req.session = await testSession(u, { authVersion: 1 });
      else if (!req.session) req.session = {};
      next();
    } catch (error) { next(error); }
  });
  app.use('/api', require('../routes/profile'));
  const server = await new Promise(function (resolve) {
    const s = app.listen(0, '127.0.0.1', function () { resolve(s); });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  function call(method, p, user, body) {
    const headers = {};
    if (user) headers['x-test-user'] = user;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(base + p, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined });
  }

  await check('未登录读取显示设置：401', async () => {
    assert.strictEqual((await call('GET', '/api/profile/display')).status, 401);
  });

  await check('未设置过时默认千分位', async () => {
    const pref = await readDisplayPreferences(username);
    assert.strictEqual(pref.amountGroupSize, 3);
    const r = await call('GET', '/api/profile/display', username);
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await r.json()).amountGroupSize, 3);
  });

  await check('保存万分位后读回一致，并按主体单行存储', async () => {
    const saved = await saveDisplayPreferences(username, 4);
    assert.strictEqual(saved.amountGroupSize, 4);
    assert.strictEqual((await readDisplayPreferences(username)).amountGroupSize, 4);
    const rows = await pool.query(
      `SELECT count(*)::int AS c FROM public.user_display_preferences p
         JOIN public.users u ON u.subject_id = p.subject_id WHERE u.username = $1`,
      [username]
    );
    assert.strictEqual(rows.rows[0].c, 1, '同一主体只能有一行');
  });

  await check('接口保存 3/4 成功，其他值 400', async () => {
    let r = await call('PUT', '/api/profile/display', username, { amountGroupSize: 3 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await r.json()).amountGroupSize, 3);
    r = await call('PUT', '/api/profile/display', username, { amountGroupSize: 4 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await readDisplayPreferences(username)).amountGroupSize, 4);
    r = await call('PUT', '/api/profile/display', username, { amountGroupSize: 2 });
    assert.strictEqual(r.status, 400);
    assert.strictEqual((await readDisplayPreferences(username)).amountGroupSize, 4, '非法值不得覆盖已保存设置');
  });

  await check('删号后偏好随外键清理，同名重注册回到默认千分位', async () => {
    await pool.query('DELETE FROM users WHERE username=$1', [username]);
    await pool.query(
      "INSERT INTO users (username, password, accounts, role, status, auth_version, permissions) VALUES ($1,'x','[]','user','active',1,'{}')",
      [username]
    );
    assert.strictEqual((await readDisplayPreferences(username)).amountGroupSize, 3);
  });

  server.close();
  await pool.query('DELETE FROM users WHERE username=$1', [username]).catch(function () {});
  const failed = results.filter(function (r) { return r === 'FAIL'; }).length;
  console.log('display-preferences: ' + (results.length - failed) + ' 项通过，' + failed + ' 项失败');
  if (failed) process.exit(1);
})();

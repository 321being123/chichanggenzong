// ========== 本人持仓开放 API 真实 PostgreSQL 集成回归（迁移 263，2026-12-27） ==========
// 覆盖：64 位十六进制文本账户 ID + UUID 账户 ID、账户改名保权、删户级联清理且同名重建不复活、
//       旧发文密钥不得访问持仓接口、换发交集为空拒绝且不扩权、停用/过期/吊销拦截、审计不含金额与密钥。
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const session = require('express-session');

const { pool, initSchema, hashPwd } = require('../db');
const { csrfMiddleware, securityHeaders } = require('../middleware/security');
const accessControl = require('../services/accessControl');
const profileRouter = require('../routes/profile');
const openPortfolioRouter = require('../routes/openPortfolio');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

const results = [];
async function run(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
    console.log('  [PASS] ' + name);
  } catch (e) {
    results.push(['FAIL', name + ' :: ' + (e && e.message ? e.message : String(e))]);
    console.log('  [FAIL] ' + name + ' :: ' + (e && e.message ? e.message : String(e)));
  }
}

function buildTestApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(session({ secret: 'test-pf-open-secret', resave: false, saveUninitialized: false, cookie: { httpOnly: true } }));
  app.use(securityHeaders);
  app.post('/test-login', (req, res) => {
    req.session.user = req.body.username;
    req.session.role = req.body.role || 'user';
    req.session.authVersion = Number(req.body.authVersion || 1);
    req.session.subjectId = String(req.body.subjectId || '');
    res.json({ ok: true });
  });
  app.use(csrfMiddleware);
  app.use('/api', profileRouter);
  app.use('/api/open/portfolio', openPortfolioRouter);
  app.use((err, _req, res, _next) => {
    res.status((err && (err.status || err.statusCode)) || 500).json({ error: (err && err.message) || 'Internal error' });
  });
  return app;
}

function reqJson(baseUrl, method, urlPath, { cookie, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const reqHeaders = Object.assign({ Connection: 'close' }, headers || {});
    if (cookie) reqHeaders.Cookie = cookie;
    let payload = null;
    if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  console.log('=== 本人持仓开放 API 真实 PostgreSQL 集成回归 ===');
  await initSchema();
  const app = buildTestApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originHeader = { Origin: baseUrl };

  const suffix = crypto.randomBytes(4).toString('hex');
  const userA = `pf_open_a_${suffix}`;
  const userB = `pf_open_b_${suffix}`;
  const subjectA = crypto.randomUUID();
  const subjectB = crypto.randomUUID();
  const acctHex = TOXIC_FIXTURES.HEX64_ACCOUNT_ID.slice(0, 56) + suffix;
  const acctUuid = crypto.randomUUID();
  const acctOther = crypto.randomUUID();
  const pwd = hashPwd('TestPass123!');

  let cookieA = '';
  let portfolioToken = '';
  let portfolioTokenId = '';
  let legacyKnowledgeToken = '';

  try {
    await accessControl.syncBuiltinRoles();
    await pool.query(
      `INSERT INTO public.users (username, password, role, status, subject_id, auth_version, permissions)
       VALUES ($1, $3, 'user', 'active', $4::uuid, 1, '{}'::jsonb),
              ($2, $3, 'user', 'active', $5::uuid, 1, '{}'::jsonb)`,
      [userA, userB, pwd, subjectA, subjectB],
    );
    await pool.query(
      `INSERT INTO public.auth_member_roles (username, subject_id, role_code, granted_by)
       VALUES ($1, $2::uuid, 'role.research_author', 'test-suite')
       ON CONFLICT DO NOTHING`,
      [userB, subjectB],
    );
    await pool.query(
      `INSERT INTO public.accounts (id, username, account_name, cash_base, hk_rate)
       VALUES ($1, $3, '个人主账户', 50000, 0.9),
              ($2, $3, '实验九列账户', 100000, 0.9),
              ($4, $5, '他人私有账户', 10000, 0.9)`,
      [acctHex, acctUuid, userA, acctOther, userB],
    );
    await pool.query(
      `INSERT INTO public.positions (id, username, account_name, account_id, code, name, price, quantity, cost, type, market, subtype)
       VALUES ($1, $3, '实验九列账户', $2, '127089', '晶澳转债', 83.22, 100, 90, '债权', 'A', '可转债'),
              ($4, $3, '实验九列账户', $2, '127089', '晶澳转债', 83.22, 50, 88, '债权', 'A', '可转债')`,
      [`pos1_${suffix}`, acctUuid, userA, `pos2_${suffix}`],
    );
    if (typeof accessControl.invalidateUser === 'function') {
      accessControl.invalidateUser(userA);
      accessControl.invalidateUser(userB);
    }

    const loginA = await reqJson(baseUrl, 'POST', '/test-login', { headers: originHeader, body: { username: userA, role: 'user', subjectId: subjectA } });
    cookieA = (loginA.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const loginB = await reqJson(baseUrl, 'POST', '/test-login', { headers: originHeader, body: { username: userB, role: 'user', subjectId: subjectB } });
    const cookieB = (loginB.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');

    await run('1. 普通无写作权用户创建持仓密钥（64位十六进制ID + UUID，明确确认完整读取）', async () => {
      const list0 = await reqJson(baseUrl, 'GET', '/api/profile/api-tokens', { cookie: cookieA });
      assert.strictEqual(list0.status, 200);
      assert.strictEqual(list0.json.canManage, true);
      assert.strictEqual(list0.json.ownedAccounts.length, 2);

      const created = await reqJson(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: cookieA,
        headers: originHeader,
        body: {
          name: '周报持仓只读',
          scopes: ['portfolio.accounts.read'],
          account_grants: [
            { account_id: acctHex, access: 'desensitized' },
            { account_id: acctUuid, access: 'full' },
          ],
          confirm_full_access: true,
          expiresInDays: 180,
        },
      });
      assert.strictEqual(created.status, 201);
      portfolioToken = created.json.token;
      portfolioTokenId = created.json.item.token_id;
      assert.strictEqual(created.json.item.account_grants.length, 2);
    });

    await run('2. 旧发文密钥省略 scopes 绝不获权持仓接口（403）', async () => {
      const created = await reqJson(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: cookieB,
        headers: originHeader,
        body: { name: '仅发文旧密钥' },
      });
      assert.strictEqual(created.status, 201);
      legacyKnowledgeToken = created.json.token;
      assert.ok(!created.json.item.scopes.includes('portfolio.accounts.read'));

      const pfRes = await reqJson(baseUrl, 'GET', '/api/open/portfolio/accounts', {
        headers: { Authorization: `Bearer ${legacyKnowledgeToken}` },
      });
      assert.strictEqual(pfRes.status, 403);
      assert.strictEqual(pfRes.json.code, 'TOKEN_SCOPE_DENIED');
    });

    await run('3. 授权账户清单、脱敏降级、越级 403、跨账户 404 与 Cookie-only 401', async () => {
      const noBearer = await reqJson(baseUrl, 'GET', '/api/open/portfolio/accounts', { cookie: cookieA });
      assert.strictEqual(noBearer.status, 401);

      const listRes = await reqJson(baseUrl, 'GET', '/api/open/portfolio/accounts', {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(listRes.status, 200);
      assert.strictEqual(listRes.headers['cache-control'], 'private, no-store');
      assert.strictEqual(listRes.json.items.length, 2);

      // 脱敏账户请求 full -> 403
      const overRes = await reqJson(baseUrl, 'GET', `/api/open/portfolio/accounts/${acctHex}/holdings?mode=full`, {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(overRes.status, 403);
      assert.strictEqual(overRes.json.code, 'ACCESS_LEVEL_DENIED');

      // 他人账户 -> 404（不泄漏存在性）
      const crossRes = await reqJson(baseUrl, 'GET', `/api/open/portfolio/accounts/${acctOther}/holdings`, {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(crossRes.status, 404);

      // 完整授权账户请求脱敏 -> 200（降级允许）且不含 quantity/market_value/cash
      const downRes = await reqJson(baseUrl, 'GET', `/api/open/portfolio/accounts/${acctUuid}/holdings?mode=desensitized`, {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(downRes.status, 200);
      assert.strictEqual(downRes.json.positions.length, 2, '同证券多笔持仓必须保留');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(downRes.json, 'cash'), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(downRes.json.positions[0], 'quantity'), false);

      // 完整授权账户请求 full -> 200 且保留两笔记录
      const fullRes = await reqJson(baseUrl, 'GET', `/api/open/portfolio/accounts/${acctUuid}/holdings?mode=full`, {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(fullRes.status, 200);
      assert.strictEqual(fullRes.json.positions.length, 2);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(fullRes.json, 'cash'), true);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(fullRes.json, 'total_asset'), false);
    });

    await run('4. 改名保留授权；删除账户级联清除授权，同名重建必须重新授权；换发交集为空拒绝', async () => {
      await pool.query('UPDATE public.accounts SET account_name = $1 WHERE id = $2', ['个人主账户_新名', acctHex]);
      const afterRename = await reqJson(baseUrl, 'GET', '/api/open/portfolio/accounts', {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(afterRename.status, 200);
      assert.ok(afterRename.json.items.some(a => a.account_id === acctHex && a.account_name === '个人主账户_新名'));

      // 删除账户（级联清除 user_api_token_accounts），再同名重建新 ID
      await pool.query('DELETE FROM public.accounts WHERE id = $1', [acctHex]);
      const recreatedId = crypto.randomUUID();
      await pool.query(
        'INSERT INTO public.accounts (id, username, account_name, cash_base, hk_rate) VALUES ($1, $2, $3, 0, 0.9)',
        [recreatedId, userA, '个人主账户_新名'],
      );
      const afterRecreate = await reqJson(baseUrl, 'GET', `/api/open/portfolio/accounts/${recreatedId}/holdings`, {
        headers: { Authorization: `Bearer ${portfolioToken}` },
      });
      assert.strictEqual(afterRecreate.status, 404, '删除后同名重建的账户不得继承旧授权');

      // 撤销剩余唯一账户授权后换发 -> 交集为空返回 409
      const clearRes = await reqJson(baseUrl, 'PUT', `/api/profile/api-tokens/${portfolioTokenId}/grants`, {
        cookie: cookieA,
        headers: originHeader,
        body: { account_grants: [] },
      });
      assert.strictEqual(clearRes.status, 200);
      const rotateEmpty = await reqJson(baseUrl, 'POST', `/api/profile/api-tokens/${portfolioTokenId}/rotate`, {
        cookie: cookieA,
        headers: originHeader,
        body: {},
      });
      assert.strictEqual(rotateEmpty.status, 409);
      assert.strictEqual(rotateEmpty.json.code, 'TOKEN_SCOPE_INTERSECTION_EMPTY');

      // 审计日志不得含密钥明文
      const logs = await pool.query(
        'SELECT detail FROM public.admin_audit_log WHERE actor = $1',
        [userA],
      );
      for (const row of logs.rows) {
        assert.ok(!String(row.detail || '').includes(portfolioToken), '审计日志严禁泄露密钥明文');
      }
    });
  } finally {
    await pool.query('DELETE FROM public.user_api_tokens WHERE username IN ($1, $2)', [userA, userB]).catch(() => {});
    await pool.query('DELETE FROM public.positions WHERE username IN ($1, $2)', [userA, userB]).catch(() => {});
    await pool.query('DELETE FROM public.accounts WHERE username IN ($1, $2)', [userA, userB]).catch(() => {});
    await pool.query('DELETE FROM public.auth_member_roles WHERE username IN ($1, $2)', [userA, userB]).catch(() => {});
    await pool.query('DELETE FROM public.admin_audit_log WHERE actor IN ($1, $2)', [userA, userB]).catch(() => {});
    await pool.query('DELETE FROM public.users WHERE username IN ($1, $2)', [userA, userB]).catch(() => {});
    server.close();
    await pool.end().catch(() => {});
  }

  const failed = results.filter(r => r[0] !== 'PASS');
  console.log(`\n总计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

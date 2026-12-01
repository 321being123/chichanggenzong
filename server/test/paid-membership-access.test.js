'use strict';

// 付费社群会员年度授权、专属链接免验证码登记核对与到期自动降级专项验收测试（2026-12-01 权限三期 §11.4）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { pool, runMigrations, setConfig, getConfig, hashPwd, registerUser, syncUserAccounts } = require('../db');
const accessControl = require('../services/accessControl');
const membershipService = require('../services/membershipService');
const authRouter = require('../routes/auth');
const membershipRouter = require('../routes/membership');
const positionComparisonRouter = require('../routes/positionComparison');
const adminRouter = require('../routes/admin');
const { errorHandler } = require('../middleware/errorHandler');

const ROOT = path.join(__dirname, '..', '..');
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push('PASS');
    console.log('  [PASS] ' + name);
  } catch (e) {
    results.push('FAIL');
    console.log('  [FAIL] ' + name + ' :: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
  }
}

function createTestApp() {
  const app = express();
  app.use(express.json());
  // 轻量内存会话中间件（支持 regenerate / save / destroy，供 cookieJar 跨请求复用）
  const store = new Map();
  let seq = 1;
  app.use((req, res, next) => {
    const cookie = String(req.headers.cookie || '');
    const m = /sid=([^;]+)/.exec(cookie);
    let sid = m ? m[1] : null;
    if (!sid || !store.has(sid)) {
      sid = 's' + (seq++);
      store.set(sid, {});
    }
    const attach = (id) => {
      const data = store.get(id) || {};
      store.set(id, data);
      req.session = data;
      req.session.regenerate = (cb) => {
        const nextId = 's' + (seq++);
        const fresh = {};
        store.set(nextId, fresh);
        sid = nextId;
        attach(nextId);
        res.setHeader('set-cookie', 'sid=' + nextId + '; Path=/; HttpOnly');
        cb(null);
      };
      req.session.save = (cb) => {
        res.setHeader('set-cookie', 'sid=' + sid + '; Path=/; HttpOnly');
        cb(null);
      };
      req.session.destroy = (cb) => {
        store.delete(sid);
        if (cb) cb(null);
      };
    };
    attach(sid);
    next();
  });
  app.use('/api', authRouter);
  app.use('/api/membership', membershipRouter);
  app.use('/api', positionComparisonRouter);
  app.use('/api/admin', adminRouter);
  app.use(errorHandler);
  return app;
}

function makeClient(baseUrl) {
  let cookie = '';
  return async function req(method, urlPath, body) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const resp = await fetch(baseUrl + urlPath, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = resp.headers.get('set-cookie');
    if (sc) {
      const m = /sid=[^;]+/.exec(sc);
      if (m) cookie = m[0];
    }
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: resp.status, json, text, headers: resp.headers };
  };
}

(async () => {
  await runMigrations();
  await accessControl.syncBuiltinRoles();

  const suffix = String(Date.now()).slice(-6);
  const ownerUser = 'ms_owner_' + suffix;
  const oldUser = 'ms_old_' + suffix;
  const phoneNew = '13811' + suffix;
  const phoneOld = '13922' + suffix;
  const phoneSingle1 = '13733' + suffix;
  const phoneSingle2 = '13644' + suffix;
  const createdUsers = [ownerUser, oldUser, phoneNew, phoneSingle1, phoneSingle2];
  const createdBatchIds = [];

  const prevRegCode = await getConfig('register_code', '');
  const prevReqEmail = await getConfig('require_email', '0');

  const app = createTestApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  try {
    // 准备站点所有者与老用户账号
    await registerUser(ownerUser, hashPwd('OwnerPass123!'), ['默认账户']);
    await syncUserAccounts(ownerUser, ['默认账户']);
    const ownerAuth = (await pool.query('SELECT subject_id::text AS sid, access_config_version::text AS ver FROM users WHERE username=$1', [ownerUser])).rows[0];
    await pool.query(
      "INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by) VALUES ($1,$2::uuid,'role.site_owner','bootstrap','test') ON CONFLICT DO NOTHING",
      [ownerUser, ownerAuth.sid]
    );

    await registerUser(oldUser, hashPwd('OldPass123!'), ['默认账户']);
    await syncUserAccounts(oldUser, ['默认账户']);

    // 1. 静态检查 join.html 零内联脚本/样式与版本号占位
    await check('join.html 满足 CSP 零内联脚本/样式与 __APP_VERSION__ 版本占位', async () => {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'join.html'), 'utf8');
      assert.strictEqual(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'join.html 不得含内联 script');
      assert.strictEqual(/<style\b/i.test(html), false, 'join.html 不得含内联 style');
      assert.strictEqual(/\bon[a-z]+\s*=/i.test(html), false, 'join.html 不得含内联事件属性');
      assert.ok(html.includes('js/membership-join.js?v=__APP_VERSION__'), 'join.html 必须使用 __APP_VERSION__');
    });

    // 2. custom.paid_member 幂等种子 & syncBuiltinRoles 不覆盖自定义权限修改
    await check('custom.paid_member 种子幂等存在且重启 syncBuiltinRoles 不覆盖后台自定义权限', async () => {
      const role = await accessControl.readRole('custom.paid_member');
      assert.ok(role, 'custom.paid_member 应已由迁移 242 初始化');
      assert.strictEqual(role.kind, 'custom');
      assert.ok(role.permissions.includes('benchmark.view'), '初始应包含 benchmark.view');

      const origPerms = role.permissions.slice();
      const origVer = role.config_version;
      const preview = await accessControl.previewRoleChange({
        code: 'custom.paid_member',
        permissions: ['benchmark.view', 'notes.write_own'],
      });
      const updated = await accessControl.updateCustomRole({
        code: 'custom.paid_member',
        name: role.name,
        description: role.description,
        permissions: ['benchmark.view', 'notes.write_own'],
        expectedVersion: origVer,
        expectedPreviewDigest: preview.previewDigest,
        actor: ownerUser,
      });
      await accessControl.syncBuiltinRoles();
      const afterSync = await accessControl.readRole('custom.paid_member');
      assert.ok(afterSync.permissions.includes('notes.write_own'), 'syncBuiltinRoles 不得覆盖自定义角色权限');

      // 恢复原始权限
      const p2 = await accessControl.previewRoleChange({ code: 'custom.paid_member', permissions: origPerms });
      await accessControl.updateCustomRole({
        code: 'custom.paid_member',
        name: role.name,
        description: role.description,
        permissions: origPerms,
        expectedVersion: updated.role.config_version,
        expectedPreviewDigest: p2.previewDigest,
        actor: ownerUser,
      });
    });

    // 3. 站点所有者禁止设置非空到期时间
    await check('站点所有者角色禁止设置非空 expires_at（400 拒绝）', async () => {
      const cur = await accessControl.readMemberRoles(ownerUser);
      await assert.rejects(
        () => accessControl.setMemberRoles({
          username: ownerUser,
          roleCodes: ['role.site_owner'],
          roleExpirations: { 'role.site_owner': '2028-01-31' },
          expectedVersion: cur.config_version,
          actor: ownerUser,
          actorUser: { username: ownerUser, roles: ['role.site_owner'], grantedPermissions: ['access.manage'] },
        }),
        (err) => err && err.status === 400
      );
    });

    // 登录站点所有者会话
    const ownerClient = makeClient(baseUrl);
    const ownerLogin = await ownerClient('POST', '/api/login', { username: ownerUser, password: 'OwnerPass123!' });
    assert.strictEqual(ownerLogin.status, 200);

    // 4. 开启全局邀请码与邮箱验证，验证有效群批次码可免验证码一步手机号注册，无效码拒绝绕过
    await setConfig('register_code', 'SECRET_INVITE_999');
    await setConfig('require_email', '1');

    let groupBatch = null;
    await check('后台新建年度群登记批次（需核对）并生成二维码', async () => {
      const res = await ownerClient('POST', '/api/admin/access/membership/batches', {
        title: '2027年度测试社群登记',
        roleCode: 'custom.paid_member',
        membershipExpiresDate: '2028-01-31',
        requireApproval: true,
        maxUses: 50,
        linkValidDays: 14,
      });
      assert.strictEqual(res.status, 201);
      groupBatch = res.json.batch;
      createdBatchIds.push(groupBatch.id);
      assert.ok(groupBatch.batch_code);

      const qrRes = await ownerClient('GET', '/api/admin/access/membership/batches/' + groupBatch.id + '/qrcode');
      assert.strictEqual(qrRes.status, 200);
      assert.ok(String(qrRes.json.dataUrl).startsWith('data:image/png;base64,'));
    });

    const newMemberClient = makeClient(baseUrl);
    await check('伪造批次码拒绝注册，有效批次码免邮箱验证码以 11 位手机号一步注册并入待审队列', async () => {
      const bad = await newMemberClient('POST', '/api/membership/batches/INVALID_CODE_XYZ/register', {
        phone: phoneNew, nickname: '微信群老张', password: 'NewUser123!',
      });
      assert.strictEqual(bad.status, 404);

      const ok = await newMemberClient('POST', '/api/membership/batches/' + groupBatch.batch_code + '/register', {
        phone: phoneNew, nickname: '微信群老张', password: 'NewUser123!',
      });
      assert.strictEqual(ok.status, 201);
      assert.strictEqual(ok.json.username, phoneNew);
      assert.strictEqual(ok.json.claim.status, 'pending');

      // 待核对期间：账号已登录但尚无 benchmark.view 权限
      const meBefore = await newMemberClient('GET', '/api/me');
      assert.strictEqual(meBefore.json.username, phoneNew);
      assert.strictEqual(meBefore.json.actions['benchmark.view'], false);
      const benchDenied = await newMemberClient('GET', '/api/position-comparisons/benchmarks');
      assert.strictEqual(benchDenied.status, 403);
      assert.strictEqual(benchDenied.json.denied, 'permission');
    });

    // 5. 老账号一步登录登记 + 批量核对通过 + 手机号别名登录安全边界 + 站内通知
    const oldMemberClient = makeClient(baseUrl);
    await check('未核验手机号不可别名登录；老账号一步登录登记，批量通过后双双获权且支持手机号登录', async () => {
      // 未核验手机号不能登录
      await pool.query('UPDATE users SET phone=$2 WHERE username=$1', [oldUser, phoneOld]);
      const unverifiedLogin = await oldMemberClient('POST', '/api/login', { username: phoneOld, password: 'OldPass123!' });
      assert.strictEqual(unverifiedLogin.status, 401, '未核验手机号不得允许别名登录');

      // 老账号通过批次登录登记
      const lc = await oldMemberClient('POST', '/api/membership/batches/' + groupBatch.batch_code + '/login-claim', {
        identifier: oldUser, password: 'OldPass123!', phone: phoneOld, nickname: '老会员小王',
      });
      assert.strictEqual(lc.status, 200);
      assert.strictEqual(lc.json.claim.status, 'pending');

      // 后台查待核对并批量通过
      const listRes = await ownerClient('GET', '/api/admin/access/membership/claims?status=pending&batchId=' + groupBatch.id);
      assert.strictEqual(listRes.status, 200);
      assert.strictEqual(listRes.json.list.length, 2);
      const claimIds = listRes.json.list.map((r) => r.id);

      const appRes = await ownerClient('POST', '/api/admin/access/membership/claims/approve', { claimIds });
      assert.strictEqual(appRes.status, 200);
      assert.strictEqual(appRes.json.approved.length, 2);

      // 核对通过后：新/老账号均立即拥有 benchmark.view，且会话不断线
      const meNew = await newMemberClient('GET', '/api/me');
      assert.strictEqual(meNew.json.actions['benchmark.view'], true);
      assert.ok(meNew.json.roleExpirations['custom.paid_member'], '/api/me 应返回会员到期时间');
      const benchOk = await newMemberClient('GET', '/api/position-comparisons/benchmarks');
      assert.strictEqual(benchOk.status, 200);

      // 老账号核验后支持用手机号别名登录
      const phoneLoginClient = makeClient(baseUrl);
      const phoneLogin = await phoneLoginClient('POST', '/api/login', { username: phoneOld, password: 'OldPass123!' });
      assert.strictEqual(phoneLogin.status, 200);
      assert.strictEqual(phoneLogin.json.username, oldUser);

      // 站内通知已送达
      const notifCnt = (await pool.query(
        'SELECT COUNT(*)::int AS c FROM public.notification_recipients WHERE recipient_username = $1',
        [phoneNew]
      )).rows[0].c;
      assert.ok(notifCnt >= 1, '审批通过应投递站内通知');
    });

    // 6. 单人免审激活码（名额=1）：首位自动开通，第二位被 409 名额已满拦截
    await check('单人免审激活码（maxUses=1）提交即开通，第二人抢领被 409 拦截', async () => {
      const bRes = await ownerClient('POST', '/api/admin/access/membership/batches', {
        title: '单人免审测试码',
        roleCode: 'custom.paid_member',
        membershipExpiresDate: '2028-01-31',
        requireApproval: false,
        maxUses: 1,
        linkValidDays: 7,
      });
      assert.strictEqual(bRes.status, 201);
      const singleBatch = bRes.json.batch;
      createdBatchIds.push(singleBatch.id);

      const c1 = makeClient(baseUrl);
      const r1 = await c1('POST', '/api/membership/batches/' + singleBatch.batch_code + '/register', {
        phone: phoneSingle1, nickname: '插班群友1', password: 'Single123!',
      });
      assert.strictEqual(r1.status, 201);
      assert.strictEqual(r1.json.claim.status, 'approved');
      assert.strictEqual(r1.json.claim.autoApproved, true);

      const me1 = await c1('GET', '/api/me');
      assert.strictEqual(me1.json.actions['benchmark.view'], true);

      const c2 = makeClient(baseUrl);
      const r2 = await c2('POST', '/api/membership/batches/' + singleBatch.batch_code + '/register', {
        phone: phoneSingle2, nickname: '插班群友2', password: 'Single123!',
      });
      assert.strictEqual(r2.status, 409, '名额满后第二人不得注册或领取');
    });

    // 7. 到期实时自动降级（无定时任务）+ 跨年续期顺延 + 误批撤回精确回退
    await check('越过 expires_at 毫秒级自动失效降回普通用户；跨年续期顺延且误批撤回精确回退', async () => {
      // 将 phoneNew 的付费会员到期日设为过去时间，模拟越过次年 1 月 31 日 23:59:59
      await pool.query(
        "UPDATE public.auth_member_roles SET expires_at = now() - interval '1 minute' WHERE username = $1 AND role_code = 'custom.paid_member'",
        [phoneNew]
      );

      // 立即验证 /api/me、仓位对比接口与权限反查全部同源失权
      const meExpired = await newMemberClient('GET', '/api/me');
      assert.strictEqual(meExpired.json.username, phoneNew, '过期后账号仍保持登录普通用户');
      assert.strictEqual(meExpired.json.actions['benchmark.view'], false, '过期后立即失去 benchmark.view');
      const benchExpired = await newMemberClient('GET', '/api/position-comparisons/benchmarks');
      assert.strictEqual(benchExpired.status, 403);
      assert.strictEqual(benchExpired.json.denied, 'permission');

      const rev = await accessControl.reverseLookup('benchmark.view');
      assert.strictEqual(rev.members.some((m) => m.username === phoneNew), false, '权限反查不得包含已过期会员');

      // 模拟跨年续费：新建 2028 年度批次（到期 2029-01-31），phoneNew 已登录直接续期
      const nextBatchRes = await ownerClient('POST', '/api/admin/access/membership/batches', {
        title: '2028年度续费批次',
        roleCode: 'custom.paid_member',
        membershipExpiresDate: '2029-01-31',
        requireApproval: true,
        maxUses: 50,
        linkValidDays: 14,
      });
      assert.strictEqual(nextBatchRes.status, 201);
      const nextBatch = nextBatchRes.json.batch;
      createdBatchIds.push(nextBatch.id);

      const renewRes = await newMemberClient('POST', '/api/membership/batches/' + nextBatch.batch_code + '/claim', {
        phone: phoneNew, nickname: '微信群老张-2028',
      });
      assert.strictEqual(renewRes.status, 200);
      assert.strictEqual(renewRes.json.claim.status, 'pending');

      const approveRenew = await ownerClient('POST', '/api/admin/access/membership/claims/approve', {
        claimIds: [renewRes.json.claim.claimId],
      });
      assert.strictEqual(approveRenew.status, 200);

      const meRenewed = await newMemberClient('GET', '/api/me');
      assert.strictEqual(meRenewed.json.actions['benchmark.view'], true, '续费核对通过后自动恢复会员权限');

      // 误批撤回：应精确回退到 prev_expires_at（已过期状态），再次失去权限
      const revokeRes = await ownerClient('POST', '/api/admin/access/membership/claims/' + renewRes.json.claim.claimId + '/revoke', {
        reviewNote: '测试误批撤回',
      });
      assert.strictEqual(revokeRes.status, 200);
      const meAfterRevoke = await newMemberClient('GET', '/api/me');
      assert.strictEqual(meAfterRevoke.json.actions['benchmark.view'], false, '撤回后应恢复至原已过期状态');
    });

    // 8. CSV 导出检查
    await check('后台导出已通过名单 CSV 包含群昵称与手机号', async () => {
      const csvRes = await ownerClient('GET', '/api/admin/access/membership/claims/export?batchId=' + groupBatch.id);
      assert.strictEqual(csvRes.status, 200);
      assert.ok(csvRes.text.includes('微信群老张') && csvRes.text.includes(phoneNew));
      assert.ok(csvRes.text.includes('老会员小王') && csvRes.text.includes(phoneOld));
    });
  } finally {
    await setConfig('register_code', prevRegCode);
    await setConfig('require_email', prevReqEmail);
    if (createdBatchIds.length) {
      await pool.query('DELETE FROM public.auth_membership_claims WHERE batch_id = ANY($1::bigint[])', [createdBatchIds]);
      await pool.query('DELETE FROM public.auth_membership_batches WHERE id = ANY($1::bigint[])', [createdBatchIds]);
    }
    await pool.query('DELETE FROM public.notification_recipients WHERE recipient_username = ANY($1::text[])', [createdUsers]);
    await pool.query('DELETE FROM public.accounts WHERE username = ANY($1::text[])', [createdUsers]);
    await pool.query('DELETE FROM public.users WHERE username = ANY($1::text[])', [createdUsers]);
    server.close();
    await pool.end();
  }

  const failed = results.filter((r) => r === 'FAIL').length;
  console.log('\npaid-membership-access.test.js: ' + (results.length - failed) + '/' + results.length + ' passed');
  if (failed > 0) process.exit(1);
})();

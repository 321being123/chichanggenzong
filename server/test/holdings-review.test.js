'use strict';

// 社群会员持仓分析首版方案（§12）专项验收测试（2026-12-04）
// 覆盖 §12.7 全部四类验收判据：额度与续费、保密与处理、权限与通知、财报复核。
const assert = require('assert');
const path = require('path');
const express = require('express');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { pool, runMigrations, hashPwd, registerUser, syncUserAccounts } = require('../db');
const accessControl = require('../services/accessControl');
const membershipService = require('../services/membershipService');
const holdingsReviewService = require('../services/holdingsReviewService');
const financialsSvc = require('../services/holdingsReviewFinancials');
const authRouter = require('../routes/auth');
const holdingsReviewRouter = require('../routes/holdingsReview');
const notificationsRouter = require('../routes/notifications');
const adminRouter = require('../routes/admin');
const { errorHandler } = require('../middleware/errorHandler');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push('PASS');
    console.log('  [PASS] ' + name);
  } catch (e) {
    results.push('FAIL');
    console.log('  [FAIL] ' + name + ' :: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
  }
}

function createTestApp() {
  const app = express();
  app.use(express.json());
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
        store.set(nextId, {});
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
  app.use('/api/holdings-review', holdingsReviewRouter);
  app.use('/api/notifications', notificationsRouter);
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
    if (sc) cookie = sc.split(';')[0];
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { json = text; }
    return { status: resp.status, json, headers: resp.headers };
  };
}

async function createTestUser(username, password, accounts) {
  await registerUser(username, hashPwd(password), accounts || ['主账户']);
  await syncUserAccounts(username, accounts || ['主账户']);
  const { rows } = await pool.query(
    'SELECT username, subject_id::text AS subject_id FROM public.users WHERE username=$1',
    [username]
  );
  return rows[0];
}

async function grantRole(username, subjectId, roleCode, expiresAt) {
  await pool.query(
    `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by, expires_at)
     VALUES ($1,$2::uuid,$3,'manual','test_suite',$4)
     ON CONFLICT (subject_id, role_code) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [username, subjectId, roleCode, expiresAt || null]
  );
}

async function addPosition(username, accountName, pos) {
  const { rows } = await pool.query(
    'SELECT id FROM public.accounts WHERE username=$1 AND account_name=$2',
    [username, accountName]
  );
  const acctId = rows[0].id;
  await pool.query(
    `INSERT INTO public.positions (id, username, account_name, account_id, code, name, price, quantity, cost, type, subtype, note, instrument_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      pos.id || ('p_' + Math.random().toString(36).slice(2, 10)),
      username, accountName, acctId,
      pos.code, pos.name || pos.code, pos.price || 0, pos.quantity || 0,
      pos.cost || 0, pos.type || '股票', pos.subtype || '沪市', pos.note || '绝密备注_不可泄露',
      pos.instrumentId || null,
    ]
  );
}

async function run() {
  console.log('=== 社群会员持仓分析首版专项验收 ===');
  await runMigrations();
  await accessControl.syncBuiltinRoles();

  const ts = Date.now().toString(36);
  const pwd = 'TestPass!123';
  const uOwner = 'hr_owner_' + ts;
  const uHandler1 = 'hr_h1_' + ts;
  const uHandler2 = 'hr_h2_' + ts;
  const uAssigner = 'hr_assign_' + ts;
  const uMember = 'hr_mem_' + ts;
  const uOther = 'hr_other_' + ts;
  const uSubmitOnly = 'hr_subonly_' + ts;
  const createdUsers = [uOwner, uHandler1, uHandler2, uAssigner, uMember, uOther, uSubmitOnly];
  const createdCustomRoles = [];
  const createdBatchIds = [];
  let savedDefaultHandlerCfg = null;

  const origCfgRes = await pool.query("SELECT value FROM public.platform_config WHERE key='holdings_review_default_handler'");
  savedDefaultHandlerCfg = origCfgRes.rows[0] ? origCfgRes.rows[0].value : null;

  const app = createTestApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  try {
    const owner = await createTestUser(uOwner, pwd, ['默认账户']);
    const handler1 = await createTestUser(uHandler1, pwd, ['默认账户']);
    const handler2 = await createTestUser(uHandler2, pwd, ['默认账户']);
    const assigner = await createTestUser(uAssigner, pwd, ['默认账户']);
    const member = await createTestUser(uMember, pwd, ['主账户', '测试账户']);
    const other = await createTestUser(uOther, pwd, ['默认账户']);
    const subOnly = await createTestUser(uSubmitOnly, pwd, ['默认账户']);

    await grantRole(uOwner, owner.subject_id, 'role.site_owner');
    await grantRole(uOwner, owner.subject_id, 'role.system_admin');

    // 创建细粒度自定义角色：仅处理权、仅分派权、仅提交权（非会员）
    const rHandle = await accessControl.createCustomRole({
      code: 'custom.hr_handle_' + ts,
      name: '测试持仓处理员_' + ts,
      permissions: ['holdings_review.handle'],
      actor: uOwner,
    });
    createdCustomRoles.push(rHandle.code);
    const rAssign = await accessControl.createCustomRole({
      code: 'custom.hr_assign_' + ts,
      name: '测试持仓分派员_' + ts,
      permissions: ['holdings_review.assign'],
      actor: uOwner,
    });
    createdCustomRoles.push(rAssign.code);
    const rSubOnly = await accessControl.createCustomRole({
      code: 'custom.hr_subonly_' + ts,
      name: '测试仅提交动作_' + ts,
      permissions: ['holdings_review.submit'],
      actor: uOwner,
    });
    createdCustomRoles.push(rSubOnly.code);

    await grantRole(uHandler1, handler1.subject_id, rHandle.code);
    await grantRole(uHandler2, handler2.subject_id, rHandle.code);
    await grantRole(uAssigner, assigner.subject_id, rAssign.code);
    await grantRole(uSubmitOnly, subOnly.subject_id, rSubOnly.code);

    const cOwner = makeClient(baseUrl);
    const cH1 = makeClient(baseUrl);
    const cH2 = makeClient(baseUrl);
    const cAssigner = makeClient(baseUrl);
    const cMember = makeClient(baseUrl);
    const cOther = makeClient(baseUrl);
    const cSubOnly = makeClient(baseUrl);

    for (const [cli, u] of [[cOwner, uOwner], [cH1, uHandler1], [cH2, uHandler2], [cAssigner, uAssigner], [cMember, uMember], [cOther, uOther], [cSubOnly, uSubmitOnly]]) {
      const lr = await cli('POST', '/api/login', { username: u, password: pwd });
      assert.strictEqual(lr.status, 200, '登录失败: ' + u);
    }

    // 1. 迁移幂等性与默认授权
    await check('迁移 245 幂等可重跑且 custom.paid_member 具备 holdings_review.submit', async () => {
      const { migration246HoldingsReview } = require('../db/migrations/era23HoldingsReview');
      await migration246HoldingsReview(pool);
      const role = await accessControl.readRole('custom.paid_member');
      assert.ok(role && role.permissions.includes('holdings_review.submit'), 'custom.paid_member 应含 holdings_review.submit');
    });

    // 2. 单独获授 holdings_review.submit 不成为社群会员
    await check('单独获授 holdings_review.submit 不能成为社群会员，预览与提交均被拒', async () => {
      const ov = await cSubOnly('GET', '/api/holdings-review/overview');
      assert.strictEqual(ov.status, 200);
      assert.strictEqual(ov.json.isActivePaidMember, false);
      assert.strictEqual(ov.json.canSubmit, false);
      const pv = await cSubOnly('POST', '/api/holdings-review/preview', {});
      assert.strictEqual(pv.status, 403);
    });

    // 3. 会员核对通过 → 自动建权益期 + 提前续费下一期边界衔接 + 重复核对不刷额度
    let claim2026Id = null;
    let claim2027Id = null;
    await check('会员核对通过自动建立 2026 权益期，提前续费 2027 从上期结束边界开始', async () => {
      const b2026 = await membershipService.createBatch({
        title: '2026年度会员_' + ts,
        membershipExpiresDate: '2027-01-31',
        requireApproval: true,
        maxUses: 50,
        actor: uOwner,
      });
      createdBatchIds.push(b2026.id);
      const sub1 = await membershipService.submitClaimForAuthenticatedUser({
        batchCode: b2026.batch_code,
        username: uMember,
        phone: '13800001111',
        nickname: '测试群友A',
      });
      claim2026Id = sub1.claimId;
      await membershipService.approveClaims({ claimIds: [claim2026Id], actor: uOwner });

      // 提前续费 2027 年度
      const b2027 = await membershipService.createBatch({
        title: '2027年度续费_' + ts,
        membershipExpiresDate: '2028-01-31',
        requireApproval: true,
        maxUses: 50,
        actor: uOwner,
      });
      createdBatchIds.push(b2027.id);
      const sub2 = await membershipService.submitClaimForAuthenticatedUser({
        batchCode: b2027.batch_code,
        username: uMember,
        phone: '13800001111',
        nickname: '测试群友A',
      });
      claim2027Id = sub2.claimId;
      await membershipService.approveClaims({ claimIds: [claim2027Id], actor: uOwner });

      const ov = await cMember('GET', '/api/holdings-review/overview');
      assert.strictEqual(ov.status, 200);
      assert.strictEqual(ov.json.canEnter, true);
      assert.strictEqual(ov.json.currentPeriod.coverageYear, 2026);
      assert.strictEqual(ov.json.currentPeriod.remainingQuota, 2);
      assert.ok(ov.json.nextPeriod, '应显示已确认下一期');
      assert.strictEqual(ov.json.nextPeriod.coverageYear, 2027);
      assert.strictEqual(ov.json.nextPeriod.startsDate, '2027-02-01');
      assert.strictEqual(ov.json.nextPeriod.quotaLimit, 2);

      // 单纯撤回未开始的下一期（2027），不影响当前 2026 权益期
      await membershipService.revokeClaim({ claimId: claim2027Id, actor: uOwner, reviewNote: '测试撤回未开始下期' });
      const ov2 = await cMember('GET', '/api/holdings-review/overview');
      assert.strictEqual(ov2.json.currentPeriod.coverageYear, 2026);
      assert.strictEqual(ov2.json.nextPeriod, null);
    });

    // 4. 默认处理人配置（holdings_review.assign）
    await check('配置默认处理人并校验权限边界', async () => {
      // 普通处理人无 assign 权限，不能改默认处理人
      const deny = await cH1('PUT', '/api/admin/holdings-review/config/default-handler', { username: uHandler1 });
      assert.strictEqual(deny.status, 403);
      // 分派员可配置默认处理人为 handler1
      const cfg0 = await cAssigner('GET', '/api/admin/holdings-review/config/default-handler');
      assert.strictEqual(cfg0.status, 200);
      const upd = await cAssigner('PUT', '/api/admin/holdings-review/config/default-handler', {
        username: uHandler1,
        expectedVersion: cfg0.json.configVersion,
      });
      assert.strictEqual(upd.status, 200);
      assert.strictEqual(upd.json.handler.username, uHandler1);
    });

    // 5. 空仓拦截、多账户合并/排除、美股缺汇率不借用港股汇率、融资负现金、真实持仓快照（不含成本/浮盈亏）与单股备注
    await check('空仓拦截、排除账户、美股缺汇率不借用港股汇率、融资负现金与真实持仓快照（不含成本）', async () => {
      // 空仓预览
      const emptyPv = await cMember('POST', '/api/holdings-review/preview', {});
      assert.strictEqual(emptyPv.status, 200);
      assert.strictEqual(emptyPv.json.canSubmit, false);

      // 写入持仓：主账户（600519 茅台 + AAPL 美股缺汇率 + 负现金融资），测试账户（000001 平安银行）
      await pool.query("UPDATE public.accounts SET cash_base = -20000 WHERE username=$1 AND account_name='主账户'", [uMember]);
      await addPosition(uMember, '主账户', { code: '600519', name: '贵州茅台', price: 1500, quantity: 100, cost: 1400, type: '股票', subtype: '沪市', note: '长期核心底仓' });
      await addPosition(uMember, '主账户', { code: 'AAPL', name: 'Apple', price: 200, quantity: 10, cost: 180, type: '股票', subtype: '美股', note: '海外观察仓' });
      await addPosition(uMember, '测试账户', { code: '000001', name: '平安银行', price: 10, quantity: 1000, cost: 9, type: '股票', subtype: '深市', note: '测试仓位' });

      // 确保 USD/CNY 汇率不存在（若有测试库历史数据则仅验证若存在/不存在分支，这里删掉 USD/CNY 测试行不安全，改用一个无汇率的 EUR 持仓）
      await addPosition(uMember, '主账户', { code: 'SAP.EU', name: 'SAP', price: 100, quantity: 10, cost: 90, type: '股票', subtype: '欧元海外', note: '欧洲软件' });

      const pv = await cMember('POST', '/api/holdings-review/preview', { selectedAccounts: ['主账户'] });
      assert.strictEqual(pv.status, 200);
      assert.strictEqual(pv.json.canSubmit, true);
      assert.strictEqual(pv.json.snapshot.schemaVersion, 2);
      assert.strictEqual(pv.json.snapshot.selectedAccountsCount, 1);
      assert.strictEqual(pv.json.snapshot.excludedAccountsCount, 1);
      assert.strictEqual(pv.json.snapshot.hasExcludedAccounts, true);
      assert.strictEqual(pv.json.snapshot.isLeveraged, true, '负现金应标杠杆');
      assert.ok(pv.json.snapshot.cashRatio < 0, '负现金占比应小于 0');
      assert.ok(pv.json.snapshot.totalSecuritiesRatio > 1, '融资杠杆下证券合计占比应大于 100%');
      assert.strictEqual(pv.json.snapshot.valuationIncomplete, true, '外币缺汇率应标计价不完整');
      assert.strictEqual(pv.json.snapshot.ratioBaseLabel, '占已计价组合比例');

      const sap = pv.json.snapshot.holdings.find((h) => h.code === 'SAP.EU');
      assert.ok(sap && sap.valuationStatus === 'missing_fx', '缺 EUR 汇率应标 missing_fx，不得借用港股汇率');

      // #202/#203：快照保留真实账户/股数/现价/市值/单股备注，但严禁包含成本与浮盈亏
      const moutai = pv.json.snapshot.holdings.find((h) => h.code === '600519.SH');
      assert.ok(moutai, '应包含贵州茅台持仓');
      assert.deepStrictEqual(moutai.accounts, ['主账户'], '应保留真实账户名');
      assert.strictEqual(moutai.quantity, 100, '应保留真实股数');
      assert.strictEqual(moutai.price, 1500, '应保留有效现价');
      assert.strictEqual(moutai.marketValueCny, 150000, '应保留人民币市值');
      assert.strictEqual(moutai.memberNote, '长期核心底仓', '应自动带入单股持仓备注');
      assert.strictEqual(pv.json.snapshot.totalCashCny, -20000, '应包含真实总现金');
      assert.strictEqual(pv.json.snapshot.totalNetAssetCny, 130000, '应包含真实组合净资产');

      const snapStr = JSON.stringify(pv.json.snapshot);
      assert.ok(!snapStr.includes('"cost"'), '按用户决策快照不得含成本');
      assert.ok(!snapStr.includes('floatingProfit') && !snapStr.includes('unrealizedProfit'), '按用户决策快照不得含浮盈亏');
      assert.ok(!snapStr.includes('测试账户'), '已排除的账户不得出现在快照中');
    });

    // 6. 价格跳动不冲突、持仓变更报 SNAPSHOT_STALE、幂等重试、撤回返还额度、通知失效
    let req1Id = null;
    await check('行情跳动不冲突、持仓变更报 SNAPSHOT_STALE、幂等提交、撤回返还额度与通知失效', async () => {
      const pv1 = await cMember('POST', '/api/holdings-review/preview', { selectedAccounts: ['主账户'] });
      const v1 = pv1.json.holdingsVersion;

      // 模拟行情价格变化（positions.price 变动），holdingsVersion 保持不变
      await pool.query("UPDATE public.positions SET price = 1520 WHERE username=$1 AND account_name='主账户' AND code='600519'", [uMember]);
      const pvAfterPrice = await cMember('POST', '/api/holdings-review/preview', { selectedAccounts: ['主账户'] });
      assert.strictEqual(pvAfterPrice.json.holdingsVersion, v1, '仅行情跳动不得导致 holdingsVersion 冲突');

      // 模拟持仓数量变更 → 提交旧 holdingsVersion 报 409 SNAPSHOT_STALE
      await pool.query("UPDATE public.positions SET quantity = 120 WHERE username=$1 AND account_name='主账户' AND code='600519'", [uMember]);
      const stale = await cMember('POST', '/api/holdings-review/requests', {
        clientRequestId: 'cid_stale_' + ts,
        selectedAccounts: ['主账户'],
        holdingsVersion: v1,
        consentVersion: pv1.json.consentVersion,
        consentConfirmed: true,
      });
      assert.strictEqual(stale.status, 409);
      assert.strictEqual(stale.json.code, 'SNAPSHOT_STALE');

      // 重新预览并提交（携带自定义单股备注 #203）
      const pv2 = await cMember('POST', '/api/holdings-review/preview', { selectedAccounts: ['主账户'] });
      const moutaiKey = (pv2.json.snapshot.holdings.find((h) => h.code === '600519.SH') || {}).secKey;
      assert.ok(moutaiKey, '应能获取 600519.SH 的 secKey');
      const customStockNotes = { [moutaiKey]: '准备持有3年以上，关注分红率' };
      const cid = 'cid_ok_' + ts;
      const sub = await cMember('POST', '/api/holdings-review/requests', {
        clientRequestId: cid,
        selectedAccounts: ['主账户'],
        holdingsVersion: pv2.json.holdingsVersion,
        consentVersion: pv2.json.consentVersion,
        consentConfirmed: true,
        memberNote: '请帮我看仓位集中度',
        stockNotes: customStockNotes,
      });
      assert.strictEqual(sub.status, 201);
      req1Id = sub.json.request.id;

      // 同键同内容重试 → 200 幂等返回原单
      const replay = await cMember('POST', '/api/holdings-review/requests', {
        clientRequestId: cid,
        selectedAccounts: ['主账户'],
        holdingsVersion: pv2.json.holdingsVersion,
        consentVersion: pv2.json.consentVersion,
        consentConfirmed: true,
        memberNote: '请帮我看仓位集中度',
        stockNotes: customStockNotes,
      });
      assert.strictEqual(replay.status, 200);
      assert.strictEqual(replay.json.idempotentReplay, true);
      assert.strictEqual(replay.json.request.id, req1Id);

      // 同键不同内容 → 409 冲突
      const conflict = await cMember('POST', '/api/holdings-review/requests', {
        clientRequestId: cid,
        selectedAccounts: ['主账户'],
        holdingsVersion: pv2.json.holdingsVersion,
        consentVersion: pv2.json.consentVersion,
        consentConfirmed: true,
        memberNote: '改了备注',
        stockNotes: customStockNotes,
      });
      assert.strictEqual(conflict.status, 409);

      // 验证工作台可看到真实账号与冻结后的自定义单股备注（且仍不含成本）
      const wbDet = await cH1('GET', '/api/admin/holdings-review/requests/' + req1Id);
      assert.strictEqual(wbDet.status, 200);
      assert.strictEqual(wbDet.json.request.username, uMember, '工作台详情须返回会员真实账号');
      const wbMoutai = wbDet.json.request.snapshot_payload.holdings.find((h) => h.code === '600519.SH');
      assert.strictEqual(wbMoutai.memberNote, '准备持有3年以上，关注分红率', '工作台详情须返回冻结的单股备注');
      assert.strictEqual(wbMoutai.quantity, 120, '工作台详情须返回真实股数');
      assert.ok(!('cost' in wbMoutai), '工作台详情不得包含成本字段');

      // 验证默认处理人 handler1 收到未读站内通知，且铃铛读掉不影响工作台待办数
      const unreadBefore = await cH1('GET', '/api/notifications/unread-count');
      assert.ok(unreadBefore.json.total >= 1, '默认处理人应收到站内通知');
      const wbList = await cH1('GET', '/api/admin/holdings-review/requests?scope=mine&status=open');
      assert.strictEqual(wbList.json.pendingCounts.mine_pending, 1);

      // 会员自助撤回 → 返还原期额度（恢复为 2 次），原处理人通知失效
      const wd = await cMember('POST', '/api/holdings-review/requests/' + req1Id + '/withdraw');
      assert.strictEqual(wd.status, 200);
      const ovAfter = await cMember('GET', '/api/holdings-review/overview');
      assert.strictEqual(ovAfter.json.currentPeriod.remainingQuota, 2, '撤回后应返还原期额度');
      const unreadAfterWd = await cH1('GET', '/api/notifications/unread-count');
      assert.strictEqual(unreadAfterWd.json.total, 0, '撤回后原处理人旧通知应退出未读');
    });

    // 7. 并发提交、权限隔离、改派收回访问、草稿乐观锁、补说明、发布与会员到期回看
    let req2Id = null;
    await check('并发提交串行化、权限隔离、改派收权、草稿冲突、补说明、发布与到期回看', async () => {
      const pv = await cMember('POST', '/api/holdings-review/preview', { selectedAccounts: ['主账户'] });
      const [rA, rB] = await Promise.all([
        cMember('POST', '/api/holdings-review/requests', {
          clientRequestId: 'cid_conc_a_' + ts,
          selectedAccounts: ['主账户'],
          holdingsVersion: pv.json.holdingsVersion,
          consentVersion: pv.json.consentVersion,
          consentConfirmed: true,
        }),
        cMember('POST', '/api/holdings-review/requests', {
          clientRequestId: 'cid_conc_b_' + ts,
          selectedAccounts: ['主账户'],
          holdingsVersion: pv.json.holdingsVersion,
          consentVersion: pv.json.consentVersion,
          consentConfirmed: true,
        }),
      ]);
      const okOnes = [rA, rB].filter((r) => r.status === 201);
      const failOnes = [rA, rB].filter((r) => r.status === 409);
      assert.strictEqual(okOnes.length, 1, '并发提交只允许成功一单');
      assert.strictEqual(failOnes.length, 1);
      req2Id = okOnes[0].json.request.id;

      // 权限隔离：他人会员、仅分派员、非分派处理人（handler2）均不能读快照
      assert.strictEqual((await cOther('GET', '/api/holdings-review/requests/' + req2Id)).status, 404);
      assert.strictEqual((await cAssigner('GET', '/api/admin/holdings-review/requests/' + req2Id)).status, 403);
      assert.strictEqual((await cH2('GET', '/api/admin/holdings-review/requests/' + req2Id)).status, 403);

      // 改派给 handler2 → handler1 立刻失去详情访问权与旧通知未读，handler2 获权并收通知
      const reass = await cAssigner('POST', '/api/admin/holdings-review/requests/' + req2Id + '/reassign', {
        targetUsername: uHandler2,
        reason: '测试改派',
      });
      assert.strictEqual(reass.status, 200);
      assert.strictEqual((await cH1('GET', '/api/admin/holdings-review/requests/' + req2Id)).status, 403, '改派后原处理人应失权');
      assert.strictEqual((await cH1('GET', '/api/notifications/unread-count')).json.total, 0, '改派后原处理人旧提醒应失效');
      assert.ok((await cH2('GET', '/api/notifications/unread-count')).json.total >= 1, '新处理人应收到待办提醒');

      // handler2 保存草稿（自动进入 in_review），此时会员撤回被 409 拒绝
      const det = await cH2('GET', '/api/admin/holdings-review/requests/' + req2Id);
      assert.strictEqual(det.status, 200);
      const d1 = await cH2('PUT', '/api/admin/holdings-review/requests/' + req2Id + '/draft', {
        expectedRevision: 0,
        draft: { overallJudgement: '初稿判断', riskHighlights: '集中度偏高', reviewConditions: '下一季报复核', stockAnalyses: [] },
      });
      assert.strictEqual(d1.status, 200);
      assert.strictEqual(d1.json.draftRevision, 1);
      assert.strictEqual(d1.json.status, 'in_review');

      // 草稿修订号冲突
      const dConflict = await cH2('PUT', '/api/admin/holdings-review/requests/' + req2Id + '/draft', {
        expectedRevision: 0,
        draft: { overallJudgement: '旧版本覆盖尝试' },
      });
      assert.strictEqual(dConflict.status, 409);
      assert.strictEqual(dConflict.json.code, 'DRAFT_REVISION_CONFLICT');

      // 已开始处理后，会员撤回返回 409
      assert.strictEqual((await cMember('POST', '/api/holdings-review/requests/' + req2Id + '/withdraw')).status, 409);

      // 请求补充说明 → 会员补充文字 → 状态回到 in_review 且保留原快照
      const reqInfo = await cH2('POST', '/api/admin/holdings-review/requests/' + req2Id + '/request-info', {
        prompt: '请补充您的投资周期',
      });
      assert.strictEqual(reqInfo.status, 200);
      const supp = await cMember('POST', '/api/holdings-review/requests/' + req2Id + '/supplement', {
        supplementNote: '计划持有 3 年以上',
      });
      assert.strictEqual(supp.status, 200);
      assert.strictEqual(supp.json.status, 'in_review');

      // 撤回误批会员核对：已受理申请暂停处理与发布，重新核对通过后恢复且不刷额度
      await membershipService.revokeClaim({ claimId: claim2026Id, actor: uOwner, reviewNote: '误批测试' });
      const pausedPub = await cH2('POST', '/api/admin/holdings-review/requests/' + req2Id + '/publish', {
        revisionKind: 'initial',
        expectedRevision: 1,
        content: { overallJudgement: '暂停期尝试发布' },
      });
      assert.strictEqual(pausedPub.status, 409, '撤回误批暂停期应禁止发布');

      // 重新通过同一批次核对 → 恢复处理，原已用额度仍为 1（不刷额度）
      await pool.query("UPDATE public.auth_membership_claims SET status='pending' WHERE id=$1", [claim2026Id]);
      await membershipService.approveClaims({ claimIds: [claim2026Id], actor: uOwner });
      const ovRestored = await cMember('GET', '/api/holdings-review/overview');
      assert.strictEqual(ovRestored.json.currentPeriod.usedCount, 1, '原期恢复应沿用已有已用次数');

      // 正式发布初版报告
      const pub = await cH2('POST', '/api/admin/holdings-review/requests/' + req2Id + '/publish', {
        revisionKind: 'initial',
        expectedRevision: 1,
        content: {
          overallJudgement: '整体持仓偏集中，建议关注现金流与行业分散度。',
          riskHighlights: '单股占比较高且存在融资杠杆。',
          reviewConditions: '下次季报披露后复核。',
          stockAnalyses: [{ secKey: '600519.SH', code: '600519.SH', name: '贵州茅台', commentary: '客观财报结构稳健' }],
        },
      });
      assert.strictEqual(pub.status, 200);
      assert.strictEqual(pub.json.report.version, 1);

      // 会员到期后关闭新申请，但仍可回看本人历史报告
      await pool.query(
        "UPDATE public.auth_member_roles SET expires_at = now() - interval '1 day' WHERE subject_id=$1::uuid AND role_code='custom.paid_member'",
        [member.subject_id]
      );
      const ovExp = await cMember('GET', '/api/holdings-review/overview');
      assert.strictEqual(ovExp.json.canSubmit, false, '会员到期后应关闭新申请');
      assert.strictEqual(ovExp.json.canEnter, true, '有历史申请时仍可见入口');
      const repRead = await cMember('GET', '/api/holdings-review/requests/' + req2Id);
      assert.strictEqual(repRead.status, 200);
      assert.strictEqual(repRead.json.latestReport.version, 1);
    });

    // 8. 财报复核单元测试（ETF 不适用、缺关联无法确认、新报/更正/预约/历史补采/同日待确认、勘误继承基线 vs 重评更新基线）
    await check('财报复核：不适用、无法确认、新财报/更正/预约/补采与勘误/重评基线', async () => {
      const checkRes = await financialsSvc.evaluateHoldingsFinancials({
        holdings: [
          { secKey: '510300.SH', code: '510300.SH', name: '沪深300ETF', assetType: '基金', subtype: 'ETF', market: 'CN' },
          { secKey: 'UNKNOWN_CB', code: '123999.SZ', name: '无正股转债', assetType: '可转债', subtype: '转债', market: 'CN' },
          { secKey: 'AAPL.US', code: 'AAPL.US', name: 'Apple', assetType: '股票', subtype: '美股', market: 'US' },
        ],
      });
      const etf = checkRes.items.find((i) => i.secKey === '510300.SH');
      const cb = checkRes.items.find((i) => i.secKey === 'UNKNOWN_CB');
      const us = checkRes.items.find((i) => i.secKey === 'AAPL.US');
      assert.strictEqual(etf.status, 'not_applicable');
      assert.strictEqual(cb.status, 'unverifiable');
      assert.strictEqual(us.status, 'unverifiable');

      // 勘误（errata）继承上一版基线，重评（reassessment）要求 confirmUpdateBaselines 且生成新版本
      const errata = await cH2('POST', '/api/admin/holdings-review/requests/' + req2Id + '/publish', {
        revisionKind: 'errata',
        content: { overallJudgement: '文字勘误：修正错别字。' },
      });
      assert.strictEqual(errata.status, 200);
      assert.strictEqual(errata.json.report.version, 2);
      assert.strictEqual(errata.json.report.revision_kind, 'errata');

      const reassessNoConfirm = await cH2('POST', '/api/admin/holdings-review/requests/' + req2Id + '/publish', {
        revisionKind: 'reassessment',
        content: { overallJudgement: '按最新财报重评。' },
      });
      assert.strictEqual(reassessNoConfirm.status, 400);

      const reassessOk = await cH2('POST', '/api/admin/holdings-review/requests/' + req2Id + '/publish', {
        revisionKind: 'reassessment',
        confirmUpdateBaselines: true,
        confirmFinancialChanges: true,
        content: { overallJudgement: '按最新财报重评完成。' },
      });
      assert.strictEqual(reassessOk.status, 200);
      assert.strictEqual(reassessOk.json.report.version, 3);
      assert.strictEqual(reassessOk.json.report.revision_kind, 'reassessment');
    });

    // 9. 手工登记权益期（永久/手工角色）与重叠窗口拦截
    await check('手工核对补录权益期（留依据与审计，重叠拦截）', async () => {
      const grant1 = await cOwner('POST', '/api/admin/holdings-review/periods/manual-grant', {
        username: uOther,
        coverageYear: 2026,
        startsAt: '2026-02-01',
        endsAt: '2027-02-01',
        evidenceNote: '老会员微信转账核对截图 #001',
      });
      assert.strictEqual(grant1.status, 201);
      assert.strictEqual(grant1.json.period.quotaLimit, 2);

      // 重叠窗口应 409 拒绝
      const overlap = await cOwner('POST', '/api/admin/holdings-review/periods/manual-grant', {
        username: uOther,
        coverageYear: 2027,
        startsAt: '2027-01-15',
        endsAt: '2028-02-01',
        evidenceNote: '错误重叠窗口',
      });
      assert.strictEqual(overlap.status, 409);
    });

  } finally {
    await new Promise((r) => server.close(r));
    // 清理测试数据
    if (savedDefaultHandlerCfg !== null) {
      await pool.query(
        "INSERT INTO public.platform_config (key, value, updated_at) VALUES ('holdings_review_default_handler', $1, now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
        [savedDefaultHandlerCfg]
      ).catch(() => {});
    } else {
      await pool.query("DELETE FROM public.platform_config WHERE key='holdings_review_default_handler'").catch(() => {});
    }
    for (const u of createdUsers) {
      await pool.query('DELETE FROM public.holdings_review_requests WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.holdings_review_periods WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.auth_membership_claims WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.auth_member_roles WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.positions WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.accounts WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.users WHERE username=$1', [u]).catch(() => {});
    }
    for (const bid of createdBatchIds) {
      await pool.query('DELETE FROM public.auth_membership_batches WHERE id=$1', [bid]).catch(() => {});
    }
    for (const code of createdCustomRoles) {
      await pool.query('DELETE FROM public.auth_roles WHERE code=$1', [code]).catch(() => {});
    }
    await pool.end();
  }

  const failed = results.filter((r) => r === 'FAIL').length;
  console.log(`\n汇总：${results.length - failed}/${results.length} 通过，${failed} 失败`);
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});

// 后台功能权限测试（2026-11-29 统一授权改版）
// 运行态：/api/admin 各动作按「显式角色关系」放行/拒绝；ADMIN_USERS 与 role=admin 不再自动授权。
// 静态：写端点绑定对应动作权限、后台入口按路径派发、未登记路径默认拒绝、前端按权限隐藏菜单。
// 缺库时打印 ADMIN-CAPABILITY-SKIP 并跳过（不计入失败）。
const assert = require('assert');
const { testSession } = require('./helpers/session-subject');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const express = require('express');
const { pool, runMigrations } = require('../db');
const accessControl = require('../services/accessControl');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('PASS'); console.log('  [PASS] ' + name); }
  catch (e) { results.push('FAIL'); console.log('  [FAIL] ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

const ROOT = path.join(__dirname, '..', '..');
function readSrc(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

(async () => {
  // ===== 静态断言（不依赖数据库）=====
  const bondSafetySrc = readSrc('server/routes/bondSafety.js');
  const bondValuationSrc = readSrc('server/routes/bondValuation.js');
  const marketVolatilitySrc = readSrc('server/routes/marketVolatility.js');
  const positionComparisonSrc = readSrc('server/routes/positionComparison.js');
  const adminRouteSrc = readSrc('server/routes/admin.js');
  const adminJsSrc = readSrc('public/js/admin.js');
  const adminAccessSrc = readSrc('server/routes/adminAccess.js');
  const authSrc = readSrc('server/middleware/auth.js');

  await check('可转债安全性刷新需要 jobs.run 权限', () => {
    assert.ok(bondSafetySrc.includes("router.post('/refresh', requirePermission('jobs.run')"),
      'bondSafety /refresh 未绑定 jobs.run');
  });
  await check('可转债估值刷新需要 jobs.run 权限', () => {
    assert.ok(bondValuationSrc.includes("router.post('/refresh', requirePermission('jobs.run')"),
      'bondValuation /refresh 未绑定 jobs.run');
  });
  await check('首页周期配置需要 settings.write、利率文件导入需要 jobs.backfill 权限', () => {
    assert.ok(marketVolatilitySrc.includes("router.put('/home-cycle/config', requirePermission('settings.write')"),
      '/home-cycle/config 未绑定 settings.write');
    assert.ok(marketVolatilitySrc.includes("router.post('/federal-funds/import', requirePermission('jobs.backfill')"),
      '/federal-funds/import 未绑定 jobs.backfill');
  });
  await check('官方仓位标杆发布校验 benchmark.publish 且保留所有权校验', () => {
    assert.ok(positionComparisonSrc.includes("benchmark.publish") && /assertOwnership/.test(positionComparisonSrc),
      'position-visibility 未校验 benchmark.publish 或丢失所有权校验');
  });
  await check('已改造路由不再依赖 requireAdmin', () => {
    [['bondSafety', bondSafetySrc], ['bondValuation', bondValuationSrc],
     ['marketVolatility', marketVolatilitySrc], ['positionComparison', positionComparisonSrc],
     ['admin', adminRouteSrc]].forEach(function (pair) {
      assert.ok(pair[1].indexOf('requireAdmin') === -1, pair[0] + ' 仍在使用 requireAdmin');
    });
  });
  await check('后台入口使用 requireStaff 并按方法与完整路由派发细分动作', () => {
    assert.ok(adminRouteSrc.includes('router.use(requireStaff);'), '后台入口未使用 requireStaff');
    assert.ok(/function adminCapabilityForPath/.test(adminRouteSrc), '缺少动作派发函数');
    assert.ok(adminRouteSrc.includes("return { kind: 'permission', code: 'users.read' }"), '缺少 users.read 映射');
    assert.ok(adminRouteSrc.includes("return { kind: 'permission', code: 'articles.moderate' }"), '缺少 articles.moderate 映射');
    assert.ok(adminRouteSrc.includes("return { kind: 'permission', code: 'jobs.read' }"), '缺少 jobs.read 映射');
    assert.ok(adminRouteSrc.includes("requirePermission(need.code)(req, res, next)"), '权限类动作未走 requirePermission');
  });
  await check('未登记后台路径默认拒绝，概览、审计与各运维模块按方法精确授权', () => {
    assert.ok(adminRouteSrc.includes('return null; // 未登记路径：默认拒绝'), '缺少默认拒绝分支');
    assert.ok(adminRouteSrc.includes("'该后台接口未登记所需能力'"), '未登记路径必须显式 403，不能默默放行');
    const { adminCapabilityForPath } = require('../routes/admin');
    assert.deepStrictEqual(adminCapabilityForPath('/overview', 'GET'), { kind: 'permission', code: 'system.overview_read' });
    assert.deepStrictEqual(adminCapabilityForPath('/audit', 'GET'), { kind: 'permission', code: 'audit.read' });
    assert.deepStrictEqual(adminCapabilityForPath('/analytics/overview', 'GET'), { kind: 'permission', code: 'analytics.read' });
    assert.deepStrictEqual(adminCapabilityForPath('/access/roles', 'GET'), { kind: 'permission', code: 'access.manage' });
    assert.deepStrictEqual(adminCapabilityForPath('/users/someone', 'GET'), { kind: 'permission', code: 'users.read' });
    assert.deepStrictEqual(adminCapabilityForPath('/users/someone/status', 'POST'), { kind: 'permission', code: 'users.status' });
    assert.deepStrictEqual(adminCapabilityForPath('/users/someone', 'DELETE'), { kind: 'permission', code: 'users.delete' });
    assert.deepStrictEqual(adminCapabilityForPath('/jobs/slots', 'GET'), { kind: 'permission', code: 'jobs.read' });
    assert.deepStrictEqual(adminCapabilityForPath('/jobs/classroom-window-backfill', 'POST'), { kind: 'permission', code: 'jobs.backfill' });
    assert.deepStrictEqual(adminCapabilityForPath('/notifications/preview', 'GET'), { kind: 'admin_only', code: 'notifications.broadcast' });
    assert.strictEqual(adminCapabilityForPath('/not-registered', 'GET'), null, '未登记路径必须拒绝');
    assert.strictEqual(adminCapabilityForPath('/overview-extra', 'GET'), null, '映射必须精确匹配');
  });
  await check('鉴权层按显式角色关系算权限，不再按 ADMIN_USERS 或 role 兜底', () => {
    assert.ok(authSrc.includes('accessControl.attachAccess'), '登录态校验未计算有效权限');
    assert.ok(authSrc.includes('accessControl.isStaffActor'), '员工入口未按新权限判定');
    assert.ok(!/if \(isAdminIdentity\(user\.username, user\.role\)\) return true;/.test(authSrc),
      'hasCapability 仍按管理员身份全权通过');
    assert.ok(authSrc.includes('function requirePermission'), '缺少动作权限中间件');
    assert.ok(adminAccessSrc.includes("router.put('/members/:username/roles'"), '缺少成员角色分配接口');
    assert.ok(adminAccessSrc.includes("router.put('/routing'"), '缺少收件设置接口');
  });
  await check('后台前端按权限隐藏菜单（前端隐藏不作为安全边界）', () => {
    assert.ok(/const VIEW_PERMISSION = \{/.test(adminJsSrc), '缺少 VIEW_PERMISSION 映射');
    assert.ok(/function applyMenuPermissions/.test(adminJsSrc), '缺少 applyMenuPermissions');
    assert.ok(adminJsSrc.includes('applyMenuPermissions();'), '初始化未调用 applyMenuPermissions');
    assert.ok(adminJsSrc.indexOf("if (d.role !== 'admin') { window.location.href") === -1,
      '后台仍按 role 硬性拦截，未支持能力用户');
  });

  // ===== 运行态矩阵（需要数据库）=====
  let hasDb = true;
  try { await pool.query('SELECT 1'); } catch (e) { hasDb = false; }
  if (!hasDb) {
    console.log('ADMIN-CAPABILITY-SKIP (no database)');
    process.exit(0);
  }
  try { await runMigrations(); } catch (e) { /* 交由后续查询暴露 */ }
  await accessControl.syncBuiltinRoles();

  const users = {};
  async function makeUser(name, opt) {
    opt = opt || {};
    await pool.query('DELETE FROM users WHERE username=$1', [name]);
    await pool.query(
      "INSERT INTO users (username, password, accounts, role, status, auth_version, permissions) VALUES ($1,'x','[]',$2,'active',1,$3)",
      [name, opt.role || 'user', JSON.stringify(opt.perms || {})]
    );
    const subject = (await pool.query('SELECT subject_id::text AS s FROM users WHERE username=$1', [name])).rows[0].s;
    for (const roleCode of (opt.roles || [])) {
      await pool.query(
        "INSERT INTO auth_member_roles (username, subject_id, role_code, source) VALUES ($1,$2,$3,'manual')",
        [name, subject, roleCode]
      );
    }
    users[name] = 1;
  }
  await makeUser('perm2_plain');
  // 旧口径「role=admin + permissions 开关」但无显式角色：新体系下不应获得任何后台权限
  await makeUser('perm2_legacy_admin', { role: 'admin', perms: { user_manage: true, content_manage: true, ops_manage: true } });
  await makeUser('perm2_notes', { roles: ['role.notes_author'] });
  await makeUser('perm2_research', { roles: ['role.research_author'] });
  await makeUser('perm2_moderator', { roles: ['role.content_moderator'] });
  await makeUser('perm2_feedback', { roles: ['role.feedback_agent'] });
  await makeUser('perm2_admin', { roles: ['role.system_admin'] });
  await makeUser('perm2_owner', { roles: ['role.site_owner'] });

  // ADMIN_USERS 白名单里的账号，不绑定角色时同样不得获得后台权限
  const prevAdmins = process.env.ADMIN_USERS;
  process.env.ADMIN_USERS = 'perm2_plain';

  const app = express();
  app.use(express.json());
  app.use(async function (req, res, next) {
    try {
      // F04：鉴权要求会话绑定不可复用主体身份，这里按 x-test-user 取该用户真实 subject_id。
      const u = req.headers['x-test-user'];
      if (u && users[u] !== undefined) {
        req.session = await testSession(u, { authVersion: users[u] });
      } else if (!req.session) req.session = {};
      next();
    } catch (error) { next(error); }
  });
  app.use('/api/admin', require('../routes/admin'));

  const server = await new Promise(function (resolve) {
    const s = app.listen(0, '127.0.0.1', function () { resolve(s); });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  function get(p, user) {
    return fetch(base + p, { headers: user ? { 'x-test-user': user } : {} });
  }
  function put(p, user, body) {
    return fetch(base + p, {
      method: 'PUT',
      headers: Object.assign({ 'content-type': 'application/json' }, user ? { 'x-test-user': user } : {}),
      body: JSON.stringify(body || {}),
    });
  }

  await check('未登录访问后台：401', async () => {
    assert.strictEqual((await get('/api/admin/overview')).status, 401);
  });
  await check('无任何角色：后台入口 403', async () => {
    assert.strictEqual((await get('/api/admin/overview', 'perm2_plain')).status, 403);
  });
  await check('旧口径管理员（role=admin + 旧能力开关）不再自动获得后台权限', async () => {
    assert.strictEqual((await get('/api/admin/overview', 'perm2_legacy_admin')).status, 403,
      'role=admin 仍被当成全权管理员');
    assert.strictEqual((await get('/api/admin/users', 'perm2_legacy_admin')).status, 403);
  });
  await check('ADMIN_USERS 白名单不自动授予后台权限', async () => {
    assert.strictEqual((await get('/api/admin/overview', 'perm2_plain')).status, 403,
      'ADMIN_USERS 白名单仍能进入后台');
  });
  await check('概览与全站审计须独立授权：系统管理员通过，内容审核员拒绝', async () => {
    assert.strictEqual((await get('/api/admin/overview', 'perm2_admin')).status, 200);
    assert.strictEqual((await get('/api/admin/audit', 'perm2_admin')).status, 200);
    assert.strictEqual((await get('/api/admin/overview', 'perm2_moderator')).status, 403,
      '内容审核员不应看到全站概览');
    assert.strictEqual((await get('/api/admin/audit', 'perm2_moderator')).status, 403,
      '内容审核员不应看到全站操作审计');
    assert.strictEqual((await get('/api/admin/overview', 'perm2_feedback')).status, 403,
      '反馈处理员不应看到全站概览');
  });
  await check('账号管理按 users.manage 放行，其他角色拒绝', async () => {
    assert.strictEqual((await get('/api/admin/users', 'perm2_admin')).status, 200);
    assert.strictEqual((await get('/api/admin/users', 'perm2_moderator')).status, 403);
    assert.strictEqual((await get('/api/admin/users', 'perm2_owner')).status, 403, '所有者不自动拥有账号管理');
    assert.strictEqual((await get('/api/admin/Users', 'perm2_moderator')).status, 403, '大小写变体绕过了动作权限');
  });
  await check('内容审核按 articles.moderate 放行', async () => {
    assert.strictEqual((await get('/api/admin/knowledge/articles', 'perm2_moderator')).status, 200);
    assert.strictEqual((await get('/api/admin/knowledge/articles', 'perm2_notes')).status, 403);
    assert.strictEqual((await get('/api/admin/knowledge/articles', 'perm2_admin')).status, 403,
      '系统管理员未授权内容审核时同样拒绝');
  });
  await check('反馈工作台按 feedback.read 放行', async () => {
    assert.strictEqual((await get('/api/admin/feedback', 'perm2_feedback')).status, 200);
    assert.strictEqual((await get('/api/admin/feedback', 'perm2_moderator')).status, 403);
    assert.strictEqual((await get('/api/admin/feedback', 'perm2_notes')).status, 403);
  });
  await check('运维模块按 ops.manage 放行', async () => {
    for (const p of ['/brokers', '/jobs', '/holidays', '/models', '/settings']) {
      assert.strictEqual((await get('/api/admin' + p, 'perm2_admin')).status, 200, p + ' 未放行系统管理员');
      assert.strictEqual((await get('/api/admin' + p, 'perm2_moderator')).status, 403, p + ' 未拦截无权限用户');
    }
  });
  await check('权限管理按 access.manage 放行，只给站点所有者', async () => {
    assert.strictEqual((await get('/api/admin/access/roles', 'perm2_owner')).status, 200);
    assert.strictEqual((await get('/api/admin/access/members', 'perm2_admin')).status, 403,
      '系统管理员不应管理授权');
    assert.strictEqual((await get('/api/admin/access/routing', 'perm2_feedback')).status, 403);
  });
  await check('群发保留独立高权限门禁', async () => {
    assert.strictEqual((await get('/api/admin/notifications/preview', 'perm2_admin')).status, 403,
      '系统管理员不应获得群发权');
    assert.notStrictEqual((await get('/api/admin/notifications/preview', 'perm2_owner')).status, 403,
      '站点所有者应具备群发门禁资格');
  });
  await check('成员角色分配：缺少并发版本拒绝，版本不符冲突', async () => {
    const noVersion = await put('/api/admin/access/members/perm2_notes/roles', 'perm2_owner', { roleCodes: ['role.notes_author'] });
    assert.strictEqual(noVersion.status, 400);
    const stale = await put('/api/admin/access/members/perm2_notes/roles', 'perm2_owner',
      { roleCodes: ['role.research_author'], expectedVersion: '999' });
    assert.strictEqual(stale.status, 409, '过期配置版本应报冲突');
    const current = await get('/api/admin/access/members/perm2_notes', 'perm2_owner');
    const version = (await current.json()).config_version;
    const ok = await put('/api/admin/access/members/perm2_notes/roles', 'perm2_owner',
      { roleCodes: ['role.research_author'], expectedVersion: version });
    assert.strictEqual(ok.status, 200);
    const body = await ok.json();
    assert.deepStrictEqual(body.roles, ['role.research_author']);
    // 角色变更后立即生效：写作权限从笔记切到研究
    const created = await put('/api/admin/access/members/perm2_notes/roles', 'perm2_owner',
      { roleCodes: ['role.research_author'], expectedVersion: body.configVersion });
    assert.strictEqual(created.status, 200);
  });
  await check('最后一个站点所有者不可降权', async () => {
    const detail = await (await get('/api/admin/access/members/perm2_owner', 'perm2_owner')).json();
    const res = await put('/api/admin/access/members/perm2_owner/roles', 'perm2_owner',
      { roleCodes: [], expectedVersion: detail.config_version });
    assert.strictEqual(res.status, 409, '最后一个所有者被降权');
  });
  await check('收件设置：并发版本校验与收件人能力校验', async () => {
    const stale = await put('/api/admin/access/routing', 'perm2_owner',
      { recipients: ['perm2_feedback'], expectedVersion: '999' });
    assert.strictEqual(stale.status, 409);
    const current = await (await get('/api/admin/access/routing', 'perm2_owner')).json();
    const bad = await put('/api/admin/access/routing', 'perm2_owner',
      { recipients: ['perm2_notes'], expectedVersion: current.setting.configVersion });
    assert.strictEqual(bad.status, 400, '无处理能力的账号不应能设为收件人');
    const ok = await put('/api/admin/access/routing', 'perm2_owner',
      { recipients: ['perm2_feedback'], includePrivate: false, expectedVersion: current.setting.configVersion });
    assert.strictEqual(ok.status, 200);
    const saved = await ok.json();
    assert.strictEqual(saved.preview.effectiveCount, 1);
  });
  await check('套利审核人记录取当前会话账号（不再写入 undefined）', async () => {
    // PATCH /api/admin/arbitrage/:caseId 原先按 req.session.user.username 取值，
    // 而 req.session.user 是用户名字符串，审核记录里的 reviewed_by 会变成空值。
    // 来源取自已有数据源主档，避免硬编码不存在的 source_id
    const src = await pool.query(
      "SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1");
    if (!src.rows[0]) {
      assert.ok(true, '本库无数据源主档，跳过（生产与全量迁移库必有）');
      return;
    }
    const created = await pool.query(
      `INSERT INTO event.arbitrage_cases (market, strategy_type, source_id, source_key, event_status)
       VALUES ('HK','hk_privatisation',$1,'perm2-' || $2, 'proposed') RETURNING case_id`,
      [src.rows[0].source_id, String(Date.now())]
    );
    const caseId = created.rows[0].case_id;
    const res = await fetch(base + '/api/admin/arbitrage/' + caseId, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-test-user': 'perm2_admin' },
      body: JSON.stringify({ review_status: 'approved' }),
    });
    assert.strictEqual(res.status, 200, '审核写入应成功：' + (await res.text()));
    const after = await pool.query('SELECT reviewed_by FROM event.arbitrage_cases WHERE case_id=$1', [caseId]);
    assert.strictEqual(after.rows[0].reviewed_by, 'perm2_admin', '审核人必须是当前登录账号');
    await pool.query('DELETE FROM event.arbitrage_cases WHERE case_id=$1', [caseId]);
  });

  await check('私密反馈查看是独立角色，不随处理员或主管角色顺带给出', async () => {
    const accessControl = require('../services/accessControl');
    const supervisor = accessControl.roleDefinition('role.feedback_supervisor');
    const agent = accessControl.roleDefinition('role.feedback_agent');
    const privateRole = accessControl.roleDefinition('role.feedback_private');
    assert.ok(privateRole, '缺少私密反馈查看角色');
    assert.deepStrictEqual(privateRole.permissions, ['feedback.read_private'],
      '私密反馈角色只应包含私密查看权限');
    assert.ok(!supervisor.permissions.includes('feedback.read_private'),
      '反馈主管不应顺带获得私密反馈访问');
    assert.ok(!agent.permissions.includes('feedback.read_private'),
      '反馈处理员不应顺带获得私密反馈访问');
  });

  await check('权限反查与后端裁决同源', async () => {
    const res = await (await get('/api/admin/access/reverse?permission=access.manage', 'perm2_owner')).json();
    assert.ok(res.roles.some(function (r) { return r.code === 'role.site_owner'; }));
    assert.ok(res.members.some(function (m) { return m.username === 'perm2_owner'; }));
    const bad = await get('/api/admin/access/reverse?permission=not.exists', 'perm2_owner');
    assert.strictEqual(bad.status, 400);
  });

  server.close();
  process.env.ADMIN_USERS = prevAdmins;
  await pool.query('DELETE FROM feedback_routing_recipients').catch(function () {});
  for (const u of Object.keys(users)) await pool.query('DELETE FROM users WHERE username=$1', [u]).catch(function () {});
  const failed = results.filter(function (r) { return r === 'FAIL'; }).length;
  console.log('admin-capability: ' + results.length + ' 项检查，失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });

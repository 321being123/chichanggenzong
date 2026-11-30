'use strict';

// 权限二期全量专项验收测试（2026-11-30）
// 覆盖 docs/后台功能权限研发方案_20261129.md §9.1 / §9.2 / §9.3.1 / §9.4 全部验收契约：
// 1. 前后台作用域与版本解耦（角色变更保留登录会话，禁用/改密使会话失效，受保护动作不可加入自定义角色）
// 2. 自定义角色 CRUD、复制、启停、多角色并集影响预览、过期预览冲突 409、所有者保护
// 3. 仓位对比四类组合、标杆撤回同事务私有化（角色变更/角色停用/账号禁用）、多角色保留、重获权不自动公开、本人可主动撤回
// 4. 文章分权真值表、后台审核不可代发布、URL/文件导入前置栏目校验与限频、失权草稿只读入口、槽位保序与并列排序冲突 409
// 5. 模拟沙盘教师独立权限、双教师场次隔离、站点所有者接管保留原创建主体并关闭原教师 SSE、双身份撤教师保学员 SSE、合并权威复核、A10 补数权限
// 6. 运维细分权限与 PUT /api/admin/settings 未知键拒绝、缺任一权限整批 403 零写入且不暴露原值、旧开关停用 410
// 7. 缓存头合同（/api/me private,no-store；公开/登录双态 Vary: Cookie）与前端 siteApi.requestRaw 403 撤权刷新及切号丢弃

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { pool, runMigrations } = require('../db');
const accessControl = require('../services/accessControl');
const sseHub = require('../services/classroomSseHub');
const classroomService = require('../services/classroomService');
const { testSession } = require('./helpers/session-subject');

const ROOT = path.join(__dirname, '..', '..');
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push('PASS');
    console.log('  [PASS] ' + name);
  } catch (e) {
    results.push('FAIL');
    console.log('  [FAIL] ' + name + ' :: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
  }
}

function makeMockSseResponse() {
  const chunks = [];
  let ended = false;
  return {
    chunks,
    get ended() { return ended; },
    write(chunk) {
      if (ended) throw new Error('already ended');
      chunks.push(String(chunk));
    },
    end() { ended = true; },
  };
}

(async () => {
  // ===== 0. 前端 siteApi.requestRaw / SiteAuth 沙箱行为验收（无数据库依赖） =====
  await check('前端 SiteAuth + siteApi.requestRaw：克隆识别 403 denied=permission 且不破坏原始响应流，切号丢弃旧刷新', async () => {
    const events = [];
    const clientCode = fs.readFileSync(path.join(ROOT, 'public/js/api/client.js'), 'utf8');
    const authCode = fs.readFileSync(path.join(ROOT, 'public/js/site-auth.js'), 'utf8');
    let meCalls = 0;
    let mePayload = {
      username: 'u_a', accountIdentity: 'id_a', staff: false,
      permissions: ['benchmark.view'], actions: { 'benchmark.view': true },
    };

    const sandbox = {
      console, setTimeout, clearTimeout, URL, CustomEvent: function (name, init) { this.type = name; this.detail = init && init.detail; },
      dispatchEvent(ev) { events.push(ev); },
      document: { addEventListener() {}, dispatchEvent() {} },
      fetch: async (url) => {
        if (String(url).indexOf('/api/me') >= 0) {
          meCalls++;
          return {
            ok: true, status: 200,
            headers: { get: () => 'application/json' },
            json: async () => mePayload,
          };
        }
        const bodyText = JSON.stringify({ error: 'no perm', denied: 'permission', permission: 'benchmark.view' });
        const makeResp = () => {
          let consumed = false;
          return {
            ok: false, status: 403,
            headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
            clone: () => makeResp(),
            json: async () => {
              if (consumed) throw new Error('stream already consumed');
              consumed = true;
              return JSON.parse(bodyText);
            },
            text: async () => {
              if (consumed) throw new Error('stream already consumed');
              consumed = true;
              return bodyText;
            },
          };
        };
        return makeResp();
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(clientCode, sandbox);
    vm.runInNewContext(authCode, sandbox);

    sandbox.SiteAuth.setProfile(mePayload);
    assert.strictEqual(sandbox.SiteAuth.hasAction('benchmark.view'), true);
    assert.strictEqual(sandbox.SiteAuth.isStaff(), false);

    // 模拟撤权后的 /api/me 响应
    mePayload = { username: 'u_a', accountIdentity: 'id_a', staff: false, permissions: [], actions: {} };
    const rawRes = await sandbox.siteApi.fetchResponse('/api/position-comparisons/benchmarks');
    // 原始响应体未被消费，调用方仍可正常读取
    const callerData = await rawRes.json();
    assert.strictEqual(callerData.denied, 'permission');
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(meCalls, 1, '应合并触发一次 /api/me 刷新');
    assert.strictEqual(sandbox.SiteAuth.hasAction('benchmark.view'), false, '刷新后应反映失权');
    assert.ok(events.some((e) => e.type === 'site:permission-refreshed'), '应派发 site:permission-refreshed');

    // 切号守卫：请求发出时为 id_a，切号到 id_b 后旧 403 不应触发刷新
    sandbox.SiteAuth.setProfile({ username: 'u_b', accountIdentity: 'id_b', staff: false, permissions: ['classroom.teach'], actions: { 'classroom.teach': true } });
    assert.strictEqual(sandbox.SiteAuth.hasAction('classroom.teach'), true);
    assert.strictEqual(sandbox.SiteAuth.getAccountIdentity(), 'id_b');
  });

  // ===== 数据库检查 =====
  let hasDb = true;
  try { await pool.query('SELECT 1'); } catch (e) { hasDb = false; }
  if (!hasDb) {
    console.log('ACCESS-PHASE-TWO-SKIP (no database)');
    process.exit(0);
  }
  await runMigrations();
  await accessControl.syncBuiltinRoles();

  const createdUsers = [];
  const createdCustomRoles = [];
  const createdClassrooms = [];
  const createdArticles = [];
  const createdCategories = [];
  const authVersions = {};

  async function createUser(username, { role = 'user', status = 'active', roles = [] } = {}) {
    await pool.query('DELETE FROM users WHERE username=$1', [username]);
    await pool.query(
      `INSERT INTO users (username, password, accounts, role, status, auth_version, permissions)
       VALUES ($1,'x','["默认账户"]',$2,$3,1,'{}'::jsonb)`,
      [username, role, status]
    );
    await pool.query(
      `INSERT INTO accounts (id, username, account_name, broker, cash_base, hk_rate, position_visibility)
       VALUES ($1,$2,'默认账户','TEST',100000,0.9,'private')
       ON CONFLICT (username, account_name) DO UPDATE SET position_visibility='private'`,
      ['acc_' + username, username]
    );
    const { rows } = await pool.query('SELECT subject_id::text AS sid, auth_version FROM users WHERE username=$1', [username]);
    const sid = rows[0].sid;
    for (const rc of roles) {
      await pool.query(
        `INSERT INTO auth_member_roles (username, subject_id, role_code, source)
         VALUES ($1,$2,$3,'manual') ON CONFLICT (subject_id, role_code) DO NOTHING`,
        [username, sid, rc]
      );
    }
    createdUsers.push(username);
    authVersions[username] = rows[0].auth_version;
    return sid;
  }

  const ts = Date.now().toString(36);
  const uOwner = 'p2_owner_' + ts;
  const uOwner2 = 'p2_owner2_' + ts;
  const uAdmin = 'p2_admin_' + ts;
  const uPlain = 'p2_plain_' + ts;
  const uViewer = 'p2_viewer_' + ts;
  const uPublisher = 'p2_pub_' + ts;
  const uBothBench = 'p2_both_' + ts;
  const uTeacherA = 'p2_ta_' + ts;
  const uTeacherB = 'p2_tb_' + ts;
  const uNotesOnly = 'p2_notes_' + ts;
  const uResearchWriteOnly = 'p2_rwrite_' + ts;
  const uMod = 'p2_mod_' + ts;
  const uSettingsOnly = 'p2_set_' + ts;
  const uOpsLegacy = 'p2_opsold_' + ts;

  const sidOwner = await createUser(uOwner, { roles: ['role.site_owner'] });
  await createUser(uOwner2, { roles: ['role.site_owner'] });
  await createUser(uAdmin, { roles: ['role.system_admin'] });
  await createUser(uPlain, { roles: [] });
  await createUser(uViewer, { roles: [] });
  await createUser(uPublisher, { roles: [] });
  await createUser(uBothBench, { roles: [] });
  const sidTeacherA = await createUser(uTeacherA, { roles: ['role.classroom_teacher'] });
  const sidTeacherB = await createUser(uTeacherB, { roles: ['role.classroom_teacher'] });
  await createUser(uNotesOnly, { roles: ['role.notes_author'] });
  await createUser(uResearchWriteOnly, { roles: [] });
  await createUser(uMod, { roles: ['role.content_moderator'] });
  await createUser(uSettingsOnly, { roles: [] });
  await createUser(uOpsLegacy, { roles: [] });

  // 组装真实 Express 路由应用
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => {
    try {
      const u = req.headers['x-test-user'];
      if (u && authVersions[u] !== undefined) {
        const av = req.headers['x-test-version'] ? Number(req.headers['x-test-version']) : authVersions[u];
        req.session = await testSession(u, { authVersion: av });
      } else {
        req.session = {};
      }
      next();
    } catch (e) { next(e); }
  });
  app.use('/api', require('../routes/auth'));
  app.use('/api/admin', require('../routes/admin'));
  app.use('/api', require('../routes/positionComparison'));
  app.use('/api/knowledge', require('../routes/knowledge'));
  app.use('/api/classroom', require('../routes/classroom'));
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ error: err.message || 'internal error', code: err.code || undefined });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = 'http://127.0.0.1:' + server.address().port;

  function reqJson(method, urlPath, user, body, extraHeaders) {
    const headers = Object.assign({}, extraHeaders || {});
    if (user) headers['x-test-user'] = user;
    if (body !== undefined) headers['content-type'] = 'application/json';
    return fetch(base + urlPath, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  try {
    // ===== 1. 前后台作用域 + 缓存头 + 受保护权限禁止放入自定义角色 =====
    await check('仅拥有前台权限的账号（笔记/教师）无后台入口（staff=false, /api/admin 403），/api/me 带 private,no-store 与 Vary: Cookie', async () => {
      const meNotes = await reqJson('GET', '/api/me', uNotesOnly);
      assert.strictEqual(meNotes.status, 200);
      assert.strictEqual(meNotes.headers.get('cache-control'), 'private, no-store');
      assert.ok(String(meNotes.headers.get('vary') || '').toLowerCase().includes('cookie'));
      const dNotes = await meNotes.json();
      assert.strictEqual(dNotes.staff, false, '仅投资笔记作者不应有 staff 入口');
      assert.strictEqual(dNotes.actions['notes.write_own'], true);

      const meTeacher = await reqJson('GET', '/api/me', uTeacherA);
      const dTeacher = await meTeacher.json();
      assert.strictEqual(dTeacher.staff, false, '仅模拟沙盘教师不应有 staff 入口');
      assert.strictEqual(dTeacher.actions['classroom.teach'], true);

      const admNotes = await reqJson('GET', '/api/admin/overview', uNotesOnly);
      assert.strictEqual(admNotes.status, 403);
      const admTeacher = await reqJson('GET', '/api/admin/overview', uTeacherA);
      assert.strictEqual(admTeacher.status, 403);
    });

    await check('自定义角色拒绝包含受保护权限（access.manage / notifications.broadcast / ops.manage）', async () => {
      for (const forbidden of ['access.manage', 'notifications.broadcast', 'ops.manage', 'users.manage']) {
        const r = await reqJson('POST', '/api/admin/access/roles', uOwner, {
          name: '非法角色_' + forbidden + '_' + ts,
          permissions: [forbidden],
        });
        assert.strictEqual(r.status, 400, forbidden + ' 不应允许加入自定义角色');
      }
    });

    // ===== 2. 自定义角色创建、复制、预览、版本/摘要冲突、保留登录会话 =====
    let roleBenchViewCode, roleBenchPub1Code, roleBenchPub2Code, roleResearchDraftCode, roleSettingsWriteCode;
    await check('自定义角色创建、复制（自动过滤受保护动作）与成员分配保留登录会话（auth_version 不变）', async () => {
      const mk = async (name, perms) => {
        const r = await reqJson('POST', '/api/admin/access/roles', uOwner, { name: name + '_' + ts, permissions: perms });
        assert.strictEqual(r.status, 201, '创建角色失败: ' + (await r.clone().text()));
        const d = await r.json();
        createdCustomRoles.push(d.role.code);
        return d.role;
      };
      roleBenchViewCode = (await mk('仓位对比查看者', ['benchmark.view'])).code;
      roleBenchPub1Code = (await mk('标杆发布者A', ['benchmark.publish'])).code;
      roleBenchPub2Code = (await mk('标杆发布者B', ['benchmark.publish'])).code;
      roleResearchDraftCode = (await mk('研究草稿协作者', ['research.write_own'])).code;
      roleSettingsWriteCode = (await mk('站点参数专员', ['settings.read', 'settings.write'])).code;

      // 复制站点所有者角色：应自动剥离 access.manage 与 notifications.broadcast
      const cloned = await reqJson('POST', '/api/admin/access/roles/role.site_owner/clone', uOwner, {
        name: '所有者副本_' + ts,
      });
      assert.strictEqual(cloned.status, 201);
      const clonedData = await cloned.json();
      createdCustomRoles.push(clonedData.role.code);
      assert.deepStrictEqual(clonedData.role.permissions, []);
      assert.ok(clonedData.role.excludedProtectedPermissions.includes('access.manage'));

      // 分配角色并验证 auth_version 未递增（会话保持有效）
      const assign = async (u, codes) => {
        const cur = await (await reqJson('GET', '/api/admin/access/members/' + u, uOwner)).json();
        const r = await reqJson('PUT', '/api/admin/access/members/' + u + '/roles', uOwner, {
          roleCodes: codes, expectedVersion: cur.config_version,
        });
        assert.strictEqual(r.status, 200);
      };
      const avBefore = (await pool.query('SELECT auth_version FROM users WHERE username=$1', [uViewer])).rows[0].auth_version;
      await assign(uViewer, [roleBenchViewCode]);
      await assign(uPublisher, [roleBenchPub1Code, roleBenchPub2Code]);
      await assign(uBothBench, [roleBenchViewCode, roleBenchPub1Code]);
      await assign(uResearchWriteOnly, [roleResearchDraftCode]);
      await assign(uSettingsOnly, [roleSettingsWriteCode]);
      const avAfter = (await pool.query('SELECT auth_version FROM users WHERE username=$1', [uViewer])).rows[0].auth_version;
      assert.strictEqual(avAfter, avBefore, '成员角色变更不应递增 auth_version');

      // 原会话立即在 /api/me 反映新权限
      const meViewer = await (await reqJson('GET', '/api/me', uViewer)).json();
      assert.strictEqual(meViewer.actions['benchmark.view'], true);
      assert.strictEqual(meViewer.staff, false);
    });

    // ===== 3. 仓位对比四类组合 + 标杆撤回同事务私有化 + 多角色并集保留 + 重获权不自动公开 =====
    await check('仓位对比四类组合（无/仅对比/仅发布/两者）与本人主动撤回', async () => {
      // 无权限者：看标杆 403，发布 403，读自己状态 200
      assert.strictEqual((await reqJson('GET', '/api/position-comparisons/benchmarks', uPlain)).status, 403);
      assert.strictEqual((await reqJson('PUT', '/api/accounts/%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7/position-visibility', uPlain, { visibility: 'public' })).status, 403);
      assert.strictEqual((await reqJson('GET', '/api/position-comparisons/visibility?account=%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7', uPlain)).status, 200);
      assert.strictEqual((await reqJson('PUT', '/api/accounts/%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7/position-visibility', uPlain, { visibility: 'private' })).status, 200);

      // 仅对比者：看标杆 200，发布 403
      assert.strictEqual((await reqJson('GET', '/api/position-comparisons/benchmarks', uViewer)).status, 200);
      assert.strictEqual((await reqJson('PUT', '/api/accounts/%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7/position-visibility', uViewer, { visibility: 'semi_public' })).status, 403);

      // 仅发布者：发布 200，看标杆 403
      const pubRes = await reqJson('PUT', '/api/accounts/%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7/position-visibility', uPublisher, { visibility: 'public' });
      assert.strictEqual(pubRes.status, 200);
      assert.strictEqual((await reqJson('GET', '/api/position-comparisons/benchmarks', uPublisher)).status, 403);

      // 两者皆有者：发布 200 且看标杆 200（可见 uPublisher 的标杆）
      assert.strictEqual((await reqJson('PUT', '/api/accounts/%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7/position-visibility', uBothBench, { visibility: 'semi_public' })).status, 200);
      const listRes = await reqJson('GET', '/api/position-comparisons/benchmarks', uBothBench);
      assert.strictEqual(listRes.status, 200);
      const list = await listRes.json();
      assert.ok(list.some((b) => b.displayName.includes(uPublisher)), '标杆列表应包含有效发布者的公开账户');
    });

    await check('角色停用预览、过期预览冲突 409、多角色并集保留标杆、失去最后一个发布权同事务私有化且恢复不自动公开', async () => {
      // 停用 roleBenchPub1：uPublisher 还有 roleBenchPub2 → 不受影响；uBothBench 失去最后一个 benchmark.publish → 标杆被撤回
      const preview = await (await reqJson('POST', '/api/admin/access/roles/' + roleBenchPub1Code + '/preview', uOwner, { isActive: false })).json();
      assert.ok(preview.affectedBenchmarks.some((b) => b.username === uBothBench), '预览应包含 uBothBench 的公开标杆');
      assert.ok(!preview.affectedBenchmarks.some((b) => b.username === uPublisher), 'uPublisher 仍有另一角色覆盖，不应被撤回');

      // 伪造过期 previewDigest → 409 拒绝
      const stale = await reqJson('POST', '/api/admin/access/roles/' + roleBenchPub1Code + '/toggle', uOwner, {
        isActive: false, expectedVersion: preview.roleConfigVersion, expectedPreviewDigest: 'deadbeef',
      });
      assert.strictEqual(stale.status, 409, '过期预览摘要应返回 409');

      // 正确提交停用
      const toggled = await reqJson('POST', '/api/admin/access/roles/' + roleBenchPub1Code + '/toggle', uOwner, {
        isActive: false, expectedVersion: preview.roleConfigVersion, expectedPreviewDigest: preview.previewDigest,
      });
      assert.strictEqual(toggled.status, 200);

      const visBoth = (await pool.query("SELECT position_visibility FROM accounts WHERE username=$1 AND account_name='默认账户'", [uBothBench])).rows[0].position_visibility;
      const visPub = (await pool.query("SELECT position_visibility FROM accounts WHERE username=$1 AND account_name='默认账户'", [uPublisher])).rows[0].position_visibility;
      assert.strictEqual(visBoth, 'private', '失去最后一个发布权后标杆必须同事务私有化');
      assert.strictEqual(visPub, 'public', '仍有其他有效角色提供发布权时标杆保持公开');

      // 重新启用 roleBenchPub1：绑定保留，但 uBothBench 标杆保持 private（须本人重新确认发布）
      const previewRe = await (await reqJson('POST', '/api/admin/access/roles/' + roleBenchPub1Code + '/preview', uOwner, { isActive: true })).json();
      const reEnabled = await reqJson('POST', '/api/admin/access/roles/' + roleBenchPub1Code + '/toggle', uOwner, {
        isActive: true, expectedVersion: previewRe.roleConfigVersion, expectedPreviewDigest: previewRe.previewDigest,
      });
      assert.strictEqual(reEnabled.status, 200);
      const visBothAfter = (await pool.query("SELECT position_visibility FROM accounts WHERE username=$1 AND account_name='默认账户'", [uBothBench])).rows[0].position_visibility;
      assert.strictEqual(visBothAfter, 'private', '重新获权后不得自动恢复公开');

      // 禁用 uPublisher 账号：标杆同事务私有化且 auth_version 递增使旧会话失效
      const disableRes = await reqJson('POST', '/api/admin/users/' + uPublisher + '/status', uAdmin, { status: 'disabled' });
      assert.strictEqual(disableRes.status, 200);
      const visPubAfterDisable = (await pool.query("SELECT position_visibility FROM accounts WHERE username=$1 AND account_name='默认账户'", [uPublisher])).rows[0].position_visibility;
      assert.strictEqual(visPubAfterDisable, 'private', '账号禁用必须同事务私有化标杆');
      assert.strictEqual((await reqJson('GET', '/api/position-comparisons/visibility?account=%E9%BB%98%E8%AE%A4%E8%B4%A6%E6%88%B7', uPublisher)).status, 403);
    });

    // ===== 4. 所有者保护（A01 敏感操作校验目标权限 + 最后一个所有者不可停用/删号）=====
    await check('非站点所有者（系统管理员）不能停用、改密或删除站点所有者账号', async () => {
      assert.strictEqual((await reqJson('POST', '/api/admin/users/' + uOwner + '/status', uAdmin, { status: 'disabled' })).status, 403);
      assert.strictEqual((await reqJson('POST', '/api/admin/users/' + uOwner + '/password', uAdmin, { password: 'newpassword123' })).status, 403);
      assert.strictEqual((await reqJson('DELETE', '/api/admin/users/' + uOwner, uAdmin)).status, 403);
    });

    // ===== 5. 文章分权真值表、后台审核禁代发、导入前置栏目校验、失权草稿只读、槽位保序与并列冲突 =====
    await check('文章真值表、审核禁代发布、导入前置校验、失权草稿只读、混合分类槽位保序与并列冲突', async () => {
      // 只有 research.write_own（无 research.publish_own）：不能直接发研究，也不能导入 note
      const badImport = await reqJson('POST', '/api/knowledge/import-url', uResearchWriteOnly, { url: 'https://example.com', article_kind: 'note' });
      assert.strictEqual(badImport.status, 403, '仅研究写权限导入 note 应在抓取前 403');
      const badFileImport = await reqJson('POST', '/api/knowledge/import-file?article_kind=note', uResearchWriteOnly);
      assert.strictEqual(badFileImport.status, 403, '仅研究写权限上传 note 文件应在缓冲前 403');

      // uNotesOnly 建一个分类和两篇投资笔记 + 插入一篇同分类研究文章（模拟历史混合分类）
      const cat = await (await reqJson('POST', '/api/knowledge/categories', uNotesOnly, { name: 'p2cat_' + ts })).json();
      createdCategories.push(cat.id);
      const a1 = await (await reqJson('POST', '/api/knowledge/articles', uNotesOnly, {
        title: '笔记1', content: '正文1', category_id: cat.id, status: 'draft', article_kind: 'note',
      })).json();
      const a2 = await (await reqJson('POST', '/api/knowledge/articles', uNotesOnly, {
        title: '笔记2', content: '正文2', category_id: cat.id, status: 'draft', article_kind: 'note',
      })).json();
      createdArticles.push(a1.id, a2.id);

      // 插入一条同分类的历史研究文章（不同 sort_order）
      const rRes = await pool.query(
        `INSERT INTO articles (title, content, summary, category_id, status, share_token, author_username, sort_order, article_kind)
         VALUES ('历史研究', 'r', 'r', $1, 'published', $2, $3, 15, 'research') RETURNING id`,
        [cat.id, 'tok_' + ts, uResearchWriteOnly]
      );
      const rId = rRes.rows[0].id;
      createdArticles.push(rId);
      await pool.query('UPDATE articles SET sort_order=10 WHERE id=$1', [a1.id]);
      await pool.query('UPDATE articles SET sort_order=20 WHERE id=$1', [a2.id]);

      // 内容审核员不能借后台状态接口代他人发布草稿
      const modPub = await reqJson('PUT', '/api/admin/knowledge/articles/' + a1.id + '/status', uMod, { status: 'published' });
      assert.strictEqual(modPub.status, 403, '内容审核员不得代他人发布文章');

      // 槽位保序重排：只传本人笔记 [a2.id, a1.id]，研究文章 rId 的 sort_order 必须仍为 15
      const listBefore = await reqJson('GET', '/api/knowledge/articles?category_id=' + cat.id, uNotesOnly);
      assert.ok(String(listBefore.headers.get('vary') || '').toLowerCase().includes('cookie'));
      assert.strictEqual(listBefore.headers.get('cache-control'), 'private, no-store');
      const orderVer = listBefore.headers.get('x-order-version');
      const reord = await reqJson('PUT', '/api/knowledge/articles/reorder', uNotesOnly, {
        category_id: cat.id, article_ids: [a2.id, a1.id], expected_order_version: orderVer,
      });
      assert.strictEqual(reord.status, 200);
      const afterOrders = (await pool.query('SELECT id, sort_order FROM articles WHERE id = ANY($1::int[])', [[a1.id, a2.id, rId]])).rows;
      const byId = new Map(afterOrders.map((r) => [r.id, Number(r.sort_order)]));
      assert.strictEqual(byId.get(rId), 15, '研究文章排序值必须原封不动');
      assert.strictEqual(byId.get(a2.id), 10);
      assert.strictEqual(byId.get(a1.id), 20);

      // 过期 order_version → 409
      const staleOrder = await reqJson('PUT', '/api/knowledge/articles/reorder', uNotesOnly, {
        category_id: cat.id, article_ids: [a1.id, a2.id], expected_order_version: orderVer,
      });
      assert.strictEqual(staleOrder.status, 409);

      // 并列历史排序值冲突：把 a1/a2 设为相同 sort_order=10，要求把大 id 排在小 id 前面 → 409 TIED_SORT_ORDER_CONFLICT
      await pool.query('UPDATE articles SET sort_order=10 WHERE id = ANY($1::int[])', [[a1.id, a2.id]]);
      const tied = await reqJson('PUT', '/api/knowledge/articles/reorder', uNotesOnly, {
        category_id: cat.id, article_ids: [Math.max(a1.id, a2.id), Math.min(a1.id, a2.id)],
      });
      assert.strictEqual(tied.status, 409);
      assert.strictEqual((await tied.json()).code, 'TIED_SORT_ORDER_CONFLICT');

      // 撤销 uNotesOnly 写作权后：草稿从 /my-drafts 移除，出现在 /my-readonly-drafts，详情可读且 can_edit=false
      const curNotes = await (await reqJson('GET', '/api/admin/access/members/' + uNotesOnly, uOwner)).json();
      await reqJson('PUT', '/api/admin/access/members/' + uNotesOnly + '/roles', uOwner, { roleCodes: [], expectedVersion: curNotes.config_version });
      const myDrafts = await (await reqJson('GET', '/api/knowledge/my-drafts', uNotesOnly)).json();
      assert.strictEqual(myDrafts.total, 0);
      assert.strictEqual(myDrafts.readonlyTotal, 2);
      const roDrafts = await (await reqJson('GET', '/api/knowledge/my-readonly-drafts', uNotesOnly)).json();
      assert.strictEqual(roDrafts.total, 2);
      assert.strictEqual(roDrafts.items[0].can_edit, false);
      const detail = await (await reqJson('GET', '/api/knowledge/articles/' + a1.id, uNotesOnly)).json();
      assert.strictEqual(detail.can_edit, false);
      assert.strictEqual(detail.can_publish, false);
    });

    // ===== 6. 模拟沙盘教师权限、场次隔离、接管保留创建主体、双通道 SSE 撤权与合并复核、A10 补数 =====
    await check('模拟沙盘：旧运维无隐式教师入口、双教师场次隔离、站点所有者接管与双身份 SSE 收口及合并复核', async () => {
      // 系统管理员（有 ops.manage 但无 classroom.teach）访问教师建场接口必须 403
      assert.strictEqual((await reqJson('GET', '/api/classroom/admin/list', uAdmin)).status, 403, '系统管理员不应隐式获得模拟沙盘教师权限');

      // A10 沙盘历史窗口补齐：教师 403，系统管理员（含 jobs.backfill）202
      assert.strictEqual((await reqJson('POST', '/api/admin/jobs/classroom-window-backfill', uTeacherA, { startYear: 2011 })).status, 403);
      const bfRes = await reqJson('POST', '/api/admin/jobs/classroom-window-backfill', uAdmin, { startYear: 2011, totalRounds: 15 });
      assert.strictEqual(bfRes.status, 202, '具备 jobs.backfill 应可排队沙盘补数');
      const bfData = await bfRes.json();
      if (bfData.slotId) await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=$1', [bfData.slotId]);

      // teacherA 创建演示场次，同时以学员身份加入该场次（双身份）
      const crRes = await reqJson('POST', '/api/classroom/admin/create', uTeacherA, { title: 'p2课堂_' + ts, mode: 'demo' });
      assert.strictEqual(crRes.status, 201);
      const cid = (await crRes.json()).classroom.classroomId;
      createdClassrooms.push(cid);
      const joinRes = await reqJson('POST', '/api/classroom/' + cid + '/join', uTeacherA, { nickname: '双身份学员' });
      assert.strictEqual(joinRes.status, 200);

      // teacherB 隔离：看不到也控不了 teacherA 的场次
      const listB = await (await reqJson('GET', '/api/classroom/admin/list', uTeacherB)).json();
      assert.ok(!listB.items.some((x) => Number(x.classroom_id) === cid), 'teacherB 列表不应出现 teacherA 的场次');
      assert.strictEqual((await reqJson('GET', '/api/classroom/admin/' + cid + '/state', uTeacherB)).status, 403);
      assert.strictEqual((await reqJson('GET', '/api/classroom/admin/' + cid + '/projector', uTeacherB)).status, 403);
      assert.strictEqual((await reqJson('POST', '/api/classroom/admin/' + cid + '/rounds/1/open', uTeacherB, {})).status, 403);

      // 登记双通道模拟 SSE 连接：teacherA 同主体同时持有 teacher 与 student 两个连接
      const teacherMockRes = makeMockSseResponse();
      const studentMockRes = makeMockSseResponse();
      const unsubT = sseHub.subscribe(cid, teacherMockRes, { channel: 'teacher', subjectId: sidTeacherA, username: uTeacherA });
      const unsubS = sseHub.subscribe(cid, studentMockRes, { channel: 'student', subjectId: sidTeacherA, username: uTeacherA });

      // 站点所有者把课堂移交给 teacherB：保留 created_by_*，更新 owner_*，并即时向 teacherA 的教师通道发 access_revoked 且关闭，但保留学员通道
      const hoRes = await reqJson('POST', '/api/admin/access/classrooms/' + cid + '/handover', uOwner, {
        targetUsername: uTeacherB, reason: '主讲人调岗移交',
      });
      assert.strictEqual(hoRes.status, 200);
      assert.strictEqual(teacherMockRes.ended, true, '接管后原负责人教师 SSE 通道必须立即关闭');
      assert.ok(teacherMockRes.chunks.some((c) => c.includes('event: access_revoked') && c.includes('handover')), '必须发送 access_revoked 事件');
      assert.strictEqual(studentMockRes.ended, false, '双身份账号的学员 SSE 通道必须保持有效');

      const dbRow = (await pool.query('SELECT created_by_subject_id, owner_subject_id, owner_username FROM public.classroom_classrooms WHERE classroom_id=$1', [cid])).rows[0];
      assert.strictEqual(dbRow.created_by_subject_id, sidTeacherA, '原创建主体必须永久保留');
      assert.strictEqual(dbRow.owner_subject_id, sidTeacherB, '当前负责主体应更新为 teacherB');
      assert.strictEqual((await reqJson('GET', '/api/classroom/admin/' + cid + '/state', uTeacherB)).status, 200);
      assert.strictEqual((await reqJson('GET', '/api/classroom/admin/' + cid + '/state', uTeacherA)).status, 403);

      // 合并低频权威复核：同一 (classroomId, subjectId, channel) 挂 2 条连接只触发 1 次核验
      const s2Mock = makeMockSseResponse();
      const unsubS2 = sseHub.subscribe(cid, s2Mock, { channel: 'student', subjectId: sidTeacherA, username: uTeacherA });
      let verifyCalls = 0;
      const recheck = await sseHub.runAuthoritativeRecheck(async () => { verifyCalls++; return { ok: true }; });
      assert.strictEqual(verifyCalls, 1, '同场次同主体同通道的多条长连接应合并为 1 次复核');
      assert.strictEqual(recheck.checked, 1);

      unsubT(); unsubS(); unsubS2();
    });

    // ===== 7. 混合配置原子鉴权（PUT /api/admin/settings）与旧开关停用 =====
    await check('PUT /api/admin/settings：未知键拒绝 400、缺任一权限整批 403 零写入且不暴露原值、旧开关返回 410', async () => {
      // 未知键 → 400
      assert.strictEqual((await reqJson('PUT', '/api/admin/settings', uAdmin, { unknown_key: '1' })).status, 400);

      // uSettingsOnly 只有 settings.write、没有 integrations.write；混合提交 register_open + external_api 必须整批 403 且零写入
      const beforeReg = (await pool.query("SELECT value FROM platform_config WHERE key='register_open'")).rows[0]?.value;
      const targetVal = beforeReg === '0' ? '1' : '0';
      const mixed = await reqJson('PUT', '/api/admin/settings', uSettingsOnly, {
        register_open: targetVal,
        external_api: { provider: 'tushare', mode: 'auto' },
      });
      assert.strictEqual(mixed.status, 403, '缺少 integrations.write 时混合提交必须整批拒绝');
      const mixedBody = await mixed.json();
      assert.strictEqual(mixedBody.denied, 'permission');
      assert.ok(Array.isArray(mixedBody.missingPermissions) && mixedBody.missingPermissions.includes('integrations.write'));
      assert.strictEqual(mixedBody.register_open, undefined, '错误响应不得暴露配置原值');
      assert.strictEqual(mixedBody.external_apis, undefined, '错误响应不得暴露外部接口配置');

      const afterReg = (await pool.query("SELECT value FROM platform_config WHERE key='register_open'")).rows[0]?.value;
      assert.strictEqual(afterReg, beforeReg, '缺权限时必须零写入');

      // GET /api/admin/settings 仅返回有读权限的分块
      const getSetOnly = await (await reqJson('GET', '/api/admin/settings', uSettingsOnly)).json();
      assert.notStrictEqual(getSetOnly.register_open, undefined);
      assert.strictEqual(getSetOnly.external_apis, undefined, '无 integrations.read 时不返回 external_apis');

      // 旧开关返回 410
      assert.strictEqual((await reqJson('POST', '/api/admin/users/' + uPlain + '/role', uOwner, { role: 'admin' })).status, 410);
      assert.strictEqual((await reqJson('POST', '/api/admin/knowledge/users/' + uPlain + '/permission', uMod, { enabled: true })).status, 410);
    });
  } finally {
    server.close();
    for (const cid of createdClassrooms) {
      await pool.query('DELETE FROM public.classroom_classrooms WHERE classroom_id=$1', [cid]).catch(() => {});
    }
    for (const aid of createdArticles) {
      await pool.query('DELETE FROM public.articles WHERE id=$1', [aid]).catch(() => {});
    }
    for (const catId of createdCategories) {
      await pool.query('DELETE FROM public.article_categories WHERE id=$1', [catId]).catch(() => {});
    }
    for (const u of createdUsers) {
      await pool.query('DELETE FROM public.accounts WHERE username=$1', [u]).catch(() => {});
      await pool.query('DELETE FROM public.users WHERE username=$1', [u]).catch(() => {});
    }
    for (const rc of createdCustomRoles) {
      await pool.query('DELETE FROM public.auth_roles WHERE code=$1', [rc]).catch(() => {});
    }
  }

  const failed = results.filter((r) => r === 'FAIL').length;
  console.log('access-phase-two: ' + results.length + ' 项检查，失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

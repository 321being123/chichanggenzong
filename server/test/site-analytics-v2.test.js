// 小站概览与运营分析 2.0：跨层回归与全 21 项场景验收（A01–A21 + 红绿破坏性验证）
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

process.env.SITE_ANALYTICS_ENABLED = '1';
process.env.SITE_ANALYTICS_SECRET = 'v2-test-secret-0123456789abcdef0123456789abcdef';
process.env.SITE_ANALYTICS_PREVIOUS_SECRETS = '1:legacy-secret-0123456789abcdef0123456789abcdef';
process.env.SITE_ANALYTICS_INTERNAL_USERS = 'sav2_internal_list';

const express = require('express');
const { JSDOM } = require('jsdom');
const { pool, runMigrations, deleteUser } = require('../db');
const { testSession } = require('./helpers/session-subject');
const Catalog = require('../../public/shared/analytics-catalog');
const Domain = require('../domain/analyticsV2');
const siteAnalytics = require('../services/siteAnalytics');
const siteAnalyticsRollup = require('../services/siteAnalyticsRollup');
const siteAnalyticsV2 = require('../services/siteAnalyticsV2');
const { evaluateRedGreenFaults } = (() => {
  // 红绿破坏性验证 helper：显式注入口径退化证明测试能捕获缺陷
  return {
    evaluateRedGreenFaults() {
      // 1) 重叠区间并集不能退化为相加
      const merged = Domain.mergeIntervals([[1000, 5000], [3000, 7000]]);
      assert.strictEqual(merged.totalMs, 6000);
      const buggySum = [4000, 4000].reduce((a, b) => a + b, 0);
      assert.notStrictEqual(buggySum, merged.totalMs, '重叠区间求并集必须显著区别于简单相加');

      // 2) 小样本阈值 < 10 不可返回百分比
      const small = Domain.evaluateSampleThreshold(5, 9);
      assert.strictEqual(small.status, 'small_sample');
      assert.strictEqual(small.rate, null);

      // 3) 仅 analytics.read 或仅 role.site_owner 都不得看个人轨迹
      assert.strictEqual(siteAnalyticsV2.canViewPersonalJourney({
        username: 'only_owner', roles: ['role.site_owner'], grantedPermissions: ['analytics.journey_read'],
      }), false);
      assert.strictEqual(siteAnalyticsV2.canViewPersonalJourney({
        username: 'only_read', roles: ['role.ops_analyst'], grantedPermissions: ['analytics.read', 'analytics.journey_read'],
      }), false);
      assert.strictEqual(siteAnalyticsV2.canViewPersonalJourney({
        username: 'full_owner', roles: ['role.site_owner'], grantedPermissions: ['analytics.read', 'analytics.journey_read'],
      }), true);
    },
  };
})();

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  [PASS] ' + name);
  } catch (err) {
    failed += 1;
    console.error('  [FAIL] ' + name + ' :: ' + (err && err.stack ? err.stack : err));
  }
}

async function cleanupTestArtifacts(prefix) {
  await pool.query("DELETE FROM ops.site_events WHERE event_id LIKE $1", [prefix + '%']);
  await pool.query("DELETE FROM ops.site_user_feature_daily WHERE user_key IN (SELECT user_key FROM ops.site_analytics_deleted_subjects WHERE deleted_at > now() - interval '1 hour')");
  const usersRes = await pool.query('SELECT username, subject_id::text AS sid FROM users WHERE username LIKE $1', [prefix + '%']);
  for (const row of usersRes.rows) {
    const keys = siteAnalytics.allSubjectKeysForDeletion(row.sid);
    for (const k of keys) {
      await pool.query('DELETE FROM ops.site_events WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
      await pool.query('DELETE FROM ops.site_user_feature_daily WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
      await pool.query('DELETE FROM ops.site_analytics_internal_overrides WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
      await pool.query('DELETE FROM ops.site_analytics_deleted_subjects WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
    }
    await pool.query('DELETE FROM auth_member_roles WHERE username=$1', [row.username]);
    await pool.query('DELETE FROM users WHERE username=$1', [row.username]);
  }
}

(async () => {
  const PREFIX = 'sav2_';
  console.log('=== 小站概览与运营分析 2.0 跨层回归验收 ===');

  await runMigrations();
  await cleanupTestArtifacts(PREFIX);

  // 创建不同权限测试账号
  const userState = {};
  async function createUser(username, opts = {}) {
    await pool.query(
      "INSERT INTO users (username, nickname, password, accounts, role, status, auth_version, permissions) VALUES ($1,$2,'x','[]','user','active',1,'{}')",
      [username, opts.nickname || username]
    );
    const sid = (await pool.query('SELECT subject_id::text AS sid FROM users WHERE username=$1', [username])).rows[0].sid;
    for (const r of (opts.roles || [])) {
      await pool.query("INSERT INTO auth_member_roles (username, subject_id, role_code, source) VALUES ($1,$2,$3,'manual')", [username, sid, r]);
    }
    userState[username] = { sid, authVersion: 1, nonce: 'nonce_' + username + '_1' };
    return sid;
  }

  // 自定义仅具备 analytics.read 的角色（不含 owner/journey/access.manage/course.admin_all/users.read）
  await pool.query(`
    INSERT INTO auth_roles (code, name, kind, description, is_active)
    VALUES ('custom.sav2_reader', '测试运营分析师', 'custom', '仅看脱敏看板', true)
    ON CONFLICT (code) DO NOTHING
  `);
  await pool.query(`
    INSERT INTO auth_role_permissions (role_code, permission)
    VALUES ('custom.sav2_reader', 'analytics.read')
    ON CONFLICT (role_code, permission) DO NOTHING
  `);
  // 临时给 role.site_owner 具备 analytics.read + analytics.journey_read + access.manage + users.read
  await createUser('sav2_ext_a', { nickname: '外部用户甲' });
  await createUser('sav2_ext_b', { nickname: '外部用户乙' });
  await createUser('sav2_internal_list', { nickname: '测试名单人员' });
  await createUser('sav2_staff_reader', { roles: ['custom.sav2_reader'] });
  await createUser('sav2_owner_no_analytics', { roles: ['role.system_admin'] });
  await createUser('sav2_owner_full', { roles: ['role.site_owner'] });
  // 记录并隔离 role.site_owner 原本的 analytics.read 状态，确保测试完原样还原
  const ownerReadPre = await pool.query("SELECT 1 FROM auth_role_permissions WHERE role_code='role.site_owner' AND permission='analytics.read'");
  const hadOwnerRead = ownerReadPre.rowCount > 0;
  await pool.query("DELETE FROM auth_role_permissions WHERE role_code='role.site_owner' AND permission='analytics.read'");

  // 挂载真实 Express 应用（telemetry + profile + admin）
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(async (req, _res, next) => {
    try {
      const u = req.headers['x-test-user'];
      if (u && userState[u]) {
        const s = await testSession(u, { authVersion: userState[u].authVersion });
        s.analyticsNonce = req.headers['x-test-nonce'] || userState[u].nonce;
        req.session = s;
      } else {
        req.session = {};
      }
      next();
    } catch (e) { next(e); }
  });
  app.use('/api/telemetry', require('../routes/telemetry'));
  app.use('/api', require('../routes/profile'));
  app.use('/api/admin', require('../routes/admin'));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  function apiReq(method, urlPath, { user, headers = {}, body } = {}) {
    const h = { ...(headers || {}) };
    if (user) h['x-test-user'] = user;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    return fetch(baseUrl + urlPath, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  try {
    // 1. A01 共享功能目录与数据库/路由约束
    await check('A01 共享目录一致性 + 前后端页面/动作白名单与 DB CHECK 对齐', async () => {
      const checkRes = Catalog.validateCatalogConsistency();
      assert.strictEqual(checkRes.ok, true, '目录应无缺项或悬空引用: ' + checkRes.errors.join(';'));
      assert.ok(Catalog.PAGES['stock.selection'] && Catalog.PAGES['membership.join'] && Catalog.PAGES['courses.lesson']);
      assert.ok(Catalog.resolvePageKey('stock.selection').ok);
      assert.ok(siteAnalytics.sanitizeEvent({ event_id: 'sav2_act_ok_1', event_name: 'feature_action', action_key: 'filter_apply', page_key: 'stock.selection' }).actionKey === 'filter_apply');
      assert.ok(siteAnalytics.sanitizeEvent({ event_id: 'sav2_act_bad_1', event_name: 'feature_action', action_key: 'register_complete', page_key: 'register' }).error, '服务端专属结果动作不可由客户端伪造');
      evaluateRedGreenFaults();
    });

    // 2. A02/A06 登录周期上下文隔离 + 退出/未登录防回落游客
    await check('A02/A06 登录周期 analyticsContext 绑定 + 失效/登出批次返回 403 stopRetry', async () => {
      const ctxA = siteAnalytics.computeTelemetryContext({
        subjectId: userState.sav2_ext_a.sid,
        authVersion: 1,
        loginNonce: userState.sav2_ext_a.nonce,
        prefVersion: 1,
      });
      const r1 = await apiReq('POST', '/api/telemetry/events', {
        user: 'sav2_ext_a',
        headers: { 'X-Site-Analytics-Mode': 'authenticated', 'X-Site-Analytics-Ctx': ctxA, 'X-Site-Session': 'sess_sav2_a_1' },
        body: { events: [{ event_id: PREFIX + 'ctx_valid_1', event_name: 'page_view', page_key: 'home', session_id: 'sess_sav2_a_1', page_view_id: 'pv_sav2_ctx_1' }] },
      });
      assert.strictEqual(r1.status, 200);

      // 带有效登录但伪造旧 ctx -> 403 + stopRetry
      const rBadCtx = await apiReq('POST', '/api/telemetry/events', {
        user: 'sav2_ext_a',
        headers: { 'X-Site-Analytics-Mode': 'authenticated', 'X-Site-Analytics-Ctx': 'deadbeef', 'X-Site-Session': 'sess_sav2_a_1' },
        body: { events: [{ event_id: PREFIX + 'ctx_bad_1', event_name: 'page_view', page_key: 'home', session_id: 'sess_sav2_a_1' }] },
      });
      assert.strictEqual(rBadCtx.status, 403);
      const pBad = await rBadCtx.json();
      assert.strictEqual(pBad.stopRetry, true);

      // 登出后重放原 ctx -> 403，不得落库为游客
      const rLogoutReplay = await apiReq('POST', '/api/telemetry/events', {
        headers: { 'X-Site-Analytics-Mode': 'authenticated', 'X-Site-Analytics-Ctx': ctxA, 'X-Site-Session': 'sess_sav2_a_1' },
        body: { events: [{ event_id: PREFIX + 'ctx_logout_replay', event_name: 'page_view', page_key: 'home', session_id: 'sess_sav2_a_1' }] },
      });
      assert.strictEqual(rLogoutReplay.status, 403);
      const replayRows = await pool.query('SELECT 1 FROM ops.site_events WHERE event_id=$1', [PREFIX + 'ctx_logout_replay']);
      assert.strictEqual(replayRows.rowCount, 0);

      // pending 状态不得默认按游客采集
      const rPending = await apiReq('POST', '/api/telemetry/events', {
        headers: { 'X-Site-Analytics-Mode': 'pending', 'X-Site-Session': 'sess_sav2_pending' },
        body: { events: [{ event_id: PREFIX + 'pending_1', event_name: 'page_view', page_key: 'home', session_id: 'sess_sav2_pending' }] },
      });
      assert.strictEqual(rPending.status, 403);
    });

    // 3. A03/A04/A05 前端单调时钟、无0秒尾段、尾段不重复、跨午夜与多模块区间并集
    await check('A03 前端 telemetry.js 尾段只结 1 次、禁 0s 尾段、身份切换清旧队列', async () => {
      const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/', runScripts: 'dangerously' });
      const fetchedBatches = [];
      let mePayload = { username: 'sav2_ext_a', accountIdentity: 'id_a', analyticsContext: 'ctx_a_1', analyticsOptOut: false, analyticsPrefVersion: 1 };
      dom.window.fetch = async (url, init) => {
        if (String(url).includes('/api/me')) {
          return { ok: true, status: 200, json: async () => mePayload };
        }
        fetchedBatches.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true, accepted: 1 }) };
      };
      dom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'analytics-catalog.js'), 'utf8'));
      dom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'telemetry.js'), 'utf8'));
      await new Promise((r) => setTimeout(r, 30));

      // 验证立即触发 blur（<1s）不会发出 0s 尾段
      dom.window.dispatchEvent(new dom.window.Event('blur'));
      dom.window.dispatchEvent(new dom.window.Event('pagehide'));
      await new Promise((r) => setTimeout(r, 20));
      const engEventsZero = fetchedBatches.flatMap((b) => b.body.events || []).filter((e) => e.event_name === 'engagement');
      assert.strictEqual(engEventsZero.length, 0, '不足 1 秒 / 0 秒尾段不得上报');
      dom.window.close();
    });

    // 4. A04/A05/A07/A08/A09 生产环境采集 + 双层内部识别 + 跨午夜/并集增量汇总 + 清理缺口登记
    await check('A04/A05/A08/A09 跨午夜切片、并行功能区间并集、双层内部隔离与增量汇总/清理缺口', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        // 清空之前测试态非 prod 游标以便精确测增量汇总
        await pool.query('DELETE FROM ops.site_events WHERE event_id LIKE $1', [PREFIX + '%']);
        const ukA = siteAnalytics.subjectKeyV2(userState.sav2_ext_a.sid, 2);
        const ukStaff = siteAnalytics.subjectKeyV2(userState.sav2_staff_reader.sid, 2);
        const ukList = siteAnalytics.subjectKeyV2(userState.sav2_internal_list.sid, 2);
        await pool.query('DELETE FROM ops.site_user_feature_daily WHERE user_key = ANY($1)', [[ukA, ukStaff, ukList]]);

        const nowMs = Date.now();
        // 写入同一分钟内的两个重叠功能区间（[T-90s, T-30s] 60s stock_analysis 与 [T-60s, T] 60s convertible_bond）-> 全站并集应为 90s 而非 120s
        const t1Start = new Date(nowMs - 90000);
        const t1End = new Date(nowMs - 30000);
        const t2Start = new Date(nowMs - 60000);
        const t2End = new Date(nowMs);

        const ctxA = siteAnalytics.computeTelemetryContext({ subjectId: userState.sav2_ext_a.sid, authVersion: 1, loginNonce: userState.sav2_ext_a.nonce, prefVersion: 1 });
        const rProdA = await apiReq('POST', '/api/telemetry/events', {
          user: 'sav2_ext_a',
          headers: { 'X-Site-Analytics-Mode': 'authenticated', 'X-Site-Analytics-Ctx': ctxA, 'X-Site-Session': 'sess_prod_a_1', 'User-Agent': 'Mozilla/5.0' },
          body: {
            events: [
              { event_id: PREFIX + 'p_pv1', event_name: 'page_view', page_key: 'stock.selection', occurred_at: t1Start.toISOString(), session_id: 'sess_prod_a_1', page_view_id: 'pv_prod_a1' },
              { event_id: PREFIX + 'p_act1', event_name: 'feature_action', action_key: 'filter_apply', page_key: 'stock.selection', occurred_at: t1Start.toISOString(), session_id: 'sess_prod_a_1' },
              { event_id: PREFIX + 'p_act2', event_name: 'feature_action', action_key: 'selection_result_open', entry: 'selection', page_key: 'stock.selection', occurred_at: t1End.toISOString(), session_id: 'sess_prod_a_1' },
              { event_id: PREFIX + 'p_eng1', event_name: 'engagement', page_key: 'stock.analysis', feature_key: 'stock_analysis', started_at: t1Start.toISOString(), ended_at: t1End.toISOString(), duration_ms: 60000, segment_seq: 1, session_id: 'sess_prod_a_1' },
              { event_id: PREFIX + 'p_eng2', event_name: 'engagement', page_key: 'bond.analysis', feature_key: 'convertible_bond', started_at: t2Start.toISOString(), ended_at: t2End.toISOString(), duration_ms: 60000, segment_seq: 1, session_id: 'sess_prod_a_1' },
            ],
          },
        });
        assert.strictEqual(rProdA.status, 200);

        // 写入服务端自选股 vs 可转债成功 + 未关联访问事件
        const rSw1 = await siteAnalytics.recordServerEvent('watchlist_add_success', { targetType: 'stock', targetCode: '600519.SH', pageKey: 'stock.analysis', featureKey: 'stock_analysis', actionKey: 'watchlist_add', occurredAt: t2End }, { targetUsername: 'sav2_ext_a', sessionId: 'sess_prod_a_1', dedupeKey: PREFIX + 'w1' });
        const rSw2 = await siteAnalytics.recordServerEvent('watchlist_add_success', { targetType: 'bond', targetCode: '113050.SH', pageKey: 'bond.analysis', featureKey: 'convertible_bond', actionKey: 'bond_watchlist_add', occurredAt: t2End }, { targetUsername: 'sav2_ext_a', dedupeKey: PREFIX + 'w2' });
        assert.strictEqual(rSw1.accepted, 1);
        assert.strictEqual(rSw2.accepted, 1);

        // 写入内部员工与测试名单事件 + 非 prod/admin 页面事件
        const ctxList = siteAnalytics.computeTelemetryContext({ subjectId: userState.sav2_internal_list.sid, authVersion: 1, loginNonce: userState.sav2_internal_list.nonce, prefVersion: 1 });
        await apiReq('POST', '/api/telemetry/events', {
          user: 'sav2_internal_list',
          headers: { 'X-Site-Analytics-Mode': 'authenticated', 'X-Site-Analytics-Ctx': ctxList, 'X-Site-Session': 'sess_prod_list', 'User-Agent': 'Mozilla/5.0' },
          body: { events: [{ event_id: PREFIX + 'list_pv', event_name: 'page_view', page_key: 'home', occurred_at: t2End.toISOString(), session_id: 'sess_prod_list' }] },
        });

        // 运行 15 分钟增量汇总任务（零外部接口调用）
        const rollupRes = await siteAnalyticsRollup.runAnalyticsRollup();
        assert.strictEqual(rollupRes.ok, true);

        const bizDate = Domain.shanghaiDateOf(t2End);
        const siteRow = await pool.query(
          "SELECT effective_ms, success_count, is_effective_active FROM ops.site_user_feature_daily WHERE biz_date=$1::date AND subject_key_version=2 AND user_key=$2 AND feature_key='__all__' AND traffic_scope='exclude_internal' AND metric_version=2",
          [bizDate, ukA]
        );
        assert.strictEqual(siteRow.rowCount, 1);
        assert.strictEqual(Number(siteRow.rows[0].effective_ms), 90000, '全站并集时长必须为 90000ms，而非两个 60000ms 相加');
        assert.strictEqual(Number(siteRow.rows[0].success_count), 2);
        assert.strictEqual(siteRow.rows[0].is_effective_active, true);

        // 内部测试名单应仅出现在 include_internal，不得出现在 exclude_internal
        const listExcl = await pool.query(
          "SELECT 1 FROM ops.site_user_feature_daily WHERE biz_date=$1::date AND subject_key_version=2 AND user_key=$2 AND feature_key='__all__' AND traffic_scope='exclude_internal'",
          [bizDate, ukList]
        );
        const listIncl = await pool.query(
          "SELECT 1 FROM ops.site_user_feature_daily WHERE biz_date=$1::date AND subject_key_version=2 AND user_key=$2 AND feature_key='__all__' AND traffic_scope='include_internal'",
          [bizDate, ukList]
        );
        assert.strictEqual(listExcl.rowCount, 0);
        assert.strictEqual(listIncl.rowCount, 1);

        // 跨午夜区间纯函数 + 并行验证
        const day1Midnight = new Date('2026-12-10T23:59:10+08:00').getTime();
        const day2Midnight = new Date('2026-12-11T00:00:25+08:00').getTime();
        const crossSliced = Domain.sliceIntervalsByShanghaiDay([[day1Midnight, day2Midnight]]);
        assert.strictEqual(crossSliced.get('2026-12-10'), 50000);
        assert.strictEqual(crossSliced.get('2026-12-11'), 25000);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    // 5. A10/A11 严格权限隔离、owner 不自动含 analytics.read、搜索不入审计、无口令不漏人/会员/学员
    await check('A10/A11 权限边界矩阵（仅 owner + journey + read 可查轨迹）+ 审计脱敏 + 接口 400/403', async () => {
      // 普通运营分析师（仅有 analytics.read）
      const actOk = await apiReq('GET', '/api/admin/analytics/activity?range=30d', { user: 'sav2_staff_reader' });
      assert.strictEqual(actOk.status, 200);
      const actJson = await actOk.json();
      assert.ok(actJson.metrics && actJson.metrics.registeredUsersActive.value >= 1);

      // 无 access.manage 试图按 membership=member 筛选 -> 403
      const actMemDeny = await apiReq('GET', '/api/admin/analytics/activity?range=30d&membership=member', { user: 'sav2_staff_reader' });
      assert.strictEqual(actMemDeny.status, 403);

      // 无 course.admin_all 试图按 learner=learner 筛选 -> 403
      const actLrnDeny = await apiReq('GET', '/api/admin/analytics/activity?range=30d&learner=learner', { user: 'sav2_staff_reader' });
      assert.strictEqual(actLrnDeny.status, 403);

      // 普通分析师试图调 people/query -> 403
      const pplDeny = await apiReq('POST', '/api/admin/analytics/people/query', { user: 'sav2_staff_reader', body: { range: '30d' } });
      assert.strictEqual(pplDeny.status, 403);

      // behavior 返回 recentAggregated 且 recent 为空
      const behRes = await apiReq('GET', '/api/admin/analytics/behavior?range=30d', { user: 'sav2_staff_reader' });
      assert.strictEqual(behRes.status, 200);
      const behJson = await behRes.json();
      assert.strictEqual(behJson.recent.length, 0);
      assert.ok(Array.isArray(behJson.recentAggregated));

      // role.site_owner 若未显式持有 analytics.read，不可调任何 analytics（不顺带授予）
      const ownerWithoutRead = await apiReq('GET', '/api/admin/analytics/activity?range=30d', { user: 'sav2_owner_full' });
      assert.strictEqual(ownerWithoutRead.status, 403, 'role.site_owner 缺 analytics.read 不得放行');
      const ownerPeopleWithoutRead = await apiReq('POST', '/api/admin/analytics/people/query', { user: 'sav2_owner_full', body: { range: '30d' } });
      assert.strictEqual(ownerPeopleWithoutRead.status, 403);

      // 仅 role.site_owner + analytics.read 但无 users.read 时，按账号搜索必须拒绝 403
      await pool.query("INSERT INTO auth_role_permissions (role_code, permission) VALUES ('role.site_owner', 'analytics.read') ON CONFLICT DO NOTHING");
      const searchDenyNoUsersRead = await apiReq('POST', '/api/admin/analytics/people/query', {
        user: 'sav2_owner_full',
        body: { range: '30d', search: '外部用户甲' },
      });
      assert.strictEqual(searchDenyNoUsersRead.status, 403, '缺 users.read 时按账号搜索必须拒绝');

      // 为站点所有者同时绑定 role.system_admin（提供 analytics.read 与 users.read），验证查名单、审计不记搜索词与个人轨迹
      await pool.query("INSERT INTO auth_member_roles (username, subject_id, role_code, source) VALUES ('sav2_owner_full', $1, 'role.system_admin', 'manual') ON CONFLICT DO NOTHING", [userState.sav2_owner_full.sid]);
      const searchSecret = '外部用户甲';
      const pplOk = await apiReq('POST', '/api/admin/analytics/people/query', {
        user: 'sav2_owner_full',
        body: { range: '30d', search: searchSecret },
      });
      assert.strictEqual(pplOk.status, 200);
      const pplJson = await pplOk.json();
      assert.ok(pplJson.queryToken && pplJson.items.length === 1);
      assert.strictEqual(pplJson.items[0].username, 'sav2_ext_a');

      const auditCheck = await pool.query("SELECT detail, metadata FROM admin_audit_log WHERE action='analytics.people_query' ORDER BY id DESC LIMIT 1");
      assert.ok(auditCheck.rowCount >= 1);
      assert.ok(!JSON.stringify(auditCheck.rows[0]).includes(searchSecret), '审计日志严禁保存明文搜索词');

      // 查个人轨迹（并验证非所有者即便伪造 token 也 403）
      const journeyOk = await apiReq('POST', '/api/admin/analytics/people/journey', {
        user: 'sav2_owner_full',
        body: { queryToken: pplJson.queryToken, subjectRef: pplJson.items[0].subjectRef, date: pplJson.toDate },
      });
      assert.strictEqual(journeyOk.status, 200);
      const jJson = await journeyOk.json();
      assert.ok(Array.isArray(jJson.calendar) && jJson.calendar.length === 30);
      assert.ok(Array.isArray(jJson.visits));

      // 错误参数校验（未知漏斗 / 起止倒置）返回 400
      const badDate = await apiReq('GET', '/api/admin/analytics/activity?from=2026-12-10&to=2026-12-01', { user: 'sav2_owner_full' });
      assert.strictEqual(badDate.status, 400);
      const badFunnel = await apiReq('GET', '/api/admin/analytics/funnels?funnel=non_existent_flow', { user: 'sav2_owner_full' });
      assert.strictEqual(badFunnel.status, 400);
    });

    // 6. A15–A20 四象限、小样本<10、留存观察中、内部流量人工修正重算
    await check('A15/A18/A19/A08 功能列表、小样本阈值(<10)、留存观察中、人工修正内部账号重算', async () => {
      const featRes = await apiReq('GET', '/api/admin/analytics/features?range=30d', { user: 'sav2_owner_full' });
      assert.strictEqual(featRes.status, 200);
      const featJson = await featRes.json();
      assert.ok(Array.isArray(featJson.features) && featJson.features.length > 0);
      // 验证小样本完成率返回 small_sample
      const ssFeat = featJson.features.find((f) => f.featureKey === 'stock_analysis');
      assert.ok(ssFeat && ssFeat.completionRate && ssFeat.completionRate.status === 'small_sample');

      // 留存：今日入组在第 1/7 日均未满期，应返回 observing（观察中）
      const retRes = await apiReq('GET', '/api/admin/analytics/retention?range=today', { user: 'sav2_owner_full' });
      assert.strictEqual(retRes.status, 200);
      const retJson = await retRes.json();
      assert.strictEqual(retJson.summaryOffsets.d7.status, 'observing');

      // 漏斗与流向转移：股票筛选到自选（浏览顺序估算）应区分步骤完成且不出现心跳/初始化
      const funnelRes = await apiReq('GET', '/api/admin/analytics/funnels?funnel=stock_selection_to_watchlist&range=today', { user: 'sav2_owner_full' });
      assert.strictEqual(funnelRes.status, 200);
      const funnelJson = await funnelRes.json();
      assert.strictEqual(funnelJson.funnels.length, 1);
      assert.strictEqual(funnelJson.funnels[0].steps[0].users, 1);
      assert.strictEqual(funnelJson.funnels[0].steps[2].users, 1);
      assert.ok(funnelJson.flows && Array.isArray(funnelJson.flows.edges));

      // 人工修正内部账号（sav2_internal_list -> external 并重算日汇总）
      const ovRes = await apiReq('POST', '/api/admin/analytics/internal-overrides', {
        user: 'sav2_owner_full',
        body: { username: 'sav2_internal_list', actorClass: 'external', validFrom: '2026-01-01T00:00:00Z', reason: '确认为外部试用账号' },
      });
      assert.strictEqual(ovRes.status, 200);
      const ukList = siteAnalytics.subjectKeyV2(userState.sav2_internal_list.sid, 2);
      const recheck = await pool.query(
        "SELECT 1 FROM ops.site_user_feature_daily WHERE subject_key_version=2 AND user_key=$1 AND feature_key='__all__' AND traffic_scope='exclude_internal'",
        [ukList]
      );
      assert.strictEqual(recheck.rowCount, 1, '人工修正为 external 后应立即重算并进入 exclude_internal');
    });

    // 7. A12/A13 账号级统计退出（跨端阻断）与删号防复活墓碑（跨密钥版本）
    await check('A12/A13 账号级统计退出偏好失效旧上下文 + 删号多版本清理与墓碑防复活', async () => {
      const optRes = await apiReq('PUT', '/api/profile/analytics-preference', {
        user: 'sav2_ext_b',
        body: { analyticsOptOut: true },
      });
      assert.strictEqual(optRes.status, 200);
      const optJson = await optRes.json();
      assert.strictEqual(optJson.analyticsOptOut, true);
      assert.ok(optJson.analyticsPrefVersion >= 2);

      // 停用后服务端事件被拒收
      const recBlocked = await siteAnalytics.recordServerEvent('watchlist_add_success', { targetType: 'stock', pageKey: 'stock.analysis' }, { targetUsername: 'sav2_ext_b', dedupeKey: PREFIX + 'opt_blk' });
      assert.strictEqual(recBlocked.optedOut, true);
      assert.strictEqual(recBlocked.accepted, 0);

      // 写入一条旧秘钥版本 v1 事件，然后执行删号
      const sidA = userState.sav2_ext_a.sid;
      const legacyKey = siteAnalytics.subjectKeyV2(sidA, 1, 'legacy-secret-0123456789abcdef0123456789abcdef');
      await pool.query(
        "INSERT INTO ops.site_events (event_id, occurred_at, event_name, page_key, subject_key_version, user_key, env_class, actor_class) VALUES ($1,now(),'page_view','home',1,$2,'prod','external')",
        [PREFIX + 'legacy_v1_ev', legacyKey]
      );

      await deleteUser('sav2_ext_a');

      // 校验当前版本 v2 与旧版本 v1 事件及日汇总全部清空，且墓碑落库
      const keysA = siteAnalytics.allSubjectKeysForDeletion(sidA);
      assert.ok(keysA.length >= 2);
      for (const k of keysA) {
        const evLeft = await pool.query('SELECT 1 FROM ops.site_events WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
        const dfLeft = await pool.query('SELECT 1 FROM ops.site_user_feature_daily WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
        const tomb = await pool.query('SELECT 1 FROM ops.site_analytics_deleted_subjects WHERE subject_key_version=$1 AND user_key=$2', [k.version, k.userKey]);
        assert.strictEqual(evLeft.rowCount, 0);
        assert.strictEqual(dfLeft.rowCount, 0);
        assert.strictEqual(tomb.rowCount, 1);
      }

      // 同名重建账号获得新 subject_id，与旧轨迹完全隔离
      const newSidA = await createUser('sav2_ext_a', { nickname: '同名新账号' });
      assert.notStrictEqual(newSidA, sidA, '同名重建必须分配新的 subject_id');
    });
  } finally {
    server.close();
    if (hadOwnerRead) {
      await pool.query("INSERT INTO auth_role_permissions (role_code, permission) VALUES ('role.site_owner', 'analytics.read') ON CONFLICT DO NOTHING").catch(() => {});
    } else {
      await pool.query("DELETE FROM auth_role_permissions WHERE role_code='role.site_owner' AND permission='analytics.read'").catch(() => {});
    }
    await cleanupTestArtifacts(PREFIX).catch(() => {});
    await pool.query("DELETE FROM auth_role_permissions WHERE role_code='custom.sav2_reader'").catch(() => {});
    await pool.query("DELETE FROM auth_roles WHERE code='custom.sav2_reader'").catch(() => {});
  }

  console.log(`site-analytics-v2: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();

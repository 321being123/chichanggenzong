'use strict';
// @test-tier: pure

/**
 * 管理后台 UI 重构与全模块文案白话化跨层接缝回归测试（2026-12-07）
 *
 * 遵循 site-regression-test 规范：
 *  1. 真实装配 public/admin.html 全量样式与脚本（bootFrontendEnv），零 mock siteApi / openAdminModal / UiActions；
 *  2. 真实 HTTP 契约桥（withExpressBridge）：前端 public/js/api/client.js 经真实 fetch/JSON 与 Express 路由通信；
 *  3. 外部数据库边界沙箱加载真实 server/db/config.js 导出 AUDIT_MODULES，校验前后端模块字典 100% 对齐；
 *  4. 注入 TOXIC_FIXTURES（64 位十六进制 ID、跨 UTC 日界 PG Date 实例、未登记新枚举兜底）；
 *  5. 全程使用 userEvents.click / selectOption 驱动真实 DOM 交互，并用 assertSettledUI 校验显隐与负向不变量。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
  assertProducerConsumerShape,
} = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '..', '..');

// 在纯测层级仅替身底层数据库连接（server/db/connection.js），加载真实 server/db/config.js、jobs.js 与 accessControl.js 生产者模块
function withStubbedDbConnection(queryImpl, loader) {
  const connPath = path.join(ROOT, 'server', 'db', 'connection.js');
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    let resolved = '';
    try {
      resolved = Module._resolveFilename(request, parent, isMain);
    } catch (_) {
      resolved = '';
    }
    if (resolved === connPath) {
      return {
        pool: {
          query: queryImpl || (async () => ({ rows: [{ c: 0, s: 0 }] })),
          connect: async () => ({ query: queryImpl || (async () => ({ rows: [] })), release: () => {} }),
        },
        crypto: require('crypto'),
        fs,
        path,
        DATA_DIR: os.tmpdir(),
        DEFAULT_FEE_SETTINGS: {},
      };
    }
    return origLoad.apply(this, [request, parent, isMain]);
  };
  try {
    return loader();
  } finally {
    Module._load = origLoad;
  }
}

function loadRealDbConfigModule() {
  const targetPath = path.join(ROOT, 'server', 'db', 'config.js');
  return withStubbedDbConnection(null, () => {
    delete require.cache[targetPath];
    return require(targetPath);
  });
}

const realDbConfig = loadRealDbConfigModule();

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await tick(20);
  }
}
async function waitForBoot(env, extraCondition = null, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (env && env.window && env.window.__adminBootReady && (!extraCondition || extraCondition())) {
      await settle(4);
      return;
    }
    await tick(20);
  }
  await settle(4);
}

const OWNER_PERMISSIONS = [
  'system.overview_read', 'analytics.read', 'audit.read', 'access.manage',
  'users.read', 'users.status', 'users.reset_password', 'users.delete',
  'holdings_review.handle', 'holdings_review.assign',
  'course.admin_all', 'course.manage', 'course.grade',
  'articles.moderate', 'feedback.read', 'notifications.broadcast',
  'jobs.read', 'jobs.run', 'jobs.backfill', 'jobs.alerts',
  'settings.read', 'settings.write', 'integrations.read', 'integrations.write',
  'brokers.read', 'brokers.write', 'arbitrage.read', 'arbitrage.review', 'arbitrage.sync',
];

function buildAdminExpressFixtures() {
  const crossUtcDate = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY();
  const arbCases = {
    101: {
      case_id: 101,
      market: 'HK',
      strategy_type: 'hk_privatisation',
      canonical_code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualHk,
      name: TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualListedName,
      event_status: 'in_progress',
      review_status: 'approved',
      announced_at: '2026-12-05',
      offer_price: 9.8,
      description: '全面私有化计划进展公告',
      documents: [{ announced_at: '2026-12-05', title: '联合公告：私有化建议' }],
    },
    102: {
      case_id: 102,
      market: 'CN',
      strategy_type: 'a_cash_offer',
      canonical_code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualCn,
      name: '示例要约标的',
      event_status: 'proposed',
      review_status: 'pending',
      announced_at: '2026-12-06',
      offer_price: 15.2,
      description: '部分要约收购预案',
      documents: [{ announced_at: '2026-12-06', title: '要约收购报告书摘要' }],
    },
  };

  const patchedArbPayloads = [];

  function registerRoutes(app, profileOverride) {
    app.get('/api/me', (_req, res) => {
      res.json(profileOverride || {
        username: 'owner_admin',
        nickname: '站点主理人',
        role: 'admin',
        staff: true,
        accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
        permissions: OWNER_PERMISSIONS,
        capabilities: { admin_panel: true },
      });
    });

    app.get('/api/admin/overview', (_req, res) => {
      res.json({
        totalUsers: 1280,
        todayNewUsers: 19,
        adminUsers: 4,
        disabledUsers: 3,
        totalAccounts: 642,
        totalAsset: 58320000,
      });
    });

    app.get('/api/admin/access/membership/batches', (_req, res) => {
      res.json({
        defaultRoleCode: 'custom.paid_member',
        defaultExpiresDate: '2027-12-31',
        list: [
          {
            id: '11',
            batch_code: 'JOIN2027A',
            title: '2027年度社群会员登记',
            role_code: 'custom.paid_member',
            role_name: '',
            require_approval: true,
            is_active: true,
            membership_expires_at: '2027-12-31T15:59:59.000Z',
            link_expires_at: '2026-12-31T15:59:59.000Z',
            claimed_count: 15,
            max_uses: 500,
            pending_count: 4,
            approved_count: 11,
            config_version: '2',
          },
          {
            id: '10',
            batch_code: 'JOIN2026OLD',
            title: '2026历史停用批次',
            role_code: 'custom.paid_member',
            role_name: '付费社群会员',
            require_approval: true,
            is_active: false,
            membership_expires_at: '2026-12-31T15:59:59.000Z',
            link_expires_at: '2026-01-31T15:59:59.000Z',
            claimed_count: 120,
            max_uses: 200,
            pending_count: 0,
            approved_count: 120,
            config_version: '5',
          },
        ],
      });
    });

    app.get('/api/admin/access/membership/claims', (_req, res) => {
      res.json({
        total: 1,
        list: [{
          id: TOXIC_FIXTURES.UNSAFE_NUMERIC_STRING_ID,
          batch_title: '2027年度社群会员登记',
          submitted_nickname: '稳健投资者小李',
          submitted_phone: '13812345678',
          username: 'investor_li',
          registration_mode: 'existing_user',
          status: 'pending',
          created_at: crossUtcDate,
          duplicate_phone_usernames: [],
        }],
      });
    });

    app.get('/api/admin/holdings-review/requests', (_req, res) => {
      res.json({
        canHandle: true,
        canAssign: true,
        pendingCounts: { mine_pending: 2, unassigned_pending: 1 },
        items: [{
          id: '501',
          member_label: '会员老张',
          username: 'zhang_member',
          coverage_year: 2026,
          status: 'in_review',
          assigned_handler_username: 'owner_admin',
          selected_accounts_count: 2,
          created_at: crossUtcDate,
        }],
      });
    });

    app.get('/api/admin/holdings-review/config/default-handler', (_req, res) => {
      res.json({
        mode: 'default',
        configVersion: '1',
        handler: { username: 'owner_admin', nickname: '站点主理人' },
        eligibleHandlers: [{ username: 'owner_admin', nickname: '站点主理人' }],
      });
    });

    app.get('/api/admin/holdings-review/requests/:id', (req, res) => {
      res.json({
        request: {
          id: req.params.id,
          status: 'in_review',
          coverage_year: 2026,
          member_label: '会员老张',
          username: 'zhang_member',
          draft_revision: 2,
          draft_payload: { overallJudgement: '仓位均衡', stockAnalyses: [] },
          snapshot_payload: {
            schemaVersion: 2,
            selectedAccounts: ['主券商账户-' + TOXIC_FIXTURES.HEX64_ACCOUNT_ID.slice(0, 8)],
            selectedAccountsCount: 1,
            totalNetAssetCny: 300000,
            totalSecuritiesMvCny: 210000,
            totalCashCny: 90000,
            cashRatio: 0.3,
            concentration: { top1: 0.42, top3: 0.7, top5: 0.7 },
            ratioBaseLabel: '占组合净资产比例',
            holdings: [{
              secKey: TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualHk,
              code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualHk,
              name: TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualListedName,
              assetType: 'stock',
              accounts: ['港股主仓'],
              price: 9.25,
              currency: 'HKD',
              fxRate: 0.9215,
              fxDate: '2026-12-05',
              quantity: 10000,
              marketValueCny: 85238.75,
              ratio: 0.2841,
              valuationStatus: 'ok',
            }],
          },
        },
        financialCheck: { hasAlert: false, items: [] },
      });
    });

    app.get('/api/admin/courses', (_req, res) => {
      res.json({
        capabilities: { canManageAny: false, canGradeAny: true },
        items: [{
          id: '301',
          title: '价值投资财报实战',
          status: 'published',
          accessLevel: 'paid_member',
          lessonCount: 8,
          canManage: false,
          canGrade: true,
        }],
      });
    });

    app.get('/api/admin/courses/homeworks', (_req, res) => {
      res.json({
        counts: { submitted: 3, needs_revision: 1, passed: 9, total: 13 },
        items: [{
          id: '901',
          courseId: '301',
          courseTitle: '价值投资财报实战',
          lessonTitle: '第1节 自由现金流',
          studentUsername: 'stu_wang',
          studentNickname: '学员小王',
          status: 'submitted',
          activeAttemptNo: 1,
        }],
      });
    });

    app.get('/api/admin/feedback/todo-count', (_req, res) => {
      res.json({ mine: 2, unassigned: 3, total: 5, unhandled: 5 });
    });

    app.get('/api/admin/feedback', (_req, res) => {
      res.json({
        total: 1,
        items: [{
          id: 228,
          type: 'improvement',
          title: '希望后台导航更紧凑直白',
          status: 'in_progress',
          todoState: 'pending',
          assigneeUsername: 'owner_admin',
          nickname: '热心用户',
          visibility: 'public',
          moderation: 'normal',
          commentCount: 2,
          createdAt: crossUtcDate,
        }],
      });
    });

    app.get('/api/admin/feedback/:id', (req, res) => {
      res.json({
        permissions: { handle: true, assign: true },
        feedback: {
          id: Number(req.params.id),
          type: 'improvement',
          status: 'in_progress',
          moderation: 'normal',
          title: '希望后台导航更紧凑直白',
          description: '去掉生硬英文与数据库状态码',
          nickname: '热心用户',
          revision: 3,
          todoState: 'pending',
          todoWatermark: '19',
          todoRound: 2,
          assigneeUsername: 'owner_admin',
          createdAt: crossUtcDate,
        },
        comments: [],
        events: [
          { eventType: 'create', summary: '', note: '', createdAt: crossUtcDate },
          { eventType: 'admin_update', summary: '转入进行中', note: '已排期改造', createdAt: crossUtcDate },
          { eventType: 'release_rollback', summary: '批次撤回', note: '', createdAt: crossUtcDate },
        ],
      });
    });

    app.get('/api/admin/arbitrage/candidates', (req, res) => {
      const st = String(req.query.status || 'approved');
      const rows = Object.values(arbCases).filter((c) => c.review_status === st);
      res.json({ total: rows.length, rows });
    });

    app.get('/api/admin/arbitrage/:caseId', (req, res) => {
      const found = arbCases[req.params.caseId] || arbCases[101];
      res.json(found);
    });

    app.patch('/api/admin/arbitrage/:caseId', (req, res) => {
      const id = Number(req.params.caseId);
      patchedArbPayloads.push({ id, body: req.body });
      if (arbCases[id]) Object.assign(arbCases[id], req.body);
      res.json({ ok: true, case: arbCases[id] });
    });

    app.get('/api/admin/jobs/overview', (_req, res) => {
      res.json({
        counts: [{ status: 'succeeded', count: 14 }, { status: 'failed', count: 1 }],
        alerts: [{ status: 'sent', count: 2 }],
        health: { emailConfigured: true },
        workers: [{ role: 'worker', status: 'online', last_seen_at: crossUtcDate }],
      });
    });

    app.get('/api/admin/jobs/slots', (_req, res) => {
      res.json({
        list: [{
          slot_id: 77,
          job_code: 'stock_analytics_refresh',
          scheduled_for: crossUtcDate,
          status: 'failed',
          attempt_count: 2,
          max_attempts: 4,
          data_as_of: '2026-12-05',
          last_error: 'timeout of 15000ms exceeded',
          result_summary: { slotExternalCallsTotal: 5, slotExternalCallsLimit: 0 },
        }],
      });
    });

    app.get('/api/admin/jobs/slots/:slotId', (_req, res) => {
      res.json({
        slot_id: 77,
        job_code: 'stock_analytics_refresh',
        scheduled_for: crossUtcDate,
        business_date: '2026-12-05',
        status: 'succeeded',
        freshness_validation: { status: 'not_required', dataAsOf: '2026-12-05', businessDate: '2026-12-05' },
        result_summary: {
          targetDate: '2026-12-05',
          continuationRequired: false,
          continuationCount: 0,
          continuationMaxBatches: 3,
          slotExternalCallsTotal: 5,
          slotExternalCallsLimit: 0,
          pendingStages: [],
        },
        runs: [],
        dependencies: [],
        alerts: [],
        audits: [],
      });
    });

    app.get('/api/admin/jobs', (_req, res) => {
      res.json({
        list: [{ job: 'bond_safety_refresh', status: 'done', started_at: crossUtcDate, finished_at: crossUtcDate, detail: 'ok' }],
        recent: [{ job: 'bond_safety_refresh', status: 'done', trigger_type: 'scheduled', started_at: crossUtcDate, finished_at: crossUtcDate, detail: 'ok' }],
      });
    });

    app.get('/api/admin/jobs/notifications', (req, res) => {
      if (req.query.status === 'history') {
        return res.json({
          list: [{ alert_id: 9, job_code: 'hk_rate', last_seen_at: crossUtcDate, status: 'resolved', summary: '已恢复正常' }],
        });
      }
      res.json({
        list: [{ alert_id: 8, job_code: 'stock_analytics_refresh', last_seen_at: crossUtcDate, status: 'sent', summary: '执行超时告警' }],
      });
    });

    app.get('/api/admin/audit', (_req, res) => {
      res.json({
        modules: Object.keys(realDbConfig.AUDIT_MODULES),
        list: [
          { id: 1, created_at: '2026-12-07 09:15:00', actor: 'owner_admin', action: 'arbitrage_reparse', target: '102', result: 'success', detail: '重跑条款' },
          { id: 2, created_at: '2026-12-07 09:10:00', actor: 'owner_admin', action: 'ks_article_publish', target: '88', result: 'success', detail: '发布笔记' },
          { id: 3, created_at: '2026-12-07 09:05:00', actor: 'owner_admin', action: 'stock_selection_settings', target: 'CN', result: 'success', detail: '更新阈值' },
          { id: 4, created_at: '2026-12-07 09:00:00', actor: 'owner_admin', action: 'future_custom_action', target: 'sys', result: 'success', detail: '未知新动作兜底' },
        ],
      });
    });

    app.get('/api/admin/settings', (_req, res) => {
      res.json({
        register_open: '1',
        register_code: '',
        require_email: '1',
        external_apis: {
          tushare: {
            label: 'Tushare Pro',
            mode: 'auto',
            notify_on_switch: true,
            primary: { configured: true, masked: 'ts_****99' },
            backup: { configured: false, masked: '' },
            test_results: {},
            circuits: [{ api_name: '*', source_role: 'primary', error_code: 'rate_limited', detail: 'rate_limited' }],
            endpoint_policies: [
              { source_code: 'tushare', api_name: '*', credential_profile: 'primary', permission_status: 'unknown', internal_per_minute_limit: 180, internal_daily_limit: 50000, max_concurrency: 2, min_interval_ms: 200, enabled: true },
              { source_code: 'tushare', api_name: 'cb_daily', credential_profile: 'primary', permission_status: 'granted', internal_per_minute_limit: 60, internal_daily_limit: 5000, max_concurrency: 1, min_interval_ms: 300, enabled: true },
            ],
          },
        },
      });
    });

    app.get('/api/admin/access/roles', (_req, res) => {
      res.json({
        ownerRole: 'role.site_owner',
        permissions: {
          'system.overview_read': { feature: '后台总览', scope: 'admin', label: '查看管理后台总览' },
          'notes.write_own': { feature: '投资笔记', scope: 'frontend', label: '撰写与管理自己的投资笔记' },
          'benchmark.publish': { feature: '仓位对比', scope: 'frontend', label: '发布持仓标杆组合' },
        },
        assignablePermissions: ['notes.write_own', 'benchmark.publish'],
        roles: [{
          code: 'role.site_owner',
          name: '站点所有者',
          kind: 'builtin',
          is_active: true,
          member_count: 1,
          config_version: '2',
          description: '拥有站点全部管理授权',
          permissions: ['system.overview_read', 'notes.write_own'],
        }],
      });
    });

    app.get('/api/admin/access/members', (_req, res) => {
      res.json({
        total: 1,
        list: [{
          username: 'owner_admin',
          nickname: '站点主理人',
          status: 'active',
          roles: ['role.site_owner'],
          permissions: ['benchmark.publish', 'notes.write_own'],
        }],
      });
    });

    app.get('/api/admin/access/audit', (_req, res) => {
      res.json({
        list: [{
          id: 1,
          created_at: crossUtcDate,
          actor: 'owner_admin',
          action: 'access_member_roles',
          target: 'investor_li',
          detail: '分配付费社群会员角色',
        }],
      });
    });

    app.get('/api/admin/access/classrooms', (_req, res) => {
      res.json({
        total: 1,
        items: [{
          classroom_id: '88',
          classroom_code: 'CLS2026',
          title: '价值投资秋季沙盘',
          created_by_username: 'teacher_a',
          owner_username: 'teacher_a',
          status: 'lobby',
        }],
      });
    });

    app.get('/api/admin/notifications/batches', (_req, res) => {
      res.json({
        total: 1,
        items: [{
          id: '61',
          title: '年度策略直播提醒',
          audienceMode: 'all',
          status: 'completed',
          snapshotCount: 10,
          deliveredCount: 8,
          skippedCount: 2,
          failedCount: 0,
          pendingCount: 0,
          createdAt: crossUtcDate,
        }],
      });
    });

    app.get('/api/admin/notifications/batches/:id', (req, res) => {
      res.json({
        batch: {
          id: req.params.id,
          title: '年度策略直播提醒',
          audienceMode: 'all',
          status: 'completed',
          revision: 1,
          dispatchSlotId: 'slot-88',
          dispatchGeneration: 1,
          scanRound: 1,
        },
        counts: { total: 10, delivered: 8, read: 5, skipped: 2, failed: 0, pending: 0 },
        countsMatch: true,
      });
    });

    app.get('/api/admin/notifications/batches/:id/recipients', (_req, res) => {
      res.json({
        total: 1,
        items: [{
          id: '9001',
          recipientUsername: 'old_disabled_user',
          status: 'skipped',
          skipReason: 'disabled',
          deliveredAt: null,
          readAt: null,
        }],
      });
    });

    app.get('/api/admin/analytics/:section', (req, res) => {
      const sec = req.params.section;
      if (sec === 'activity') {
        return res.json({
          ok: true,
          fromDate: '2026-12-01',
          toDate: '2026-12-06',
          comparisonLabel: '此前 6 天',
          coverage: { status: 'complete', statusLabel: '数据完整' },
          metrics: {
            registeredUsersActive: { value: 620, delta: 12 },
            registeredUsersNew: { value: 45, delta: 3 },
            visitorUv: { value: 3400, delta: 120 },
            effectiveDurationSec: { medianSec: 95, avgSec: 120 },
            featureKeyCompletions: { users: 88, count: 140 },
            recent5mVisitors: { value: 18, registeredUsers: 6 },
          },
          summary: [{ text: '今日截至当前，620 人有效使用，比上周同期多 12 人。', filter: { tab: 'features', feature: 'stock_selection' } }],
          dailySeries: [{ bizDate: '2026-12-06', activeRegisteredUsers: 180, visitors: 520, pv: 1500, successCount: 25, avgDurationSec: 95 }],
          hourly: [{ hour: 9, label: '09:00', visitors: 80, pageViews: 200 }],
          segments: [{ segment: 'steady', label: '稳定活跃（近7天2–4天）', users: 310 }],
          versions: [{ version: '0.9.6.46', date: '2026-12-06', highlights: ['运营分析 2.0 上线'] }],
        });
      }
      if (sec === 'features') {
        return res.json({
          ok: true,
          coverage: { status: 'complete', statusLabel: '数据完整' },
          features: [{ featureKey: 'stock_selection', label: '股票筛选', statusLabel: '已采集', activeUsers: 220, visitorCount: 600, actionCount: 410, medianDurationSec: 95, completedUsers: 88, completionRate: { display: '40.0%' } }],
          quadrant: { ready: false, reason: '样本功能不足 4 个，暂不划分四象限' },
          actions: [{ actionCode: 'stock_selection_filter', actionLabel: '应用股票筛选', featureLabel: '股票筛选', uniqueSubjects: 220, totalCount: 410, successCount: 88, failureCount: 0 }],
        });
      }
      if (sec === 'retention') {
        return res.json({
          ok: true,
          coverage: { status: 'complete', statusLabel: '数据完整' },
          cohortDefinition: '按选定区间内首次产生有效使用的注册账号入组',
          summaryOffsets: { d1: { display: '45.0%', numerator: 18, denominator: 40 }, d7: { display: '观察中', numerator: 0, denominator: 0, pendingCohort: 40 } },
          cohorts: [],
          comparisons: [],
          newUserActivation: { registeredUsers: 45, activatedWithin7d: 30, revisitedAfterActivation: 18, activationRate: { display: '66.7%' } },
        });
      }
      if (sec === 'overview') {
        return res.json({
          ok: true,
          range: '30d',
          coverage: { status: 'complete' },
          summary: { pv: 15200, uv: 3400, active_visitors: 18, sessions: 5100, logged_users: 620, new_registrations: 45, pending_exceptions: 0, watchlist_adds: 88 },
          daily: [{ day: '2026-12-06', pv: 520, uv: 180 }],
          topPages: [{ page_key: 'stock.selection', pv: 2100, uv: 600, entries: 320, avg_duration_sec: 95 }],
          devices: [{ device_type: 'desktop', pv: 11000 }, { device_type: 'mobile', pv: 4200 }],
        });
      }
      if (sec === 'traffic') {
        return res.json({
          ok: true,
          range: '30d',
          coverage: { status: 'complete' },
          sources: [{ source_domain: '直接访问', pv: 15200, uv: 3400 }],
          entries: [{ entry: 'direct', pv: 9000, uv: 2100 }],
          sessions: [{ day: '2026-12-06', sessions: 300, logged_users: 90 }],
          pages: [{ page_key: 'stock.selection', pv: 2100, uv: 600, entry_count: 320, avg_duration_sec: 95 }],
        });
      }
      if (sec === 'behavior') {
        return res.json({
          ok: true,
          range: '30d',
          coverage: { status: 'complete' },
          events: [{ event_name: 'feature_action', users: 180, count: 420 }],
          recent: [],
          recentAggregated: [{ event_name: 'feature_action', page_key: 'stock.selection', count: 12, visitors: 8 }],
        });
      }
      if (sec === 'runtime') {
        return res.json({
          ok: true,
          range: '30d',
          coverage: { status: 'complete' },
          dependency: { database: { status: 'ok' }, redis: { status: 'not_configured' }, worker: { status: 'ok' } },
          process: { rss_mb: 168 },
          summary: [{ layer: 'nginx', request_count: 12000, status_429: 2, status_5xx: 0, p50_ms: 14, p95_ms: 82, slow_requests: 3 }],
          rows: [{ bucket_start: crossUtcDate, layer: 'app', route_key: '__event_loop__', request_count: 60, status_429: 0, status_5xx: 0, p50_ms: 2, p95_ms: 9, slow_requests: 0, coverage_status: 'complete' }],
        });
      }
      res.json({
        ok: true,
        range: '30d',
        coverage: { status: 'complete' },
        config: { enabled: true, secretConfigured: true, retentionDays: 90, nginxConfigured: true, enabledAt: crossUtcDate },
        events: { count: 20480, first_received_at: crossUtcDate, last_received_at: crossUtcDate, no_visitor_key: 0, guest_events: 4000, internal_events: 120 },
        runtime: { row_count: 1440, last_bucket: crossUtcDate },
        dependency: { database: { status: 'ok' }, redis: { status: 'not_configured' }, worker: { status: 'ok' } },
        nginxCursor: { last_error: '' },
        datasets: [
          { dataset_code: 'pb_projection', scope_key: 'CN', earliest_data_as_of: '2020-01-31', latest_data_as_of: '2026-11-30', is_stale: false, row_count: 5120 },
          { dataset_code: 'unmapped_future_dataset_v2', scope_key: 'HK', earliest_data_as_of: '2024-01-01', latest_data_as_of: '2026-12-05', is_stale: false, row_count: 300 },
        ],
        quality: [],
        jobs: [{ status: 'succeeded', count: 14 }],
        alerts: [],
        budgets: [],
        circuits: [],
      });
    });

    app.get('/api/feedback/unread-count', (_req, res) => res.json({ count: 0 }));
    app.get('/api/notifications/unread-count', (_req, res) => res.json({ count: 0 }));
  }

  return { registerRoutes, patchedArbPayloads };
}

let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed += 1;
    console.error('  ✗ ' + name + '\n    ' + (err && err.stack ? err.stack : err));
  }
}

(async () => {
  console.log('=== 管理后台 UI 重构与文案白话化跨层接缝回归测试 ===');

  await runCase('ADMIN-UI-01 四组紧凑侧栏、折叠持久化、获权待办角标、融合顶栏与三层高密度总览工作台', async () => {
    const { registerRoutes } = buildAdminExpressFixtures();
    // 校验生产者（server/db/config.js AUDIT_MODULES）与审计接口返回结构一致
    assertProducerConsumerShape(
      { modules: Object.keys(realDbConfig.AUDIT_MODULES), list: [] },
      { modules: ['user', 'access'], list: [] },
      'GET /api/admin/audit payload shape'
    );

    await withExpressBridge((app) => registerRoutes(app), async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env, () => {
          const ov = env.document.getElementById('view-overview');
          return Boolean(ov && ov.textContent.includes('平台总用户') && ov.textContent.includes('重新解析套利公告'));
        });
        assertSettledUI(env, { statusSelectors: ['#admin-topbar-status'] });

        const { document: doc, window: win } = env;
        const groups = Array.from(doc.querySelectorAll('.admin-menu-group'));
        assert.strictEqual(groups.length, 4, '左侧导航须收敛为 4 个业务分组');
        assert.deepStrictEqual(
          groups.map((g) => g.querySelector('.admin-menu-group-label').textContent.trim()),
          ['总览与看板', '会员与服务', '内容与投研', '数据与系统']
        );
        const items = Array.from(doc.querySelectorAll('.admin-menu-item'));
        assert.strictEqual(items.length, 15, '15 个一级菜单视图契约（含独立系统健康入口）必须完整保留');
        assert.ok(items.every((i) => i.querySelector('.admin-menu-icon svg') && i.querySelector('.admin-menu-text')), '每项菜单均须挂载线性 SVG 图标与文本容器');

        // 获权待办角标与顶栏后台任务进程健康状态（白话中文，无 Worker/online 裸英文；#229 套利已自动审核不显示角标）
        assert.strictEqual(doc.querySelector('[data-menu-badge="membership"]').textContent, '4');
        assert.strictEqual(doc.querySelector('[data-menu-badge="holdings-review"]').textContent, '3');
        assert.strictEqual(doc.querySelector('[data-menu-badge="courses"]').textContent, '3');
        assert.strictEqual(doc.querySelector('[data-menu-badge="feedback"]').textContent, '5');
        assert.strictEqual(doc.querySelector('[data-menu-badge="arbitrage"]').hidden, true, '#229 套利已自动审核，侧栏不得展示待审角标');
        const jobsBadge = doc.querySelector('[data-menu-badge="jobs"]');
        assert.strictEqual(jobsBadge.textContent, '3', '任务异常角标须为异常计划数(1) + 活动告警组数(2) = 3');
        assert.ok(jobsBadge.classList.contains('admin-menu-badge--danger'), '任务异常角标须使用红色警示态');

        const topbarStatus = doc.getElementById('admin-topbar-status').textContent;
        assert.ok(topbarStatus.includes('后台任务进程：正常'), '顶栏须展示白话中文任务进程状态');
        assert.ok(!/Worker|online/i.test(topbarStatus), '顶栏不得残留 Worker/online 英文状态码');

        // 桌面侧栏折叠/展开交互与 localStorage 持久化
        const shell = doc.getElementById('admin-shell');
        const collapseBtn = doc.getElementById('admin-sidebar-toggle');
        userEvents.click(win, collapseBtn);
        assert.ok(shell.classList.contains('is-sidebar-collapsed'), '点击折叠按钮后应进入 64px 窄侧栏态');
        assert.strictEqual(win.localStorage.getItem('admin.sidebarCollapsed'), '1');
        userEvents.click(win, collapseBtn);
        assert.ok(!shell.classList.contains('is-sidebar-collapsed'), '再次点击应恢复展开态');
        assert.strictEqual(win.localStorage.getItem('admin.sidebarCollapsed'), '0');

        // 三层高密度总览工作台：核心指标横条 + 待办速办卡 + 今日任务健康度/最近操作双栏
        const overviewText = doc.getElementById('view-overview').textContent;
        assert.ok(overviewText.includes('平台总用户') && overviewText.includes('后台管理人员') && overviewText.includes('拥有后台管理权限'));
        assert.ok(!overviewText.includes('role=admin'), '总览页不得暴露底层 role=admin 字段写法');
        assert.ok(overviewText.includes('计划总数') && overviewText.includes('等待复查'), '总览左栏须展示今日自动任务健康度汇总');
        assert.ok(overviewText.includes('重新解析套利公告') && overviewText.includes('发布投资笔记') && overviewText.includes('修改选股策略参数'), '总览最近后台操作必须翻译为直白中文');
        assert.ok(!overviewText.includes('arbitrage_reparse') && !overviewText.includes('ks_article_publish'), '总览不得裸露审计 snake_case 代码');

        // #229：套利已自动审核，总览不渲染「套利候选待审核」速办卡；点击「用户反馈待处理」速办卡直达未处理列表并联动顶栏分组面包屑
        assert.strictEqual(doc.querySelector('.admin-todo-card[data-arg1="arbitrage"]'), null, '#229 套利不再出现在人工待办速办卡');
        const fbTodoCard = doc.querySelector('.admin-todo-card[data-arg1="feedback"]');
        assert.ok(fbTodoCard, '应渲染用户反馈待处理速办卡片');
        userEvents.click(win, fbTodoCard);
        await settle(3);
        assert.ok(doc.getElementById('view-feedback').classList.contains('active'), '点击速办卡须切换到反馈管理视图');
        assert.strictEqual(doc.getElementById('fba-status').value, 'new', '#232 反馈速办卡必须直达「未处理」筛选');
        assert.strictEqual(doc.getElementById('admin-group-title').textContent.trim(), '会员与服务');
        assert.strictEqual(doc.getElementById('admin-title').textContent, '反馈管理');
      } finally {
        env.close();
      }
    });
  });

  await runCase('ADMIN-UI-02 细粒度权限隔离：单一助教权限自动隐藏空白分组且零越权 403 请求', async () => {
    let unauthorizedHits = 0;
    await withExpressBridge((app) => {
      app.get('/api/me', (_req, res) => {
        res.json({
          username: 'course_ta',
          nickname: '课程助教',
          role: 'user',
          staff: true,
          accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
          permissions: ['course.grade'],
          capabilities: { course_grade: true },
        });
      });
      app.get('/api/admin/courses', (_req, res) => {
        res.json({
          capabilities: { canManageAny: false, canGradeAny: true },
          items: [{ id: '301', title: '财报实战课', status: 'published', accessLevel: 'paid_member', lessonCount: 6, canManage: false, canGrade: true }],
        });
      });
      app.get('/api/admin/courses/homeworks', (_req, res) => {
        res.json({ counts: { submitted: 2, needs_revision: 0, passed: 5, total: 7 }, items: [] });
      });
      app.get('/api/feedback/unread-count', (_req, res) => res.json({ count: 0 }));
      app.get('/api/notifications/unread-count', (_req, res) => res.json({ count: 0 }));
      app.use('/api/admin', (_req, res) => {
        unauthorizedHits += 1;
        res.status(403).json({ error: '越权请求' });
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        assertSettledUI(env);
        const { document: doc, window: win } = env;

        assert.strictEqual(unauthorizedHits, 0, '侧栏角标汇总严禁请求当前角色未获权的后台接口');
        const visibleGroups = Array.from(doc.querySelectorAll('.admin-menu-group'))
          .filter((g) => !g.hidden && win.getComputedStyle(g).display !== 'none');
        assert.strictEqual(visibleGroups.length, 1, '仅含课程权限的助教应只显示「会员与服务」1 个分组，其余 3 个空组自动隐藏');
        assert.strictEqual(visibleGroups[0].getAttribute('data-menu-group'), 'service');
        assert.ok(doc.getElementById('view-courses').classList.contains('active'), '无总览权限账号应自动落到首个获权视图 courses');
        assert.strictEqual(doc.querySelector('#view-courses .crs-header-title'), null, '融合顶栏已展示标题时，课程工作台内部不再重复渲染大号 h2 标题');
      } finally {
        env.close();
      }
    });
  });

  await runCase('ADMIN-UI-03 自动任务四表分段切换、任务详情白话化与数据运维双向联动', async () => {
    const { registerRoutes } = buildAdminExpressFixtures();
    await withExpressBridge((app) => registerRoutes(app), async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;

        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="jobs"]'));
        await settle(4);
        assertSettledUI(env, { statusSelectors: ['#job-worker-status'] });

        const workerStatus = doc.getElementById('job-worker-status').textContent;
        assert.ok(workerStatus.includes('后台任务进程：运行正常'), '自动任务页须展示白话任务进程状态');
        assert.ok(!/Worker|online/i.test(workerStatus), '不得残留 Worker 心跳或 (online)');

        // 四张表 DOM 同时挂载但按分段标签显隐，消除 >3000px 纵向滚屏
        const panelOf = (key) => doc.querySelector(`[data-jobs-panel="${key}"]`);
        assert.strictEqual(panelOf('slots').hidden, false);
        assert.strictEqual(panelOf('alerts').hidden, true);
        assert.strictEqual(win.getComputedStyle(panelOf('alerts')).display, 'none');

        userEvents.click(win, doc.querySelector('[data-jobs-tab="alerts"]'));
        assert.strictEqual(panelOf('slots').hidden, true);
        assert.strictEqual(panelOf('alerts').hidden, false);
        assertSettledUI(env);

        userEvents.click(win, doc.querySelector('[data-jobs-tab="slots"]'));
        // 打开任务槽位详情弹窗，核查 0 上限与水位校验白话文案
        userEvents.click(win, doc.querySelector('#jobs-slots-tbody [data-act="openJobSlotDetail"]'));
        await settle(3);
        const modalText = doc.getElementById('admin-modal-body').textContent;
        assert.ok(modalText.includes('外部接口请求 5 次（未设固定上限）'), '0 上限不得渲染为令人误解的 5/0');
        assert.ok(modalText.includes('无需核对数据日期'), 'not_required 须显示为无需核对数据日期而非生硬水位术语');
        assert.ok(!modalText.includes('槽位调用 5/0') && !modalText.includes('不需要水位校验'));
        userEvents.click(win, doc.querySelector('#admin-modal .modal-close'));

        // 自动任务 <-> 数据运维 快捷互跳
        userEvents.click(win, doc.querySelector('#view-jobs [data-act="adminSwitchViewAct"][data-arg1="ops"]'));
        await settle(3);
        assert.ok(doc.getElementById('view-ops').classList.contains('active'));
        const opsText = doc.getElementById('view-ops').textContent;
        assert.ok(opsText.includes('由外部数据源每日自动同步') && !opsText.includes('us_tycr.y10'), '数据运维页不得暴露上游表字段名 us_tycr.y10');
        userEvents.click(win, doc.querySelector('#view-ops [data-act="adminSwitchViewAct"][data-arg1="jobs"]'));
        await settle(3);
        assert.ok(doc.getElementById('view-jobs').classList.contains('active'));
      } finally {
        env.close();
      }
    });
  });

  await runCase('ADMIN-UI-04 全模块文案白话化与紧凑交互闭环（套利/审计/设置/权限/会员/持仓/反馈/通知/网站数据）', async () => {
    const { registerRoutes, patchedArbPayloads } = buildAdminExpressFixtures();
    await withExpressBridge((app) => registerRoutes(app), async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;

        // 1. 套利审核：分段切换待审核 + 中文枚举展示 + 条款编辑下拉白话化与真实 PATCH 写回
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="arbitrage"]'));
        await settle(3);
        let arbText = doc.getElementById('view-arbitrage').textContent;
        assert.ok(arbText.includes('港股') && arbText.includes('港股私有化') && arbText.includes('进行中') && arbText.includes('已通过'));
        assert.ok(!arbText.includes('hk_privatisation') && !arbText.includes('in_progress'));

        userEvents.click(win, doc.querySelector('[data-arb-tab="pending"]'));
        await settle(3);
        arbText = doc.getElementById('view-arbitrage').textContent;
        assert.ok(arbText.includes('A股现金要约') && arbText.includes('方案提议') && arbText.includes('待审核'));
        assert.ok(!arbText.includes('a_cash_offer'));

        userEvents.click(win, doc.querySelector('#arb-admin-tbody [data-act="adminArbDetail"]'));
        await settle(3);
        userEvents.click(win, doc.querySelector('#admin-modal-actions [data-act="openArbEditForm"]'));
        await settle(2);
        const strategySel = doc.getElementById('arb-edit-strategy_type');
        const optionLabels = Array.from(strategySel.options).map((o) => o.textContent);
        assert.deepStrictEqual(optionLabels, ['A股现金要约', 'A股换股合并', '港股私有化', '港股供股权']);
        userEvents.selectOption(win, strategySel, 'a_share_swap');
        userEvents.click(win, doc.querySelector('#admin-modal-actions [data-act="submitArbEdit"]'));
        await settle(3);
        assert.strictEqual(patchedArbPayloads.length, 1);
        assert.strictEqual(patchedArbPayloads[0].body.strategy_type, 'a_share_swap', '下拉展示中文但提交给后端的枚举值必须保持协议兼容');

        // 2. 操作日志：全部 20 个后端 AUDIT_MODULES 100% 映射中文 + 动作码零 snake_case 裸露
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="audit"]'));
        await settle(3);
        const moduleOpts = Array.from(doc.getElementById('audit-filter-module').options).map((o) => o.textContent);
        assert.ok(moduleOpts.every((txt) => /[\u4e00-\u9fa5]/.test(txt)), `操作日志模块筛选不得出现英文键名: ${moduleOpts.join(', ')}`);
        const auditActionTexts = Array.from(doc.querySelectorAll('#audit-tbody tr td:nth-child(3)')).map((td) => td.textContent.trim());
        assert.deepStrictEqual(auditActionTexts, ['重新解析套利公告', '发布投资笔记', '修改选股策略参数', '后台管理操作']);
        assert.ok(auditActionTexts.every((t) => !/[a-z]+_[a-z]+/i.test(t)), `操作日志动作列不得裸露 snake_case 动作码: ${auditActionTexts.join(', ')}`);

        // 3. 系统设置：分段页签 + 外部数据源双栏配置 + 权限状态与通配接口白话化
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="settings"]'));
        await settle(3);
        userEvents.click(win, doc.querySelector('.settings-tab[data-tab="external-api"]'));
        await settle(2);
        const extPanel = doc.querySelector('[data-panel="external-api"]');
        assert.strictEqual(extPanel.hidden, false);
        assert.ok(extPanel.querySelector('.admin-settings-split'), '外部数据源凭据须使用桌面双栏布局');
        const extText = extPanel.textContent;
        assert.ok(extText.includes('主接口密钥') && extText.includes('全部接口（默认）') && extText.includes('待验证') && extText.includes('已开通'));
        assert.ok(!extText.includes('unknown'), '接口策略表不得直接渲染英文 unknown');

        // 4. 账号与权限：角色权限徽章中文优先 + 授权记录动作与课堂状态中文 + B 类密码框防自动填充契约
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="access"]'));
        await settle(3);
        userEvents.click(win, doc.querySelector('[data-access-action="reset-password"]'));
        const pwdInput = doc.getElementById('access-reset-pwd-input');
        assert.strictEqual(pwdInput.getAttribute('type'), 'text');
        assert.strictEqual(pwdInput.getAttribute('data-autofill-secret'), 'true');
        assert.ok(pwdInput.classList.contains('ui-secret-input'));
        userEvents.click(win, doc.querySelector('#admin-modal .modal-close'));

        userEvents.click(win, doc.querySelector('[data-access-tab="roles"]'));
        await settle(3);
        const rolesText = doc.getElementById('view-access').textContent;
        assert.ok(rolesText.includes('查看管理后台总览') && rolesText.includes('撰写与管理自己的投资笔记') && rolesText.includes('第 2 版'));
        assert.ok(!rolesText.includes('system.overview_read') && !rolesText.includes('role.site_owner'), '角色表主文案不得裸露英文权限码与角色代码');

        userEvents.click(win, doc.querySelector('[data-access-tab="audit"]'));
        await settle(3);
        const accessAuditText = doc.getElementById('view-access').textContent;
        assert.ok(accessAuditText.includes('调整成员角色') && accessAuditText.includes('准备大厅'));
        assert.ok(!accessAuditText.includes('access_member_roles') && !/\blobby\b/.test(accessAuditText));

        // 5. 社群会员：默认折叠已停用批次 + 白话导出文案
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="membership"]'));
        await settle(3);
        let msText = doc.getElementById('view-membership').textContent;
        assert.ok(msText.includes('导出已通过名单（表格）') && !msText.includes('CSV'));
        assert.ok(!doc.querySelector('#view-membership table').textContent.includes('2026历史停用批次'), '已停用批次默认应折叠收起，把首屏留给待核对名单');
        userEvents.click(win, doc.querySelector('[data-ms-act="toggle-show-inactive"]'));
        assert.ok(doc.querySelector('#view-membership table').textContent.includes('2026历史停用批次'), '点击展开按钮后应显示已停用批次');

        // 6. 持仓分析工作台：默认接单人并入单行工具栏 + 详情集中度/汇率白话中文
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="holdings-review"]'));
        await settle(3);
        const hrListText = doc.getElementById('view-holdings-review').textContent;
        assert.ok(doc.querySelector('#view-holdings-review .hr-default-handler-inline'), '默认接单人配置须并入顶部单行工具条');
        assert.ok(hrListText.includes('按系统默认接单人') && !hrListText.includes('优先 daicunzai'));
        userEvents.click(win, doc.querySelector('[data-hr-wb="open"]'));
        await settle(3);
        const hrDetailText = doc.getElementById('view-holdings-review').textContent;
        assert.ok(hrDetailText.includes('前1 / 前3 / 前5 大重仓占比') && !hrDetailText.includes('Top1/Top3/Top5'));
        const priceSpan = doc.querySelector('#view-holdings-review td span[title*="兑人民币汇率"]');
        assert.ok(priceSpan && priceSpan.getAttribute('title').includes('港元兑人民币汇率'), '计价悬浮说明须使用港元兑人民币汇率而非 HKD/CNY');

        // 7. 用户反馈：详情修订次数、留言序号与处理历史事件码全面中文化
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="feedback"]'));
        await settle(3);
        userEvents.click(win, doc.querySelector('[data-fbadmin-act="detail"]'));
        await settle(3);
        const fbModalText = doc.getElementById('admin-modal-body').textContent;
        assert.ok(fbModalText.includes('第 3 次修订') && fbModalText.includes('最新留言序号：#19'));
        assert.ok(fbModalText.includes('提交反馈') && fbModalText.includes('后台更新状态') && fbModalText.includes('发布批次撤回重开'));
        assert.ok(!fbModalText.includes('revision 3') && !fbModalText.includes('admin_update') && !fbModalText.includes('release_rollback'));
        userEvents.click(win, doc.querySelector('#admin-modal .modal-close'));

        // 8. 群发通知：左右分栏容器 + 白话投递统计与折叠技术参数
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="notifications"]'));
        await settle(3);
        assert.ok(doc.querySelector('#view-notifications .an-workbench'), '群发通知须渲染左右双栏工作台容器');
        assert.ok(doc.getElementById('view-notifications').textContent.includes('目标人数 / 已送达 / 跳过 / 失败 / 待发'));
        userEvents.click(win, doc.querySelector('[data-act="adminNotifDetail"]'));
        await settle(3);
        const notifModal = doc.getElementById('admin-modal-body');
        assert.ok(notifModal.textContent.includes('目标人数 10 / 已送达 8 / 已读 5'));
        assert.ok(notifModal.textContent.includes('账号已停用') && !/\bdisabled\b/.test(notifModal.textContent));
        const techDetails = notifModal.querySelector('details');
        assert.ok(techDetails && !techDetails.open, '槽位/代次/扫描轮次等底层技术参数默认应折叠在详情中');
        userEvents.click(win, doc.querySelector('#admin-modal .modal-close'));

        // 9. 数据分析（运营驾驶舱 + 访客与来源）与独立「系统健康」（运行状态 + 数据健康）：
        //    去 PV/UV/P50/P95/Nginx/Redis/Worker + 新数据集白话字典与未知代码中文兜底 + 底部口径说明默认折叠
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="analytics"]'));
        await settle(4);
        const cockpitText = doc.getElementById('analytics-panel').textContent;
        assert.ok(cockpitText.includes('有效使用登录用户') && cockpitText.includes('股票筛选'), '数据分析驾驶舱应展示运营指标与中文功能名');
        userEvents.click(win, doc.querySelector('[data-analytics-tab="visitors"]'));
        await settle(4);
        const anOvText = doc.getElementById('analytics-panel').textContent;
        assert.ok(anOvText.includes('页面浏览次数') && anOvText.includes('独立访客人数（估计）') && anOvText.includes('股票筛选'));
        assert.ok(!anOvText.includes('（PV）') && !anOvText.includes('（UV）') && !anOvText.includes('stock.selection'));

        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="system-health"]'));
        await settle(4);
        const anRtText = doc.getElementById('analytics-health-panel').textContent;
        assert.ok(anRtText.includes('常规耗时（中位数，毫秒）') && anRtText.includes('网关层') && anRtText.includes('主程序响应流畅度') && anRtText.includes('高速缓存服务'));
        assert.ok(!/P50|P95|Redis|Worker|边缘层/.test(anRtText));

        userEvents.click(win, doc.querySelector('[data-health-tab="data-health"]'));
        await settle(4);
        const healthPanel = doc.getElementById('analytics-health-panel');
        const anHealthText = healthPanel.textContent;
        assert.ok(anHealthText.includes('市净率月度预测汇总') && anHealthText.includes('A股') && anHealthText.includes('港股') && anHealthText.includes('其他数据集'));
        assert.ok(!anHealthText.includes('pb_projection') && !anHealthText.includes('unmapped_future_dataset_v2'), '数据健康表不得裸露未登记的英文 snake_case 数据集代码');
        const legendDetails = healthPanel.querySelector('details.analytics-legend-details');
        assert.ok(legendDetails && !legendDetails.open, '底部静态指标口径说明默认应处于折叠态');

        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  await runCase('ADMIN-UI-05 (F-01/F-05) 后台进程心跳顶栏与任务页同源判定矩阵 + 后台员工有效授权SQL与异常合计口径', async () => {
    // 1. 核查 server/db/jobs.js 与 server/services/accessControl.js 的后台员工统计口径完全同源
    const capturedQueries = [];
    const { jobsMod, accessMod } = withStubbedDbConnection(
      async (sql, params) => {
        capturedQueries.push({ sql: String(sql), params });
        if (/auth_member_roles/i.test(String(sql))) return { rows: [{ c: 7 }] };
        if (/total_asset/i.test(String(sql))) return { rows: [{ s: 120000 }] };
        return { rows: [{ c: 20 }] };
      },
      () => {
        const jobsPath = path.join(ROOT, 'server', 'db', 'jobs.js');
        const accessPath = path.join(ROOT, 'server', 'services', 'accessControl.js');
        delete require.cache[jobsPath];
        delete require.cache[accessPath];
        return { jobsMod: require(jobsPath), accessMod: require(accessPath) };
      }
    );
    assert.deepStrictEqual(
      Array.from(jobsMod.DEFAULT_ADMIN_PERMISSIONS).slice().sort(),
      accessMod.adminPermissionCodes().slice().sort(),
      'jobs.DEFAULT_ADMIN_PERMISSIONS 必须与 accessControl.adminPermissionCodes() 完全一致'
    );
    const ovSummary = await jobsMod.adminOverview(accessMod.adminPermissionCodes());
    assert.strictEqual(ovSummary.adminUsers, 7);
    const staffQuery = capturedQueries.find((q) => /auth_member_roles/i.test(q.sql));
    assert.ok(staffQuery, 'adminOverview 必须基于 auth_member_roles / auth_roles / auth_role_permissions 统计有效员工');
    assert.ok(!capturedQueries.some((q) => /WHERE\s+role\s*=\s*'admin'/i.test(q.sql)), 'adminOverview 严禁沿用旧 WHERE role=\'admin\' 口径');
    assert.ok(/ar\.is_active\s*=\s*TRUE/i.test(staffQuery.sql) && /mr\.expires_at\s*>\s*now\(\)/i.test(staffQuery.sql) && /mr\.subject_id\s*=\s*u\.subject_id/i.test(staffQuery.sql));

    // 2. 浏览器顶栏与任务页同源校验 7 种 Worker 状态场景（在线/超时/停止/无心跳/Web新心跳冲突/仅Web无Worker/重载恢复）
    let currentWorkers = [
      // Web 心跳时间更新、状态正常，但 Worker 心跳已 stale —— 绝不能被 Web 心跳掩盖误报「正常」
      { role: 'web', status: 'running', last_seen_at: '2026-12-08T01:05:00.000Z' },
      { role: 'worker', status: 'stale', last_seen_at: '2026-12-08T00:40:00.000Z' },
    ];
    let currentCounts = [{ status: 'succeeded', count: 10 }, { status: 'failed', count: 2 }, { status: 'degraded', count: 1 }];
    let currentAlerts = [{ status: 'sent', count: 4 }];

    await withExpressBridge((app) => {
      const { registerRoutes } = buildAdminExpressFixtures();
      app.get('/api/admin/jobs/overview', (_req, res) => {
        res.json({
          counts: currentCounts,
          alerts: currentAlerts,
          health: { emailConfigured: true },
          workers: currentWorkers,
        });
      });
      registerRoutes(app);
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html?view=jobs',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;
        const topbarEl = doc.getElementById('admin-topbar-status');

        // 场景 A：较新的 Web 心跳 + Worker stale 冲突 + 两类异常同时非零（badSlots=3, alertGroups=4 => 角标=7）
        assert.strictEqual(doc.querySelector('[data-menu-badge="jobs"]').textContent, '7', '异常任务(2+1) + 告警组(4) 角标须为合计 7');
        assert.ok(topbarEl.textContent.includes('后台任务进程：响应超时'), 'Web 正常但 Worker 超时时，顶栏必须报响应超时而非正常: ' + topbarEl.textContent);
        assert.ok(topbarEl.querySelector('.admin-status-dot--danger'), '超时态顶栏圆点须为红色警示');
        assert.ok(doc.getElementById('job-worker-status').textContent.includes('后台任务进程：响应超时'), '任务页与顶栏须同报响应超时');

        // 场景 B：正常停止 stopped
        currentWorkers = [{ role: 'worker', status: 'stopped', last_seen_at: '2026-12-08T01:06:00.000Z' }];
        userEvents.click(win, doc.querySelector('.admin-refresh-btn'));
        await settle(4);
        assert.ok(topbarEl.textContent.includes('后台任务进程：已停止'), 'stopped 顶栏须显示已停止: ' + topbarEl.textContent);
        assert.ok(doc.getElementById('job-worker-status').textContent.includes('后台任务进程：已停止'), 'stopped 任务页须显示已停止');

        // 场景 C：仅有 Web 心跳、无 Worker 心跳 / 空心跳
        currentWorkers = [{ role: 'web', status: 'running', last_seen_at: '2026-12-08T01:07:00.000Z' }];
        userEvents.click(win, doc.querySelector('.admin-refresh-btn'));
        await settle(4);
        assert.ok(topbarEl.textContent.includes('后台任务进程：未响应'), '无 Worker 心跳时顶栏须显示未响应');
        assert.strictEqual(doc.getElementById('job-worker-status').textContent.trim(), '未检测到后台任务进程响应');

        // 场景 D：Worker 恢复 running 在线
        currentWorkers = [
          { role: 'web', status: 'running', last_seen_at: '2026-12-08T01:08:00.000Z' },
          { role: 'worker', status: 'running', last_seen_at: '2026-12-08T01:08:05.000Z' },
        ];
        userEvents.click(win, doc.querySelector('.admin-refresh-btn'));
        await settle(4);
        assert.ok(topbarEl.textContent.includes('后台任务进程：正常'), '恢复后顶栏须显示正常');
        assert.strictEqual(topbarEl.querySelector('.admin-status-dot--danger'), null, '恢复后必须移除红色异常圆点');
        assert.ok(doc.getElementById('job-worker-status').textContent.includes('后台任务进程：正在执行'));
      } finally {
        env.close();
      }
    });
  });

  await runCase('ADMIN-UI-06 (F-02/F-03) 撤权/整组撤权/恢复授权与迟到响应拦截 + 课程分权角标零 403 与拒绝防循环', async () => {
    // Part 1: 同账号保留概览权限时撤掉 jobs.read 与整组「内容与投研」，以及迟到旧请求拦截与恢复授权
    let livePerms = ['system.overview_read', 'jobs.read', 'audit.read', 'arbitrage.read'];
    let holdSlowJobsOverview = false;
    let releaseSlowJobsOverview = null;

    await withExpressBridge((app) => {
      const { registerRoutes } = buildAdminExpressFixtures();
      app.get('/api/me', (_req, res) => {
        res.json({
          username: 'staff_ops',
          nickname: '值班运营',
          role: 'user',
          staff: true,
          accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
          permissions: livePerms,
        });
      });
      app.get('/api/admin/jobs/overview', async (_req, res) => {
        if (holdSlowJobsOverview) {
          await new Promise((r) => { releaseSlowJobsOverview = r; });
        }
        if (!livePerms.includes('jobs.read')) {
          return res.status(403).json({ error: '无权限：需要 jobs.read 权限', denied: 'permission', permission: 'jobs.read' });
        }
        res.json({
          counts: [{ status: 'succeeded', count: 8 }, { status: 'failed', count: 1 }],
          alerts: [{ status: 'sent', count: 1 }],
          health: { emailConfigured: true },
          workers: [{ role: 'worker', status: 'online', last_seen_at: '2026-12-08T01:00:00.000Z' }],
        });
      });
      registerRoutes(app);
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;
        assert.strictEqual(doc.getElementById('admin-topbar-status').hidden, false, '获权时顶栏任务状态可见');
        assert.ok(doc.getElementById('view-overview').textContent.includes('自动任务异常与告警'));
        assert.ok(doc.getElementById('view-overview').textContent.includes('今日自动任务动态'));
        assert.strictEqual(doc.querySelector('.admin-menu-group[data-menu-group="content"]').hidden, false, '有套利权限时「内容与投研」分组可见');
        assert.ok(!doc.getElementById('view-overview').textContent.includes('套利候选待审核'), '#229 自动审核后总览不再渲染套利待审卡');

        // 发起一次慢速总览加载，随后撤掉 jobs.read 与 arbitrage.read（整组「内容与投研」变空）
        holdSlowJobsOverview = true;
        const slowOverviewPromise = win.adminLoadOverview();
        await tick(25);

        livePerms = ['system.overview_read', 'audit.read'];
        holdSlowJobsOverview = false;
        await win.SiteSession.refreshProfile({ reason: 'test-revoke', forceNotify: true });
        await settle(3);

        const jobsItem = doc.querySelector('.admin-menu-item[data-view="jobs"]');
        const contentGroup = doc.querySelector('.admin-menu-group[data-menu-group="content"]');
        assert.strictEqual(jobsItem.style.display, 'none', '撤掉 jobs.read 后自动任务菜单须隐藏');
        assert.strictEqual(contentGroup.hidden, true, '撤掉套利权限后空白分组「内容与投研」须整组隐藏');
        assert.strictEqual(doc.getElementById('admin-topbar-status').hidden, true, '撤掉 jobs.read 后顶栏任务状态胶囊必须同步收起');
        assert.strictEqual(doc.querySelector('[data-menu-badge="jobs"]').hidden, true, '撤掉 jobs.read 后任务角标必须隐藏');
        assert.ok(!doc.getElementById('view-overview').textContent.includes('自动任务异常与告警'), '撤权后总览不得保留原任务速办卡');
        assert.ok(!doc.getElementById('view-overview').textContent.includes('今日自动任务动态'), '撤权后总览不得保留今日任务动态表');
        assert.ok(!doc.getElementById('view-overview').textContent.includes('套利候选待审核'), '撤权后总览不得保留套利速办卡');
        assert.ok(doc.getElementById('view-overview').textContent.includes('最近后台操作记录'), '保留的审计权限区块仍正常展示');

        // 放行撤权前已在途的迟到请求：绝不能把旧任务数据重新画回页面
        if (releaseSlowJobsOverview) releaseSlowJobsOverview();
        await slowOverviewPromise;
        await settle(3);
        assert.strictEqual(doc.getElementById('admin-topbar-status').hidden, true, '迟到旧响应不得恢复已撤权的顶栏状态');
        assert.ok(!doc.getElementById('view-overview').textContent.includes('今日自动任务动态'), '迟到旧响应不得把已撤权任务动态画回总览');

        // 恢复 jobs.read 授权后，菜单、顶栏状态、总览任务卡与今日任务动态立即恢复
        livePerms = ['system.overview_read', 'jobs.read', 'audit.read'];
        await win.SiteSession.refreshProfile({ reason: 'test-restore', forceNotify: true });
        await settle(4);
        assert.notStrictEqual(jobsItem.style.display, 'none', '恢复授权后自动任务菜单重新显示');
        assert.strictEqual(doc.getElementById('admin-topbar-status').hidden, false, '恢复授权后顶栏任务状态重新显示');
        assert.ok(doc.getElementById('view-overview').textContent.includes('自动任务异常与告警'), '恢复授权后总览任务速办卡恢复');
        assert.ok(doc.getElementById('view-overview').textContent.includes('今日自动任务动态'), '恢复授权后总览今日任务动态恢复');
      } finally {
        env.close();
      }
    });

    // Part 2: 课程权限矩阵（仅 course.admin_all、仅 course.manage、含 course.grade）与 403 拒绝防循环收口
    for (const roleCase of [
      { label: '仅课程全局管理(无批改权)', perms: ['system.overview_read', 'course.admin_all'], expectHomeworkHits: 0, expect403: 0 },
      { label: '仅教务排课(无批改权)', perms: ['course.manage'], expectHomeworkHits: 0, expect403: 0 },
      { label: '助教批改权', perms: ['system.overview_read', 'course.grade'], expectHomeworkHits: 2, expect403: 0 },
    ]) {
      let homeworkHits = 0;
      let status403Count = 0;
      await withExpressBridge((app) => {
        const { registerRoutes } = buildAdminExpressFixtures();
        app.get('/api/me', (_req, res) => {
          res.json({
            username: 'course_actor',
            nickname: roleCase.label,
            role: 'user',
            staff: true,
            accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
            permissions: roleCase.perms,
          });
        });
        app.get('/api/admin/courses/homeworks', (_req, res) => {
          homeworkHits += 1;
          if (!roleCase.perms.includes('course.grade')) {
            status403Count += 1;
            return res.status(403).json({ error: '无权限：需要 course.grade 权限', denied: 'permission', permission: 'course.grade' });
          }
          res.json({ counts: { submitted: 3, needs_revision: 1, passed: 5, total: 9 }, items: [] });
        });
        app.get('/api/admin/courses', (_req, res) => {
          res.json({
            capabilities: {
              adminAll: roleCase.perms.includes('course.admin_all'),
              canManageAny: roleCase.perms.includes('course.admin_all') || roleCase.perms.includes('course.manage'),
              canGradeAny: roleCase.perms.includes('course.grade'),
            },
            items: [],
          });
        });
        registerRoutes(app);
      }, async (bridge) => {
        const env = bootFrontendEnv({
          rootDir: ROOT,
          htmlPath: 'public/admin.html',
          url: bridge.baseUrl + '/admin.html',
          fetch: bridge.fetch,
        });
        try {
          await waitForBoot(env);
          assert.strictEqual(status403Count, roleCase.expect403, `${roleCase.label} 不得触发任何 403 请求`);
          if (roleCase.expectHomeworkHits === 0) {
            assert.strictEqual(homeworkHits, 0, `${roleCase.label} 严禁请求 /api/admin/courses/homeworks`);
            assert.strictEqual(env.document.querySelector('[data-menu-badge="courses"]').hidden, true);
          } else {
            assert.ok(homeworkHits >= 1, '拥有 course.grade 时应正常拉取待批改数');
            assert.strictEqual(env.document.querySelector('[data-menu-badge="courses"]').textContent, '3');
          }
        } finally {
          env.close();
        }
      });
    }

    // 额外核查：当后端意外返回 403 denied:'permission' 且 /api/me 权限集未变时，绝不形成无限重拉角标循环
    let deniedEndpointHits = 0;
    await withExpressBridge((app) => {
      const { registerRoutes } = buildAdminExpressFixtures();
      app.get('/api/me', (_req, res) => {
        res.json({
          username: 'loop_guard_user',
          nickname: '防循环测试号',
          role: 'user',
          staff: true,
          accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
          permissions: ['system.overview_read', 'feedback.read'],
        });
      });
      app.get('/api/admin/feedback/todo-count', (_req, res) => {
        deniedEndpointHits += 1;
        res.status(403).json({ error: '模拟拒绝', denied: 'permission', permission: 'feedback.read' });
      });
      registerRoutes(app);
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        await settle(4);
        assert.ok(deniedEndpointHits <= 2, `收到 403 denied:permission 后必须收口停止重拉角标，实际请求次数=${deniedEndpointHits}`);
      } finally {
        env.close();
      }
    });
  });

  await runCase('ADMIN-UI-07 (F-04/F-06/F-07) 六类速办带筛选直达(含曾切子页重置) + 总览任务详情直开与8条日志 + ?view=users 兼容', async () => {
    let currentAlertGroups = 2;
    let auditItems = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      created_at: `2026-12-07 10:0${idx}:00`,
      actor: 'owner_admin',
      action: idx === 0 ? 'arbitrage_reparse' : 'ks_article_publish',
      target: 'T' + (idx + 1),
      result: idx === 0 ? 'failure' : 'success',
      detail: '审计样本' + (idx + 1),
    }));
    const lastFeedbackQueries = [];
    const lastMembershipClaimQueries = [];
    const lastHoldingsQueries = [];

    await withExpressBridge((app) => {
      const { registerRoutes } = buildAdminExpressFixtures();
      app.get('/api/admin/jobs/overview', (_req, res) => {
        res.json({
          counts: [{ status: 'succeeded', count: 12 }, { status: 'waiting_readiness', count: 2 }, { status: 'failed', count: 1 }],
          alerts: currentAlertGroups > 0 ? [{ status: 'sent', count: currentAlertGroups }] : [],
          health: { emailConfigured: true },
          workers: [{ role: 'worker', status: 'online', last_seen_at: '2026-12-08T01:00:00.000Z' }],
        });
      });
      app.get('/api/admin/jobs/slots', (_req, res) => {
        res.json({
          list: [
            { slot_id: 77, job_code: 'stock_analytics_refresh', scheduled_for: '2026-12-08T02:30:00.000Z', status: 'failed', attempt_count: 2, max_attempts: 4, data_as_of: '2026-12-05', last_error: 'timeout' },
            { slot_id: 78, job_code: 'bond_safety_refresh', scheduled_for: '2026-12-08T08:30:00.000Z', status: 'succeeded', attempt_count: 1, max_attempts: 4, data_as_of: '2026-12-05' },
          ],
        });
      });
      app.get('/api/admin/audit', (_req, res) => {
        res.json({ modules: Object.keys(realDbConfig.AUDIT_MODULES), list: auditItems });
      });
      app.get('/api/admin/feedback', (req, res) => {
        lastFeedbackQueries.push(req.query);
        res.json({
          total: 1,
          items: [{ id: 228, type: 'bug', title: '待跟进反馈样本', status: 'new', todoState: 'pending', assigneeUsername: '', nickname: '用户甲', visibility: 'public', moderation: 'normal', commentCount: 1, createdAt: '2026-12-07T09:00:00.000Z' }],
        });
      });
      app.get('/api/admin/access/membership/claims', (req, res) => {
        lastMembershipClaimQueries.push(req.query);
        res.json({
          total: 1,
          list: [{ id: '91', batch_title: '2027年度社群会员登记', submitted_nickname: '待核群友', submitted_phone: '13800001111', username: 'member_1', registration_mode: 'existing', status: 'pending', created_at: '2026-12-07T09:00:00.000Z', duplicate_phone_usernames: [] }],
        });
      });
      app.get('/api/admin/holdings-review/requests', (req, res) => {
        lastHoldingsQueries.push(req.query);
        res.json({
          canHandle: true,
          canAssign: true,
          pendingCounts: { mine_pending: 2, unassigned_pending: 1 },
          items: [{ id: '501', member_label: '会员老张', username: 'zhang_member', coverage_year: 2026, status: 'in_review', assigned_handler_username: 'owner_admin', selected_accounts_count: 2, created_at: '2026-12-07T09:00:00.000Z' }],
        });
      });
      app.get('/api/admin/courses', (_req, res) => {
        res.json({
          capabilities: { adminAll: true, canManageAny: true, canGradeAny: true },
          items: [{ id: '301', title: '价值投资财报实战', status: 'published', accessLevel: 'paid_member', lessonCount: 1, canManage: true, canGrade: true }],
        });
      });
      app.get('/api/admin/courses/301', (_req, res) => {
        res.json({ course: { id: '301', title: '价值投资财报实战', status: 'published', accessLevel: 'paid_member' }, chapters: [], staff: [], enrollments: [] });
      });
      registerRoutes(app);
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        // 概览数据由启动后的异步接口回填，慢机 CI 上 boot 标志可能早于任务健康条渲染完成，等待目标节点出现再断言。
        await waitForBoot(env, () => {
          const bar = env.document.querySelector('#view-overview .admin-job-health-bar');
          return !!(bar && bar.textContent.includes('计划总数'));
        });
        const { document: doc, window: win } = env;

        // --- F-06 核验：左栏健康度汇总 + 总览内直接点开任务详情弹窗 + 右栏完整 8 条审计（失败标红） ---
        const healthBarText = doc.querySelector('#view-overview .admin-job-health-bar').textContent;
        assert.ok(healthBarText.includes('计划总数 15') && healthBarText.includes('已成功 12') && healthBarText.includes('等待复查 2') && healthBarText.includes('异常 1'), '健康度汇总数字不匹配: ' + healthBarText);
        const overviewAuditRows = doc.querySelectorAll('#view-overview .admin-overview-split .admin-panel-card:nth-child(2) tbody tr');
        assert.strictEqual(overviewAuditRows.length, 8, '已请求的 8 条审计记录应完整展示 8 行，不得截断为 6 行');
        assert.ok(overviewAuditRows[0].querySelector('.tag-over').textContent.includes('重新解析套利公告（失败）'), '失败审计须标红提示');

        userEvents.click(win, doc.querySelector('#view-overview [data-act="openJobSlotDetail"][data-arg1="77"]'));
        await settle(3);
        assert.ok(doc.getElementById('admin-modal').classList.contains('show'), '总览左栏须可直接打开任务槽位详情弹窗');
        assert.ok(doc.getElementById('admin-modal-body').textContent.includes('外部接口请求 5 次'));
        userEvents.click(win, doc.querySelector('#admin-modal .modal-close'));

        // 复验少于 8 条（3 条）与 0 条审计
        auditItems = auditItems.slice(0, 3);
        userEvents.click(win, doc.querySelector('.admin-refresh-btn'));
        await settle(4);
        assert.strictEqual(doc.querySelectorAll('#view-overview .admin-overview-split .admin-panel-card:nth-child(2) tbody tr').length, 3);
        auditItems = [];
        userEvents.click(win, doc.querySelector('.admin-refresh-btn'));
        await settle(4);
        assert.ok(doc.getElementById('view-overview').textContent.includes('暂无操作记录'));

        // --- F-04 核验：先污染全部 6 个模块的子页/筛选状态，再回总览逐个点速办卡确认强制带入待办筛选 ---
        // 1) 社群会员：先污染为 status=approved，回总览点击速办卡应重置为 pending
        win.membershipAdminState.filterStatus = 'approved';
        win.membershipAdminState.filterSearch = '旧搜索词';
        userEvents.click(win, doc.querySelector('#view-overview .admin-todo-card[data-arg1="membership"]'));
        await settle(4);
        assert.strictEqual(win.membershipAdminState.filterStatus, 'pending');
        assert.strictEqual(win.membershipAdminState.filterSearch, '');
        assert.strictEqual(lastMembershipClaimQueries[lastMembershipClaimQueries.length - 1].status, 'pending');

        // 2) 持仓分析：先进入持仓分析并污染为查看单据详情，回总览点击速办卡应回到我的待办 + 未结申请列表
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="holdings-review"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('[data-hr-wb="open"]'));
        await settle(3);
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="overview"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('#view-overview .admin-todo-card[data-arg1="holdings-review"]'));
        await settle(4);
        assert.strictEqual(lastHoldingsQueries[lastHoldingsQueries.length - 1].scope, 'mine');
        assert.strictEqual(lastHoldingsQueries[lastHoldingsQueries.length - 1].status, 'open');
        assert.strictEqual(doc.getElementById('hr-wb-status').value, 'open', '持仓速办卡必须关闭旧详情并落入未结待办列表');

        // 3) 在线课程：拥有管理+批改全权账号默认进入课程编排(manage)，回总览点击课程作业待批改卡必须进入「作业批改」工作台且筛选 submitted
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="courses"]'));
        await settle(4);
        assert.strictEqual(win.AdminCoursesPresenter.state.sub, 'manage');
        win.AdminCoursesPresenter.state.gradingStatusFilter = 'passed';
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="overview"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('#view-overview .admin-todo-card[data-arg1="courses"]'));
        await settle(4);
        assert.strictEqual(win.AdminCoursesPresenter.state.sub, 'grading', '课程速办卡必须直接切入作业批改工作台');
        assert.strictEqual(win.AdminCoursesPresenter.state.gradingStatusFilter, 'submitted');
        assert.ok(doc.getElementById('view-courses').textContent.includes('学员小王'), '批改队列须展示待批改学生作业');

        // 4) 用户反馈：先污染为待领取 + 已实施，回总览点击反馈速办卡必须重置并直达「未处理(status=new)」（#232）
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="feedback"]'));
        await settle(3);
        win.adminFeedbackPresenter.state.todo = 'unassigned';
        win.adminFeedbackPresenter.state.status = 'implemented';
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="overview"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('#view-overview .admin-todo-card[data-arg1="feedback"]'));
        await settle(4);
        assert.strictEqual(doc.getElementById('fba-todo').value, '');
        assert.strictEqual(doc.getElementById('fba-status').value, 'new');
        assert.strictEqual(lastFeedbackQueries[lastFeedbackQueries.length - 1].status, 'new');

        // 5) 套利审核（#229）：套利已全部自动审核，总览不渲染套利速办卡，但左侧导航仍可正常切入与切换分段
        assert.strictEqual(doc.querySelector('#view-overview .admin-todo-card[data-arg1="arbitrage"]'), null);
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="arbitrage"]'));
        await settle(3);
        userEvents.click(win, doc.querySelector('[data-arb-tab="rejected"]'));
        await settle(3);
        assert.ok(doc.querySelector('[data-arb-tab="rejected"]').classList.contains('active'));

        // 6) 自动任务：先切到「最近运行记录」，回总览点击任务速办卡——有告警组时激活「待处理告警」，仅有异常槽位时激活「今日计划与运行 + 待处理异常」
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="jobs"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('[data-jobs-tab="runs"]'));
        assert.strictEqual(doc.querySelector('[data-jobs-panel="runs"]').hidden, false);
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="overview"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('#view-overview .admin-todo-card[data-arg1="jobs"]'));
        await settle(4);
        assert.ok(doc.querySelector('[data-jobs-tab="alerts"]').classList.contains('active'), '存在活动告警组时点击任务速办卡须直接激活「待处理告警」页签');
        assert.strictEqual(doc.querySelector('[data-jobs-panel="alerts"]').hidden, false);

        // 当告警组清零、仅剩 1 个失败槽位时，点击任务速办卡应激活「今日计划与运行」并自动筛选「待处理异常」
        currentAlertGroups = 0;
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="overview"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('#view-overview .admin-todo-card[data-arg1="jobs"]'));
        await settle(4);
        assert.ok(doc.querySelector('[data-jobs-tab="slots"]').classList.contains('active'));
        assert.strictEqual(doc.getElementById('job-status-filter').value, 'abnormal');
        assert.strictEqual(doc.querySelectorAll('#jobs-slots-tbody tr').length, 1, '待处理异常筛选应只展示失败/阻塞/降级槽位');
      } finally {
        env.close();
      }
    });

    // --- F-07 核验：旧链接 ?view=users 在获权账号下落「账号与权限 → 用户」，无权账号正确回退首个获权模块 ---
    await withExpressBridge((app) => {
      const { registerRoutes } = buildAdminExpressFixtures();
      app.get('/api/admin/users', (_req, res) => {
        res.json({ total: 1, list: [{ username: 'u_demo', nickname: '示例用户', status: 'active', roles: [], permissions: [] }] });
      });
      registerRoutes(app, {
        username: 'user_mgr',
        nickname: '账号管理员',
        role: 'user',
        staff: true,
        accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
        permissions: ['system.overview_read', 'users.read'],
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html?view=users',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;
        assert.ok(doc.getElementById('view-access').classList.contains('active'), '获权账号访问 ?view=users 须落到账号与权限模块');
        assert.strictEqual(doc.getElementById('admin-title').textContent, '账号与权限');
        assert.ok(doc.querySelector('[data-access-tab="users"]').classList.contains('active'), '须激活「用户」子页');
        assert.strictEqual(new URL(win.location.href).searchParams.get('view'), 'access');
      } finally {
        env.close();
      }
    });

    await withExpressBridge((app) => {
      const { registerRoutes } = buildAdminExpressFixtures();
      app.get('/api/admin/knowledge/articles', (_req, res) => res.json({ list: [] }));
      registerRoutes(app, {
        username: 'content_only',
        nickname: '内容审核员',
        role: 'user',
        staff: true,
        accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
        permissions: ['articles.moderate'],
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html?view=users',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc } = env;
        assert.ok(doc.getElementById('view-knowledge').classList.contains('active'), '无用户权限账号访问 ?view=users 须安全回退至首个获权模块 knowledge');
        assert.ok(!doc.getElementById('view-access').classList.contains('active'));
      } finally {
        env.close();
      }
    });
  });

  console.log(`结果: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

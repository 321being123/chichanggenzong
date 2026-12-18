// ========== 管理后台路由（统一前缀 /api/admin，需具备后台作用域动作权限）==========
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requireStaff, requirePermission, requireAnyPermission, setPrivateNoStore } = require('../middleware/auth');
const accessControl = require('../services/accessControl');
const accessControlRepo = require('../repositories/accessControlRepository');
const txControl = require('../repositories/transactionControl');
const { REGISTER_CODE } = require('../config');
const {
  pool,
  adminOverview, countUsers, listUsers, adminSetPassword,
  deleteUser, getUserDetail, hashPwd, adminListBrokers, createBroker, updateBroker, deleteBroker,
  isValidBroker, adminJobRuns, startJobRun, finishJobRun,
  getConfig,
  auditEvent, listAudit, AUDIT_MODULES
} = require('../db');
const { backfillMissingCloses, summarizeBackfill } = require('../jobs/marketClose');
const adminRepository = require('../repositories/adminRepository');
const knowledgeRepository = require('../repositories/knowledgeRepository');
// 评论与文章删除/撤回必须与评论通知失效同事务（后台入口同样适用）
const commentService = require('../services/commentService');
const { ensureHolidaysCurrent, saveManualHolidays } = require('../jobs/holidaySync');
const { loadHolidays } = require('../config/holidays');
const { getModels, saveModels, maskKey, recordStatus, getStatus } = require('../services/aiModels');
const arbitrageSvc = require('../services/arbitrageService');
const { getJobOverview, listJobSlots, getJobSlot, retryJobSlot, acknowledgeSlot, validateJobSlot, enqueueManualJob } = require('../services/jobScheduleSlots');
const { validateManualCorrection } = require('../jobs/hkTradeCalendarSync');
const { listAlerts, resendAlert, acknowledgeAlert, sendTestEmail } = require('../services/jobAlertMailer');
const { sanitizeJobError } = require('../services/jobErrorSanitizer');
const {
  PROVIDERS: EXTERNAL_API_PROVIDERS,
  getExternalApiSettings,
  getProviderRuntime,
  testProviderAvailability,
  saveProviderSettings,
  switchProvider,
} = require('../services/externalApiConfig');
const { upsertSourceEndpointPolicy } = require('../services/sourceEndpointPolicy');
const { tokenFingerprint, manuallyCloseExternalCircuit } = require('../services/externalCallGuard');
const { assertSafeUrl, fetchSafeAi } = require('../services/ai');
const siteAnalytics = require('../services/siteAnalytics');
const siteAnalyticsV2 = require('../services/siteAnalyticsV2');

// PERM-02 + 2026-11-30 二期：后台入口要求拥有任一后台作用域动作权限，并按 HTTP 方法与完整路由精确派发细分动作；
// 未登记的方法或路径默认 403 拒绝；所有后台响应统一发送 Cache-Control: private, no-store。
router.use(function (req, res, next) {
  setPrivateNoStore(res);
  next();
});
router.use(requireStaff);

function adminCapabilityForPath(p, method) {
  const m = String(method || 'GET').toUpperCase();
  const normalized = String(p || '').toLowerCase().replace(/\/+$/, '') || '/';
  const isRead = m === 'GET' || m === 'HEAD';

  if (normalized === '/overview' && isRead) return { kind: 'permission', code: 'system.overview_read' };
  if (normalized === '/audit' && isRead) return { kind: 'permission', code: 'audit.read' };
  if ((normalized === '/analytics/people/query' || normalized === '/analytics/people/journey') && m === 'POST') {
    return { kind: 'owner_all_permissions', codes: ['analytics.read', 'analytics.journey_read'] };
  }
  if (normalized === '/analytics/internal-overrides' && m === 'POST') {
    return { kind: 'all_permissions', codes: ['analytics.read', 'access.manage'] };
  }
  if (normalized.indexOf('/analytics/') === 0 && isRead) return { kind: 'permission', code: 'analytics.read' };

  if (normalized === '/access/routing') {
    return { kind: 'any_permission', codes: ['access.manage', 'feedback.manage_routing'] };
  }
  if (normalized.indexOf('/access') === 0) return { kind: 'permission', code: 'access.manage' };

  if (normalized.indexOf('/notifications') === 0) return { kind: 'admin_only', code: 'notifications.broadcast' };
  if (normalized.indexOf('/knowledge') === 0) return { kind: 'permission', code: 'articles.moderate' };
  if (normalized.indexOf('/feedback') === 0) return { kind: 'permission', code: 'feedback.read' };

  // 社群会员持仓分析工作台、默认接单人与权益期手工核对（§12.2）
  if (normalized === '/holdings-review/requests' && isRead) {
    return { kind: 'any_permission', codes: ['holdings_review.handle', 'holdings_review.assign'] };
  }
  if (normalized === '/holdings-review/config/default-handler' && isRead) {
    return { kind: 'any_permission', codes: ['holdings_review.handle', 'holdings_review.assign'] };
  }
  if (normalized === '/holdings-review/config/default-handler' && m === 'PUT') {
    return { kind: 'permission', code: 'holdings_review.assign' };
  }
  if (/^\/holdings-review\/requests\/[^/]+\/reassign$/.test(normalized) && m === 'POST') {
    return { kind: 'permission', code: 'holdings_review.assign' };
  }
  if ((normalized === '/holdings-review/periods' && isRead) || (normalized === '/holdings-review/periods/manual-grant' && m === 'POST')) {
    return { kind: 'permission', code: 'access.manage' };
  }
  if (normalized.indexOf('/holdings-review/requests/') === 0) {
    return { kind: 'permission', code: 'holdings_review.handle' };
  }

  // A01 用户管理：按查询、启停、重置密码、删号细分；旧角色开关仅允许 access.manage 并由路由返回停用提示
  if (normalized === '/users' && isRead) return { kind: 'permission', code: 'users.read' };
  if (/^\/users\/[^/]+$/.test(normalized) && isRead) return { kind: 'permission', code: 'users.read' };
  if (/^\/users\/[^/]+\/status$/.test(normalized) && m === 'POST') return { kind: 'permission', code: 'users.status' };
  if (/^\/users\/[^/]+\/password$/.test(normalized) && m === 'POST') return { kind: 'permission', code: 'users.reset_password' };
  if (/^\/users\/[^/]+$/.test(normalized) && m === 'DELETE') return { kind: 'permission', code: 'users.delete' };
  if (/^\/users\/[^/]+\/role$/.test(normalized) && m === 'POST') return { kind: 'permission', code: 'access.manage' };

  // A07 + A09 全局参数与外部 API 凭据/策略
  if (normalized === '/settings' && isRead) {
    return { kind: 'any_permission', codes: ['settings.read', 'integrations.read'] };
  }
  if (normalized === '/settings' && m === 'PUT') {
    return { kind: 'any_permission', codes: ['settings.write', 'integrations.write'] };
  }
  if (normalized.indexOf('/settings/external-api/') === 0 && (m === 'POST' || m === 'PUT')) {
    return { kind: 'permission', code: 'integrations.write' };
  }

  // A09 大模型配置与熔断人工解除
  if (normalized === '/models' && isRead) return { kind: 'permission', code: 'integrations.read' };
  if (normalized.indexOf('/models') === 0 && (m === 'POST' || m === 'PUT' || m === 'DELETE')) {
    return { kind: 'permission', code: 'integrations.write' };
  }
  if (normalized === '/jobs/circuits/resolve' && m === 'POST') {
    return { kind: 'permission', code: 'integrations.write' };
  }

  // A08 券商字典与休市日历
  if ((normalized === '/brokers' || normalized.indexOf('/brokers/') === 0) && isRead) {
    return { kind: 'permission', code: 'brokers.read' };
  }
  if ((normalized === '/brokers' || normalized.indexOf('/brokers/') === 0) && (m === 'POST' || m === 'PUT' || m === 'DELETE')) {
    return { kind: 'permission', code: 'brokers.write' };
  }
  if (normalized === '/holidays' && isRead) return { kind: 'permission', code: 'brokers.read' };
  if (normalized === '/holidays' && m === 'PUT') return { kind: 'permission', code: 'brokers.write' };

  // A10 定时任务与告警、数据运维补数
  if (normalized.indexOf('/jobs') === 0 && isRead) return { kind: 'permission', code: 'jobs.read' };
  if ((/^\/jobs\/slots\/[^/]+\/retry$/.test(normalized) || /^\/jobs\/slots\/[^/]+\/validate$/.test(normalized)) && m === 'POST') {
    return { kind: 'permission', code: 'jobs.run' };
  }
  if ((normalized === '/jobs/backfill' || normalized === '/jobs/holiday-sync' ||
       normalized === '/jobs/hkex-calendar-correction' || normalized === '/jobs/convertible-bond-reparse' ||
       normalized === '/jobs/classroom-window-backfill') && m === 'POST') {
    return { kind: 'permission', code: 'jobs.backfill' };
  }
  if ((/^\/jobs\/slots\/[^/]+\/acknowledge$/.test(normalized) ||
       /^\/jobs\/notifications\/[^/]+\/resend$/.test(normalized) ||
       /^\/jobs\/alerts\/[^/]+\/acknowledge$/.test(normalized) ||
       normalized === '/jobs/alert-email/test') && m === 'POST') {
    return { kind: 'permission', code: 'jobs.alerts' };
  }

  // A11 套利候选、审核与同步
  if ((normalized === '/arbitrage/candidates' || /^\/arbitrage\/[^/]+$/.test(normalized)) && isRead) {
    return { kind: 'permission', code: 'arbitrage.read' };
  }
  if (/^\/arbitrage\/[^/]+$/.test(normalized) && m === 'PATCH') {
    return { kind: 'permission', code: 'arbitrage.review' };
  }
  if ((normalized === '/arbitrage/sync' || /^\/arbitrage\/[^/]+\/reparse$/.test(normalized)) && m === 'POST') {
    return { kind: 'permission', code: 'arbitrage.sync' };
  }

  return null; // 未登记路径：默认拒绝
}

router.use(function (req, res, next) {
  const need = adminCapabilityForPath(req.path, req.method);
  if (!need) return res.status(403).json({ error: '该后台接口未登记所需能力', requestId: req.id });
  if (need.kind === 'admin_only') {
    const user = req.authUser;
    if (!user) return res.status(401).json({ error: '未登录', requestId: req.id });
    if (!accessControl.hasPermission(user, need.code)) {
      return res.status(403).json({ error: '无权限：需要 ' + need.code + ' 权限', permission: need.code, denied: 'permission', requestId: req.id });
    }
    return next();
  }
  if (need.kind === 'owner_all_permissions') {
    const user = req.authUser;
    if (!user) return res.status(401).json({ error: '未登录', requestId: req.id });
    if (!accessControl.isOwnerActor(user) || !need.codes.every(c => accessControl.hasPermission(user, c))) {
      return res.status(403).json({ error: '个人轨迹查询仅限网站所有者且同时具备个人行为轨迹与网站数据权限时使用', code: 'PERMISSION_DENIED', denied: 'permission', requestId: req.id });
    }
    return next();
  }
  if (need.kind === 'all_permissions') {
    const user = req.authUser;
    if (!user) return res.status(401).json({ error: '未登录', requestId: req.id });
    const missing = need.codes.find(c => !accessControl.hasPermission(user, c));
    if (missing) {
      return res.status(403).json({ error: '无权限：需要 ' + missing + ' 权限', permission: missing, denied: 'permission', requestId: req.id });
    }
    return next();
  }
  if (need.kind === 'any_permission') return requireAnyPermission(need.codes)(req, res, next);
  return requirePermission(need.code)(req, res, next);
});

// AUDIT-01 审计助手：统一带上操作者与请求 ID，成功与失败都留痕（metadata 只放必要摘要）
function audit(req, action, target, opt) {
  const o = opt || {};
  return auditEvent({
    actor: req.session.user, action: action, target: target,
    result: o.result || 'success', requestId: req.id,
    detail: o.detail, metadata: o.metadata,
  }).catch(function () {});
}

// 平台概览：总用户/后台员工（有效角色授权）/禁用/账户数/今日新增/全平台总资产
router.get('/overview', asyncHandler(async (req, res) => {
  res.json(await adminOverview(accessControl.adminPermissionCodes()));
}));

// 网站数据看板：独立只读权限 analytics.read，响应禁止缓存。
function analyticsQuery(req) {
  return { range: req.query.range, include_internal: req.query.include_internal === '1' ? '1' : '0' };
}
function analyticsHandler(loader) {
  return asyncHandler(async (req, res) => {
    try {
      const data = await loader(analyticsQuery(req));
      res.json(data);
    } catch (error) {
      console.warn('[site-analytics] 看板查询失败:', error.message);
      res.status(503).json({ ok: false, error: '统计暂不可用，请稍后重试', coverage: { status: 'query_failed' }, rid: req.id || '-' });
    }
  });
}
function analyticsV2GetHandler(loader) {
  return asyncHandler(async (req, res) => {
    try {
      const data = await loader(req.query || {}, req.authUser);
      if (data && data.ok === false) {
        return res.status(data.status || 400).json(data);
      }
      res.json(data);
    } catch (error) {
      console.warn('[site-analytics-v2] 看板查询失败:', error.message);
      res.status(503).json({ ok: false, error: '统计暂不可用，请稍后重试', coverage: { status: 'query_failed' }, rid: req.id || '-' });
    }
  });
}
function analyticsV2PostHandler(loader) {
  return asyncHandler(async (req, res) => {
    try {
      const data = await loader(req.body || {}, req.authUser, { requestId: req.id });
      if (data && data.ok === false) {
        return res.status(data.status || 400).json(data);
      }
      res.json(data);
    } catch (error) {
      console.warn('[site-analytics-v2] 明细或修正请求失败:', error.message);
      res.status(503).json({ ok: false, error: '统计暂不可用，请稍后重试', rid: req.id || '-' });
    }
  });
}
router.get('/analytics/overview', requirePermission('analytics.read'), analyticsHandler(siteAnalytics.getOverview));
router.get('/analytics/traffic', requirePermission('analytics.read'), analyticsHandler(siteAnalytics.getTraffic));
router.get('/analytics/behavior', requirePermission('analytics.read'), asyncHandler(async (req, res) => {
  try {
    const query = {
      ...analyticsQuery(req),
      allowPersonalRecent: siteAnalyticsV2.canViewPersonalJourney(req.authUser),
    };
    const data = await siteAnalytics.getBehavior(query);
    res.json(data);
  } catch (error) {
    console.warn('[site-analytics] 行为查询失败:', error.message);
    res.status(503).json({ ok: false, error: '统计暂不可用，请稍后重试', coverage: { status: 'query_failed' }, rid: req.id || '-' });
  }
}));
router.get('/analytics/runtime', requirePermission('analytics.read'), analyticsHandler(siteAnalytics.getRuntime));
router.get('/analytics/data-health', requirePermission('analytics.read'), analyticsHandler(siteAnalytics.getDataHealth));
router.get('/analytics/activity', requirePermission('analytics.read'), analyticsV2GetHandler(siteAnalyticsV2.getActivityDashboard));
router.get('/analytics/features', requirePermission('analytics.read'), analyticsV2GetHandler(siteAnalyticsV2.getFeaturesDashboard));
router.get('/analytics/funnels', requirePermission('analytics.read'), analyticsV2GetHandler(siteAnalyticsV2.getFunnelsDashboard));
router.get('/analytics/retention', requirePermission('analytics.read'), analyticsV2GetHandler(siteAnalyticsV2.getRetentionDashboard));
router.post('/analytics/people/query', analyticsV2PostHandler(siteAnalyticsV2.queryPeople));
router.post('/analytics/people/journey', analyticsV2PostHandler(siteAnalyticsV2.getPersonJourney));
router.post('/analytics/internal-overrides', analyticsV2PostHandler(siteAnalyticsV2.applyInternalOverride));

// ====== 用户管理（A01：查询/启停/重置密码/删号各自校验，保护站点所有者；旧角色开关已停用） ======
router.get('/users', asyncHandler(async (req, res) => {
  const search = (req.query.search || '').trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const [total, list] = await Promise.all([countUsers(search), listUsers({ search, limit, offset })]);
  res.json({ total, list, limit, offset });
}));
router.get('/users/:username', asyncHandler(async (req, res) => {
  const d = await getUserDetail(req.params.username);
  if (!d) return res.status(404).json({ error: '用户不存在' });
  res.json(d);
}));
// 旧角色写入口随权限二期停用，不再作为额外裁决路径
router.post('/users/:username/role', asyncHandler(async (req, res) => {
  await audit(req, 'user_role', req.params.username, { result: 'failure', detail: '旧角色开关已停用，请改用用户与权限角色分配' });
  return res.status(410).json({ error: '旧角色开关已停用，请在「用户与权限」中通过角色分配管理权限' });
}));
router.post('/users/:username/status', asyncHandler(async (req, res) => {
  const status = req.body && req.body.status;
  if (status !== 'active' && status !== 'disabled') {
    await audit(req, 'user_status', req.params.username, { result: 'failure', detail: '状态非法' });
    return res.status(400).json({ error: '状态非法' });
  }
  if (status !== 'active' && req.params.username === req.session.user) {
    await audit(req, 'user_status', req.params.username, { result: 'failure', detail: '不能禁用自己的账号' });
    return res.status(400).json({ error: '不能禁用自己的账号' });
  }
  const out = await accessControl.setUserStatusWithGovernance({
    username: req.params.username,
    status: status,
    actor: req.authUser ? req.authUser.username : req.session.user,
    actorUser: req.authUser,
    requestId: req.id,
  });
  res.json(out);
}));
router.post('/users/:username/password', asyncHandler(async (req, res) => {
  const pwd = req.body && req.body.password;
  if (!pwd || typeof pwd !== 'string' || pwd.length < 6) {
    await audit(req, 'user_password', req.params.username, { result: 'failure', detail: '密码长度不符合要求' });
    return res.status(400).json({ error: '密码至少6位' });
  }
  const targetDetail = await getUserDetail(req.params.username);
  if (!targetDetail) return res.status(404).json({ error: '用户不存在' });
  await accessControl.assertTargetUserProtected(pool, {
    actorUser: req.authUser, targetUsername: req.params.username, action: 'reset_password',
  });
  await adminSetPassword(req.params.username, hashPwd(pwd));
  await audit(req, 'user_password', req.params.username, { detail: '管理员重置密码' });
  res.json({ ok: true });
}));
router.delete('/users/:username', asyncHandler(async (req, res) => {
  if (req.params.username === req.session.user) {
    await audit(req, 'user_delete', req.params.username, { result: 'failure', detail: '不能删除当前登录账号' });
    return res.status(400).json({ error: '不能删除当前登录账号' });
  }
  const targetAccess = await accessControl.readMemberRoles(req.params.username);
  if (!targetAccess) return res.status(404).json({ error: '用户不存在' });
  await accessControl.assertTargetUserProtected(pool, {
    actorUser: req.authUser, targetUsername: req.params.username, action: 'delete',
  });
  const subjectId = targetAccess.subject_id;
  if (subjectId) accessControl.pausePushForSubjects([subjectId]);
  try {
    await deleteUser(req.params.username);
  } catch (e) {
    if (subjectId) accessControl.resumePushForSubjects([subjectId]);
    throw e;
  }
  if (subjectId) {
    accessControl.notifyAccessRevoked([{ subjectId: subjectId, username: req.params.username, permission: 'all', reason: 'user_deleted' }]);
    accessControl.resumePushForSubjects([subjectId]);
  }
  await audit(req, 'user_delete', req.params.username, { detail: '删除用户及全部数据（含公开持仓标杆）' });
  res.json({ ok: true });
}));

// ====== 券商管理 ======
router.get('/brokers', asyncHandler(async (req, res) => {
  const list = await adminListBrokers({ search: (req.query.search || '').trim(), market: (req.query.market || '').trim() });
  res.json({ list });
}));
router.get('/brokers/:code', asyncHandler(async (req, res) => {
  const broker = await adminRepository.readBroker({ code: req.params.code });
  if (!broker) return res.status(404).json({ error: '券商不存在' });
  res.json(broker);
}));
router.post('/brokers', asyncHandler(async (req, res) => {
  const { code, name, market, sort_order, import_unit } = req.body || {};
  if (!code || !name || !market) return res.status(400).json({ error: '券商代码、名称、市场均必填' });
  if (!['A', 'H', 'U'].includes(market)) return res.status(400).json({ error: '市场非法' });
  if (import_unit && !['sheet', 'lot'].includes(import_unit)) return res.status(400).json({ error: '导入单位非法' });
  if (await isValidBroker(code)) return res.status(409).json({ error: '券商代码已存在' });
  await createBroker({ code, name, market, sort_order: sort_order ? parseInt(sort_order, 10) || 0 : 0, import_unit: import_unit || 'sheet' });
  await audit(req, 'broker_create', code, { detail: '新增券商 ' + name });
  res.json({ ok: true });
}));
router.put('/brokers/:code', asyncHandler(async (req, res) => {
  const { name, market, sort_order, import_unit } = req.body || {};
  if (!name || !market) return res.status(400).json({ error: '名称、市场均必填' });
  if (!['A', 'H', 'U'].includes(market)) return res.status(400).json({ error: '市场非法' });
  if (import_unit && !['sheet', 'lot'].includes(import_unit)) return res.status(400).json({ error: '导入单位非法' });
  await updateBroker(req.params.code, { name, market, sort_order: sort_order ? parseInt(sort_order, 10) || 0 : 0, import_unit: import_unit || 'sheet' });
  await audit(req, 'broker_update', req.params.code, { detail: '编辑券商' });
  res.json({ ok: true });
}));
router.delete('/brokers/:code', asyncHandler(async (req, res) => {
  await deleteBroker(req.params.code);
  await audit(req, 'broker_delete', req.params.code, { detail: '删除券商' });
  res.json({ ok: true });
}));

// ====== 定时任务监控 ======
router.get('/jobs', asyncHandler(async (req, res) => {
  res.json(await adminJobRuns(req.query.limit));
}));
router.get('/jobs/overview', asyncHandler(async (req, res) => {
  res.json(await getJobOverview());
}));
// Item 18：后台数据质量视图（只读聚合，受 jobs.read 权限约束）
router.get('/jobs/data-quality', requirePermission('jobs.read'), asyncHandler(async (req, res) => {
  const dataQualityService = require('../application/dataQualityService');
  try {
    res.json(await dataQualityService.getDataQualityOverview(req.query || {}));
  } catch (err) {
    if (err && err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}));
// P2 行情来源监控（只读汇总，复用行情缓存与外部接口熔断证据）
router.get('/jobs/quote-sources', requirePermission('jobs.read'), asyncHandler(async (req, res) => {
  const quoteSourceMonitorService = require('../application/quoteSourceMonitorService');
  res.json(await quoteSourceMonitorService.getQuoteSourceMonitor());
}));
router.get('/jobs/health', asyncHandler(async (req, res) => {
  const overview = await getJobOverview();
  res.json({ ok: Boolean(overview.health && overview.health.schedulerOnline), ...overview.health, today: overview.today });
}));
router.get('/jobs/slots', asyncHandler(async (req, res) => {
  res.json({ list: await listJobSlots({
    date: req.query.date,
    status: req.query.status,
    category: req.query.category,
    trigger: req.query.trigger,
    keyword: req.query.keyword,
    limit: req.query.limit,
  }) });
}));
router.get('/jobs/slots/:slotId', asyncHandler(async (req, res) => {
  const slot = await getJobSlot(parseInt(req.params.slotId, 10));
  if (!slot) return res.status(404).json({ error: '任务计划不存在' });
  res.json(slot);
}));
router.post('/jobs/slots/:slotId/retry', asyncHandler(async (req, res) => {
  const slotId = parseInt(req.params.slotId, 10);
  const slot = await retryJobSlot(slotId);
  if (!slot) {
    await audit(req, 'job_retry', String(slotId), { result: 'failure', detail: '当前任务状态不允许补跑', metadata: { slotId, queued: false } });
    return res.status(409).json({ error: '当前任务状态不允许补跑' });
  }
  // 普通补跑仍遵守新鲜度门禁；强制重拉外部数据需要 jobs.backfill 补录/覆盖权限。
  if (req.body && req.body.force === true) {
    if (!accessControl.hasPermission(req.authUser, 'jobs.backfill')) {
      return res.status(403).json({
        error: '无权限：强制重拉外部数据需要 jobs.backfill 权限',
        permission: 'jobs.backfill',
        denied: 'permission',
      });
    }
    await adminRepository.markJobSlotForce({ slotId });
    slot.request_payload = { ...(slot.request_payload || {}), force: true };
  }
  await audit(req, 'job_retry', slot.job_code, { detail: '后台手动补跑已入队', metadata: { slotId, queued: true } });
  res.status(202).json({ ok: true, queued: true, slotId, slot });
}));
router.post('/jobs/hkex-calendar-correction', requirePermission('jobs.backfill'), asyncHandler(async (req, res) => {
  try {
    const correction = validateManualCorrection(req.body || {});
    const manualCorrection = {
      date: correction.date,
      status: correction.isOpen ? 'open' : 'closed',
      sessionType: correction.sessionType,
      closeTime: correction.closeTime,
      evidenceUrl: correction.evidenceUrl,
      reason: correction.reason,
      correctedBy: req.session.user,
    };
    const slot = await enqueueManualJob('hk_trade_calendar_sync', { manualCorrection });
    if (!slot) return res.status(400).json({ error: '港交所交易日历任务不可用' });
    await audit(req, 'hkex_calendar_correction_queue', correction.date, {
      detail: correction.reason,
      metadata: { date: correction.date, status: manualCorrection.status, sourceHost: new URL(correction.evidenceUrl).hostname, slotId: slot.slot_id },
    });
    return res.status(202).json({ ok: true, queued: true, slotId: slot.slot_id, date: correction.date });
  } catch (error) {
    await audit(req, 'hkex_calendar_correction_queue', String(req.body && req.body.date || ''), {
      result: 'failure', detail: error.message || String(error),
    });
    return res.status(400).json({ error: error.message || '港交所人工修正参数无效' });
  }
}));
// 可转债旧公告重新解析：manualOnly 任务的人工入口（2026-10-26 补）。
// 事故背景：该任务标了 manualOnly 却没有任何触发入口，解析器版本变更后历史积压无法消化，
// calendar 阶段每天判失败并把下游打新日历一起堵住。任何"必须回放"的升级都要能从这里排队，
// 且必须走统一执行器与任务审计，不另建脚本或第二套调度。
router.post('/jobs/convertible-bond-reparse', requirePermission('jobs.backfill'), asyncHandler(async (req, res) => {
  const rawLimit = Number(req.body && req.body.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : null;
  const slot = await enqueueManualJob('convertible_bond_announcement_reparse', limit ? { limit } : {});
  if (!slot) return res.status(400).json({ error: '可转债重解析任务不可用' });
  await audit(req, 'convertible_bond_reparse_queue', 'reparse', {
    detail: '手动排队重解析已入库公告',
    metadata: { slotId: slot.slot_id, limit },
  });
  return res.status(202).json({ ok: true, queued: true, slotId: slot.slot_id, limit });
}));
// A10 沙盘历史窗口补齐：受独立 jobs.backfill 权限保护，统一承载每行业预热（默认 6 只）与定向补齐
router.post('/jobs/classroom-window-backfill', requirePermission('jobs.backfill'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const startYear = Number.parseInt(body.startYear, 10);
  const totalRounds = Number.parseInt(body.totalRounds || 15, 10);
  const industries = Array.isArray(body.industries) ? body.industries : [];
  const targetCodes = Array.isArray(body.targetCodes)
    ? body.targetCodes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean).slice(0, 24)
    : [];
  const targetIndustryCodes = Array.isArray(body.targetIndustryCodes)
    ? body.targetIndustryCodes.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  const candidatePoolOnly = body.candidatePoolOnly === true;
  const rawPerIndustry = body.perIndustryTarget != null ? Number.parseInt(body.perIndustryTarget, 10) : 6;
  const perIndustryTarget = Number.isInteger(rawPerIndustry) ? rawPerIndustry : 6;
  const rawLimitCodes = body.limitCodes != null ? Number.parseInt(body.limitCodes, 10) : null;
  const limitCodes = Number.isInteger(rawLimitCodes) && rawLimitCodes > 0 ? rawLimitCodes : null;

  if (!Number.isInteger(startYear) || startYear < 1990 || startYear > 2030) {
    return res.status(400).json({ error: '起始年份不合法（需为 1990-2030 整数）' });
  }
  if (!Number.isInteger(totalRounds) || totalRounds !== 15) {
    return res.status(400).json({ error: '沙盘补数轮次须为 15' });
  }
  if (perIndustryTarget < 3 || perIndustryTarget > 10) {
    return res.status(400).json({ error: '每行业预热目标须在 3-10 之间' });
  }
  const slot = await enqueueManualJob('classroom_window_backfill', {
    startYear,
    totalRounds,
    industries,
    targetCodes,
    targetIndustryCodes,
    perIndustryTarget,
    limitCodes,
    candidatePoolOnly,
    requestedBy: req.authUser ? req.authUser.username : req.session.user,
  });
  if (!slot) return res.status(400).json({ error: '沙盘历史窗口补齐任务不可用' });
  await audit(req, 'classroom_window_backfill_queue', String(startYear), {
    detail: `手动排队沙盘${candidatePoolOnly ? '候选池生成' : '历史窗口补齐'}（${startYear}-${startYear + totalRounds - 1}）`,
    metadata: {
      slotId: slot.slot_id,
      startYear,
      totalRounds,
      perIndustryTarget,
      industryCount: industries.length,
      targetCodeCount: targetCodes.length,
      targetIndustryCodeCount: targetIndustryCodes.length,
      candidatePoolOnly,
      limitCodes,
    },
  });
  return res.status(202).json({ ok: true, queued: true, slotId: slot.slot_id, startYear, totalRounds, perIndustryTarget });
}));
router.post('/jobs/slots/:slotId/validate', asyncHandler(async (req, res) => {
  const slotId = parseInt(req.params.slotId, 10);
  const result = await validateJobSlot(slotId);
  if (!result) {
    await audit(req, 'job_validate', String(slotId), { result: 'failure', detail: '任务计划不存在', metadata: { slotId } });
    return res.status(404).json({ error: '任务计划不存在' });
  }
  await audit(req, 'job_validate', String(result.slotId), { result: result.valid ? 'success' : 'failure', detail: result.message, metadata: { slotId: result.slotId, dataAsOf: result.dataAsOf } });
  res.status(result.valid ? 200 : 409).json(result);
}));
router.post('/jobs/slots/:slotId/acknowledge', asyncHandler(async (req, res) => {
  const slotId = parseInt(req.params.slotId, 10);
  const slot = await acknowledgeSlot(slotId);
  if (!slot) {
    await audit(req, 'job_acknowledge', String(slotId), { result: 'failure', detail: '任务计划不存在', metadata: { slotId } });
    return res.status(404).json({ error: '任务计划不存在' });
  }
  await audit(req, 'job_acknowledge', slot.job_code, { detail: '确认任务异常已接管', metadata: { slotId: slot.slot_id } });
  res.json({ ok: true, slot });
}));
router.get('/jobs/alerts', asyncHandler(async (req, res) => {
  res.json({ list: await listAlerts({ status: req.query.status || 'open', limit: req.query.limit }) });
}));
router.get('/jobs/notifications', asyncHandler(async (req, res) => {
  res.json({ list: await listAlerts({ status: req.query.status || 'open', limit: req.query.limit }) });
}));
router.post('/jobs/notifications/:alertId/resend', asyncHandler(async (req, res) => {
  const alertId = parseInt(req.params.alertId, 10);
  const result = await resendAlert(alertId);
  if (!result) {
    await audit(req, 'job_alert_resend', String(alertId), { result: 'failure', detail: '告警不存在' });
    return res.status(404).json({ error: '告警不存在' });
  }
  await audit(req, 'job_alert_resend', String(alertId), { result: result.ok ? 'success' : 'failure', detail: result.ok ? '告警邮件已重新投递' : (result.error || '告警邮件投递失败') });
  res.status(result.ok ? 200 : 503).json(result);
}));
router.post('/jobs/alerts/:alertId/acknowledge', asyncHandler(async (req, res) => {
  const alertId = parseInt(req.params.alertId, 10);
  const alert = await acknowledgeAlert(alertId);
  if (!alert) {
    await audit(req, 'job_alert_acknowledge', String(alertId), { result: 'failure', detail: '告警不存在' });
    return res.status(404).json({ error: '告警不存在' });
  }
  await audit(req, 'job_alert_acknowledge', String(alert.alert_id), { detail: '确认邮件告警' });
  res.json({ ok: true, alert });
}));
router.post('/jobs/circuits/resolve', asyncHandler(async (req, res) => {
  const source = String(req.body && req.body.source || '').trim();
  const apiName = String(req.body && req.body.apiName || '').trim();
  const fingerprint = String(req.body && req.body.tokenFingerprint || 'none').trim();
  const reason = String(req.body && req.body.reason || '').trim();
  if (!source || !apiName || !reason) return res.status(400).json({ error: '缺少来源、接口或解除原因' });
  const circuit = await manuallyCloseExternalCircuit(source, apiName, fingerprint);
  if (!circuit) {
    await audit(req, 'external_circuit_resolve', `${source}:${apiName}`, { result: 'failure', detail: '未找到开放熔断' });
    return res.status(404).json({ error: '未找到对应的开放熔断' });
  }
  await audit(req, 'external_circuit_resolve', `${source}:${apiName}`, {
    detail: reason.slice(0, 500), metadata: { source, apiName, tokenFingerprint: fingerprint },
  });
  res.json({ ok: true, circuit });
}));
router.post('/jobs/alert-email/test', asyncHandler(async (req, res) => {
  try {
    const result = await sendTestEmail();
    await audit(req, 'job_alert_email_test', 'smtp', { result: result.ok ? 'success' : 'failure', detail: result.ok ? '邮件测试成功' : result.error });
    res.status(result.ok ? 200 : 503).json(result);
  } catch (error) {
    await audit(req, 'job_alert_email_test', 'smtp', { result: 'failure', detail: String(error.message || error) });
    res.status(503).json({ ok: false, error: String(error.message || error) });
  }
}));
router.post('/jobs/backfill', asyncHandler(async (req, res) => {
  const id = await startJobRun('manual_backfill');
  try {
    const result = await backfillMissingCloses({ scanAllMissingDates: true });
    // 失败、需要授权改写的存量历史、以及被捕获的异常都必须反映到任务记录与接口状态，
    // 否则“补漏返回 200”会被当成历史价格已经补齐。
    const summary = summarizeBackfill(result);
    const { incomplete, failed, blockedRevision: blocked, errors, message } = summary;
    await finishJobRun(id, !incomplete, message);
    await audit(req, 'job_backfill', 'manual_backfill', {
      result: incomplete ? 'partial' : 'success',
      detail: '手动补漏收盘数据',
      metadata: {
        accounts: result.accounts, missingDates: result.missingDates, recorded: result.recorded,
        failed, blockedRevision: blocked, errors, incomplete,
      },
    });
    res.status(incomplete ? 409 : 200).json({
      ok: !incomplete, incomplete, message,
      accounts: result.accounts, missingDates: result.missingDates, recorded: result.recorded,
      failed, blockedRevision: blocked, errors,
    });
  } catch (e) {
    await finishJobRun(id, false, e.message || String(e));
    await audit(req, 'job_backfill', 'manual_backfill', { result: 'failure', detail: e.message || String(e) });
    res.status(500).json({ error: '补漏失败：' + (e.message || '未知错误') });
  }
}));
router.post('/jobs/holiday-sync', asyncHandler(async (req, res) => {
  const id = await startJobRun('manual_holiday_sync');
  try {
    const result = await ensureHolidaysCurrent();
    if (!result.ok) throw new Error(result.reason || '日历同步未完成');
    await finishJobRun(id, true, '手动触发休市日历核对');
    await audit(req, 'job_holiday_sync', 'manual_holiday_sync', { detail: '手动核对休市日历' });
    res.json({ ok: true });
  } catch (e) {
    await finishJobRun(id, false, e.message || String(e));
    await audit(req, 'job_holiday_sync', 'manual_holiday_sync', { result: 'failure', detail: e.message || String(e) });
    res.status(500).json({ error: '休市核对失败：' + (e.message || '未知错误') });
  }
}));

// ====== 休市日历（读写 holidays.json，即时生效，无需部署）======
router.get('/holidays', asyncHandler(async (req, res) => {
  const obj = loadHolidays();
  res.json({ updatedAt: obj.updatedAt || '', years: obj.years || {} });
}));
router.put('/holidays', asyncHandler(async (req, res) => {
  const { year, dates } = req.body || {};
  const y = String(year || '').trim();
  if (!/^\d{4}$/.test(y)) return res.status(400).json({ error: '年份格式错误' });
  if (!Array.isArray(dates)) return res.status(400).json({ error: '日期列表非法' });
  await saveManualHolidays(y, dates);
  await audit(req, 'holiday_edit', y, { detail: '维护' + y + '年休市日，共' + dates.length + '天' });
  res.json({ ok: true });
}));

// ====== 大模型配置（图片/Excel识别所用模型，支持多模型兜底）======
// 地址仅要求 HTTPS 合法 URL（管理员录入受信任，识别调用时仍走 SSRF 校验并放行已配置域名）
function isValidModelUrl(u) {
  try { return new URL(u).protocol === 'https:'; } catch (e) { return false; }
}

router.get('/models', asyncHandler(async (req, res) => {
  const list = await getModels();
  list.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
  res.json({
    list: list.map(function (m) {
      return {
        id: m.id, name: m.name, model: m.model, apiUrl: m.apiUrl,
        apiKey: maskKey(m.apiKey), enabled: m.enabled !== false,
        order: m.order || 0, status: getStatus(m.id)
      };
    })
  });
}));

router.post('/models', asyncHandler(async (req, res) => {
  const { name, model, apiUrl, apiKey, enabled } = req.body || {};
  if (!name || !model || !apiUrl || !apiKey) return res.status(400).json({ error: '名称、模型名、API地址、API Key 均必填' });
  if (!isValidModelUrl(apiUrl)) return res.status(400).json({ error: 'API 地址必须是合法的 HTTPS 网址' });
  const list = await getModels();
  const id = 'm_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const maxOrder = list.reduce(function (mx, m) { return Math.max(mx, m.order || 0); }, -1);
  list.push({
    id: id, name: String(name).trim(), model: String(model).trim(),
    apiUrl: String(apiUrl).trim(), apiKey: String(apiKey).trim(),
    enabled: enabled !== false, order: maxOrder + 1
  });
  await saveModels(list);
  await audit(req, 'model_create', id, { detail: '新增大模型 ' + name });
  res.json({ ok: true, id });
}));

router.put('/models/:id', asyncHandler(async (req, res) => {
  const { name, model, apiUrl, apiKey, enabled } = req.body || {};
  if (!name || !model || !apiUrl) return res.status(400).json({ error: '名称、模型名、API地址均必填' });
  if (!isValidModelUrl(apiUrl)) return res.status(400).json({ error: 'API 地址必须是合法的 HTTPS 网址' });
  const list = await getModels();
  const m = list.find(function (x) { return x.id === req.params.id; });
  if (!m) return res.status(404).json({ error: '模型不存在' });
  const nextApiUrl = String(apiUrl).trim();
  const targetChanged = new URL(nextApiUrl).origin !== new URL(m.apiUrl).origin;
  const hasNewKey = !!(apiKey && String(apiKey).indexOf('***') < 0 && String(apiKey).trim());
  if (targetChanged && !hasNewKey) {
    return res.status(400).json({ error: '更换 API 服务地址时必须同时填写新的 API Key' });
  }
  m.name = String(name).trim();
  m.model = String(model).trim();
  m.apiUrl = nextApiUrl;
  m.enabled = enabled !== false;
  // 前端回传的打码 Key（含 ***）表示未改动，保留库中原值；否则更新
  if (hasNewKey) m.apiKey = String(apiKey).trim();
  await saveModels(list);
  await audit(req, 'model_update', m.id, { detail: '编辑大模型 ' + m.name });
  res.json({ ok: true });
}));

router.delete('/models/:id', asyncHandler(async (req, res) => {
  const list = await getModels();
  const m = list.find(function (x) { return x.id === req.params.id; });
  if (!m) return res.status(404).json({ error: '模型不存在' });
  await saveModels(list.filter(function (x) { return x.id !== req.params.id; }));
  await audit(req, 'model_delete', m.id, { detail: '删除大模型 ' + m.name });
  res.json({ ok: true });
}));

// 设为默认：排到最前并整体重新编号
router.post('/models/:id/default', asyncHandler(async (req, res) => {
  const list = await getModels();
  const m = list.find(function (x) { return x.id === req.params.id; });
  if (!m) return res.status(404).json({ error: '模型不存在' });
  list.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
  const rest = list.filter(function (x) { return x.id !== m.id; });
  const ordered = [m].concat(rest);
  ordered.forEach(function (x, i) { x.order = i; });
  await saveModels(ordered);
  await audit(req, 'model_default', m.id, { detail: '设为默认大模型 ' + m.name });
  res.json({ ok: true });
}));

// 上移/下移：与相邻模型交换顺序
router.post('/models/:id/move', asyncHandler(async (req, res) => {
  const dir = req.body && req.body.dir;
  if (dir !== 'up' && dir !== 'down') return res.status(400).json({ error: '方向非法' });
  const list = await getModels();
  list.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
  const idx = list.findIndex(function (x) { return x.id === req.params.id; });
  if (idx < 0) return res.status(404).json({ error: '模型不存在' });
  const swap = dir === 'up' ? idx - 1 : idx + 1;
  if (swap < 0 || swap >= list.length) return res.json({ ok: true });
  const tmp = list[idx]; list[idx] = list[swap]; list[swap] = tmp;
  list.forEach(function (x, i) { x.order = i; });
  await saveModels(list);
  await audit(req, 'model_move', req.params.id, { detail: '调整大模型顺序' });
  res.json({ ok: true });
}));

// 测试连通性：发一次真实小请求（纯文本、极小 token），返回耗时与结果
router.post('/models/:id/test', asyncHandler(async (req, res) => {
  const list = await getModels();
  const m = list.find(function (x) { return x.id === req.params.id; });
  if (!m) return res.status(404).json({ error: '模型不存在' });
  const t0 = Date.now();
  try {
    // 管理员可配置自定义 HTTPS 域名，但连通性测试仍必须拒绝私网、回环和非 HTTPS 地址。
    const modelHost = new URL(m.apiUrl).hostname.toLowerCase();
    assertSafeUrl(m.apiUrl, [modelHost]);
    const r = await fetchSafeAi(m.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + m.apiKey },
      body: JSON.stringify({
        model: m.model,
        messages: [{ role: 'user', content: '只回复OK两个字母' }],
        max_tokens: 5,
        temperature: 0
      }),
      signal: AbortSignal.timeout(20000)
    }, [modelHost]);
    const ms = Date.now() - t0;
    if (!r.ok) {
      const t = await r.text();
      const err = 'HTTP ' + r.status + ' ' + String(t).slice(0, 150);
      recordStatus(m.id, false, err, ms);
      return res.json({ ok: false, ms: ms, error: err });
    }
    const d = await r.json();
    const reply = (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
    recordStatus(m.id, true, '', ms);
    res.json({ ok: true, ms: ms, reply: String(reply).slice(0, 50) });
  } catch (e) {
    const ms = Date.now() - t0;
    recordStatus(m.id, false, e.message, ms);
    res.json({ ok: false, ms: ms, error: e.message });
  }
}));

// ====== 操作审计 ======
router.get('/audit', asyncHandler(async (req, res) => {
  const filter = {
    module: (req.query.module || '').trim(),
    actor: (req.query.actor || '').trim(),
    result: (req.query.result || '').trim(),
  };
  res.json({ list: await listAudit(req.query.limit, filter), modules: Object.keys(AUDIT_MODULES) });
}));

// ====== 知识分享管理 ======
// 文章列表（支持分页、按状态筛选）
router.get('/knowledge/articles', asyncHandler(async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const status = (req.query.status || '').trim();
  const params = [];
  let where = '';
  if (status === 'draft' || status === 'published') { params.push(status); where = 'WHERE a.status=$1'; }
  const rows = await knowledgeRepository.adminListArticles({ where, values: params, limit, offset });
  const total = await knowledgeRepository.countArticles({ where, values: params });
  res.json({ total, list: rows, limit, offset });
}));
// 删除文章
router.delete('/knowledge/articles/:id', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  await commentService.deleteArticle(id);
  await audit(req, 'ks_article_delete', id, { detail: '后台删除投资笔记文章' });
  res.json({ ok: true });
}));
// 修改文章状态（草稿/发布）：
// 2026-11-30 §9.3.1：内容审核员仅可下架（draft）；发布分支执行与前台一致的作者归属 + 栏目写作/发布权限判定，不可代他人发布。
router.put('/knowledge/articles/:id/status', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const status = req.body && req.body.status;
  if (status !== 'draft' && status !== 'published') return res.status(400).json({ error: '状态非法' });
  if (status === 'published') {
    const accessRow = await knowledgeRepository.readArticleAccess({ id });
    if (!accessRow) return res.status(404).json({ error: '文章不存在' });
    const actor = req.authUser ? req.authUser.username : req.session.user;
    if (accessRow.author_username !== actor) {
      return res.status(403).json({ error: '内容审核员不能代他人发布文章，请由作者本人发布' });
    }
    const kind = accessRow.article_kind === 'research' ? 'research' : 'note';
    const writePerm = kind === 'research' ? 'research.write_own' : 'notes.write_own';
    const publishPerm = kind === 'research' ? 'research.publish_own' : 'notes.publish_own';
    if (accessRow.status !== 'published' && !accessControl.hasPermission(req.authUser, writePerm)) {
      return res.status(403).json({ error: '无权限：需要 ' + writePerm + ' 权限', permission: writePerm, denied: 'permission' });
    }
    if (!accessControl.hasPermission(req.authUser, publishPerm)) {
      return res.status(403).json({ error: '无权限：需要 ' + publishPerm + ' 权限', permission: publishPerm, denied: 'permission' });
    }
    const curRow = await knowledgeRepository.readArticleShareToken({ id });
    if (!curRow) return res.status(404).json({ error: '文章不存在' });
    const token = curRow.share_token || crypto.randomBytes(24).toString('hex');
    await commentService.publishArticle({ token, id });
  } else {
    await commentService.unpublishArticle(id);
  }
  await audit(req, 'ks_article_status', id, { detail: status === 'published' ? '发布' : '撤回' });
  res.json({ ok: true });
}));

// 评论列表（支持分页、按文章筛选）
router.get('/knowledge/comments', asyncHandler(async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const articleId = req.query.article_id ? parseInt(req.query.article_id, 10) : null;
  const params = [];
  let where = '';
  if (articleId) { params.push(articleId); where = 'WHERE c.article_id=$1'; }
  const rows = await knowledgeRepository.adminListComments({ where, values: params, limit, offset });
  const total = await knowledgeRepository.countComments({ where, values: params });
  res.json({ total, list: rows, limit, offset });
}));
// 删除评论
router.delete('/knowledge/comments/:id', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  await commentService.deleteComment(id);
  await audit(req, 'ks_comment_delete', id, { detail: '后台删除评论' });
  res.json({ ok: true });
}));

// 写权限用户列表
router.get('/knowledge/users', asyncHandler(async (req, res) => {
  const search = (req.query.search || '').trim();
  const params = [];
  let where = '';
  if (search) { params.push('%' + search + '%'); where = 'WHERE username ILIKE $1'; }
  const rows = await knowledgeRepository.adminListUsers({ where, values: params });
  res.json({ list: rows });
}));
// 旧写作开关已停用，统一走「用户与权限」角色分配
router.post('/knowledge/users/:username/permission', asyncHandler(async (req, res) => {
  await audit(req, 'ks_permission', req.params.username, { result: 'failure', detail: '旧写作开关已停用，请改用用户与权限角色分配' });
  return res.status(410).json({ error: '旧写作开关已停用，请在「用户与权限」中分配投资笔记作者或研究作者角色' });
}));

// ====== 全局参数与外部 API 混合入口（2026-11-30 §9.3.1 键级权限映射 + 未知键拒绝 + 全通过再同事务提交）======
const SETTINGS_KEY_PERMISSIONS = {
  register_open: 'settings.write',
  register_code: 'settings.write',
  require_email: 'settings.write',
  courses_public: 'settings.write',
  external_api: 'integrations.write',
};

router.get('/settings', asyncHandler(async (req, res) => {
  const canReadSettings = accessControl.hasPermission(req.authUser, 'settings.read');
  const canReadIntegrations = accessControl.hasPermission(req.authUser, 'integrations.read');
  const out = {};
  if (canReadSettings) {
    const [regOpen, regCode, email, coursesPublic] = await Promise.all([
      getConfig('register_open', '1'),
      getConfig('register_code', REGISTER_CODE || ''),
      getConfig('require_email', '0'),
      getConfig('courses_public', '0'),
    ]);
    out.register_open = regOpen;
    out.register_code = regCode;
    out.require_email = email;
    out.courses_public = coursesPublic;
  }
  if (canReadIntegrations) {
    out.external_apis = await getExternalApiSettings();
  }
  res.json(out);
}));

router.put('/settings', asyncHandler(async (req, res) => {
  const b = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : null;
  if (!b) return res.status(400).json({ error: '请求体必须为 JSON 对象' });
  const keys = Object.keys(b);
  if (!keys.length) return res.status(400).json({ error: '未提供任何待更新的配置项' });

  // 1) 登记配置键校验：拒绝任何未知键
  const unknownKeys = keys.filter(function (k) { return !Object.prototype.hasOwnProperty.call(SETTINGS_KEY_PERMISSIONS, k); });
  if (unknownKeys.length) {
    return res.status(400).json({ error: '包含未登记的配置项：' + unknownKeys.join('、') });
  }

  // 2) 键级权限整批校验：缺任一权限即整批 403，零写入且不暴露任何原配置值
  const requiredPerms = Array.from(new Set(keys.map(function (k) { return SETTINGS_KEY_PERMISSIONS[k]; })));
  const missingPerms = requiredPerms.filter(function (p) { return !accessControl.hasPermission(req.authUser, p); });
  if (missingPerms.length) {
    return res.status(403).json({
      error: '无权限：缺少 ' + missingPerms.join('、') + ' 权限',
      permission: missingPerms[0],
      missingPermissions: missingPerms,
      denied: 'permission',
    });
  }

  // 3) 字段校验全部通过后再写入，避免部分提交
  const externalInput = Object.prototype.hasOwnProperty.call(b, 'external_api') ? b.external_api : null;
  let externalProvider = '';
  if (externalInput !== null) {
    if (!externalInput || typeof externalInput !== 'object' || Array.isArray(externalInput) || !externalInput.provider) {
      return res.status(400).json({ error: 'external_api 必须包含有效的 provider' });
    }
    externalProvider = String(externalInput.provider).trim();
    if (!EXTERNAL_API_PROVIDERS[externalProvider]) {
      return res.status(400).json({ error: '不支持的外部 API' });
    }
  }

  const configWrites = [];
  if (Object.prototype.hasOwnProperty.call(b, 'register_open')) {
    configWrites.push({ key: 'register_open', value: (b.register_open === false || b.register_open === '0') ? '0' : '1' });
  }
  if (Object.prototype.hasOwnProperty.call(b, 'register_code')) {
    configWrites.push({ key: 'register_code', value: b.register_code || '' });
  }
  if (Object.prototype.hasOwnProperty.call(b, 'require_email')) {
    configWrites.push({ key: 'require_email', value: (b.require_email === true || b.require_email === '1') ? '1' : '0' });
  }
  if (Object.prototype.hasOwnProperty.call(b, 'courses_public')) {
    configWrites.push({ key: 'courses_public', value: (b.courses_public === true || b.courses_public === '1') ? '1' : '0' });
  }

  // 4) 站点配置与审计同一事务提交；外部 API 凭据沿用既有加密保存链路并严格审计
  const actor = req.authUser ? req.authUser.username : req.session.user;
  if (configWrites.length) {
    const client = await pool.connect();
    try {
      await txControl.begin(client);
      for (const item of configWrites) {
        await adminRepository.upsertPlatformConfig(item, client);
      }
      await accessControl.auditStrict(client, {
        actor: actor,
        action: 'settings_update',
        target: 'global',
        requestId: req.id,
        detail: '更新全局参数：' + configWrites.map(function (w) { return w.key; }).join('、'),
        metadata: { keys: configWrites.map(function (w) { return w.key; }) },
      });
      await txControl.commit(client);
    } catch (e) {
      await txControl.rollback(client).catch(function () {});
      throw e;
    } finally {
      client.release();
    }
  }

  if (externalInput) {
    await saveProviderSettings(externalProvider, {
      primary_token: typeof externalInput.primary_token === 'string' ? externalInput.primary_token : undefined,
      backup_token: typeof externalInput.backup_token === 'string' ? externalInput.backup_token : undefined,
      clear_primary: externalInput.clear_primary === true,
      clear_backup: externalInput.clear_backup === true,
      mode: externalInput.mode,
      notify_on_switch: externalInput.notify_on_switch,
    });
    await accessControlRepo.insertAudit(pool, {
      actor: actor,
      action: 'settings_external_api',
      target: externalProvider,
      requestId: req.id,
      detail: '更新外部 API 主备参数',
      metadata: {
        provider: externalProvider,
        mode: externalInput.mode,
        notify_on_switch: externalInput.notify_on_switch,
        primary_changed: Boolean(externalInput.primary_token && String(externalInput.primary_token).trim()) || externalInput.clear_primary === true,
        backup_changed: Boolean(externalInput.backup_token && String(externalInput.backup_token).trim()) || externalInput.clear_backup === true,
      },
    });
  }

  const resp = { ok: true };
  if (accessControl.hasPermission(req.authUser, 'integrations.read') || accessControl.hasPermission(req.authUser, 'integrations.write')) {
    resp.external_apis = await getExternalApiSettings();
  }
  res.json(resp);
}));

// 外部 API 主备手动切换：模式为 auto 时恢复自动故障转移。
router.post('/settings/external-api/:provider/switch', asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || '').trim();
  const mode = String(req.body && req.body.mode || '').trim();
  if (!EXTERNAL_API_PROVIDERS[provider]) return res.status(400).json({ error: '不支持的外部 API' });
  if (!['auto', 'primary', 'backup'].includes(mode)) return res.status(400).json({ error: '切换模式非法' });
  const runtime = await switchProvider(provider, mode, { reason: '后台手动切换' });
  await audit(req, 'settings_external_api_switch', provider, {
    detail: `手动切换外部 API 到${mode === 'auto' ? '自动模式' : mode === 'primary' ? '主 Token' : '备用 Token'}`,
    metadata: { provider, mode },
  });
  const settings = await getExternalApiSettings();
  res.json({ ok: true, provider, mode: runtime.mode, settings: settings[provider] });
}));

// 外部 API 可用性测试：只测试指定主/备凭据，不触发自动故障转移。
router.post('/settings/external-api/:provider/test', asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || '').trim();
  const role = String(req.body && req.body.role || 'current').trim();
  const apiName = String(req.body && req.body.api_name || 'trade_cal').trim();
  if (!EXTERNAL_API_PROVIDERS[provider]) return res.status(400).json({ error: '不支持的外部 API' });
  if (!['primary', 'backup', 'current'].includes(role)) return res.status(400).json({ error: '测试目标非法' });
  const result = await testProviderAvailability(provider, role, apiName);
  await audit(req, 'settings_external_api_test', provider, {
    result: result.ok ? 'success' : 'failure',
    detail: `${result.role === 'primary' ? '主' : '备用'} API 测试：${result.message}`,
    metadata: { provider, role: result.role, api_name: result.api_name, status: result.status, latency_ms: result.latency_ms },
  });
  const settings = await getExternalApiSettings();
  res.json({ ok: result.ok, result, settings: settings[provider] });
}));

// 外部 API 接口策略：只接受规则字段，凭据指纹由服务端当前主/备 Token 计算，客户端不能提交。
router.put('/settings/external-api/:provider/policies', asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || '').trim();
  if (!EXTERNAL_API_PROVIDERS[provider]) return res.status(400).json({ error: '不支持的外部 API' });
  const input = req.body && Array.isArray(req.body.policies) ? req.body.policies : [req.body || {}];
  if (!input.length || input.length > 100) return res.status(400).json({ error: '策略数量非法' });
  if (input.some(item => !item || typeof item !== 'object' || Array.isArray(item))) return res.status(400).json({ error: '策略格式非法' });
  const runtime = await getProviderRuntime(provider);
  for (const item of input) {
    const profile = String(item.credential_profile || item.credentialProfile || 'anonymous');
    if (!['primary', 'backup', 'anonymous'].includes(profile)) return res.status(400).json({ error: '凭据角色非法' });
    const token = profile === 'primary' ? runtime.primary : profile === 'backup' ? runtime.backup : '';
    await upsertSourceEndpointPolicy({
      ...item,
      source_code: provider,
      credential_profile: profile,
      credential_fingerprint: tokenFingerprint(token),
    });
  }
  await audit(req, 'settings_external_api_policies', provider, {
    detail: `更新${input.length}条接口策略`, metadata: {
      provider, count: input.length,
      api_names: input.map(item => String(item.api_name || item.apiName || '*').slice(0, 64)),
    },
  });
  const settings = await getExternalApiSettings();
  res.json({ ok: true, settings: settings[provider] });
}));

// ====== 套利机会审核 ======
router.get('/arbitrage/candidates', asyncHandler(async (req, res) => {
  const { page = 1, page_size = 50, status = 'pending' } = req.query;
  const result = await arbitrageSvc.getCandidates(parseInt(page), parseInt(page_size), status);
  res.json(result);
}));

router.get('/arbitrage/:caseId', asyncHandler(async (req, res) => {
  const detail = await arbitrageSvc.getCaseDetail(parseInt(req.params.caseId));
  if (!detail) return res.status(404).json({ error: '未找到该事件' });
  res.json(detail);
}));

router.patch('/arbitrage/:caseId', asyncHandler(async (req, res) => {
  // 审核人取自统一会话校验后的 req.authUser：req.session.user 是用户名字符串，
  // 早先按对象取 .username 会得到 undefined，审核记录因此缺失操作者。
  const reviewer = (req.authUser && req.authUser.username)
    || (req.session && typeof req.session.user === 'string' ? req.session.user : '')
    || '';
  if (!reviewer) return res.status(401).json({ error: '未登录' });
  const updated = await arbitrageSvc.updateCase(parseInt(req.params.caseId), req.body || {}, reviewer);
  if (!updated) return res.status(404).json({ error: '未找到该事件' });
  await audit(req, 'arbitrage_review', String(req.params.caseId), { detail: '审核/修改套利事件' });
  res.json({ ok: true, case: updated });
}));

router.post('/arbitrage/:caseId/reparse', asyncHandler(async (req, res) => {
  const caseId = parseInt(req.params.caseId, 10);
  try {
    const result = await arbitrageSvc.queueReparseCase(caseId);
    if (!result) {
      await audit(req, 'arbitrage_reparse', String(caseId), { result: 'failure', detail: '未找到该事件', metadata: { caseId, resetRetries: true } });
      return res.status(404).json({ error: '未找到该事件' });
    }
    await audit(req, 'arbitrage_reparse', String(caseId), {
      result: result.ok ? 'success' : 'failure',
      detail: result.message || result.error || '人工重新解析已进入任务队列',
      metadata: { caseId, resetRetries: true, queued: Boolean(result.queued), slotId: result.slotId || null },
    });
    res.status(result.ok ? 202 : 503).json(result);
  } catch (error) {
    const safeError = sanitizeJobError(error.message || error, 500);
    await audit(req, 'arbitrage_reparse', String(caseId), { result: 'failure', detail: safeError, metadata: { caseId, resetRetries: true } });
    res.status(500).json({ error: safeError });
  }
}));

router.post('/arbitrage/sync', asyncHandler(async (req, res) => {
  try {
    const result = await arbitrageSvc.triggerSync();
    await audit(req, 'arbitrage_sync', 'manual', {
      result: result.ok ? 'success' : 'failure',
      detail: result.ok ? '手动套利公告同步已进入持久化任务队列' : result.error,
      metadata: { slotId: result.slotId || null, queued: Boolean(result.queued) },
    });
    res.status(result.ok ? 202 : 503).json(result);
  } catch (error) {
    const safeError = sanitizeJobError(error.message || error, 500);
    await audit(req, 'arbitrage_sync', 'manual', { result: 'failure', detail: safeError, metadata: { queued: false } });
    res.status(503).json({ ok: false, error: safeError });
  }
}));

// 反馈管理：挂在既有员工/权限中间件之后，路由内再按具体动作权限校验
router.use('/feedback', require('./adminFeedback'));
// 权限管理：内置角色、账号角色分配、权限反查、反馈收件设置（要求 access.manage）
router.use('/access', require('./adminAccess'));
// 站内通知群发：仅系统管理员（路径派发已判 admin_only，子路由再按管理员身份校验一次）
router.use('/notifications', require('./adminNotifications'));
// 社群会员持仓分析工作台与分派配置（路径派发已按动作细分，子路由内再次校验）
router.use('/holdings-review', require('./adminHoldingsReview'));

module.exports = router;
// 供测试核验能力派发矩阵（2026-10-21 审查 R-2：未登记路径默认拒绝）
module.exports.adminCapabilityForPath = adminCapabilityForPath;

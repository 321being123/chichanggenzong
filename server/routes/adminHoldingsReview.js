// ========== 社群会员持仓分析：后台工作台、分派配置与权益期核对路由（/api/admin/holdings-review）==========
// 契约见 docs/后台功能权限研发方案_20261129.md §12.2 / §12.4 / §12.5。
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requirePermission, requireAnyPermission, setPrivateNoStore } = require('../middleware/auth');
const svc = require('../services/holdingsReviewService');

function actorOf(req) {
  return (req.authUser && req.authUser.username) || (req.session && req.session.user) || '';
}

router.use(function (req, res, next) {
  setPrivateNoStore(res);
  next();
});

// 工作台申请列表（仅返回最小分派元数据，不含持仓快照与草稿）
router.get('/requests', requireAnyPermission(['holdings_review.handle', 'holdings_review.assign']), asyncHandler(async (req, res) => {
  const data = await svc.listWorkbenchRequests(req.authUser, {
    scope: req.query.scope,
    status: req.query.status,
    limit: req.query.limit,
  });
  res.json(data);
}));

// 申请详情（必须 holdings_review.handle 且已分派给本人；返回匿名快照、草稿与财报复核）
router.get('/requests/:id', requirePermission('holdings_review.handle'), asyncHandler(async (req, res) => {
  const data = await svc.getWorkbenchRequestDetail(req.authUser, req.params.id);
  res.json(data);
}));

// 领取/开始受理（事务行锁，从待领或本人待受理进入 in_review）
router.post('/requests/:id/claim', requirePermission('holdings_review.handle'), asyncHandler(async (req, res) => {
  const data = await svc.claimRequest(req.authUser, req.params.id);
  res.json(data);
}));

// 保存草稿（draft_revision 并发乐观锁 + 锁定当前财报基线）
router.put('/requests/:id/draft', requirePermission('holdings_review.handle'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.saveDraft(req.authUser, req.params.id, {
    expectedRevision: body.expectedRevision,
    draft: body.draft,
  });
  res.json(data);
}));

// 要求会员补充文字说明（进入 needs_info）
router.post('/requests/:id/request-info', requirePermission('holdings_review.handle'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.requestMoreInfo(req.authUser, req.params.id, body.prompt);
  res.json(data);
}));

// 确认无法受理并返还原期额度（进入 declined）
router.post('/requests/:id/decline', requirePermission('holdings_review.handle'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.declineRequest(req.authUser, req.params.id, body.reason);
  res.json(data);
}));

// 发布报告 / 文字勘误 / 按最新财报重评（生成不可覆盖版本 + 同事务通知会员本人）
router.post('/requests/:id/publish', requirePermission('holdings_review.handle'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.publishReport(req.authUser, req.params.id, {
    revisionKind: body.revisionKind,
    expectedRevision: body.expectedRevision,
    content: body.content || body.draft,
    confirmFinancialChanges: Boolean(body.confirmFinancialChanges),
    confirmUpdateBaselines: Boolean(body.confirmUpdateBaselines),
  });
  res.json(data);
}));

// 改派申请（holdings_review.assign；收回原处理人详情访问与旧待办未读）
router.post('/requests/:id/reassign', requirePermission('holdings_review.assign'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.reassignRequest(req.authUser, req.params.id, {
    targetUsername: body.targetUsername,
    reason: body.reason,
    requestId: req.id,
  });
  res.json(data);
}));

// 默认处理人配置读取
router.get('/config/default-handler', requireAnyPermission(['holdings_review.handle', 'holdings_review.assign']), asyncHandler(async (req, res) => {
  const data = await svc.getDefaultHandlerConfig();
  res.json(data);
}));

// 默认处理人配置更新（保存为稳定账号主体 + 审计）
router.put('/config/default-handler', requirePermission('holdings_review.assign'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.updateDefaultHandlerConfig({
    username: body.username,
    expectedVersion: body.expectedVersion,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(data);
}));

// 手工核对权益期列表与补录（复用现有会员管理权限 access.manage，每期仍为 2 次）
router.get('/periods', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const list = await svc.listAdminPeriods({
    username: req.query.username,
    coverageYear: req.query.coverageYear,
    limit: req.query.limit,
  });
  res.json({ list: list });
}));

router.post('/periods/manual-grant', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const period = await svc.grantManualPeriod({
    username: body.username,
    coverageYear: body.coverageYear,
    startsAt: body.startsAt,
    endsAt: body.endsAt,
    evidenceNote: body.evidenceNote,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.status(201).json({ period: period });
}));

// 结构化业务错误透传（保留 code / denied / permission / currentRevision / changedItems）
router.use(function (err, req, res, next) {
  if (!err || !err.status || err.status >= 500) return next(err);
  const payload = { error: err.message || '请求失败' };
  if (err.code) payload.code = err.code;
  if (err.denied) payload.denied = err.denied;
  if (err.permission) payload.permission = err.permission;
  if (err.currentRevision !== undefined) payload.currentRevision = err.currentRevision;
  if (err.currentVersion !== undefined) payload.currentVersion = err.currentVersion;
  if (Array.isArray(err.changedItems)) payload.changedItems = err.changedItems;
  return res.status(err.status).json(payload);
});

module.exports = router;

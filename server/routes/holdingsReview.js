// ========== 社群会员持仓分析：会员本人接口（/api/holdings-review，方案 §12）==========
// 准入：全部要求登录与本人主体归属，统一 Cache-Control: private, no-store。
// 新申请与预览额外在服务层校验有效付费社群会员角色、有效权益期、holdings_review.submit 与剩余额度。
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requireLogin, setPrivateNoStore } = require('../middleware/auth');
const svc = require('../services/holdingsReviewService');
const { recordServerEvent } = require('../services/siteAnalytics');

router.use(function (req, res, next) {
  setPrivateNoStore(res);
  next();
});
router.use(requireLogin);

// 会员权益概览 + 我的申请列表
router.get('/overview', asyncHandler(async (req, res) => {
  const data = await svc.getMemberOverview(req.authUser);
  res.json(data);
}));

// 申请预览（合并所选本人账户、校验已落库价格与汇率、生成 holdingsVersion 与匿名快照预览）
router.post('/preview', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.previewPortfolio(req.authUser, {
    selectedAccounts: body.selectedAccounts,
  });
  res.json(data);
}));

// 提交持仓分析申请（clientRequestId 幂等 + 锁内串行化扣次 + 同事务通知默认处理人）
router.post('/requests', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await svc.submitRequest(req.authUser, {
    clientRequestId: body.clientRequestId,
    selectedAccounts: body.selectedAccounts,
    holdingsVersion: body.holdingsVersion,
    consentVersion: body.consentVersion,
    consentConfirmed: Boolean(body.consentConfirmed),
    memberNote: body.memberNote,
    stockNotes: body.stockNotes,
  });
  if (!result.idempotentReplay) {
    recordServerEvent('feature_result', {
      pageKey: 'holdings.review', featureKey: 'membership_review', actionKey: 'holdings_review_submit',
      resultStatus: 'success', targetType: 'review',
      flowType: 'holdings_review', flowId: result.request && result.request.id,
      module: 'membership',
    }, { req, username: req.authUser.username, dedupeKey: `hr-submit:${result.request && result.request.id}` }).catch(() => {});
  }
  res.status(result.idempotentReplay ? 200 : 201).json(result);
}));

// 本人单笔申请详情、已发布报告及打开时只读财报复核结果
router.get('/requests/:id', asyncHandler(async (req, res) => {
  const data = await svc.getMemberRequestDetail(req.authUser, req.params.id);
  res.json(data);
}));

// 会员自助撤回（仅 submitted 状态允许，返还原权益期一次额度并失效待办通知）
router.post('/requests/:id/withdraw', asyncHandler(async (req, res) => {
  const data = await svc.withdrawMemberRequest(req.authUser, req.params.id);
  res.json(data);
}));

// 会员补充文字说明（仅 needs_info 状态允许，保留原持仓快照，状态回到 in_review）
router.post('/requests/:id/supplement', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const data = await svc.submitMemberSupplement(req.authUser, req.params.id, body.supplementNote);
  res.json(data);
}));

// 结构化业务错误透传（保留 code / denied / permission / latestHoldingsVersion）
router.use(function (err, req, res, next) {
  if (!err || !err.status || err.status >= 500) return next(err);
  const payload = { error: err.message || '请求失败' };
  if (err.code) payload.code = err.code;
  if (err.denied) payload.denied = err.denied;
  if (err.permission) payload.permission = err.permission;
  if (err.latestHoldingsVersion) payload.latestHoldingsVersion = err.latestHoldingsVersion;
  return res.status(err.status).json(payload);
});

module.exports = router;

// ========== 套利机会公开接口 ==========
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const svc = require('../services/arbitrageService');
const { recordServerEvent } = require('../services/siteAnalytics');
const { optionalLogin, requireLogin } = require('../middleware/auth');

// 列表
router.get('/', optionalLogin, asyncHandler(async (req, res) => {
  const { type = 'a_stock', page = 1, page_size = 50 } = req.query;
  const result = await svc.getArbitrageList(type, parseInt(page), parseInt(page_size), req.authUser && req.authUser.username);
  res.set('Cache-Control', 'private, no-store');
  res.json(result);
}));

router.get('/unread-count', optionalLogin, asyncHandler(async (req, res) => {
  const state = await svc.getArbitrageBadgeState(req.authUser && req.authUser.username);
  res.set('Cache-Control', 'private, no-store');
  res.json(state);
}));

// 详情
router.post('/:caseId/seen', requireLogin, asyncHandler(async (req, res) => {
  const caseId = Number(req.params.caseId);
  if (!/^[1-9]\d*$/.test(req.params.caseId) || !Number.isSafeInteger(caseId)) {
    return res.status(400).json({ error: '机会编号无效' });
  }
  const saved = await svc.markArbitrageSeen(req.authUser.username, caseId);
  if (!saved) return res.status(404).json({ error: '未找到该套利机会' });
  recordServerEvent('feature_result', {
    pageKey: 'arbitrage.detail', featureKey: 'arbitrage', actionKey: 'arbitrage_seen',
    resultStatus: 'success', module: 'arbitrage',
  }, { req, username: req.authUser.username, dedupeKey: `arb-seen:${req.authUser.username}:${caseId}` }).catch(() => {});
  res.json(Object.assign({ ok: true }, await svc.getArbitrageBadgeState(req.authUser.username)));
}));

router.get('/:caseId', optionalLogin, asyncHandler(async (req, res) => {
  const caseId = Number(req.params.caseId);
  if (!/^[1-9]\d*$/.test(req.params.caseId) || !Number.isSafeInteger(caseId)) {
    return res.status(404).json({ error: '未找到该套利事件或尚未审核通过' });
  }
  const detail = await svc.getArbitrageDetail(caseId, req.authUser && req.authUser.username);
  if (!detail) return res.status(404).json({ error: '未找到该套利事件或尚未审核通过' });
  res.set('Cache-Control', 'private, no-store');
  res.json(detail);
}));

module.exports = router;

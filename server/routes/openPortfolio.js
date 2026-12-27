// ========== 本人持仓开放只读路由（/api/open/portfolio，独立 Bearer API 密钥鉴权，零 Cookie 依赖） ==========
'use strict';

const express = require('express');
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const {
  tokenSubjectKey,
  createOpenAuthIpLimiter,
  createRequireOpenApiToken,
  sendKnownError,
  setOpenApiHeaders,
} = require('../middleware/openApiAuth');
const openPortfolioService = require('../application/openPortfolioService');

const router = express.Router();

const portfolioAuthIpLimiter = createOpenAuthIpLimiter('open-pf-auth', 60);
const requireOpenPortfolioToken = createRequireOpenApiToken({ namespace: 'open-pf' });

const portfolioReadLimiter = rateLimit({
  prefix: 'open-pf-read',
  windowMs: 60 * 1000,
  max: 60,
  getKey: tokenSubjectKey,
  message: '持仓接口请求过于频繁，请稍后再试',
});

// 成功与失败响应均强制禁止缓存并按 Authorization 隔离
router.use((_req, res, next) => {
  setOpenApiHeaders(res);
  return next();
});

router.use(portfolioAuthIpLimiter, requireOpenPortfolioToken, portfolioReadLimiter);

// 仅列出本密钥已授权且仍归属该主体的账户
router.get('/accounts', asyncHandler(async (req, res) => {
  try {
    const result = await openPortfolioService.listAuthorizedAccounts({
      user: req.openAuthUser,
      token: req.apiToken,
    });
    return res.json(result);
  } catch (e) {
    return sendKnownError(res, e, '读取授权账户失败');
  }
}));

// 读取单个已授权账户持仓（默认脱敏；mode=full 限完整授权账户）
router.get('/accounts/:accountId/holdings', asyncHandler(async (req, res) => {
  try {
    const result = await openPortfolioService.getAuthorizedAccountHoldings({
      user: req.openAuthUser,
      token: req.apiToken,
      accountId: req.params.accountId,
      mode: req.query ? req.query.mode : undefined,
    });
    return res.json(result);
  } catch (e) {
    return sendKnownError(res, e, '读取持仓数据失败');
  }
}));

module.exports = router;

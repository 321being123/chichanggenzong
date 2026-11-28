// ========== 证券分析全景上下文路由（2026-11-26） ==========
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { optionalLogin } = require('../middleware/auth');
const securityHubService = require('../services/securityHubService');

router.get('/:code/context', optionalLogin, asyncHandler(async (req, res) => {
  try {
    const data = await securityHubService.getSecurityHubContext(
      req.params.code,
      req.authUser ? { username: req.authUser.username } : null,
      { articleLimit: req.query.articleLimit, articleOffset: req.query.articleOffset },
    );
    res.set('Cache-Control', 'private, no-store');
    res.json(data);
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: '读取证券全景关联信息失败' });
  }
}));

module.exports = router;

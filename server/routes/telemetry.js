// 公开网站统计入口：只接收白名单事件，游客和登录用户均可提交。
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const { optionalLogin, setPrivateNoStore } = require('../middleware/auth');
const { setUserAnalyticsOptOut } = require('../db');
const { ensureVisitorCookie, clearVisitorCookie, ingestTelemetry } = require('../services/siteAnalytics');

const ipLimit = rateLimit({
  prefix: 'site-telemetry-ip', windowMs: 60 * 1000, max: 60,
  getKey: req => req.ip || '0.0.0.0', message: '统计请求过于频繁，请稍后再试'
});
const visitorLimit = rateLimit({
  prefix: 'site-telemetry-visitor', windowMs: 60 * 1000, max: 30,
  getKey: req => (req.analyticsIdentity && req.analyticsIdentity.visitorKey) || req.ip || 'unknown',
  message: '统计请求过于频繁，请稍后再试'
});

router.post('/events', optionalLogin, function (req, res, next) {
  const optedOut = (req.authUser && req.authUser.analyticsOptOut)
    || String(req.get('X-Site-Analytics-Opt-Out') || '').trim() === '1';
  if (!optedOut) ensureVisitorCookie(req, res);
  next();
}, ipLimit, visitorLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const events = req.body && req.body.events;
  try {
    const result = await ingestTelemetry(req, events);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err && err.status && err.status < 500) {
      return res.status(err.status).json({
        ok: false,
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.stopRetry ? { stopRetry: true } : {}),
      });
    }
    throw err;
  }
}));

router.post('/opt-out', optionalLogin, ipLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  clearVisitorCookie(req, res);
  let accountOptOut = null;
  if (req.authUser && req.body && (req.body.accountOptOut === true || req.body.scope === 'account')) {
    const updated = await setUserAnalyticsOptOut(req.authUser.username, true);
    accountOptOut = Boolean(updated && updated.analytics_opt_out);
  }
  res.json({ ok: true, ...(accountOptOut !== null ? { accountOptOut } : {}) });
}));

module.exports = router;

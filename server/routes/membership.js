// ========== 付费社群会员前台登记路由（/api/membership）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 11.3 节：
//   GET  /api/membership/batches/:code            读取批次摘要（可选登录，带本人预填与状态）
//   POST /api/membership/batches/:code/register   新群友免验证码一步以手机号注册并提交核对
//   POST /api/membership/batches/:code/login-claim 未登录老账号一步登录并提交核对
//   POST /api/membership/batches/:code/claim      已登录老账号直接提交续期核对
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const {
  optionalLogin, requireLogin, requireSessionStore,
  checkLocked, recordFail, clearFail, setPrivateNoStore,
} = require('../middleware/auth');
const {
  getUserAuthByIdentifier, getUserProfile, verifyPwd, hashPwd,
  isLegacyHash, upgradePasswordHash, updateLastLogin,
} = require('../db');
const { recordServerEvent } = require('../services/siteAnalytics');
const membershipService = require('../services/membershipService');

const DUMMY_PASSWORD_HASH = hashPwd(crypto.randomBytes(32).toString('hex'));

const infoLimiter = rateLimit({
  prefix: 'membership-info',
  windowMs: 60 * 1000,
  max: 40,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '请求过于频繁，请稍后再试',
});

const registerLimiter = rateLimit({
  prefix: 'membership-register',
  windowMs: 60 * 60 * 1000,
  max: 15,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '注册提交过于频繁，请稍后再试',
});

const loginClaimLimiter = rateLimit({
  prefix: 'membership-login',
  windowMs: 15 * 60 * 1000,
  max: 30,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '登录尝试过于频繁，请 15 分钟后再试',
});

const claimLimiter = rateLimit({
  prefix: 'membership-claim',
  windowMs: 10 * 60 * 1000,
  max: 15,
  getKey: (req) => (req.ip || '0.0.0.0') + ':' + ((req.authUser && req.authUser.username) || ''),
  message: '提交过于频繁，请稍后再试',
});

function establishSession(req, username, authVersion, subjectIdentity) {
  const apply = () => {
    req.session.user = username;
    req.session.authVersion = (authVersion === undefined || authVersion === null) ? 1 : authVersion;
    req.session.subjectId = String(subjectIdentity || '');
    req.session.analyticsNonce = crypto.randomBytes(16).toString('hex');
  };
  const discard = () => { try { if (req.session && typeof req.session.destroy === 'function') req.session.destroy(() => {}); } catch (_) {} };
  if (!req.session || typeof req.session.regenerate !== 'function') { apply(); return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) { discard(); return reject(err); }
      apply();
      if (typeof req.session.save !== 'function') return resolve();
      req.session.save((saveErr) => {
        if (saveErr) { discard(); return reject(saveErr); }
        resolve();
      });
    });
  });
}

router.use(function (req, res, next) {
  setPrivateNoStore(res);
  next();
});

router.get('/batches/:code', infoLimiter, optionalLogin, asyncHandler(async (req, res) => {
  let currentUser = null;
  if (req.authUser && req.authUser.username) {
    const profile = await getUserProfile(req.authUser.username);
    currentUser = {
      username: req.authUser.username,
      nickname: (profile && profile.nickname) || '',
    };
  }
  const info = await membershipService.getPublicBatchInfo(req.params.code, currentUser);
  res.json(info);
}));

router.post('/batches/:code/register', requireSessionStore, registerLimiter, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await membershipService.registerAndClaim({
    batchCode: req.params.code,
    phone: body.phone,
    nickname: body.nickname,
    password: body.password,
    requestId: req.id,
  });
  const created = result.user;
  try {
    await establishSession(req, created.username, created.auth_version, created.subject_identity);
  } catch (e) {
    return res.status(503).json({ error: '账号与登记已创建，但登录会话未能建立，请直接登录查看' });
  }
  recordServerEvent('register_success', {
    pageKey: 'membership.join', featureKey: 'membership_review', actionKey: 'membership_claim_submit',
    resultStatus: 'success', module: 'membership',
    flowType: 'membership_claim', flowId: result.claim && result.claim.id,
  }, {
    req, username: created.username, dedupeKey: 'register:' + created.username,
  }).catch(() => {});
  res.status(201).json({
    ok: true,
    username: created.username,
    claim: result.claim,
  });
}));

router.post('/batches/:code/login-claim', requireSessionStore, loginClaimLimiter, asyncHandler(async (req, res, next) => {
  const body = req.body || {};
  const identifier = String(body.identifier || body.username || '').normalize('NFC').trim();
  const password = String(body.password || '').normalize('NFC');
  if (!identifier || !password) return res.status(400).json({ error: '请填写账号和密码' });
  if (identifier.length > 64 || password.length > 128) return res.status(400).json({ error: '账号或密码格式错误' });

  const ip = req.ip || req.connection.remoteAddress;
  const lockKey = 'login_' + identifier + '_' + ip;
  if (checkLocked(lockKey)) return res.status(429).json({ error: '登录尝试过多，已锁定 15 分钟' });

  const user = await getUserAuthByIdentifier(identifier);
  const passwordOk = verifyPwd(password, user ? user.password : DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk || (user.status && user.status !== 'active')) {
    recordFail(lockKey);
    return res.status(401).json({ error: '账号或密码错误' });
  }
  clearFail(lockKey);

  if (isLegacyHash(user.password)) {
    upgradePasswordHash(user.username, hashPwd(password)).catch(() => {});
  }
  try {
    await establishSession(req, user.username, user.auth_version, user.subject_identity);
  } catch (e) {
    return next(e);
  }
  updateLastLogin(user.username).catch(() => {});

  const claim = await membershipService.submitClaimForAuthenticatedUser({
    batchCode: req.params.code,
    username: user.username,
    phone: body.phone,
    nickname: body.nickname,
    registrationMode: 'existing',
    requestId: req.id,
  });
  recordServerEvent('feature_result', {
    pageKey: 'membership.join', featureKey: 'membership_review', actionKey: 'membership_claim_submit',
    resultStatus: 'success', flowType: 'membership_claim', flowId: claim && claim.id, module: 'membership',
  }, { req, username: user.username, dedupeKey: `membership-claim:${claim && claim.id}` }).catch(() => {});
  res.json({ ok: true, username: user.username, claim: claim });
}));

router.post('/batches/:code/claim', requireLogin, claimLimiter, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const claim = await membershipService.submitClaimForAuthenticatedUser({
    batchCode: req.params.code,
    username: req.authUser.username,
    phone: body.phone,
    nickname: body.nickname,
    registrationMode: 'existing',
    requestId: req.id,
  });
  recordServerEvent('feature_result', {
    pageKey: 'membership.join', featureKey: 'membership_review', actionKey: 'membership_claim_submit',
    resultStatus: 'success', flowType: 'membership_claim', flowId: claim && claim.id, module: 'membership',
  }, { req, username: req.authUser.username, dedupeKey: `membership-claim:${claim && claim.id}` }).catch(() => {});
  res.json({ ok: true, username: req.authUser.username, claim: claim });
}));

module.exports = router;

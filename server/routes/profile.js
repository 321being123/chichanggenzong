// ========== 个人中心路由 ==========
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requireLogin, setPrivateNoStore } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const apiTokenService = require('../application/apiTokenService');
const {
  getUserProfile, getUserAuth, updateUserProfile, changePassword, hashPwd, verifyPwd,
  readDisplayPreferences, saveDisplayPreferences, setUserAnalyticsOptOut,
  readFilterPreference, saveFilterPreference, ALLOWED_FILTER_SCOPES, normalizeFilterPreference,
} = require('../db');
const { computeTelemetryContext, clearVisitorCookie } = require('../services/siteAnalytics');
const AVATAR_DATA_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const passwordChangeLimit = rateLimit({
  prefix: 'profile-password', windowMs: 15 * 60 * 1000, max: 5,
  getKey: req => (req.ip || '0.0.0.0') + ':' + (req.session && req.session.user || ''),
  message: '改密尝试过多，请稍后再试'
});

// 资料读取：昵称/简介/头像/邮箱/最后登录 + 我的券商账户
router.get('/profile', requireLogin, asyncHandler(async (req, res) => {
  const p = await getUserProfile(req.session.user);
  if (!p) return res.status(404).json({ error: '用户不存在' });
  res.json(p);
}));

// 资料更新：昵称/简介/头像/邮箱（长度与格式校验，头像超长拦截）
router.put('/profile', requireLogin, asyncHandler(async (req, res) => {
  const { nickname, bio, avatar, email, currentPassword } = req.body || {};
  if (nickname !== undefined && (typeof nickname !== 'string' || nickname.length > 30)) {
    return res.status(400).json({ error: '昵称需在 30 字以内' });
  }
  if (bio !== undefined && (typeof bio !== 'string' || bio.length > 200)) {
    return res.status(400).json({ error: '简介需在 200 字以内' });
  }
  if (avatar !== undefined) {
    if (typeof avatar !== 'string') return res.status(400).json({ error: '头像数据格式错误' });
    if (avatar && !AVATAR_DATA_RE.test(avatar)) return res.status(400).json({ error: '头像数据格式错误' });
    if (avatar.length > 300000) return res.status(400).json({ error: '头像过大，请压缩后重试' });
  }
  if (email !== undefined && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: '邮箱格式不正确' });
  }
  if (email !== undefined) {
    const current = await getUserProfile(req.session.user);
    const nextEmail = String(email || '').trim().toLowerCase();
    const oldEmail = String(current && current.email || '').trim().toLowerCase();
    if (nextEmail !== oldEmail) {
      const auth = await getUserAuth(req.session.user);
      if (typeof currentPassword !== 'string' || !verifyPwd(currentPassword, auth && auth.password)) {
        return res.status(401).json({ error: '修改邮箱需要验证当前密码' });
      }
    }
  }
  await updateUserProfile(req.session.user, { nickname, bio, avatar, email });
  res.json({ ok: true });
}));

// 修改密码：校验旧密码 + 新密码强度
router.post('/profile/password', requireLogin, passwordChangeLimit, asyncHandler(async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword) return res.status(400).json({ error: '请填写旧密码和新密码' });
  if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) return res.status(400).json({ error: '新密码需为 6~128 位' });
  const user = await getUserAuth(req.session.user);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  if (!verifyPwd(oldPassword, user.password)) return res.status(400).json({ error: '旧密码错误' });
  await changePassword(req.session.user, hashPwd(newPassword)); // 递增 auth_version，其他设备旧 Session 失效
  // 销毁当前会话，前端提示重新登录（AUTH-01）
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: '登录态清理失败，请重新登录' });
    res.json({ ok: true });
  });
}));

// 金额显示设置（线上反馈 #130）：千分位（3）或万分位（4），按账号主体保存，默认千分位。
// 只影响前端分组展示，不改变任何金额数值、计算或接口返回。
router.get('/profile/display', requireLogin, asyncHandler(async (req, res) => {
  const pref = await readDisplayPreferences(req.session.user);
  res.json({ amountGroupSize: pref.amountGroupSize, version: pref.version, updatedAt: pref.updatedAt });
}));

router.put('/profile/display', requireLogin, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const size = Number(body.amountGroupSize);
  if (size !== 3 && size !== 4) return res.status(400).json({ error: '请选择千分位或万分位' });
  const pref = await saveDisplayPreferences(req.session.user, size);
  res.json({ ok: true, amountGroupSize: pref.amountGroupSize, version: pref.version });
}));

const filterPreferenceLimit = rateLimit({
  prefix: 'profile-filter-pref', windowMs: 60 * 1000, max: 60,
  getKey: req => (req.session && req.session.user) || req.ip || '0.0.0.0',
  message: '筛选条件保存过于频繁，请稍后再试'
});

// 列表筛选偏好（线上反馈 #224 + Item 23 stock_selection）：按账号主体（users.subject_id）分作用域保存，换设备可自动恢复。
router.get('/profile/filter-preferences/:scope', requireLogin, asyncHandler(async (req, res) => {
  const scope = String(req.params.scope || '').trim();
  if (!ALLOWED_FILTER_SCOPES.includes(scope)) {
    return res.status(400).json({ error: '不支持的筛选偏好作用域' });
  }
  const pref = await readFilterPreference(req.session.user, scope);
  res.json({
    scope,
    filters: pref ? pref.filters : null,
    version: pref ? pref.version : 0,
    revision: pref ? (pref.revision || 0) : 0,
    updatedAt: pref ? pref.updatedAt : null,
  });
}));

router.put('/profile/filter-preferences/:scope', requireLogin, filterPreferenceLimit, asyncHandler(async (req, res) => {
  const scope = String(req.params.scope || '').trim();
  if (!ALLOWED_FILTER_SCOPES.includes(scope)) {
    return res.status(400).json({ error: '不支持的筛选偏好作用域' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawFilters = Object.prototype.hasOwnProperty.call(body, 'filters') ? body.filters : null;
  const check = normalizeFilterPreference(scope, rawFilters);
  if (!check.ok) {
    return res.status(400).json({ error: check.error || '筛选参数格式错误' });
  }
  const options = {};
  if (scope === 'stock_selection' || Object.prototype.hasOwnProperty.call(body, 'expectedRevision')) {
    if (body.expectedRevision === undefined || body.expectedRevision === null) {
      return res.status(400).json({ error: '保存选股筛选偏好必须提供 expectedRevision' });
    }
    options.expectedRevision = body.expectedRevision;
  }
  try {
    const pref = await saveFilterPreference(req.session.user, scope, check.value, options);
    res.json({
      ok: true,
      scope,
      filters: pref.filters,
      version: pref.version,
      revision: pref.revision || 0,
      updatedAt: pref.updatedAt,
    });
  } catch (err) {
    if (err && err.statusCode === 409) {
      return res.status(409).json({
        error: err.message,
        code: err.code || 'FILTER_PREFERENCE_REVISION_CONFLICT',
        currentRevision: err.currentRevision,
        currentFilters: err.currentFilters,
      });
    }
    if (err && err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    throw err;
  }
}));

const apiTokenCreateLimit = rateLimit({
  prefix: 'profile-api-token-create', windowMs: 15 * 60 * 1000, max: 10,
  getKey: req => (req.authUser && req.authUser.subject_identity) || (req.session && req.session.user) || req.ip || '0.0.0.0',
  message: '创建密钥过于频繁，请稍后再试'
});

const apiTokenRevealLimit = rateLimit({
  prefix: 'profile-api-token-reveal', windowMs: 15 * 60 * 1000, max: 30,
  getKey: req => (req.authUser && req.authUser.subject_identity) || (req.session && req.session.user) || req.ip || '0.0.0.0',
  message: '复制密钥过于频繁，请稍后再试'
});

// 外部发文 API 密钥管理（个人中心，仅对具备文章写作权限的账号开放）
router.get('/profile/api-tokens', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const data = await apiTokenService.listMyTokens(req.authUser);
  res.json(data);
}));

router.post('/profile/api-tokens', requireLogin, apiTokenCreateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const created = await apiTokenService.createMyToken(req.authUser, req.body);
    res.status(201).json({ ok: true, token: created.token, item: created.item });
  } catch (err) {
    if (err && err.status) {
      const payload = { error: err.message };
      if (err.code) payload.code = err.code;
      return res.status(err.status).json(payload);
    }
    throw err;
  }
}));

router.patch('/profile/api-tokens/:tokenId', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await apiTokenService.renameMyToken(req.authUser, req.params.tokenId, req.body);
    res.json(result);
  } catch (err) {
    if (err && err.status) {
      const payload = { error: err.message };
      if (err.code) payload.code = err.code;
      return res.status(err.status).json(payload);
    }
    throw err;
  }
}));

router.put('/profile/api-tokens/:tokenId/grants', requireLogin, apiTokenCreateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await apiTokenService.updateMyTokenGrants(req.authUser, req.params.tokenId, req.body);
    res.json(result);
  } catch (err) {
    if (err && err.status) {
      const payload = { error: err.message };
      if (err.code) payload.code = err.code;
      return res.status(err.status).json(payload);
    }
    throw err;
  }
}));

router.post('/profile/api-tokens/:tokenId/rotate', requireLogin, apiTokenCreateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await apiTokenService.rotateMyToken(req.authUser, req.params.tokenId, req.body);
    res.status(201).json(result);
  } catch (err) {
    if (err && err.status) {
      const payload = { error: err.message };
      if (err.code) payload.code = err.code;
      return res.status(err.status).json(payload);
    }
    throw err;
  }
}));

router.post('/profile/api-tokens/:tokenId/reveal', requireLogin, apiTokenRevealLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const revealed = await apiTokenService.revealMyToken(req.authUser, req.params.tokenId);
    res.json(revealed);
  } catch (err) {
    if (err && err.status) {
      const payload = { error: err.message };
      if (err.code) payload.code = err.code;
      return res.status(err.status).json(payload);
    }
    throw err;
  }
}));

router.delete('/profile/api-tokens/:tokenId', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await apiTokenService.revokeMyToken(req.authUser, req.params.tokenId);
    res.json(result);
  } catch (err) {
    if (err && err.status) {
      const payload = { error: err.message };
      if (err.code) payload.code = err.code;
      return res.status(err.status).json(payload);
    }
    throw err;
  }
}));

// 统计偏好设置（二期 §6.7 / §7.2）：账号级开关随服务端身份跨端生效，变更即递增偏好版本。
router.get('/profile/analytics-preference', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const optOut = Boolean(req.authUser && req.authUser.analyticsOptOut);
  const prefVersion = Number(req.authUser && req.authUser.analyticsPrefVersion) || 1;
  res.json({
    optOut,
    analyticsOptOut: optOut,
    prefVersion,
    analyticsPrefVersion: prefVersion,
    retentionDays: Math.min(Math.max(Number(process.env.SITE_ANALYTICS_RETENTION_DAYS || 30), 7), 365),
  });
}));

router.put('/profile/analytics-preference', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const body = req.body || {};
  const optOut = Boolean(body.optOut !== undefined ? body.optOut : body.analyticsOptOut);
  const updated = await setUserAnalyticsOptOut(req.session.user, optOut);
  if (!updated) return res.status(404).json({ error: '用户不存在' });
  if (optOut) clearVisitorCookie(req, res);
  const prefVersion = Number(updated.analytics_pref_version) || 1;
  const analyticsContext = !optOut && updated.subject_identity
    ? computeTelemetryContext({
        subjectId: updated.subject_identity,
        authVersion: updated.auth_version,
        loginNonce: req.session && req.session.analyticsNonce,
        prefVersion,
      })
    : '';
  res.json({
    ok: true,
    optOut: Boolean(updated.analytics_opt_out),
    analyticsOptOut: Boolean(updated.analytics_opt_out),
    prefVersion,
    analyticsPrefVersion: prefVersion,
    updatedAt: updated.analytics_opt_out_updated_at || null,
    analyticsContext,
  });
}));

module.exports = router;

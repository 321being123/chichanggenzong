// ========== 用户认证路由 ==========
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const { requireLogin, checkLocked, recordFail, clearFail, checkRegLimit, requireSessionStore, isAdminIdentity, hasCapability, CAPABILITY_WHITELIST, setPrivateNoStore } = require('../middleware/auth');
const { mailer, REGISTER_CODE } = require('../config');
const { registerUser, hashPwd, verifyPwd, isLegacyHash, changePassword, upgradePasswordHash, syncUserAccounts, getUserProfile, getUserAuth, getUserAuthByIdentifier, getUserForPasswordReset, updateUserProfile, updateLastLogin, getConfig } = require('../db');
const { recordServerEvent, computeTelemetryContext } = require('../services/siteAnalytics');
const accessControl = require('../services/accessControl');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESET_CODE_TTL_MS = 5 * 60 * 1000;
const RESET_CODE_MAX_ATTEMPTS = 5;
// 不存在的账号也执行一次真实密码哈希校验，避免通过响应时间枚举账号。
const DUMMY_PASSWORD_HASH = hashPwd(crypto.randomBytes(32).toString('hex'));

const registerIpLimit = rateLimit({
  prefix: 'register-ip',
  windowMs: 60 * 60 * 1000,
  max: 10,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '注册尝试过于频繁，请稍后再试'
});
const loginIpLimit = rateLimit({
  prefix: 'login-ip',
  windowMs: 15 * 60 * 1000,
  max: 30,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '登录尝试过于频繁，请15分钟后再试'
});
const emailIpLimit = rateLimit({
  prefix: 'email-ip',
  windowMs: 60 * 60 * 1000,
  max: 10,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '验证码发送过于频繁，请稍后再试'
});
const passwordResetEmailIpLimit = rateLimit({
  prefix: 'password-reset-email-ip',
  windowMs: 60 * 60 * 1000,
  max: 10,
  getKey: (req) => req.ip || '0.0.0.0',
  message: '验证码发送过于频繁，请稍后再试'
});

function codeMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 统一身份建立（R2-002）：注册与登录共用「轮换 SID → 写入当前身份与版本 → 保存成功 → 再响应」。
// 不复制旧会话内容：已消费的邮箱验证码/重置码不能借会话轮换复活。
// F04：会话同时绑定不可复用的主体身份 subjectId。删号后同名重建会拿到新的主体身份，
// 旧会话因此失效；缺少主体身份的旧会话一律要求重新登录（这是预期的兼容行为）。
// SID 轮换或保存失败一律 reject，且清掉可能已带身份的新会话，不遗留"半登录"状态；
// 失败时调用方不得返回登录成功。
function establishSession(req, username, authVersion, subjectIdentity) {
  const apply = () => {
    req.session.user = username;
    req.session.authVersion = (authVersion === undefined || authVersion === null) ? 1 : authVersion;
    req.session.subjectId = String(subjectIdentity || '');
    req.session.analyticsNonce = crypto.randomBytes(16).toString('hex');
  };
  const discard = () => { try { if (req.session && typeof req.session.destroy === 'function') req.session.destroy(() => {}); } catch (_) { /* 忽略销毁异常 */ } };
  // 兼容桩 session（没有真实 Store 的调用方）：只设置身份。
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

router.post('/register', requireSessionStore, registerIpLimit, asyncHandler(async (req, res) => {
  const username = (req.body && req.body.username || '').normalize('NFC').trim();
  const password = (req.body && req.body.password || '').normalize('NFC');
  const { code, email, emailCode } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请填写账号和密码' });
  if (username.length < 2 || username.length > 64) return res.status(400).json({ error: '账号需为 2~64 位' });
  if (password.length < 6 || password.length > 128) return res.status(400).json({ error: '密码需为 6~128 位' });
  // 仅允许常见字符，拒绝控制字符等异常输入
  if (!/^[\w.\-@]+$/.test(username)) return res.status(400).json({ error: '账号含非法字符' });
  // 注册总开关（DB 优先，默认开放）
  if ((await getConfig('register_open', '1')) !== '1') return res.status(403).json({ error: '注册已关闭' });
  // 邀请码（DB 优先于 env REGISTER_CODE）
  const regCode = (await getConfig('register_code', REGISTER_CODE || '')) || '';
  if (regCode && code !== regCode) return res.status(400).json({ error: '注册已关闭或邀请码错误' });
  // 邮箱验证开关：开启后必须配置邮件服务，否则拒绝注册（P1-1：禁止静默绕过）
  const needEmail = (await getConfig('require_email', '0')) === '1';
  if (needEmail) {
    if (!mailer) return res.status(503).json({ error: '邮箱验证服务暂不可用，无法完成注册' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: '请输入正确的邮箱' });
    if (!emailCode) return res.status(400).json({ error: '请输入邮箱验证码' });
    const sess = req.session;
    if (!sess.emailCode || sess.emailCode.email !== email || sess.emailCode.code !== emailCode) {
      return res.status(400).json({ error: '验证码错误' });
    }
    if (Date.now() > sess.emailCode.expires) return res.status(400).json({ error: '验证码已过期，请重新获取' });
    delete sess.emailCode;
  }
  const ip = req.ip || req.connection.remoteAddress;
  if (checkRegLimit(ip)) return res.status(429).json({ error: '注册过于频繁，请稍后再试' });
  // 原子注册：唯一约束判重，并发不会互相覆盖快照；rowCount=0 表示已存在
  const inserted = await registerUser(username, hashPwd(password), ['默认账户']);
  if (!inserted) return res.status(400).json({ error: '该账号已注册，请直接登录' });
  // 顺手把注册邮箱写入 users.email 列（registerUser 只持久化 username/password/accounts，否则邮箱会丢）
  if (email) await updateUserProfile(username, { email }).catch(() => {});
  // P2-3：同步结构化 accounts 表，新用户即拥有账户元数据行（cash_base/hk_rate 用默认）
  await syncUserAccounts(username, ['默认账户']).catch(() => {});
  // R2-002：账号建好后走与登录相同的身份建立链路，版本取数据库真实值（不把默认 1 当永久合同）。
  // 会话建立失败不代表账号回滚：不回滚账号、不重放已消费的验证码，明确提示直接登录。
  const created = await getUserAuth(username);
  try {
    await establishSession(req, username, created && created.auth_version, created && created.subject_identity);
  } catch (e) {
    console.error('[auth] 注册后会话建立失败（账号已创建）:', String(e && e.message).slice(0, 160));
    return res.status(503).json({ error: '账号已创建，但登录会话未能建立，请用刚才的账号直接登录' });
  }
  recordServerEvent('register_success', { pageKey: 'register', featureKey: 'auth', actionKey: 'register_complete', resultStatus: 'success', module: 'auth' }, {
    req, username, dedupeKey: 'register:' + username
  }).catch(() => {});
  const analyticsOptOut = Boolean(created && created.analytics_opt_out);
  const analyticsPrefVersion = Number(created && created.analytics_pref_version) || 1;
  const analyticsContext = !analyticsOptOut && created && created.subject_identity
    ? computeTelemetryContext({
        subjectId: created.subject_identity,
        authVersion: created.auth_version,
        loginNonce: req.session && req.session.analyticsNonce,
        prefVersion: analyticsPrefVersion,
      })
    : '';
  res.json({ ok: true, username, analyticsOptOut, analyticsPrefVersion, analyticsContext });
}));

// 会话固定防护（P1-1）：登录成功后重建会话，丢弃旧会话ID，防会话固定攻击；
// R2-002：与注册共用 establishSession，轮换或保存失败不得返回登录成功。
router.post('/login', requireSessionStore, loginIpLimit, asyncHandler(async (req, res, next) => {
  const identifier = (req.body && req.body.username || '').normalize('NFC').trim();
  const password = (req.body && req.body.password || '').normalize('NFC');
  if (!identifier || !password) return res.status(400).json({ error: '请填写账号和密码' });
  if (identifier.length > 64 || password.length > 128) return res.status(400).json({ error: '账号或密码格式错误' });
  const ip = req.ip || req.connection.remoteAddress;
  const lockKey = 'login_' + identifier + '_' + ip;
  if (checkLocked(lockKey)) return res.status(429).json({ error: '登录尝试过多，已锁定15分钟' });
  const user = await getUserAuthByIdentifier(identifier);
  const passwordOk = verifyPwd(password, user ? user.password : DUMMY_PASSWORD_HASH);
  // 不存在、密码错误和账号禁用统一返回，避免泄露账号及禁用状态。
  if (!user || !passwordOk || (user.status && user.status !== 'active')) {
    recordFail(lockKey);
    return res.status(401).json({ error: '账号或密码错误' });
  }
  clearFail(lockKey);
  const canonicalUsername = user.username;
  // 渐进迁移：旧哈希格式（pbkdf2/sha256）登录成功后，透明升级为新 scrypt 哈希（P1-5）
  // 注意：仅更新哈希、不递增 auth_version，避免刚登录成功的会话被误判过期（AUTH-01 第 8 条）
  if (isLegacyHash(user.password)) {
    upgradePasswordHash(canonicalUsername, hashPwd(password)).catch(() => {});
  }
  // 会话固定防护（P1-1）：登录成功后重建会话，丢弃旧会话ID，防会话固定攻击
  try {
    // 写入会话版本与主体身份，供后续请求校验（AUTH-01 / F04）
    await establishSession(req, canonicalUsername, user.auth_version, user.subject_identity);
  } catch (e) {
    return next(e);
  }
  updateLastLogin(canonicalUsername).catch(() => {});
  const analyticsOptOut = Boolean(user.analytics_opt_out);
  const analyticsPrefVersion = Number(user.analytics_pref_version) || 1;
  const analyticsContext = !analyticsOptOut && user.subject_identity
    ? computeTelemetryContext({
        subjectId: user.subject_identity,
        authVersion: user.auth_version,
        loginNonce: req.session && req.session.analyticsNonce,
        prefVersion: analyticsPrefVersion,
      })
    : '';
  res.json({
    ok: true,
    username: canonicalUsername,
    role: isAdminIdentity(canonicalUsername, user.role) ? 'admin' : (user.role || 'user'),
    analyticsOptOut,
    analyticsPrefVersion,
    analyticsContext,
  });
}));

router.post('/logout', (req, res) => {
  // 等待 destroy 回调完成后再响应（P1-1），确保会话确实清除
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: '登出失败，请重试' });
    res.json({ ok: true });
  });
});
router.get('/me', asyncHandler(async (req, res) => {
  // 2026-11-30 权限二期 §9.3.1：/api/me 响应统一禁止缓存并按 Cookie 区分变体
  setPrivateNoStore(res);
  const coursesPublic = (await getConfig('courses_public', '0')) === '1';
  const siteFeatures = { coursesPublic };
  if (!req.session.user) return res.json({ username: null, siteFeatures });
  // AUTH-01：会话失效（账号删除/禁用/版本不一致）时不再返回旧身份，按游客处理
  const a = await getUserAuth(req.session.user);
  if (!a || a.status !== 'active') return res.json({ username: null, siteFeatures });
  // 会话必须属于同一个不可复用主体（F04）：删号后同名重建、旧会话缺主体身份都按游客处理。
  const expectedSubject = String(a.subject_identity || '');
  if (!expectedSubject || String(req.session.subjectId || '') !== expectedSubject) return res.json({ username: null, siteFeatures });
  if (a.auth_version !== req.session.authVersion) return res.json({ username: null, siteFeatures });
  const p = await getUserProfile(req.session.user);
  const role = isAdminIdentity(p.username, p.role) ? 'admin' : (p.role || 'user');
  // PERM-01：能力经白名单过滤后返回布尔值，绝不直接回传数据库任意 JSON
  // 新授权体系：可执行动作按显式角色关系计算（每次请求从权威关系取，不信任会话缓存）。
  // 先算动作权限再算能力，能力由动作权限映射得出，两者同源。
  const access = await accessControl.loadSubjectAccess(p.username);
  const granted = access.permissions;
  p.grantedPermissions = granted;
  const capabilities = {};
  CAPABILITY_WHITELIST.forEach(function (c) { capabilities[c] = hasCapability(p, c); });
  const actor = { username: p.username, grantedPermissions: granted };
  const actions = {};
  accessControl.permissionCodes().forEach(function (code) { actions[code] = granted.indexOf(code) >= 0; });
  if (!req.session.analyticsNonce) req.session.analyticsNonce = crypto.randomBytes(16).toString('hex');
  const analyticsOptOut = Boolean(a.analytics_opt_out);
  const analyticsPrefVersion = Number(a.analytics_pref_version) || 1;
  const analyticsContext = !analyticsOptOut
    ? computeTelemetryContext({
        subjectId: expectedSubject,
        authVersion: a.auth_version,
        loginNonce: req.session.analyticsNonce,
        prefVersion: analyticsPrefVersion,
      })
    : '';
  // accountIdentity 是不可复用账号身份（建号时间），供前端隔离跨账号缓存；
  // 只暴露这个摘要，不返回注册时间原值或其他内部字段。
  res.json({
    username: p.username, nickname: p.nickname || '', avatar: p.avatar || '', phone: p.phone || '',
    role, status: p.status || 'active',
    knowledgeEnabled: p.knowledgeEnabled || false, capabilities, accountIdentity: String(a.account_identity || ''),
    // staff 决定是否显示后台入口；permissions 是当前账号的有效动作权限，前端据此控制菜单与按钮。
    staff: accessControl.isStaffActor(actor), permissions: granted, roles: access.roles,
    roleExpirations: access.roleExpirations || {}, actions, siteFeatures,
    analyticsOptOut, analyticsPrefVersion, analyticsContext,
  });
}));
router.get('/config', asyncHandler(async (req, res) => {
  const [registerOpenRaw, regCodeRaw, requireEmailRaw, coursesPublicRaw] = await Promise.all([
    getConfig('register_open', '1'),
    getConfig('register_code', REGISTER_CODE || ''),
    getConfig('require_email', '0'),
    getConfig('courses_public', '0'),
  ]);
  const registerOpen = registerOpenRaw === '1';
  const needRegisterCode = !!regCodeRaw;
  const requireEmail = requireEmailRaw === '1';
  const coursesPublic = coursesPublicRaw === '1';
  res.json({ registerOpen, needRegisterCode, requireEmail, coursesPublic, emailServiceAvailable: !!mailer });
}));

// 发送邮箱验证码（IP+邮箱 联合限流，复用现有内存/Redis 限流中间件）
router.post('/send-code',
  requireSessionStore,
  emailIpLimit,
  rateLimit({
    prefix: 'emailcode',
    windowMs: 60000,
    max: 2,
    getKey: (req) => (req.ip || '0.0.0.0') + ':' + ((req.body && req.body.email) || ''),
    message: '发送验证码过于频繁，请稍后再试'
  }),
  asyncHandler(async (req, res) => {
  if (!mailer) return res.status(500).json({ error: '邮件服务未配置' });
  const { email } = req.body;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: '邮箱格式不正确' });
  // 60秒内限制同一邮箱重复发送
  const sess = req.session;
  if (sess.emailCode && sess.emailCode.lastSend && Date.now() - sess.emailCode.lastSend < 60000) {
    return res.status(429).json({ error: '发送太频繁，请60秒后再试' });
  }
  const code = String(crypto.randomInt(100000, 1000000));
  sess.emailCode = { code, email, expires: Date.now() + 300000, lastSend: Date.now() };
  await mailer.sendMail({
    from: process.env.SMTP_USER,
    to: email,
    subject: '存在小站 - 注册验证码',
    text: `您的验证码是：${code}，5分钟内有效。请勿泄露给他人。`
  });
  res.json({ ok: true });
}));

router.post('/forgot-password/send-code',
  requireSessionStore,
  passwordResetEmailIpLimit,
  rateLimit({
    prefix: 'password-reset-code',
    windowMs: 60000,
    max: 2,
    getKey: (req) => {
      const body = req.body || {};
      return (req.ip || '0.0.0.0') + ':' + (body.username || '') + ':' + (body.email || '');
    },
    message: '发送验证码过于频繁，请稍后再试'
  }),
  asyncHandler(async (req, res) => {
    if (!mailer) return res.status(503).json({ error: '邮件服务暂不可用' });

    const username = (req.body && req.body.username || '').normalize('NFC').trim();
    const email = (req.body && req.body.email || '').trim().toLowerCase();
    if (!username || username.length > 64) return res.status(400).json({ error: '请输入正确的账号' });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: '邮箱格式不正确' });

    const user = await getUserForPasswordReset(username, email);
    if (!user || (user.status && user.status !== 'active')) {
      delete req.session.passwordResetCode;
      return res.json({ ok: true });
    }

    const now = Date.now();
    const previous = req.session.passwordResetCode;
    if (previous && previous.lastSend && now - previous.lastSend < 60000) {
      return res.status(429).json({ error: '发送太频繁，请60秒后再试' });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    req.session.passwordResetCode = {
      username,
      email,
      code,
      expires: now + RESET_CODE_TTL_MS,
      lastSend: now,
      attempts: 0
    };

    try {
      await mailer.sendMail({
        from: process.env.SMTP_USER,
        to: email,
        subject: '存在小站 - 重置密码验证码',
        text: `您的重置密码验证码是：${code}，5分钟内有效。请勿泄露给他人。`
      });
    } catch (error) {
      delete req.session.passwordResetCode;
      throw error;
    }

    res.json({ ok: true });
  })
);

router.post('/forgot-password/reset',
  requireSessionStore,
  rateLimit({
    prefix: 'password-reset',
    windowMs: 60000,
    max: 10,
    getKey: (req) => (req.ip || '0.0.0.0') + ':' + ((req.body && req.body.username) || ''),
    message: '重置尝试过于频繁，请稍后再试'
  }),
  asyncHandler(async (req, res) => {
    const username = (req.body && req.body.username || '').normalize('NFC').trim();
    const email = (req.body && req.body.email || '').trim().toLowerCase();
    const code = (req.body && req.body.emailCode || '').trim();
    const newPassword = req.body && req.body.newPassword;

    if (!username || username.length > 64) return res.status(400).json({ error: '请输入正确的账号' });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: '邮箱格式不正确' });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: '请输入6位邮箱验证码' });
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: '新密码需为6~128位' });
    }

    const pending = req.session.passwordResetCode;
    if (!pending || pending.username !== username || pending.email !== email) {
      return res.status(400).json({ error: '请先获取邮箱验证码' });
    }
    if (Date.now() > pending.expires) {
      delete req.session.passwordResetCode;
      return res.status(400).json({ error: '验证码已过期，请重新获取' });
    }
    if (pending.attempts >= RESET_CODE_MAX_ATTEMPTS) {
      delete req.session.passwordResetCode;
      return res.status(400).json({ error: '验证码错误次数过多，请重新获取' });
    }
    if (!codeMatches(code, pending.code)) {
      pending.attempts += 1;
      if (pending.attempts >= RESET_CODE_MAX_ATTEMPTS) {
        delete req.session.passwordResetCode;
        return res.status(400).json({ error: '验证码错误次数过多，请重新获取' });
      }
      return res.status(400).json({ error: '验证码错误' });
    }

    const user = await getUserForPasswordReset(username, email);
    if (!user || (user.status && user.status !== 'active')) {
      delete req.session.passwordResetCode;
      return res.status(400).json({ error: '无法重置密码，请联系管理员' });
    }

    await changePassword(username, hashPwd(newPassword));
    delete req.session.passwordResetCode;
    res.json({ ok: true });
  })
);

module.exports = router;

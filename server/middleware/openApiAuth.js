// ========== 开放 API 公共 Bearer 密钥鉴权中间件（禁止读取浏览器 Cookie 会话） ==========
'use strict';

const crypto = require('crypto');
const asyncHandler = require('./async');
const rateLimit = require('./rateLimit');
const apiTokenService = require('../application/apiTokenService');
const tokenContract = require('../domain/apiTokenContract');

function clientIp(req) {
  return req.ip || (req.connection && req.connection.remoteAddress) || '0.0.0.0';
}

function hashClientIp(ip, namespace = 'open-api') {
  return crypto.createHash('sha256').update(`${namespace}:${ip || '0.0.0.0'}`).digest('hex').slice(0, 32);
}

function setOpenApiHeaders(res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Authorization');
}

function tokenSubjectKey(req) {
  return (req.openAuthUser && req.openAuthUser.subject_identity)
    || (req.apiToken && req.apiToken.tokenId)
    || clientIp(req);
}

function createOpenAuthIpLimiter(prefix = 'open-api-auth', max = 60) {
  return rateLimit({
    prefix,
    windowMs: 15 * 60 * 1000,
    max,
    getKey: req => clientIp(req),
    message: '开放接口请求过于频繁，请稍后再试',
  });
}

function createRequireOpenApiToken(options = {}) {
  const namespace = options.namespace || 'open-api';
  return asyncHandler(async (req, res, next) => {
    setOpenApiHeaders(res);

    const rawToken = tokenContract.extractBearerToken(req.headers && req.headers.authorization);
    if (!rawToken) {
      return res.status(401).json({
        error: '缺少有效的 Authorization: Bearer 密钥',
        code: 'MISSING_API_TOKEN',
      });
    }

    const auth = await apiTokenService.authenticateBearerToken(rawToken, {
      ipHash: hashClientIp(clientIp(req), namespace),
    });
    if (!auth.ok) {
      return res.status(auth.status || 401).json({
        error: auth.error || 'API 密钥无效',
        code: auth.code || 'INVALID_API_TOKEN',
      });
    }

    req.openAuthUser = auth.user;
    req.apiToken = auth.token;
    return next();
  });
}

function sendKnownError(res, err, fallbackMessage) {
  setOpenApiHeaders(res);
  if (err && err.status) {
    const payload = { error: err.message };
    if (err.code) payload.code = err.code;
    if (err.extra && typeof err.extra === 'object') Object.assign(payload, err.extra);
    return res.status(err.status).json(payload);
  }
  return res.status(500).json({ error: fallbackMessage });
}

const requireOpenApiToken = createRequireOpenApiToken({ namespace: 'open-api' });

module.exports = {
  clientIp,
  hashClientIp,
  setOpenApiHeaders,
  tokenSubjectKey,
  createOpenAuthIpLimiter,
  createRequireOpenApiToken,
  requireOpenApiToken,
  sendKnownError,
};

// ========== 个人开放 API 密钥应用服务（allowSql: false, allowNetwork: false） ==========
'use strict';

const crypto = require('crypto');
const { auditLog } = require('../db');
const accessControl = require('../services/accessControl');
const apiTokenRepository = require('../repositories/apiTokenRepository');
const contract = require('../domain/openKnowledgeContract');

function grantedOf(authUser) {
  return (authUser && Array.isArray(authUser.grantedPermissions)) ? authUser.grantedPermissions : [];
}

function canManageOwnTokens(authUser) {
  return contract.listAvailableScopesForUser(grantedOf(authUser)).length > 0;
}

function toIsoOrNull(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function projectTokenRow(row, now = Date.now()) {
  const expiresAtIso = toIsoOrNull(row.expires_at);
  const revokedAtIso = toIsoOrNull(row.revoked_at);
  const isRevoked = !!revokedAtIso;
  const isExpired = !isRevoked && !!expiresAtIso && new Date(expiresAtIso).getTime() <= now;
  const status = isRevoked ? 'revoked' : (isExpired ? 'expired' : 'active');
  const scopes = Array.isArray(row.scopes) ? row.scopes : [];
  return {
    token_id: row.token_id,
    name: row.name,
    token_prefix: row.token_prefix,
    scopes,
    scope_labels: scopes.map(s => (contract.TOKEN_SCOPES[s] ? contract.TOKEN_SCOPES[s].label : s)),
    status,
    expires_at: expiresAtIso,
    revoked_at: revokedAtIso,
    last_used_at: toIsoOrNull(row.last_used_at),
    created_at: toIsoOrNull(row.created_at),
  };
}

async function listMyTokens(authUser) {
  const availableScopes = contract.listAvailableScopesForUser(grantedOf(authUser));
  const subjectId = authUser && authUser.subject_identity;
  if (!subjectId || !availableScopes.length) {
    return {
      canManage: false,
      availableScopes: [],
      items: [],
      maxActiveTokens: contract.MAX_ACTIVE_TOKENS_PER_USER,
    };
  }
  const rows = await apiTokenRepository.listTokensBySubject({ subjectId });
  return {
    canManage: true,
    availableScopes,
    items: rows.map(r => projectTokenRow(r)),
    maxActiveTokens: contract.MAX_ACTIVE_TOKENS_PER_USER,
  };
}

async function createMyToken(authUser, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
  }
  const validated = contract.validateTokenCreateInput(body, grantedOf(authUser));
  const activeCount = await apiTokenRepository.countActiveTokensBySubject({ subjectId });
  if (activeCount >= contract.MAX_ACTIVE_TOKENS_PER_USER) {
    throw contract.createDomainError(
      400,
      `有效密钥数量已达上限（${contract.MAX_ACTIVE_TOKENS_PER_USER} 个），请先吊销不再使用的旧密钥`,
      'TOKEN_LIMIT_EXCEEDED',
    );
  }

  const rawToken = contract.TOKEN_PREFIX + crypto.randomBytes(24).toString('hex');
  const tokenId = crypto.randomUUID();
  const tokenPrefix = contract.computeTokenPrefix(rawToken);
  const tokenHash = contract.computeTokenHash(rawToken);

  const inserted = await apiTokenRepository.insertToken({
    tokenId,
    subjectId,
    username,
    name: validated.name,
    tokenPrefix,
    tokenHash,
    scopes: validated.scopes,
    expiresAt: validated.expiresAt,
  });

  await auditLog(
    username,
    'ks_api_token_create',
    tokenPrefix,
    `创建外部发文密钥「${validated.name}」（${tokenPrefix}...）`,
  ).catch(() => {});

  return {
    token: rawToken,
    item: projectTokenRow(inserted),
  };
}

async function revokeMyToken(authUser, tokenId) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
  }
  if (!contract.isValidUuid(tokenId)) {
    throw contract.createDomainError(400, '密钥编号格式无效', 'INVALID_TOKEN_ID');
  }
  const revoked = await apiTokenRepository.revokeTokenBySubject({ tokenId: String(tokenId).trim(), subjectId });
  if (!revoked) {
    throw contract.createDomainError(404, '密钥不存在或无权操作', 'TOKEN_NOT_FOUND');
  }
  await auditLog(
    username,
    'ks_api_token_revoke',
    revoked.token_prefix,
    `吊销外部发文密钥「${revoked.name}」（${revoked.token_prefix}...）`,
  ).catch(() => {});
  return { ok: true, token_id: revoked.token_id, revoked_at: toIsoOrNull(revoked.revoked_at) };
}

function safeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function authenticateBearerToken(rawToken, options = {}) {
  if (!rawToken) {
    return { ok: false, status: 401, error: '缺少有效的 Bearer 密钥', code: 'MISSING_API_TOKEN' };
  }
  const expectedHash = contract.computeTokenHash(rawToken);
  const row = await apiTokenRepository.findTokenWithUserByHash({ tokenHash: expectedHash });
  if (!row || !safeHexEqual(row.token_hash, expectedHash)) {
    return { ok: false, status: 401, error: 'API 密钥无效', code: 'INVALID_API_TOKEN' };
  }
  if (row.revoked_at) {
    return { ok: false, status: 401, error: 'API 密钥已被吊销', code: 'REVOKED_API_TOKEN' };
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    return { ok: false, status: 401, error: 'API 密钥已过期，请在个人中心重新生成', code: 'EXPIRED_API_TOKEN' };
  }
  if (!row.username || !row.subject_identity || row.subject_identity !== row.token_subject_id) {
    return { ok: false, status: 401, error: '密钥关联账号不存在或已重建失效', code: 'TOKEN_USER_INVALID' };
  }
  if (row.status && row.status !== 'active') {
    return { ok: false, status: 403, error: '密钥关联账号已被禁用', code: 'TOKEN_USER_DISABLED' };
  }

  const user = {
    username: row.username,
    role: row.role,
    status: row.status,
    auth_version: row.auth_version,
    permissions: row.permissions,
    subject_identity: row.subject_identity,
  };
  await accessControl.attachAccess(user);

  const token = {
    tokenId: row.token_id,
    name: row.token_name,
    prefix: row.token_prefix,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    subjectId: row.token_subject_id,
  };

  apiTokenRepository.touchTokenLastUsed({
    tokenId: row.token_id,
    ipHash: options.ipHash || null,
  }).catch(() => {});

  return { ok: true, user, token };
}

module.exports = {
  canManageOwnTokens,
  listMyTokens,
  createMyToken,
  revokeMyToken,
  authenticateBearerToken,
  projectTokenRow,
};

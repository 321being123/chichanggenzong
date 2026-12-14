// ========== 个人开放 API 密钥应用服务（allowSql: false, allowNetwork: false） ==========
'use strict';

const crypto = require('crypto');
const { SECRET } = require('../config');
const { auditLog } = require('../db');
const accessControl = require('../services/accessControl');
const apiTokenRepository = require('../repositories/apiTokenRepository');
const contract = require('../domain/openKnowledgeContract');

function tokenCipherKey() {
  const seed = process.env.API_TOKEN_ENCRYPTION_KEY || SECRET || '';
  return crypto.createHash('sha256').update(`user-api-token-copy:v1:${seed}`).digest();
}

function encryptTokenForCopy(rawToken) {
  const text = String(rawToken || '');
  if (!text) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptTokenForCopy(ciphertext) {
  const text = String(ciphertext || '');
  if (!text || !text.startsWith('enc:v1:')) return '';
  const parts = text.split(':');
  if (parts.length !== 5) return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', tokenCipherKey(), Buffer.from(parts[2], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[3], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[4], 'hex')), decipher.final()]).toString('utf8');
  } catch (_) {
    return '';
  }
}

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
    can_copy: status === 'active' && Boolean(row.has_ciphertext),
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
  const tokenCiphertext = encryptTokenForCopy(rawToken);

  const inserted = await apiTokenRepository.insertToken({
    tokenId,
    subjectId,
    username,
    name: validated.name,
    tokenPrefix,
    tokenHash,
    tokenCiphertext,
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

async function renameMyToken(authUser, tokenId, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
  }
  if (!canManageOwnTokens(authUser)) {
    throw contract.createDomainError(403, '当前账号没有文章写作权限', 'FORBIDDEN');
  }
  if (!contract.isValidUuid(tokenId)) {
    throw contract.createDomainError(400, '密钥编号格式无效', 'INVALID_TOKEN_ID');
  }
  const name = String((body && body.name) || '').trim();
  if (!name) {
    throw contract.createDomainError(400, '请填写密钥名称', 'INVALID_TOKEN_NAME');
  }
  if (name.length > 80) {
    throw contract.createDomainError(400, '密钥名称不能超过 80 字', 'INVALID_TOKEN_NAME');
  }
  const updated = await apiTokenRepository.renameTokenBySubject({
    tokenId: String(tokenId).trim(),
    subjectId,
    name,
  });
  if (!updated) {
    throw contract.createDomainError(404, '有效密钥不存在或无权操作', 'TOKEN_NOT_FOUND');
  }
  await auditLog(
    username,
    'ks_api_token_rename',
    updated.token_prefix,
    `重命名外部发文密钥为「${updated.name}」（${updated.token_prefix}...）`,
  ).catch(() => {});
  return { ok: true, item: projectTokenRow(updated) };
}

async function rotateMyToken(authUser, tokenId, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
  }
  if (!canManageOwnTokens(authUser)) {
    throw contract.createDomainError(403, '当前账号没有文章写作权限', 'FORBIDDEN');
  }
  if (!contract.isValidUuid(tokenId)) {
    throw contract.createDomainError(400, '密钥编号格式无效', 'INVALID_TOKEN_ID');
  }
  const existing = await apiTokenRepository.findTokenCipherByIdAndSubject({
    tokenId: String(tokenId).trim(),
    subjectId,
  });
  if (!existing) {
    throw contract.createDomainError(404, '密钥不存在或无权操作', 'TOKEN_NOT_FOUND');
  }
  if (existing.revoked_at) {
    throw contract.createDomainError(400, '已吊销的密钥无法重新生成，请直接新建密钥', 'REVOKED_API_TOKEN');
  }
  const available = contract.listAvailableScopesForUser(grantedOf(authUser)).map(item => item.scope);
  const existingScopes = Array.isArray(existing.scopes) ? existing.scopes : [];
  const nextScopes = existingScopes.filter(s => available.includes(s));
  const finalScopes = nextScopes.length ? nextScopes : available.slice();

  const rawProvidedName = body && body.name !== undefined ? String(body.name || '').trim() : '';
  const cleanedOldName = String(existing.name || '').replace(/语雀/g, '').replace(/\s+/g, ' ').trim();
  const nextName = rawProvidedName || cleanedOldName || '本地发文脚本';
  if (nextName.length > 80) {
    throw contract.createDomainError(400, '密钥名称不能超过 80 字', 'INVALID_TOKEN_NAME');
  }

  const rawToken = contract.TOKEN_PREFIX + crypto.randomBytes(24).toString('hex');
  const newTokenId = crypto.randomUUID();
  const tokenPrefix = contract.computeTokenPrefix(rawToken);
  const tokenHash = contract.computeTokenHash(rawToken);
  const tokenCiphertext = encryptTokenForCopy(rawToken);

  const rotated = await apiTokenRepository.rotateTokenBySubject({
    oldTokenId: String(tokenId).trim(),
    newTokenId,
    subjectId,
    username,
    name: nextName,
    tokenPrefix,
    tokenHash,
    tokenCiphertext,
    scopes: finalScopes,
    hasExplicitExpiresAt: false,
  });
  if (!rotated || !rotated.ok) {
    throw contract.createDomainError(409, '原密钥已变更或已吊销，请刷新后重试', 'TOKEN_ROTATE_CONFLICT');
  }
  await auditLog(
    username,
    'ks_api_token_rotate',
    tokenPrefix,
    `换发外部发文密钥「${nextName}」（旧 ${rotated.previous.token_prefix}... → 新 ${tokenPrefix}...）`,
  ).catch(() => {});

  return {
    ok: true,
    token: rawToken,
    item: projectTokenRow(rotated.created),
    revoked_token_id: rotated.previous.token_id,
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

async function revealMyToken(authUser, tokenId) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
  }
  if (!canManageOwnTokens(authUser)) {
    throw contract.createDomainError(403, '当前账号没有文章写作权限', 'FORBIDDEN');
  }
  if (!contract.isValidUuid(tokenId)) {
    throw contract.createDomainError(400, '密钥编号格式无效', 'INVALID_TOKEN_ID');
  }
  const row = await apiTokenRepository.findTokenCipherByIdAndSubject({ tokenId: String(tokenId).trim(), subjectId });
  if (!row) {
    throw contract.createDomainError(404, '密钥不存在或无权操作', 'TOKEN_NOT_FOUND');
  }
  if (row.revoked_at) {
    throw contract.createDomainError(400, '已吊销的密钥无法复制', 'REVOKED_API_TOKEN');
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    throw contract.createDomainError(400, '已过期的密钥无法复制，请重新生成', 'EXPIRED_API_TOKEN');
  }
  if (!row.token_ciphertext) {
    throw contract.createDomainError(409, '该历史密钥未保存可复制密文，请吊销后重新生成新密钥', 'TOKEN_COPY_UNAVAILABLE');
  }
  const plain = decryptTokenForCopy(row.token_ciphertext);
  if (!plain || !safeHexEqual(contract.computeTokenHash(plain), row.token_hash)) {
    throw contract.createDomainError(409, '密钥密文校验未通过，请吊销后重新生成新密钥', 'TOKEN_DECRYPT_FAILED');
  }
  await auditLog(
    username,
    'ks_api_token_reveal',
    row.token_prefix,
    `复制外部发文密钥「${row.name}」（${row.token_prefix}...）`,
  ).catch(() => {});
  return {
    ok: true,
    token_id: row.token_id,
    name: row.name,
    token: plain,
  };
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
  renameMyToken,
  rotateMyToken,
  revealMyToken,
  revokeMyToken,
  authenticateBearerToken,
  projectTokenRow,
};

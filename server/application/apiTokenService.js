// ========== 个人开放 API 密钥应用服务（allowSql: false, allowNetwork: false） ==========
'use strict';

const crypto = require('crypto');
const { SECRET } = require('../config');
const { auditLog } = require('../db');
const accessControl = require('../services/accessControl');
const apiTokenRepository = require('../repositories/apiTokenRepository');
const contract = require('../domain/apiTokenContract');

const AUDIT_ACTION_LABELS = Object.freeze({
  ks_api_token_create: '创建密钥',
  ks_api_token_rename: '重命名密钥',
  ks_api_token_rotate: '换发密钥',
  ks_api_token_reveal: '复制密钥',
  ks_api_token_revoke: '吊销密钥',
  api_token_grants_update: '更新账户授权',
  open_portfolio_list_accounts: '查询授权账户',
  open_portfolio_read_holdings: '读取持仓',
});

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
  // 任何已登录用户均可管理本人账户的持仓读取密钥，无需写作或标杆发布权限
  return Boolean(authUser && authUser.subject_identity && authUser.username);
}

function toIsoOrNull(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function projectTokenRow(row, accountGrants = [], now = Date.now()) {
  const expiresAtIso = toIsoOrNull(row.expires_at);
  const revokedAtIso = toIsoOrNull(row.revoked_at);
  const isRevoked = !!revokedAtIso;
  const isExpired = !isRevoked && !!expiresAtIso && new Date(expiresAtIso).getTime() <= now;
  const status = isRevoked ? 'revoked' : (isExpired ? 'expired' : 'active');
  const scopes = Array.isArray(row.scopes) ? row.scopes : [];
  const normalizedGrants = (Array.isArray(accountGrants) ? accountGrants : []).map(g => ({
    account_id: String(g.account_id),
    account_name: g.account_name || String(g.account_id),
    access: g.access || g.access_level,
    access_label: contract.ACCESS_LEVEL_LABELS[g.access || g.access_level] || (g.access || g.access_level),
  }));
  return {
    token_id: row.token_id,
    name: row.name,
    token_prefix: row.token_prefix,
    scopes,
    scope_labels: scopes.map(s => (contract.TOKEN_SCOPES[s] ? contract.TOKEN_SCOPES[s].label : s)),
    account_grants: normalizedGrants,
    grant_summary: contract.buildGrantSummary(normalizedGrants),
    status,
    can_copy: status === 'active' && Boolean(row.has_ciphertext),
    expires_at: expiresAtIso,
    revoked_at: revokedAtIso,
    last_used_at: toIsoOrNull(row.last_used_at),
    created_at: toIsoOrNull(row.created_at),
  };
}

function projectAuditLogRow(row) {
  return {
    action: row.action,
    action_label: AUDIT_ACTION_LABELS[row.action] || row.action,
    target: row.target || '',
    detail: row.detail || '',
    created_at: toIsoOrNull(row.created_at),
  };
}

function safeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function listMyTokens(authUser) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    return {
      canManage: false,
      availableScopes: [],
      ownedAccounts: [],
      items: [],
      recentLogs: [],
      maxActiveTokens: contract.MAX_ACTIVE_TOKENS_PER_USER,
    };
  }
  const availableScopes = contract.listAvailableScopesForUser(grantedOf(authUser));
  const [rows, ownedAccounts, recentLogs] = await Promise.all([
    apiTokenRepository.listTokensBySubject({ subjectId }),
    apiTokenRepository.listOwnedAccountsByUsername({ username }),
    apiTokenRepository.listTokenAuditLogsByActor({ username, limit: 20 }).catch(() => []),
  ]);
  const tokenIds = rows.map(r => r.token_id);
  const allGrants = await apiTokenRepository.listTokenAccountGrants({ tokenIds });
  const grantsByToken = new Map();
  for (const g of allGrants) {
    const list = grantsByToken.get(g.token_id) || [];
    list.push(g);
    grantsByToken.set(g.token_id, list);
  }
  return {
    canManage: true,
    availableScopes,
    ownedAccounts: ownedAccounts.map(a => ({
      account_id: String(a.account_id),
      account_name: a.account_name,
      data_updated_at: a.data_updated_at || null,
    })),
    items: rows.map(r => projectTokenRow(r, grantsByToken.get(r.token_id) || [])),
    recentLogs: recentLogs.map(projectAuditLogRow),
    maxActiveTokens: contract.MAX_ACTIVE_TOKENS_PER_USER,
  };
}

async function createMyToken(authUser, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
  }
  const ownedAccounts = await apiTokenRepository.listOwnedAccountsByUsername({ username });
  const ownedAccountIds = new Set(ownedAccounts.map(a => String(a.account_id)));
  const validated = contract.validateTokenCreateInput(body, grantedOf(authUser), {
    includePortfolio: true,
    ownedAccountIds,
  });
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
    accountGrants: validated.accountGrants,
    expiresAt: validated.expiresAt,
  });

  const nameById = new Map(ownedAccounts.map(a => [String(a.account_id), a.account_name]));
  const projectedGrants = validated.accountGrants.map(g => ({
    account_id: g.account_id,
    account_name: nameById.get(g.account_id) || g.account_id,
    access: g.access,
  }));
  const grantAudit = projectedGrants
    .map(g => `${contract.formatAuditAccountRef(g.account_id)}:${g.access}`)
    .join(',');

  await auditLog(
    username,
    'ks_api_token_create',
    tokenPrefix,
    `创建 API 密钥「${validated.name}」（${tokenPrefix}...，作用域 ${validated.scopes.length} 项${grantAudit ? '，账户授权 ' + grantAudit : ''}）`,
  ).catch(() => {});

  return {
    token: rawToken,
    item: projectTokenRow(inserted, projectedGrants),
  };
}

async function updateMyTokenGrants(authUser, tokenId, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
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
    throw contract.createDomainError(400, '已吊销的密钥无法修改账户授权', 'REVOKED_API_TOKEN');
  }

  const ownedAccounts = await apiTokenRepository.listOwnedAccountsByUsername({ username });
  const ownedAccountIds = new Set(ownedAccounts.map(a => String(a.account_id)));
  const input = body && typeof body === 'object' ? body : {};
  const rawGrants = input.account_grants !== undefined ? input.account_grants : input.accountGrants;
  const confirmFullAccess = input.confirm_full_access === true || input.confirmFullAccess === true;
  const validatedGrants = contract.validateAccountGrants(rawGrants || [], ownedAccountIds, {
    confirmFullAccess,
    requireFullConfirm: true,
  });

  const existingScopes = Array.isArray(existing.scopes) ? existing.scopes.slice() : [];
  let nextScopes = existingScopes.slice();
  if (!validatedGrants.length) {
    nextScopes = nextScopes.filter(s => s !== contract.PORTFOLIO_READ_SCOPE);
  } else if (!nextScopes.includes(contract.PORTFOLIO_READ_SCOPE)) {
    nextScopes.push(contract.PORTFOLIO_READ_SCOPE);
  }

  const updated = await apiTokenRepository.replaceTokenAccountGrantsBySubject({
    tokenId: String(tokenId).trim(),
    subjectId,
    scopes: nextScopes,
    accountGrants: validatedGrants,
  });
  if (!updated || !updated.ok) {
    throw contract.createDomainError(
      updated && updated.reason === 'revoked' ? 400 : 404,
      updated && updated.reason === 'revoked' ? '已吊销的密钥无法修改账户授权' : '密钥不存在或无权操作',
      updated && updated.reason === 'revoked' ? 'REVOKED_API_TOKEN' : 'TOKEN_NOT_FOUND',
    );
  }

  const nameById = new Map(ownedAccounts.map(a => [String(a.account_id), a.account_name]));
  const projectedGrants = validatedGrants.map(g => ({
    account_id: g.account_id,
    account_name: nameById.get(g.account_id) || g.account_id,
    access: g.access,
  }));
  const grantAudit = projectedGrants
    .map(g => `${contract.formatAuditAccountRef(g.account_id)}:${g.access}`)
    .join(',') || 'none';

  await auditLog(
    username,
    'api_token_grants_update',
    updated.item.token_prefix,
    `更新密钥账户授权（${updated.item.token_prefix}...，授权 ${grantAudit}）`,
  ).catch(() => {});

  return { ok: true, item: projectTokenRow(updated.item, projectedGrants) };
}

async function renameMyToken(authUser, tokenId, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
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
  const grants = await apiTokenRepository.listTokenAccountGrants({ tokenIds: [updated.token_id] });
  await auditLog(
    username,
    'ks_api_token_rename',
    updated.token_prefix,
    `重命名 API 密钥为「${updated.name}」（${updated.token_prefix}...）`,
  ).catch(() => {});
  return { ok: true, item: projectTokenRow(updated, grants) };
}

async function rotateMyToken(authUser, tokenId, body) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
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
  // 严禁在交集为空时回退到可用权限，避免意外扩权
  if (!nextScopes.length) {
    throw contract.createDomainError(
      409,
      '原密钥授权已全部失效或无交集，请新建密钥并重新选择权限范围',
      'TOKEN_SCOPE_INTERSECTION_EMPTY',
    );
  }

  const rawProvidedName = body && body.name !== undefined ? String(body.name || '').trim() : '';
  const cleanedOldName = String(existing.name || '').replace(/语雀/g, '').replace(/\s+/g, ' ').trim();
  const nextName = rawProvidedName || cleanedOldName || '本地 API 脚本';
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
    scopes: nextScopes,
    allowedScopes: available,
    portfolioScope: contract.PORTFOLIO_READ_SCOPE,
    hasExplicitExpiresAt: false,
  });
  if (!rotated || !rotated.ok) {
    if (rotated && rotated.reason === 'empty_intersection') {
      throw contract.createDomainError(
        409,
        '原密钥作用域或账户授权已无有效交集，请新建密钥并重新选择权限范围',
        'TOKEN_SCOPE_INTERSECTION_EMPTY',
      );
    }
    throw contract.createDomainError(409, '原密钥已变更或已吊销，请刷新后重试', 'TOKEN_ROTATE_CONFLICT');
  }
  const grants = await apiTokenRepository.listTokenAccountGrants({ tokenIds: [rotated.created.token_id] });
  await auditLog(
    username,
    'ks_api_token_rotate',
    tokenPrefix,
    `换发 API 密钥「${nextName}」（旧 ${rotated.previous.token_prefix}... → 新 ${tokenPrefix}...）`,
  ).catch(() => {});

  return {
    ok: true,
    token: rawToken,
    item: projectTokenRow(rotated.created, grants),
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
    `吊销 API 密钥「${revoked.name}」（${revoked.token_prefix}...）`,
  ).catch(() => {});
  return { ok: true, token_id: revoked.token_id, revoked_at: toIsoOrNull(revoked.revoked_at) };
}

async function revealMyToken(authUser, tokenId) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) {
    throw contract.createDomainError(401, '登录态已失效，请重新登录', 'UNAUTHORIZED');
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
    `复制 API 密钥「${row.name}」（${row.token_prefix}...）`,
  ).catch(() => {});
  return {
    ok: true,
    token_id: row.token_id,
    name: row.name,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    token: plain,
  };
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
  updateMyTokenGrants,
  renameMyToken,
  rotateMyToken,
  revealMyToken,
  revokeMyToken,
  authenticateBearerToken,
  projectTokenRow,
};

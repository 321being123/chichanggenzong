// ========== 通用个人开放 API 密钥领域契约（纯函数，无 SQL / 无联网） ==========
'use strict';

const crypto = require('crypto');

const TOKEN_PREFIX = 'cz_pat_';
const MAX_ACTIVE_TOKENS_PER_USER = 10;
const PORTFOLIO_READ_SCOPE = 'portfolio.accounts.read';
const ACCOUNT_ACCESS_LEVELS = Object.freeze(['desensitized', 'full']);
const ACCESS_LEVEL_LABELS = Object.freeze({
  desensitized: '仅脱敏读取',
  full: '完整读取',
});
const ACCESS_LEVEL_RANK = Object.freeze({
  desensitized: 1,
  full: 2,
});

const SCOPE_GROUPS = Object.freeze({
  knowledge: {
    key: 'knowledge',
    label: '知识分享发文',
    description: '用于本地脚本向知识分享栏目推送文章与转存配图，仍按账号实时写作/发布权限校验。',
  },
  portfolio: {
    key: 'portfolio',
    label: '本人持仓读取',
    description: '仅可读取本密钥明确授权的本人账户，按账户独立设置仅脱敏或完整读取。',
  },
});

// 既有发文作用域（兼容旧调用省略 scopes 时的最大默认范围，严禁包含任何新增持仓作用域）
const LEGACY_KNOWLEDGE_SCOPES = Object.freeze({
  'knowledge.research.write': {
    group: 'knowledge',
    label: '研究讨论草稿与编辑',
    requiredPermissions: ['research.write_own'],
  },
  'knowledge.research.publish': {
    group: 'knowledge',
    label: '研究讨论发布与更新',
    requiredPermissions: ['research.write_own', 'research.publish_own'],
  },
  'knowledge.notes.write': {
    group: 'knowledge',
    label: '投资笔记草稿与编辑',
    requiredPermissions: ['notes.write_own'],
  },
  'knowledge.notes.publish': {
    group: 'knowledge',
    label: '投资笔记发布与更新',
    requiredPermissions: ['notes.write_own', 'notes.publish_own'],
  },
  'knowledge.attachments.upload': {
    group: 'knowledge',
    label: '文章配图上传与转存',
    anyPermissions: ['research.write_own', 'notes.write_own'],
  },
});

const PORTFOLIO_SCOPES = Object.freeze({
  [PORTFOLIO_READ_SCOPE]: {
    group: 'portfolio',
    label: '本人持仓只读（按账户授权）',
    authenticatedOnly: true,
    requiresAccountGrants: true,
  },
});

const TOKEN_SCOPES = Object.freeze({
  ...LEGACY_KNOWLEDGE_SCOPES,
  ...PORTFOLIO_SCOPES,
});

const LEGACY_KNOWLEDGE_SCOPE_KEYS = Object.freeze(Object.keys(LEGACY_KNOWLEDGE_SCOPES));
const ALL_TOKEN_SCOPE_KEYS = Object.freeze(Object.keys(TOKEN_SCOPES));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createDomainError(status, message, code, extra) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function computeTokenHash(rawToken) {
  return sha256Hex(rawToken);
}

function computeTokenPrefix(rawToken) {
  const s = String(rawToken || '');
  return s.slice(0, 14);
}

function extractBearerToken(authorizationHeader) {
  const raw = String(authorizationHeader || '').trim();
  const match = raw.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (!token.startsWith(TOKEN_PREFIX) || token.length < 30 || token.length > 128) return null;
  if (!/^cz_pat_[0-9a-fA-F]+$/.test(token)) return null;
  return token;
}

function isValidUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

function isValidAccessLevel(level) {
  return ACCOUNT_ACCESS_LEVELS.includes(String(level || '').trim());
}

function isAccessLevelSufficient(grantedLevel, requestedLevel) {
  const gRank = ACCESS_LEVEL_RANK[String(grantedLevel || '').trim()] || 0;
  const rRank = ACCESS_LEVEL_RANK[String(requestedLevel || '').trim()] || 0;
  return gRank > 0 && rRank > 0 && gRank >= rRank;
}

function normalizeHoldingsMode(rawMode) {
  if (rawMode === undefined || rawMode === null || String(rawMode).trim() === '') {
    return 'desensitized';
  }
  const mode = String(rawMode).trim().toLowerCase();
  if (!isValidAccessLevel(mode)) {
    throw createDomainError(400, '读取模式 mode 仅支持 desensitized 或 full', 'INVALID_MODE');
  }
  return mode;
}

function isScopeAllowedForUser(scope, grantedPermissions, scopeCatalog = TOKEN_SCOPES) {
  const def = scopeCatalog[scope];
  if (!def) return false;
  if (def.authenticatedOnly) return true;
  const granted = Array.isArray(grantedPermissions) ? grantedPermissions : [];
  if (Array.isArray(def.requiredPermissions)) {
    return def.requiredPermissions.every(p => granted.includes(p));
  }
  if (Array.isArray(def.anyPermissions)) {
    return def.anyPermissions.some(p => granted.includes(p));
  }
  return false;
}

function listAvailableScopesForUser(grantedPermissions, options = {}) {
  const includePortfolio = options.includePortfolio !== false;
  const catalog = includePortfolio ? TOKEN_SCOPES : LEGACY_KNOWLEDGE_SCOPES;
  const keys = includePortfolio ? ALL_TOKEN_SCOPE_KEYS : LEGACY_KNOWLEDGE_SCOPE_KEYS;
  return keys
    .filter(scope => isScopeAllowedForUser(scope, grantedPermissions, catalog))
    .map(scope => {
      const def = catalog[scope];
      const groupDef = SCOPE_GROUPS[def.group] || { key: def.group, label: def.group };
      return {
        scope,
        label: def.label,
        group: groupDef.key,
        group_label: groupDef.label,
        requiresAccountGrants: Boolean(def.requiresAccountGrants),
      };
    });
}

function listAvailableLegacyKnowledgeScopesForUser(grantedPermissions) {
  return listAvailableScopesForUser(grantedPermissions, { includePortfolio: false });
}

function hasTokenScope(tokenScopes, requiredScope) {
  return Array.isArray(tokenScopes) && tokenScopes.includes(requiredScope);
}

function validateAccountGrants(rawGrants, ownedAccountIds, options = {}) {
  if (rawGrants === undefined || rawGrants === null) return [];
  if (!Array.isArray(rawGrants)) {
    throw createDomainError(400, '账户授权 account_grants 必须为数组', 'INVALID_ACCOUNT_GRANTS');
  }
  const ownedSet = ownedAccountIds instanceof Set
    ? ownedAccountIds
    : new Set(Array.isArray(ownedAccountIds) ? ownedAccountIds.map(id => String(id || '').trim()).filter(Boolean) : []);
  const seen = new Set();
  const normalized = [];
  for (const item of rawGrants) {
    if (!item || typeof item !== 'object') {
      throw createDomainError(400, '账户授权项格式无效', 'INVALID_ACCOUNT_GRANTS');
    }
    const accountId = String(item.account_id != null ? item.account_id : (item.accountId != null ? item.accountId : '')).trim();
    const access = String(item.access != null ? item.access : (item.access_level != null ? item.access_level : '')).trim().toLowerCase();
    if (!accountId) {
      throw createDomainError(400, '账户授权缺少有效的 account_id', 'INVALID_ACCOUNT_GRANTS');
    }
    if (seen.has(accountId)) {
      throw createDomainError(400, '同一账户不可重复配置授权', 'DUPLICATE_ACCOUNT_GRANT');
    }
    seen.add(accountId);
    if (!isValidAccessLevel(access)) {
      throw createDomainError(400, '账户读取级别仅支持 desensitized 或 full', 'INVALID_ACCESS_LEVEL');
    }
    if (!ownedSet.has(accountId)) {
      throw createDomainError(404, '目标账户不存在或不属于当前登录用户', 'ACCOUNT_NOT_FOUND');
    }
    normalized.push({ account_id: accountId, access });
  }
  const hasFull = normalized.some(g => g.access === 'full');
  if (hasFull && options.requireFullConfirm !== false && options.confirmFullAccess !== true) {
    throw createDomainError(400, '授予完整读取权限（含数量、市值和现金金额）必须明确勾选确认', 'FULL_ACCESS_CONFIRM_REQUIRED');
  }
  return normalized;
}

function validateExpiresInDays(rawDays) {
  if (rawDays === undefined || rawDays === null || rawDays === '') return null;
  const days = Number(rawDays);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw createDomainError(400, '有效天数需为 1～3650 的整数，或留空表示长期有效', 'INVALID_EXPIRES_IN_DAYS');
  }
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

function validateTokenCreateInput(body, grantedPermissions, options = {}) {
  const input = body && typeof body === 'object' ? body : {};
  const includePortfolio = options.includePortfolio !== false;
  const ownedAccountIds = options.ownedAccountIds || new Set();
  const confirmFullAccess = input.confirm_full_access === true || input.confirmFullAccess === true;
  const rawGrants = input.account_grants !== undefined ? input.account_grants : input.accountGrants;

  const name = String(input.name || '').trim();
  if (!name) throw createDomainError(400, '请填写密钥名称', 'INVALID_TOKEN_NAME');
  if (name.length > 80) throw createDomainError(400, '密钥名称不能超过 80 字', 'INVALID_TOKEN_NAME');

  const legacyAvailable = listAvailableLegacyKnowledgeScopesForUser(grantedPermissions).map(item => item.scope);
  const allAvailable = listAvailableScopesForUser(grantedPermissions, { includePortfolio }).map(item => item.scope);

  let requestedScopes;
  if (input.scopes === undefined || input.scopes === null) {
    // 兼容旧调用：省略 scopes 时最多保留原发文默认范围，严禁自动授予任何持仓作用域或账户授权
    if (!legacyAvailable.length) {
      throw createDomainError(403, '请明确勾选密钥权限范围；当前账号没有可默认授予的发文权限', 'NO_WRITE_PERMISSION');
    }
    if (Array.isArray(rawGrants) && rawGrants.length > 0) {
      throw createDomainError(400, '配置账户授权时必须显式指定 portfolio.accounts.read 作用域', 'PORTFOLIO_SCOPE_REQUIRED');
    }
    requestedScopes = legacyAvailable.slice();
  } else {
    if (!Array.isArray(input.scopes) || !input.scopes.length) {
      throw createDomainError(400, '请至少选择一项密钥权限范围', 'INVALID_SCOPES');
    }
    requestedScopes = [...new Set(input.scopes.map(s => String(s || '').trim()).filter(Boolean))];
    if (!requestedScopes.length) {
      throw createDomainError(400, '请至少选择一项密钥权限范围', 'INVALID_SCOPES');
    }
    const catalog = includePortfolio ? TOKEN_SCOPES : LEGACY_KNOWLEDGE_SCOPES;
    for (const s of requestedScopes) {
      if (!catalog[s]) {
        throw createDomainError(400, '包含不支持的密钥作用域：' + s, 'INVALID_SCOPES');
      }
      if (!allAvailable.includes(s)) {
        throw createDomainError(403, '当前账号无权申请该作用域：' + s, 'SCOPE_FORBIDDEN');
      }
    }
  }

  const wantsPortfolio = requestedScopes.includes(PORTFOLIO_READ_SCOPE);
  const accountGrants = includePortfolio
    ? validateAccountGrants(rawGrants, ownedAccountIds, { confirmFullAccess, requireFullConfirm: true })
    : [];

  if (wantsPortfolio && !accountGrants.length) {
    throw createDomainError(400, '启用本人持仓读取时，请至少为一个账户设置仅脱敏或完整读取', 'INVALID_ACCOUNT_GRANTS');
  }
  if (!wantsPortfolio && accountGrants.length > 0) {
    throw createDomainError(400, '未勾选本人持仓读取作用域时，不能保存账户授权', 'PORTFOLIO_SCOPE_REQUIRED');
  }

  const expiresAt = validateExpiresInDays(input.expiresInDays);

  return { name, scopes: requestedScopes, accountGrants, expiresAt };
}

function buildGrantSummary(accountGrants) {
  if (!Array.isArray(accountGrants) || !accountGrants.length) return '';
  return accountGrants
    .map(g => {
      const name = g.account_name || g.account_id;
      const label = ACCESS_LEVEL_LABELS[g.access] || g.access;
      return `${name} · ${label}`;
    })
    .join('；');
}

function formatAuditAccountRef(accountId) {
  const id = String(accountId || '').trim();
  if (!id) return '';
  return sha256Hex('acct-audit:' + id).slice(0, 12);
}

module.exports = {
  TOKEN_PREFIX,
  MAX_ACTIVE_TOKENS_PER_USER,
  PORTFOLIO_READ_SCOPE,
  ACCOUNT_ACCESS_LEVELS,
  ACCESS_LEVEL_LABELS,
  ACCESS_LEVEL_RANK,
  SCOPE_GROUPS,
  LEGACY_KNOWLEDGE_SCOPES,
  PORTFOLIO_SCOPES,
  TOKEN_SCOPES,
  LEGACY_KNOWLEDGE_SCOPE_KEYS,
  ALL_TOKEN_SCOPE_KEYS,
  createDomainError,
  sha256Hex,
  computeTokenHash,
  computeTokenPrefix,
  extractBearerToken,
  isValidUuid,
  isValidAccessLevel,
  isAccessLevelSufficient,
  normalizeHoldingsMode,
  isScopeAllowedForUser,
  listAvailableScopesForUser,
  listAvailableLegacyKnowledgeScopesForUser,
  hasTokenScope,
  validateAccountGrants,
  validateExpiresInDays,
  validateTokenCreateInput,
  buildGrantSummary,
  formatAuditAccountRef,
};

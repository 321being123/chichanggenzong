// ========== 本人持仓开放 API 应用服务（allowSql: false, allowNetwork: false） ==========
// 职责：校验密钥作用域与账户级授权交集、复核归属、复用统一估值与结构化导出白名单、
//       在返回响应前二次复核授权（防读取期间撤权/改名/删户/停用导致泄露）。
'use strict';

const { loadAccountData, auditLog } = require('../db');
const apiTokenRepository = require('../repositories/apiTokenRepository');
const { buildStructuredPositionExport, formatHoldingsApiPayload } = require('../services/positionExport');
const contract = require('../domain/apiTokenContract');

function assertPortfolioReadScope(token) {
  if (!contract.hasTokenScope(token && token.scopes, contract.PORTFOLIO_READ_SCOPE)) {
    throw contract.createDomainError(
      403,
      `当前 API 密钥缺少 ${contract.PORTFOLIO_READ_SCOPE} 作用域`,
      'TOKEN_SCOPE_DENIED',
      { extra: { required_scope: contract.PORTFOLIO_READ_SCOPE } },
    );
  }
}

function assertAuthorizedRow(row, requestedMode) {
  if (!row) {
    throw contract.createDomainError(401, 'API 密钥无效或已失效', 'INVALID_API_TOKEN');
  }
  if (row.revoked_at) {
    throw contract.createDomainError(401, 'API 密钥已被吊销', 'REVOKED_API_TOKEN');
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    throw contract.createDomainError(401, 'API 密钥已过期，请在个人中心重新生成', 'EXPIRED_API_TOKEN');
  }
  if (!row.username || !row.user_subject_id || row.user_subject_id !== row.token_subject_id) {
    throw contract.createDomainError(401, '密钥关联账号不存在或已重建失效', 'TOKEN_USER_INVALID');
  }
  if (row.user_status && row.user_status !== 'active') {
    throw contract.createDomainError(403, '密钥关联账号已被禁用', 'TOKEN_USER_DISABLED');
  }
  if (!contract.hasTokenScope(row.scopes, contract.PORTFOLIO_READ_SCOPE)) {
    throw contract.createDomainError(
      403,
      `当前 API 密钥缺少 ${contract.PORTFOLIO_READ_SCOPE} 作用域`,
      'TOKEN_SCOPE_DENIED',
      { extra: { required_scope: contract.PORTFOLIO_READ_SCOPE } },
    );
  }
  // 未获权或不存在的账户统一返回 404，避免探测他人账户是否存在
  if (!row.account_id || !row.account_name || !row.access_level) {
    throw contract.createDomainError(404, '账户不存在或未授权给当前密钥', 'ACCOUNT_NOT_FOUND');
  }
  if (requestedMode && !contract.isAccessLevelSufficient(row.access_level, requestedMode)) {
    throw contract.createDomainError(
      403,
      '当前密钥对该账户仅获权脱敏读取，无权读取完整持仓数据',
      'ACCESS_LEVEL_DENIED',
      { extra: { granted_access: row.access_level, requested_mode: requestedMode } },
    );
  }
}

async function listAuthorizedAccounts({ user, token }, deps = {}) {
  assertPortfolioReadScope(token);
  const repo = deps.repository || apiTokenRepository;
  const rows = await repo.listAuthorizedAccountsForToken({
    tokenId: token.tokenId,
    subjectId: user.subject_identity,
  });

  const items = rows.map(row => ({
    account_id: String(row.account_id),
    account_name: row.account_name,
    access: row.access_level,
    data_updated_at: row.data_updated_at || null,
  }));

  const log = deps.auditLog || auditLog;
  await log(
    user.username,
    'open_portfolio_list_accounts',
    token.prefix || '',
    `开放接口查询授权账户列表（返回 ${items.length} 个账户）`,
  ).catch(() => {});

  return { items };
}

async function getAuthorizedAccountHoldings({ user, token, accountId, mode }, deps = {}) {
  assertPortfolioReadScope(token);
  const normalizedMode = contract.normalizeHoldingsMode(mode);
  const normalizedAccountId = String(accountId || '').trim();
  if (!normalizedAccountId) {
    throw contract.createDomainError(404, '账户不存在或未授权给当前密钥', 'ACCOUNT_NOT_FOUND');
  }

  const repo = deps.repository || apiTokenRepository;
  const loadData = deps.loadAccountData || loadAccountData;
  const log = deps.auditLog || auditLog;

  // 读取前首次核验密钥、作用域、账户归属与授权级别
  const authBefore = await repo.findAuthorizedAccountForToken({
    tokenId: token.tokenId,
    subjectId: user.subject_identity,
    accountId: normalizedAccountId,
  });
  assertAuthorizedRow(authBefore, normalizedMode);

  // 复用现有统一估值与 REPEATABLE READ 快照读取
  const accountData = await loadData(authBefore.username, authBefore.account_name);
  const structured = buildStructuredPositionExport(accountData);

  // 响应前二次复核（防止读取过程中发生吊销、降权、改名、删户或账号禁用）
  const authAfter = await repo.findAuthorizedAccountForToken({
    tokenId: token.tokenId,
    subjectId: user.subject_identity,
    accountId: normalizedAccountId,
  });
  assertAuthorizedRow(authAfter, normalizedMode);
  if (authAfter.account_name !== authBefore.account_name || authAfter.username !== authBefore.username) {
    throw contract.createDomainError(409, '读取期间账户信息已变更，请重新请求', 'ACCOUNT_CHANGED_DURING_READ');
  }

  const payload = formatHoldingsApiPayload(structured, {
    accountId: authAfter.account_id,
    accountName: authAfter.account_name,
    access: authAfter.access_level,
    mode: normalizedMode,
    dataUpdatedAt: authAfter.data_updated_at || null,
  });

  // 审计仅记录标识摘要、模式与结果，严禁记录持仓金额、密钥明文或完整响应
  await log(
    user.username,
    'open_portfolio_read_holdings',
    token.prefix || '',
    `开放接口读取持仓（账户 ${contract.formatAuditAccountRef(authAfter.account_id)}，模式 ${normalizedMode}，状态 ${payload.valuation_status}）`,
  ).catch(() => {});

  return payload;
}

module.exports = {
  listAuthorizedAccounts,
  getAuthorizedAccountHoldings,
  assertPortfolioReadScope,
  assertAuthorizedRow,
};

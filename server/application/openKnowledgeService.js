// ========== 知识分享开放发文应用服务（allowSql: false, allowNetwork: false） ==========
// 职责：参数校验、分类解析（默认「证券分析」）、统一证券身份解析、双轨权限校验（Token scope + 实时 RBAC）、
// 复用 commentService.upsertExternalArticle 单事务落库与审计。
'use strict';

const crypto = require('crypto');
const { auditLog } = require('../db');
const knowledgeRepository = require('../repositories/knowledgeRepository');
const commentService = require('../services/commentService');
const securityAnalysisIdentity = require('../services/securityAnalysisIdentity');
const shareRegistry = require('../services/shareRegistry');
const contract = require('../domain/openKnowledgeContract');

function genShareToken() {
  return crypto.randomBytes(24).toString('hex');
}

function grantedOf(user) {
  return (user && Array.isArray(user.grantedPermissions)) ? user.grantedPermissions : [];
}

function hasPermission(user, perm) {
  return grantedOf(user).includes(perm);
}

function kindPermission(articleKind, action) {
  const prefix = articleKind === 'note' ? 'notes' : 'research';
  return prefix + (action === 'publish' ? '.publish_own' : '.write_own');
}

function assertScopeAndPermission(user, token, articleKind, action) {
  const scope = contract.requiredScopeForArticle(articleKind, action);
  if (!contract.hasTokenScope(token && token.scopes, scope)) {
    throw contract.createDomainError(
      403,
      `当前 API 密钥缺少 ${scope} 作用域`,
      'TOKEN_SCOPE_DENIED',
      { extra: { required_scope: scope } },
    );
  }
  const perm = kindPermission(articleKind, action);
  if (!hasPermission(user, perm)) {
    throw contract.createDomainError(
      403,
      `账号当前无权限：需要 ${perm}`,
      'PERMISSION_DENIED',
      { extra: { permission: perm, denied: 'permission' } },
    );
  }
}

function assertCanUploadAttachment(user, token) {
  const scope = 'knowledge.attachments.upload';
  if (!contract.hasTokenScope(token && token.scopes, scope)) {
    throw contract.createDomainError(
      403,
      `当前 API 密钥缺少 ${scope} 作用域`,
      'TOKEN_SCOPE_DENIED',
      { extra: { required_scope: scope } },
    );
  }
  if (!hasPermission(user, 'research.write_own') && !hasPermission(user, 'notes.write_own')) {
    throw contract.createDomainError(
      403,
      '账号当前没有文章写作权限，无法上传附件',
      'PERMISSION_DENIED',
      { extra: { permission: 'research.write_own', denied: 'permission' } },
    );
  }
}

async function resolveCategory(payload, authorUsername) {
  if (!payload.hasCategorySpec) {
    return { hasCategoryId: false, categoryId: null, categoryName: null };
  }
  if (payload.categoryId !== null) {
    const row = await knowledgeRepository.findCategoryById({ id: payload.categoryId });
    if (!row) {
      throw contract.createDomainError(
        400,
        `指定的文章分类不存在（category_id=${payload.categoryId}）`,
        'CATEGORY_NOT_FOUND',
      );
    }
    return { hasCategoryId: true, categoryId: row.id, categoryName: row.name };
  }
  if (payload.categoryName === null) {
    return { hasCategoryId: true, categoryId: null, categoryName: null };
  }
  const matches = await knowledgeRepository.findCategoriesByName({ name: payload.categoryName });
  if (!matches.length) {
    throw contract.createDomainError(
      400,
      `未找到名称为「${payload.categoryName}」的分类，请先在知识分享页创建该分类或传入有效 category_id`,
      'CATEGORY_NOT_FOUND',
      { extra: { category_name: payload.categoryName } },
    );
  }
  if (matches.length === 1) {
    return { hasCategoryId: true, categoryId: matches[0].id, categoryName: matches[0].name };
  }
  // 多级分类重名时优先匹配唯一根分类，其次唯一本人创建的根分类；仍不唯一则明确报歧义，不乱猜
  const roots = matches.filter(m => m.parent_id == null);
  if (roots.length === 1) {
    return { hasCategoryId: true, categoryId: roots[0].id, categoryName: roots[0].name };
  }
  const ownMatches = matches.filter(m => m.owner_username === authorUsername);
  if (ownMatches.length === 1) {
    return { hasCategoryId: true, categoryId: ownMatches[0].id, categoryName: ownMatches[0].name };
  }
  throw contract.createDomainError(
    400,
    `存在多个名为「${payload.categoryName}」的分类，请改传精确的 category_id`,
    'CATEGORY_AMBIGUOUS',
    {
      extra: {
        candidates: matches.map(m => ({ id: m.id, name: m.name, parent_id: m.parent_id })),
      },
    },
  );
}

async function resolveSecurityLinks(rawCodes) {
  if (!Array.isArray(rawCodes) || !rawCodes.length) return [];
  const canonicalCodes = [];
  for (const raw of rawCodes) {
    const code = String(raw || '').trim().toUpperCase();
    // 1. 优先经证券分析统一身份服务解析股票（A/H 普通股，严格核对 core.instruments，无歧义才放行）
    const stockRes = await securityAnalysisIdentity.resolveAnalysisSecurity(code);
    if (stockRes && stockRes.ok && stockRes.security && stockRes.security.code) {
      if (!canonicalCodes.includes(stockRes.security.code)) {
        canonicalCodes.push(stockRes.security.code);
      }
      continue;
    }
    // 2. 兼容标准带后缀可转债代码（与 knowledgeRepository.resolveEntityLinkTargets 同口径）
    if (/^[0-9]{6}\.(SH|SZ)$/.test(code)) {
      const target = await knowledgeRepository.resolveEntityLinkTargets({ instrumentCodes: [code], arbitrageCaseIds: [] });
      if (target.instruments && target.instruments.length === 1) {
        const resolvedCode = String(target.instruments[0].canonical_code || '').toUpperCase();
        if (resolvedCode && !canonicalCodes.includes(resolvedCode)) {
          canonicalCodes.push(resolvedCode);
        }
        continue;
      }
    }
    const candidates = await knowledgeRepository.searchLinkableEntities({ q: code, limit: 6 }).catch(() => []);
    const status = (stockRes && stockRes.status) || 400;
    const message = (stockRes && stockRes.error)
      ? `关联证券「${raw}」校验失败：${stockRes.error}`
      : `关联证券「${raw}」不存在或无法唯一识别，请传入完整标准代码（如 02858.HK / 600519.SH）`;
    throw contract.createDomainError(
      status === 404 ? 404 : 400,
      message,
      (stockRes && stockRes.ambiguous) ? 'SECURITY_AMBIGUOUS' : 'SECURITY_NOT_FOUND',
      {
        extra: {
          input: raw,
          candidates: candidates.filter(c => c.entity_type === 'instrument').map(c => ({
            code: c.code,
            name: c.name,
            asset_class: c.asset_class,
          })),
        },
      },
    );
  }
  return canonicalCodes.map(code => ({ entity_type: 'instrument', code }));
}

async function upsertExternalArticle({ user, token, body }) {
  const payload = contract.normalizeUpsertPayload(body);
  const imgCheck = contract.validateEmbeddedImages(payload.content);
  if (!imgCheck.ok) {
    throw contract.createDomainError(400, imgCheck.error, 'INVALID_INLINE_IMAGE');
  }

  const category = await resolveCategory(payload, user.username);
  const entityLinks = payload.securities.length
    ? await resolveSecurityLinks(payload.securities)
    : undefined;

  const summary = contract.deriveSummary(payload.content);
  const shareToken = genShareToken();

  const result = await commentService.upsertExternalArticle({
    sourceSystem: payload.source,
    externalId: payload.externalId,
    externalUrl: payload.externalUrl,
    contentSha256: payload.contentSha256,
    title: payload.title,
    content: payload.content,
    summary,
    hasCategoryId: category.hasCategoryId,
    categoryId: category.categoryId,
    status: payload.status,
    statusExplicit: payload.statusExplicit,
    articleKind: payload.articleKind,
    entityLinks,
    expectedRevision: payload.expectedRevision,
    shareToken,
    authorUsername: user.username,
    authorSubjectId: user.subject_identity,
    assertCanCreate({ articleKind, targetStatus }) {
      assertScopeAndPermission(user, token, articleKind, 'write');
      if (targetStatus === 'published') {
        assertScopeAndPermission(user, token, articleKind, 'publish');
      }
    },
    assertCanUpdate({ articleKind, currentStatus, nextStatus }) {
      if (currentStatus === 'published' || nextStatus === 'published') {
        assertScopeAndPermission(user, token, articleKind, 'publish');
        if (currentStatus !== 'published') {
          assertScopeAndPermission(user, token, articleKind, 'write');
        }
      } else {
        assertScopeAndPermission(user, token, articleKind, 'write');
      }
    },
  });

  const actionAudit = result.action === 'created' ? 'ks_open_article_create' : 'ks_open_article_update';
  await auditLog(
    user.username,
    actionAudit,
    String(result.id),
    `开放接口${result.action === 'created' ? '新建' : '更新'}文章（${payload.source}:${payload.externalId}，密钥 ${token.prefix}...，状态 ${result.status}）：${payload.title}`,
  ).catch(() => {});

  const origin = shareRegistry.publicOrigin();
  const urls = contract.buildArticleUrls(origin, result.id, result.status === 'published' ? result.shareToken : null);

  return {
    ok: true,
    action: result.action,
    id: result.id,
    status: result.status,
    article_kind: result.articleKind,
    revision: result.revision,
    category_id: category.categoryId,
    category_name: category.categoryName,
    entity_links: result.entityLinks || [],
    share_token: result.status === 'published' ? result.shareToken : null,
    article_url: urls.article_url,
    share_url: urls.share_url,
    notified: result.notified || 0,
    updated_at: result.updatedAt || null,
  };
}

async function listCategoriesForToken(user) {
  const rows = await knowledgeRepository.listCategories({ username: user && user.username });
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    parent_id: r.parent_id,
    sort_order: r.sort_order,
  }));
}

async function resolveSecurityQuery(rawQuery) {
  const q = String(rawQuery || '').trim().slice(0, 40);
  if (!q) {
    throw contract.createDomainError(400, '请提供查询参数 q（股票代码或简称）', 'MISSING_QUERY');
  }
  const direct = await securityAnalysisIdentity.resolveAnalysisSecurity(q);
  if (direct && direct.ok && direct.security) {
    return {
      exact: true,
      security: {
        code: direct.security.code,
        name: direct.security.name,
        market: direct.security.market,
        asset_class: direct.security.assetClass,
      },
      candidates: [],
    };
  }
  const rows = await knowledgeRepository.searchLinkableEntities({ q, limit: 12 });
  return {
    exact: false,
    security: null,
    candidates: rows.filter(r => r.entity_type === 'instrument').map(r => ({
      code: r.code,
      name: r.name,
      asset_class: r.asset_class,
    })),
  };
}

module.exports = {
  assertCanUploadAttachment,
  upsertExternalArticle,
  listCategoriesForToken,
  resolveSecurityQuery,
  resolveCategory,
  resolveSecurityLinks,
};

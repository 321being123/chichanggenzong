// ========== 知识分享开放发文 API 领域契约（纯函数，无 SQL / 无联网） ==========
'use strict';

const tokenContract = require('./apiTokenContract');

const TOKEN_PREFIX = tokenContract.TOKEN_PREFIX;
const MAX_ACTIVE_TOKENS_PER_USER = tokenContract.MAX_ACTIVE_TOKENS_PER_USER;
const ALLOWED_SOURCES = Object.freeze(['yuque']);
const DEFAULT_RESEARCH_CATEGORY_NAME = '证券分析';
const MAX_SECURITIES = 10;
const MAX_MARKDOWN_BYTES = 5 * 1024 * 1024;
const MAX_TITLE_LENGTH = 255;
const MAX_EXTERNAL_ID_LENGTH = 128;
const MAX_EXTERNAL_URL_LENGTH = 1024;

// 开放发文最小作用域目录（复用通用密钥契约中的 legacy 发文作用域，确保旧调用绝不扩权）
const TOKEN_SCOPES = tokenContract.LEGACY_KNOWLEDGE_SCOPES;
const ALL_TOKEN_SCOPE_KEYS = tokenContract.LEGACY_KNOWLEDGE_SCOPE_KEYS;

const createDomainError = tokenContract.createDomainError;
const sha256Hex = tokenContract.sha256Hex;
const computeTokenHash = tokenContract.computeTokenHash;
const computeTokenPrefix = tokenContract.computeTokenPrefix;
const extractBearerToken = tokenContract.extractBearerToken;
const hasTokenScope = tokenContract.hasTokenScope;
const isValidUuid = tokenContract.isValidUuid;

function isScopeAllowedForUser(scope, grantedPermissions) {
  return tokenContract.isScopeAllowedForUser(scope, grantedPermissions, TOKEN_SCOPES);
}

function listAvailableScopesForUser(grantedPermissions) {
  return tokenContract.listAvailableLegacyKnowledgeScopesForUser(grantedPermissions);
}

function validateTokenCreateInput(body, grantedPermissions) {
  const result = tokenContract.validateTokenCreateInput(body, grantedPermissions, { includePortfolio: false });
  return { name: result.name, scopes: result.scopes, expiresAt: result.expiresAt };
}

function requiredScopeForArticle(articleKind, action) {
  const kind = articleKind === 'note' ? 'notes' : 'research';
  return action === 'publish' ? `knowledge.${kind}.publish` : `knowledge.${kind}.write`;
}

function stripDuplicateH1(title, content) {
  const normalizedTitle = String(title || '').trim();
  const raw = String(content || '');
  if (!normalizedTitle || !raw) return raw;
  const trimmedStart = raw.replace(/^\uFEFF/, '');
  const match = trimmedStart.match(/^\s*#\s+([^\r\n]+?)\s*(?:\r?\n|$)/);
  if (!match) return trimmedStart;
  if (match[1].trim() === normalizedTitle) {
    return trimmedStart.slice(match[0].length).replace(/^\s*\r?\n/, '');
  }
  return trimmedStart;
}

function normalizeExternalUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > MAX_EXTERNAL_URL_LENGTH) {
    throw createDomainError(400, '外部原文链接过长', 'INVALID_EXTERNAL_URL');
  }
  let u;
  try { u = new URL(s); } catch (_) {
    throw createDomainError(400, '外部原文链接格式无效', 'INVALID_EXTERNAL_URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw createDomainError(400, '外部原文链接仅支持 http/https', 'INVALID_EXTERNAL_URL');
  }
  return u.toString();
}

function normalizeUpsertPayload(body) {
  const input = body && typeof body === 'object' ? body : {};
  const source = String(input.source || 'yuque').trim().toLowerCase();
  if (!ALLOWED_SOURCES.includes(source)) {
    throw createDomainError(400, '不支持的来源系统：' + source, 'INVALID_SOURCE');
  }

  const externalId = String(input.external_id || '').trim();
  if (!externalId || externalId.length > MAX_EXTERNAL_ID_LENGTH) {
    throw createDomainError(400, '缺少有效的外部文档标识 external_id（1～128 字符）', 'INVALID_EXTERNAL_ID');
  }

  const externalUrl = normalizeExternalUrl(input.external_url);

  const rawKind = input.article_kind === undefined || input.article_kind === null || input.article_kind === ''
    ? 'research'
    : String(input.article_kind).trim();
  if (rawKind !== 'research' && rawKind !== 'note') {
    throw createDomainError(400, '文章栏目 article_kind 仅支持 research 或 note', 'INVALID_ARTICLE_KIND');
  }

  const title = String(input.title || '').trim();
  if (!title) throw createDomainError(400, '文章标题不能为空', 'INVALID_TITLE');
  if (title.length > MAX_TITLE_LENGTH) {
    throw createDomainError(400, '文章标题不能超过 255 字符', 'INVALID_TITLE');
  }

  if (typeof input.content !== 'string') {
    throw createDomainError(400, '文章正文必须为字符串', 'INVALID_CONTENT');
  }
  const content = stripDuplicateH1(title, input.content);
  if (!content.trim()) throw createDomainError(400, '文章正文不能为空', 'INVALID_CONTENT');
  if (content.length > MAX_MARKDOWN_BYTES) {
    throw createDomainError(413, '正文内容超过 5MB 上限', 'CONTENT_TOO_LARGE');
  }

  let status = null;
  let statusExplicit = false;
  if (input.status !== undefined && input.status !== null && input.status !== '') {
    const rawStatus = String(input.status).trim().toLowerCase();
    if (rawStatus !== 'draft' && rawStatus !== 'published') {
      throw createDomainError(400, '文章状态 status 仅支持 draft 或 published', 'INVALID_STATUS');
    }
    status = rawStatus;
    statusExplicit = true;
  }

  let categoryId = null;
  let categoryName = null;
  let hasCategorySpec = false;
  if (input.category_id !== undefined && input.category_id !== null && input.category_id !== '') {
    const cid = Number(input.category_id);
    if (!Number.isInteger(cid) || cid <= 0) {
      throw createDomainError(400, '分类编号 category_id 无效', 'INVALID_CATEGORY');
    }
    categoryId = cid;
    hasCategorySpec = true;
  } else if (Object.prototype.hasOwnProperty.call(input, 'category_name')) {
    if (input.category_name === null || input.category_name === '') {
      categoryName = null;
      hasCategorySpec = true;
    } else {
      categoryName = String(input.category_name).trim().slice(0, 100);
      if (!categoryName) throw createDomainError(400, '分类名称不能为空', 'INVALID_CATEGORY');
      hasCategorySpec = true;
    }
  } else if (rawKind === 'research') {
    categoryName = DEFAULT_RESEARCH_CATEGORY_NAME;
    hasCategorySpec = true;
  }

  let securities = [];
  if (input.securities !== undefined && input.securities !== null) {
    if (!Array.isArray(input.securities)) {
      throw createDomainError(400, '关联证券 securities 必须为数组', 'INVALID_SECURITIES');
    }
    const seen = new Set();
    for (const item of input.securities) {
      const code = String(item || '').trim().toUpperCase();
      if (!code) continue;
      if (!seen.has(code)) {
        seen.add(code);
        securities.push(code);
      }
    }
    if (securities.length > MAX_SECURITIES) {
      throw createDomainError(400, '单篇文章最多关联 ' + MAX_SECURITIES + ' 只证券', 'TOO_MANY_SECURITIES');
    }
  }
  if (rawKind === 'research' && !securities.length) {
    throw createDomainError(400, '个股/证券研究文章必须至少绑定一只股票（如 ["02858.HK"]）', 'MISSING_SECURITIES');
  }

  let expectedRevision = null;
  if (input.expected_revision !== undefined && input.expected_revision !== null && input.expected_revision !== '') {
    const rev = Number(input.expected_revision);
    if (!Number.isInteger(rev) || rev <= 0) {
      throw createDomainError(400, '并发版本 expected_revision 必须为正整数', 'INVALID_EXPECTED_REVISION');
    }
    expectedRevision = rev;
  }

  return {
    source,
    externalId,
    externalUrl,
    articleKind: rawKind,
    title,
    content,
    contentSha256: sha256Hex(title + '\n---\n' + content),
    status,
    statusExplicit,
    categoryId,
    categoryName,
    hasCategorySpec,
    securities,
    expectedRevision,
  };
}

function buildArticleUrls(origin, articleId, shareToken) {
  const base = origin ? String(origin).replace(/\/+$/, '') : '';
  const articlePath = '/?main=knowledge&article=' + encodeURIComponent(String(articleId));
  const sharePath = shareToken ? '/share-knowledge.html?token=' + encodeURIComponent(String(shareToken)) : null;
  return {
    article_url: base ? base + articlePath : articlePath,
    share_url: sharePath ? (base ? base + sharePath : sharePath) : null,
  };
}

const SUMMARY_LIMIT = 500;
const ALLOWED_INLINE_IMG = Object.freeze(['png', 'jpeg', 'jpg', 'gif', 'webp']);
const MAX_INLINE_IMAGE_SINGLE = 5 * 1024 * 1024;
const MAX_INLINE_IMAGE_TOTAL = 20 * 1024 * 1024;

function deriveSummary(md) {
  let s = (md || '').toString();
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`[^`]*`/g, ' ');
  s = s.replace(/@\[video\]\([^)\r\n]*\)/g, ' ');
  s = s.replace(/^\s*>\s*\[!(?:TIP|NOTE|WARNING|CAUTION|IMPORTANT)\]\s*$/gim, ' ');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/==([^=\r\n]+)==/g, '$1');
  s = s.replace(/^[#>*_~\-]+/gm, ' ');
  s = s.replace(/[*_~`>#]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > SUMMARY_LIMIT) s = s.slice(0, SUMMARY_LIMIT);
  return s;
}

function validateEmbeddedImages(content) {
  if (!content) return { ok: true };
  const re = /!\[[^\]]*\]\(data:image\/([a-zA-Z0-9.+-]+);base64,([^)\s]+)\)/g;
  let m;
  let total = 0;
  while ((m = re.exec(content))) {
    const type = m[1].toLowerCase();
    if (type === 'svg' || type === 'svg+xml') return { ok: false, error: '禁止上传 SVG 图片' };
    if (!ALLOWED_INLINE_IMG.includes(type)) return { ok: false, error: '不支持的图片格式：' + type };
    const b64 = m[2];
    let bytes = Math.floor((b64.length * 3) / 4);
    if (b64.endsWith('==')) bytes -= 2;
    else if (b64.endsWith('=')) bytes -= 1;
    if (bytes > MAX_INLINE_IMAGE_SINGLE) return { ok: false, error: '单张图片不能超过 5MB' };
    total += bytes;
    if (total > MAX_INLINE_IMAGE_TOTAL) return { ok: false, error: '单篇文章图片总大小不能超过 20MB' };
  }
  return { ok: true };
}

module.exports = {
  TOKEN_PREFIX,
  MAX_ACTIVE_TOKENS_PER_USER,
  ALLOWED_SOURCES,
  DEFAULT_RESEARCH_CATEGORY_NAME,
  TOKEN_SCOPES,
  ALL_TOKEN_SCOPE_KEYS,
  createDomainError,
  sha256Hex,
  computeTokenHash,
  computeTokenPrefix,
  extractBearerToken,
  isScopeAllowedForUser,
  listAvailableScopesForUser,
  validateTokenCreateInput,
  hasTokenScope,
  requiredScopeForArticle,
  stripDuplicateH1,
  normalizeExternalUrl,
  normalizeUpsertPayload,
  buildArticleUrls,
  isValidUuid,
  deriveSummary,
  validateEmbeddedImages,
};

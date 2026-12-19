// ========== 知识分享模块路由（文章 / 分类目录树 / 评论 / 公开分享） ==========
const express = require('express');
const asyncHandler = require('../middleware/async');
const router = express.Router();
const crypto = require('crypto');
const net = require('net');
const dns = require('dns').promises;
const { pool, auditLog } = require('../db');
const knowledgeRepository = require('../repositories/knowledgeRepository');
const commentService = require('../services/commentService');
const knowledgeAttachmentService = require('../application/knowledgeAttachmentService');
const knowledgeSource = require('../services/knowledgeSource');
const { MdMedia: mdMedia } = require('../../public/vendor/cunzaimarkdown/core.cjs');
const { requireLogin, optionalLogin, setPrivateNoStore, setAuthVaryCache } = require('../middleware/auth');
const accessControl = require('../services/accessControl');
const rateLimit = require('../middleware/rateLimit');
const { redis } = require('../config');
const { safeParseDocx } = require('../services/docxSafe');
const txControl = require('../repositories/transactionControl');

// 生成公开分享 token（随机 48 位十六进制，唯一）
function genToken() {
  return crypto.randomBytes(24).toString('hex');
}

// IP 哈希：只存哈希，不存明文 IP
function hashIp(ip) {
  return crypto.createHash('sha256').update('ks:' + (ip || '0.0.0.0')).digest('hex').slice(0, 32);
}

// 取客户端真实 IP（只信任 Express 经 trust proxy 处理后的 req.ip，避免伪造 X-Forwarded-For 绕过）
function clientIp(req) {
  return req.ip || req.connection.remoteAddress || '0.0.0.0';
}

// 输入长度上限（P2-2）
const LIMITS = {
  title: 255,
  summary: 500,
  categoryName: 100,
  commentNick: 50,
  comment: 2000,
  importUrl: 2048,
  markdown: 5 * 1024 * 1024, // 5MB
  imageSingle: 5 * 1024 * 1024,   // 单张图片 5MB（P2-4）
  imageTotal: 20 * 1024 * 1024,  // 单篇图片总大小 20MB（P2-4）
};

// P2-1：摘要由服务端根据正文生成，不被客户端伪造或超长写入（跳过视频指令、Callout 头部与图片）
function deriveSummary(md) {
  let s = (md || '').toString();
  s = s.replace(/```[\s\S]*?```/g, ' ');               // 代码块
  s = s.replace(/`[^`]*`/g, ' ');                      // 行内代码
  s = s.replace(/@\[video\]\([^)\r\n]*\)/g, ' ');      // 第三方视频嵌入指令
  s = s.replace(/^\s*>\s*\[!(?:TIP|NOTE|WARNING|CAUTION|IMPORTANT)\]\s*$/gim, ' ');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');         // 图片
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');       // 链接保留文字
  s = s.replace(/==([^=\r\n]+)==/g, '$1');             // 高亮保留文字
  s = s.replace(/^[#>*_~\-]+/gm, ' ');                 // 标题/引用/列表标记
  s = s.replace(/[*_~`>#]/g, ' ');                     // 残余标记
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > LIMITS.summary) s = s.slice(0, LIMITS.summary);
  return s;
}

// P2-4：校验正文内嵌图片（Base64 写进 Markdown 的情况）
const ALLOWED_IMG = ['png', 'jpeg', 'jpg', 'gif', 'webp'];
function validateImages(content) {
  if (!content) return { ok: true };
  const re = /!\[[^\]]*\]\(data:image\/([a-zA-Z0-9.+-]+);base64,([^)\s]+)\)/g;
  let m, total = 0;
  while ((m = re.exec(content))) {
    const type = m[1].toLowerCase();
    if (type === 'svg' || type === 'svg+xml') return { ok: false, error: '禁止上传 SVG 图片' };
    if (!ALLOWED_IMG.includes(type)) return { ok: false, error: '不支持的图片格式：' + type };
    const b64 = m[2];
    let bytes = Math.floor((b64.length * 3) / 4);
    if (b64.endsWith('==')) bytes -= 2; else if (b64.endsWith('=')) bytes -= 1;
    if (bytes > LIMITS.imageSingle) return { ok: false, error: '单张图片不能超过 5MB' };
    total += bytes;
    if (total > LIMITS.imageTotal) return { ok: false, error: '单篇文章图片总大小不能超过 20MB' };
  }
  return { ok: true };
}

function resolveCommentNickname(profileNickname, username) {
  const profileName = String(profileNickname || '').trim();
  return String(profileName || username || '匿名').slice(0, LIMITS.commentNick);
}
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const IMPORT_TIMEOUT_MS = 25000;

// ---------- 栏目与动作（2026-11-29 统一授权）----------
// 两个栏目各自写作与发布两种动作；文章类型存在原文章记录（articles.article_kind）。
const ARTICLE_KINDS = ['note', 'research'];
function normalizeKind(value) {
  return ARTICLE_KINDS.indexOf(value) >= 0 ? value : 'note';
}
// 动作权限编码：kind=note → notes.*_own；kind=research → research.*_own
function kindPermission(kind, action) {
  const prefix = normalizeKind(kind) === 'research' ? 'research' : 'notes';
  return prefix + (action === 'publish' ? '.publish_own' : '.write_own');
}
function grantedOf(req) {
  const u = req.authUser;
  return (u && Array.isArray(u.grantedPermissions)) ? u.grantedPermissions : [];
}
function canDo(req, permission) {
  return grantedOf(req).indexOf(permission) >= 0;
}
function deny(res, permission) {
  return res.status(403).json({ error: '无权限：需要 ' + permission + ' 权限', permission: permission, denied: 'permission' });
}

// 任一写作能力即可进入编辑器与导入（具体文章仍按栏目与状态再校验）
function requireKsWrite(req, res, next) {
  if (canDo(req, 'notes.write_own') || canDo(req, 'research.write_own')) return next();
  return deny(res, 'notes.write_own');
}
// 投资笔记分类只属于笔记作者；研究讨论按实体关联组织，不支持笔记分类
function requireNotesWrite(req, res, next) {
  if (canDo(req, 'notes.write_own')) return next();
  return deny(res, 'notes.write_own');
}

// 某栏目的写作/发布能力
function kindInfo(granted) {
  const can = function (p) { return granted.indexOf(p) >= 0; };
  const canWriteNotes = can('notes.write_own');
  const canPublishNotes = can('notes.publish_own');
  const canWriteResearch = can('research.write_own');
  const canPublishResearch = can('research.publish_own');
  return {
    canWriteNotes: canWriteNotes, canPublishNotes: canPublishNotes,
    canWriteResearch: canWriteResearch, canPublishResearch: canPublishResearch,
    // 内容审核：可看他人草稿、下架或删除他人文章与评论
    canModerate: can('articles.moderate'),
    // 兼容旧前端字段：任一写作能力即视为「可写」；isAdmin 语义已收敛为内容审核
    canWrite: canWriteNotes || canWriteResearch,
    isAdmin: can('articles.moderate'),
  };
}

// 当前账号在知识模块的可执行动作（菜单与按钮据此显隐，服务端仍是唯一裁决方）
async function getUserKsInfo(req) {
  const u = req && req.authUser;
  if (u && Array.isArray(u.grantedPermissions)) return kindInfo(u.grantedPermissions);
  const username = (u && u.username) || (req && req.session && req.session.user);
  if (!username) return kindInfo([]);
  const access = await accessControl.loadSubjectAccess(username);
  return kindInfo(access.permissions || []);
}

// 该栏目是否可写（前端按钮与服务端裁决同一口径）
function canWriteKind(info, kind) {
  return normalizeKind(kind) === 'research' ? info.canWriteResearch : info.canWriteNotes;
}

function isArticleOwner(article, req, username) {
  if (!article || !username || article.author_username !== username) return false;
  const currentSubj = req && req.authUser && req.authUser.subject_identity
    ? String(req.authUser.subject_identity).trim().toLowerCase()
    : null;
  const articleSubj = article.author_subject_id
    ? String(article.author_subject_id).trim().toLowerCase()
    : null;
  // 若文章已绑定不可复用主体 UUID，则同名重建账号（subject_id 不同）不得继承原作者草稿或操作权
  if (articleSubj && currentSubj && articleSubj !== currentSubj) return false;
  return true;
}

// 栏目动作真值表（2026-11-30 权限二期 §9.3.1）：
// 草稿：有栏目写作权时 can_edit/can_delete 生效；同时有栏目写作与发布权时 can_publish 生效；can_unpublish=false。
// 已发布：有栏目发布权时 can_edit/can_delete/can_unpublish 生效；can_publish=false。
function projectArticleActions(article, req, username) {
  const kind = normalizeKind(article && article.article_kind);
  const owner = isArticleOwner(article, req, username);
  const hasWrite = owner && canDo(req, kindPermission(kind, 'write'));
  const hasPublish = owner && canDo(req, kindPermission(kind, 'publish'));
  const isPublished = article && article.status === 'published';
  if (isPublished) {
    return {
      can_edit: hasPublish,
      can_delete: hasPublish,
      can_publish: false,
      can_unpublish: hasPublish,
    };
  }
  return {
    can_edit: hasWrite,
    can_delete: hasWrite,
    can_publish: hasWrite && hasPublish,
    can_unpublish: false,
  };
}

function computeOrderVersion(rows) {
  const normalized = (rows || []).slice().sort(function (a, b) {
    const sa = Number(a && a.sort_order != null ? a.sort_order : 0);
    const sb = Number(b && b.sort_order != null ? b.sort_order : 0);
    if (sa !== sb) return sa - sb;
    return Number(a && a.id ? a.id : 0) - Number(b && b.id ? b.id : 0);
  });
  const sig = normalized.map(function (r) {
    return String(r.id) + ':' + String(r.sort_order == null ? '' : r.sort_order);
  }).join(',');
  return crypto.createHash('sha256').update(sig).digest('hex').slice(0, 16);
}

// 文章访问校验：本人文章 + 不可复用主体校验 + 栏目对应的动作权限（与真值表完全同源）。
function requireArticleAccess(action) {
  // 具名函数：静态回归与路由检视都按名字识别文章作者+栏目权限校验
  return async function requireArticleAccessGuard(req, res, next) {
    const username = req.session && req.session.user;
    if (!username) return res.status(401).json({ error: '未登录' });
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id)) return res.status(400).json({ error: '文章参数无效' });
      const row = await knowledgeRepository.readArticleAccess({ id });
      if (!row) return res.status(404).json({ error: '文章不存在' });
      if (!isArticleOwner(row, req, username)) return res.status(403).json({ error: '无权操作该文章' });
      const kind = normalizeKind(row.article_kind);
      const writePerm = kindPermission(kind, 'write');
      const publishPerm = kindPermission(kind, 'publish');
      let requiredPerms = [];
      if (action === 'publish') {
        // 草稿首次发布须同时具备栏目写作与发布权限；已发布文章复用发布权限
        requiredPerms = row.status === 'published' ? [publishPerm] : [writePerm, publishPerm];
      } else if (action === 'unpublish') {
        requiredPerms = [publishPerm];
      } else if (action === 'edit' || action === 'delete') {
        requiredPerms = row.status === 'published' ? [publishPerm] : [writePerm];
      } else {
        requiredPerms = [writePerm];
      }
      for (const perm of requiredPerms) {
        if (!canDo(req, perm)) return deny(res, perm);
      }
      req.articleAccess = { id: id, kind: kind, status: row.status, permission: requiredPerms[0] };
      next();
    } catch (e) {
      return res.status(500).json({ error: '校验权限失败' });
    }
  };
}

// 分类归属校验：仅创建该分类的用户可以管理，且须具备任一文章写作权限（笔记或研究讨论，#151）
async function requireCategoryOwner(req, res, next) {
  const username = req.session && req.session.user;
  if (!username) return res.status(401).json({ error: '未登录' });
  if (!canDo(req, 'notes.write_own') && !canDo(req, 'research.write_own')) return deny(res, 'notes.write_own');
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: '分类参数无效' });
    const ownerRow = await knowledgeRepository.readCategoryOwner({ id });
    if (!ownerRow) return res.status(404).json({ error: '分类不存在' });
    if (ownerRow.owner_username === username) return next();
    return res.status(403).json({ error: '只能管理自己创建的分类' });
  } catch (e) {
    return res.status(500).json({ error: '校验分类权限失败' });
  }
}

// 当前登录用户可执行动作（供前端隐藏写按钮、分类管理与发布入口）
router.get('/can-write', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const info = await getUserKsInfo(req);
    res.json(info);
  } catch (e) {
    res.status(500).json({ error: '查询写权限失败' });
  }
}));

// 把扁平分类列表整理成树
function buildTree(rows) {
  const map = new Map();
  rows.forEach(r => map.set(r.id, { ...r, children: [] }));
  const roots = [];
  rows.forEach(r => {
    const node = map.get(r.id);
    if (r.parent_id && map.has(r.parent_id)) map.get(r.parent_id).children.push(node);
    else roots.push(node);
  });
  return roots;
}

// ---------- 分类目录树 ----------
// P2-6：读取接口不再写库（默认分类由迁移 018 幂等种子）
router.get('/categories', optionalLogin, asyncHandler(async (req, res) => {
  setAuthVaryCache(req, res);
  try {
    const username = req.authUser && req.authUser.username;
    const rows = await knowledgeRepository.listCategories({ username });
    res.json(buildTree(rows));
  } catch (e) {
    res.status(500).json({ error: '读取分类失败' });
  }
}));

// 有任一写作权限（投资笔记或研究讨论）的用户可新增分类，并拥有自己创建的分类（#151）
router.post('/categories', requireLogin, requireKsWrite, asyncHandler(async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, LIMITS.categoryName);
    if (!name) return res.status(400).json({ error: '分类名称不能为空' });
    const parentId = req.body.parent_id ? parseInt(req.body.parent_id, 10) : null;
    const sortOrder = parseInt(req.body.sort_order || '0', 10) || 0;
    const created = await knowledgeRepository.insertCategory({
      name, parentId, sortOrder, ownerUsername: req.session.user,
    });
    await auditLog(req.session.user, 'ks_category_create', created.id, '新建分类：' + name).catch(() => {});
    res.json({ id: created.id });
  } catch (e) {
    if (/uq_cat_parent_name/.test(e.message || '')) return res.status(400).json({ error: '同级已存在同名分类' });
    res.status(500).json({ error: '新建分类失败' });
  }
}));

router.put('/categories/:id', requireLogin, requireCategoryOwner, asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = String(req.body.name || '').trim().slice(0, LIMITS.categoryName);
    if (!name) return res.status(400).json({ error: '分类名称不能为空' });
    await knowledgeRepository.renameCategory({ name, id });
    await auditLog(req.session.user, 'ks_category_update', id, '编辑分类：' + name).catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    if (/uq_cat_parent_name/.test(e.message || '')) return res.status(400).json({ error: '同级已存在同名分类' });
    res.status(500).json({ error: '更新分类失败' });
  }
}));

router.post('/categories/:id/move', requireLogin, requireCategoryOwner, asyncHandler(async (req, res) => {
  const id = /^\d{1,18}$/.test(String(req.params.id || '')) ? Number(req.params.id) : NaN;
  const parseOptionalId = value => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'boolean' || typeof value === 'object') return NaN;
    const text = String(value).trim();
    if (!/^\d{1,18}$/.test(text)) return NaN;
    return Number(text);
  };
  const parentId = parseOptionalId(req.body && req.body.parent_id);
  const beforeId = parseOptionalId(req.body && req.body.before_id);
  if (!Number.isInteger(id) || (parentId !== null && !Number.isInteger(parentId)) || (beforeId !== null && !Number.isInteger(beforeId))) {
    return res.status(400).json({ error: '移动参数无效' });
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const current = await knowledgeRepository.lockCategoryForOwner({ id, username: req.session.user }, client);
    if (!current.rows[0]) {
      await txControl.rollback(client);
      return res.status(404).json({ error: '分类不存在' });
    }
    if (parentId !== null) {
      const parent = await knowledgeRepository.findCategoryForOwner({ id: parentId, owner: req.session.user }, client);
      if (!parent.rows[0]) {
        await txControl.rollback(client);
        return res.status(400).json({ error: '目标分类不存在' });
      }
    }

    const all = await knowledgeRepository.listCategoryTree(client);
    const parentMap = new Map(all.rows.map(row => [row.id, row.parent_id]));
    let cursor = parentId;
    while (cursor !== null) {
      if (cursor === id) {
        await txControl.rollback(client);
        return res.status(400).json({ error: '不能移动到自身或自己的子分类下' });
      }
      cursor = parentMap.get(cursor) ?? null;
    }

    const oldParentId = current.rows[0].parent_id;
    await knowledgeRepository.updateCategoryParent({ parentId, id }, client);
    const target = await knowledgeRepository.listSiblingCategoryIds({ parentId, excludeId: id, username: req.session.user }, client);
    const targetIds = target.rows.map(row => row.id);
    let insertAt = targetIds.length;
    if (beforeId !== null) {
      insertAt = targetIds.indexOf(beforeId);
      if (insertAt < 0) {
        await txControl.rollback(client);
        return res.status(400).json({ error: '目标排序位置无效' });
      }
    }
    targetIds.splice(insertAt, 0, id);
    for (let i = 0; i < targetIds.length; i++) {
      await knowledgeRepository.updateCategorySortOrder({ sortOrder: (i + 1) * 10, id: targetIds[i] }, client);
    }

    if (oldParentId !== parentId) {
      const old = await knowledgeRepository.listChildCategoryIds({ parentId: oldParentId, username: req.session.user }, client);
      for (let i = 0; i < old.rows.length; i++) {
        await knowledgeRepository.updateCategorySortOrder({ sortOrder: (i + 1) * 10, id: old.rows[i].id }, client);
      }
    }
    await txControl.commit(client);
    await auditLog(req.session.user, 'ks_category_move', id, '移动分类').catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    await txControl.rollback(client).catch(() => {});
    if (/uq_cat_parent_name/.test(e.message || '')) return res.status(400).json({ error: '目标位置已有同名分类' });
    console.error('[knowledge] 移动分类失败:', { id, code: e && e.code, message: e && e.message });
    res.status(500).json({ error: '移动分类失败' });
  } finally {
    client.release();
  }
}));

router.delete('/categories/:id', requireLogin, requireCategoryOwner, asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await knowledgeRepository.deleteCategory({ id });
    await auditLog(req.session.user, 'ks_category_delete', id, '删除分类').catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: '删除分类失败' });
  }
}));

// ---------- 文章关联目标搜索（股票/可转债/已审核套利案件） ----------
router.get('/link-targets', requireLogin, requireKsWrite, asyncHandler(async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 40);
    if (!q) return res.json({ data: [] });
    const rows = await knowledgeRepository.searchLinkableEntities({ q, limit: 12 });
    res.json({ data: rows });
  } catch (e) {
    res.status(500).json({ error: '搜索关联标的失败' });
  }
}));

// ---------- 我的草稿（2026-11-29；2026-11-30 二期增设失权只读入口）----------
// 有任一写作能力即可进入；只查询当前账号有权编辑的本人草稿，草稿失权后从可编辑列表移除。
router.get('/my-drafts', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const info = await getUserKsInfo(req);
    const kinds = [];
    const readonlyKinds = [];
    if (info.canWriteNotes) kinds.push('note'); else readonlyKinds.push('note');
    if (info.canWriteResearch) kinds.push('research'); else readonlyKinds.push('research');
    const readonlyData = readonlyKinds.length
      ? await knowledgeRepository.listMyDrafts({ username: req.session.user, kinds: readonlyKinds, limit: 1, offset: 0 })
      : { total: 0 };
    if (!kinds.length) {
      return res.json({ items: [], total: 0, kinds: [], readonlyTotal: readonlyData.total, limit: 20, offset: 0 });
    }
    const wanted = ARTICLE_KINDS.indexOf(req.query.kind) >= 0
      ? kinds.filter(function (k) { return k === req.query.kind; })
      : kinds;
    if (!wanted.length) {
      return res.json({ items: [], total: 0, kinds: kinds, readonlyTotal: readonlyData.total, limit: 20, offset: 0 });
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const data = await knowledgeRepository.listMyDrafts({
      username: req.session.user, kinds: wanted, limit: limit, offset: offset,
    });
    const items = (data.items || []).map(function (item) {
      const actions = projectArticleActions(Object.assign({ author_username: req.session.user }, item), req, req.session.user);
      return Object.assign({}, item, actions);
    });
    res.json({ items: items, total: data.total, kinds: kinds, readonlyTotal: readonlyData.total, limit: limit, offset: offset });
  } catch (e) {
    res.status(500).json({ error: '读取我的草稿失败' });
  }
}));

// 失权历史草稿专有只读入口（2026-11-30 §9.3.1）：作者失去某栏目写作权后仍可只读查看本人历史草稿，但不可编辑/删除/发布。
router.get('/my-readonly-drafts', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const info = await getUserKsInfo(req);
    const readonlyKinds = [];
    if (!info.canWriteNotes) readonlyKinds.push('note');
    if (!info.canWriteResearch) readonlyKinds.push('research');
    if (!readonlyKinds.length) return res.json({ items: [], total: 0, kinds: [], limit: 20, offset: 0 });
    const wanted = ARTICLE_KINDS.indexOf(req.query.kind) >= 0
      ? readonlyKinds.filter(function (k) { return k === req.query.kind; })
      : readonlyKinds;
    if (!wanted.length) return res.json({ items: [], total: 0, kinds: readonlyKinds, limit: 20, offset: 0 });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const data = await knowledgeRepository.listMyDrafts({
      username: req.session.user, kinds: wanted, limit: limit, offset: offset,
    });
    const items = (data.items || []).map(function (item) {
      return Object.assign({}, item, {
        readonly: true,
        can_edit: false,
        can_delete: false,
        can_publish: false,
        can_unpublish: false,
      });
    });
    res.json({ items: items, total: data.total, kinds: readonlyKinds, limit: limit, offset: offset });
  } catch (e) {
    res.status(500).json({ error: '读取只读历史草稿失败' });
  }
}));

// ---------- 文章列表 ----------
router.get('/articles', optionalLogin, asyncHandler(async (req, res) => {
  setAuthVaryCache(req, res);
  try {
    // 只信任 optionalLogin 校验后的 req.authUser，禁止用已吊销会话直接读取草稿。
    const username = req.authUser && req.authUser.username;
    const isLogin = !!username;
    const me = isLogin ? await getUserKsInfo(req) : { isAdmin: false, canWrite: false, username: null };
    const categoryId = req.query.category_id ? parseInt(req.query.category_id, 10) : null;
    const q = req.query.q ? String(req.query.q).trim() : '';
    const instrumentCode = req.query.instrument_code ? String(req.query.instrument_code).trim().toUpperCase() : '';
    const caseIdRaw = req.query.case_id ? String(req.query.case_id).trim() : '';
    const caseId = /^[1-9]\d{0,17}$/.test(caseIdRaw) ? caseIdRaw : null;
    const params = [];
    let where = '';
    // 可见性规则（P0-2 + 二期 §9.3.1）：公开列表仅含公开内容；审核走后台专用入口，
    // 作者可见本人草稿（失权后只读），作者状态不改变他人草稿可见范围。
    if (!isLogin) {
      where = "WHERE a.status='published' ";
    } else if (me.isAdmin) {
      if (req.query.status === 'draft' || req.query.status === 'published') {
        where = 'WHERE a.status=$1 '; params.push(req.query.status);
      }
    } else if (me.canWrite) {
      where = 'WHERE (a.status=$1 OR a.author_username=$2) ';
      params.push('published', username);
    } else {
      where = "WHERE a.status='published' ";
    }
    if (categoryId) {
      where += (where ? 'AND ' : 'WHERE ') + 'a.category_id=$' + (params.length + 1) + ' ';
      params.push(categoryId);
    }
    if (q) {
      where += (where ? 'AND ' : 'WHERE ') + 'a.title ILIKE $' + (params.length + 1) + ' ';
      params.push('%' + q + '%');
    }
    if (instrumentCode || caseId) {
      const hitIds = await knowledgeRepository.listArticleIdsByEntity({
        instrumentCode: instrumentCode || null,
        caseId: caseId || null,
      });
      if (!hitIds.length) return res.json([]);
      where += (where ? 'AND ' : 'WHERE ') + 'a.id = ANY($' + (params.length + 1) + '::int[]) ';
      params.push(hitIds);
    }
    // 列表不返回 share_token（P0-2.5）；#251/#270：全部文章及未手动调整过排序的分类均按时间由近到远排序，
    // 仅已手动调整过排序（manual_sort_enabled=true）的分类按 sort_order 手动排序。
    let orderBy = 'latest';
    if (categoryId) {
      const catMeta = await knowledgeRepository.findCategoryById({ id: categoryId });
      if (catMeta && catMeta.manual_sort_enabled) orderBy = 'manual';
    }
    const rawRows = await knowledgeRepository.listArticles({
      where,
      values: params,
      orderBy,
    });
    res.setHeader('X-Order-Version', computeOrderVersion(rawRows));
    const linkRows = rawRows.length
      ? await knowledgeRepository.listEntityLinksForArticles({ articleIds: rawRows.map(a => a.id) })
      : [];
    const linksByArticle = new Map();
    linkRows.forEach(l => {
      if (!linksByArticle.has(l.article_id)) linksByArticle.set(l.article_id, []);
      linksByArticle.get(l.article_id).push(l);
    });
    // 每篇按真值表输出可执行动作
    const rows = rawRows.map(a => {
      const actions = projectArticleActions(a, req, username);
      return {
        ...a,
        article_kind: normalizeKind(a.article_kind),
        entity_links: linksByArticle.get(a.id) || [],
        ...actions,
      };
    });
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: '读取文章列表失败' });
  }
}));

// 首页最新文章（公开）
router.get('/latest', asyncHandler(async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 5, 20);
    res.json(await knowledgeRepository.listLatestArticles({ limit }));
  } catch (e) {
    res.status(500).json({ error: '读取最新文章失败' });
  }
}));

// ---------- 单篇文章详情 ----------
async function getRawArticle(id) {
  return knowledgeRepository.readArticleById({ id });
}

router.get('/articles/:id', optionalLogin, asyncHandler(async (req, res) => {
  setAuthVaryCache(req, res);
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(404).json({ error: '文章不存在或未发布' });
    const article = await getRawArticle(id);
    if (!article) return res.status(404).json({ error: '文章不存在或未发布' });
    const username = req.authUser && req.authUser.username;
    const isLogin = !!username;
    const me = isLogin ? await getUserKsInfo(req) : { isAdmin: false, username: null };
    // 草稿仅作者本人主体（含失权后本人只读）或内容审核员可见
    if (article.status !== 'published' && !(me.isAdmin || isArticleOwner(article, req, username))) {
      return res.status(404).json({ error: '文章不存在或未发布' });
    }
    const actions = projectArticleActions(article, req, username);
    const out = { ...article, article_kind: normalizeKind(article.article_kind), revision: Number(article.revision || 1) };
    delete out.share_token;
    delete out.author_subject_id;
    out.entity_links = await knowledgeRepository.listEntityLinksForArticles({ articleIds: [id] });
    Object.assign(out, actions);
    // 已发布文章分享口令：作者本人或审核员可读，公开分享仍按文章可见性判断
    if (article.status === 'published' && (isArticleOwner(article, req, username) || me.isAdmin)) {
      out.share_token = article.share_token;
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: '读取文章失败' });
  }
}));

// ---------- 公开分享（免登录） ----------
router.get('/share/:token', asyncHandler(async (req, res) => {
  try {
    const token = String(req.params.token || '');
    const row = await knowledgeRepository.readArticleByShareToken({ token });
    if (!row || row.status !== 'published') return res.status(404).json({ error: '分享链接无效或文章未发布' });
    const links = await knowledgeRepository.listEntityLinksForArticles({ articleIds: [row.id] });
    res.json({ ...row, entity_links: links });
  } catch (e) {
    res.status(500).json({ error: '读取分享文章失败' });
  }
}));

// ---------- 新建 ----------
// 新建文章：按目标栏目（默认投资笔记）与目标状态判定动作权限；新建即发布需同时具备栏目写作与发布权限
function requireArticleCreate(req, res, next) {
  const rawKind = req.body && req.body.article_kind;
  if (rawKind !== undefined && rawKind !== null && rawKind !== '' && ARTICLE_KINDS.indexOf(rawKind) < 0) {
    return res.status(400).json({ error: '文章栏目类型无效' });
  }
  const kind = normalizeKind(rawKind);
  const needPublish = (req.body && req.body.status) === 'published';
  const writePerm = kindPermission(kind, 'write');
  if (!canDo(req, writePerm)) return deny(res, writePerm);
  if (needPublish) {
    const publishPerm = kindPermission(kind, 'publish');
    if (!canDo(req, publishPerm)) return deny(res, publishPerm);
  }
  req.articleCreate = { kind: kind, needPublish: needPublish };
  next();
}

router.post('/articles', requireLogin, requireArticleCreate, asyncHandler(async (req, res) => {
  try {
    const title = String(req.body.title || '').trim().slice(0, LIMITS.title);
    if (!title) return res.status(400).json({ error: '标题不能为空' });
    const content = String(req.body.content || '');
    if (content.length > LIMITS.markdown) return res.status(413).json({ error: '正文内容过大' });
    // P2-4：图片类型/大小/SVG 校验（正文内嵌 Base64）
    const imgCheck = validateImages(content);
    if (!imgCheck.ok) return res.status(400).json({ error: imgCheck.error });
    // P2-1：html_content 不再信任前端提交；summary 由服务端从正文生成
    const htmlContent = null;
    const summary = deriveSummary(content);
    const categoryId = req.body.category_id ? parseInt(req.body.category_id, 10) : null;
    const status = req.body.status === 'published' ? 'published' : 'draft';
    const kind = (req.articleCreate && req.articleCreate.kind) || 'note';
    // 研究讨论按实体关联组织；首期研究文章必须始终保有至少一个有效关联，同时允许归入所属分类（#151）
    if (kind === 'research' && (!Array.isArray(req.body.entity_links) || !req.body.entity_links.length)) {
      return res.status(400).json({ error: '研究文章必须关联至少一个证券、公司或套利案例' });
    }
    const shareToken = genToken();
    const clientRequestId = req.body.client_request_id ? String(req.body.client_request_id).trim().slice(0, 64) : '';
    const created = await commentService.createArticle({
      title, content, htmlContent, summary, categoryId, status,
      shareToken, authorUsername: req.session.user,
      authorSubjectId: (req.authUser && req.authUser.subject_identity) || null,
      clientRequestId: clientRequestId,
      entityLinks: req.body.entity_links,
      articleKind: kind,
    });
    const newId = created.id;
    if (!created.reused) {
      await auditLog(req.session.user, 'ks_article_create', newId,
        '新建' + (kind === 'research' ? '研究' : '笔记') + (status === 'published' ? '并发布' : '草稿') + '文章：' + title).catch(() => {});
      require('../services/siteAnalytics').recordServerEvent('feature_result', {
        pageKey: 'knowledge.detail', featureKey: 'knowledge', actionKey: 'article_save',
        resultStatus: 'success', targetType: 'article', module: 'knowledge',
      }, { req, username: req.session.user, dedupeKey: `article-save:${newId}:v1` }).catch(() => {});
    }
    res.json({
      ok: true,
      id: newId,
      share_token: created.shareToken || shareToken,
      status: created.status || status,
      revision: Number(created.revision || 1),
      updated_at: created.updatedAt || null,
      reused: !!created.reused,
      notified: created.notified || 0,
    });
  } catch (e) {
    if (e && e.status) {
      const payload = { error: e.message };
      if (e.code) payload.code = e.code;
      if (e.extra && typeof e.extra === 'object') Object.assign(payload, e.extra);
      return res.status(e.status).json(payload);
    }
    res.status(500).json({ error: '新建文章失败' });
  }
}));

// ---------- 分类内投资笔记排序（2026-11-30 §9.3.1 槽位保序 + 并发版本 + 并列冲突校验）----------
router.put('/articles/reorder', requireLogin, requireNotesWrite, asyncHandler(async (req, res) => {
  const rawCategoryId = req.body.category_id;
  const categoryId = rawCategoryId === null || rawCategoryId === undefined || rawCategoryId === ''
    ? null
    : parseInt(rawCategoryId, 10);
  const orderedIds = Array.isArray(req.body.article_ids) ? req.body.article_ids.map(Number) : [];
  const expectedOrderVersion = req.body && req.body.expected_order_version
    ? String(req.body.expected_order_version).trim()
    : null;
  if ((categoryId !== null && !Number.isInteger(categoryId)) || !orderedIds.length || orderedIds.some(id => !Number.isInteger(id))) {
    return res.status(400).json({ error: '排序参数无效' });
  }
  if (new Set(orderedIds).size !== orderedIds.length) return res.status(400).json({ error: '文章列表重复' });

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const rows = await knowledgeRepository.lockArticlesForReorder(client);
    const scopedRows = categoryId === null
      ? rows.rows
      : rows.rows.filter(row => Number(row.category_id) === categoryId);

    const currentOrderVersion = computeOrderVersion(scopedRows);
    if (expectedOrderVersion && expectedOrderVersion !== currentOrderVersion) {
      await txControl.rollback(client);
      return res.status(409).json({
        error: '分类内文章顺序已变化，请刷新后重试',
        code: 'ORDER_VERSION_CONFLICT',
        order_version: currentOrderVersion,
      });
    }

    // 仅允许在当前账号有权编辑的本人投资笔记行原有排序位置中重排；
    // 研究文章与其他作者行完全保持原 sort_order 不动。
    const editableRows = scopedRows.filter(row =>
      row.author_username === req.session.user && normalizeKind(row.article_kind) === 'note'
    );
    const editableIdSet = new Set(editableRows.map(row => row.id));
    if (editableRows.length !== orderedIds.length || orderedIds.some(id => !editableIdSet.has(id))) {
      await txControl.rollback(client);
      return res.status(409).json({
        error: '可排序的投资笔记列表已变化或包含无权排序的文章，请刷新后重试',
        code: 'ORDER_SET_CONFLICT',
        order_version: currentOrderVersion,
      });
    }

    // 收集可编辑行原有的排序槽位（已按 sort_order ASC, id ASC 排列）
    const slots = editableRows.map(row => Number(row.sort_order));
    const newSortById = new Map();
    for (let i = 0; i < orderedIds.length; i++) {
      newSortById.set(orderedIds[i], slots[i]);
    }

    // 按列表稳定次序（sort_order ASC, id ASC）模拟重排后的实际展示结果：
    // 若历史并列排序值导致仅靠原槽位无法实现目标顺序，直接报冲突并提示先整理历史排序值。
    const simulated = scopedRows.map(row => ({
      id: row.id,
      sort_order: newSortById.has(row.id) ? newSortById.get(row.id) : Number(row.sort_order),
    })).sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id));
    const resultingEditableOrder = simulated
      .filter(row => editableIdSet.has(row.id))
      .map(row => row.id);
    const matchesRequested = resultingEditableOrder.length === orderedIds.length
      && resultingEditableOrder.every((id, idx) => id === orderedIds[idx]);
    if (!matchesRequested) {
      await txControl.rollback(client);
      return res.status(409).json({
        error: '该分类存在并列的历史排序值，无法仅使用原排序位置实现目标顺序，请先整理该分类的历史排序值',
        code: 'TIED_SORT_ORDER_CONFLICT',
        order_version: currentOrderVersion,
      });
    }

    for (let i = 0; i < orderedIds.length; i++) {
      await knowledgeRepository.updateArticleSortOrder({ sortOrder: slots[i], id: orderedIds[i] }, client);
    }
    if (categoryId !== null) {
      await knowledgeRepository.markCategoryManualSortEnabled({ id: categoryId }, client);
    }
    const nextOrderVersion = computeOrderVersion(simulated);
    await txControl.commit(client);
    await auditLog(req.session.user, 'ks_article_reorder', categoryId, '调整分类内本人投资笔记顺序').catch(() => {});
    res.json({ ok: true, order_version: nextOrderVersion });
  } catch (e) {
    await txControl.rollback(client).catch(() => {});
    res.status(500).json({ error: '文章排序失败' });
  } finally {
    client.release();
  }
}));

// ---------- 更新（归属校验 + 保留发布时间） ----------
router.put('/articles/:id', requireLogin, requireArticleAccess('edit'), asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const title = req.body.title != null ? String(req.body.title).trim().slice(0, LIMITS.title) : null;
    const content = req.body.content != null ? String(req.body.content) : null;
    if (content && content.length > LIMITS.markdown) return res.status(413).json({ error: '正文内容过大' });
    if (content) {
      const imgCheck = validateImages(content);
      if (!imgCheck.ok) return res.status(400).json({ error: imgCheck.error });
    }
    // P2-1：有正文才重算摘要；html_content 不信任前端，保持原值
    const summary = content ? deriveSummary(content) : null;
    const hasCategoryId = Object.prototype.hasOwnProperty.call(req.body, 'category_id');
    const categoryId = !hasCategoryId || req.body.category_id === null || req.body.category_id === ''
      ? null
      : parseInt(req.body.category_id, 10);
    if (hasCategoryId && categoryId !== null && !Number.isInteger(categoryId)) {
      return res.status(400).json({ error: '文章分类无效' });
    }
    const curRow = await knowledgeRepository.readArticleStatusAndPublished({ id });
    if (!curRow) return res.status(404).json({ error: '文章不存在' });
    const status = req.body.status === 'published' ? 'published'
      : req.body.status === 'draft' ? 'draft' : curRow.status;
    // 草稿首次发布同样需要该栏目的发布权限；「保存草稿」不得把已发布文章改回草稿
    const kind = normalizeKind(req.articleAccess && req.articleAccess.kind);
    if (status === 'published' && curRow.status !== 'published') {
      const publishPerm = kindPermission(kind, 'publish');
      if (!canDo(req, publishPerm)) return deny(res, publishPerm);
    }
    if (status === 'draft' && curRow.status === 'published' && req.body.status === 'draft') {
      return res.status(403).json({ error: '撤回已发布文章请使用撤回入口', denied: 'permission' });
    }
    // P1-2：已发布文章普通编辑保留原发布时间；草稿首次发布才设为 now()
    const publishedAtSql = (status === 'published' && !curRow.published_at) ? 'now()' : 'published_at';
    // 版本乐观锁（§4.3）：HTTP 编辑必须提供 expected_revision 整数，冲突返回 409 保留本地文稿
    const rawExpectedRev = req.body.expected_revision;
    if (rawExpectedRev === undefined || rawExpectedRev === null || rawExpectedRev === '') {
      return res.status(400).json({ error: '缺少文章并发版本 expected_revision', code: 'MISSING_EXPECTED_REVISION' });
    }
    const expectedRevision = parseInt(rawExpectedRev, 10);
    if (!Number.isInteger(expectedRevision) || expectedRevision <= 0) {
      return res.status(400).json({ error: '文章版本参数 expected_revision 无效', code: 'INVALID_EXPECTED_REVISION' });
    }
    // 编辑同时可能改状态：改草稿时在通知同事务内失效；草稿首发布时同事务通知关注者（commentService.updateArticle）
    const hasEntityLinks = Object.prototype.hasOwnProperty.call(req.body, 'entity_links');
    const updated = await commentService.updateArticle({
      title, content, summary, hasCategoryId, categoryId, status, id,
      expectedRevision,
      actorSubjectId: (req.authUser && req.authUser.subject_identity) || null,
      setPublishedNow: publishedAtSql === 'now()',
      entityLinks: hasEntityLinks ? req.body.entity_links : undefined,
    });
    await auditLog(req.session.user, 'ks_article_update', id, '编辑文章（状态：' + status + '）').catch(() => {});
    require('../services/siteAnalytics').recordServerEvent('feature_result', {
      pageKey: 'knowledge.detail', featureKey: 'knowledge', actionKey: 'article_save',
      resultStatus: 'success', targetType: 'article', module: 'knowledge',
    }, { req, username: req.session.user, dedupeKey: `article-save:${id}:v${Number(updated.revision || 1)}` }).catch(() => {});
    res.json({
      ok: true,
      status,
      revision: Number(updated.revision || 1),
      updated_at: updated.updatedAt || null,
      notified: updated.notified || 0,
    });
  } catch (e) {
    if (e && e.status) {
      const payload = { error: e.message };
      if (e.code) payload.code = e.code;
      if (e.extra && typeof e.extra === 'object') Object.assign(payload, e.extra);
      return res.status(e.status).json(payload);
    }
    res.status(500).json({ error: '更新文章失败' });
  }
}));

// ---------- 删除（归属校验） ----------
router.delete('/articles/:id', requireLogin, requireArticleAccess('delete'), asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    // 删除会级联带走评论：先在通知同事务内失效，再删除（commentService.deleteArticle）
    await commentService.deleteArticle(id);
    await auditLog(req.session.user, 'ks_article_delete', id, '删除文章').catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: '删除文章失败' });
  }
}));

// 发布 / 撤回（归属校验）
router.post('/articles/:id/publish', requireLogin, requireArticleAccess('publish'), asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const curRow = await knowledgeRepository.readArticleShareToken({ id });
    if (!curRow) return res.status(404).json({ error: '文章不存在' });
    const token = curRow.share_token || genToken();
    // 保留原有发布时间；撤回后再发布则使用当前时间；同事务通知关注者（去重）
    const pub = await commentService.publishArticle({ token, id });
    await auditLog(req.session.user, 'ks_article_publish', id, '发布文章').catch(() => {});
    res.json({ ok: true, share_token: token, revision: pub.revision || null, notified: pub.notified || 0 });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: '发布失败' });
  }
}));

router.post('/articles/:id/unpublish', requireLogin, requireArticleAccess('unpublish'), asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    // 撤回为草稿：同事务失效该文章的评论通知（重新发布不自动恢复）
    const unpub = await commentService.unpublishArticle(id);
    await auditLog(req.session.user, 'ks_article_unpublish', id, '撤回文章').catch(() => {});
    res.json({ ok: true, revision: unpub.revision || null });
  } catch (e) {
    res.status(500).json({ error: '撤回失败' });
  }
}));

// 阅读量 +1（P2-7：仅已发布文章，不存在返回 404）
router.post('/articles/:id/view', asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const statusRow = await knowledgeRepository.readArticleStatus({ id });
    if (!statusRow) return res.status(404).json({ error: '文章不存在' });
    if (statusRow.status !== 'published') return res.status(404).json({ error: '文章未发布' });
    await knowledgeRepository.incrementArticleView({ id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: '更新阅读量失败' });
  }
}));

// ---------- 评论（楼中楼嵌套） ----------
// 返回嵌套结构：一级评论（parent_id IS NULL）+ 其下 replies 数组
router.get('/articles/:id/comments', optionalLogin, asyncHandler(async (req, res) => {
  setAuthVaryCache(req, res);
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(404).json({ error: '文章不存在或未发布' });
    const article = await getRawArticle(id);
    if (!article) return res.status(404).json({ error: '文章不存在或未发布' });
    if (article.status !== 'published') {
      const username = req.authUser && req.authUser.username;
      if (!username) return res.status(404).json({ error: '文章不存在或未发布' });
      const access = await getUserKsInfo(req);
      if (!access.isAdmin && article.author_username !== username) {
        return res.status(404).json({ error: '文章不存在或未发布' });
      }
    }
    const r = { rows: await knowledgeRepository.listComments({ articleId: id }) };
    const username = req.authUser && req.authUser.username;
    const me = username ? await getUserKsInfo(req) : { isAdmin: false, username: null };
    const all = r.rows.map(c => ({
      ...c,
      can_delete: me.isAdmin || c.author_username === username,
    }));
    const buildTree = () => {
      const map = new Map();
      all.forEach(c => map.set(c.id, { ...c, replies: [] }));
      const roots = [];
      map.forEach(c => {
        if (c.parent_id && map.has(c.parent_id)) map.get(c.parent_id).replies.push(c);
        else roots.push(c);
      });
      return roots;
    };
    res.json(buildTree());
  } catch (e) {
    res.status(500).json({ error: '读取评论失败' });
  }
}));

// P1-6：评论限流——以登录用户名+文章为权威维度（不可伪造），Redis 优先、内存兜底
router.post('/articles/:id/comments', requireLogin,
  rateLimit({
    prefix: 'ks-comment', windowMs: 5 * 60 * 1000, max: 10,
    getKey: req => (req.session.user || 'anon') + ':' + req.params.id,
    message: '评论太频繁，请稍后再试',
  }),
  asyncHandler(async (req, res) => {
    // 正文与 @ 区间必须按同一份文本校验：trim 会移动偏移，所以只在没有 @ 时沿用旧的首尾裁剪。
    const rawContent = String(req.body.content == null ? '' : req.body.content);
    const hasMentions = Array.isArray(req.body.mentions) && req.body.mentions.length > 0;
    const content = hasMentions ? rawContent : rawContent.trim();
    if (!content.trim()) return res.status(400).json({ error: '评论内容不能为空' });
    if (content.length > LIMITS.comment) return res.status(400).json({ error: '评论内容过长' });
    try {
      // P0-3：作者由会话确定；昵称只作展示，不参与收件人判定
      const userRow = await knowledgeRepository.readUserNickname({ username: req.session.user });
      if (!userRow) return res.status(401).json({ error: '登录状态已失效' });
      const nickname = resolveCommentNickname(userRow.nickname, req.session.user);
      const result = await commentService.createComment({
        articleId: req.params.id,
        authorUsername: req.session.user,
        authorSubjectId: (req.authUser && req.authUser.subject_identity) || null,
        content: content,
        parentId: req.body.parent_id || null,
        mentions: req.body.mentions,
        clientRequestId: req.body.client_request_id || '',
        ipHash: hashIp(clientIp(req)),
        nickname: nickname,
      });
      const payload = Object.assign({}, result.comment);
      if (result.reused) payload.reused = true;
      res.json(payload);
    } catch (e) {
      if (e && e.status) {
        // code 让前端区分「同编号已处理」与「明确拒绝」，不改变 HTTP 状态与文案
        const body = { error: e.message };
        if (e.code) body.code = e.code;
        return res.status(e.status).json(body);
      }
      res.status(500).json({ error: '发表评论失败' });
    }
  }
));

// @ 候选：仅登录可见、限流、非空查询；只返回 active 账号的必要标识与显示名
router.get('/mention-candidates', requireLogin,
  rateLimit({
    prefix: 'ks-mention', windowMs: 60 * 1000, max: 30,
    getKey: req => req.session.user || req.ip || '',
    message: '搜索太频繁，请稍后再试',
  }),
  asyncHandler(async (req, res) => {
    try {
      res.json(await commentService.listMentionCandidates(req.query.q));
    } catch (e) {
      if (e && e.status) return res.status(e.status).json({ error: e.message });
      res.status(500).json({ error: '读取候选用户失败' });
    }
  })
);

// P0-3：删除评论——仅作者或管理员（失效通知与删除同事务，见 commentService.deleteComment）
router.delete('/comments/:id', requireLogin, asyncHandler(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const authorRow = await knowledgeRepository.readCommentAuthor({ id });
    if (!authorRow) return res.status(404).json({ error: '评论不存在' });
    // 删除他人评论属于内容审核动作
    if (!canDo(req, 'articles.moderate') && authorRow.author_username !== req.session.user) {
      return res.status(403).json({ error: '无权删除该评论' });
    }
    await commentService.deleteComment(id);
    res.json({ ok: true });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: '删除评论失败' });
  }
}));

// ---------- 链接导入与文件导入（2026-11-30 §9.3.1：按栏目校验写作权 + 按登录主体限频，抓取/缓冲前执行）----------
function importSubjectKey(req) {
  return (req.authUser && req.authUser.subject_identity) || (req.session && req.session.user) || clientIp(req);
}

function requireImportKind(source) {
  return function requireImportKindGuard(req, res, next) {
    const raw = source === 'query'
      ? (req.query && req.query.article_kind)
      : (req.body && req.body.article_kind);
    if (raw !== undefined && raw !== null && raw !== '' && ARTICLE_KINDS.indexOf(raw) < 0) {
      return res.status(400).json({ error: '导入目标栏目 article_kind 必须为 note 或 research' });
    }
    const kind = normalizeKind(raw);
    const perm = kindPermission(kind, 'write');
    if (!canDo(req, perm)) return deny(res, perm);
    req.importKind = kind;
    next();
  };
}

const importUrlLimiter = rateLimit({
  prefix: 'ks-import-url',
  windowMs: 60 * 1000,
  max: 10,
  getKey: importSubjectKey,
  message: '链接导入过于频繁，请稍后再试',
});

const importFileLimiter = rateLimit({
  prefix: 'ks-import-file',
  windowMs: 60 * 1000,
  max: 15,
  getKey: importSubjectKey,
  message: '文件导入过于频繁，请稍后再试',
});

// 优先使用 Jina AI Reader（GitHub: jina-ai/reader），可绕过语雀等反爬站点；
// 失败时回退到本地 fetch + Readability + Turndown。
router.post('/import-url', requireLogin, requireImportKind('body'), importUrlLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const url = String(req.body.url || '').trim();
    if (!url) return res.status(400).json({ error: '请提供文章链接' });
    if (url.length > LIMITS.importUrl) return res.status(400).json({ error: '链接过长' });
    // P1-4：SSRF 防护（异步 DNS 解析 + 公网地址校验）
    if (!await isSafeUrl(url)) return res.status(400).json({ error: '链接不合法或目标不可访问' });

    const isWeChat = isWeChatArticleUrl(url);
    let result = isWeChat ? await fetchWeChatArticle(url) : await fetchJinaReader(url);
    if (!result && isWeChat) {
      result = await fetchJinaReader(url);
    }
    if (!result || !result.content) {
      result = await fetchWithReadability(url);
    }
    if (!result || !result.content) {
      return res.status(422).json({ error: '无法提取正文，可能是登录页、纯图片页或目标网站禁止抓取' });
    }
    if ((result.content || '').length > LIMITS.markdown) {
      return res.status(413).json({ error: '抓取内容过大' });
    }
    await auditLog(req.session.user, 'ks_import_url', '-', '链接导入（' + req.importKind + '）：' + url).catch(() => {});
    res.json(Object.assign({}, result, { article_kind: req.importKind }));
  } catch (e) {
    res.status(500).json({ error: '链接抓取失败' });
  }
}));

// P1-4：SSRF 防护
// 仅允许 http/https；默认仅 80/443；拒绝内网/回环/链路本地/保留地址（含 IPv6 与 DNS 解析后的真实地址）
function isPublicIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => isNaN(n) || n < 0 || n > 255)) return false;
  if (p[0] === 0) return false;            // 0.0.0.0/8
  if (p[0] === 10) return false;           // 私网
  if (p[0] === 127) return false;          // 回环
  if (p[0] === 169 && p[1] === 254) return false; // 链路本地
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false; // 私网
  if (p[0] === 192 && p[1] === 168) return false; // 私网
  if (p[0] >= 224) return false;           // 多播/保留
  return true;
}
function isPublicIPv6(addr) {
  const a = addr.toLowerCase();
  if (a === '::1' || a === '::' || a === '0:0:0:0:0:0:0:1') return false;
  if (a.startsWith('fe80')) return false;   // 链路本地
  if (a.startsWith('fc') || a.startsWith('fd')) return false; // 唯一本地
  if (a.startsWith('::ffff:')) return isPublicIPv4(a.slice('::ffff:'.length)); // IPv4 映射
  return true;
}
async function resolveSafeTarget(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
  if (port !== 80 && port !== 443) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    const family = net.isIPv4(host) ? 4 : 6;
    const ok = family === 4 ? isPublicIPv4(host) : isPublicIPv6(host);
    return ok ? { url: u, hostname: host, address: host, family } : null;
  }
  // 域名：解析全部地址，任一非公网则拒绝，并返回一个将用于真实连接的固定地址。
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch (e) { return null; }
  if (!addrs.length) return null;
  for (const a of addrs) {
    const ok = a.family === 4 ? isPublicIPv4(a.address) : isPublicIPv6(a.address);
    if (!ok) return null;
  }
  return { url: u, hostname: host, address: addrs[0].address, family: addrs[0].family };
}

async function isSafeUrl(url) {
  return !!(await resolveSafeTarget(url));
}

function createPinnedDispatcher(target) {
  const { Agent } = require('undici');
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        if (String(hostname).toLowerCase() !== target.hostname) {
          return callback(new Error('目标主机在连接前发生变化'));
        }
        if (options && options.all) return callback(null, [{ address: target.address, family: target.family }]);
        return callback(null, target.address, target.family);
      },
    },
  });
}

// ---------- 文件导入（Word / Markdown / txt） ----------
const multer = require('multer');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
});

router.post('/import-file', requireLogin, requireImportKind('query'), importFileLimiter, upload.single('file'), asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    if (!req.file) return res.status(400).json({ error: '未收到文件' });
    const fname = req.file.originalname || '';
    const lower = fname.toLowerCase();
    const buf = req.file.buffer;
    if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: '文件过大' });
    let title = fname.replace(/\.[^.]+$/, '');
    let content = '';
    if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
      const decoded = decodeBufferWithChardet(buf);
      content = decoded.text;
      const titleMatch = content.match(/^#\s+(.+)$/m);
      if (titleMatch) title = titleMatch[1].trim();
    } else if (lower.endsWith('.docx')) {
      // P2-3：核对 MIME，拒绝伪装文件
      if (req.file.mimetype && !/wordprocessingml|officedocument|zip|octet-stream/.test(req.file.mimetype)) {
        return res.status(400).json({ error: '文件类型不支持' });
      }
      content = await safeParseDocx(buf, { timeoutMs: 15000 });
    } else {
      return res.status(400).json({ error: '仅支持 .md / .txt / .docx 文件' });
    }
    // P2-3：限制最终 Markdown 长度
    if (content.length > LIMITS.markdown) return res.status(413).json({ error: '文件内容过大' });
    await auditLog(req.session.user, 'ks_import_file', '-', '文件导入（' + req.importKind + '）：' + fname).catch(() => {});
    res.json({ title: title, content: content, article_kind: req.importKind });
  } catch (e) {
    res.status(500).json({ error: '文件解析失败' });
  }
}));

// ---------- 受控图片附件上传 / 外链转存 / 实时回源鉴权读取（§6.1–§6.2） ----------
const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: knowledgeAttachmentService.MAX_UPLOAD_BYTES, files: 1, fields: 4 },
}).single('file');

function attachmentUploadMiddleware(req, res, next) {
  attachmentUpload(req, res, function (err) {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '单张图片不能超过 5MB' });
    return res.status(400).json({ error: '图片上传内容无法解析' });
  });
}

const attachmentUploadLimiter = rateLimit({
  prefix: 'ks-att-upload',
  windowMs: 60 * 1000,
  max: 30,
  getKey: importSubjectKey,
  message: '图片上传过于频繁，请稍后再试',
});

const attachmentRemoteLimiter = rateLimit({
  prefix: 'ks-att-remote',
  windowMs: 60 * 1000,
  max: 20,
  getKey: importSubjectKey,
  message: '外链图片转存过于频繁，请稍后再试',
});

const videoResolveLimiter = rateLimit({
  prefix: 'ks-video-resolve',
  windowMs: 60 * 1000,
  max: 20,
  getKey: importSubjectKey,
  message: '视频链接解析过于频繁，请稍后再试',
});

router.post('/attachments', requireLogin, requireKsWrite, attachmentUploadLimiter, attachmentUploadMiddleware, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    if (!req.file || !req.file.buffer) return res.status(400).json({ error: '未收到图片文件' });
    const subjectId = req.authUser && req.authUser.subject_identity;
    if (!subjectId) return res.status(401).json({ error: '登录状态已失效' });
    const result = await knowledgeAttachmentService.storeImageBuffer({
      buffer: req.file.buffer,
      originalName: req.file.originalname || '',
      uploaderSubjectId: subjectId,
      uploaderUsername: req.session.user,
      sourceKind: 'upload',
    });
    res.status(result.reused ? 200 : 201).json(result);
  } catch (e) {
    if (e && e.status) {
      const body = { error: e.message };
      if (e.code) body.code = e.code;
      return res.status(e.status).json(body);
    }
    res.status(500).json({ error: '图片上传失败' });
  }
}));

router.post('/attachments/from-url', requireLogin, requireKsWrite, attachmentRemoteLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const url = String((req.body && req.body.url) || '').trim();
    if (!url) return res.status(400).json({ error: '缺少外链图片地址' });
    const subjectId = req.authUser && req.authUser.subject_identity;
    if (!subjectId) return res.status(401).json({ error: '登录状态已失效' });
    const sourceKind = req.body && req.body.source_kind === 'import_remote' ? 'import_remote' : 'paste_remote';
    const result = await knowledgeAttachmentService.storeRemoteImage({
      url,
      uploaderSubjectId: subjectId,
      uploaderUsername: req.session.user,
      sourceKind,
    }, {
      resolveSafeTarget,
      createPinnedDispatcher,
    });
    res.status(result.reused ? 200 : 201).json(result);
  } catch (e) {
    if (e && e.status) {
      const body = { error: e.message };
      if (e.code) body.code = e.code;
      return res.status(e.status).json(body);
    }
    res.status(500).json({ error: '外链图片转存失败' });
  }
}));

// 受控附件读取：严格先判实时可见性与主体权限，再处理 If-None-Match 304；撤回后同一浏览器复访立即 404
router.get('/attachments/:id', optionalLogin, asyncHandler(async (req, res) => {
  const viewerSubjectId = (req.authUser && req.authUser.subject_identity) || null;
  const canModerate = canDo(req, 'articles.moderate');
  try {
    const file = await knowledgeAttachmentService.readAttachmentForRequest({
      attachmentId: req.params.id,
      viewerSubjectId,
      canModerate,
    });
    res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
    res.setHeader('Vary', 'Cookie');
    res.setHeader('ETag', file.etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    const inm = String(req.headers['if-none-match'] || '').trim();
    if (inm && (inm === file.etag || inm === 'W/' + file.etag)) {
      return res.status(304).end();
    }
    res.setHeader('Content-Type', file.mimeType || 'image/webp');
    return res.sendFile(file.filePath);
  } catch (e) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie');
    const status = (e && e.status) || 404;
    return res.status(status).json({ error: (e && e.message) || '附件不存在或无权访问' });
  }
}));

// b23.tv 手机短链受控首跳解析（防 SSRF：仅允许 https://b23.tv/*，固定公网 IP，禁用重定向、零响应体下载）
router.post('/resolve-video-url', requireLogin, requireKsWrite, videoResolveLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const raw = String((req.body && req.body.url) || '').trim();
    if (!raw || raw.length > 512) return res.status(400).json({ error: '视频短链无效' });
    let u;
    try { u = new URL(raw); } catch (e) { return res.status(400).json({ error: '视频短链格式无效' }); }
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'b23.tv' || !/^\/[0-9A-Za-z_-]{4,32}$/.test(u.pathname)) {
      return res.status(400).json({ error: '仅支持解析 https://b23.tv/ 哔哩哔哩短链' });
    }
    const target = await resolveSafeTarget(u.toString());
    if (!target) return res.status(400).json({ error: '目标短链不可访问' });
    const pinnedDispatcher = createPinnedDispatcher(target);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const redir = await knowledgeSource.resolveRedirectLocation(u.toString(), {
        dispatcher: pinnedDispatcher,
        signal: ctrl.signal,
      });
      if (!redir.ok || !redir.location) {
        return res.status(422).json({ error: '无法解析该 B 站短链，请直接粘贴网页视频链接' });
      }
      let resolvedLocation;
      try { resolvedLocation = new URL(redir.location, 'https://www.bilibili.com').toString(); }
      catch (e) { return res.status(422).json({ error: '短链目标地址无效' }); }
      const parsed = mdMedia.parseVideoUrl(resolvedLocation, { embedOnly: true });
      if (!parsed || parsed.provider !== 'bilibili') {
        return res.status(400).json({ error: '短链未指向受支持的哔哩哔哩视频页' });
      }
      res.json(Object.assign({ ok: true }, parsed));
    } finally {
      clearTimeout(timer);
      await pinnedDispatcher.close().catch(() => {});
    }
  } catch (e) {
    res.status(500).json({ error: '视频短链解析失败' });
  }
}));

// ---------- 辅助函数 ----------

async function fetchJinaReader(url) {
  const jinaUrl = 'https://r.jina.ai/' + url;
  try {
    const r = await fetchWithProxy(jinaUrl, {
      maxBytes: MAX_IMPORT_BYTES,
      allowedTypes: ['text/plain', 'application/json', 'text/'],
      timeoutMs: IMPORT_TIMEOUT_MS,
      headers: { 'Accept': 'text/plain, */*' },
    });
    if (!r.ok) return null;
    const text = await r.text();
    return parseJinaOutput(text);
  } catch (e) {
    console.error('Jina Reader failed:', e.message);
    return null;
  }
}

// 统一请求走系统代理（Node 内置 fetch 不读 HTTP_PROXY，这里用 undici.request）
function getProxyDispatcher() {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!proxy) return null;
  try {
    const { ProxyAgent } = require('undici');
    return new ProxyAgent(proxy);
  } catch (e) {
    console.error('Proxy agent init failed:', e.message);
    return null;
  }
}

// P1-5：不打印完整代理地址/凭据；带响应大小与内容类型限制
async function fetchWithProxy(url, options = {}) {
  const undici = require('undici');
  let dispatcher = null;
  let pinnedDispatcher = null;
  const maxBytes = options.maxBytes || MAX_IMPORT_BYTES;
  const allowedTypes = options.allowedTypes || null;
  const timeoutMs = options.timeoutMs || IMPORT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    if (options.enforcePublicTarget) {
      const target = await resolveSafeTarget(url);
      if (!target) return { ok: false, status: 400, text: () => Promise.resolve('') };
      // 用户控制的目标不交给代理二次解析；连接固定到本次验证通过的公网 IP。
      pinnedDispatcher = createPinnedDispatcher(target);
      dispatcher = pinnedDispatcher;
    } else {
      dispatcher = getProxyDispatcher();
    }
    const { requestWithLimits } = require('../services/knowledgeSource');
    return await requestWithLimits(url, {
      dispatcher,
      signal: ctrl.signal,
      headers: options.headers,
      method: options.method,
      maxBytes,
      allowedTypes,
    });
  } catch (e) {
    return { ok: false, status: 0, statusText: 'fetch error', text: () => Promise.resolve(String((e && e.message) || '')) };
  } finally {
    clearTimeout(timer);
    if (pinnedDispatcher) await pinnedDispatcher.close().catch(() => {});
  }
}

function safeClose(body) {
  if (!body) return;
  try { if (body.getReader) body.getReader().cancel(); else if (body.destroy) body.destroy(); }
  catch (e) {}
}

function parseJinaOutput(text) {
  const lines = text.split(/\r?\n/);
  let title = '';
  let contentStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('Title:')) {
      title = line.slice(6).trim();
    } else if (line.startsWith('Markdown Content:')) {
      contentStart = i + 1;
      break;
    }
  }
  const content = contentStart >= 0 ? lines.slice(contentStart).join('\n').trim() : text.trim();
  if (!content && !title) return null;
  return { title, content };
}

function isWeChatArticleUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.hostname.toLowerCase() === 'mp.weixin.qq.com' && /^\/s(?:\/|$)/.test(url.pathname);
  } catch (e) {
    return false;
  }
}

function buildWeChatArticleUrl(rawUrl) {
  const url = new URL(rawUrl);
  url.searchParams.set('nwr_flag', '1');
  url.hash = '';
  return url.toString();
}

function parseWeChatArticleHtml(html, url) {
  const { JSDOM } = require('jsdom');
  const TurndownService = require('turndown');
  const dom = new JSDOM(html, { url });
  const document = dom.window.document;
  const article = document.querySelector('#js_content');
  if (!article) return null;
  article.querySelectorAll('script, style').forEach(node => node.remove());
  article.querySelectorAll('img[data-src]').forEach(img => {
    if (!img.getAttribute('src')) img.setAttribute('src', img.getAttribute('data-src'));
  });
  const titleNode = document.querySelector('#activity-name');
  const titleMeta = document.querySelector('meta[property="og:title"]');
  const title = String(
    (titleNode && titleNode.textContent) || (titleMeta && titleMeta.getAttribute('content')) || ''
  ).trim();
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  const content = turndown.turndown(article.innerHTML).trim();
  return content ? { title, content } : null;
}

async function fetchWeChatArticle(url) {
  try {
    const requestUrl = buildWeChatArticleUrl(url);
    const response = await fetchWithProxy(requestUrl, {
      maxBytes: MAX_IMPORT_BYTES,
      allowedTypes: ['text/html', 'application/xhtml+xml'],
      timeoutMs: IMPORT_TIMEOUT_MS,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 10; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/107.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.50 WeChat/arm64 NetType/WIFI Language/zh_CN',
        Referer: 'https://mp.weixin.qq.com/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    });
    if (!response.ok) {
      console.error('WeChat article fetch failed: HTTP ' + response.status);
      return null;
    }
    return parseWeChatArticleHtml(await response.text(), requestUrl);
  } catch (e) {
    console.error('WeChat article fetch failed:', e.message);
    return null;
  }
}

async function fetchWithReadability(url) {
  const { Readability } = require('@mozilla/readability');
  const { JSDOM } = require('jsdom');
  const TurndownService = require('turndown');
  try {
    const fr = await fetchWithProxy(url, {
      maxBytes: MAX_IMPORT_BYTES,
      allowedTypes: ['text/html', 'application/xhtml+xml', 'text/plain'],
      timeoutMs: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KnowledgeBot/1.0)' },
      enforcePublicTarget: true,
    });
    if (!fr.ok) throw new Error('HTTP ' + fr.status);
    const html = await fr.text();
    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document).parse();
    if (!reader || !reader.content) return null;
    const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
    const markdown = turndown.turndown(reader.content);
    return { title: reader.title || '', content: markdown };
  } catch (e) {
    return null;
  }
}

function decodeBufferWithChardet(buf) {
  const iconv = require('iconv-lite');
  const chardet = require('jschardet');
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { text: buf.slice(3).toString('utf8'), encoding: 'UTF-8' };
  }
  // 如果字节流本身是合法 UTF-8，优先按 UTF-8 解码（避免 chardet 误判为西欧编码导致乱码）
  if (isLegalUtf8(buf)) {
    const text = iconv.decode(buf, 'UTF-8');
    if (!text.includes('�')) return { text, encoding: 'UTF-8' };
  }
  const det = chardet.detect(buf);
  let encoding = (det && det.encoding ? det.encoding : 'UTF-8').toUpperCase();
  if (encoding === 'ASCII' || (det && det.confidence < 0.5)) encoding = 'UTF-8';
  // 中文编码别名统一
  if (encoding === 'GB2312' || encoding === 'GBK' || encoding === 'GB18030') encoding = 'GB18030';
  try {
    return { text: iconv.decode(buf, encoding), encoding };
  } catch (e) {
    return { text: buf.toString('utf8'), encoding: 'UTF-8' };
  }
}

function isLegalUtf8(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = router;
// 供自动化测试引用的内部工具（不改变 router 作为中间件的用法）
module.exports.isSafeUrl = isSafeUrl;
module.exports.LIMITS = LIMITS;
module.exports.deriveSummary = deriveSummary;
module.exports.validateImages = validateImages;
module.exports.resolveCommentNickname = resolveCommentNickname;
module.exports.isWeChatArticleUrl = isWeChatArticleUrl;
module.exports.buildWeChatArticleUrl = buildWeChatArticleUrl;
module.exports.parseWeChatArticleHtml = parseWeChatArticleHtml;
module.exports.fetchWeChatArticle = fetchWeChatArticle;
module.exports.resolveSafeTarget = resolveSafeTarget;
module.exports.createPinnedDispatcher = createPinnedDispatcher;

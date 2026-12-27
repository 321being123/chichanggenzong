// ========== 知识分享开放发文路由（/api/open/knowledge，独立 Bearer API 密钥鉴权，零 Cookie 依赖） ==========
'use strict';

const express = require('express');
const multer = require('multer');
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const {
  tokenSubjectKey,
  createOpenAuthIpLimiter,
  createRequireOpenApiToken,
  sendKnownError,
  setOpenApiHeaders,
} = require('../middleware/openApiAuth');
const openKnowledgeService = require('../application/openKnowledgeService');
const knowledgeAttachmentService = require('../application/knowledgeAttachmentService');
const { resolveSafeTarget, createPinnedDispatcher } = require('./knowledge');

const router = express.Router();

// 鉴权失败限流与严格 Bearer 鉴权（复用公共开放 API 中间件，禁止读取 req.session）
const openAuthIpLimiter = createOpenAuthIpLimiter('open-ks-auth', 60);
const requireOpenApiToken = createRequireOpenApiToken({ namespace: 'open-ks' });

router.use((_req, res, next) => {
  setOpenApiHeaders(res);
  return next();
});

const upsertLimiter = rateLimit({
  prefix: 'open-ks-upsert',
  windowMs: 60 * 1000,
  max: 10,
  getKey: tokenSubjectKey,
  message: '文章推送过于频繁，请稍后再试',
});

const attachmentUploadLimiter = rateLimit({
  prefix: 'open-ks-att-upload',
  windowMs: 60 * 1000,
  max: 30,
  getKey: tokenSubjectKey,
  message: '图片上传过于频繁，请稍后再试',
});

const attachmentRemoteLimiter = rateLimit({
  prefix: 'open-ks-att-remote',
  windowMs: 60 * 1000,
  max: 20,
  getKey: tokenSubjectKey,
  message: '外链图片转存过于频繁，请稍后再试',
});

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

router.use(openAuthIpLimiter, requireOpenApiToken);

// ---------- 推送 / 原地更新文章（幂等 Upsert） ----------
router.post('/articles/upsert', upsertLimiter, asyncHandler(async (req, res) => {
  try {
    const result = await openKnowledgeService.upsertExternalArticle({
      user: req.openAuthUser,
      token: req.apiToken,
      body: req.body,
    });
    return res.status(result.action === 'created' ? 201 : 200).json(result);
  } catch (e) {
    return sendKnownError(res, e, '推送文章失败');
  }
}));

// ---------- 上传本地图片为站内受控 WebP 附件 ----------
router.post('/attachments', attachmentUploadLimiter, (req, res, next) => {
  try {
    openKnowledgeService.assertCanUploadAttachment(req.openAuthUser, req.apiToken);
    return next();
  } catch (e) {
    return sendKnownError(res, e, '无权上传图片');
  }
}, attachmentUploadMiddleware, asyncHandler(async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) return res.status(400).json({ error: '未收到图片文件' });
    const result = await knowledgeAttachmentService.storeImageBuffer({
      buffer: req.file.buffer,
      originalName: req.file.originalname || '',
      uploaderSubjectId: req.openAuthUser.subject_identity,
      uploaderUsername: req.openAuthUser.username,
      sourceKind: 'upload',
    });
    return res.status(result.reused ? 200 : 201).json(result);
  } catch (e) {
    return sendKnownError(res, e, '图片上传失败');
  }
}));

// ---------- 转存外链图片（如语雀 CDN）为站内受控 WebP 附件 ----------
router.post('/attachments/from-url', attachmentRemoteLimiter, asyncHandler(async (req, res) => {
  try {
    openKnowledgeService.assertCanUploadAttachment(req.openAuthUser, req.apiToken);
    const url = String((req.body && req.body.url) || '').trim();
    if (!url) return res.status(400).json({ error: '缺少外链图片地址' });
    const result = await knowledgeAttachmentService.storeRemoteImage({
      url,
      uploaderSubjectId: req.openAuthUser.subject_identity,
      uploaderUsername: req.openAuthUser.username,
      sourceKind: 'import_remote',
    }, {
      resolveSafeTarget,
      createPinnedDispatcher,
    });
    return res.status(result.reused ? 200 : 201).json(result);
  } catch (e) {
    return sendKnownError(res, e, '外链图片转存失败');
  }
}));

// ---------- 只读预检：分类列表 ----------
router.get('/categories', asyncHandler(async (req, res) => {
  try {
    const items = await openKnowledgeService.listCategoriesForToken(req.openAuthUser);
    return res.json({ items });
  } catch (e) {
    return sendKnownError(res, e, '读取分类列表失败');
  }
}));

// ---------- 只读预检：证券身份核验 ----------
router.get('/securities/resolve', asyncHandler(async (req, res) => {
  try {
    const result = await openKnowledgeService.resolveSecurityQuery(req.query && req.query.q);
    return res.json(result);
  } catch (e) {
    return sendKnownError(res, e, '核验证券代码失败');
  }
}));

module.exports = router;

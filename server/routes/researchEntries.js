// 私人研究记录与投资复盘路由（Item 25）
// 全部接口强制登录、仅本人主体可读、响应头 private, no-store。
'use strict';

const express = require('express');
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const { requireLogin, setPrivateNoStore } = require('../middleware/auth');
const researchService = require('../application/researchEntryService');

const router = express.Router();

const writeLimiter = rateLimit({
  prefix: 'research-entry-write',
  windowMs: 5 * 60 * 1000,
  max: 120,
  getKey: req => (req.authUser && req.authUser.username) || req.ip || '',
  message: '保存过于频繁，请稍后再试',
});

function actorSubject(req) {
  return (req.authUser && req.authUser.subject_identity) || (req.session && req.session.subjectId) || null;
}

function sendError(res, err) {
  const status = err && err.status ? err.status : 500;
  if (status >= 500) {
    return res.status(500).json({ error: '服务器内部错误，请稍后重试' });
  }
  const body = { error: err.message || '请求失败' };
  if (err.code) body.code = err.code;
  if (err.currentRevision !== undefined) body.currentRevision = err.currentRevision;
  return res.status(status).json(body);
}

router.get('/entries', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await researchService.listEntries({
      subjectId: actorSubject(req),
      instrumentId: req.query.instrumentId,
      dueBefore: req.query.dueBefore,
      cursor: req.query.cursor,
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/entries', requireLogin, writeLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await researchService.createEntry({
      subjectId: actorSubject(req),
      body: req.body || {},
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/entries/:id', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await researchService.getEntryDetail({
      subjectId: actorSubject(req),
      username: (req.authUser && req.authUser.username) || (req.session && req.session.user) || null,
      entryId: req.params.id,
    });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/entries/:id', requireLogin, writeLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await researchService.updateEntry({
      subjectId: actorSubject(req),
      entryId: req.params.id,
      body: req.body || {},
    });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/entries/:id/reviews', requireLogin, writeLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const result = await researchService.addReview({
      subjectId: actorSubject(req),
      entryId: req.params.id,
      body: req.body || {},
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

module.exports = router;

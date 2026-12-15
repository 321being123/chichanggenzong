'use strict';

// 股市模拟沙盘路由（2026-11-30 权限二期 §9.3.1）
// 1) 教师接口统一要求 classroom.teach（独立前台能力，不再使用 ops.manage），场次操作按 owner_subject_id 隔离。
// 2) 教师预检/抽样/建场选项按主体限制并发，且严格只读（autoBackfill=false），缺数交由 A10 运维补数任务。
// 3) 保留 /:id/events 为学员通道（须场次成员资格），增设 /admin/:id/events 为教师通道（须 classroom.teach + 场次归属）。
// 4) 所有接口统一发送 Cache-Control: private, no-store。

const express = require('express');
const asyncHandler = require('../middleware/async');
const { requireLogin, requirePermission, setPrivateNoStore } = require('../middleware/auth');
const classroomService = require('../services/classroomService');
const precheckService = require('../services/classroomPrecheckService');
const sseHub = require('../services/classroomSseHub');
const repo = require('../repositories/classroomRepository');

const router = express.Router();

// 按登录主体限制预检/抽样/建场预览的并发计算，防止单账号打满计算资源
const MAX_SUBJECT_CONCURRENCY = 2;
const activeComputeBySubject = new Map();

function withSubjectComputeGuard(req, res, next) {
  const key = String((req.authUser && req.authUser.subject_identity) || (req.session && req.session.user) || 'anon');
  const current = activeComputeBySubject.get(key) || 0;
  if (current >= MAX_SUBJECT_CONCURRENCY) {
    return res.status(429).json({ error: '已有沙盘建场预检或抽样正在计算，请稍后再试' });
  }
  activeComputeBySubject.set(key, current + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const left = (activeComputeBySubject.get(key) || 1) - 1;
    if (left <= 0) activeComputeBySubject.delete(key);
    else activeComputeBySubject.set(key, left);
  };
  res.on('finish', release);
  res.on('close', release);
  next();
}

function resolveOrigin(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function handleServiceError(err, res, next) {
  if (err && err.status) {
    const body = { error: err.message };
    if (err.extra) Object.assign(body, err.extra);
    return res.status(err.status).json(body);
  }
  return next(err);
}

router.use((req, res, next) => {
  setPrivateNoStore(res);
  next();
});

// ---------- 教师端接口（requireLogin + classroom.teach + 场次负责主体隔离）----------

router.get('/admin/creation-options', requireLogin, requirePermission('classroom.teach'), withSubjectComputeGuard, asyncHandler(async (req, res, next) => {
  try {
    const startYear = req.query.startYear ? Number(req.query.startYear) : null;
    const out = await precheckService.readPublishedCreationOptions({ startYear });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/sample', requireLogin, requirePermission('classroom.teach'), withSubjectComputeGuard, asyncHandler(async (req, res, next) => {
  try {
    const { startYear = 2011, lockedGroups = [], targetGroupIndex = null, excludeComboKey = null, seed = null, expectedDataVersion = null } = req.body || {};
    const out = await precheckService.sampleRealClassroomSelection({
      startYear: Number(startYear),
      lockedGroups,
      targetGroupIndex,
      excludeComboKey,
      seed,
      publishedOnly: true,
      expectedDataVersion,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/preview', requireLogin, requirePermission('classroom.teach'), withSubjectComputeGuard, asyncHandler(async (req, res, next) => {
  try {
    const {
      title,
      mode = 'demo',
      blindMode = true,
      blindAliasSeed = null,
      startYear = 2011,
      industries = null,
      demoVariant = 'fixed',
      demoSeed = null,
    } = req.body || {};
    const out = await classroomService.createCreationPreview({
      adminUser: req.authUser,
      title,
      mode,
      blindMode,
      blindAliasSeed,
      startYear,
      industries,
      demoVariant,
      demoSeed,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.get('/admin/preview/:previewId', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    res.json(await classroomService.getCreationPreviewPlan({
      adminUser: req.authUser,
      previewId: req.params.previewId,
    }));
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/confirm', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const { previewId, confirmRequestId = null } = req.body || {};
    const out = await classroomService.confirmCreationPreview({
      adminUser: req.authUser,
      previewId,
      confirmRequestId,
      origin: resolveOrigin(req),
    });
    res.status(out.idempotentReplay ? 200 : 201).json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

// 教师端预检保持只读（autoBackfill 恒为 false），补数统一由 A10 运维任务触发
router.post('/admin/precheck', requireLogin, requirePermission('classroom.teach'), withSubjectComputeGuard, asyncHandler(async (req, res) => {
  const { industries, startYear = 2011, totalRounds = 15 } = req.body || {};
  const result = await precheckService.ensureRealClassroomDataAndPrecheck({
    industries,
    startYear: Number(startYear),
    totalRounds: Number(totalRounds),
    autoBackfill: false,
  });
  res.json(result);
}));

router.get('/admin/list', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res) => {
  const result = await repo.listClassroomsForAdmin({
    ownerSubjectId: req.authUser.subject_identity,
    page: req.query.page,
    pageSize: req.query.pageSize,
  });
  res.json(result);
}));

router.post('/admin/create', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const {
      title,
      mode = 'demo',
      blindMode = true,
      blindAliasSeed = null,
      startYear = 2011,
      industries = null,
      demoVariant = 'fixed',
      demoSeed = null,
      previewId = null,
      confirmRequestId = null,
    } = req.body || {};
    const out = await classroomService.createClassroom({
      adminUser: req.authUser,
      title,
      mode,
      blindMode,
      blindAliasSeed,
      startYear,
      industries,
      demoVariant,
      demoSeed,
      previewId,
      confirmRequestId,
      origin: resolveOrigin(req),
    });
    res.status(out.idempotentReplay ? 200 : 201).json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.get('/admin/:id/state', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.getTeacherState({
      classroomId: Number(req.params.id),
      origin: resolveOrigin(req),
      adminUser: req.authUser,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.get('/admin/:id/projector', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const roundNo = req.query.roundNo ? Number(req.query.roundNo) : null;
    const out = await classroomService.getProjectorState({
      classroomId: Number(req.params.id),
      roundNo,
      adminUser: req.authUser,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

// 教师 SSE 通道：必须具备 classroom.teach 且为当前负责主体
router.get('/admin/:id/events', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res) => {
  const classroomId = Number(req.params.id);
  const classroom = await repo.findClassroomById(classroomId);
  if (!classroom) return res.status(404).json({ error: '场次不存在' });
  const owner = String(classroom.owner_subject_id || classroom.created_by_subject_id || '');
  if (owner !== String(req.authUser.subject_identity || '')) {
    return res.status(403).json({ error: '无权订阅他人的教师课堂通道' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-cache, no-store, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const initPayload = JSON.stringify({
    classroomId,
    channel: 'teacher',
    roundNo: Number(classroom.current_round),
    stateVersion: Number(classroom.state_version),
    status: classroom.status,
  });
  res.write(`event: connected\ndata: ${initPayload}\n\n`);

  let heartbeat = null;
  const unsubscribe = sseHub.subscribe(classroomId, res, {
    channel: 'teacher',
    subjectId: req.authUser.subject_identity,
    username: req.authUser.username,
    sessionId: req.sessionID || '',
    sessionAuthVersion: req.authUser.auth_version,
    onRevoke: () => { if (heartbeat) clearInterval(heartbeat); },
  });
  heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(heartbeat);
      unsubscribe();
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}));

router.post('/admin/:id/rounds/:roundNo/open', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.openRound({
      classroomId: Number(req.params.id),
      roundNo: Number(req.params.roundNo),
      expectedStateVersion: req.body ? req.body.expectedStateVersion : undefined,
      adminUser: req.authUser,
    });
    res.json({ classroom: out });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/:id/rounds/:roundNo/lock', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.lockRound({
      classroomId: Number(req.params.id),
      roundNo: Number(req.params.roundNo),
      expectedStateVersion: req.body ? req.body.expectedStateVersion : undefined,
      adminUser: req.authUser,
    });
    res.json({ classroom: out });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/:id/rounds/:roundNo/unlock', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.unlockRound({
      classroomId: Number(req.params.id),
      roundNo: Number(req.params.roundNo),
      expectedStateVersion: req.body ? req.body.expectedStateVersion : undefined,
      adminUser: req.authUser,
    });
    res.json({ classroom: out });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/:id/rounds/:roundNo/reveal', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.revealRound({
      classroomId: Number(req.params.id),
      roundNo: Number(req.params.roundNo),
      expectedStateVersion: req.body ? req.body.expectedStateVersion : undefined,
      adminUser: req.authUser,
    });
    res.json({ classroom: out });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/:id/reveal-identity', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.revealIdentity({
      classroomId: Number(req.params.id),
      adminUser: req.authUser,
    });
    res.json({ classroom: out });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.patch('/admin/:id/members/:memberId/nickname', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const { displayNickname, isMasked } = req.body || {};
    const member = await classroomService.manageMemberNickname({
      classroomId: Number(req.params.id),
      memberId: Number(req.params.memberId),
      displayNickname,
      isMasked,
      adminUser: req.authUser,
    });
    res.json({ member });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/admin/:id/close', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.closeClassroom({
      classroomId: Number(req.params.id),
      adminUser: req.authUser,
    });
    res.json({ classroom: out });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.delete('/admin/:id', requireLogin, requirePermission('classroom.teach'), asyncHandler(async (req, res, next) => {
  try {
    const deleted = await classroomService.deleteClassroom({
      classroomId: Number(req.params.id),
      adminUser: req.authUser,
    });
    res.json({ ok: true, deleted });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

// ---------- 学员端接口（requireLogin + 场次成员校验）----------

router.get('/my', requireLogin, asyncHandler(async (req, res) => {
  const items = await classroomService.listMyClassrooms(req.authUser.subject_identity);
  res.json({ items });
}));

router.get('/by-code/:code', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const classroom = await classroomService.resolveByCode(req.params.code);
    res.json({ classroom });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/:id/join', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.joinClassroom({
      classroomId: Number(req.params.id),
      authUser: req.authUser,
      nickname: req.body && req.body.nickname,
    });
    require('../services/siteAnalytics').recordServerEvent('feature_result', {
      pageKey: 'classroom.play', featureKey: 'classroom', actionKey: 'classroom_join',
      resultStatus: 'success', module: 'classroom',
    }, { req, username: req.authUser.username, dedupeKey: `classroom-join:${req.authUser.username}:${req.params.id}` }).catch(() => {});
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.get('/:id/state', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.getStudentState({
      classroomId: Number(req.params.id),
      authUser: req.authUser,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.put('/:id/rounds/:roundNo/draft', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.saveDraft({
      classroomId: Number(req.params.id),
      roundNo: Number(req.params.roundNo),
      authUser: req.authUser,
      allocations: req.body && req.body.allocations,
      expectedVersion: req.body ? req.body.expectedVersion : 0,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.post('/:id/rounds/:roundNo/submit', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.submitAllocation({
      classroomId: Number(req.params.id),
      roundNo: Number(req.params.roundNo),
      authUser: req.authUser,
      allocations: req.body && req.body.allocations,
      clientRequestId: req.body && req.body.clientRequestId,
    });
    require('../services/siteAnalytics').recordServerEvent('feature_result', {
      pageKey: 'classroom.play', featureKey: 'classroom', actionKey: 'classroom_round_submit',
      resultStatus: 'success', module: 'classroom',
    }, { req, username: req.authUser.username, dedupeKey: `classroom-round:${req.authUser.username}:${req.params.id}:${req.params.roundNo}` }).catch(() => {});
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.get('/:id/history', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.getMemberHistory({
      classroomId: Number(req.params.id),
      authUser: req.authUser,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.get('/:id/report', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.getMemberReport({
      classroomId: Number(req.params.id),
      authUser: req.authUser,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

router.put('/:id/report/note', requireLogin, asyncHandler(async (req, res, next) => {
  try {
    const out = await classroomService.saveAfterClassNote({
      classroomId: Number(req.params.id),
      authUser: req.authUser,
      note: req.body && req.body.note,
    });
    res.json(out);
  } catch (err) {
    handleServiceError(err, res, next);
  }
}));

// 学员 SSE 通道：须场次成员资格；双身份账号的教师失权不中断本通道
router.get('/:id/events', requireLogin, asyncHandler(async (req, res) => {
  const classroomId = Number(req.params.id);
  const classroom = await repo.findClassroomById(classroomId);
  if (!classroom) return res.status(404).json({ error: '场次不存在' });
  const member = await repo.findMemberBySubject(classroomId, req.authUser.subject_identity);
  if (!member) return res.status(403).json({ error: '请先加入本场次后再订阅课堂事件' });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-cache, no-store, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const initPayload = JSON.stringify({
    classroomId,
    channel: 'student',
    roundNo: Number(classroom.current_round),
    stateVersion: Number(classroom.state_version),
    status: classroom.status,
  });
  res.write(`event: connected\ndata: ${initPayload}\n\n`);

  let heartbeat = null;
  const unsubscribe = sseHub.subscribe(classroomId, res, {
    channel: 'student',
    subjectId: req.authUser.subject_identity,
    username: req.authUser.username,
    sessionId: req.sessionID || '',
    sessionAuthVersion: req.authUser.auth_version,
    onRevoke: () => { if (heartbeat) clearInterval(heartbeat); },
  });
  heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(heartbeat);
      unsubscribe();
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}));

module.exports = router;

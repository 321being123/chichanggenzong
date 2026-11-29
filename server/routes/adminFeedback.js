// ========== 后台反馈管理接口（2026-10-23，2026-11-29 改为按动作权限） ==========
// 挂在 adminRouter 的员工/权限派发之后；本文件按每个接口的实际动作再校验，
// 不另开绕过权限派发的平行入口：查看用 feedback.read、处理用 feedback.handle、
// 分派用 feedback.assign、隐藏用 feedback.moderate、状态用 feedback.update_status、发布回写用 feedback.release。
const express = require('express');
const asyncHandler = require('../middleware/async');
const { requirePermission, requireAnyPermission } = require('../middleware/auth');
const { auditEvent } = require('../db');
const service = require('../services/feedbackService');
const release = require('../services/feedbackRelease');
const todoSvc = require('../services/feedbackTodo');
const { pool } = require('../db');
const txControl = require('../repositories/transactionControl');

// 待办类动作的统一事务外壳：认领、退回、标记已处理都在一个事务里完成
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const result = await fn(client);
    await txControl.commit(client);
    return result;
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

const router = express.Router();
router.use(requirePermission('feedback.read'));

function noStore(res) { res.setHeader('Cache-Control', 'private, no-store'); }

function audit(req, action, target, detail) {
  return auditEvent({
    actor: req.session && req.session.user, action: action, target: String(target || ''),
    result: 'success', requestId: req.id, detail: detail,
  }).catch(function () {});
}

// ===== 发布批次（必须先于 /:id 注册） =====
router.get('/releases', requirePermission('feedback.read'), asyncHandler(async function (req, res) {
  noStore(res);
  res.json(await release.listRuns(req.query));
}));

router.post('/releases', requirePermission('feedback.release'), asyncHandler(async function (req, res) {
  const body = req.body || {};
  const actor = service.actorFromRequest(req);
  const result = await release.prepareRun({
    deploymentId: body.deploymentId, releaseSha: body.releaseSha, appVersion: body.appVersion,
    baseDeployedSha: body.baseDeployedSha, owner: body.owner || (req.authUser && req.authUser.username),
  });
  await audit(req, 'feedback_release_prepare', result.runId, '准备发布核对清单');
  noStore(res);
  res.status(result.reused ? 200 : 201).json(result);
}));

router.get('/releases/:runId', requirePermission('feedback.read'), asyncHandler(async function (req, res) {
  noStore(res);
  res.json(await release.status(req.params.runId));
}));

router.get('/releases/:runId/items', requirePermission('feedback.read'), asyncHandler(async function (req, res) {
  noStore(res);
  res.json(await release.listItems(req.params.runId, req.query));
}));

// ===== 工作台待办（与铃铛未读数分开计算） =====
// 必须早于 /:id 注册，否则会被详情路由吃掉
router.get('/todo-count', requirePermission('feedback.read'), asyncHandler(async function (req, res) {
  noStore(res);
  res.json(await todoSvc.todoCount(service.actorFromRequest(req)));
}));

// 主管看积压：按负责人分组
router.get('/backlog', requirePermission('feedback.assign'), asyncHandler(async function (req, res) {
  noStore(res);
  res.json({ items: await todoSvc.backlog(service.actorFromRequest(req)) });
}));

// 领取：并发只成功一次；已被他人领取时返回当前负责人
router.post('/:id/claim', requirePermission('feedback.handle'), asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  const result = await withTx(function (client) { return todoSvc.claim(client, req.params.id, actor); });
  if (result.claimed) await audit(req, 'feedback_claim', req.params.id, '领取反馈');
  noStore(res);
  res.status(result.claimed ? 200 : 409).json(result);
}));

// 分派／改派：主管把反馈指定给有处理能力的账号；传空表示退回待领
router.post('/:id/assign', requirePermission('feedback.assign'), asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  const assignee = (req.body && req.body.assignee) || '';
  const result = await withTx(function (client) { return todoSvc.assignTo(client, req.params.id, assignee, actor); });
  await audit(req, 'feedback_assign', req.params.id, assignee ? '分派给 ' + assignee : '退回待领');
  noStore(res);
  res.json(result);
}));

// 退回待领：只调整队列与接收人
router.post('/:id/release', requirePermission('feedback.handle'), asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  const result = await withTx(function (client) { return todoSvc.releaseToQueue(client, req.params.id, actor); });
  await audit(req, 'feedback_release_queue', req.params.id, '退回待领');
  noStore(res);
  res.json(result);
}));

// 标记待办已处理：只改待办状态，不改反馈业务状态
router.post('/:id/todo-done', requirePermission('feedback.handle'), asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  // 带上界面所见的水位：处理期间有新留言时返回 409，不做半截处理
  const expectedWatermark = (req.body && req.body.expectedWatermark) != null ? req.body.expectedWatermark : null;
  const result = await withTx(function (client) {
    return todoSvc.completeTodo(client, req.params.id, actor, expectedWatermark);
  });
  await audit(req, 'feedback_todo_done', req.params.id, '标记待办已处理');
  noStore(res);
  res.json(result);
}));

// ===== 反馈列表与详情 =====
router.get('/', asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  noStore(res);
  res.json(await service.adminList(actor, req.query));
}));

router.get('/:id', asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  noStore(res);
  res.json(await service.adminDetail(req.params.id, actor));
}));

router.patch('/:id', requireAnyPermission(['feedback.handle', 'feedback.update_status', 'feedback.moderate', 'feedback.release']), asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  const body = req.body || {};
  const result = await service.adminUpdate(req.params.id, actor, body);
  await audit(req, 'feedback_update', req.params.id, '更新反馈处理信息');
  noStore(res);
  res.json(result);
}));

// ===== 回复隐藏/恢复 =====
router.patch('/:id/comments/:commentId', requirePermission('feedback.moderate'), asyncHandler(async function (req, res) {
  const actor = service.actorFromRequest(req);
  const body = req.body || {};
  const result = await service.moderateComment(req.params.id, req.params.commentId, actor, body.action, body.reason);
  await audit(req, 'feedback_comment_' + (body.action === 'hide' ? 'hide' : 'restore'), req.params.commentId,
    body.action === 'hide' ? '隐藏违规回复' : '恢复被隐藏回复');
  noStore(res);
  res.json(result);
}));

module.exports = router;

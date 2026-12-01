// ========== 后台用户与权限管理（/api/admin/access）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 4.1、9.1、9.3.1 节：
// 内置/自定义角色说明、自定义角色新建/复制/编辑/启停与影响预览、账号角色分配、
// 只读权限反查、授权操作记录、反馈收件设置、失管课堂接管。
// 准入：角色/成员/反查/授权记录/课堂接管要求 access.manage；收件设置允许 access.manage 或 feedback.manage_routing。
// 读取类接口返回配置版本，写入类接口必须带 expectedVersion，冲突返回 409 让前端刷新核对。
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requirePermission, requireAnyPermission, setPrivateNoStore } = require('../middleware/auth');
const accessControl = require('../services/accessControl');
const classroomService = require('../services/classroomService');
const membershipService = require('../services/membershipService');

function actorOf(req) {
  return (req.authUser && req.authUser.username) || (req.session && req.session.user) || '';
}

router.use(function (req, res, next) {
  setPrivateNoStore(res);
  next();
});

// ---------- 角色列表与权限目录 ----------
router.get('/roles', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const includeInactive = req.query.include_inactive !== '0';
  const roles = await accessControl.listRoles(null, { includeInactive: includeInactive });
  res.json({
    roles: roles,
    permissions: accessControl.PERMISSIONS,
    assignablePermissions: accessControl.assignablePermissionCodes(),
    ownerRole: accessControl.OWNER_ROLE,
  });
}));

// ---------- 创建自定义角色 ----------
router.post('/roles', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const created = await accessControl.createCustomRole({
    code: body.code,
    name: body.name,
    description: body.description,
    permissions: body.permissions,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.status(201).json({ role: created });
}));

// ---------- 复制内置或自定义角色为新自定义角色 ----------
router.post('/roles/:code/clone', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const created = await accessControl.cloneRole({
    sourceCode: req.params.code,
    code: body.code,
    name: body.name,
    description: body.description,
    permissions: body.permissions,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.status(201).json({ role: created });
}));

// ---------- 编辑或启停自定义角色前的影响预览 ----------
router.post('/roles/:code/preview', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const impact = await accessControl.previewRoleChange({
    code: req.params.code,
    permissions: body.permissions,
    isActive: body.isActive,
  });
  res.json(impact);
}));

// ---------- 编辑自定义角色（并发版本 + 预览摘要 + 标杆私有化 + 审计同事务）----------
router.put('/roles/:code', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await accessControl.updateCustomRole({
    code: req.params.code,
    name: body.name,
    description: body.description,
    permissions: body.permissions,
    expectedVersion: body.expectedVersion,
    expectedPreviewDigest: body.expectedPreviewDigest,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

// ---------- 停用或重新启用自定义角色（保留成员绑定；同事务处理标杆撤回与审计）----------
router.post('/roles/:code/toggle', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (typeof body.isActive !== 'boolean') {
    return res.status(400).json({ error: '缺少目标状态 isActive（布尔值）' });
  }
  const result = await accessControl.toggleCustomRole({
    code: req.params.code,
    isActive: body.isActive,
    expectedVersion: body.expectedVersion,
    expectedPreviewDigest: body.expectedPreviewDigest,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

// ---------- 成员列表（合并用户与权限界面使用）----------
router.get('/members', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const data = await accessControl.listMembers({
    search: req.query.search, limit: req.query.limit, offset: req.query.offset,
  });
  res.json(data);
}));

// 单个账号的角色、有效权限与来源角色（分配弹窗与账号详情用）
router.get('/members/:username', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const row = await accessControl.readMemberRoles(req.params.username);
  if (!row) return res.status(404).json({ error: '账号不存在' });
  res.json(row);
}));

// 分配角色：整体覆盖该账号的角色集合，带并发版本与可选角色版本/到期日校验
router.put('/members/:username/roles', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await accessControl.setMemberRoles({
    username: req.params.username,
    roleCodes: body.roleCodes,
    roleExpirations: body.roleExpirations,
    expectedVersion: body.expectedVersion,
    expectedRoleVersions: body.expectedRoleVersions,
    actor: actorOf(req),
    actorUser: req.authUser,
    requestId: req.id,
  });
  res.json(result);
}));

// ---------- 权限反查：某个动作由哪些角色与账号拥有（只读）----------
router.get('/reverse', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const permission = String(req.query.permission || '').trim();
  if (!permission) {
    const list = accessControl.permissionCodes();
    const out = {};
    for (const code of list) {
      const found = await accessControl.reverseLookup(code);
      out[code] = {
        feature: accessControl.PERMISSIONS[code].feature,
        scope: accessControl.PERMISSIONS[code].scope,
        label: accessControl.PERMISSIONS[code].label,
        roles: found.roles.map(function (r) { return r.name; }),
        memberCount: new Set(found.members.map(function (m) { return m.username; })).size,
      };
    }
    return res.json({ permission: null, summary: out });
  }
  res.json(await accessControl.reverseLookup(permission));
}));

// ---------- 授权记录（独立于全站操作审计）----------
router.get('/audit', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const list = await accessControl.listAccessAudit({
    limit: req.query.limit,
    actor: req.query.actor,
    target: req.query.target,
    action: req.query.action,
  });
  res.json({ list: list });
}));

// ---------- 失管模拟沙盘课堂列表与接管（仅站点所有者 access.manage）----------
router.get('/classrooms', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const result = await classroomService.listClassroomsForHandover({
    page: req.query.page,
    pageSize: req.query.pageSize,
  });
  res.json(result);
}));

router.post('/classrooms/:id/handover', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await classroomService.handoverClassroom({
    classroomId: Number(req.params.id),
    targetUsername: body.targetUsername,
    reason: body.reason,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

// ---------- 反馈收件设置（access.manage 或 feedback.manage_routing）----------
router.get('/routing', requireAnyPermission(['access.manage', 'feedback.manage_routing']), asyncHandler(async (req, res) => {
  const [setting, preview] = await Promise.all([
    accessControl.readRouting(),
    accessControl.previewRouting(),
  ]);
  res.json({ setting: setting, preview: preview });
}));

router.put('/routing', requireAnyPermission(['access.manage', 'feedback.manage_routing']), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await accessControl.saveRouting({
    recipients: body.recipients,
    includePrivate: body.includePrivate,
    expectedVersion: body.expectedVersion,
    actor: actorOf(req),
    requestId: req.id,
  });
  const preview = await accessControl.previewRouting();
  res.json({ setting: result, preview: preview });
}));

// ---------- 付费社群会员批次与登记核对（仅站点所有者 access.manage）----------
router.get('/membership/batches', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const list = await membershipService.listBatches();
  res.json({
    list: list,
    defaultRoleCode: membershipService.PAID_MEMBER_ROLE,
    defaultExpiresDate: membershipService.defaultNextJan31DateStr(),
  });
}));

router.post('/membership/batches', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const batch = await membershipService.createBatch({
    title: body.title,
    roleCode: body.roleCode,
    membershipExpiresDate: body.membershipExpiresDate || body.membershipExpiresAt,
    requireApproval: body.requireApproval,
    maxUses: body.maxUses,
    linkValidDays: body.linkValidDays,
    linkExpiresDate: body.linkExpiresDate || body.linkExpiresAt,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.status(201).json({ batch: batch });
}));

router.patch('/membership/batches/:id', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const batch = await membershipService.updateBatch({
    id: req.params.id,
    title: body.title,
    isActive: body.isActive,
    maxUses: body.maxUses,
    linkExpiresDate: body.linkExpiresDate || body.linkExpiresAt,
    expectedVersion: body.expectedVersion,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json({ batch: batch });
}));

router.get('/membership/batches/:id/qrcode', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const fallbackOrigin = (req.protocol || 'http') + '://' + req.get('host');
  const qr = await membershipService.generateBatchQrCode(req.params.id, fallbackOrigin);
  res.json(qr);
}));

router.get('/membership/claims', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const data = await membershipService.listClaims({
    batchId: req.query.batchId,
    status: req.query.status,
    search: req.query.search,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  res.json(data);
}));

router.post('/membership/claims/approve', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await membershipService.approveClaims({
    claimIds: body.claimIds,
    reviewNote: body.reviewNote,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

router.post('/membership/claims/:id/reject', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await membershipService.rejectClaim({
    claimId: req.params.id,
    reviewNote: body.reviewNote,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

router.post('/membership/claims/:id/revoke', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await membershipService.revokeClaim({
    claimId: req.params.id,
    reviewNote: body.reviewNote,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

router.get('/membership/claims/export', requirePermission('access.manage'), asyncHandler(async (req, res) => {
  const csv = await membershipService.exportApprovedClaimsCsv(req.query.batchId);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="paid-members-approved.csv"');
  res.send(csv);
}));

module.exports = router;

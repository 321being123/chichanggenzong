// ========== 后台权限管理（/api/admin/access）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 4.1 节：内置角色说明、账号角色分配、
// 只读权限反查、反馈收件设置。接口本身的准入由 admin.js 的路径派发统一要求 access.manage。
// 读取类接口返回配置版本，写入类接口必须带 expectedVersion，冲突返回 409 让前端刷新核对。
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const accessControl = require('../services/accessControl');

function actorOf(req) {
  return (req.authUser && req.authUser.username) || (req.session && req.session.user) || '';
}

// 角色与权限目录：后台「角色说明」页与成员分配的多选项都来自这里
router.get('/roles', asyncHandler(async (req, res) => {
  const roles = await accessControl.listRoles();
  res.json({
    roles: roles,
    permissions: accessControl.PERMISSIONS,
    ownerRole: accessControl.OWNER_ROLE,
  });
}));

// 成员列表：搜索账号，显示当前角色与配置版本
router.get('/members', asyncHandler(async (req, res) => {
  const data = await accessControl.listMembers({
    search: req.query.search, limit: req.query.limit, offset: req.query.offset,
  });
  res.json(data);
}));

// 单个账号的角色与有效权限（分配弹窗打开时读取最新版本）
router.get('/members/:username', asyncHandler(async (req, res) => {
  const row = await accessControl.readMemberRoles(req.params.username);
  if (!row) return res.status(404).json({ error: '账号不存在' });
  res.json(row);
}));

// 分配角色：整体覆盖该账号的角色集合，带并发版本校验
router.put('/members/:username/roles', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await accessControl.setMemberRoles({
    username: req.params.username,
    roleCodes: body.roleCodes,
    expectedVersion: body.expectedVersion,
    actor: actorOf(req),
    requestId: req.id,
  });
  res.json(result);
}));

// 权限反查：某个动作由哪些角色与账号拥有（只读）
router.get('/reverse', asyncHandler(async (req, res) => {
  const permission = String(req.query.permission || '').trim();
  if (!permission) {
    // 不传具体动作时返回全部动作的来源数量，便于一眼看出哪个动作没人能执行
    const list = accessControl.permissionCodes();
    const out = {};
    for (const code of list) {
      const found = await accessControl.reverseLookup(code);
      out[code] = {
        roles: found.roles.map(function (r) { return r.name; }),
        memberCount: new Set(found.members.map(function (m) { return m.username; })).size,
      };
    }
    return res.json({ permission: null, summary: out });
  }
  res.json(await accessControl.reverseLookup(permission));
}));

// 反馈收件设置：读取当前配置、配置版本与有效收件人数
router.get('/routing', asyncHandler(async (req, res) => {
  const [setting, preview] = await Promise.all([
    accessControl.readRouting(),
    accessControl.previewRouting(),
  ]);
  res.json({ setting: setting, preview: preview });
}));

// 保存收件设置：整体覆盖收件人清单，带并发版本校验
router.put('/routing', asyncHandler(async (req, res) => {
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

module.exports = router;

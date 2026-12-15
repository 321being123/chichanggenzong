// ========== 统一授权内核（首期 + 二期自定义角色、作用域、影响预览与撤权收敛，2026-11-30）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 3、6、9 节。
// 职责：权限目录与内置角色的唯一代码登记、前后台作用域判定、账号有效权限并集计算、
// 自定义角色新建/复制/编辑/启停与保存前影响预览、并发版本校验、标杆同事务私有化、
// 审计同事务提交、最后一任站点所有者保护与实时撤权回调。
// 裁决口径：只读显式角色关系（auth_member_roles → auth_roles → auth_role_permissions），
// role=admin 与 ADMIN_USERS 不参与动作判定；旧 permissions 字段仅供过渡期对照。
const crypto = require('crypto');
const { pool } = require('../db/connection');
const repo = require('../repositories/accessControlRepository');
const txControl = require('../repositories/transactionControl');
const notifStore = require('../db/notifications');

function createError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

// ---------- 权限目录（代码登记，唯一事实来源）----------
// scope: 'frontend'（前台能力，不触发管理后台入口）| 'admin'（后台能力，决定 staff 与后台准入）
// assignableToCustomRole: 是否允许放入自定义角色（所有者专属与旧过渡权限禁止）
const PERMISSIONS = {
  // ---- 前台能力（scope: 'frontend'）----
  'notes.write_own': {
    feature: '投资笔记', scope: 'frontend', assignableToCustomRole: true,
    label: '新建、导入、编辑和删除自己的投资笔记草稿，管理本人笔记分类与排序',
  },
  'notes.publish_own': {
    feature: '投资笔记', scope: 'frontend', assignableToCustomRole: true,
    label: '发布、修改、撤回或删除自己的已发布投资笔记',
  },
  'research.write_own': {
    feature: '研究讨论', scope: 'frontend', assignableToCustomRole: true,
    label: '写、导入、编辑或删除自己的研究草稿，并管理草稿的实体关联',
  },
  'research.publish_own': {
    feature: '研究讨论', scope: 'frontend', assignableToCustomRole: true,
    label: '发布、修改、撤回或删除自己的已发布研究文章',
  },
  'benchmark.view': {
    feature: '仓位对比', scope: 'frontend', assignableToCustomRole: true,
    label: '使用仓位对比、查看标杆列表与运行复制测算',
  },
  'benchmark.publish': {
    feature: '仓位对比', scope: 'frontend', assignableToCustomRole: true,
    label: '发布本人持仓为公开或半公开标杆',
  },
  'classroom.teach': {
    feature: '模拟沙盘', scope: 'frontend', assignableToCustomRole: true,
    label: '模拟沙盘教师端（建场、控场、公布结果与课堂投屏）',
  },
  'holdings_review.submit': {
    feature: '持仓分析', scope: 'frontend', assignableToCustomRole: true,
    label: '作为有效社群会员提交整体持仓分析申请（仅授权动作不自动成为社群会员）',
  },
  'course.access': {
    feature: '在线课程', scope: 'frontend', assignableToCustomRole: true,
    label: '访问在线课程前台栏目、学习课程与提交作业（灰度功能权限，授权后在前端显示）',
  },

  // ---- 持仓分析工作台（scope: 'admin'）----
  'holdings_review.handle': {
    feature: '持仓分析', scope: 'admin', assignableToCustomRole: true,
    label: '在工作台领取、查看匿名持仓快照、编写草稿并发布持仓分析报告',
  },
  'holdings_review.assign': {
    feature: '持仓分析', scope: 'admin', assignableToCustomRole: true,
    label: '查看持仓分析分派元数据、配置默认接单人及改派申请',
  },

  // ---- 在线课程与作业批改（scope: 'admin'）----
  'course.admin_all': {
    feature: '在线课程', scope: 'admin', assignableToCustomRole: false,
    label: '查看与管理全站所有课程，为任意课程指派或移除课程负责人与助教',
  },
  'course.manage': {
    feature: '在线课程', scope: 'admin', assignableToCustomRole: true,
    label: '在本人负责的课程范围内编排课程、章节、课时、白名单、本课助教及收件/互看开关（不含读取学生作业权限）',
  },
  'course.grade': {
    feature: '在线课程', scope: 'admin', assignableToCustomRole: true,
    label: '在本人被指派的课程范围内进入批改工作台、批改作业、追加评语勘误及隐藏单篇互看内容',
  },

  // ---- 内容审核与反馈（scope: 'admin'）----
  'articles.moderate': {
    feature: '内容审核', scope: 'admin', assignableToCustomRole: true,
    label: '在后台查看、下架或删除文章与评论，并记录原因',
  },
  'feedback.read': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '查看未分派和本人负责的反馈',
  },
  'feedback.read_private': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '查看私密反馈与其附件',
  },
  'feedback.handle': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '领取、退回、官方回复和标记待办已处理',
  },
  'feedback.assign': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '查看职责范围内全部反馈、分派和改派',
  },
  'feedback.moderate': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '隐藏或恢复反馈及评论',
  },
  'feedback.update_status': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '调整非发布类业务状态',
  },
  'feedback.manage_routing': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '配置待领反馈的收件人',
  },
  'feedback.release': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '把反馈标记为已实施并回写发布版本',
  },
  'feedback.verify': {
    feature: '反馈管理', scope: 'admin', assignableToCustomRole: true,
    label: '验收通过或打回修订已实施的反馈',
  },

  // ---- A01 用户管理（scope: 'admin'）----
  'users.read': {
    feature: '用户管理', scope: 'admin', assignableToCustomRole: true,
    label: '查询登录账号列表与基本信息',
  },
  'users.status': {
    feature: '用户管理', scope: 'admin', assignableToCustomRole: true,
    label: '启用或停用登录账号（含站点所有者保护）',
  },
  'users.reset_password': {
    feature: '用户管理', scope: 'admin', assignableToCustomRole: true,
    label: '为登录账号重置密码（含站点所有者保护）',
  },
  'users.delete': {
    feature: '用户管理', scope: 'admin', assignableToCustomRole: true,
    label: '删除登录账号及其持仓数据（含站点所有者保护）',
  },

  // ---- A06 概览、审计与网站数据看板（scope: 'admin'）----
  'system.overview_read': {
    feature: '监控与审计', scope: 'admin', assignableToCustomRole: true,
    label: '查看平台概览（全站汇总资产与账号统计）',
  },
  'audit.read': {
    feature: '监控与审计', scope: 'admin', assignableToCustomRole: true,
    label: '查看全站操作审计',
  },
  'analytics.read': {
    feature: '监控与审计', scope: 'admin', assignableToCustomRole: true,
    label: '查看网站数据看板（流量、行为、运行与数据健康）',
  },
  'analytics.journey_read': {
    feature: '监控与审计', scope: 'admin', assignableToCustomRole: false,
    label: '查看单个注册用户行为轨迹、用户名单与最近个人动态（仅站点所有者可用）',
  },

  // ---- A07 全局参数（scope: 'admin'）----
  'settings.read': {
    feature: '全局参数', scope: 'admin', assignableToCustomRole: true,
    label: '查看开放注册、邀请码与邮箱验证等全局参数',
  },
  'settings.write': {
    feature: '全局参数', scope: 'admin', assignableToCustomRole: true,
    label: '修改开放注册、邀请码、邮箱验证与首页公共周期配置',
  },

  // ---- A08 券商与休市日历（scope: 'admin'）----
  'brokers.read': {
    feature: '基础配置', scope: 'admin', assignableToCustomRole: true,
    label: '查看券商字典与休市日历',
  },
  'brokers.write': {
    feature: '基础配置', scope: 'admin', assignableToCustomRole: true,
    label: '维护券商字典与手工休市日历',
  },

  // ---- A09 大模型与外部接口凭据/策略/熔断（scope: 'admin'）----
  'integrations.read': {
    feature: '外部接口与大模型', scope: 'admin', assignableToCustomRole: true,
    label: '查看大模型与外部 API 掩码状态及策略',
  },
  'integrations.write': {
    feature: '外部接口与大模型', scope: 'admin', assignableToCustomRole: true,
    label: '测试、配置大模型与外部 API 凭据/主备切换/接口策略及人工解除熔断',
  },

  // ---- A10 定时任务、数据运维与告警（scope: 'admin'）----
  'jobs.read': {
    feature: '任务与数据运维', scope: 'admin', assignableToCustomRole: true,
    label: '查看定时任务槽位、执行记录与告警列表',
  },
  'jobs.run': {
    feature: '任务与数据运维', scope: 'admin', assignableToCustomRole: true,
    label: '人工运行、重试与验证任务槽位，刷新转债与发起选股作业/回测',
  },
  'jobs.backfill': {
    feature: '任务与数据运维', scope: 'admin', assignableToCustomRole: true,
    label: '执行补录、覆盖与历史补数（收盘补漏、日历纠错、转债重解析、利率导入、账户迁移、沙盘历史窗口补齐）',
  },
  'jobs.alerts': {
    feature: '任务与数据运维', scope: 'admin', assignableToCustomRole: true,
    label: '确认任务异常与告警、重发告警邮件及发送测试邮件',
  },

  // ---- A11 套利审核与同步（scope: 'admin'）----
  'arbitrage.read': {
    feature: '套利审核', scope: 'admin', assignableToCustomRole: true,
    label: '查看套利候选与案件详情',
  },
  'arbitrage.review': {
    feature: '套利审核', scope: 'admin', assignableToCustomRole: true,
    label: '审核与修订套利案件',
  },
  'arbitrage.sync': {
    feature: '套利审核', scope: 'admin', assignableToCustomRole: true,
    label: '触发套利公告重解析与手动同步',
  },

  // ---- 所有者专属与过渡期旧编码（不可放入自定义角色）----
  'access.manage': {
    feature: '用户与权限', scope: 'admin', assignableToCustomRole: false,
    label: '管理角色定义、成员分配、权限反查、授权记录与失管课堂接管',
  },
  'notifications.broadcast': {
    feature: '站内通知', scope: 'admin', assignableToCustomRole: false,
    label: '向全站用户群发站内通知（独立高权限门禁）',
  },
  'ops.manage': {
    feature: '系统管理（过渡兼容）', scope: 'admin', assignableToCustomRole: false,
    label: '过渡期旧运维能力兼容编码（已拆分的运维动作不再隐式放行）',
  },
  'users.manage': {
    feature: '系统管理（过渡兼容）', scope: 'admin', assignableToCustomRole: false,
    label: '过渡期旧用户管理兼容编码（已拆分为查询/启停/改密/删号）',
  },
};

const SYSTEM_ADMIN_PERMISSIONS = [
  'system.overview_read', 'audit.read', 'analytics.read',
  'users.read', 'users.status', 'users.reset_password', 'users.delete', 'users.manage',
  'settings.read', 'settings.write',
  'brokers.read', 'brokers.write',
  'integrations.read', 'integrations.write',
  'jobs.read', 'jobs.run', 'jobs.backfill', 'jobs.alerts',
  'arbitrage.read', 'arbitrage.review', 'arbitrage.sync',
  'holdings_review.handle', 'holdings_review.assign',
  'course.access', 'course.admin_all', 'course.manage', 'course.grade',
  'ops.manage', 'benchmark.publish', 'feedback.release', 'feedback.verify',
];

// ---------- 内置角色 ----------
const BUILTIN_ROLES = [
  {
    code: 'role.user', name: '普通用户',
    description: '沿用现有阅读、登录后评论、提交反馈与个人账户范围，不具备附加角色权限。',
    permissions: [],
  },
  {
    code: 'role.notes_author', name: '投资笔记作者',
    description: '可写作、导入、排序并自行发布自己的投资笔记（前台能力，不含后台入口）。',
    permissions: ['notes.write_own', 'notes.publish_own'],
  },
  {
    code: 'role.research_author', name: '研究作者',
    description: '可写作并自行发布关联标的或套利案例的研究讨论文章（前台能力，不含后台入口）。',
    permissions: ['research.write_own', 'research.publish_own'],
  },
  {
    code: 'role.classroom_teacher', name: '模拟沙盘教师',
    description: '可创建并控制本人负责的股市模拟沙盘课堂及课堂投屏（前台能力，不含后台入口）。',
    permissions: ['classroom.teach'],
  },
  {
    code: 'role.content_moderator', name: '内容审核员',
    description: '可在后台审核、下架或删除文章与评论，不含发布与站点概览。',
    permissions: ['articles.moderate'],
  },
  {
    code: 'role.feedback_agent', name: '反馈处理员',
    description: '可查看未分派及本人负责的反馈，领取、退回、官方回复并完成待办。私密反馈访问须另行授权。',
    permissions: ['feedback.read', 'feedback.handle'],
  },
  {
    code: 'role.feedback_supervisor', name: '反馈主管',
    description: '在反馈处理员之上增加分派、审核、业务状态、验收与收件策略管理。私密反馈与发布回写仍须显式授权。',
    permissions: ['feedback.read', 'feedback.handle', 'feedback.assign', 'feedback.moderate',
      'feedback.update_status', 'feedback.manage_routing', 'feedback.verify'],
  },
  {
    code: 'role.feedback_private', name: '私密反馈查看',
    description: '在反馈管理中查看私密反馈与其附件。属额外授权，需与反馈处理员或反馈主管角色叠加使用。',
    permissions: ['feedback.read_private'],
  },
  {
    code: 'role.course_teacher', name: '课程讲师',
    description: '可访问在线课程前台、创建并管理本人负责的在线课程/章节/课时与单课名单，并批改本人负责或被指派课程的学生作业。',
    permissions: ['course.access', 'course.manage', 'course.grade'],
  },
  {
    code: 'role.system_admin', name: '系统管理员',
    description: '管理已分配的后台运营、用户、数据运维、概览、审计、反馈验收与发布回写；不含授权管理、群发与沙盘授课。',
    permissions: SYSTEM_ADMIN_PERMISSIONS,
  },
  {
    code: 'role.site_owner', name: '站点所有者',
    description: '始终拥有用户与权限管理入口、群发权限、全局课程管理权、个人行为轨迹查看权和保护账号所需的权限；其余业务能力按需另授。',
    permissions: ['access.manage', 'notifications.broadcast', 'course.admin_all', 'analytics.journey_read'],
  },
];

const OWNER_ROLE = 'role.site_owner';
const BUILTIN_ROLE_CODES = BUILTIN_ROLES.map(function (r) { return r.code; });

// 旧能力键 → 新权限（过渡期对照与兼容映射）
// feedback.release 与 feedback.verify 属于独立细粒度权限，不映射到旧 content_manage，
// 防止仅持有 system_admin（含发布回写/验收权限）的账号被误判为具备内容审核能力。
const LEGACY_CAPABILITY_MAP = {
  knowledge_write: ['notes.write_own', 'notes.publish_own', 'research.write_own', 'research.publish_own'],
  content_manage: ['articles.moderate', 'feedback.read', 'feedback.handle', 'feedback.assign',
    'feedback.moderate', 'feedback.update_status', 'feedback.manage_routing'],
  ops_manage: ['ops.manage'],
  user_manage: ['users.manage', 'users.read', 'users.status', 'users.reset_password', 'users.delete'],
  benchmark_publish: ['benchmark.publish'],
};

function permissionCodes() { return Object.keys(PERMISSIONS); }
function isKnownPermission(code) { return Object.prototype.hasOwnProperty.call(PERMISSIONS, code); }
function isAssignablePermission(code) {
  return isKnownPermission(code) && PERMISSIONS[code].assignableToCustomRole === true;
}
function isAdminPermission(code) {
  return isKnownPermission(code) && PERMISSIONS[code].scope === 'admin';
}
function assignablePermissionCodes() {
  return permissionCodes().filter(isAssignablePermission);
}
function adminPermissionCodes() {
  return permissionCodes().filter(isAdminPermission);
}
function roleDefinition(code) {
  return BUILTIN_ROLES.find(function (r) { return r.code === code; }) || null;
}

// ---------- 实时撤权钩子（由 classroomSseHub 等长连接模块登记，避免循环依赖）----------
const revocationHooks = new Set();
function registerRevocationHook(hook) {
  if (hook && typeof hook === 'object') revocationHooks.add(hook);
  return function () { revocationHooks.delete(hook); };
}
function pausePushForSubjects(subjects) {
  if (!subjects || !subjects.length) return;
  revocationHooks.forEach(function (h) {
    try { if (typeof h.pause === 'function') h.pause(subjects); } catch (_) {}
  });
}
function resumePushForSubjects(subjects) {
  if (!subjects || !subjects.length) return;
  revocationHooks.forEach(function (h) {
    try { if (typeof h.resume === 'function') h.resume(subjects); } catch (_) {}
  });
}
function notifyAccessRevoked(events) {
  if (!events || !events.length) return;
  revocationHooks.forEach(function (h) {
    try { if (typeof h.onRevoked === 'function') h.onRevoked(events); } catch (_) {}
  });
}

// ---------- 内置角色同步（幂等；启动与测试前置调用）----------
async function syncBuiltinRoles(executor) {
  for (const role of BUILTIN_ROLES) {
    await repo.upsertBuiltinRole(executor, role);
    await repo.deleteRolePermissionsExcept(executor, role.code, role.permissions);
    for (const perm of role.permissions) {
      if (!isKnownPermission(perm)) continue;
      await repo.insertRolePermission(executor, role.code, perm);
    }
  }
}

// ---------- 账号有效权限（每请求算一次，同请求复用）----------
async function loadSubjectAccess(username, executor) {
  const row = await repo.selectSubjectAccess(username, executor);
  return {
    roles: row.roles || [],
    permissions: row.permissions || [],
    roleExpirations: (row.role_expirations && typeof row.role_expirations === 'object') ? row.role_expirations : {},
  };
}

async function attachAccess(user, executor) {
  if (!user) return null;
  const access = await loadSubjectAccess(user.username, executor);
  user.roles = access.roles;
  user.grantedPermissions = access.permissions;
  user.roleExpirations = access.roleExpirations;
  return user;
}

function permissionSet(actor) {
  const list = (actor && actor.grantedPermissions) || [];
  return new Set(list);
}

function hasPermission(actor, permission) {
  if (!actor) return false;
  if (!isKnownPermission(permission)) return false;
  const set = actor.grantedPermissions instanceof Set ? actor.grantedPermissions : permissionSet(actor);
  return set.has(permission);
}

function hasAnyPermission(actor, permissions) {
  return (permissions || []).some(function (p) { return hasPermission(actor, p); });
}

// 二期作用域：依据目录 scope === 'admin' 计算后台准入与 /api/me 的 staff 字段。
// 仅拥有前台能力（notes.*、research.*、benchmark.view、benchmark.publish、classroom.teach）的账号无管理后台入口。
function isStaffActor(actor) {
  if (!actor) return false;
  return permissionCodes().some(function (p) {
    return isAdminPermission(p) && hasPermission(actor, p);
  });
}

function isOwnerActor(actor) {
  if (!actor) return false;
  if (Array.isArray(actor.roles) && actor.roles.indexOf(OWNER_ROLE) >= 0) return true;
  return hasPermission(actor, 'access.manage');
}

// ---------- 严格审计（授权变更失败必须回滚）----------
async function auditStrict(client, evt) {
  await repo.insertAudit(client, evt || {});
}

// ---------- 角色与成员读取 ----------
async function listRoles(executor, opts) {
  return repo.selectRoles(executor, Object.assign({ includeInactive: true }, opts || {}));
}

async function readRole(code, executor) {
  return repo.selectRoleByCode(code, executor);
}

async function readMemberRoles(username, executor) {
  const row = await repo.selectMemberAccess(username, executor);
  if (!row) return null;
  // 按有效权限整理来源角色，供统一「用户与权限」详情页展示（已停用或已过期的角色不计入来源）
  const sourcesByPermission = {};
  (row.roleBindings || []).forEach(function (b) {
    if (!b.role_active || b.is_expired) return;
    (b.permissions || []).forEach(function (perm) {
      if (!sourcesByPermission[perm]) sourcesByPermission[perm] = [];
      sourcesByPermission[perm].push({
        roleCode: b.role_code,
        roleName: b.role_name,
        source: b.source,
        expiresAt: b.expires_at || null,
      });
    });
  });
  return Object.assign({}, row, { permissionSources: sourcesByPermission });
}

async function listMembers(opts, executor) {
  const o = opts || {};
  const limit = Math.min(parseInt(o.limit, 10) || 20, 100);
  const offset = Math.max(parseInt(o.offset, 10) || 0, 0);
  const search = o.search ? String(o.search).trim() : '';
  const total = await repo.countMembers(search, executor);
  const list = await repo.selectMembers({ search: search, limit: limit, offset: offset }, executor);
  return { total: total, list: list, limit: limit, offset: offset };
}

async function reverseLookup(permission, executor) {
  if (!isKnownPermission(permission)) throw createError(400, '未知的权限编码');
  const roles = await repo.selectRolesByPermission(permission, executor);
  const members = await repo.selectMembersByPermission(permission, executor);
  return { permission: permission, meta: PERMISSIONS[permission], roles: roles, members: members };
}

async function listAccessAudit(opts, executor) {
  return repo.selectAccessAuditLogs(opts, executor);
}

// ---------- 所有者保护与敏感目标校验 ----------
async function countActiveOwners(executor) {
  return repo.countActiveOwners(OWNER_ROLE, executor);
}

function ownerCandidates() {
  const list = String(process.env.ADMIN_USERS || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  const single = String(process.env.ADMIN_USERNAME || '').trim();
  if (single) list.push(single);
  return Array.from(new Set(list));
}

async function reportOwnerBootstrapCandidates() {
  const owners = await countActiveOwners();
  if (owners > 0) return { owners: owners, candidates: [] };
  const candidates = ownerCandidates();
  if (candidates.length) {
    console.warn('[access] 尚未绑定站点所有者。候选账号：' + candidates.join(', ')
      + '，须站点确认后执行 server/scripts/bootstrapAccessOwner.js 完成绑定（不会自动授权）');
  }
  return { owners: 0, candidates: candidates };
}

async function assertOwnerRemains(client, username, nextRoleCodes, nextStatus) {
  const currentRoles = await repo.selectMemberRoleCodes(username, client);
  if (currentRoles.indexOf(OWNER_ROLE) < 0) return;
  const keepsOwner = Array.isArray(nextRoleCodes)
    ? nextRoleCodes.indexOf(OWNER_ROLE) >= 0
    : currentRoles.indexOf(OWNER_ROLE) >= 0;
  const activeAfter = nextStatus ? nextStatus === 'active' : true;
  if (keepsOwner && activeAfter) return;
  const owners = await repo.countActiveOwners(OWNER_ROLE, client);
  if (owners <= 1) throw createError(409, '不能移除、停用或删除最后一个有效的站点所有者');
}

// A01 敏感目标账号保护：非站点所有者不得禁用、重置密码或删除站点所有者账号；禁用/删除还须保证至少留一位有效所有者。
async function assertTargetUserProtected(client, opts) {
  const o = opts || {};
  const targetRoles = await repo.selectMemberRoleCodes(o.targetUsername, client);
  const targetIsOwner = targetRoles.indexOf(OWNER_ROLE) >= 0;
  if (targetIsOwner && !isOwnerActor(o.actorUser)) {
    throw createError(403, '不能对站点所有者执行该操作', { denied: 'owner_protected' });
  }
  if (o.action === 'disable' || o.action === 'delete') {
    await assertOwnerRemains(client, o.targetUsername, null, 'disabled');
  }
}

// ---------- 自定义角色校验与多角色影响计算 ----------
function normalizeCustomRoleName(name) {
  const clean = String(name || '').trim();
  if (!clean || clean.length < 2 || clean.length > 40) {
    throw createError(400, '角色名称长度需在 2 至 40 个字符之间');
  }
  return clean;
}

function normalizeCustomRoleDescription(description) {
  return String(description == null ? '' : description).trim().slice(0, 200);
}

function validateCustomPermissions(rawList) {
  if (!Array.isArray(rawList)) throw createError(400, 'permissions 必须是权限编码数组');
  const unique = Array.from(new Set(rawList.map(function (c) { return String(c || '').trim(); }).filter(Boolean))).sort();
  for (const code of unique) {
    if (!isKnownPermission(code)) {
      throw createError(400, '包含未登记的权限编码：' + code);
    }
    if (!isAssignablePermission(code)) {
      throw createError(400, '权限「' + code + '」受保护，不可加入自定义角色');
    }
  }
  return unique;
}

function normalizeCustomRoleCode(rawCode) {
  if (rawCode == null || String(rawCode).trim() === '') {
    return 'custom.' + crypto.randomBytes(6).toString('hex');
  }
  const clean = String(rawCode).trim().toLowerCase();
  if (!/^custom\.[a-z0-9][a-z0-9_-]{1,48}$/.test(clean)) {
    throw createError(400, '自定义角色编码须符合 custom.<字母数字下划线连字符> 格式');
  }
  return clean;
}

function computeImpactFromRows(role, boundMembers, permRows, benchmarks, classrooms, nextIsActive, nextPermissions) {
  const nextPermSet = new Set(nextPermissions || []);
  const byUser = new Map();
  boundMembers.forEach(function (m) {
    byUser.set(m.username, {
      username: m.username,
      subjectId: m.subject_id,
      status: m.status,
      configVersion: m.config_version,
      beforePerms: new Set(),
      afterPerms: new Set(),
    });
  });

  // 汇总每个绑定成员在「变更前」和「变更后」跨越所有启用角色的权限并集
  permRows.forEach(function (row) {
    const entry = byUser.get(row.username);
    if (!entry) return;
    if (row.role_active && row.permission) {
      entry.beforePerms.add(row.permission);
    }
    if (row.role_code !== role.code && row.role_active && row.permission) {
      entry.afterPerms.add(row.permission);
    }
  });
  if (nextIsActive) {
    byUser.forEach(function (entry) {
      nextPermSet.forEach(function (p) { entry.afterPerms.add(p); });
    });
  }

  const affectedMembers = [];
  const lostPublishUsers = [];
  const lostTeachSubjects = [];

  byUser.forEach(function (entry) {
    const gained = [];
    const lost = [];
    entry.afterPerms.forEach(function (p) { if (!entry.beforePerms.has(p)) gained.push(p); });
    entry.beforePerms.forEach(function (p) { if (!entry.afterPerms.has(p)) lost.push(p); });
    gained.sort();
    lost.sort();
    if (gained.length || lost.length) {
      affectedMembers.push({
        username: entry.username,
        subjectId: entry.subjectId,
        status: entry.status,
        configVersion: entry.configVersion,
        gained: gained,
        lost: lost,
      });
    }
    if (entry.beforePerms.has('benchmark.publish') && !entry.afterPerms.has('benchmark.publish')) {
      lostPublishUsers.push(entry.username);
    }
    if (entry.beforePerms.has('classroom.teach') && !entry.afterPerms.has('classroom.teach')) {
      lostTeachSubjects.push({ username: entry.username, subjectId: entry.subjectId });
    }
  });

  const lostPublishSet = new Set(lostPublishUsers);
  const affectedBenchmarks = (benchmarks || []).filter(function (b) { return lostPublishSet.has(b.username); });
  const lostTeachSubjectSet = new Set(lostTeachSubjects.map(function (s) { return s.subjectId; }));
  const affectedClassrooms = (classrooms || []).filter(function (c) { return lostTeachSubjectSet.has(c.owner_subject_id); });

  const digestSource = JSON.stringify({
    code: role.code,
    roleConfigVersion: String(role.config_version),
    nextIsActive: Boolean(nextIsActive),
    nextPermissions: Array.from(nextPermSet).sort(),
    members: boundMembers.map(function (m) { return [m.username, String(m.config_version), m.status]; }),
    diffs: affectedMembers.map(function (m) { return [m.username, m.gained, m.lost]; }),
    benchmarks: affectedBenchmarks.map(function (b) { return [b.id, b.username, b.position_visibility]; }),
  });
  const previewDigest = crypto.createHash('sha256').update(digestSource).digest('hex');

  return {
    roleCode: role.code,
    roleName: role.name,
    roleConfigVersion: String(role.config_version),
    currentIsActive: Boolean(role.is_active),
    nextIsActive: Boolean(nextIsActive),
    nextPermissions: Array.from(nextPermSet).sort(),
    boundMemberCount: boundMembers.length,
    affectedMembers: affectedMembers,
    lostPublishUsers: lostPublishUsers,
    lostTeachSubjects: lostTeachSubjects,
    affectedBenchmarks: affectedBenchmarks,
    affectedClassrooms: affectedClassrooms,
    previewDigest: previewDigest,
  };
}

// ---------- 创建与复制自定义角色 ----------
async function createCustomRole(params) {
  const p = params || {};
  const name = normalizeCustomRoleName(p.name);
  const description = normalizeCustomRoleDescription(p.description);
  const permissions = validateCustomPermissions(p.permissions || []);
  const code = normalizeCustomRoleCode(p.code);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const dupCode = await repo.selectRoleByCode(code, client);
    if (dupCode) throw createError(409, '角色编码已存在：' + code);
    const dupName = await repo.selectRoleByName(name, '', client);
    if (dupName) throw createError(409, '已存在同名角色：' + name);

    const created = await repo.insertCustomRole(client, {
      code: code, name: name, description: description, actor: p.actor || '',
    });
    for (const perm of permissions) {
      await repo.insertRolePermission(client, code, perm);
    }
    await auditStrict(client, {
      actor: p.actor || '', action: 'access_role_create', target: code,
      requestId: p.requestId, detail: '创建自定义角色：' + name,
      metadata: { code: code, name: name, description: description, permissions: permissions },
    });
    await txControl.commit(client);
    return Object.assign({}, created, { permissions: permissions });
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function cloneRole(params) {
  const p = params || {};
  const sourceCode = String(p.sourceCode || '').trim();
  if (!sourceCode) throw createError(400, '缺少来源角色编码');
  const source = await repo.selectRoleByCode(sourceCode);
  if (!source) throw createError(404, '来源角色不存在');

  const sourceAssignable = (source.permissions || []).filter(isAssignablePermission);
  const excludedProtected = (source.permissions || []).filter(function (c) { return !isAssignablePermission(c); });
  const nextPermissions = Array.isArray(p.permissions)
    ? validateCustomPermissions(p.permissions)
    : sourceAssignable;
  const name = normalizeCustomRoleName(p.name || (source.name + '（副本）'));
  const description = normalizeCustomRoleDescription(
    p.description !== undefined ? p.description : source.description
  );
  const created = await createCustomRole({
    code: p.code,
    name: name,
    description: description,
    permissions: nextPermissions,
    actor: p.actor,
    requestId: p.requestId,
  });
  return Object.assign({}, created, {
    clonedFrom: sourceCode,
    excludedProtectedPermissions: excludedProtected,
  });
}

// ---------- 保存或启停自定义角色前的影响预览 ----------
async function previewRoleChange(params) {
  const p = params || {};
  const code = String(p.code || '').trim();
  const role = await repo.selectRoleByCode(code);
  if (!role) throw createError(404, '角色不存在');
  if (role.kind !== 'custom') throw createError(400, '内置角色不可修改或停用，请复制为自定义角色');

  const nextIsActive = p.isActive === undefined ? Boolean(role.is_active) : Boolean(p.isActive);
  const nextPermissions = p.permissions === undefined
    ? (role.permissions || []).slice().sort()
    : validateCustomPermissions(p.permissions);

  const boundMembers = await repo.selectRoleBoundMembers(code);
  const usernames = boundMembers.map(function (m) { return m.username; });
  const subjectIds = boundMembers.map(function (m) { return m.subject_id; });
  const [permRows, benchmarks, classrooms] = await Promise.all([
    repo.selectEffectivePermissionRowsForUsers(usernames),
    repo.selectPublicBenchmarksByUsernames(usernames),
    repo.selectOwnedClassroomsBySubjects(subjectIds),
  ]);
  return computeImpactFromRows(role, boundMembers, permRows, benchmarks, classrooms, nextIsActive, nextPermissions);
}

// ---------- 编辑或启停自定义角色（版本 + 预览摘要 + 标杆私有化 + 严格审计同事务 + SSE 撤权）----------
async function applyCustomRoleMutation(params) {
  const p = params || {};
  const code = String(p.code || '').trim();
  if (!code) throw createError(400, '缺少角色编码');
  const expectedVersion = p.expectedVersion == null ? null : String(p.expectedVersion);
  if (!expectedVersion) throw createError(400, '缺少角色并发版本 expectedVersion');
  const expectedPreviewDigest = p.expectedPreviewDigest ? String(p.expectedPreviewDigest).trim() : null;

  const isToggle = p.mode === 'toggle';
  const nextName = isToggle ? null : normalizeCustomRoleName(p.name);
  const nextDescription = isToggle ? null : normalizeCustomRoleDescription(p.description);
  const nextPermissionsInput = isToggle ? null : validateCustomPermissions(p.permissions || []);

  let pausedSubjects = [];
  let revokeEvents = [];
  let response = null;

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const lockedRole = await repo.lockRoleRow(client, code);
    if (!lockedRole) throw createError(404, '角色不存在');
    if (lockedRole.kind !== 'custom') throw createError(400, '内置角色不可修改或停用');
    if (lockedRole.config_version !== expectedVersion) {
      throw createError(409, '角色配置已被其他操作修改，请刷新并重新预览后再保存', { code: 'ROLE_VERSION_CONFLICT' });
    }
    if (!isToggle && nextName) {
      const dupName = await repo.selectRoleByName(nextName, code, client);
      if (dupName) throw createError(409, '已存在同名角色：' + nextName);
    }

    const currentRoleFull = await repo.selectRoleByCode(code, client);
    const beforePerms = (currentRoleFull && currentRoleFull.permissions ? currentRoleFull.permissions : []).slice().sort();
    const nextIsActive = isToggle ? Boolean(p.isActive) : Boolean(lockedRole.is_active);
    const nextPermissions = isToggle ? beforePerms : nextPermissionsInput;

    const boundMembers = await repo.selectRoleBoundMembers(code, client);
    const usernames = boundMembers.map(function (m) { return m.username; });
    const lockedUsers = await repo.lockUsersByUsernames(client, usernames);
    const subjectIds = lockedUsers.map(function (u) { return u.subject_id; });

    const permRows = await repo.selectEffectivePermissionRowsForUsers(usernames, client);
    const benchmarks = await repo.selectPublicBenchmarksByUsernames(usernames, client);
    const classrooms = await repo.selectOwnedClassroomsBySubjects(subjectIds, client);

    const impact = computeImpactFromRows(
      lockedRole, lockedUsers, permRows, benchmarks, classrooms, nextIsActive, nextPermissions
    );
    if (expectedPreviewDigest && impact.previewDigest !== expectedPreviewDigest) {
      throw createError(409, '授权影响范围已发生变化，预览结果已过期，请重新预览确认', {
        code: 'PREVIEW_STALE',
        preview: impact,
      });
    }

    // 暂停受影响主体的教师 SSE 推送，避免授权变更越过提交边界
    if (impact.lostTeachSubjects.length) {
      pausedSubjects = impact.lostTeachSubjects.map(function (s) { return s.subjectId; });
      pausePushForSubjects(pausedSubjects);
    }

    let updatedRole;
    if (isToggle) {
      updatedRole = await repo.setCustomRoleActive(client, {
        code: code, isActive: nextIsActive, actor: p.actor || '',
      });
    } else {
      updatedRole = await repo.updateCustomRole(client, {
        code: code, name: nextName, description: nextDescription, actor: p.actor || '',
      });
      await repo.deleteRolePermissionsExcept(client, code, nextPermissions);
      for (const perm of nextPermissions) {
        await repo.insertRolePermission(client, code, perm);
      }
    }

    if (usernames.length) {
      await repo.bumpAccessVersionForUsers(client, usernames);
      const lostCourseGradeSubjects = (impact.affectedMembers || [])
        .filter(function (m) {
          return Array.isArray(m.lostPermissions) && m.lostPermissions.indexOf('course.grade') >= 0 && m.subjectId;
        })
        .map(function (m) { return m.subjectId; });
      if (lostCourseGradeSubjects.length) {
        await notifStore.invalidateCourseWorkbenchForStaff(client, {
          subjectIds: lostCourseGradeSubjects,
          reason: isToggle ? 'role_disabled' : 'course_grade_revoked',
        });
      }
    }

    let privatizedBenchmarks = [];
    if (impact.lostPublishUsers.length) {
      privatizedBenchmarks = await repo.privatizeBenchmarksByUsernames(client, impact.lostPublishUsers);
      if (privatizedBenchmarks.length) {
        await auditStrict(client, {
          actor: p.actor || '', action: 'benchmark_privatize', target: code,
          requestId: p.requestId,
          detail: '因角色变更撤回 ' + privatizedBenchmarks.length + ' 个公开持仓标杆',
          metadata: {
            reason: isToggle ? 'role_toggle' : 'role_update',
            roleCode: code,
            accounts: privatizedBenchmarks.map(function (b) { return { id: b.id, username: b.username, accountName: b.account_name }; }),
          },
        });
      }
    }

    await auditStrict(client, {
      actor: p.actor || '',
      action: isToggle ? 'access_role_toggle' : 'access_role_update',
      target: code,
      requestId: p.requestId,
      detail: isToggle
        ? (nextIsActive ? '重新启用自定义角色：' : '停用自定义角色：') + lockedRole.name
        : '更新自定义角色：' + nextName,
      metadata: {
        before: {
          name: lockedRole.name, description: lockedRole.description,
          isActive: Boolean(lockedRole.is_active), permissions: beforePerms,
        },
        after: {
          name: updatedRole.name, description: updatedRole.description,
          isActive: Boolean(updatedRole.is_active), permissions: nextPermissions,
        },
        affectedMemberCount: impact.affectedMembers.length,
        privatizedBenchmarkCount: privatizedBenchmarks.length,
      },
    });

    await txControl.commit(client);
    revokeEvents = impact.lostTeachSubjects.map(function (s) {
      return {
        subjectId: s.subjectId,
        username: s.username,
        permission: 'classroom.teach',
        reason: isToggle ? 'role_disabled' : 'role_permission_removed',
      };
    });
    response = {
      role: Object.assign({}, updatedRole, { permissions: nextPermissions }),
      impact: impact,
      privatizedBenchmarks: privatizedBenchmarks,
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    if (pausedSubjects.length) resumePushForSubjects(pausedSubjects);
    throw e;
  } finally {
    client.release();
  }

  if (revokeEvents.length) {
    notifyAccessRevoked(revokeEvents);
    resumePushForSubjects(pausedSubjects);
  }
  return response;
}

async function updateCustomRole(params) {
  return applyCustomRoleMutation(Object.assign({}, params, { mode: 'update' }));
}

async function toggleCustomRole(params) {
  return applyCustomRoleMutation(Object.assign({}, params, { mode: 'toggle' }));
}

// ---------- 成员角色分配（支持内置+自定义角色、版本校验、保留登录态、标杆撤回与 SSE 撤权）----------
async function setMemberRoles(params) {
  const p = params || {};
  const username = String(p.username || '').trim();
  if (!username) throw createError(400, '缺少账号');
  const roleCodes = Array.isArray(p.roleCodes)
    ? Array.from(new Set(p.roleCodes.map(String).map(function (s) { return s.trim(); }).filter(Boolean))).sort()
    : [];
  const expectedVersion = p.expectedVersion == null ? null : String(p.expectedVersion);
  if (!expectedVersion) throw createError(400, '缺少并发版本 expectedVersion');
  const expectedRoleVersions = (p.expectedRoleVersions && typeof p.expectedRoleVersions === 'object')
    ? p.expectedRoleVersions : null;

  let pausedSubjects = [];
  let revokeEvents = [];
  let response = null;

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const user = await repo.lockUserRow(client, username);
    if (!user) throw createError(404, '账号不存在');
    if (user.config_version !== expectedVersion) {
      throw createError(409, '授权配置已被其他操作修改，请刷新后重新核对');
    }

    // 校验所有提交角色均存在且已启用，并核对可选的角色配置版本
    if (roleCodes.length) {
      const foundRoles = await repo.selectRolesByCodes(roleCodes, client);
      const roleMap = new Map();
      foundRoles.forEach(function (r) { roleMap.set(r.code, r); });
      for (const code of roleCodes) {
        const meta = roleMap.get(code);
        if (!meta) throw createError(400, '未知的角色编码：' + code);
        if (!meta.is_active) throw createError(409, '角色「' + meta.name + '」已停用，不可新分配');
        if (expectedRoleVersions && expectedRoleVersions[code] !== undefined
            && String(expectedRoleVersions[code]) !== String(meta.config_version)) {
          throw createError(409, '角色「' + meta.name + '」的定义已更新，请刷新核对后再分配');
        }
      }
    }

    const before = (await repo.selectRoleCodesBySubject(client, username, user.subject_id)).sort();
    const next = roleCodes.slice().sort();

    // 仅站点所有者或首次引导可分配/回收站点所有者角色
    const ownerChanged = (before.indexOf(OWNER_ROLE) >= 0) !== (next.indexOf(OWNER_ROLE) >= 0);
    if (ownerChanged && p.source !== 'bootstrap' && p.actorUser && !isOwnerActor(p.actorUser)) {
      throw createError(403, '只有现有站点所有者可以分配或回收站点所有者角色');
    }

    await assertOwnerRemains(client, username, next, null);

    // 计算变更前有效权限（用于判断是否失去最后一个 benchmark.publish 或 classroom.teach）
    const beforeAccess = await repo.selectSubjectAccess(username, client);
    const beforePerms = new Set(beforeAccess.permissions || []);

    const removed = before.filter(function (c) { return next.indexOf(c) < 0; });
    const added = next.filter(function (c) { return before.indexOf(c) < 0; });
    const roleExpirations = p.roleExpirations && typeof p.roleExpirations === 'object' ? p.roleExpirations : null;

    if (roleExpirations) {
      if (Object.prototype.hasOwnProperty.call(roleExpirations, OWNER_ROLE) && roleExpirations[OWNER_ROLE]) {
        throw createError(400, '站点所有者角色不允许设置到期时间');
      }
    }

    function normalizeOptionalExpiresAt(raw) {
      if (raw === null || raw === '') return null;
      const str = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str + 'T23:59:59.999+08:00';
      const parsed = new Date(str);
      if (Number.isNaN(parsed.getTime())) throw createError(400, '角色到期时间格式不合法：' + str);
      return parsed.toISOString();
    }

    for (const code of removed) {
      await repo.deleteMemberRole(client, username, user.subject_id, code);
    }
    const source = p.source === 'bootstrap' ? 'bootstrap' : 'manual';
    for (const code of added) {
      const exp = roleExpirations && Object.prototype.hasOwnProperty.call(roleExpirations, code)
        ? normalizeOptionalExpiresAt(roleExpirations[code])
        : null;
      await repo.insertMemberRole(client, {
        username: username, subjectId: user.subject_id, roleCode: code,
        source: source, grantedBy: p.actor || '', expiresAt: exp,
      });
    }
    if (roleExpirations) {
      for (const code of next) {
        if (added.indexOf(code) >= 0) continue;
        if (!Object.prototype.hasOwnProperty.call(roleExpirations, code)) continue;
        const exp = normalizeOptionalExpiresAt(roleExpirations[code]);
        await repo.updateMemberRoleExpiration(client, {
          username: username, subjectId: user.subject_id, roleCode: code,
          expiresAt: exp, grantedBy: p.actor || '',
        });
      }
    }

    const afterAccess = await repo.selectSubjectAccess(username, client);
    const afterPerms = new Set(afterAccess.permissions || []);

    const lostPublish = beforePerms.has('benchmark.publish') && !afterPerms.has('benchmark.publish');
    const lostTeach = beforePerms.has('classroom.teach') && !afterPerms.has('classroom.teach');
    const lostCourseGrade = beforePerms.has('course.grade') && !afterPerms.has('course.grade');

    if (lostCourseGrade && user.subject_id) {
      await notifStore.invalidateCourseWorkbenchForStaff(client, {
        subjectIds: [user.subject_id],
        reason: 'course_grade_revoked',
      });
    }

    if (lostTeach) {
      pausedSubjects = [user.subject_id];
      pausePushForSubjects(pausedSubjects);
    }

    // 只递增 access_config_version，不改 auth_version（保留当前登录会话）
    const configVersion = await repo.bumpAccessVersion(client, username);

    let privatizedBenchmarks = [];
    if (lostPublish) {
      privatizedBenchmarks = await repo.privatizeBenchmarksByUsernames(client, [username]);
      if (privatizedBenchmarks.length) {
        await auditStrict(client, {
          actor: p.actor || '', action: 'benchmark_privatize', target: username,
          requestId: p.requestId,
          detail: '因角色变更失去发布标杆权，自动撤回 ' + privatizedBenchmarks.length + ' 个公开持仓',
          metadata: {
            reason: 'member_roles_changed',
            accounts: privatizedBenchmarks.map(function (b) { return { id: b.id, accountName: b.account_name }; }),
          },
        });
      }
    }

    await auditStrict(client, {
      actor: p.actor || '', action: 'access_member_roles', target: username,
      requestId: p.requestId, detail: '角色变更 增' + added.length + ' 删' + removed.length,
      metadata: {
        before: before, after: next, source: source,
        privatizedBenchmarkCount: privatizedBenchmarks.length,
      },
    });

    await txControl.commit(client);
    if (lostTeach) {
      revokeEvents = [{
        subjectId: user.subject_id,
        username: username,
        permission: 'classroom.teach',
        reason: 'member_role_revoked',
      }];
    }
    response = {
      username: username,
      roles: next,
      permissions: afterAccess.permissions || [],
      configVersion: configVersion,
      added: added,
      removed: removed,
      privatizedBenchmarks: privatizedBenchmarks,
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    if (pausedSubjects.length) resumePushForSubjects(pausedSubjects);
    throw e;
  } finally {
    client.release();
  }

  if (revokeEvents.length) {
    notifyAccessRevoked(revokeEvents);
    resumePushForSubjects(pausedSubjects);
  }
  return response;
}

// 账号禁用同事务：保护所有者 + 禁用账号（递增 auth_version 使登录失效）+ 撤回标杆 + 严格审计 + 通知 SSE 收口
async function setUserStatusWithGovernance(params) {
  const p = params || {};
  const username = String(p.username || '').trim();
  const status = String(p.status || '').trim();
  if (!username) throw createError(400, '缺少账号');
  if (status !== 'active' && status !== 'disabled') throw createError(400, '状态非法');

  let pausedSubjects = [];
  let revokeEvents = [];
  let privatizedBenchmarks = [];

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const user = await repo.lockUserRow(client, username);
    if (!user) throw createError(404, '账号不存在');
    await assertTargetUserProtected(client, {
      actorUser: p.actorUser, targetUsername: username, action: status === 'disabled' ? 'disable' : 'enable',
    });

    if (status === 'disabled') {
      pausedSubjects = [user.subject_id];
      pausePushForSubjects(pausedSubjects);
    }

    await repo.updateUserStatusAndBumpAuthVersion(client, username, status);

    if (status === 'disabled') {
      privatizedBenchmarks = await repo.privatizeBenchmarksByUsernames(client, [username]);
      if (privatizedBenchmarks.length) {
        await auditStrict(client, {
          actor: p.actor || '', action: 'benchmark_privatize', target: username,
          requestId: p.requestId,
          detail: '账号停用，自动撤回 ' + privatizedBenchmarks.length + ' 个公开持仓标杆',
          metadata: {
            reason: 'user_disabled',
            accounts: privatizedBenchmarks.map(function (b) { return { id: b.id, accountName: b.account_name }; }),
          },
        });
      }
    }

    await auditStrict(client, {
      actor: p.actor || '', action: 'user_status', target: username,
      requestId: p.requestId,
      detail: status === 'active' ? '启用' : '禁用',
      metadata: { status: status, privatizedBenchmarkCount: privatizedBenchmarks.length },
    });

    await txControl.commit(client);
    if (status === 'disabled') {
      revokeEvents = [{
        subjectId: user.subject_id,
        username: username,
        permission: 'all',
        reason: 'user_disabled',
      }];
    }
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    if (pausedSubjects.length) resumePushForSubjects(pausedSubjects);
    throw e;
  } finally {
    client.release();
  }

  if (revokeEvents.length) {
    notifyAccessRevoked(revokeEvents);
    resumePushForSubjects(pausedSubjects);
  }
  return { ok: true, status: status, privatizedBenchmarks: privatizedBenchmarks };
}

// ---------- 反馈待领收件设置 ----------
async function readRouting(executor) {
  const setting = await repo.selectRoutingSetting(executor);
  const recipients = await repo.selectRoutingRecipients(executor);
  return {
    configVersion: setting ? setting.config_version : '1',
    includePrivate: !!(setting && setting.include_private),
    updatedBy: setting ? setting.updated_by : '',
    updatedAt: setting ? setting.updated_at : null,
    recipients: recipients,
  };
}

async function previewRouting(executor) {
  const rows = await repo.selectRoutingPreview(executor);
  const effective = rows.filter(function (r) { return r.status === 'active' && Number(r.handle_roles) > 0; });
  return { configured: rows, effectiveCount: effective.length, effective: effective.map(function (r) { return r.username; }) };
}

async function saveRouting(params) {
  const p = params || {};
  const expectedVersion = p.expectedVersion == null ? null : String(p.expectedVersion);
  if (!expectedVersion) throw createError(400, '缺少并发版本 expectedVersion');
  const recipients = Array.isArray(p.recipients) ? Array.from(new Set(p.recipients.map(String))) : [];

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const locked = await repo.lockRoutingSetting(client);
    if (!locked) throw createError(500, '收件设置尚未初始化');
    if (locked.config_version !== expectedVersion) {
      throw createError(409, '收件设置已被其他操作修改，请刷新后重新核对');
    }
    if (recipients.length) {
      const valid = await repo.selectCapableUsernames(recipients, client);
      const okSet = new Set(valid);
      const rejected = recipients.filter(function (u) { return !okSet.has(u); });
      if (rejected.length) throw createError(400, '以下账号没有反馈处理能力，不能作为收件人：' + rejected.join('、'));
    }

    await repo.deleteRoutingRecipients(client);
    for (const u of recipients) {
      await repo.insertRoutingRecipient(client, u, p.actor || '');
    }
    const nextVersion = await repo.updateRoutingSetting(client, p.includePrivate, p.actor || '');
    await auditStrict(client, {
      actor: p.actor || '', action: 'access_routing_update', target: 'feedback_routing',
      requestId: p.requestId, detail: '更新反馈待领收件人（' + recipients.length + '人）',
      metadata: { recipients: recipients, includePrivate: !!p.includePrivate },
    });
    await txControl.commit(client);
    return {
      configVersion: nextVersion,
      includePrivate: !!p.includePrivate,
      recipients: recipients.map(function (u) { return { username: u }; }),
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function capableUsernames(usernames, executor) {
  return repo.selectCapableUsernames(usernames || [], executor);
}

async function routingRecipients(executor) {
  const preview = await previewRouting(executor);
  return preview.effective;
}

async function listEffectiveRoutingRecipients(executor) {
  return routingRecipients(executor);
}

// 反馈留言全量通知管理员名单（#133）：仅面向有效站点所有者（role.site_owner），
// 不影响普通反馈处理员（routingRecipients）按轮次收敛的工作台待办提醒；
// 私密反馈只投递给同时具备 feedback.read_private 权限的账号，严守私密内容隔离。
async function commentAdminRecipients(executor, options) {
  const opts = options || {};
  const owners = await repo.selectActiveRoleUsernames(OWNER_ROLE, executor);
  if (!owners.length) return [];
  if (opts.isPrivate) {
    return repo.selectPrivateReadableUsernames(owners, executor);
  }
  return owners;
}

module.exports = {
  PERMISSIONS,
  BUILTIN_ROLES,
  BUILTIN_ROLE_CODES,
  OWNER_ROLE,
  LEGACY_CAPABILITY_MAP,
  permissionCodes,
  assignablePermissionCodes,
  adminPermissionCodes,
  isKnownPermission,
  isAssignablePermission,
  isAdminPermission,
  roleDefinition,
  syncBuiltinRoles,
  loadSubjectAccess,
  attachAccess,
  hasPermission,
  hasAnyPermission,
  isStaffActor,
  isOwnerActor,
  listRoles,
  readRole,
  createCustomRole,
  cloneRole,
  previewRoleChange,
  updateCustomRole,
  toggleCustomRole,
  readMemberRoles,
  listMembers,
  reverseLookup,
  listAccessAudit,
  countActiveOwners,
  ownerCandidates,
  reportOwnerBootstrapCandidates,
  assertOwnerRemains,
  assertTargetUserProtected,
  setMemberRoles,
  setUserStatusWithGovernance,
  readRouting,
  previewRouting,
  saveRouting,
  routingRecipients,
  capableUsernames,
  listEffectiveRoutingRecipients,
  commentAdminRecipients,
  auditStrict,
  registerRevocationHook,
  pausePushForSubjects,
  resumePushForSubjects,
  notifyAccessRevoked,
};

// ========== 统一授权内核（后台功能权限，2026-11-29）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 3、6 节。
// 职责：权限目录与内置角色的唯一代码登记、账号有效权限并集计算、角色分配与反查、配置版本并发校验、
// 授权变更与审计同事务提交、最后一任站点所有者保护。
// 裁决口径：只读显式角色关系（auth_member_roles → auth_roles → auth_role_permissions），
// role=admin 与 ADMIN_USERS 不参与新动作判定；旧 permissions 字段仅供过渡期兼容调用方与对照展示。
const { pool } = require('../db/connection');
const repo = require('../repositories/accessControlRepository');
const txControl = require('../repositories/transactionControl');

// 授权类错误统一带 status，交由现有错误中间件转成响应码
function createError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

// ---------- 权限目录（代码登记，唯一事实来源）----------
// feature 用于后台按功能分组展示；label 是给运营看的大白话说明。
const PERMISSIONS = {
  'notes.write_own': { feature: '投资笔记', label: '新建、导入、编辑和删除自己的投资笔记草稿' },
  'notes.publish_own': { feature: '投资笔记', label: '发布、修改、撤回或删除自己的已发布投资笔记' },
  'research.write_own': { feature: '研究讨论', label: '写、导入、编辑或删除自己的研究草稿，并管理草稿的实体关联' },
  'research.publish_own': { feature: '研究讨论', label: '发布、修改、撤回或删除自己的已发布研究文章' },
  'articles.moderate': { feature: '内容审核', label: '在后台查看、下架或删除文章与评论，并记录原因' },
  'feedback.read': { feature: '反馈管理', label: '查看未分派和本人负责的反馈' },
  'feedback.read_private': { feature: '反馈管理', label: '查看私密反馈与其附件' },
  'feedback.handle': { feature: '反馈管理', label: '领取、退回、官方回复和标记待办已处理' },
  'feedback.assign': { feature: '反馈管理', label: '查看职责范围内全部反馈、分派和改派' },
  'feedback.moderate': { feature: '反馈管理', label: '隐藏或恢复反馈及评论' },
  'feedback.update_status': { feature: '反馈管理', label: '调整非发布类业务状态' },
  'feedback.manage_routing': { feature: '反馈管理', label: '配置待领反馈的收件人' },
  'feedback.release': { feature: '反馈管理', label: '把反馈标记为已实施并回写发布版本' },
  'feedback.verify': { feature: '反馈管理', label: '验收通过或打回修订已实施的反馈' },
  'system.overview_read': { feature: '系统管理', label: '查看平台概览（全站汇总资产与账号统计）' },
  'audit.read': { feature: '系统管理', label: '查看全站操作审计' },
  'access.manage': { feature: '系统管理', label: '管理角色分配与授权操作记录' },
  'notifications.broadcast': { feature: '系统管理', label: '向全站用户群发站内通知（独立高权限门禁）' },
  'ops.manage': { feature: '系统管理', label: '后台运营运维功能（任务、数据源、配置、基准等）' },
  'users.manage': { feature: '系统管理', label: '账号管理（查询、状态、改密、删除）' },
  'benchmark.publish': { feature: '持仓对比', label: '把自己的账户设为公开基准' },
};

// ---------- 内置角色（首期只提供内置角色，自定义角色延后）----------
const BUILTIN_ROLES = [
  {
    code: 'role.user', name: '普通用户',
    description: '沿用现有阅读、登录后评论、提交反馈与个人账户范围，不具备后台权限。',
    permissions: [],
  },
  {
    code: 'role.notes_author', name: '投资笔记作者',
    description: '可写作并自行发布自己的投资笔记。',
    permissions: ['notes.write_own', 'notes.publish_own'],
  },
  {
    code: 'role.research_author', name: '研究作者',
    description: '可写作并自行发布自己的研究讨论文章，文章须关联至少一个标的或套利案例。',
    permissions: ['research.write_own', 'research.publish_own'],
  },
  {
    code: 'role.content_moderator', name: '内容审核员',
    description: '可审核文章与评论，不含发布与站点概览。',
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
    // 私密反馈属于「单独授权」：不能顺带包含在反馈处理或主管角色里，
    // 否则只要给某人派工就顺带让他看到私密内容。首期通过这个角色承载按需另授。
    code: 'role.feedback_private', name: '私密反馈查看',
    description: '在反馈管理中查看私密反馈与其附件。属额外授权，需与反馈处理员或反馈主管角色叠加使用。',
    permissions: ['feedback.read_private'],
  },
  {
    code: 'role.system_admin', name: '系统管理员',
    description: '管理分配给自己的后台运营功能，预设包含平台概览、全站操作审计、反馈验收与发布回写。',
    permissions: ['system.overview_read', 'audit.read', 'ops.manage', 'users.manage', 'benchmark.publish', 'feedback.release', 'feedback.verify'],
  },
  {
    code: 'role.site_owner', name: '站点所有者',
    description: '始终拥有权限管理入口与保护账号所需的权限；其余能力按需另授。',
    permissions: ['access.manage', 'notifications.broadcast'],
  },
];

const OWNER_ROLE = 'role.site_owner';
const BUILTIN_ROLE_CODES = BUILTIN_ROLES.map(function (r) { return r.code; });

// 旧能力键 → 新权限（过渡期对照与回填参考，不参与新动作裁决）
const LEGACY_CAPABILITY_MAP = {
  knowledge_write: ['notes.write_own', 'notes.publish_own', 'research.write_own', 'research.publish_own'],
  // 发布回写（feedback.release）不在旧 content_manage 的映射内：它已经拆成独立权限，
  // 否则系统管理员只因能回写发布就被判定成「内容管理员」，连带获得内容审核能力。
  content_manage: ['articles.moderate', 'feedback.read', 'feedback.handle', 'feedback.assign',
    'feedback.moderate', 'feedback.update_status', 'feedback.manage_routing', 'feedback.verify'],
  ops_manage: ['ops.manage'],
  user_manage: ['users.manage'],
  benchmark_publish: ['benchmark.publish'],
};

function permissionCodes() { return Object.keys(PERMISSIONS); }
function isKnownPermission(code) { return Object.prototype.hasOwnProperty.call(PERMISSIONS, code); }
function roleDefinition(code) {
  return BUILTIN_ROLES.find(function (r) { return r.code === code; }) || null;
}

// ---------- 内置角色同步（幂等；启动与测试前置调用）----------
// 内置角色的权限由代码定义，同步时以代码为准覆盖库内记录：代码删掉的权限会同步删除，
// 避免库里残留已下线的动作。自定义角色不在同步范围（首期未开放）。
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
// 覆盖口径：只认当前主体（subject_id）的有效绑定，角色停用即不贡献权限。
async function loadSubjectAccess(username, executor) {
  const row = await repo.selectSubjectAccess(username, executor);
  return { roles: row.roles || [], permissions: row.permissions || [] };
}

// 把授权结果挂到 req.authUser，供同请求的中间件复用（不重复查库）
async function attachAccess(user, executor) {
  if (!user) return null;
  const access = await loadSubjectAccess(user.username, executor);
  user.roles = access.roles;
  user.grantedPermissions = access.permissions;
  return user;
}

function permissionSet(actor) {
  const list = (actor && actor.grantedPermissions) || [];
  return new Set(list);
}

function hasPermission(actor, permission) {
  if (!actor) return false;
  if (!isKnownPermission(permission)) return false; // 未登记动作一律拒绝
  const set = actor.grantedPermissions instanceof Set ? actor.grantedPermissions : permissionSet(actor);
  return set.has(permission);
}

function hasAnyPermission(actor, permissions) {
  return (permissions || []).some(function (p) { return hasPermission(actor, p); });
}

// 后台入口判断：拥有任一「后台可见」权限即可进入后台外壳，具体接口仍逐项校验。
// 基准发布属于普通用户的个人功能，不算后台入口。
const NON_STAFF_PERMISSIONS = ['benchmark.publish'];
function isStaffActor(actor) {
  if (!actor) return false;
  return permissionCodes().some(function (p) {
    if (NON_STAFF_PERMISSIONS.indexOf(p) >= 0) return false;
    return hasPermission(actor, p);
  });
}

// ---------- 严格审计（授权变更失败必须回滚）----------
// 与 db/config.auditEvent 的「吞异常」不同：授权类操作要求审计与业务同事务，审计写失败即整体回滚。
async function auditStrict(client, evt) {
  await repo.insertAudit(client, evt || {});
}

// ---------- 角色与成员读取 ----------
async function listRoles(executor) {
  return repo.selectRoles(executor);
}

async function readMemberRoles(username, executor) {
  return repo.selectMemberAccess(username, executor);
}

// 成员列表：只读展示账号、角色与配置版本（后台分配界面用）
async function listMembers(opts, executor) {
  const o = opts || {};
  const limit = Math.min(parseInt(o.limit, 10) || 20, 100);
  const offset = Math.max(parseInt(o.offset, 10) || 0, 0);
  const search = o.search ? String(o.search).trim() : '';
  const total = await repo.countMembers(search, executor);
  const list = await repo.selectMembers({ search: search, limit: limit, offset: offset }, executor);
  return { total: total, list: list, limit: limit, offset: offset };
}

// ---------- 权限反查：哪些角色与账号拥有某动作 ----------
async function reverseLookup(permission, executor) {
  if (!isKnownPermission(permission)) throw createError(400, '未知的权限编码');
  const roles = await repo.selectRolesByPermission(permission, executor);
  const members = await repo.selectMembersByPermission(permission, executor);
  return { permission: permission, roles: roles, members: members };
}

// ---------- 最后一任站点所有者保护 ----------
async function countActiveOwners(executor) {
  return repo.countActiveOwners(OWNER_ROLE, executor);
}

// ---------- 所有者引导候选（只提示，不授权）----------
// ADMIN_USERS/ADMIN_USERNAME 在新体系里只作为首次引导或受控恢复的候选来源：
// 环境变量变动、同名重建账号都不会自动获得角色，必须由站点确认有效账号主体后显式绑定。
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

// 移除所有者角色、禁用或删除账号前统一调用：任何操作都不得让有效所有者归零
async function assertOwnerRemains(client, username, nextRoleCodes, nextStatus) {
  const currentRoles = await repo.selectMemberRoleCodes(username, client);
  if (currentRoles.indexOf(OWNER_ROLE) < 0) return; // 目标本来不是所有者，不影响所有者计数
  const keepsOwner = Array.isArray(nextRoleCodes)
    ? nextRoleCodes.indexOf(OWNER_ROLE) >= 0
    : currentRoles.indexOf(OWNER_ROLE) >= 0;
  const activeAfter = nextStatus ? nextStatus === 'active' : true;
  if (keepsOwner && activeAfter) return;
  const owners = await repo.countActiveOwners(OWNER_ROLE, client);
  if (owners <= 1) throw createError(409, '不能移除或停用最后一个有效的站点所有者');
}

// ---------- 成员角色分配（事务 + 配置版本 + 审计同事务）----------
async function setMemberRoles(params) {
  const p = params || {};
  const username = String(p.username || '').trim();
  if (!username) throw createError(400, '缺少账号');
  const roleCodes = Array.isArray(p.roleCodes) ? Array.from(new Set(p.roleCodes.map(String))) : [];
  roleCodes.forEach(function (code) {
    if (BUILTIN_ROLE_CODES.indexOf(code) < 0) throw createError(400, '未知的角色编码：' + code);
  });
  const expectedVersion = p.expectedVersion == null ? null : String(p.expectedVersion);
  if (!expectedVersion) throw createError(400, '缺少并发版本 expectedVersion');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    // 锁账号行：并发分配同一账号时串行执行，后提交者按版本冲突退出
    const user = await repo.lockUserRow(client, username);
    if (!user) throw createError(404, '账号不存在');
    if (user.config_version !== expectedVersion) throw createError(409, '授权配置已被其他操作修改，请刷新后重新核对');

    await assertOwnerRemains(client, username, roleCodes, null);

    const before = (await repo.selectRoleCodesBySubject(client, username, user.subject_id)).sort();
    const next = roleCodes.slice().sort();

    const removed = before.filter(function (c) { return next.indexOf(c) < 0; });
    const added = next.filter(function (c) { return before.indexOf(c) < 0; });

    for (const code of removed) {
      await repo.deleteMemberRole(client, username, user.subject_id, code);
    }
    const source = p.source === 'bootstrap' ? 'bootstrap' : 'manual';
    for (const code of added) {
      await repo.insertMemberRole(client, {
        username: username, subjectId: user.subject_id, roleCode: code,
        source: source, grantedBy: p.actor || '',
      });
    }
    // 授权变化立即让旧会话重新加载权限（auth_version 递增 → 其他设备重新登录）
    const configVersion = await repo.bumpAccessVersion(client, username);

    await auditStrict(client, {
      actor: p.actor || '', action: 'access_member_roles', target: username,
      requestId: p.requestId, detail: '角色变更 增' + added.length + ' 删' + removed.length,
      metadata: { before: before, after: next, source: p.source || 'manual' },
    });
    await txControl.commit(client);
    return {
      username: username,
      roles: next,
      configVersion: configVersion,
      added: added,
      removed: removed,
    };
  } catch (e) {
    await txControl.rollback(client);
    throw e;
  } finally {
    client.release();
  }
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

// 收件预览：只有真正具备处理能力的账号才会实际收件（停用账号自动排除）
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
    // 收件人必须是有处理能力的有效账号，避免把待办投给无法处理的人
    if (recipients.length) {
      const valid = await repo.selectCapableUsernames(recipients, client);
      const okSet = new Set(valid);
      const rejected = recipients.filter(function (u) { return !okSet.has(u); });
      if (rejected.length) throw createError(400, '以下账号没有反馈处理能力，不能作为收件人：' + rejected.join('、'));
    }

    await repo.deleteRoutingRecipients(client);
    for (const username of recipients) {
      await repo.insertRoutingRecipient(client, username, p.actor);
    }
    const configVersion = await repo.updateRoutingSetting(client, p.includePrivate, p.actor);
    await auditStrict(client, {
      actor: p.actor || '', action: 'access_feedback_routing', target: 'feedback_routing',
      requestId: p.requestId, detail: '收件人 ' + recipients.length + ' 个',
      metadata: { recipients: recipients, includePrivate: !!p.includePrivate },
    });
    await txControl.commit(client);
    return { configVersion: configVersion, recipients: recipients, includePrivate: !!p.includePrivate };
  } catch (e) {
    await txControl.rollback(client);
    throw e;
  } finally {
    client.release();
  }
}

// 这批账号里哪些真正具备反馈处理能力（收件人校验与改派目标校验共用）
async function capableUsernames(usernames, executor) {
  return repo.selectCapableUsernames(usernames || [], executor);
}

// 本次留言应投递的收件人：配置清单 ∩ 当前有效处理能力（停用或撤权即不再收件）
async function routingRecipients(executor) {
  const preview = await previewRouting(executor);
  return preview.effective;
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
  PERMISSIONS, BUILTIN_ROLES, BUILTIN_ROLE_CODES, OWNER_ROLE, LEGACY_CAPABILITY_MAP,
  permissionCodes, isKnownPermission, roleDefinition,
  syncBuiltinRoles, loadSubjectAccess, attachAccess, hasPermission, hasAnyPermission, isStaffActor,
  auditStrict, listRoles, listMembers, readMemberRoles, reverseLookup,
  countActiveOwners, ownerCandidates, reportOwnerBootstrapCandidates, assertOwnerRemains, setMemberRoles,
  readRouting, previewRouting, saveRouting, routingRecipients, capableUsernames, commentAdminRecipients,
};

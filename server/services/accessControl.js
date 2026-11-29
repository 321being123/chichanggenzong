// ========== 统一授权内核（后台功能权限，2026-11-29）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 3、6 节。
// 职责：权限目录与内置角色的唯一代码登记、账号有效权限并集计算、角色分配与反查、配置版本并发校验、
// 授权变更与审计同事务提交、最后一任站点所有者保护。
// 裁决口径：只读显式角色关系（auth_member_roles → auth_roles → auth_role_permissions），
// role=admin 与 ADMIN_USERS 不参与新动作判定；旧 permissions 字段仅供过渡期兼容调用方与对照展示。
const { pool } = require('../db/connection');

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
    description: '在反馈处理员之上增加分派、审核、业务状态与收件策略管理。私密反馈与发布回写仍须显式授权。',
    permissions: ['feedback.read', 'feedback.handle', 'feedback.assign', 'feedback.moderate',
      'feedback.update_status', 'feedback.manage_routing'],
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
    description: '管理分配给自己的后台运营功能，预设包含平台概览、全站操作审计与发布回写。',
    permissions: ['system.overview_read', 'audit.read', 'ops.manage', 'users.manage', 'benchmark.publish', 'feedback.release'],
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
    'feedback.moderate', 'feedback.update_status', 'feedback.manage_routing'],
  ops_manage: ['ops.manage'],
  user_manage: ['users.manage'],
  benchmark_publish: ['benchmark.publish'],
};

function permissionCodes() { return Object.keys(PERMISSIONS); }
function isKnownPermission(code) { return Object.prototype.hasOwnProperty.call(PERMISSIONS, code); }
function roleDefinition(code) {
  return BUILTIN_ROLES.find(function (r) { return r.code === code; }) || null;
}

function runQuery(executor, sql, params) {
  const target = executor && typeof executor.query === 'function' ? executor : pool;
  return target.query(sql, params);
}

// ---------- 内置角色同步（幂等；启动与测试前置调用）----------
// 内置角色的权限由代码定义，同步时以代码为准覆盖库内记录：代码删掉的权限会同步删除，
// 避免库里残留已下线的动作。自定义角色不在同步范围（首期未开放）。
async function syncBuiltinRoles(executor) {
  for (const role of BUILTIN_ROLES) {
    await runQuery(executor,
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES ($1,$2,'builtin',$3,TRUE)
       ON CONFLICT (code) DO UPDATE
         SET name=EXCLUDED.name, description=EXCLUDED.description, kind='builtin', updated_at=now()`,
      [role.code, role.name, role.description]
    );
    await runQuery(executor,
      `DELETE FROM public.auth_role_permissions
        WHERE role_code=$1 AND NOT (permission = ANY($2::text[]))`,
      [role.code, role.permissions]
    );
    for (const perm of role.permissions) {
      if (!isKnownPermission(perm)) continue;
      await runQuery(executor,
        `INSERT INTO public.auth_role_permissions (role_code, permission)
         VALUES ($1,$2) ON CONFLICT (role_code, permission) DO NOTHING`,
        [role.code, perm]
      );
    }
  }
}

// ---------- 账号有效权限（每请求算一次，同请求复用）----------
// 覆盖口径：只认当前主体（subject_id）的有效绑定，角色停用即不贡献权限。
async function loadSubjectAccess(username, executor) {
  const { rows } = await runQuery(executor,
    `SELECT COALESCE(array_agg(DISTINCT ar.code) FILTER (WHERE ar.code IS NOT NULL), '{}') AS roles,
            COALESCE(array_agg(DISTINCT rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = $1`,
    [username]
  );
  const row = rows[0] || { roles: [], permissions: [] };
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
  const e = evt || {};
  await client.query(
    `INSERT INTO admin_audit_log (actor, action, target, detail, result, request_id, metadata, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
    [e.actor || '', e.action || '', e.target == null ? '' : String(e.target),
      String(e.detail || '').slice(0, 500), e.result === 'failure' ? 'failure' : 'success',
      e.requestId || '', JSON.stringify(e.metadata || {})]
  );
}

// ---------- 角色与成员读取 ----------
async function listRoles(executor) {
  const { rows } = await runQuery(executor,
    `SELECT ar.code, ar.name, ar.kind, ar.description, ar.is_active,
            COALESCE(array_agg(rp.permission ORDER BY rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions
       FROM public.auth_roles ar
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE ar.is_active = TRUE
      GROUP BY ar.code, ar.name, ar.kind, ar.description, ar.is_active
      ORDER BY ar.kind, ar.code`,
    []
  );
  return rows;
}

async function readMemberRoles(username, executor) {
  const { rows } = await runQuery(executor,
    `SELECT u.username, u.subject_id::text AS subject_id, u.status, u.role,
            u.access_config_version::text AS config_version,
            COALESCE(array_agg(DISTINCT mr.role_code) FILTER (WHERE mr.role_code IS NOT NULL), '{}') AS roles,
            COALESCE(array_agg(DISTINCT rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions
       FROM public.users u
       LEFT JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = $1
      GROUP BY u.username, u.subject_id, u.status, u.role, u.access_config_version`,
    [username]
  );
  return rows[0] || null;
}

// 成员列表：只读展示账号、角色与配置版本（后台分配界面用）
async function listMembers(opts, executor) {
  const o = opts || {};
  const limit = Math.min(parseInt(o.limit, 10) || 20, 100);
  const offset = Math.max(parseInt(o.offset, 10) || 0, 0);
  const params = [];
  let where = '';
  if (o.search) { params.push('%' + String(o.search).trim() + '%'); where = 'WHERE u.username ILIKE $1'; }
  const totalSql = 'SELECT COUNT(*)::int AS c FROM public.users u ' + where;
  const total = (await runQuery(executor, totalSql, params)).rows[0].c;

  params.push(limit, offset);
  const { rows } = await runQuery(executor,
    `SELECT u.username, u.status, u.role, u.access_config_version::text AS config_version,
            COALESCE(array_agg(DISTINCT ar.code ORDER BY ar.code) FILTER (WHERE ar.code IS NOT NULL), '{}') AS roles
       FROM public.users u
       LEFT JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       LEFT JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       ${where}
      GROUP BY u.username, u.status, u.role, u.access_config_version
      ORDER BY (array_length(array_agg(DISTINCT ar.code), 1) IS NULL), u.username
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { total: total, list: rows, limit: limit, offset: offset };
}

// ---------- 权限反查：哪些角色与账号拥有某动作 ----------
async function reverseLookup(permission, executor) {
  if (!isKnownPermission(permission)) throw createError(400, '未知的权限编码');
  const roles = (await runQuery(executor,
    `SELECT ar.code, ar.name FROM public.auth_roles ar
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE ar.is_active = TRUE AND rp.permission = $1
      ORDER BY ar.code`, [permission])).rows;
  const members = (await runQuery(executor,
    `SELECT DISTINCT u.username, u.status, mr.role_code, mr.source
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE rp.permission = $1
      ORDER BY u.username`, [permission])).rows;
  return { permission: permission, roles: roles, members: members };
}

// ---------- 最后一任站点所有者保护 ----------
async function countActiveOwners(executor) {
  const { rows } = await runQuery(executor,
    `SELECT COUNT(*)::int AS c FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE mr.role_code = $1 AND u.status = 'active'`, [OWNER_ROLE]);
  return rows[0].c;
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
  const current = await client.query(
    `SELECT mr.role_code FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE u.username = $1`, [username]);
  const currentRoles = current.rows.map(function (r) { return r.role_code; });
  if (currentRoles.indexOf(OWNER_ROLE) < 0) return; // 目标本来不是所有者，不影响所有者计数
  const keepsOwner = Array.isArray(nextRoleCodes)
    ? nextRoleCodes.indexOf(OWNER_ROLE) >= 0
    : currentRoles.indexOf(OWNER_ROLE) >= 0;
  const activeAfter = nextStatus ? nextStatus === 'active' : true;
  if (keepsOwner && activeAfter) return;
  const owners = await countActiveOwners(client);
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
    await client.query('BEGIN');
    // 锁账号行：并发分配同一账号时串行执行，后提交者按版本冲突退出
    const { rows } = await client.query(
      'SELECT username, subject_id::text AS subject_id, status, access_config_version::text AS config_version FROM public.users WHERE username=$1 FOR UPDATE',
      [username]
    );
    const user = rows[0];
    if (!user) throw createError(404, '账号不存在');
    if (user.config_version !== expectedVersion) throw createError(409, '授权配置已被其他操作修改，请刷新后重新核对');

    await assertOwnerRemains(client, username, roleCodes, null);

    const before = (await client.query(
      'SELECT role_code FROM public.auth_member_roles WHERE username=$1 AND subject_id=$2', [username, user.subject_id]
    )).rows.map(function (r) { return r.role_code; }).sort();
    const next = roleCodes.slice().sort();

    const removed = before.filter(function (c) { return next.indexOf(c) < 0; });
    const added = next.filter(function (c) { return before.indexOf(c) < 0; });

    for (const code of removed) {
      await client.query('DELETE FROM public.auth_member_roles WHERE username=$1 AND subject_id=$2 AND role_code=$3',
        [username, user.subject_id, code]);
    }
    for (const code of added) {
      await client.query(
        `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (subject_id, role_code) DO NOTHING`,
        [username, user.subject_id, code, p.source === 'bootstrap' ? 'bootstrap' : 'manual', p.actor || '']
      );
    }
    // 授权变化立即让旧会话重新加载权限（auth_version 递增 → 其他设备重新登录）
    const bumped = await client.query(
      'UPDATE public.users SET access_config_version = access_config_version + 1, auth_version = auth_version + 1 WHERE username=$1 RETURNING access_config_version::text AS config_version',
      [username]
    );

    await auditStrict(client, {
      actor: p.actor || '', action: 'access_member_roles', target: username,
      requestId: p.requestId, detail: '角色变更 增' + added.length + ' 删' + removed.length,
      metadata: { before: before, after: next, source: p.source || 'manual' },
    });
    await client.query('COMMIT');
    return {
      username: username,
      roles: next,
      configVersion: bumped.rows[0].config_version,
      added: added,
      removed: removed,
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ---------- 反馈待领收件设置 ----------
async function readRouting(executor) {
  const setting = (await runQuery(executor,
    'SELECT config_version::text AS config_version, include_private, updated_by, updated_at FROM public.feedback_routing_settings WHERE id=1', [])).rows[0];
  const recipients = (await runQuery(executor,
    `SELECT r.username, u.status FROM public.feedback_routing_recipients r
       LEFT JOIN public.users u ON u.username = r.username
      ORDER BY r.username`, [])).rows;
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
  const { rows } = await runQuery(executor,
    `SELECT r.username, u.status,
            (SELECT COUNT(*)::int FROM public.auth_member_roles mr
               JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
               JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
              WHERE mr.username = r.username AND mr.subject_id = u.subject_id AND rp.permission = 'feedback.handle') AS handle_roles
       FROM public.feedback_routing_recipients r
       LEFT JOIN public.users u ON u.username = r.username
      ORDER BY r.username`, []);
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
    await client.query('BEGIN');
    const locked = await client.query('SELECT config_version::text AS config_version FROM public.feedback_routing_settings WHERE id=1 FOR UPDATE');
    if (!locked.rows[0]) throw createError(500, '收件设置尚未初始化');
    if (locked.rows[0].config_version !== expectedVersion) {
      throw createError(409, '收件设置已被其他操作修改，请刷新后重新核对');
    }
    // 收件人必须是有处理能力的有效账号，避免把待办投给无法处理的人
    if (recipients.length) {
      const valid = await client.query(
        `SELECT DISTINCT u.username FROM public.users u
           JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
           JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
           JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
          WHERE u.username = ANY($1::text[]) AND u.status='active' AND rp.permission='feedback.handle'`,
        [recipients]
      );
      const okSet = new Set(valid.rows.map(function (r) { return r.username; }));
      const rejected = recipients.filter(function (u) { return !okSet.has(u); });
      if (rejected.length) throw createError(400, '以下账号没有反馈处理能力，不能作为收件人：' + rejected.join('、'));
    }

    await client.query('DELETE FROM public.feedback_routing_recipients');
    for (const username of recipients) {
      await client.query('INSERT INTO public.feedback_routing_recipients (username, created_by) VALUES ($1,$2)',
        [username, p.actor || '']);
    }
    const bumped = await client.query(
      `UPDATE public.feedback_routing_settings
          SET config_version = config_version + 1, include_private = $1, updated_by = $2, updated_at = now()
        WHERE id = 1
        RETURNING config_version::text AS config_version`,
      [!!p.includePrivate, p.actor || '']
    );
    await auditStrict(client, {
      actor: p.actor || '', action: 'access_feedback_routing', target: 'feedback_routing',
      requestId: p.requestId, detail: '收件人 ' + recipients.length + ' 个',
      metadata: { recipients: recipients, includePrivate: !!p.includePrivate },
    });
    await client.query('COMMIT');
    return { configVersion: bumped.rows[0].config_version, recipients: recipients, includePrivate: !!p.includePrivate };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// 本次留言应投递的收件人：配置清单 ∩ 当前有效处理能力（停用或撤权即不再收件）
async function routingRecipients(executor) {
  const preview = await previewRouting(executor);
  return preview.effective;
}

module.exports = {
  PERMISSIONS, BUILTIN_ROLES, BUILTIN_ROLE_CODES, OWNER_ROLE, LEGACY_CAPABILITY_MAP,
  permissionCodes, isKnownPermission, roleDefinition,
  syncBuiltinRoles, loadSubjectAccess, attachAccess, hasPermission, hasAnyPermission, isStaffActor,
  auditStrict, listRoles, listMembers, readMemberRoles, reverseLookup,
  countActiveOwners, ownerCandidates, reportOwnerBootstrapCandidates, assertOwnerRemains, setMemberRoles,
  readRouting, previewRouting, saveRouting, routingRecipients,
};

// 授权与收件设置的数据访问（2026-11-29 分层整改；2026-11-30 二期自定义角色与影响预览）
// 职责：只放 SQL 与行映射；角色并集计算、并发版本判定、预览摘要校验、审计同事务与标杆私有化编排留在
// server/services/accessControl.js。SQL 必须留在 repository 角色文件内（分层静态门禁强制）。
const { pool } = require('../db/connection');

function runner(executor) {
  return executor && typeof executor.query === 'function' ? executor : pool;
}

// ---------- 角色与权限（内置角色由代码同步；自定义角色在后台维护）----------
async function upsertBuiltinRole(executor, role) {
  await runner(executor).query(
    `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
     VALUES ($1,$2,'builtin',$3,TRUE)
     ON CONFLICT (code) DO UPDATE
       SET name=EXCLUDED.name, description=EXCLUDED.description, kind='builtin', is_active=TRUE, updated_at=now()`,
    [role.code, role.name, role.description]
  );
}

async function deleteRolePermissionsExcept(executor, roleCode, permissions) {
  await runner(executor).query(
    `DELETE FROM public.auth_role_permissions
      WHERE role_code=$1 AND NOT (permission = ANY($2::text[]))`,
    [roleCode, permissions]
  );
}

async function insertRolePermission(executor, roleCode, permission) {
  await runner(executor).query(
    `INSERT INTO public.auth_role_permissions (role_code, permission)
     VALUES ($1,$2) ON CONFLICT (role_code, permission) DO NOTHING`,
    [roleCode, permission]
  );
}

async function insertCustomRole(client, role) {
  const { rows } = await client.query(
    `INSERT INTO public.auth_roles (code, name, kind, description, is_active, config_version, created_by, updated_by)
     VALUES ($1,$2,'custom',$3,TRUE,1,$4,$4)
     RETURNING code, name, kind, description, is_active, config_version::text AS config_version,
               created_by, updated_by, created_at, updated_at`,
    [role.code, role.name, role.description || '', role.actor || '']
  );
  return rows[0];
}

async function updateCustomRole(client, role) {
  const { rows } = await client.query(
    `UPDATE public.auth_roles
        SET name=$2, description=$3, config_version=config_version + 1, updated_by=$4, updated_at=now()
      WHERE code=$1 AND kind='custom'
      RETURNING code, name, kind, description, is_active, config_version::text AS config_version,
                created_by, updated_by, created_at, updated_at`,
    [role.code, role.name, role.description || '', role.actor || '']
  );
  return rows[0] || null;
}

async function setCustomRoleActive(client, params) {
  const { rows } = await client.query(
    `UPDATE public.auth_roles
        SET is_active=$2, config_version=config_version + 1, updated_by=$3, updated_at=now()
      WHERE code=$1 AND kind='custom'
      RETURNING code, name, kind, description, is_active, config_version::text AS config_version,
                created_by, updated_by, created_at, updated_at`,
    [params.code, Boolean(params.isActive), params.actor || '']
  );
  return rows[0] || null;
}

async function lockRoleRow(client, code) {
  const { rows } = await client.query(
    `SELECT code, name, kind, description, is_active,
            config_version::text AS config_version, created_by, updated_by
       FROM public.auth_roles WHERE code=$1 FOR UPDATE`,
    [code]
  );
  return rows[0] || null;
}

async function selectRoleByCode(code, executor) {
  const { rows } = await runner(executor).query(
    `SELECT ar.code, ar.name, ar.kind, ar.description, ar.is_active,
            ar.config_version::text AS config_version, ar.created_by, ar.updated_by,
            ar.created_at, ar.updated_at,
            COALESCE(array_agg(rp.permission ORDER BY rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions
       FROM public.auth_roles ar
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE ar.code = $1
      GROUP BY ar.code, ar.name, ar.kind, ar.description, ar.is_active, ar.config_version,
               ar.created_by, ar.updated_by, ar.created_at, ar.updated_at`,
    [code]
  );
  return rows[0] || null;
}

async function selectRoleByName(name, excludeCode, executor) {
  const { rows } = await runner(executor).query(
    `SELECT code, name FROM public.auth_roles
      WHERE lower(btrim(name)) = lower(btrim($1)) AND ($2 = '' OR code <> $2)
      LIMIT 1`,
    [name, excludeCode || '']
  );
  return rows[0] || null;
}

async function selectRolesByCodes(codes, executor) {
  if (!codes || !codes.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT code, name, kind, is_active, config_version::text AS config_version
       FROM public.auth_roles
      WHERE code = ANY($1::text[])`,
    [codes]
  );
  return rows;
}

// 账号有效权限并集：只认当前主体未过期的有效绑定，角色停用或到期即不贡献权限
async function selectSubjectAccess(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT COALESCE(array_agg(DISTINCT ar.code) FILTER (WHERE ar.code IS NOT NULL), '{}') AS roles,
            COALESCE(array_agg(DISTINCT rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions,
            COALESCE(jsonb_object_agg(ar.code, mr.expires_at) FILTER (WHERE ar.code IS NOT NULL), '{}'::jsonb) AS role_expirations
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = $1
        AND (mr.expires_at IS NULL OR mr.expires_at > now())`,
    [username]
  );
  return rows[0] || { roles: [], permissions: [], role_expirations: {} };
}

async function insertAudit(executor, evt) {
  await runner(executor).query(
    `INSERT INTO admin_audit_log (actor, action, target, detail, result, request_id, metadata, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
    [evt.actor || '', evt.action || '', evt.target == null ? '' : String(evt.target),
      String(evt.detail || '').slice(0, 500), evt.result === 'failure' ? 'failure' : 'success',
      evt.requestId || '', JSON.stringify(evt.metadata || {})]
  );
}

async function selectRoles(executor, opts) {
  const includeInactive = opts && opts.includeInactive === true;
  const { rows } = await runner(executor).query(
    `SELECT ar.code, ar.name, ar.kind, ar.description, ar.is_active,
            ar.config_version::text AS config_version, ar.created_by, ar.updated_by,
            ar.created_at, ar.updated_at,
            COALESCE(array_agg(DISTINCT rp.permission ORDER BY rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions,
            COUNT(DISTINCT mr.subject_id) FILTER (WHERE mr.subject_id IS NOT NULL AND (mr.expires_at IS NULL OR mr.expires_at > now()))::int AS member_count
       FROM public.auth_roles ar
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
       LEFT JOIN public.auth_member_roles mr ON mr.role_code = ar.code
       ${includeInactive ? '' : 'WHERE ar.is_active = TRUE'}
      GROUP BY ar.code, ar.name, ar.kind, ar.description, ar.is_active, ar.config_version,
               ar.created_by, ar.updated_by, ar.created_at, ar.updated_at
      ORDER BY ar.kind, ar.is_active DESC, ar.code`,
    []
  );
  return rows;
}

async function selectMemberAccess(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT u.username, u.subject_id::text AS subject_id, u.status, u.role,
            u.email, u.nickname, u.phone, u.phone_verified_at, u.created_at, u.last_login,
            u.access_config_version::text AS config_version,
            COALESCE(array_agg(DISTINCT ar.code ORDER BY ar.code) FILTER (WHERE ar.code IS NOT NULL AND ar.is_active AND (mr.expires_at IS NULL OR mr.expires_at > now())), '{}') AS roles,
            COALESCE(array_agg(DISTINCT rp.permission ORDER BY rp.permission) FILTER (WHERE rp.permission IS NOT NULL AND ar.is_active AND (mr.expires_at IS NULL OR mr.expires_at > now())), '{}') AS permissions
       FROM public.users u
       LEFT JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       LEFT JOIN public.auth_roles ar ON ar.code = mr.role_code
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code AND ar.is_active
      WHERE u.username = $1
      GROUP BY u.username, u.subject_id, u.status, u.role, u.email, u.nickname, u.phone, u.phone_verified_at,
               u.created_at, u.last_login, u.access_config_version`,
    [username]
  );
  if (!rows[0]) return null;
  const { rows: bindings } = await runner(executor).query(
    `SELECT mr.role_code, mr.source, mr.granted_by, mr.granted_at, mr.expires_at,
            (mr.expires_at IS NOT NULL AND mr.expires_at <= now()) AS is_expired,
            ar.name AS role_name, ar.kind AS role_kind, ar.is_active AS role_active,
            ar.config_version::text AS role_config_version,
            COALESCE(array_agg(rp.permission ORDER BY rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = $1
      GROUP BY mr.role_code, mr.source, mr.granted_by, mr.granted_at, mr.expires_at,
               ar.name, ar.kind, ar.is_active, ar.config_version
      ORDER BY (mr.expires_at IS NOT NULL AND mr.expires_at <= now()), ar.is_active DESC, ar.kind, mr.role_code`,
    [username]
  );
  return Object.assign({}, rows[0], { roleBindings: bindings });
}

async function countMembers(search, executor) {
  const params = [];
  let where = '';
  if (search) {
    params.push('%' + String(search).trim() + '%');
    where = 'WHERE (u.username ILIKE $1 OR u.phone ILIKE $1 OR COALESCE(u.nickname, \'\') ILIKE $1)';
  }
  const { rows } = await runner(executor).query(
    'SELECT COUNT(*)::int AS c FROM public.users u ' + where, params);
  return rows[0].c;
}

async function selectMembers(params, executor) {
  const { rows } = await runner(executor).query(
    `SELECT u.username, u.status, u.role, u.email, u.nickname, u.phone, u.phone_verified_at, u.created_at, u.last_login,
            u.access_config_version::text AS config_version,
            (SELECT COUNT(*)::int FROM public.accounts a WHERE a.username = u.username) AS account_count,
            COALESCE(array_agg(DISTINCT ar.code ORDER BY ar.code) FILTER (WHERE ar.code IS NOT NULL AND ar.is_active AND (mr.expires_at IS NULL OR mr.expires_at > now())), '{}') AS roles,
            COALESCE(array_agg(DISTINCT ar.code ORDER BY ar.code) FILTER (WHERE ar.code IS NOT NULL AND NOT ar.is_active), '{}') AS inactive_roles,
            COALESCE(array_agg(DISTINCT ar.code ORDER BY ar.code) FILTER (WHERE ar.code IS NOT NULL AND ar.is_active AND mr.expires_at IS NOT NULL AND mr.expires_at <= now()), '{}') AS expired_roles,
            COALESCE(jsonb_object_agg(ar.code, mr.expires_at) FILTER (WHERE ar.code IS NOT NULL AND mr.expires_at IS NOT NULL), '{}'::jsonb) AS role_expirations,
            COALESCE(array_agg(DISTINCT rp.permission ORDER BY rp.permission) FILTER (WHERE rp.permission IS NOT NULL AND ar.is_active AND (mr.expires_at IS NULL OR mr.expires_at > now())), '{}') AS permissions
       FROM public.users u
       LEFT JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       LEFT JOIN public.auth_roles ar ON ar.code = mr.role_code
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code AND ar.is_active
       ${params.search ? 'WHERE (u.username ILIKE $1 OR u.phone ILIKE $1 OR COALESCE(u.nickname, \'\') ILIKE $1)' : ''}
      GROUP BY u.username, u.status, u.role, u.email, u.nickname, u.phone, u.phone_verified_at, u.created_at, u.last_login, u.access_config_version
      ORDER BY (array_length(array_agg(DISTINCT ar.code) FILTER (WHERE ar.code IS NOT NULL AND ar.is_active AND (mr.expires_at IS NULL OR mr.expires_at > now())), 1) IS NULL), u.username
      LIMIT $${params.search ? 2 : 1} OFFSET $${params.search ? 3 : 2}`,
    params.search ? ['%' + String(params.search).trim() + '%', params.limit, params.offset]
      : [params.limit, params.offset]
  );
  return rows;
}

// ---------- 权限反查 ----------
async function selectRolesByPermission(permission, executor) {
  const { rows } = await runner(executor).query(
    `SELECT ar.code, ar.name, ar.kind, ar.is_active FROM public.auth_roles ar
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE ar.is_active = TRUE AND rp.permission = $1
      ORDER BY ar.kind, ar.code`, [permission]);
  return rows;
}

async function selectMembersByPermission(permission, executor) {
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username, u.status, mr.role_code, ar.name AS role_name, mr.source, mr.expires_at
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE rp.permission = $1
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username, mr.role_code`, [permission]);
  return rows;
}

// ---------- 角色绑定的成员与多角色权限明细（用于预览和角色保存同事务串行）----------
async function selectRoleBoundMembers(roleCode, executor) {
  const { rows } = await runner(executor).query(
    `SELECT u.username, u.subject_id::text AS subject_id, u.status,
            u.access_config_version::text AS config_version
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE mr.role_code = $1
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username ASC`,
    [roleCode]
  );
  return rows;
}

async function lockUsersByUsernames(client, usernames) {
  if (!usernames || !usernames.length) return [];
  const sorted = Array.from(new Set(usernames)).sort();
  const { rows } = await client.query(
    `SELECT username, subject_id::text AS subject_id, status,
            access_config_version::text AS config_version
       FROM public.users
      WHERE username = ANY($1::text[])
      ORDER BY username ASC
      FOR UPDATE`,
    [sorted]
  );
  return rows;
}

async function selectEffectivePermissionRowsForUsers(usernames, executor) {
  if (!usernames || !usernames.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT u.username, u.subject_id::text AS subject_id, u.status,
            ar.code AS role_code, ar.name AS role_name, ar.is_active AS role_active,
            rp.permission
       FROM public.users u
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = ANY($1::text[])
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username, ar.code, rp.permission`,
    [usernames]
  );
  return rows;
}

// ---------- 标杆撤回与沙盘归属查询（角色变更/停用/撤权同事务边界）----------
async function selectPublicBenchmarksByUsernames(usernames, executor) {
  if (!usernames || !usernames.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT id, username, account_name, position_visibility
       FROM public.accounts
      WHERE username = ANY($1::text[]) AND position_visibility <> 'private'
      ORDER BY username, id`,
    [usernames]
  );
  return rows;
}

async function privatizeBenchmarksByUsernames(client, usernames) {
  if (!usernames || !usernames.length) return [];
  const { rows } = await client.query(
    `UPDATE public.accounts
        SET position_visibility = 'private',
            position_visibility_updated_at = now(),
            updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
      WHERE username = ANY($1::text[]) AND position_visibility <> 'private'
      RETURNING id, username, account_name, position_visibility`,
    [usernames]
  );
  return rows;
}

async function selectOwnedClassroomsBySubjects(subjectIds, executor) {
  if (!subjectIds || !subjectIds.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT classroom_id, classroom_code, title, status, owner_subject_id, owner_username
       FROM public.classroom_classrooms
      WHERE owner_subject_id = ANY($1::text[])
      ORDER BY classroom_id DESC`,
    [subjectIds]
  );
  return rows;
}

// ---------- 所有者保护 ----------
async function countActiveOwners(ownerRole, executor) {
  const { rows } = await runner(executor).query(
    `SELECT COUNT(*)::int AS c FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE mr.role_code = $1 AND u.status = 'active'
        AND (mr.expires_at IS NULL OR mr.expires_at > now())`, [ownerRole]);
  return rows[0].c;
}

async function selectMemberRoleCodes(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT mr.role_code FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE u.username = $1
        AND (mr.expires_at IS NULL OR mr.expires_at > now())`, [username]);
  return rows.map(function (r) { return r.role_code; });
}

// ---------- 成员角色分配（需在事务内调用）----------
async function lockUserRow(client, username) {
  const { rows } = await client.query(
    `SELECT username, subject_id::text AS subject_id, status,
            access_config_version::text AS config_version
       FROM public.users WHERE username=$1 FOR UPDATE`, [username]);
  return rows[0] || null;
}

async function selectRoleCodesBySubject(client, username, subjectId) {
  const { rows } = await client.query(
    'SELECT role_code FROM public.auth_member_roles WHERE username=$1 AND subject_id=$2',
    [username, subjectId]);
  return rows.map(function (r) { return r.role_code; });
}

async function deleteMemberRole(client, username, subjectId, roleCode) {
  await client.query(
    'DELETE FROM public.auth_member_roles WHERE username=$1 AND subject_id=$2 AND role_code=$3',
    [username, subjectId, roleCode]);
}

async function insertMemberRole(client, row) {
  await client.query(
    `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (subject_id, role_code) DO NOTHING`,
    [row.username, row.subjectId, row.roleCode, row.source, row.grantedBy, row.expiresAt || null]);
}

async function updateMemberRoleExpiration(client, row) {
  await client.query(
    `UPDATE public.auth_member_roles
        SET expires_at = $4, granted_by = $5, granted_at = now()
      WHERE username = $1 AND subject_id = $2 AND role_code = $3`,
    [row.username, row.subjectId, row.roleCode, row.expiresAt || null, row.grantedBy || '']);
}

// 2026-11-30 二期：授权版本与登录版本解耦。
// 角色绑定、角色定义与启停只递增 access_config_version，不改 auth_version（保留有效登录会话）。
// auth_version 留给禁用、改密、重置密码、显式强制下线等安全生命周期操作。
async function bumpAccessVersion(client, username) {
  const { rows } = await client.query(
    `UPDATE public.users
        SET access_config_version = access_config_version + 1
      WHERE username=$1
      RETURNING access_config_version::text AS config_version`, [username]);
  return rows[0] ? rows[0].config_version : null;
}

async function bumpAccessVersionForUsers(client, usernames) {
  if (!usernames || !usernames.length) return;
  await client.query(
    `UPDATE public.users
        SET access_config_version = access_config_version + 1
      WHERE username = ANY($1::text[])`,
    [usernames]
  );
}

async function updateUserStatusAndBumpAuthVersion(client, username, status) {
  await client.query(
    'UPDATE public.users SET status=$2, auth_version=auth_version + 1 WHERE username=$1',
    [username, status]
  );
}

// ---------- 授权记录（独立于全站操作审计）----------
async function selectAccessAuditLogs(opts, executor) {
  const o = opts || {};
  const limit = Math.min(Math.max(parseInt(o.limit, 10) || 50, 1), 200);
  const params = [];
  const conds = [
    `(action LIKE 'access_%' OR action IN ('benchmark_privatize','classroom_handover','user_status','user_password','user_delete','user_role'))`,
  ];
  if (o.actor) { params.push(String(o.actor).trim()); conds.push('actor = $' + params.length); }
  if (o.target) { params.push(String(o.target).trim()); conds.push('target = $' + params.length); }
  if (o.action) { params.push(String(o.action).trim()); conds.push('action = $' + params.length); }
  params.push(limit);
  const { rows } = await runner(executor).query(
    `SELECT id, actor, action, target, detail, result, request_id, metadata, created_at
       FROM admin_audit_log
      WHERE ${conds.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}`,
    params
  );
  return rows;
}

// ---------- 反馈收件设置 ----------
async function selectRoutingSetting(executor) {
  const { rows } = await runner(executor).query(
    'SELECT config_version::text AS config_version, include_private, updated_by, updated_at FROM public.feedback_routing_settings WHERE id=1', []);
  return rows[0] || null;
}

async function selectRoutingRecipients(executor) {
  const { rows } = await runner(executor).query(
    `SELECT r.username, u.status FROM public.feedback_routing_recipients r
       LEFT JOIN public.users u ON u.username = r.username
      ORDER BY r.username`, []);
  return rows;
}

async function selectRoutingPreview(executor) {
  const rows = (await runner(executor).query(
    `SELECT r.username, u.status,
            (SELECT COUNT(*)::int FROM public.auth_member_roles mr
               JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
               JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
              WHERE mr.username = r.username AND mr.subject_id = u.subject_id AND rp.permission = 'feedback.handle'
                AND (mr.expires_at IS NULL OR mr.expires_at > now())) AS handle_roles
       FROM public.feedback_routing_recipients r
       LEFT JOIN public.users u ON u.username = r.username
      ORDER BY r.username`, [])).rows;
  return rows;
}

async function lockRoutingSetting(client) {
  const { rows } = await client.query(
    'SELECT config_version::text AS config_version FROM public.feedback_routing_settings WHERE id=1 FOR UPDATE');
  return rows[0] || null;
}

async function deleteRoutingRecipients(client) {
  await client.query('DELETE FROM public.feedback_routing_recipients');
}

async function insertRoutingRecipient(client, username, createdBy) {
  await client.query(
    'INSERT INTO public.feedback_routing_recipients (username, created_by) VALUES ($1,$2)',
    [username, createdBy || '']);
}

async function updateRoutingSetting(client, includePrivate, actor) {
  const { rows } = await client.query(
    `UPDATE public.feedback_routing_settings
        SET config_version = config_version + 1, include_private = $1, updated_by = $2, updated_at = now()
      WHERE id = 1
      RETURNING config_version::text AS config_version`,
    [!!includePrivate, actor || '']);
  return rows[0] ? rows[0].config_version : null;
}

// 收件人/被分派账号必须具备反馈处理能力且状态正常
async function selectCapableUsernames(usernames, executor) {
  if (!usernames || !usernames.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username FROM public.users u
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = ANY($1::text[]) AND u.status='active' AND rp.permission='feedback.handle'
        AND (mr.expires_at IS NULL OR mr.expires_at > now())`,
    [usernames]);
  return rows.map(function (r) { return r.username; });
}

async function selectEffectiveRoutRecipients(executor) {
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username
       FROM public.users u
       JOIN public.feedback_routing_recipients r ON r.username = u.username
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.status='active' AND rp.permission='feedback.handle'
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username`, []);
  return rows.map(function (r) { return r.username; });
}

async function selectActiveRoleUsernames(roleCode, executor) {
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username
       FROM public.users u
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
      WHERE u.status = 'active' AND mr.role_code = $1
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username`, [roleCode]);
  return rows.map(function (r) { return r.username; });
}

async function selectPrivateReadableUsernames(usernames, executor) {
  if (!usernames || !usernames.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username
       FROM public.users u
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = ANY($1::text[]) AND u.status = 'active' AND rp.permission = 'feedback.read_private'
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username`, [usernames]);
  return rows.map(function (r) { return r.username; });
}

module.exports = {
  upsertBuiltinRole, deleteRolePermissionsExcept, insertRolePermission,
  insertCustomRole, updateCustomRole, setCustomRoleActive,
  lockRoleRow, selectRoleByCode, selectRoleByName, selectRolesByCodes,
  selectSubjectAccess, insertAudit, selectRoles, selectMemberAccess,
  countMembers, selectMembers, selectRolesByPermission, selectMembersByPermission,
  selectRoleBoundMembers, lockUsersByUsernames, selectEffectivePermissionRowsForUsers,
  selectPublicBenchmarksByUsernames, privatizeBenchmarksByUsernames, selectOwnedClassroomsBySubjects,
  countActiveOwners, selectMemberRoleCodes,
  lockUserRow, selectRoleCodesBySubject, deleteMemberRole, insertMemberRole, updateMemberRoleExpiration,
  bumpAccessVersion, bumpAccessVersionForUsers, updateUserStatusAndBumpAuthVersion,
  selectAccessAuditLogs,
  selectRoutingSetting, selectRoutingRecipients, selectRoutingPreview, lockRoutingSetting,
  deleteRoutingRecipients, insertRoutingRecipient, updateRoutingSetting,
  selectCapableUsernames, selectEffectiveRoutRecipients,
  selectActiveRoleUsernames, selectPrivateReadableUsernames,
};

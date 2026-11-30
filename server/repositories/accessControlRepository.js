// 授权与收件设置的数据访问（2026-11-29 分层整改）
// 职责：只放 SQL 与行映射；角色并集计算、并发版本判定、审计同事务等编排留在
// server/services/accessControl.js。SQL 必须留在 repository 角色文件内（分层静态门禁强制）。
const { pool } = require('../db/connection');

function runner(executor) {
  return executor && typeof executor.query === 'function' ? executor : pool;
}

// ---------- 角色与权限（内置角色由代码同步）----------
async function upsertBuiltinRole(executor, role) {
  await runner(executor).query(
    `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
     VALUES ($1,$2,'builtin',$3,TRUE)
     ON CONFLICT (code) DO UPDATE
       SET name=EXCLUDED.name, description=EXCLUDED.description, kind='builtin', updated_at=now()`,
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

// 账号有效权限并集：只认当前主体的有效绑定，角色停用即不贡献权限
async function selectSubjectAccess(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT COALESCE(array_agg(DISTINCT ar.code) FILTER (WHERE ar.code IS NOT NULL), '{}') AS roles,
            COALESCE(array_agg(DISTINCT rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}') AS permissions
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       LEFT JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = $1`,
    [username]
  );
  return rows[0] || { roles: [], permissions: [] };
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

async function selectRoles(executor) {
  const { rows } = await runner(executor).query(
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

async function selectMemberAccess(username, executor) {
  const { rows } = await runner(executor).query(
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

async function countMembers(search, executor) {
  const params = [];
  let where = '';
  if (search) { params.push('%' + String(search).trim() + '%'); where = 'WHERE u.username ILIKE $1'; }
  const { rows } = await runner(executor).query(
    'SELECT COUNT(*)::int AS c FROM public.users u ' + where, params);
  return rows[0].c;
}

async function selectMembers(params, executor) {
  const { rows } = await runner(executor).query(
    `SELECT u.username, u.status, u.role, u.access_config_version::text AS config_version,
            COALESCE(array_agg(DISTINCT ar.code ORDER BY ar.code) FILTER (WHERE ar.code IS NOT NULL), '{}') AS roles
       FROM public.users u
       LEFT JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       LEFT JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       ${params.search ? 'WHERE u.username ILIKE $1' : ''}
      GROUP BY u.username, u.status, u.role, u.access_config_version
      ORDER BY (array_length(array_agg(DISTINCT ar.code), 1) IS NULL), u.username
      LIMIT $${params.search ? 2 : 1} OFFSET $${params.search ? 3 : 2}`,
    params.search ? ['%' + String(params.search).trim() + '%', params.limit, params.offset]
      : [params.limit, params.offset]
  );
  return rows;
}

// ---------- 权限反查 ----------
async function selectRolesByPermission(permission, executor) {
  const { rows } = await runner(executor).query(
    `SELECT ar.code, ar.name FROM public.auth_roles ar
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE ar.is_active = TRUE AND rp.permission = $1
      ORDER BY ar.code`, [permission]);
  return rows;
}

async function selectMembersByPermission(permission, executor) {
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username, u.status, mr.role_code, mr.source
       FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE rp.permission = $1
      ORDER BY u.username`, [permission]);
  return rows;
}

// ---------- 所有者保护 ----------
async function countActiveOwners(ownerRole, executor) {
  const { rows } = await runner(executor).query(
    `SELECT COUNT(*)::int AS c FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE mr.role_code = $1 AND u.status = 'active'`, [ownerRole]);
  return rows[0].c;
}

async function selectMemberRoleCodes(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT mr.role_code FROM public.auth_member_roles mr
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id
      WHERE u.username = $1`, [username]);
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
    `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (subject_id, role_code) DO NOTHING`,
    [row.username, row.subjectId, row.roleCode, row.source, row.grantedBy]);
}

async function bumpAccessVersion(client, username) {
  const { rows } = await client.query(
    `UPDATE public.users
        SET access_config_version = access_config_version + 1, auth_version = auth_version + 1
      WHERE username=$1
      RETURNING access_config_version::text AS config_version`, [username]);
  return rows[0] ? rows[0].config_version : null;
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
  const { rows } = await runner(executor).query(
    `SELECT r.username, u.status,
            (SELECT COUNT(*)::int FROM public.auth_member_roles mr
               JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
               JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
              WHERE mr.username = r.username AND mr.subject_id = u.subject_id AND rp.permission = 'feedback.handle') AS handle_roles
       FROM public.feedback_routing_recipients r
       LEFT JOIN public.users u ON u.username = r.username
      ORDER BY r.username`, []);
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
      WHERE u.username = ANY($1::text[]) AND u.status='active' AND rp.permission='feedback.handle'`,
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
      ORDER BY u.username`, [usernames]);
  return rows.map(function (r) { return r.username; });
}

module.exports = {
  upsertBuiltinRole, deleteRolePermissionsExcept, insertRolePermission,
  selectSubjectAccess, insertAudit, selectRoles, selectMemberAccess,
  countMembers, selectMembers, selectRolesByPermission, selectMembersByPermission,
  countActiveOwners, selectMemberRoleCodes,
  lockUserRow, selectRoleCodesBySubject, deleteMemberRole, insertMemberRole, bumpAccessVersion,
  selectRoutingSetting, selectRoutingRecipients, selectRoutingPreview, lockRoutingSetting,
  deleteRoutingRecipients, insertRoutingRecipient, updateRoutingSetting,
  selectCapableUsernames, selectEffectiveRoutRecipients,
  selectActiveRoleUsernames, selectPrivateReadableUsernames,
};

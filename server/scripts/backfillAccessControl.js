#!/usr/bin/env node
// 后台功能权限迁移：只读盘点 + 按旧授权回填角色（2026-11-29）
// 契约见 docs/后台功能权限研发方案_20261129.md 第 6 节「迁移分三步」的第二、三步。
//
// 用法：
//   node server/scripts/backfillAccessControl.js                 只读盘点，输出迁移前后对照（默认，不写库）
//   node server/scripts/backfillAccessControl.js --apply         按对照表写入角色绑定（不含所有者）
//   node server/scripts/backfillAccessControl.js --apply --include-admin-users
//                                                               额外把 ADMIN_USERS 候选按管理员口径回填（须站点确认）
//   node server/scripts/backfillAccessControl.js --owner <账号>   显式绑定站点所有者（写审计，单独确认）
//   --owner 可重复或用逗号分隔，一次性绑定多个所有者（如 --owner a --owner b 或 --owner a,b）
//
// 铁律：环境变量与同名重建账号都不自动获得角色；owner 必须点名，且写审计记录来源。
const { pool } = require('../db/connection');
const accessControl = require('../services/accessControl');

const args = process.argv.slice(2);
const APPLY = args.indexOf('--apply') >= 0;
const INCLUDE_ADMIN_USERS = args.indexOf('--include-admin-users') >= 0;
// --owner 可重复（或逗号分隔）指定多个站点所有者，例如 --owner a --owner b / --owner a,b
// --teacher 可重复（或逗号分隔）指定显式回填模拟沙盘教师角色（role.classroom_teacher）的授课账号
const OWNERS = [];
const TEACHERS = [];
args.forEach(function (arg, i) {
  if (arg === '--owner' || arg === '--teacher') {
    const bucket = arg === '--owner' ? OWNERS : TEACHERS;
    String(args[i + 1] || '').split(',').forEach(function (name) {
      const trimmed = name.trim();
      if (trimmed && bucket.indexOf(trimmed) < 0) bucket.push(trimmed);
    });
  }
});

function parsePermissions(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch (e) { return {}; }
}

// 旧授权 → 内置角色（只回填「保留原有能力」，不新增任何超出旧口径的权限）
function suggestedRoles(row, isAdminUserCandidate) {
  const roles = new Set();
  const perms = parsePermissions(row.permissions);
  const isAdminRole = row.role === 'admin';
  if (isAdminRole || isAdminUserCandidate) roles.add('role.system_admin');
  if (isAdminRole || isAdminUserCandidate || perms.knowledge_write || row.knowledge_enabled) {
    roles.add('role.notes_author');
    roles.add('role.research_author');
  }
  if (isAdminRole || isAdminUserCandidate || perms.content_manage) {
    roles.add('role.content_moderator');
    roles.add('role.feedback_supervisor');
    // 旧的 content_manage 能看到私密反馈（含附件）；新体系把它拆成独立授权，
    // 按「保留原有能力」原则给回填账号补上，否则迁移后现有私密反馈会谁都看不见。
    roles.add('role.feedback_private');
  }
  return Array.from(roles);
}

async function loadRows() {
  const candidates = accessControl.ownerCandidates();
  const { rows } = await pool.query(
    `SELECT username, subject_id::text AS subject_id, role, status,
            knowledge_enabled, permissions
       FROM public.users
      WHERE role = 'admin' OR knowledge_enabled = TRUE
         OR COALESCE(permissions, '{}'::jsonb) <> '{}'::jsonb
         OR username = ANY($1::text[])
      ORDER BY username`,
    [candidates.length ? candidates : ['']]
  );
  return { rows, candidates };
}

async function currentBindings() {
  const { rows } = await pool.query(
    'SELECT username, subject_id::text AS subject_id, role_code, source FROM public.auth_member_roles ORDER BY username, role_code'
  );
  const map = new Map();
  rows.forEach(function (r) {
    const key = r.username;
    if (!map.has(key)) map.set(key, { subjectId: r.subject_id, roles: [], sources: [] });
    map.get(key).roles.push(r.role_code);
    map.get(key).sources.push(r.source);
  });
  return map;
}

async function bindRoles(username, subjectId, roleCodes, source, actor) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const code of roleCodes) {
      await client.query(
        `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (subject_id, role_code) DO NOTHING`,
        [username, subjectId, code, source, actor]
      );
    }
    await client.query(
      'UPDATE public.users SET access_config_version = access_config_version + 1 WHERE username=$1',
      [username]
    );
    await accessControl.auditStrict(client, {
      actor: actor, action: 'access_backfill', target: username,
      detail: '回填角色 ' + roleCodes.join(','), metadata: { roles: roleCodes, source: source },
    });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function bindOwner(username) {
  const { rows } = await pool.query(
    'SELECT username, subject_id::text AS subject_id, status FROM public.users WHERE username=$1', [username]);
  const user = rows[0];
  if (!user) throw new Error('账号不存在：' + username + '（所有者只能绑定到当前有效账号主体）');
  if (user.status !== 'active') throw new Error('账号状态不是 active，不能作为所有者：' + username);
  await bindRoles(username, user.subject_id, [accessControl.OWNER_ROLE], 'bootstrap', 'bootstrap-script');
  return user;
}

function fmt(value) { return value === null || value === undefined || value === '' ? '-' : String(value); }

(async function main() {
  await accessControl.syncBuiltinRoles();
  const { rows, candidates } = await loadRows();
  const current = await currentBindings();
  const candidateSet = new Set(candidates);

  console.log('\n===== 旧授权盘点与回填对照（' + (APPLY ? '写入模式' : '只读模式，不写库') + '）=====');
  console.log('| 账号 | 库内角色 | 状态 | 旧能力开关 | 当前已绑定角色 | 建议绑定角色（来源） |');
  console.log('| --- | --- | --- | --- | --- | --- |');

  const plan = [];
  for (const row of rows) {
    const isCandidate = candidateSet.has(row.username) && !INCLUDE_ADMIN_USERS;
    const roles = suggestedRoles(row, false);
    const perms = parsePermissions(row.permissions);
    const legacy = [];
    if (row.knowledge_enabled) legacy.push('knowledge_enabled');
    Object.keys(perms).forEach(function (k) { if (perms[k]) legacy.push(k); });
    const existing = current.get(row.username);
    const existingRoles = existing ? existing.roles.slice().sort().join(',') : '-';
    let note = '';
    if (isCandidate) note = '（ADMIN_USERS 候选，需 --include-admin-users 确认后才回填）';
    if (row.role === 'admin') note = '（库内管理员，按运营/文章/反馈回填）';
    console.log('| ' + row.username + ' | ' + fmt(row.role) + ' | ' + fmt(row.status) + ' | '
      + (legacy.length ? legacy.join(',') : '-') + ' | ' + existingRoles + ' | '
      + (roles.length ? roles.join(',') : '（无）') + note + ' |');
    if (!isCandidate) plan.push({ username: row.username, subjectId: row.subject_id, roles: roles });
  }

  if (candidates.length) {
    console.log('\nADMIN_USERS 候选账号（只作引导/恢复来源，不自动授权）：' + candidates.join(', '));
  }
  const owners = await accessControl.countActiveOwners();
  console.log('当前有效站点所有者数量：' + owners + (owners === 0 ? '（尚未绑定，需要 --owner 显式指定）' : ''));

  // 二期只读盘点：已公开持仓标杆 & 存量模拟沙盘场次创建/负责主体
  const benchRows = (await pool.query(
    `SELECT a.id, a.username, a.account_name, a.position_visibility, u.status
       FROM public.accounts a LEFT JOIN public.users u ON u.username = a.username
      WHERE a.position_visibility <> 'private' ORDER BY a.username, a.id`
  )).rows;
  console.log('\n===== 二期只读盘点：已公开持仓标杆（' + benchRows.length + ' 条）=====');
  benchRows.forEach(function (b) {
    console.log(' - [' + b.id + '] ' + b.username + ' / ' + b.account_name + ' (' + b.position_visibility + ', 用户状态=' + fmt(b.status) + ')');
  });

  const classroomRows = (await pool.query(
    `SELECT classroom_id, classroom_code, title, status, created_by_username,
            COALESCE(owner_username, created_by_username) AS owner_username
       FROM public.classroom_classrooms ORDER BY classroom_id DESC LIMIT 50`
  )).rows;
  console.log('\n===== 二期只读盘点：模拟沙盘场次归属（最近 ' + classroomRows.length + ' 场）=====');
  classroomRows.forEach(function (c) {
    console.log(' - [' + c.classroom_id + '] ' + c.classroom_code + ' ' + c.title + ' (创建=' + c.created_by_username + ', 负责=' + c.owner_username + ', 状态=' + c.status + ')');
  });

  if (TEACHERS.length) {
    for (const teacher of TEACHERS) {
      const { rows: tRows } = await pool.query(
        'SELECT username, subject_id::text AS subject_id, status FROM public.users WHERE username=$1', [teacher]
      );
      if (!tRows[0] || tRows[0].status !== 'active') {
        throw new Error('授课账号不存在或非 active：' + teacher);
      }
      if (APPLY) {
        await bindRoles(teacher, tRows[0].subject_id, ['role.classroom_teacher'], 'manual', 'backfill-script');
        console.log('已授予模拟沙盘教师角色：' + teacher);
      } else {
        console.log('[只读预演] 将授予模拟沙盘教师角色：' + teacher);
      }
    }
  }

  if (!APPLY) {
    console.log('\n只读盘点完成，未写入任何数据。确认对照无误后加 --apply 写入。');
    await pool.end();
    return;
  }

  let changed = 0;
  for (const item of plan) {
    if (!item.roles.length) continue;
    await bindRoles(item.username, item.subjectId, item.roles, 'manual', 'backfill-script');
    changed++;
  }
  console.log('\n已回填账号数：' + changed);

  if (OWNERS.length) {
    for (const name of OWNERS) {
      const user = await bindOwner(name);
      console.log('已绑定站点所有者：' + user.username + '（subject_id ' + user.subject_id + '，来源 bootstrap）');
    }
  } else if (owners === 0) {
    console.log('提醒：仍未绑定站点所有者，后台权限管理入口不可用。确认账号后执行 --owner <账号> --apply');
  }

  await pool.end();
})().catch(function (e) {
  console.error('回填失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});

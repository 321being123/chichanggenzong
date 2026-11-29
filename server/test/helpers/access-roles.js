// 测试助手：统一授权下权限只认显式角色关系（2026-11-29）
//
// 背景：role=admin 与 ADMIN_USERS 白名单不再参与新动作裁决，所以测试不能再靠
// 「建一个 role=admin 的账号」获得后台/发布能力，必须给账号绑定内置角色。
// 这里把绑定动作收敛成一处，避免每个测试各写一遍 SQL。
'use strict';

const accessControl = require('../../services/accessControl');

// 常用动作清单：直接喂给 feedbackService.actorFromGrants() 构造测试操作者
const GRANTS = {
  // 反馈主管 + 发布回写 + 内容审核（覆盖绝大多数后台反馈用例）
  contentManager: [
    'feedback.read', 'feedback.read_private', 'feedback.handle', 'feedback.assign',
    'feedback.moderate', 'feedback.update_status', 'feedback.release', 'articles.moderate',
  ],
  // 仅处理员：只能看未分派与本人负责、领取与回复，不含分派/审核/状态
  agent: ['feedback.read', 'feedback.handle'],
  // 仅反馈查看
  reader: ['feedback.read'],
};

async function grantRoles(pool, username, roleCodes) {
  await accessControl.syncBuiltinRoles();
  const { rows } = await pool.query(
    'SELECT subject_id::text AS s FROM public.users WHERE username=$1', [username]);
  if (!rows[0]) throw new Error('测试账号不存在：' + username);
  for (const code of roleCodes) {
    await pool.query(
      `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source)
       VALUES ($1,$2,$3,'manual') ON CONFLICT (subject_id, role_code) DO NOTHING`,
      [username, rows[0].s, code]);
  }
}

// 后台运营/发布类测试账号：系统管理员含 ops.manage、users.manage、feedback.release 等
async function grantSystemAdmin(pool, username) {
  return grantRoles(pool, username, ['role.system_admin']);
}

module.exports = { GRANTS, grantRoles, grantSystemAdmin };

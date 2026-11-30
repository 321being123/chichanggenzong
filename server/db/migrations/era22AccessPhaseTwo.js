// 234：权限二期 —— 自定义角色版本列与模拟沙盘场次当前负责主体（2026-11-30）
// 契约见 docs/后台功能权限研发方案_20261129.md 第 9.1、9.3.1、9.4 节。
// 纯结构与归属回填增量：全部 DDL 幂等可重跑，不执行 CREATE SCHEMA。
// 1) public.auth_roles 增加 config_version / created_by / updated_by，支持自定义角色并发校验与审计追溯。
// 2) public.classroom_classrooms 增加 owner_subject_id / owner_username，保留 created_by_* 作为不可变创建记录，
//    存量场次按 created_by_* 回填，后续站点所有者可通过专用接管入口变更当前负责教师。
const { pool: defaultPool } = require('../connection');

async function migration240AccessPhaseTwo(dbPool = defaultPool) {
  await dbPool.query(`
    ALTER TABLE public.auth_roles
      ADD COLUMN IF NOT EXISTS config_version BIGINT NOT NULL DEFAULT 1;
    ALTER TABLE public.auth_roles
      ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT '';
    ALTER TABLE public.auth_roles
      ADD COLUMN IF NOT EXISTS updated_by TEXT NOT NULL DEFAULT '';

    ALTER TABLE public.classroom_classrooms
      ADD COLUMN IF NOT EXISTS owner_subject_id TEXT;
    ALTER TABLE public.classroom_classrooms
      ADD COLUMN IF NOT EXISTS owner_username TEXT;

    UPDATE public.classroom_classrooms
       SET owner_subject_id = COALESCE(owner_subject_id, created_by_subject_id),
           owner_username = COALESCE(owner_username, created_by_username)
     WHERE owner_subject_id IS NULL OR owner_username IS NULL;

    ALTER TABLE public.classroom_classrooms
      ALTER COLUMN owner_subject_id SET NOT NULL;
    ALTER TABLE public.classroom_classrooms
      ALTER COLUMN owner_username SET NOT NULL;

    CREATE INDEX IF NOT EXISTS ix_classroom_classrooms_owner_subject
      ON public.classroom_classrooms (owner_subject_id, created_at DESC);
  `);
}

module.exports = {
  migration240AccessPhaseTwo,
};

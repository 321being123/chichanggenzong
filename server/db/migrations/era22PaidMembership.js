// 242：付费社群会员年度授权、手机号登记与核对批次（2026-12-01）
// 契约见 docs/后台功能权限研发方案_20261129.md 第 11 节（#paid-community-membership-design）。
// 纯结构与幂等种子增量：全部 DDL 可重跑，不执行 CREATE SCHEMA。
// 1) public.users 增补 phone / phone_verified_at（不设未核验全局唯一硬锁，避免手填错号阻塞真机主）。
// 2) public.auth_member_roles 增补 expires_at 并扩展 source 支持 'membership'；
//    以 kind='custom' 首次幂等初始化「付费会员」（custom.paid_member，默认含 benchmark.view），
//    后续管理员在后台对自定义角色的权限调整不会被启动同步或迁移重跑覆盖。
// 3) 新建 public.auth_membership_batches 与 public.auth_membership_claims 支撑年度群链接与单人免审码。
const { pool: defaultPool } = require('../connection');

async function migration242PaidCommunityMembership(dbPool = defaultPool) {
  await dbPool.query(`
    ALTER TABLE public.users
      ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
    ALTER TABLE public.users
      ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;

    CREATE INDEX IF NOT EXISTS idx_users_phone_nonempty
      ON public.users (phone)
      WHERE phone <> '';

    ALTER TABLE public.auth_member_roles
      ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

    ALTER TABLE public.auth_member_roles
      DROP CONSTRAINT IF EXISTS auth_member_roles_source_check;
    ALTER TABLE public.auth_member_roles
      ADD CONSTRAINT auth_member_roles_source_check
      CHECK (source IN ('manual','bootstrap','membership'));

    CREATE INDEX IF NOT EXISTS idx_auth_member_roles_expires
      ON public.auth_member_roles (expires_at)
      WHERE expires_at IS NOT NULL;

    WITH inserted_role AS (
      INSERT INTO public.auth_roles (code, name, kind, description, is_active, config_version, created_by, updated_by)
      VALUES (
        'custom.paid_member',
        '付费会员',
        'custom',
        '付费社群年度会员角色（默认包含仓位对比与标杆对比，可在后台角色管理中按需增减前台功能权限）。',
        TRUE,
        1,
        'migration_242',
        'migration_242'
      )
      ON CONFLICT (code) DO NOTHING
      RETURNING code
    )
    INSERT INTO public.auth_role_permissions (role_code, permission)
    SELECT code, 'benchmark.view' FROM inserted_role
    ON CONFLICT (role_code, permission) DO NOTHING;

    CREATE TABLE IF NOT EXISTS public.auth_membership_batches (
      id BIGSERIAL PRIMARY KEY,
      batch_code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      role_code TEXT NOT NULL DEFAULT 'custom.paid_member' REFERENCES public.auth_roles(code) ON DELETE RESTRICT,
      membership_expires_at TIMESTAMPTZ NOT NULL,
      require_approval BOOLEAN NOT NULL DEFAULT TRUE,
      max_uses INTEGER NOT NULL CHECK (max_uses > 0),
      claimed_count INTEGER NOT NULL DEFAULT 0 CHECK (claimed_count >= 0),
      link_expires_at TIMESTAMPTZ NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      config_version BIGINT NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_auth_membership_batches_active
      ON public.auth_membership_batches (is_active, created_at DESC);

    CREATE TABLE IF NOT EXISTS public.auth_membership_claims (
      id BIGSERIAL PRIMARY KEY,
      batch_id BIGINT NOT NULL REFERENCES public.auth_membership_batches(id) ON DELETE RESTRICT,
      username TEXT NOT NULL REFERENCES public.users(username) ON DELETE CASCADE,
      subject_id UUID NOT NULL,
      submitted_phone TEXT NOT NULL,
      submitted_nickname TEXT NOT NULL,
      registration_mode TEXT NOT NULL DEFAULT 'existing' CHECK (registration_mode IN ('new_user','existing')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','revoked')),
      granted_expires_at TIMESTAMPTZ,
      had_prior_binding BOOLEAN NOT NULL DEFAULT FALSE,
      prev_expires_at TIMESTAMPTZ,
      reviewed_by TEXT NOT NULL DEFAULT '',
      reviewed_at TIMESTAMPTZ,
      review_note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT auth_membership_claims_batch_subject_key UNIQUE (batch_id, subject_id)
    );
    CREATE INDEX IF NOT EXISTS idx_auth_membership_claims_batch_status
      ON public.auth_membership_claims (batch_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_auth_membership_claims_phone
      ON public.auth_membership_claims (submitted_phone);
  `);
}

module.exports = {
  migration242PaidCommunityMembership,
};

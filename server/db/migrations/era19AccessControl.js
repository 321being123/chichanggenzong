// 218：后台功能权限 —— 角色、角色—权限、账号主体—角色绑定，以及反馈负责人/待办与收件设置（2026-11-29）
// 契约见 docs/后台功能权限研发方案_20261129.md 第 6 节。
// 纯结构增量：不回写任何存量业务事实；全部 DDL 幂等可重跑，不执行 CREATE SCHEMA。
// 内置角色的权限清单以代码登记为准（server/services/accessControl.js），本迁移只建关系表并补配置版本列；
// 角色与权限的 seed 由启动同步完成，避免「代码一套、库一套」两处事实漂移。
// 回滚兼容：新增列均有默认值；feedback 待办字段默认 none，旧代码只读原字段不受影响。
const { pool } = require('../connection');

async function migration218AccessControl() {
  await pool.query(`
    -- 角色：内置角色权限由代码定义，本表保存稳定编码、可读说明与启停状态
    CREATE TABLE IF NOT EXISTS public.auth_roles (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'builtin' CHECK (kind IN ('builtin','custom')),
      description TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- 角色—权限：一项角色拥有的一个动作权限
    CREATE TABLE IF NOT EXISTS public.auth_role_permissions (
      role_code TEXT NOT NULL REFERENCES public.auth_roles(code) ON DELETE CASCADE,
      permission TEXT NOT NULL,
      granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (role_code, permission)
    );

    -- 账号主体—角色：绑定不可复用的 subject_id；同名重建账号拿到的是新主体，不会继承旧授权
    CREATE TABLE IF NOT EXISTS public.auth_member_roles (
      id BIGSERIAL PRIMARY KEY,
      username TEXT NOT NULL REFERENCES public.users(username) ON DELETE CASCADE,
      subject_id UUID NOT NULL,
      role_code TEXT NOT NULL REFERENCES public.auth_roles(code) ON DELETE RESTRICT,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','bootstrap')),
      granted_by TEXT NOT NULL DEFAULT '',
      granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT auth_member_roles_subject_role_key UNIQUE (subject_id, role_code)
    );
    CREATE INDEX IF NOT EXISTS idx_auth_member_roles_username ON public.auth_member_roles(username);
    CREATE INDEX IF NOT EXISTS idx_auth_member_roles_role ON public.auth_member_roles(role_code);

    -- 账号角色配置版本：成员分配提交时校验，冲突后提示刷新核对再保存
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS access_config_version BIGINT NOT NULL DEFAULT 1;

    -- 反馈负责人与待办：待处理水位按最后一条纳入待办的留言推进
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS assignee_username TEXT REFERENCES public.users(username) ON DELETE SET NULL;
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS assignee_subject_id UUID;
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS assigned_by TEXT NOT NULL DEFAULT '';
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS todo_state TEXT NOT NULL DEFAULT 'none';
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS todo_watermark BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS todo_round INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE public.feedbacks ADD COLUMN IF NOT EXISTS todo_done_at TIMESTAMPTZ;

    ALTER TABLE public.feedbacks DROP CONSTRAINT IF EXISTS feedbacks_todo_state_check;
    ALTER TABLE public.feedbacks ADD CONSTRAINT feedbacks_todo_state_check
      CHECK (todo_state IN ('none','pending','done'));

    CREATE INDEX IF NOT EXISTS idx_feedbacks_todo_pending
      ON public.feedbacks(updated_at DESC, id DESC)
      WHERE todo_state = 'pending';
    CREATE INDEX IF NOT EXISTS idx_feedbacks_assignee_todo
      ON public.feedbacks(assignee_username, todo_state, updated_at DESC)
      WHERE assignee_username IS NOT NULL;

    -- 反馈待领收件设置：单行配置（含配置版本）＋有权收件的账号清单
    CREATE TABLE IF NOT EXISTS public.feedback_routing_settings (
      id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      config_version BIGINT NOT NULL DEFAULT 1,
      include_private BOOLEAN NOT NULL DEFAULT FALSE,
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO public.feedback_routing_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS public.feedback_routing_recipients (
      username TEXT PRIMARY KEY REFERENCES public.users(username) ON DELETE CASCADE,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

module.exports = { migration218AccessControl, migration219ArticleKind };

// 219：文章栏目类型（投资笔记 / 研究讨论），写作与发布分权的前提（2026-11-29）
// 回填口径按方案第 4.2 节：已有结构化实体关联的文章归入研究讨论，关联为空的归入投资笔记。
// 只回填一次（新增列默认 note 时才动），重复执行不会覆盖后续手工调整。
async function migration219ArticleKind() {
  await pool.query(`
    ALTER TABLE public.articles ADD COLUMN IF NOT EXISTS article_kind TEXT NOT NULL DEFAULT 'note';
    ALTER TABLE public.articles DROP CONSTRAINT IF EXISTS articles_article_kind_check;
    ALTER TABLE public.articles ADD CONSTRAINT articles_article_kind_check
      CHECK (article_kind IN ('note','research'));

    CREATE INDEX IF NOT EXISTS idx_articles_author_kind_status
      ON public.articles(author_username, article_kind, status);
  `);
  // 历史关联异常单列：研究候选（有实体关联）但作者已注销的行不改归属，只统计留给迁移报告
  await pool.query(`
    UPDATE public.articles a SET article_kind = 'research'
     WHERE a.article_kind = 'note'
       AND EXISTS (SELECT 1 FROM public.article_entity_links l WHERE l.article_id = a.id)
  `);
}

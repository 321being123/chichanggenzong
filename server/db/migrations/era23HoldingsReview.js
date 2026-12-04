// 246：社群会员持仓分析首版（2026-12-04；整合时由原分支 245 顺延为 246）
// 契约见 docs/后台功能权限研发方案_20261129.md 第 12 节（#paid-member-holdings-review-design）。
// 纯结构与幂等种子增量：全部 DDL 可重跑，不执行 CREATE SCHEMA。
// 1) 扩展 public.notifications.target_kind 允许 'holdings_review_report' 与 'holdings_review_workbench'；
// 2) public.auth_membership_batches 增补 coverage_year（可空，兼容存量批次）；
// 3) 首次幂等向 custom.paid_member 授予 holdings_review.submit；
// 4) 新建 holdings_review_periods / holdings_review_requests / holdings_review_reports / holdings_review_events。
const { pool: defaultPool } = require('../connection');

async function migration246HoldingsReview(dbPool = defaultPool) {
  await dbPool.query(`
    ALTER TABLE public.notifications
      DROP CONSTRAINT IF EXISTS notifications_target_kind_check;
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_target_kind_check
      CHECK (target_kind IN (
        'none','feedback','notification','article_comment','article',
        'holdings_review_report','holdings_review_workbench'
      ));

    CREATE INDEX IF NOT EXISTS idx_notifications_holdings_review_target
      ON public.notifications (target_id)
      WHERE target_kind IN ('holdings_review_report','holdings_review_workbench');

    ALTER TABLE public.auth_membership_batches
      ADD COLUMN IF NOT EXISTS coverage_year INTEGER;

    INSERT INTO public.auth_role_permissions (role_code, permission)
    SELECT code, 'holdings_review.submit'
      FROM public.auth_roles
     WHERE code = 'custom.paid_member'
    ON CONFLICT (role_code, permission) DO NOTHING;

    CREATE TABLE IF NOT EXISTS public.holdings_review_periods (
      id BIGSERIAL PRIMARY KEY,
      subject_id UUID NOT NULL,
      username TEXT NOT NULL REFERENCES public.users(username) ON DELETE CASCADE,
      coverage_year INTEGER NOT NULL CHECK (coverage_year >= 2020 AND coverage_year <= 2100),
      starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL,
      quota_limit INTEGER NOT NULL DEFAULT 2 CHECK (quota_limit = 2),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
      source TEXT NOT NULL DEFAULT 'membership_claim' CHECK (source IN ('membership_claim','manual_grant')),
      source_claim_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      evidence_note TEXT NOT NULL DEFAULT '',
      granted_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT holdings_review_periods_window_check CHECK (ends_at > starts_at),
      CONSTRAINT holdings_review_periods_subject_year_key UNIQUE (subject_id, coverage_year)
    );
    CREATE INDEX IF NOT EXISTS idx_holdings_review_periods_subject_active
      ON public.holdings_review_periods (subject_id, status, starts_at, ends_at);

    CREATE TABLE IF NOT EXISTS public.holdings_review_requests (
      id BIGSERIAL PRIMARY KEY,
      subject_id UUID NOT NULL,
      username TEXT NOT NULL REFERENCES public.users(username) ON DELETE CASCADE,
      period_id BIGINT NOT NULL REFERENCES public.holdings_review_periods(id) ON DELETE RESTRICT,
      coverage_year INTEGER NOT NULL,
      client_request_id TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN (
        'submitted','in_review','needs_info','published','withdrawn','declined'
      )),
      paused_by_revocation BOOLEAN NOT NULL DEFAULT FALSE,
      paused_reason TEXT NOT NULL DEFAULT '',
      quota_consumed BOOLEAN NOT NULL DEFAULT TRUE,
      quota_refunded BOOLEAN NOT NULL DEFAULT FALSE,
      quota_refunded_at TIMESTAMPTZ,
      quota_refund_reason TEXT NOT NULL DEFAULT '',
      assigned_handler_subject_id UUID,
      assigned_handler_username TEXT NOT NULL DEFAULT '',
      claimed_at TIMESTAMPTZ,
      member_note TEXT NOT NULL DEFAULT '',
      supplement_note TEXT NOT NULL DEFAULT '',
      supplement_updated_at TIMESTAMPTZ,
      supplement_updated_by TEXT NOT NULL DEFAULT '',
      needs_info_prompt TEXT NOT NULL DEFAULT '',
      decline_reason TEXT NOT NULL DEFAULT '',
      selected_accounts_count INTEGER NOT NULL DEFAULT 0,
      excluded_accounts_count INTEGER NOT NULL DEFAULT 0,
      snapshot_version TEXT NOT NULL DEFAULT '',
      snapshot_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      snapshot_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      member_scope_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      consent_version TEXT NOT NULL DEFAULT 'v1',
      consented_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      draft_revision INTEGER NOT NULL DEFAULT 0,
      draft_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      draft_financial_baselines JSONB NOT NULL DEFAULT '[]'::jsonb,
      draft_updated_by TEXT NOT NULL DEFAULT '',
      draft_updated_at TIMESTAMPTZ,
      latest_report_version INTEGER NOT NULL DEFAULT 0,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT holdings_review_requests_subject_req_key UNIQUE (subject_id, client_request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_holdings_review_requests_one_open_per_subject
      ON public.holdings_review_requests (subject_id)
      WHERE status IN ('submitted','in_review','needs_info');
    CREATE INDEX IF NOT EXISTS idx_holdings_review_requests_period
      ON public.holdings_review_requests (period_id, quota_consumed, quota_refunded);
    CREATE INDEX IF NOT EXISTS idx_holdings_review_requests_workbench
      ON public.holdings_review_requests (status, assigned_handler_subject_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_holdings_review_requests_subject_created
      ON public.holdings_review_requests (subject_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS public.holdings_review_reports (
      id BIGSERIAL PRIMARY KEY,
      request_id BIGINT NOT NULL REFERENCES public.holdings_review_requests(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK (version >= 1),
      revision_kind TEXT NOT NULL DEFAULT 'initial' CHECK (revision_kind IN ('initial','errata','reassessment')),
      content_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      financial_baselines JSONB NOT NULL DEFAULT '[]'::jsonb,
      published_by_subject_id UUID,
      published_by_username TEXT NOT NULL DEFAULT '',
      published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT holdings_review_reports_req_ver_key UNIQUE (request_id, version)
    );
    CREATE INDEX IF NOT EXISTS idx_holdings_review_reports_request_ver
      ON public.holdings_review_reports (request_id, version DESC);

    CREATE TABLE IF NOT EXISTS public.holdings_review_events (
      id BIGSERIAL PRIMARY KEY,
      request_id BIGINT NOT NULL REFERENCES public.holdings_review_requests(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor_subject_id UUID,
      actor_username TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_holdings_review_events_request
      ON public.holdings_review_events (request_id, id DESC);
  `);
}

module.exports = {
  migration246HoldingsReview,
};

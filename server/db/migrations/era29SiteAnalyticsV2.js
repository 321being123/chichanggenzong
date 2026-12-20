// 小站概览与运营分析 2.0（迁移 260）：
// 1. public.users 增加账号级统计退出偏好与偏好版本（随 resolveSessionUser / /api/me 一并读取）；
// 2. ops.site_events 扩展事件白名单、键版本、功能/动作/结果/关联摘要、环境与人员分类、毫秒级起止时间列；
// 3. 新增 ops.site_user_feature_daily（上海自然日 × 键版本 × 主体 × 功能 × 内部口径 × 指标版本派生汇总）、
//    ops.site_analytics_rollup_state、ops.site_analytics_daily_coverage、ops.site_analytics_internal_overrides、
//    ops.site_analytics_deleted_subjects（删号防复活墓碑）。
const { pool } = require('../connection');

async function ensureOpsSchema(client) {
  const { rows } = await client.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = 'ops'");
  if (!rows.length) {
    await client.query('CREATE SCHEMA ops');
  }
}

async function migration260SiteAnalyticsV2() {
  await ensureOpsSchema(pool);
  await pool.query(`
    ALTER TABLE public.users
      ADD COLUMN IF NOT EXISTS analytics_opt_out BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS analytics_opt_out_updated_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS analytics_pref_version INTEGER NOT NULL DEFAULT 1;

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='chk_users_analytics_pref_version') THEN
        ALTER TABLE public.users
          ADD CONSTRAINT chk_users_analytics_pref_version CHECK (analytics_pref_version >= 1);
      END IF;
    END $$;

    ALTER TABLE ops.site_events
      DROP CONSTRAINT IF EXISTS site_events_event_name_check;
    ALTER TABLE ops.site_events
      ADD CONSTRAINT site_events_event_name_check CHECK (event_name IN (
        'page_view','engagement','detail_open','filter_apply','register_view',
        'register_submit','register_success','watchlist_add_success','import_result','telemetry_init',
        'feature_action','feature_result'
      ));

    ALTER TABLE ops.site_events
      ADD COLUMN IF NOT EXISTS subject_key_version INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS feature_key TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS action_key TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS result_status TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS failure_category TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS flow_ref_hash TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS target_type TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS target_ref_hash TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS env_class TEXT NOT NULL DEFAULT 'prod',
      ADD COLUMN IF NOT EXISTS actor_class TEXT NOT NULL DEFAULT 'external',
      ADD COLUMN IF NOT EXISTS classification_reason TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS classification_rule_version INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS duration_ms INTEGER,
      ADD COLUMN IF NOT EXISTS segment_seq INTEGER,
      ADD COLUMN IF NOT EXISTS attempt_id TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS cohort_membership_at_event TEXT,
      ADD COLUMN IF NOT EXISTS cohort_learner_at_event TEXT;

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='chk_site_events_env_class') THEN
        ALTER TABLE ops.site_events
          ADD CONSTRAINT chk_site_events_env_class CHECK (env_class IN ('prod','non_prod','admin_page','anomaly'));
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='chk_site_events_actor_class') THEN
        ALTER TABLE ops.site_events
          ADD CONSTRAINT chk_site_events_actor_class CHECK (actor_class IN ('external','internal_staff','internal_list','unknown'));
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='chk_site_events_duration_ms') THEN
        ALTER TABLE ops.site_events
          ADD CONSTRAINT chk_site_events_duration_ms CHECK (duration_ms IS NULL OR (duration_ms >= 0 AND duration_ms <= 3600000));
      END IF;
    END $$;

    CREATE INDEX IF NOT EXISTS idx_site_events_received_cursor
      ON ops.site_events(received_at ASC, event_id ASC);
    CREATE INDEX IF NOT EXISTS idx_site_events_feature_time
      ON ops.site_events(feature_key, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_site_events_user_keyver_time
      ON ops.site_events(subject_key_version, user_key, occurred_at DESC);

    CREATE TABLE IF NOT EXISTS ops.site_user_feature_daily (
      biz_date DATE NOT NULL,
      subject_key_version INTEGER NOT NULL,
      user_key TEXT NOT NULL,
      feature_key TEXT NOT NULL,
      traffic_scope TEXT NOT NULL CHECK (traffic_scope IN ('exclude_internal','include_internal')),
      metric_version INTEGER NOT NULL DEFAULT 2 CHECK (metric_version >= 1),
      event_count INTEGER NOT NULL DEFAULT 0 CHECK (event_count >= 0),
      action_count INTEGER NOT NULL DEFAULT 0 CHECK (action_count >= 0),
      visit_starts INTEGER NOT NULL DEFAULT 0 CHECK (visit_starts >= 0),
      page_view_count INTEGER NOT NULL DEFAULT 0 CHECK (page_view_count >= 0),
      effective_ms BIGINT NOT NULL DEFAULT 0 CHECK (effective_ms >= 0),
      is_visited BOOLEAN NOT NULL DEFAULT false,
      is_effective_active BOOLEAN NOT NULL DEFAULT false,
      is_key_completed BOOLEAN NOT NULL DEFAULT false,
      success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0),
      failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
      first_event_at TIMESTAMPTZ,
      last_event_at TIMESTAMPTZ,
      first_feature_use_at TIMESTAMPTZ,
      membership_at_day TEXT NOT NULL DEFAULT 'unknown' CHECK (membership_at_day IN ('member','non_member','unknown')),
      learner_at_day TEXT NOT NULL DEFAULT 'unknown' CHECK (learner_at_day IN ('learner','non_learner','unknown')),
      coverage_status TEXT NOT NULL DEFAULT 'complete',
      computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      watermark_received_at TIMESTAMPTZ,
      PRIMARY KEY (biz_date, subject_key_version, user_key, feature_key, traffic_scope, metric_version)
    );
    CREATE INDEX IF NOT EXISTS idx_site_uf_daily_date_scope
      ON ops.site_user_feature_daily(biz_date DESC, traffic_scope, metric_version, feature_key);
    CREATE INDEX IF NOT EXISTS idx_site_uf_daily_subject
      ON ops.site_user_feature_daily(subject_key_version, user_key, biz_date DESC);

    CREATE TABLE IF NOT EXISTS ops.site_analytics_rollup_state (
      metric_version INTEGER PRIMARY KEY,
      published_received_at TIMESTAMPTZ,
      published_event_id TEXT NOT NULL DEFAULT '',
      cursor_received_at TIMESTAMPTZ,
      cursor_event_id TEXT NOT NULL DEFAULT '',
      pending_recompute_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
      last_run_at TIMESTAMPTZ,
      last_success_at TIMESTAMPTZ,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO ops.site_analytics_rollup_state (metric_version)
      VALUES (2) ON CONFLICT (metric_version) DO NOTHING;

    CREATE TABLE IF NOT EXISTS ops.site_analytics_daily_coverage (
      biz_date DATE NOT NULL,
      metric_version INTEGER NOT NULL DEFAULT 2,
      coverage_status TEXT NOT NULL DEFAULT 'complete' CHECK (coverage_status IN ('complete','partial','gap','purged')),
      reason TEXT NOT NULL DEFAULT '',
      earliest_received_at TIMESTAMPTZ,
      latest_received_at TIMESTAMPTZ,
      purged_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (biz_date, metric_version)
    );

    CREATE TABLE IF NOT EXISTS ops.site_analytics_internal_overrides (
      override_id BIGSERIAL PRIMARY KEY,
      subject_key_version INTEGER NOT NULL,
      user_key TEXT NOT NULL,
      valid_from TIMESTAMPTZ NOT NULL,
      valid_to TIMESTAMPTZ,
      actor_class TEXT NOT NULL CHECK (actor_class IN ('external','internal_staff','internal_list')),
      reason TEXT NOT NULL DEFAULT '',
      operator_username TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_site_analytics_overrides_subject
      ON ops.site_analytics_internal_overrides(subject_key_version, user_key, valid_from DESC);

    CREATE TABLE IF NOT EXISTS ops.site_analytics_deleted_subjects (
      subject_key_version INTEGER NOT NULL,
      user_key TEXT NOT NULL,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (subject_key_version, user_key)
    );
  `);
}

// 迁移 261：客户端相对耗时事件 perf_timing（12.2）。仅放宽事件名白名单，不改列或索引。
async function migration261SitePerfTimingEvent() {
  await pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'site_events_event_name_check') THEN
        ALTER TABLE ops.site_events DROP CONSTRAINT site_events_event_name_check;
      END IF;
      ALTER TABLE ops.site_events ADD CONSTRAINT site_events_event_name_check CHECK (event_name IN (
        'page_view','engagement','detail_open','filter_apply','register_view',
        'register_submit','register_success','watchlist_add_success','import_result','telemetry_init',
        'feature_action','feature_result','perf_timing'
      ));
    END $$;
  `);
}

module.exports = {
  migration260SiteAnalyticsV2,
  migration261SitePerfTimingEvent,
};

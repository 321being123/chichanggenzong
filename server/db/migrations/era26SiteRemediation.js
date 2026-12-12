// 全站一次性整改（2026-12-12）数据持久化迁移（250–254）
// 原则：
//   1) 全部幂等（IF NOT EXISTS / DROP CONSTRAINT IF EXISTS），禁止无条件 CREATE SCHEMA；
//   2) 严格保留旧版读取与回退兼容，不删除旧列或收紧旧写路径。
'use strict';

async function migration250PbReconcileSamples(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ops.pb_reconcile_samples (
      sample_id BIGSERIAL PRIMARY KEY,
      market TEXT NOT NULL CHECK (market IN ('CN', 'HK')),
      week_start DATE NOT NULL,
      algorithm_version TEXT NOT NULL DEFAULT 'v1',
      cutoff_month TEXT NOT NULL,
      instrument_id BIGINT NOT NULL,
      reason TEXT NOT NULL,
      ordinal INT NOT NULL CHECK (ordinal >= 1),
      run_id TEXT,
      candidate_digest TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_pb_reconcile_samples_round
        UNIQUE (market, week_start, algorithm_version, cutoff_month, instrument_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pb_reconcile_samples_market_week
      ON ops.pb_reconcile_samples (market, week_start DESC, ordinal ASC);
    CREATE INDEX IF NOT EXISTS idx_pb_reconcile_samples_market_year
      ON ops.pb_reconcile_samples (market, created_at DESC, instrument_id);
  `);
}

async function migration251SecurityEventSubscriptions(pool) {
  await pool.query(`
    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS subscription_revision INT NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS public.security_event_subscriptions (
      id BIGSERIAL PRIMARY KEY,
      subject_id UUID NOT NULL REFERENCES public.users(subject_id) ON DELETE CASCADE,
      scope TEXT NOT NULL CHECK (scope IN ('holdings', 'watchlist', 'instrument')),
      instrument_id BIGINT REFERENCES core.instruments(instrument_id) ON DELETE CASCADE,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('announcement', 'dividend', 'bond_date')),
      minimum_level TEXT NOT NULL DEFAULT 'normal' CHECK (minimum_level IN ('normal', 'important')),
      rule_version INT NOT NULL DEFAULT 1 CHECK (rule_version >= 1),
      effective_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chk_security_event_subscriptions_scope_instrument CHECK (
        (scope = 'instrument' AND instrument_id IS NOT NULL)
        OR (scope <> 'instrument' AND instrument_id IS NULL)
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_security_event_sub_with_inst
      ON public.security_event_subscriptions (subject_id, scope, instrument_id, event_kind)
      WHERE instrument_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_security_event_sub_no_inst
      ON public.security_event_subscriptions (subject_id, scope, event_kind)
      WHERE instrument_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_security_event_sub_subject
      ON public.security_event_subscriptions (subject_id, scope, event_kind);
    CREATE INDEX IF NOT EXISTS idx_security_event_sub_inst
      ON public.security_event_subscriptions (instrument_id, event_kind)
      WHERE instrument_id IS NOT NULL;

    ALTER TABLE public.notifications
      DROP CONSTRAINT IF EXISTS notifications_type_check;
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_type_check
      CHECK (type IN ('feedback', 'system', 'comment', 'article', 'security_event'));

    ALTER TABLE public.notifications
      DROP CONSTRAINT IF EXISTS notifications_target_kind_check;
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_target_kind_check
      CHECK (target_kind IN (
        'none', 'feedback', 'notification', 'article_comment', 'article',
        'holdings_review_report', 'holdings_review_workbench',
        'course_homework_review', 'course_homework_workbench',
        'security'
      ));
  `);
}

async function migration252ResearchEntries(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.research_entries (
      id BIGSERIAL PRIMARY KEY,
      subject_id UUID NOT NULL REFERENCES public.users(subject_id) ON DELETE CASCADE,
      instrument_id BIGINT NOT NULL REFERENCES core.instruments(instrument_id) ON DELETE RESTRICT,
      revision INT NOT NULL DEFAULT 1 CHECK (revision >= 1),
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      review_on DATE,
      state TEXT NOT NULL DEFAULT 'pending_review'
        CHECK (state IN ('pending_review', 'reviewed', 'archived')),
      title TEXT NOT NULL DEFAULT '',
      latest_body TEXT NOT NULL DEFAULT '',
      latest_evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      client_request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_research_entries_subject_req UNIQUE (subject_id, client_request_id),
      CONSTRAINT chk_research_entries_evidence_array CHECK (jsonb_typeof(latest_evidence_refs) = 'array')
    );
    CREATE INDEX IF NOT EXISTS idx_research_entries_subject_review
      ON public.research_entries (subject_id, review_on ASC NULLS LAST, id DESC);
    CREATE INDEX IF NOT EXISTS idx_research_entries_subject_inst
      ON public.research_entries (subject_id, instrument_id, recorded_at DESC);

    CREATE TABLE IF NOT EXISTS public.research_entry_versions (
      entry_id BIGINT NOT NULL REFERENCES public.research_entries(id) ON DELETE CASCADE,
      revision INT NOT NULL CHECK (revision >= 1),
      kind TEXT NOT NULL CHECK (kind IN ('initial', 'revision', 'review')),
      body TEXT NOT NULL DEFAULT '',
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      next_review_on DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      client_request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      PRIMARY KEY (entry_id, revision),
      CONSTRAINT uq_research_entry_versions_req UNIQUE (entry_id, client_request_id),
      CONSTRAINT chk_research_entry_versions_evidence_array CHECK (jsonb_typeof(evidence_refs) = 'array')
    );
  `);
}

async function migration253CourseLessonCaseLinks(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.course_lesson_case_links (
      id BIGSERIAL PRIMARY KEY,
      lesson_id BIGINT NOT NULL REFERENCES public.course_lessons(id) ON DELETE CASCADE,
      sort_order INT NOT NULL CHECK (sort_order >= 0),
      kind TEXT NOT NULL CHECK (kind IN ('security', 'classroom')),
      instrument_id BIGINT REFERENCES core.instruments(instrument_id) ON DELETE RESTRICT,
      classroom_id BIGINT REFERENCES public.classroom_classrooms(classroom_id) ON DELETE RESTRICT,
      as_of_date DATE,
      label TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_course_lesson_case_links_order UNIQUE (lesson_id, sort_order),
      CONSTRAINT chk_course_lesson_case_links_target CHECK (
        (kind = 'security' AND instrument_id IS NOT NULL AND classroom_id IS NULL)
        OR (kind = 'classroom' AND classroom_id IS NOT NULL AND instrument_id IS NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS idx_course_lesson_case_links_lesson
      ON public.course_lesson_case_links (lesson_id, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_course_lesson_case_links_classroom
      ON public.course_lesson_case_links (classroom_id)
      WHERE classroom_id IS NOT NULL;
  `);
}

async function migration254DisplayPreferencesRevision(pool) {
  await pool.query(`
    ALTER TABLE public.user_display_preferences
      ADD COLUMN IF NOT EXISTS filter_revisions JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE public.user_display_preferences
      DROP CONSTRAINT IF EXISTS chk_user_display_preferences_filter_revisions_object;
    ALTER TABLE public.user_display_preferences
      ADD CONSTRAINT chk_user_display_preferences_filter_revisions_object
      CHECK (jsonb_typeof(filter_revisions) = 'object');
  `);
}

module.exports = {
  migration250PbReconcileSamples,
  migration251SecurityEventSubscriptions,
  migration252ResearchEntries,
  migration253CourseLessonCaseLinks,
  migration254DisplayPreferencesRevision,
};

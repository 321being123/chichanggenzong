'use strict';

// 222+ 全站架构与工程治理深度重构兼容扩展（阶段 1 Expand + 阶段 3 双写触发器）。
// 严格保留主线 215（PB 月度投影）、216（财报 8 元数据列）及 217–221；
// 所有 DDL 均非破坏性（仅 ADD COLUMN / CREATE TABLE IF NOT EXISTS / NOT VALID FK / 触发器），
// 绝不执行 DROP COLUMN / DROP TABLE / ALTER COLUMN TYPE。
const { pool } = require('../connection');

async function migration222ArchitectureExpandSchema(db = pool) {
  await db.query(`
    ALTER TABLE public.nav_history ADD COLUMN IF NOT EXISTS nav_date DATE;
    ALTER TABLE public.daily_prices ADD COLUMN IF NOT EXISTS price_date DATE;
    ALTER TABLE public.trades ADD COLUMN IF NOT EXISTS trade_date_d DATE;

    ALTER TABLE fundamental.financial_reports
      ADD COLUMN IF NOT EXISTS statement_coverage_complete BOOLEAN;

    ALTER TABLE fundamental.convertible_bond_no_revision_history
      ADD COLUMN IF NOT EXISTS lock_declared BOOLEAN,
      ADD COLUMN IF NOT EXISTS no_revision_evidence BOOLEAN,
      ADD COLUMN IF NOT EXISTS parser_version TEXT,
      ADD COLUMN IF NOT EXISTS reparse_status TEXT,
      ADD COLUMN IF NOT EXISTS reparse_attempts INT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS symbolic_reference_type TEXT,
      ADD COLUMN IF NOT EXISTS symbolic_resolution_status TEXT;

    ALTER TABLE event.convertible_bond_call_events
      ADD COLUMN IF NOT EXISTS call_kind TEXT,
      ADD COLUMN IF NOT EXISTS next_count_start_date DATE;

    ALTER TABLE ops.job_schedule_slots
      ADD COLUMN IF NOT EXISTS slot_mode TEXT NOT NULL DEFAULT 'core',
      ADD COLUMN IF NOT EXISTS request_id TEXT,
      ADD COLUMN IF NOT EXISTS selection_business_key TEXT,
      ADD COLUMN IF NOT EXISTS readiness_expired_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS slot_external_calls_total INT NOT NULL DEFAULT 0;

    ALTER TABLE ops.dataset_partitions
      ADD COLUMN IF NOT EXISTS quality_status TEXT,
      ADD COLUMN IF NOT EXISTS query_status TEXT;

    ALTER TABLE ops.alert_notifications
      ADD COLUMN IF NOT EXISTS dedupe_key TEXT,
      ADD COLUMN IF NOT EXISTS slot_id BIGINT,
      ADD COLUMN IF NOT EXISTS slot_generation BIGINT;

    ALTER TABLE public.accounts
      ADD COLUMN IF NOT EXISTS cash_income_enabled BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS cash_recalc_status TEXT,
      ADD COLUMN IF NOT EXISTS cash_recalc_target_date DATE;

    ALTER TABLE event.stock_swap_settlements
      ADD COLUMN IF NOT EXISTS case_id_v2 BIGINT;

    CREATE TABLE IF NOT EXISTS ops.dataset_partition_coverages (
      partition_id BIGINT NOT NULL REFERENCES ops.dataset_partitions(partition_id) ON DELETE CASCADE,
      coverage_kind TEXT NOT NULL,
      expected_count INT NOT NULL DEFAULT 0,
      covered_count INT NOT NULL DEFAULT 0,
      coverage_status TEXT NOT NULL DEFAULT 'unknown',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (partition_id, coverage_kind)
    );

    CREATE TABLE IF NOT EXISTS public.user_arbitrage_seen_cases (
      subject_id UUID NOT NULL,
      case_id BIGINT NOT NULL,
      seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (subject_id, case_id)
    );

    CREATE TABLE IF NOT EXISTS analytics.bond_safety_snapshot_items (
      snapshot_date DATE NOT NULL,
      instrument_id BIGINT NOT NULL REFERENCES core.instruments(instrument_id),
      total_score NUMERIC,
      safety_level TEXT,
      metrics JSONB,
      PRIMARY KEY (snapshot_date, instrument_id)
    );

    CREATE TABLE IF NOT EXISTS core.instrument_market_coverage (
      instrument_id BIGINT PRIMARY KEY REFERENCES core.instruments(instrument_id),
      first_bar_date DATE,
      last_bar_date DATE,
      first_valuation_date DATE,
      last_valuation_date DATE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS analytics.convertible_bond_call_state (
      instrument_id BIGINT PRIMARY KEY REFERENCES core.instruments(instrument_id),
      as_of_date DATE,
      call_status TEXT,
      lock_until_date DATE,
      next_count_start_date DATE,
      state_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS analytics.convertible_bond_revision_state (
      instrument_id BIGINT PRIMARY KEY REFERENCES core.instruments(instrument_id),
      as_of_date DATE,
      revision_status TEXT,
      lock_until_date DATE,
      state_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ops.quality_issue_scope (
      issue_id BIGSERIAL PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      subject_scope_key TEXT NOT NULL,
      dataset_code TEXT NOT NULL,
      field_code TEXT NOT NULL DEFAULT '',
      issue_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      severity TEXT NOT NULL DEFAULT 'warning',
      source_code TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at TIMESTAMPTZ
    );

    CREATE OR REPLACE FUNCTION public.try_parse_iso_date(raw TEXT)
    RETURNS DATE AS $$
    DECLARE
      cleaned TEXT;
      parsed DATE;
    BEGIN
      cleaned := trim(COALESCE(raw, ''));
      IF cleaned !~ '^\\d{4}-\\d{2}-\\d{2}$' THEN
        RETURN NULL;
      END IF;
      parsed := to_date(cleaned, 'YYYY-MM-DD');
      IF to_char(parsed, 'YYYY-MM-DD') <> cleaned THEN
        RETURN NULL;
      END IF;
      RETURN parsed;
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION public.sync_nav_history_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.nav_date IS NULL AND NEW.date IS NOT NULL THEN
        NEW.nav_date := public.try_parse_iso_date(NEW.date);
      ELSIF NEW.date IS NULL AND NEW.nav_date IS NOT NULL THEN
        NEW.date := to_char(NEW.nav_date, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.date IS DISTINCT FROM OLD.date AND NEW.nav_date IS NOT DISTINCT FROM OLD.nav_date THEN
        NEW.nav_date := public.try_parse_iso_date(NEW.date);
      ELSIF TG_OP = 'UPDATE' AND NEW.nav_date IS DISTINCT FROM OLD.nav_date AND NEW.date IS NOT DISTINCT FROM OLD.date THEN
        NEW.date := to_char(NEW.nav_date, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_nav_history_sync_date_mirror ON public.nav_history;
    CREATE TRIGGER trg_nav_history_sync_date_mirror
      BEFORE INSERT OR UPDATE ON public.nav_history
      FOR EACH ROW EXECUTE FUNCTION public.sync_nav_history_date_mirror();

    CREATE OR REPLACE FUNCTION public.sync_daily_prices_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.price_date IS NULL AND NEW.date IS NOT NULL THEN
        NEW.price_date := public.try_parse_iso_date(NEW.date);
      ELSIF NEW.date IS NULL AND NEW.price_date IS NOT NULL THEN
        NEW.date := to_char(NEW.price_date, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.date IS DISTINCT FROM OLD.date AND NEW.price_date IS NOT DISTINCT FROM OLD.price_date THEN
        NEW.price_date := public.try_parse_iso_date(NEW.date);
      ELSIF TG_OP = 'UPDATE' AND NEW.price_date IS DISTINCT FROM OLD.price_date AND NEW.date IS NOT DISTINCT FROM OLD.date THEN
        NEW.date := to_char(NEW.price_date, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_daily_prices_sync_date_mirror ON public.daily_prices;
    CREATE TRIGGER trg_daily_prices_sync_date_mirror
      BEFORE INSERT OR UPDATE ON public.daily_prices
      FOR EACH ROW EXECUTE FUNCTION public.sync_daily_prices_date_mirror();

    CREATE OR REPLACE FUNCTION public.sync_trades_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.trade_date_d IS NULL AND NEW.trade_date IS NOT NULL THEN
        NEW.trade_date_d := public.try_parse_iso_date(NEW.trade_date);
      ELSIF NEW.trade_date IS NULL AND NEW.trade_date_d IS NOT NULL THEN
        NEW.trade_date := to_char(NEW.trade_date_d, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.trade_date IS DISTINCT FROM OLD.trade_date AND NEW.trade_date_d IS NOT DISTINCT FROM OLD.trade_date_d THEN
        NEW.trade_date_d := public.try_parse_iso_date(NEW.trade_date);
      ELSIF TG_OP = 'UPDATE' AND NEW.trade_date_d IS DISTINCT FROM OLD.trade_date_d AND NEW.trade_date IS NOT DISTINCT FROM OLD.trade_date THEN
        NEW.trade_date := to_char(NEW.trade_date_d, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_trades_sync_date_mirror ON public.trades;
    CREATE TRIGGER trg_trades_sync_date_mirror
      BEFORE INSERT OR UPDATE ON public.trades
      FOR EACH ROW EXECUTE FUNCTION public.sync_trades_date_mirror();
  `);
}

async function checkArchitectureMetricKey(db = pool) {
  const { rows } = await db.query(`
    SELECT count(*)::int AS dup_groups
    FROM (
      SELECT 1
      FROM analytics.metric_statistics
      GROUP BY instrument_id, metric_code, as_of_date, window_start, window_end
      HAVING count(*) > 1
    ) d
  `);
  if ((rows[0] && rows[0].dup_groups) > 0) {
    throw new Error(`analytics.metric_statistics 存在 ${rows[0].dup_groups} 组重复空窗口键，需先体检留证去重后再建 NULLS NOT DISTINCT 唯一索引`);
  }
}

async function migration233ArchitectureBidirectionalDateMirrors(db = pool) {
  await db.query(`
    DROP FUNCTION IF EXISTS public.mirror_architecture_ledger_date() CASCADE;

    CREATE OR REPLACE FUNCTION public.sync_nav_history_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.nav_date IS NULL AND NEW.date IS NOT NULL THEN
        NEW.nav_date := public.try_parse_iso_date(NEW.date);
      ELSIF NEW.date IS NULL AND NEW.nav_date IS NOT NULL THEN
        NEW.date := to_char(NEW.nav_date, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.date IS DISTINCT FROM OLD.date AND NEW.nav_date IS NOT DISTINCT FROM OLD.nav_date THEN
        NEW.nav_date := public.try_parse_iso_date(NEW.date);
      ELSIF TG_OP = 'UPDATE' AND NEW.nav_date IS DISTINCT FROM OLD.nav_date AND NEW.date IS NOT DISTINCT FROM OLD.date THEN
        NEW.date := to_char(NEW.nav_date, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION public.sync_daily_prices_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.price_date IS NULL AND NEW.date IS NOT NULL THEN
        NEW.price_date := public.try_parse_iso_date(NEW.date);
      ELSIF NEW.date IS NULL AND NEW.price_date IS NOT NULL THEN
        NEW.date := to_char(NEW.price_date, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.date IS DISTINCT FROM OLD.date AND NEW.price_date IS NOT DISTINCT FROM OLD.price_date THEN
        NEW.price_date := public.try_parse_iso_date(NEW.date);
      ELSIF TG_OP = 'UPDATE' AND NEW.price_date IS DISTINCT FROM OLD.price_date AND NEW.date IS NOT DISTINCT FROM OLD.date THEN
        NEW.date := to_char(NEW.price_date, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION public.sync_trades_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.trade_date_d IS NULL AND (NEW.trade_date IS NOT NULL OR NEW.date IS NOT NULL) THEN
        NEW.trade_date_d := COALESCE(public.try_parse_iso_date(NEW.trade_date), public.try_parse_iso_date(left(NEW.date, 10)));
      ELSIF NEW.trade_date IS NULL AND NEW.trade_date_d IS NOT NULL THEN
        NEW.trade_date := to_char(NEW.trade_date_d, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.trade_date IS DISTINCT FROM OLD.trade_date AND NEW.trade_date_d IS NOT DISTINCT FROM OLD.trade_date_d THEN
        NEW.trade_date_d := COALESCE(public.try_parse_iso_date(NEW.trade_date), public.try_parse_iso_date(left(NEW.date, 10)));
      ELSIF TG_OP = 'UPDATE' AND NEW.trade_date_d IS DISTINCT FROM OLD.trade_date_d AND NEW.trade_date IS NOT DISTINCT FROM OLD.trade_date THEN
        NEW.trade_date := to_char(NEW.trade_date_d, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);
}

async function migration234ArchitectureBackfillLedgerDates(db = pool) {
  await db.query(`
    CREATE OR REPLACE FUNCTION public.sync_trades_date_mirror()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.trade_date_d IS NULL AND (NEW.trade_date IS NOT NULL OR NEW.date IS NOT NULL) THEN
        NEW.trade_date_d := COALESCE(public.try_parse_iso_date(NEW.trade_date), public.try_parse_iso_date(left(NEW.date, 10)));
      ELSIF NEW.trade_date IS NULL AND NEW.trade_date_d IS NOT NULL THEN
        NEW.trade_date := to_char(NEW.trade_date_d, 'YYYY-MM-DD');
      ELSIF TG_OP = 'UPDATE' AND NEW.trade_date IS DISTINCT FROM OLD.trade_date AND NEW.trade_date_d IS NOT DISTINCT FROM OLD.trade_date_d THEN
        NEW.trade_date_d := COALESCE(public.try_parse_iso_date(NEW.trade_date), public.try_parse_iso_date(left(NEW.date, 10)));
      ELSIF TG_OP = 'UPDATE' AND NEW.trade_date_d IS DISTINCT FROM OLD.trade_date_d AND NEW.trade_date IS NOT DISTINCT FROM OLD.trade_date THEN
        NEW.trade_date := to_char(NEW.trade_date_d, 'YYYY-MM-DD');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    UPDATE public.nav_history
       SET nav_date = public.try_parse_iso_date(date)
     WHERE nav_date IS NULL AND date IS NOT NULL AND public.try_parse_iso_date(date) IS NOT NULL;

    UPDATE public.daily_prices
       SET price_date = public.try_parse_iso_date(date)
     WHERE price_date IS NULL AND date IS NOT NULL AND public.try_parse_iso_date(date) IS NOT NULL;

    UPDATE public.trades
       SET trade_date_d = COALESCE(public.try_parse_iso_date(trade_date), public.try_parse_iso_date(left(date, 10)))
     WHERE trade_date_d IS NULL
       AND COALESCE(public.try_parse_iso_date(trade_date), public.try_parse_iso_date(left(date, 10))) IS NOT NULL;
  `);
}

module.exports = {
  migration222ArchitectureExpandSchema,
  migration233ArchitectureBidirectionalDateMirrors,
  migration234ArchitectureBackfillLedgerDates,
  checkArchitectureMetricKey,
};

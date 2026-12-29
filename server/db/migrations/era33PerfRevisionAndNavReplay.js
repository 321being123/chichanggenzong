'use strict';

// ========== 迁移 265：统一修订号与净值历史重算/对账最小技术元数据（2026-12-28） ==========
// 原则：仅在既有 ops Schema 下幂等增列/建表，严禁 CREATE SCHEMA / CREATE EXTENSION；
// 兼容旧版代码读取（新增列带 NOT NULL DEFAULT 1，不删改既有列）。

async function migration265PerfRevisionAndNavReplayMeta(dbPool) {
  await dbPool.query(`
    ALTER TABLE ops.dataset_partitions
      ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;

    CREATE TABLE IF NOT EXISTS ops.dataset_revisions (
      dataset_key TEXT PRIMARY KEY,
      revision BIGINT NOT NULL DEFAULT 1,
      quality_status TEXT NOT NULL DEFAULT 'passed',
      data_as_of DATE,
      scope_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ops.nav_replay_queue (
      account_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      account_name TEXT NOT NULL,
      earliest_date DATE NOT NULL,
      anchor_date DATE,
      input_revision BIGINT NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'completed', 'blocked')),
      last_completed_date DATE,
      remaining_dates JSONB NOT NULL DEFAULT '[]'::jsonb,
      trigger_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_nav_replay_queue_status_updated
      ON ops.nav_replay_queue (status, updated_at);

    CREATE TABLE IF NOT EXISTS ops.nav_reconcile_quarantine (
      account_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      account_name TEXT NOT NULL,
      quarantined BOOLEAN NOT NULL DEFAULT false,
      from_date DATE,
      to_date DATE,
      mismatch_count INTEGER NOT NULL DEFAULT 0,
      sample_diffs JSONB NOT NULL DEFAULT '[]'::jsonb,
      last_checked_at TIMESTAMPTZ,
      quarantined_at TIMESTAMPTZ,
      cleared_at TIMESTAMPTZ,
      alert_scope TEXT,
      diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_nav_reconcile_quarantine_active
      ON ops.nav_reconcile_quarantine (quarantined, updated_at)
      WHERE quarantined = true;

    CREATE TABLE IF NOT EXISTS ops.nav_reconcile_state (
      run_date DATE PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'partial', 'completed', 'failed')),
      last_account_id TEXT,
      checked_count INTEGER NOT NULL DEFAULT 0,
      mismatch_count INTEGER NOT NULL DEFAULT 0,
      mismatch_accounts JSONB NOT NULL DEFAULT '[]'::jsonb,
      diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

module.exports = {
  migration265PerfRevisionAndNavReplayMeta,
};

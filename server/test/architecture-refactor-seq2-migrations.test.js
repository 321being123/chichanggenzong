'use strict';

const assert = require('node:assert/strict');
const { pool } = require('../db/connection');
const { runMigrations } = require('../db/migrations');
const { applyConcurrentIndex } = require('../db/migrations/concurrentIndexMigration');

async function main() {
  console.log('=== 序 2 并发索引通道、双写触发器与 FIX-13 空键唯一约束 ===');

  // 1. 幂等跑通 001..232（含非事务 CONCURRENTLY 索引）
  await runMigrations();
  await runMigrations();
  console.log('  ✓ 迁移 001..232 首次与幂等复跑通过');

  // 2. 校验并发索引均 indisvalid = true 且 NULLS NOT DISTINCT 生效
  const idxRes = await pool.query(`
    SELECT c.relname, i.indisvalid, i.indisunique, i.indnullsnotdistinct
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE c.relname IN (
      'idx_nav_history_account_nav_date',
      'idx_nav_history_user_account_nav_date',
      'idx_daily_prices_user_account_price_date',
      'idx_daily_prices_market_code_price_date',
      'idx_trades_user_account_trade_date_d',
      'uq_instrument_identifiers_null_key',
      'uq_cbva_event_state_null_key',
      'uq_architecture_metric_statistics_null_key',
      'uq_quality_issue_scope_open'
    )
    ORDER BY c.relname
  `);
  assert.equal(idxRes.rows.length, 9);
  for (const row of idxRes.rows) {
    assert.equal(row.indisvalid, true, `${row.relname} 应有效`);
  }
  const nndMap = Object.fromEntries(idxRes.rows.map(r => [r.relname, r.indnullsnotdistinct]));
  assert.equal(nndMap.uq_instrument_identifiers_null_key, true);
  assert.equal(nndMap.uq_cbva_event_state_null_key, true);
  assert.equal(nndMap.uq_architecture_metric_statistics_null_key, true);
  console.log('  ✓ 并发索引与 NULLS NOT DISTINCT 目录属性核验通过');

  // 3. FIX-13: 重复 NULL 键拦截反例（quality_issue_scope 开放态）
  await pool.query(`DELETE FROM ops.quality_issue_scope WHERE subject_scope_key = '__seq2_test__'`);
  await pool.query(`
    INSERT INTO ops.quality_issue_scope (scope_kind, subject_scope_key, dataset_code, field_code, issue_type, status)
    VALUES ('degraded_fetch', '__seq2_test__', 'index_close', '', 'upstream_timeout', 'open')
  `);
  await assert.rejects(
    () => pool.query(`
      INSERT INTO ops.quality_issue_scope (scope_kind, subject_scope_key, dataset_code, field_code, issue_type, status)
      VALUES ('degraded_fetch', '__seq2_test__', 'index_close', '', 'upstream_timeout', 'open')
    `),
    (err) => err && err.code === '23505',
    '同作用域开放工单应拒绝重复插入'
  );
  await pool.query(`DELETE FROM ops.quality_issue_scope WHERE subject_scope_key = '__seq2_test__'`);
  console.log('  ✓ FIX-13 作用域开放质量工单唯一约束拦截重复插入通过');

  // 4. 阶段 4 破坏性收尾核验：旧 TEXT 日期列与双向镜像触发器均已下线，主键与去重索引切至 DATE 列
  const legacyCols = await pool.query(`
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND ((table_name IN ('nav_history', 'daily_prices') AND column_name = 'date')
            OR (table_name = 'trades' AND column_name = 'trade_date'))
  `);
  assert.equal(legacyCols.rows.length, 0, '阶段 4 完成后旧 TEXT 日期列必须已下线');

  const legacyTrgs = await pool.query(`
    SELECT trigger_name FROM information_schema.triggers
     WHERE event_object_schema = 'public'
       AND trigger_name IN ('trg_nav_history_sync_date_mirror', 'trg_daily_prices_sync_date_mirror', 'trg_trades_sync_date_mirror')
  `);
  assert.equal(legacyTrgs.rows.length, 0, '阶段 4 完成后日期镜像触发器必须已下线');

  await pool.query(`DELETE FROM public.nav_history WHERE username = '__seq2_u__' AND account_name = '__seq2_a__'`);
  await pool.query(`
    INSERT INTO public.nav_history (username, account_name, nav_date, nav)
    VALUES ('__seq2_u__', '__seq2_a__', DATE '2026-11-28', 1.0)
    ON CONFLICT (username, account_name, nav_date) DO UPDATE SET nav = EXCLUDED.nav
  `);
  await pool.query(`
    INSERT INTO public.nav_history (username, account_name, nav_date, nav)
    VALUES ('__seq2_u__', '__seq2_a__', DATE '2026-11-28', 1.25)
    ON CONFLICT (username, account_name, nav_date) DO UPDATE SET nav = EXCLUDED.nav
  `);
  const stage4Res = await pool.query(`
    SELECT to_char(nav_date, 'YYYY-MM-DD') AS nav_date_str, nav::float8 AS nav
    FROM public.nav_history
    WHERE username = '__seq2_u__' AND account_name = '__seq2_a__' AND nav_date = DATE '2026-11-28'
  `);
  assert.equal(stage4Res.rows.length, 1);
  assert.equal(stage4Res.rows[0].nav_date_str, '2026-11-28');
  assert.equal(stage4Res.rows[0].nav, 1.25);
  await pool.query(`DELETE FROM public.nav_history WHERE username = '__seq2_u__' AND account_name = '__seq2_a__'`);
  console.log('  ✓ 阶段 4 旧 TEXT 日期列与镜像触发器下线、DATE 主键 upsert 验证通过');

  // 5. 同名异定义索引拒绝保护
  await assert.rejects(
    () => applyConcurrentIndex(pool, {
      schema: 'public',
      table: 'nav_history',
      name: 'idx_nav_history_account_nav_date',
      columns: ['account_id'],
    }),
    /同名索引的定义不符/
  );
  console.log('  ✓ 并发索引通道同名异定义拒绝保护通过');

  await pool.end();
  console.log('序 2 迁移与约束测试完成：5 项通过');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

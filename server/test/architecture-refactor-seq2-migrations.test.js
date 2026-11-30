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

  // 4. 阶段 3 双向日期镜像触发器：写旧 TEXT 同步新 DATE，仅改新 DATE 也同步回写旧 TEXT（确保回退旧代码读旧列不丢变更）
  await pool.query(`DELETE FROM public.nav_history WHERE username = '__seq2_u__' AND account_name = '__seq2_a__'`);
  await pool.query(`
    INSERT INTO public.nav_history (username, account_name, date, nav)
    VALUES ('__seq2_u__', '__seq2_a__', '2026-11-28', 1.0)
  `);
  const mirrorRes = await pool.query(`
    SELECT date, to_char(nav_date, 'YYYY-MM-DD') AS nav_date_str
    FROM public.nav_history
    WHERE username = '__seq2_u__' AND account_name = '__seq2_a__' AND date = '2026-11-28'
  `);
  assert.equal(mirrorRes.rows[0].nav_date_str, '2026-11-28');

  await pool.query(`
    UPDATE public.nav_history
       SET nav_date = DATE '2026-11-29'
     WHERE username = '__seq2_u__' AND account_name = '__seq2_a__' AND date = '2026-11-28'
  `);
  const reverseRes = await pool.query(`
    SELECT date, to_char(nav_date, 'YYYY-MM-DD') AS nav_date_str
    FROM public.nav_history
    WHERE username = '__seq2_u__' AND account_name = '__seq2_a__' AND nav_date = DATE '2026-11-29'
  `);
  assert.equal(reverseRes.rows.length, 1);
  assert.equal(reverseRes.rows[0].date, '2026-11-29', '仅更新 nav_date 时旧 date 列必须同步更新');
  await pool.query(`DELETE FROM public.nav_history WHERE username = '__seq2_u__' AND account_name = '__seq2_a__'`);
  console.log('  ✓ 阶段 3 双向日期镜像双写触发器（TEXT↔DATE）验证通过');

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

'use strict';
/**
 * 2026-12-28 Items 01, 06, 08, 09 真实 PostgreSQL 隔离库集成验证：
 *   1. 迁移 265_perf_revision_and_nav_replay_meta 结构落库验证；
 *   2. datasetRevisionRepository 单调递增、事务回滚不泄露、单查询版本向量；
 *   3. navReplayRepository 最早影响日 LEAST 合并、代次防覆盖、隔离与续跑状态；
 *   4. 真实账号 upsertNav 当日快路径与全量权威 buildNavPerformance 逐日等价性、delta 回执、
 *      只读影子对账 computeNavShadowComparison（零写库）与手工改历史净值入队。
 */

const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const { pool, upsertNav, loadAccountData, saveDailyPrices } = require('../db');
const { runMigrations } = require('../db/migrations');
const revisionRepo = require('../repositories/datasetRevisionRepository');
const replayRepo = require('../repositories/navReplayRepository');
const replayNavJob = require('../jobs/replayNav');
const navSnapshotJob = require('../jobs/navSnapshot');
const datasetPartitions = require('../services/datasetPartitions');
const accountsRouter = require('../routes/accounts');
const { testSession } = require('./helpers/session-subject');
const { buildNavPerformance } = require('../services/navAttribution');
// 反馈 F-01（2027-01-02）：本文件验证数据库迁移回放与选股查询性能合同，不构造全市场行情覆盖数据；
// 数据完整性门控在此替身为「就绪」，门控与覆盖口径由专门的反馈回归用例验证。
require('../services/stockSelectionReadiness').assessPeriodReadiness = async () => ({
  ready: true, readinessStatus: 'ready', waitReason: null,
  missingDatasets: [], missingDomains: [], evidence: {},
});

const RealDate = Date;
const FIXED_TIME = '2026-09-24T15:30:00+08:00';
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [FIXED_TIME])); }
  static now() { return RealDate.parse(FIXED_TIME); }
};

const TEST_USER = 'perf_db_mig_replay_test_user';
const TEST_ACCT = '性能迁移对账回归账户';
const ACCOUNT_ID = crypto.createHash('sha256').update(TEST_USER + '\n' + TEST_ACCT).digest('hex');

async function cleanup() {
  const tables = ['positions', 'trades', 'nav_history', 'cash_flows', 'daily_prices', 'nav_position_snapshots', 'nav_import_batches', 'account_data', 'accounts'];
  for (const t of tables) {
    await pool.query(`DELETE FROM ${t} WHERE username = $1`, [TEST_USER]).catch(() => {});
  }
  await pool.query('DELETE FROM users WHERE username = $1', [TEST_USER]).catch(() => {});
  await pool.query('DELETE FROM ops.nav_replay_queue WHERE account_id = $1', [ACCOUNT_ID]).catch(() => {});
  await pool.query('DELETE FROM ops.nav_reconcile_quarantine WHERE account_id = $1', [ACCOUNT_ID]).catch(() => {});
  await pool.query(`DELETE FROM ops.dataset_revisions WHERE dataset_key LIKE 'perf_test:%'`).catch(() => {});
  await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`).catch(() => {});
  await pool.query(`DELETE FROM ops.dataset_partitions WHERE dataset_code = 'nav_snapshot' AND partition_key = '2026-09-24'`).catch(() => {});
}

(async () => {
  const dbName = (await pool.query('SELECT current_database() AS name')).rows[0].name;
  assert.ok(/test/i.test(dbName), `必须运行在隔离测试库，当前为 ${dbName}`);
  await runMigrations();

  await cleanup();
  try {
    // 1. 验证迁移 265 结构与元数据表就位
    const mig = await pool.query(`SELECT version FROM schema_migrations WHERE version = '265_perf_revision_and_nav_replay_meta'`);
    assert.strictEqual(mig.rows.length, 1, '迁移 265_perf_revision_and_nav_replay_meta 必须已执行');

    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'ops' AND table_name = 'dataset_partitions' AND column_name = 'revision'
    `);
    assert.strictEqual(col.rows.length, 1, 'ops.dataset_partitions.revision 列必须存在');

    for (const tbl of ['dataset_revisions', 'nav_replay_queue', 'nav_reconcile_quarantine', 'nav_reconcile_state']) {
      const exists = await pool.query(`SELECT to_regclass($1) AS reg`, [`ops.${tbl}`]);
      assert.ok(exists.rows[0].reg, `ops.${tbl} 表必须存在`);
    }

    // 2. 验证 datasetRevisionRepository 单调递增、事务回滚隔离与单查询版本向量
    const r1 = await revisionRepo.bumpRevision('perf_test:k1', { qualityStatus: 'passed', dataAsOf: '2026-09-24' });
    const r2 = await revisionRepo.bumpRevision('perf_test:k1', { qualityStatus: 'passed', dataAsOf: '2026-09-24' });
    assert.strictEqual(Number(r2.revision), Number(r1.revision) + 1, '版本必须严格单调递增');

    // 事务回滚不得泄露版本递增
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const rTx = await revisionRepo.bumpRevision('perf_test:k1', { qualityStatus: 'passed' }, client);
      assert.strictEqual(Number(rTx.revision), Number(r2.revision) + 1);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const afterRb = await revisionRepo.readRevisions(['perf_test:k1']);
    assert.strictEqual(afterRb.map.get('perf_test:k1').revision, Number(r2.revision), '已回滚事务的版本递增绝不能对外可见');

    const batch = await revisionRepo.bumpRevisionsBatch([
      { datasetKey: 'perf_test:k2', qualityStatus: 'passed' },
      { datasetKey: 'perf_test:k3', qualityStatus: 'passed' },
    ]);
    assert.strictEqual(batch.length, 2);
    assert.strictEqual(Number(batch.find((x) => x.dataset_key === 'perf_test:k2').revision), 1);

    const vec = await revisionRepo.readVersionVector({
      revisionKeys: ['perf_test:k1', 'perf_test:k2', 'perf_test:k3'],
      partitionSpecs: [],
    });
    assert.strictEqual(vec.revisions['perf_test:k1'].revision, Number(r2.revision));
    assert.strictEqual(vec.revisions['perf_test:k2'].revision, 1);

    // 3. 验证 navReplayRepository 最早日 LEAST 合并、代次防覆盖、隔离与续跑状态
    const q1 = await replayRepo.enqueueEarliestReplay({
      accountId: ACCOUNT_ID,
      username: TEST_USER,
      accountName: TEST_ACCT,
      earliestDate: '2026-09-24',
      reason: 'trade_edit',
    });
    assert.strictEqual(q1.earliest_date, '2026-09-24');
    const q2 = await replayRepo.enqueueEarliestReplay({
      accountId: ACCOUNT_ID,
      username: TEST_USER,
      accountName: TEST_ACCT,
      earliestDate: '2026-09-20',
      reason: 'earlier_trade',
    });
    assert.strictEqual(q2.earliest_date, '2026-09-20', '更早影响日必须通过 LEAST 向前收口');
    const q3 = await replayRepo.enqueueEarliestReplay({
      accountId: ACCOUNT_ID,
      username: TEST_USER,
      accountName: TEST_ACCT,
      earliestDate: '2026-09-23',
      reason: 'later_trade',
    });
    assert.strictEqual(q3.earliest_date, '2026-09-20', '较晚影响日不得覆盖已记录的更早日期');
    assert.ok(Number(q3.input_revision) > Number(q2.input_revision), '重复入队必须递增代次');

    const pendingList = await replayRepo.listPendingReplayQueue(50);
    const entry = pendingList.find((row) => row.account_id === ACCOUNT_ID);
    assert.ok(entry && entry.status === 'pending', '待处理队列应包含测试账户');
    const staleUpdate = await replayRepo.updateReplayProgress({
      accountId: ACCOUNT_ID,
      expectedRevision: Number(entry.input_revision) - 1,
      status: 'completed',
      lastCompletedDate: '2026-09-24',
    });
    assert.strictEqual(staleUpdate.updated, false, '过期代次更新必须被拒绝（防覆盖并发新写入）');
    const okUpdate = await replayRepo.updateReplayProgress({
      accountId: ACCOUNT_ID,
      expectedRevision: Number(entry.input_revision),
      status: 'completed',
      lastCompletedDate: '2026-09-24',
    });
    assert.strictEqual(okUpdate.updated, true, '匹配代次更新应成功落库');
    assert.strictEqual(okUpdate.row.status, 'completed');

    await replayRepo.setAccountQuarantine({
      accountId: ACCOUNT_ID,
      username: TEST_USER,
      accountName: TEST_ACCT,
      fromDate: '2026-09-24',
      toDate: '2026-09-24',
      mismatchCount: 1,
      sampleDiffs: [{ date: '2026-09-24', fastNav: 2.2, fullNav: 2.21 }],
    });
    assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '异常账户必须进入隔离状态');
    await replayRepo.clearAccountQuarantine(ACCOUNT_ID, { resolvedBy: 'test' });
    assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), false, '修复后账户必须移出活跃隔离');

    await replayRepo.upsertReconcileState({
      runDate: '2026-09-24',
      status: 'completed',
      lastAccountId: ACCOUNT_ID,
      checkedCount: 5,
      mismatchCount: 0,
      mismatchAccounts: [],
    });
    const recState = await replayRepo.readReconcileState('2026-09-24');
    assert.strictEqual(Number(recState.checked_count), 5);

    // 4. F-01 真实 Express API + 真实 PG 完整 5 行反例矩阵 + 篡改检测 + 影子对账捕获持久化错写
    await pool.query(`INSERT INTO users(username,password,accounts,role,status) VALUES($1,'x',$2,'user','active')`, [TEST_USER, JSON.stringify([TEST_ACCT])]);
    await pool.query(`INSERT INTO accounts(id,username,account_name,cash_base,hk_rate,version,updated_at)
      VALUES($1,$2,$3,100,1,0,'2026-09-24 15:30:00')`, [ACCOUNT_ID, TEST_USER, TEST_ACCT]);
    await pool.query(`INSERT INTO account_data(username,account_name,data,version) VALUES($1,$2,'{}',0)`, [TEST_USER, TEST_ACCT]);
    await pool.query(`INSERT INTO positions(id,username,account_name,code,name,quantity,price,cost,type,subtype)
      VALUES('perf-db-p1',$1,$2,'600000','浦发银行',10,12,10,'股权','沪市')`, [TEST_USER, TEST_ACCT]);
    await pool.query(`INSERT INTO nav_history(username,account_name,nav_date,nav,total_asset,invested,hk_rate,snapshot_at,snapshot_source,source_priority,is_locked,cash_cny,market_value_cny,system_market_value_at_snapshot,diagnostics)
      VALUES($1,$2,'2026-09-22',2.0,200,100,1,'2026-09-22T07:00:00Z','imported',100,true,100,100,100,'{}'::jsonb),
            ($1,$2,'2026-09-23',2.1,210,100,1,'2026-09-23T07:00:00Z','auto_close',60,false,100,110,110,$3::jsonb)`, [
      TEST_USER, TEST_ACCT,
      JSON.stringify({ historicalValuation: 'homepage_asset_basis', homepageBasis: { version: 'homepage-v1', previousDate: '2026-09-22', previousTotalAsset: 200, previousNav: 2, totalAsset: 210 } }),
    ]);
    await pool.query(`INSERT INTO nav_position_snapshots(snapshot_id,username,account_name,snapshot_date,instrument_code,quantity,price,quote_currency,fx_rate_to_cny,market_value_cny,source)
      VALUES('perf-db-anchor',$1,$2,'2026-09-22','600000',10,10,'CNY',1,100,'manual_reconciliation')`, [TEST_USER, TEST_ACCT]);
    await pool.query(`INSERT INTO daily_prices(username,account_name,price_date,code,name,price,quality,is_final,source,market)
      VALUES($1,$2,'2026-09-22','600000','浦发银行',10,'confirmed',true,'test_close_task','CN'),
            ($1,$2,'2026-09-23','600000','浦发银行',11,'confirmed',true,'test_close_task','CN'),
            ($1,$2,'2026-09-24','600000','浦发银行',12,'confirmed',true,'test_close_task','CN')`, [TEST_USER, TEST_ACCT]);
    // 24 日 09:45 已确认外部转入 +100（复现 F-01 精确夹具：当日总资产 = 100 + 100 + 120 = 320）
    await pool.query(`INSERT INTO cash_flows(id,username,account_name,account_id,date,amount,amount_cny,flow_type,origin,status,created_at)
      VALUES('f01-transfer-in',$1,$2,$3,'2026-09-24',100,100,'external_transfer','manual','confirmed','2026-09-24 09:45:00')`, [TEST_USER, TEST_ACCT, ACCOUNT_ID]);

    const app = express();
    app.use(express.json());
    app.use(async (req, res, next) => { try { req.session = await testSession(TEST_USER); next(); } catch (e) { next(e); } });
    app.use('/api', accountsRouter);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;

    const putNav = async (version, receiptDelta) => {
      const resp = await fetch(`${base}/api/nav/2026-09-24?version=${version}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: TEST_ACCT, calculationMode: 'system', receipt: 'compact', receiptDelta }),
      });
      return { status: resp.status, body: await resp.json() };
    };
    const readStored24 = async () => Number((await pool.query(
      `SELECT nav::float8 AS nav FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`,
      [TEST_USER, TEST_ACCT],
    )).rows[0].nav);
    const readVer = async () => Number((await pool.query(
      `SELECT version FROM account_data WHERE username=$1 AND account_name=$2`,
      [TEST_USER, TEST_ACCT],
    )).rows[0].version);

    try {
      // 行 1：23 日价 = 11，delta 请求 → 2.167742
      const r1 = await putNav(await readVer(), true);
      assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
      assert.ok(Math.abs(await readStored24() - 2.167742) < 1e-6, '23日价=11 应写入 2.167742');
      // 连续同条件 delta 应命中快路径且仍为 2.167742
      const r1Fast = await putNav(await readVer(), true);
      assert.strictEqual(r1Fast.status, 200);
      assert.ok(Math.abs(await readStored24() - 2.167742) < 1e-6);

      // 行 2：仅改 23 日确认价 11 → 15（不标脏），delta 请求 → 必须自动检出指纹变化并写入 2.285714（绝不写旧值 2.167742）
      await pool.query(`UPDATE daily_prices SET price=15 WHERE username=$1 AND account_name=$2 AND price_date='2026-09-23' AND code='600000'`, [TEST_USER, TEST_ACCT]);
      const r2 = await putNav(await readVer(), true);
      assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
      assert.ok(Math.abs(await readStored24() - 2.285714) < 1e-6, `23日价更正为15后 delta 必须写入 2.285714，实际 ${await readStored24()}`);

      // 行 3：compact/full → 2.285714
      const r3 = await putNav(await readVer(), false);
      assert.strictEqual(r3.status, 200);
      assert.ok(Math.abs(await readStored24() - 2.285714) < 1e-6);

      // 行 4：再次 delta（命中快路径）→ 必须保持 2.285714，绝不覆写回 2.167742
      const r4 = await putNav(await readVer(), true);
      assert.strictEqual(r4.status, 200);
      assert.ok(Math.abs(await readStored24() - 2.285714) < 1e-6, `再次 delta 绝不可覆写回错误值，实际 ${await readStored24()}`);

      // 行 5：改回 23 日价 15 → 11，delta → 恢复 2.167742
      await pool.query(`UPDATE daily_prices SET price=11 WHERE username=$1 AND account_name=$2 AND price_date='2026-09-23' AND code='600000'`, [TEST_USER, TEST_ACCT]);
      const r5 = await putNav(await readVer(), true);
      assert.strictEqual(r5.status, 200);
      assert.ok(Math.abs(await readStored24() - 2.167742) < 1e-6);

      // 反例 6：直接篡改 23 日存储净值为 9.9，delta 请求必须由指纹检测回退全量，绝不写出 10.371429
      await pool.query(`UPDATE nav_history SET nav=9.9 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-23'`, [TEST_USER, TEST_ACCT]);
      const r6 = await putNav(await readVer(), true);
      assert.strictEqual(r6.status, 200);
      assert.ok(Math.abs(await readStored24() - 2.167742) < 1e-6, `前日存储净值被篡改时不得沿用9.9写出错误净值，实际 ${await readStored24()}`);
      await pool.query(`UPDATE nav_history SET nav=2.1 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-23'`, [TEST_USER, TEST_ACCT]);
      await putNav(await readVer(), true);

      // 反例 7：正常态只读影子对账零偏差；直接注入 24 日落库错写后，影子对账必须立即检出 stored_vs_full 差异
      const shadowOk = await replayNavJob.computeNavShadowComparison(TEST_USER, TEST_ACCT, { fromDate: '2026-09-23', toDate: '2026-09-24' });
      assert.strictEqual(shadowOk.ok, true, `正常落库影子对账应零偏差: ${JSON.stringify(shadowOk)}`);
      assert.ok(shadowOk.checkedDays >= 2);

      await pool.query(`UPDATE nav_history SET nav=1.888888 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`, [TEST_USER, TEST_ACCT]);
      const shadowBad = await replayNavJob.computeNavShadowComparison(TEST_USER, TEST_ACCT, { fromDate: '2026-09-23', toDate: '2026-09-24' });
      assert.strictEqual(shadowBad.ok, false, '持久化错写必须被只读影子对账捕获');
      assert.ok(shadowBad.mismatches.some((m) => m.date === '2026-09-24' && m.kind === 'stored_vs_full'), '必须标出 stored_vs_full 差异');

      // 5. F-03 真实 PG：历史收盘价更正自动入队 + 原子抢占防双写 + 超时不误报 ok
      await pool.query('DELETE FROM ops.nav_replay_queue WHERE account_id = $1', [ACCOUNT_ID]);
      await saveDailyPrices(TEST_USER, TEST_ACCT, '2026-09-23', [{ code: '600000', name: '浦发银行', price: 11.5, market: 'CN', quality: 'confirmed', is_final: true, source: 'test_close_task', quoteAt: '2026-09-23T15:05:00+08:00' }]);
      const queuedAfterDp = await replayRepo.readReplayQueueEntry(ACCOUNT_ID);
      assert.ok(queuedAfterDp && queuedAfterDp.status === 'pending' && queuedAfterDp.earliest_date === '2026-09-23',
        `历史收盘价更正必须自动入队 ops.nav_replay_queue: ${JSON.stringify(queuedAfterDp)}`);

      // 超时预算=0 时，有待处理项必须返回 ok:false, timedOut:true
      const timedOutRun = await replayNavJob.processPendingReplayQueue({ maxAccounts: 5, timeBudgetMs: 0, recomputeFn: async () => ({ ok: true }) });
      assert.strictEqual(timedOutRun.ok, false, '超时且有剩余待处理项时绝不得返回 ok=true');
      assert.strictEqual(timedOutRun.timedOut, true);

      // 并发原子抢占：已处于 running 的行不得被第二消费者重复执行
      const claim1 = await replayRepo.updateReplayProgress({ accountId: ACCOUNT_ID, expectedRevision: queuedAfterDp.input_revision, status: 'running', requirePending: true });
      assert.strictEqual(claim1.updated, true);
      const claim2 = await replayRepo.updateReplayProgress({ accountId: ACCOUNT_ID, expectedRevision: queuedAfterDp.input_revision, status: 'running', requirePending: true });
      assert.strictEqual(claim2.updated, false, '重复抢占必须被拒绝');

      // 6. F-02 真实 PG：夜间对账零天覆盖/分区未通过绝不解隔离；全覆盖+targetDate passed 才解隔离
      // 恢复 23日价格=11 并经真实 PUT /api/nav 重算使 24日净值一致，再预置隔离记录
      await pool.query(`UPDATE daily_prices SET price=11 WHERE username=$1 AND account_name=$2 AND price_date='2026-09-23' AND code='600000'`, [TEST_USER, TEST_ACCT]);
      const rFix24 = await putNav(await readVer(), false);
      assert.strictEqual(rFix24.status, 200, JSON.stringify(rFix24.body));
      await replayRepo.setAccountQuarantine({
        accountId: ACCOUNT_ID,
        username: TEST_USER,
        accountName: TEST_ACCT,
        reason: 'f02_real_pg_quarantine',
        fromDate: '2026-09-23',
        toDate: '2026-09-24',
      });
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true);

      const targetAccounts = async () => [{ id: ACCOUNT_ID, username: TEST_USER, account_name: TEST_ACCT }];

      // 6a) 无 targetDate=2026-09-24 的 published+passed 分区时，不得解隔离
      await pool.query(`DELETE FROM ops.dataset_partitions WHERE dataset_code = 'nav_snapshot' AND partition_key = '2026-09-24'`);
      const recNoPart = await navSnapshotJob.runNavReconcileJob({
        targetDate: '2026-09-24',
        listAccountsFn: targetAccounts,
      });
      assert.strictEqual(recNoPart.partitionPassed, false, '缺少 targetDate 分区时 partitionPassed 必须为 false');
      assert.deepStrictEqual(recNoPart.clearedAccounts, [], '缺少分区时 clearedAccounts 必须为空');
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '缺少分区时严禁解除真实库隔离');

      // 6b) 写入 published + quality_status=passed 的 targetDate 分区后，先测零覆盖（checkedDays=0）仍严禁解隔离
      await pool.query(
        `INSERT INTO ops.dataset_partitions (dataset_code, scope_key, partition_key, status, data_as_of, is_stale, diagnostics)
         VALUES ('nav_snapshot', 'GLOBAL', '2026-09-24', 'published', '2026-09-24', false, '{"quality_status":"passed"}'::jsonb)
         ON CONFLICT (dataset_code, scope_key, partition_key) DO UPDATE
         SET status = 'published', data_as_of = '2026-09-24', is_stale = false, diagnostics = '{"quality_status":"passed"}'::jsonb`,
      );
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      const recZero = await navSnapshotJob.runNavReconcileJob({
        targetDate: '2026-09-24',
        listAccountsFn: targetAccounts,
        compareFn: async () => ({ ok: true, checkedDays: 0, coveredDates: [], uncoveredDates: [], fromDate: null, toDate: '2026-09-24', mismatches: [] }),
      });
      assert.deepStrictEqual(recZero.clearedAccounts, [], '零天覆盖严禁解除隔离');
      assert.strictEqual(recZero.ok, false, '零天覆盖且存在隔离账户时不得返回 ok=true');
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '零天覆盖后真实库必须保持隔离');

      // 6c) 仅含端点日期（中间交易日缺失）不得解除隔离
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      await replayRepo.setAccountQuarantine({
        accountId: ACCOUNT_ID,
        username: TEST_USER,
        accountName: TEST_ACCT,
        fromDate: '2026-09-22',
        toDate: '2026-09-24',
      });
      const recEndpointsOnly = await navSnapshotJob.runNavReconcileJob({
        targetDate: '2026-09-24',
        listAccountsFn: targetAccounts,
        compareFn: async () => ({
          ok: true,
          checkedDays: 2,
          expectedDates: ['2026-09-22', '2026-09-24'],
          coveredDates: ['2026-09-22', '2026-09-24'],
          uncoveredDates: [],
          fromDate: '2026-09-22',
          toDate: '2026-09-24',
          mismatches: [],
        }),
      });
      assert.strictEqual(recEndpointsOnly.ok, false, '只覆盖端点日期而漏掉中间交易日 2026-09-23 时严禁解除隔离');
      assert.deepStrictEqual(recEndpointsOnly.clearedAccounts, [], '漏掉中间交易日时 clearedAccounts 必须为空');
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '漏掉中间交易日必须保持隔离');
      // 恢复隔离区间为 2026-09-23..2026-09-24 测完整恢复
      await pool.query(`UPDATE ops.nav_reconcile_quarantine SET from_date='2026-09-23', to_date='2026-09-24' WHERE account_id=$1`, [ACCOUNT_ID]);

      // 6d) 真实对比全覆盖且零偏差 + targetDate 分区 passed → 解除真实库隔离并可回读确认
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      const recPass = await navSnapshotJob.runNavReconcileJob({
        targetDate: '2026-09-24',
        listAccountsFn: targetAccounts,
      });
      assert.strictEqual(recPass.ok, true, `全覆盖且分区 passed 时应通过: ${JSON.stringify(recPass)}`);
      assert.deepStrictEqual(recPass.clearedAccounts, [ACCOUNT_ID]);
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), false, '全覆盖通过后必须真正解除隔离');

      // 6d) F-02 第二轮并发交错：旧任务读取零偏差后暂停 → 注入 1.888888 → 新任务隔离 → 恢复旧任务绝不得解除隔离
      await replayRepo.setAccountQuarantine({
        accountId: ACCOUNT_ID,
        username: TEST_USER,
        accountName: TEST_ACCT,
        fromDate: '2026-09-23',
        toDate: '2026-09-24',
      });
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      let releaseOldCompare;
      let oldReadStarted;
      const oldStartedPromise = new Promise((r) => { oldReadStarted = r; });
      const oldReconcilePromise = navSnapshotJob.runNavReconcileJob({
        targetDate: '2026-09-24',
        listAccountsFn: targetAccounts,
        compareFn: async (u, a, opts) => {
          const realCmp = await replayNavJob.computeNavShadowComparison(u, a, opts);
          oldReadStarted();
          await new Promise((r) => { releaseOldCompare = r; });
          return realCmp;
        },
      });
      await oldStartedPromise;
      await pool.query(`UPDATE nav_history SET nav=1.888888 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`, [TEST_USER, TEST_ACCT]);
      const newReconcile = await navSnapshotJob.runNavReconcileJob({
        targetDate: '2026-09-24',
        listAccountsFn: targetAccounts,
      });
      assert.strictEqual(newReconcile.ok, false, '新任务必须捕获 1.888888');
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true);
      releaseOldCompare();
      const oldReconcile = await oldReconcilePromise;
      assert.strictEqual(oldReconcile.ok, false, '旧任务在数据与隔离代次变化后不得报告 ok=true');
      assert.deepStrictEqual(oldReconcile.clearedAccounts, [], '旧任务绝不得解除新隔离');
      assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '真实库隔离必须保持 true');
      // 恢复正确净值
      await pool.query(`UPDATE daily_prices SET price=11 WHERE username=$1 AND account_name=$2 AND price_date='2026-09-23' AND code='600000'`, [TEST_USER, TEST_ACCT]);
      await putNav(await readVer(), false);

      // 7. F-01 第二轮：历史 HKD 分红 amount_cny 90→92→90 真实 API 矩阵 + verifiedPrev 篡改拦截
      await pool.query(`DELETE FROM ops.nav_reconcile_quarantine WHERE account_id = $1`, [ACCOUNT_ID]);
      await pool.query(`DELETE FROM ops.nav_replay_queue WHERE account_id = $1`, [ACCOUNT_ID]);
      await pool.query(
        `INSERT INTO cash_flows(id,username,account_name,account_id,date,amount,amount_cny,flow_type,origin,status,created_at)
         VALUES('f01-r2-hkd-div',$1,$2,$3,'2026-09-23',100,90,'dividend','imported','confirmed','2026-09-23 10:00:00')`,
        [TEST_USER, TEST_ACCT, ACCOUNT_ID],
      );
      await pool.query(`UPDATE nav_history SET cash_cny=190, market_value_cny=110, total_asset=300, nav=3.0 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-23'`, [TEST_USER, TEST_ACCT]);
      await putNav(await readVer(), false); // 初始 90 → full 生成基线与指纹
      const readDiv90 = await putNav(await readVer(), true); // fast → 3.075000
      assert.strictEqual(readDiv90.status, 200);
      assert.ok(Math.abs(await readStored24() - 3.075) < 1e-6, `初始折算90应为 3.075000，实际 ${await readStored24()}`);
      await pool.query(`UPDATE cash_flows SET amount_cny=92 WHERE id='f01-r2-hkd-div'`);
      const readDiv92 = await putNav(await readVer(), true);
      assert.strictEqual(readDiv92.status, 200);
      assert.ok(Math.abs(await readStored24() - 3.095124) < 1e-6, `折算额更正92后 delta 必须写入 3.095124，实际 ${await readStored24()}`);
      await pool.query(`UPDATE cash_flows SET amount_cny=90 WHERE id='f01-r2-hkd-div'`);
      const readDivBack90 = await putNav(await readVer(), true);
      assert.strictEqual(readDivBack90.status, 200);
      assert.ok(Math.abs(await readStored24() - 3.075) < 1e-6, `折算额恢复90后 delta 必须恢复 3.075000，实际 ${await readStored24()}`);

      // verifiedPrev.nav 篡改 3.0 -> 9.9 必须被拦截并回退全量
      await pool.query(
        `UPDATE nav_history SET diagnostics = jsonb_set(diagnostics, '{verifiedPrev,nav}', '9.9'::jsonb)
          WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`,
        [TEST_USER, TEST_ACCT],
      );
      const readTampered = await putNav(await readVer(), true);
      assert.strictEqual(readTampered.status, 200);
      assert.ok(Math.abs(await readStored24() - 3.075) < 1e-6, `verifiedPrev.nav 篡改必须回退全量得到 3.075000，实际 ${await readStored24()}`);

      // 8. F-03 第二轮：两天前僵尸 running 自动接管 + 处理中出现更早修订不报 ok=true/remaining=0
      await pool.query(`DELETE FROM ops.nav_replay_queue WHERE account_id = $1`, [ACCOUNT_ID]);
      await replayRepo.enqueueEarliestReplay({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, earliestDate: '2026-09-23', reason: 'stale_running_test' });
      const stEntry = await replayRepo.readReplayQueueEntry(ACCOUNT_ID);
      await pool.query(`UPDATE ops.nav_replay_queue SET status='running', updated_at = now() - interval '2 days' WHERE account_id=$1`, [ACCOUNT_ID]);
      const reclaimedAccountCalls = [];
      const staleRes = await replayNavJob.processPendingReplayQueue({
        maxAccounts: 50,
        recomputeFn: async (u, a) => {
          if (u === TEST_USER && a === TEST_ACCT) reclaimedAccountCalls.push(u);
          return { ok: true };
        },
      });
      assert.strictEqual(reclaimedAccountCalls.length, 1, '两天前僵尸 running 必须被自动接管执行恰好 1 次');
      assert.ok(staleRes.reclaimedStaleCount >= 1, `reclaimedStaleCount 必须 >= 1，实际 ${staleRes.reclaimedStaleCount}`);
      const staleItem = staleRes.processed.find((p) => p.accountId === ACCOUNT_ID);
      assert.ok(staleItem && staleItem.reclaimedFromStaleRunning === true && staleItem.ok === true, `僵尸项应标记 reclaimedFromStaleRunning=true: ${JSON.stringify(staleItem)}`);
      assert.strictEqual((await replayRepo.readReplayQueueEntry(ACCOUNT_ID)).status, 'completed');

      await replayRepo.enqueueEarliestReplay({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, earliestDate: '2026-09-23', reason: 'mid_run_rev_test' });
      const midRes = await replayNavJob.processPendingReplayQueue({
        maxAccounts: 50,
        recomputeFn: async (u) => {
          if (u === TEST_USER) {
            await replayRepo.enqueueEarliestReplay({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, earliestDate: '2026-09-22', reason: 'earlier_revision' });
          }
          return { ok: true };
        },
      });
      assert.strictEqual(midRes.ok, false, '处理中出现更早修订绝不得报告 ok=true');
      assert.strictEqual(midRes.revisionAdvancedCount, 1);
      assert.ok(midRes.remainingCount >= 1, `处理中出现更早修订 remainingCount 必须 >= 1，实际 ${midRes.remainingCount}`);
      assert.strictEqual((await replayRepo.readReplayQueueEntry(ACCOUNT_ID)).status, 'pending');

      // 9. F-06 第二轮/第三轮：真实 PG 更新 CN 与 HK 各一只股票 updated_at，验证 loadChangedSecurityCodesSince 精确识别变更代码
      const stockSelectionRepo = require('../repositories/stockSelectionRepository');
      const cnSampleRes = await pool.query(`
        SELECT instrument_id, canonical_code FROM core.instruments
         WHERE market='CN' AND exchange_code IN ('SSE','SZSE','BSE','SH','SZ','BJ') AND asset_class='stock'
         LIMIT 1
      `);
      const hkSampleRes = await pool.query(`
        SELECT instrument_id, canonical_code FROM core.instruments
         WHERE market='HK' AND asset_class='stock'
         LIMIT 1
      `);
      const dbNowBefore = (await pool.query(`SELECT now()::text AS t`)).rows[0].t;
      if (cnSampleRes.rows[0]) {
        await pool.query(`UPDATE core.instruments SET updated_at = now() + interval '1 second' WHERE instrument_id = $1`, [cnSampleRes.rows[0].instrument_id]);
        const cnDiff = await stockSelectionRepo.loadChangedSecurityCodesSince({
          market: 'CN',
          asOfDate: '2026-09-24',
          sinceTimestamp: dbNowBefore,
        });
        assert.strictEqual(cnDiff.eligible, true, `CN 更新一只股票后必须 eligible=true: ${JSON.stringify(cnDiff)}`);
        assert.ok(cnDiff.codes.includes(cnSampleRes.rows[0].canonical_code.toUpperCase()),
          `CN 差异结果必须包含 ${cnSampleRes.rows[0].canonical_code}，实际 ${JSON.stringify(cnDiff.codes)}`);
        await pool.query(`UPDATE core.instruments SET updated_at = $2::timestamptz WHERE instrument_id = $1`, [cnSampleRes.rows[0].instrument_id, dbNowBefore]);
      } else {
        const cnDiff = await stockSelectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: '2026-09-24', sinceTimestamp: dbNowBefore });
        assert.strictEqual(typeof cnDiff.eligible, 'boolean');
      }
      if (hkSampleRes.rows[0]) {
        await pool.query(`UPDATE core.instruments SET updated_at = now() + interval '1 second' WHERE instrument_id = $1`, [hkSampleRes.rows[0].instrument_id]);
        const hkDiff = await stockSelectionRepo.loadChangedSecurityCodesSince({
          market: 'HK',
          asOfDate: '2026-09-24',
          sinceTimestamp: dbNowBefore,
        });
        assert.strictEqual(hkDiff.eligible, true, `HK 更新一只股票后必须 eligible=true: ${JSON.stringify(hkDiff)}`);
        assert.ok(hkDiff.codes.includes(hkSampleRes.rows[0].canonical_code.toUpperCase()),
          `HK 差异结果必须包含 ${hkSampleRes.rows[0].canonical_code}，实际 ${JSON.stringify(hkDiff.codes)}`);
        await pool.query(`UPDATE core.instruments SET updated_at = $2::timestamptz WHERE instrument_id = $1`, [hkSampleRes.rows[0].instrument_id, dbNowBefore]);
      } else {
        const hkDiff = await stockSelectionRepo.loadChangedSecurityCodesSince({ market: 'HK', asOfDate: '2026-09-24', sinceTimestamp: dbNowBefore });
        assert.strictEqual(typeof hkDiff.eligible, 'boolean');
      }

      // 10. F-02 第三轮：首次摘要读取抛错 fail-closed、二次摘要后/解除前数据变更被事务锁拦截、过期分区连续运行三次绝不误报 succeeded
      await pool.query(`UPDATE daily_prices SET price=11 WHERE username=$1 AND account_name=$2 AND price_date='2026-09-23' AND code='600000'`, [TEST_USER, TEST_ACCT]);
      await pool.query(`UPDATE nav_history SET nav=3.0, total_asset=300, cash_cny=190, market_value_cny=110 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-23'`, [TEST_USER, TEST_ACCT]);
      await putNav(await readVer(), false);
      await replayRepo.setAccountQuarantine({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, fromDate: '2026-09-23', toDate: '2026-09-24' });

      // 10a) 首次摘要读取抛错 → 注入 1.888888 → 必须保持隔离（绝不得 fail-open 解禁）
      const origReadDigest = replayRepo.readAccountNavDigest;
      let digestCallCount = 0;
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      try {
        replayRepo.readAccountNavDigest = async (...args) => {
          digestCallCount += 1;
          if (digestCallCount === 1) throw new Error('INJECTED_FIRST_DIGEST_ERROR');
          return origReadDigest(...args);
        };
        const rFirstDigestFail = await navSnapshotJob.runNavReconcileJob({
          targetDate: '2026-09-24',
          listAccountsFn: targetAccounts,
          compareFn: async (u, a, opts) => {
            const c = await replayNavJob.computeNavShadowComparison(u, a, opts);
            await pool.query(`UPDATE nav_history SET nav=1.888888 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`, [TEST_USER, TEST_ACCT]);
            return c;
          },
        });
        assert.strictEqual(rFirstDigestFail.ok, false, '首次摘要读取失败绝不得返回 ok=true');
        assert.deepStrictEqual(rFirstDigestFail.clearedAccounts, [], '首次摘要读取失败绝不得解除隔离');
        assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '错误净值 1.888888 仍存在，必须保持隔离');
      } finally {
        replayRepo.readAccountNavDigest = origReadDigest;
      }

      // 10b) 二次摘要读取完成后、解除隔离事务执行前数据变更 → 事务内锁定摘要复核必须拦截并保持隔离
      await putNav(await readVer(), false);
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      let postDigestCalls = 0;
      try {
        replayRepo.readAccountNavDigest = async (...args) => {
          const val = await origReadDigest(...args);
          postDigestCalls += 1;
          if (postDigestCalls === 2) {
            await pool.query(`UPDATE nav_history SET nav=1.888888 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`, [TEST_USER, TEST_ACCT]);
          }
          return val;
        };
        const rLateMutate = await navSnapshotJob.runNavReconcileJob({
          targetDate: '2026-09-24',
          listAccountsFn: targetAccounts,
        });
        assert.strictEqual(rLateMutate.ok, false, '二次摘要后数据变更绝不得返回 ok=true');
        assert.deepStrictEqual(rLateMutate.clearedAccounts, [], '二次摘要后数据变更绝不得解除隔离');
        assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, '必须保持隔离');
      } finally {
        replayRepo.readAccountNavDigest = origReadDigest;
      }

      // 10c) 目标日分区持续过期，不清检查点连续运行 3 次 → 必须始终 partial 且每次复查未完成账户
      await putNav(await readVer(), false);
      await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
      await pool.query(`UPDATE ops.dataset_partitions SET is_stale=true WHERE dataset_code='nav_snapshot' AND partition_key='2026-09-24'`);
      for (let round = 1; round <= 3; round += 1) {
        let called = 0;
        const rr = await navSnapshotJob.runNavReconcileJob({
          targetDate: '2026-09-24',
          listAccountsFn: targetAccounts,
          compareFn: async (u, a, opts) => {
            called += 1;
            return replayNavJob.computeNavShadowComparison(u, a, opts);
          },
        });
        assert.strictEqual(rr.status, 'partial', `第 ${round} 次分区过期运行必须为 partial，实际 ${rr.status}`);
        assert.strictEqual(rr.ok, false);
        assert.strictEqual(called, 1, `第 ${round} 次必须复查未完成账户`);
        assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true);
      }

      // 11. F-03 第三轮：过期 A 被超时接管后绝不得覆盖 B 留下的 pending+missingDates（含 A 成功与 A 抛错），以及 blocked 0 调用与恢复
      await pool.query(`DELETE FROM ops.nav_replay_queue WHERE account_id = $1`, [ACCOUNT_ID]);
      await replayRepo.enqueueEarliestReplay({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, earliestDate: '2026-09-23', reason: 'r3_lease_fence' });
      let releaseA;
      let aClaimed;
      const aClaimedPromise = new Promise((r) => { aClaimed = r; });
      const workerAPromise = replayNavJob.processPendingReplayQueue({
        maxAccounts: 50,
        recomputeFn: async (u) => {
          if (u === TEST_USER) {
            aClaimed();
            await new Promise((r) => { releaseA = r; });
          }
          return { ok: true };
        },
      });
      await aClaimedPromise;
      await pool.query(`UPDATE ops.nav_replay_queue SET updated_at = now() - interval '2 days' WHERE account_id=$1`, [ACCOUNT_ID]);
      const workerB = await replayNavJob.processPendingReplayQueue({
        maxAccounts: 50,
        recomputeFn: async (u) => (u === TEST_USER ? { ok: false, status: 'pending', missingDates: ['2026-09-23'] } : { ok: true }),
      });
      const bItem = workerB.processed.find((p) => p.accountId === ACCOUNT_ID);
      assert.ok(bItem && bItem.status === 'pending', `B 应接管并保持 pending: ${JSON.stringify(bItem)}`);
      releaseA();
      const workerA = await workerAPromise;
      const aItem = workerA.processed.find((p) => p.accountId === ACCOUNT_ID);
      assert.ok(aItem && aItem.ok === false && aItem.claimLost === true, `过期 A 必须识别失权 claimLost=true: ${JSON.stringify(aItem)}`);
      const afterRace = await replayRepo.readReplayQueueEntry(ACCOUNT_ID);
      assert.strictEqual(afterRace.status, 'pending', '过期 A 绝不得把 B 的 pending 覆盖成 completed');
      assert.deepStrictEqual(afterRace.remaining_dates, ['2026-09-23'], '过期 A 绝不得清除 B 记录的缺失日期');

      // 11b) 失败进入 blocked 后下一轮调用 0 次且仍报 partial；重新入队可恢复至 pending 并完成
      await pool.query(`UPDATE ops.nav_replay_queue SET status='blocked', last_error='permanent_fail' WHERE account_id=$1`, [ACCOUNT_ID]);
      let blockedCalls = 0;
      const runBlocked = await replayNavJob.processPendingReplayQueue({
        maxAccounts: 50,
        recomputeFn: async (u) => { if (u === TEST_USER) blockedCalls += 1; return { ok: true }; },
      });
      assert.strictEqual(blockedCalls, 0, 'blocked 项下一轮不得被自动回调');
      assert.strictEqual(runBlocked.ok, false, '存在 blocked 项时任务不得报告 ok=true');
      assert.ok(runBlocked.blockedCount >= 1 && runBlocked.remainingCount >= 1);
      await replayRepo.enqueueEarliestReplay({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, earliestDate: '2026-09-23', reason: 'manual_recover' });
      const runRecovered = await replayNavJob.processPendingReplayQueue({
        maxAccounts: 50,
        recomputeFn: async () => ({ ok: true }),
      });
      assert.ok(runRecovered.processed.some((p) => p.accountId === ACCOUNT_ID && p.ok === true));
      assert.strictEqual((await replayRepo.readReplayQueueEntry(ACCOUNT_ID)).status, 'completed');

      // 11c) F-03 参数化补全：过期 A 抛错时也不得覆盖 B 的 pending 或 completed 状态
      for (const bOutcome of [
        { label: 'B_pending', res: { ok: false, status: 'pending', missingDates: ['2026-09-23'] }, expectStatus: 'pending', expectDates: ['2026-09-23'] },
        { label: 'B_completed', res: { ok: true }, expectStatus: 'completed', expectDates: [] },
      ]) {
        await pool.query(`DELETE FROM ops.nav_replay_queue WHERE account_id = $1`, [ACCOUNT_ID]);
        await replayRepo.enqueueEarliestReplay({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, earliestDate: '2026-09-23', reason: bOutcome.label });
        let rejectA;
        let aStarted;
        const aStartedP = new Promise((r) => { aStarted = r; });
        const pA = replayNavJob.processPendingReplayQueue({
          maxAccounts: 50,
          recomputeFn: async (u) => {
            if (u === TEST_USER) {
              aStarted();
              await new Promise((_, rej) => { rejectA = () => rej(new Error('STALE_A_THROW')); });
            }
            return { ok: true };
          },
        });
        await aStartedP;
        await pool.query(`UPDATE ops.nav_replay_queue SET updated_at = now() - interval '2 days' WHERE account_id=$1`, [ACCOUNT_ID]);
        await replayNavJob.processPendingReplayQueue({
          maxAccounts: 50,
          recomputeFn: async (u) => (u === TEST_USER ? bOutcome.res : { ok: true }),
        });
        rejectA();
        const resA = await pA;
        const itemA = resA.processed.find((p) => p.accountId === ACCOUNT_ID);
        assert.ok(itemA && itemA.ok === false && itemA.claimLost === true, `${bOutcome.label}: 过期 A 抛错必须识别 claimLost=true`);
        const afterA = await replayRepo.readReplayQueueEntry(ACCOUNT_ID);
        assert.strictEqual(afterA.status, bOutcome.expectStatus, `${bOutcome.label}: 过期 A 抛错不得覆盖 B 状态`);
        assert.deepStrictEqual(afterA.remaining_dates, bOutcome.expectDates, `${bOutcome.label}: 过期 A 抛错不得覆盖 B 缺口列表`);
      }

      // 12. F-02 第四轮：事务内 getPartition 读取期间，第二连接并发 saveDailyPrices / publishDatasetPartition 必须被 FOR SHARE 阻塞，绝不能越过核对提交
      await pool.query(`UPDATE daily_prices SET price=11 WHERE username=$1 AND account_name=$2 AND price_date='2026-09-23' AND code='600000'`, [TEST_USER, TEST_ACCT]);
      await pool.query(`UPDATE nav_history SET nav=3.0, total_asset=300, cash_cny=190, market_value_cny=110 WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-23'`, [TEST_USER, TEST_ACCT]);
      await pool.query(
        `INSERT INTO ops.dataset_partitions (dataset_code, scope_key, partition_key, status, data_as_of, is_stale, diagnostics)
         VALUES ('nav_snapshot', 'GLOBAL', '2026-09-24', 'published', '2026-09-24', false, '{"quality_status":"passed"}'::jsonb)
         ON CONFLICT (dataset_code, scope_key, partition_key) DO UPDATE
         SET status = 'published', data_as_of = '2026-09-24', is_stale = false, diagnostics = '{"quality_status":"passed"}'::jsonb`,
      );
      await putNav(await readVer(), false);
      const origGetPartition = datasetPartitions.getPartition;
      const runTxLockRace = async (label, secondConnSql, params) => {
        await replayRepo.setAccountQuarantine({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, fromDate: '2026-09-23', toDate: '2026-09-24' });
        await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
        let releaseGetPart;
        let getPartEntered;
        let txGetPartHits = 0;
        const enteredP = new Promise((r) => { getPartEntered = r; });
        datasetPartitions.getPartition = async (code, scope, key, executor) => {
          const val = await origGetPartition(code, scope, key, executor);
          if (executor && code === 'nav_snapshot' && key === '2026-09-24') {
            txGetPartHits += 1;
            if (txGetPartHits === 1) {
              getPartEntered();
              await new Promise((r) => { releaseGetPart = r; });
            }
          }
          return val;
        };
        try {
          const reconcileP = navSnapshotJob.runNavReconcileJob({
            targetDate: '2026-09-24',
            listAccountsFn: targetAccounts,
          });
          await enteredP;
          const conn2 = await pool.connect();
          let blockedByLock = false;
          try {
            await conn2.query('BEGIN');
            await conn2.query(`SET LOCAL lock_timeout = '400ms'`);
            await conn2.query(secondConnSql, params);
            await conn2.query('COMMIT');
          } catch (lockErr) {
            await conn2.query('ROLLBACK').catch(() => {});
            blockedByLock = lockErr && (lockErr.code === '55P03' || /lock timeout/i.test(String(lockErr.message || '')));
            if (!blockedByLock) throw lockErr;
          } finally {
            conn2.release();
          }
          releaseGetPart();
          await reconcileP;
          assert.strictEqual(blockedByLock, true, `${label}: 第二连接并发写必须被事务 FOR SHARE 锁阻塞（55P03），禁止抢先越过核对提交`);
        } finally {
          datasetPartitions.getPartition = origGetPartition;
        }
      };
      await runTxLockRace(
        'F02_r4_concurrent_daily_price_update',
        `UPDATE daily_prices SET price = 15 WHERE username = $1 AND account_name = $2 AND price_date = '2026-09-23' AND code = '600000'`,
        [TEST_USER, TEST_ACCT],
      );
      await runTxLockRace(
        'F02_r4_concurrent_partition_stale',
        `UPDATE ops.dataset_partitions SET is_stale = true WHERE dataset_code = 'nav_snapshot' AND scope_key = 'GLOBAL' AND partition_key = '2026-09-24'`,
        [],
      );
      await runTxLockRace(
        'F02_r5_concurrent_fx_insert',
        `INSERT INTO market.fx_rates(base_currency, quote_currency, rate_date, source_id, rate, fetched_at)
         VALUES ('HKD', 'CNY', '2026-09-22', 1, 0.898, now())
         ON CONFLICT (base_currency, quote_currency, rate_date, source_id) DO UPDATE SET rate = EXCLUDED.rate`,
        [],
      );

      // 12b) F-02 第五轮：仅改 24 日 diagnostics.homepageBasis.externalTransfer (100→999) 或 previousNav (3→999)，
      //      全量 to_jsonb 摘要必须立即检测变化并拒绝解除隔离
      for (const patch of [
        { label: 'externalTransfer_999', expr: `jsonb_set(diagnostics, '{homepageBasis,externalTransfer}', '999'::jsonb)` },
        { label: 'previousNav_999', expr: `jsonb_set(diagnostics, '{homepageBasis,previousNav}', '999'::jsonb)` },
      ]) {
        await pool.query(`UPDATE ops.dataset_partitions SET is_stale = false WHERE dataset_code = 'nav_snapshot' AND partition_key = '2026-09-24'`);
        await putNav(await readVer(), false);
        await replayRepo.setAccountQuarantine({ accountId: ACCOUNT_ID, username: TEST_USER, accountName: TEST_ACCT, fromDate: '2026-09-23', toDate: '2026-09-24' });
        await pool.query(`DELETE FROM ops.nav_reconcile_state WHERE run_date = '2026-09-24'`);
        const rBasis = await navSnapshotJob.runNavReconcileJob({
          targetDate: '2026-09-24',
          listAccountsFn: targetAccounts,
          compareFn: async (u, a, opts) => {
            const c = await replayNavJob.computeNavShadowComparison(u, a, opts);
            await pool.query(
              `UPDATE nav_history SET diagnostics = ${patch.expr} WHERE username = $1 AND account_name = $2 AND nav_date = '2026-09-24'`,
              [TEST_USER, TEST_ACCT],
            );
            return c;
          },
        });
        assert.strictEqual(rBasis.ok, false, `${patch.label}: 比较依据变更绝不得返回 ok=true`);
        assert.deepStrictEqual(rBasis.clearedAccounts, [], `${patch.label}: 比较依据变更绝不得解除隔离`);
        assert.strictEqual(await replayRepo.isAccountQuarantined(ACCOUNT_ID), true, `${patch.label}: 必须保持隔离`);
      }
    } finally {
      server.close();
    }

    // 13. F-06 第六轮真实 PG 混合来源增量回归：验证同批改分红+PB、恢复、行业归属到期+PB、财报明细反转+PB、宽表资产负债+PB、
    //     停牌/分红删除、全局表增删、跨事务提交均与清空缓存全量重算完全一致（含 HK 14 字段签名与 SQL 无错误）。
    {
      const pbProjectionRepo = require('../repositories/pbProjectionRepository');
      const stockProjectionRepo = require('../repositories/stockProjectionRepository');
      const selectionRepo = require('../repositories/stockSelectionRepository');
      const selectionService = require('../services/stockSelectionService');
      const realtimeCache = require('../application/stockSelection/realtimeCache');
      const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');
      const RULES = require('../domain/stockSelectionRules');

      const AS_OF_SEL = '2026-11-18';
      const SEL_CODES = ['699301.SH', '699302.SH', '699303.SH', '699304.SH'];
      const STRATEGY = RULES.STRATEGY_CODE || 'v1';
      const compIds = [];
      const instIds = [];
      const repIds = [];
      const factIds = [];
      const memIds = [];
      const caIds = [];
      const balIds = [];
      const insertedCal = [];
      const suspKeys = [];
      let tmpNodeId = null;
      let tmpGlobalNodeId = null;
      let insertedIdx = false;

      const origLoadUniverse = selectionRepo.loadUniverse;
      let prevIncrementalEnabled;
      const clientSel = await pool.connect();
      try {
        const { rows: [src] } = await clientSel.query(`SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official' LIMIT 1`);
        assert.ok(src, '隔离库缺少 lixinger_official 数据源');
        const sourceId = src.source_id;
        const { rows: [tax] } = await clientSel.query(`SELECT taxonomy_id FROM core.industry_taxonomies WHERE taxonomy_code='SW2021' LIMIT 1`);
        assert.ok(tax, '隔离库缺少 SW2021 行业分类');
        const { rows: [node] } = await clientSel.query(
          `INSERT INTO core.industry_nodes(taxonomy_id,industry_code,industry_name,level) VALUES($1,'RT_F06_R6_IND','F06回归行业',1) RETURNING industry_node_id`,
          [tax.taxonomy_id],
        );
        tmpNodeId = node.industry_node_id;

        for (let d = new RealDate('2025-12-01T00:00:00Z'); d <= new RealDate(`${AS_OF_SEL}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
          if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
          const ds = d.toISOString().slice(0, 10);
          const calRes = await clientSel.query(`INSERT INTO market.trade_calendar(exchange,trade_date,is_open) VALUES('SSE',$1::date,true) ON CONFLICT DO NOTHING RETURNING trade_date`, [ds]);
          if (calRes.rowCount > 0) insertedCal.push(ds);
        }
        const idxRes = await clientSel.query(
          `INSERT INTO market.index_valuation_history(index_code,valuation_method,trade_date,close,pe_ttm,pb,source_code) VALUES('000985','market_cap_weighted',$1::date,6000,15,1.5,'lixinger_official') ON CONFLICT DO NOTHING`,
          [AS_OF_SEL],
        );
        insertedIdx = idxRes.rowCount > 0;

        for (let idx = 0; idx < SEL_CODES.length; idx++) {
          const code = SEL_CODES[idx];
          const { rows: [c] } = await clientSel.query(`INSERT INTO core.companies(legal_name,short_name,country_code,company_type) VALUES($1,$2,'CN','listed') RETURNING company_id`, [`F06R6_${code}`, code]);
          compIds.push(Number(c.company_id));
          const { rows: [i] } = await clientSel.query(`INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,status) VALUES($1,$2,'stock','CN','SSE','CNY',DATE '2010-01-01','listed') RETURNING instrument_id`, [code, `F06R6_${code}`]);
          instIds.push(Number(i.instrument_id));
          await clientSel.query(`INSERT INTO core.company_instruments(company_id,instrument_id,relation_type,valid_from) VALUES($1,$2,'issued_by','2010-01-01')`, [c.company_id, i.instrument_id]);
          const { rows: [m] } = await clientSel.query(`INSERT INTO core.company_industry_memberships(company_id,industry_node_id,source_id,valid_from,is_current) VALUES($1,$2,$3,'2010-01-01',true) RETURNING membership_id`, [c.company_id, tmpNodeId, sourceId]);
          memIds.push(m.membership_id);
          await clientSel.query(`INSERT INTO market.daily_valuations(instrument_id,trade_date,source_id,pb,pe_ttm,total_market_cap,currency_code) VALUES($1,$2::date,$3,$4,$5,50000000000,'CNY')`, [i.instrument_id, AS_OF_SEL, sourceId, String(1.1 + idx * 0.1), String(7 + idx)]);
          await clientSel.query(`INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,open,high,low,close,volume,amount,bar_status,price_adjust,quality_status) VALUES($1,$2::date,$3,$4,$4,$4,$4,1000,10000,'terminal','none','passed')`, [i.instrument_id, AS_OF_SEL, sourceId, 10 + idx]);

          for (let year = 2015; year <= 2025; year++) {
            const { rows: [rep] } = await clientSel.query(
              `INSERT INTO fundamental.financial_reports(company_id,report_kind,period_end,period_type,statement_scope,announced_at,source_id,raw_payload,source_version,update_flag,is_current_version,report_type) VALUES($1,'income',$2::date,'annual','consolidated',$3::date,$4,$5::jsonb,'v1','',true,'1') RETURNING report_id`,
              [c.company_id, `${year}-12-31`, `${year + 1}-03-31`, sourceId, JSON.stringify({ ts_code: code })],
            );
            repIds.push(rep.report_id);
            const { rows: [f1] } = await clientSel.query(
              `INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated) VALUES($1,'income','net_profit_parent',1e9,'CNY','CNY','src_field',false) RETURNING fact_id`,
              [rep.report_id],
            );
            factIds.push({ factId: f1.fact_id, idx, year });
            await clientSel.query(`INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated) VALUES($1,'balance','equity_parent',5e10,'CNY','CNY','src_field',false)`, [rep.report_id]);
            const { rows: [brep] } = await clientSel.query(
              `INSERT INTO fundamental.financial_reports(company_id,report_kind,period_end,period_type,statement_scope,announced_at,source_id,raw_payload,source_version,update_flag,is_current_version,report_type) VALUES($1,'balance',$2::date,'annual','consolidated',$3::date,$4,$5::jsonb,'v1','',true,'1') RETURNING report_id`,
              [c.company_id, `${year}-12-31`, `${year + 1}-03-31`, sourceId, JSON.stringify({ ts_code: code })],
            );
            repIds.push(brep.report_id);
            await clientSel.query(`INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated) VALUES($1,'balance','total_assets',1e10,'CNY','CNY','src_field',false)`, [brep.report_id]);
            await clientSel.query(`INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated) VALUES($1,'balance','total_liabilities',6e9,'CNY','CNY','src_field',false)`, [brep.report_id]);
            if (year === 2025) {
              const { rows: [bal] } = await clientSel.query(
                `INSERT INTO fundamental.statement_balance_cas(report_id,company_id,period_end,period_type,announced_at,currency_code,source_id,bs_tca,bs_tcl,bs_tl) VALUES($1,$2,'2025-12-31'::date,'annual','2026-03-31'::date,'CNY',$3,5e9,2e9,3e9) RETURNING statement_id`,
                [brep.report_id, c.company_id, sourceId],
              );
              balIds.push({ statementId: bal.statement_id, idx });
            }
            const { rows: [ca] } = await clientSel.query(
              `INSERT INTO fundamental.corporate_actions(instrument_id,action_type,fiscal_period_end,announced_at,ex_date,status,cash_per_share_pre_tax,stock_dividend_ratio,capitalization_ratio,total_cash_amount,currency_code,source_id,source_key) VALUES($1,'dividend',$2::date,$3::date,$4::date,'实施',0.5,0,0,1e8,'CNY',$5,$6) RETURNING action_id`,
              [i.instrument_id, `${year}-12-31`, `${year + 1}-05-01`, `${year + 1}-06-15`, sourceId, `F06R6-DIV-${i.instrument_id}-${year}`],
            );
            caIds.push({ actionId: ca.action_id, idx, year });
          }
        }

        await pbProjectionRepo.rebuildProjectionRange({
          market: 'CN', fromDate: '2016-11-18', toDate: AS_OF_SEL,
          months: pbProjectionRepo.monthsBetween('2016-11-18', AS_OF_SEL), instrumentIds: instIds,
        }, clientSel);

        const hkSig = await selectionRepo.loadSelectionInputSignature({ market: 'HK', asOfDate: AS_OF_SEL });
        assert.strictEqual(Object.keys(hkSig).length, 14, 'HK 签名必须包含全部 14 项字段');
        const hkDiff = await selectionRepo.loadChangedSecurityCodesSince({ market: 'HK', asOfDate: AS_OF_SEL, sinceTimestamp: hkSig.dbNow, expectedInputSignature: hkSig });
        assert.strictEqual(typeof hkDiff.eligible, 'boolean', 'HK 增量差异查询不得抛 SQL 异常');

        selectionRepo.loadUniverse = async (args, tx) => (args && args.codes ? origLoadUniverse(args, tx) : origLoadUniverse({ ...args, codes: SEL_CODES }, tx));
        const viewOf = (res) => ({
          publishable: res.entry.quality.publishable,
          reasons: res.entry.quality.reasons,
          passed: res.entry.quality.passed,
          failures: res.entry.quality.failures,
          withIndustry: res.entry.coverage.withIndustry,
          rows: (res.entry.rows || []).map((r) => ({
            code: r.code,
            filter_status: r.filter_status,
            industry_code: r.industry_code || null,
            profit_status: r.profit_status || null,
            pb_rank: r.pb_rank ?? null,
            pe_rank: r.pe_rank ?? null,
            dividend_rank: r.dividend_rank ?? null,
            total_score: r.total_score ?? null,
            selection_order: r.selection_order ?? null,
            rank_ready: r.rank_ready,
            exclusion_reasons: r.exclusion_reasons || [],
          })).sort((a, b) => a.code.localeCompare(b.code)),
        });

        const assertMixedParity = async (label, mutateFn, expectInc = true) => {
          await mutateFn();
          await revisionRepo.bumpRevision(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN);
          const live = await selectionService.loadScreenDataset({ market: 'CN', strategyCode: STRATEGY, asOfDate: AS_OF_SEL, refresh: false });
          realtimeCache.clearUnifiedScreenCache();
          const full = await selectionService.loadScreenDataset({ market: 'CN', strategyCode: STRATEGY, asOfDate: AS_OF_SEL, refresh: false });
          assert.deepStrictEqual(viewOf(live), viewOf(full), `F-06 R6 ${label}: live 与全量重算结果不一致`);
          if (expectInc !== null) {
            assert.strictEqual(live.entry.incremental, expectInc, `F-06 R6 ${label}: incremental 预期 ${expectInc}`);
          }
          return viewOf(live);
        };

        prevIncrementalEnabled = process.env.SCREEN_INCREMENTAL_ENABLED;
        process.env.SCREEN_INCREMENTAL_ENABLED = '1';
        realtimeCache.clearUnifiedScreenCache();
        const baseLive = await selectionService.loadScreenDataset({ market: 'CN', strategyCode: STRATEGY, asOfDate: AS_OF_SEL });
        const baseV = viewOf(baseLive);
        assert.strictEqual(baseV.passed, 4, `F-06 R6 基线 4 股应全部 PASS，实际 ${JSON.stringify(baseV)}`);

        const divPb = await assertMixedParity('div+pb', async () => {
          await clientSel.query('BEGIN');
          await stockProjectionRepo.upsertCorporateAction({
            instrumentId: instIds[2], actionType: 'dividend', fiscalPeriodEnd: '2025-12-31', announcedAt: '2026-05-01', exDate: '2026-06-15',
            status: '实施', cashPerSharePreTax: 0, stockDividendRatio: 0, capitalizationRatio: 0, totalCashAmount: 0, currencyCode: 'CNY',
            sourceId, sourceKey: `F06R6-DIV-${instIds[2]}-2025`,
          }, clientSel);
          await clientSel.query(`UPDATE market.daily_valuations SET pb = 2.7 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[0], AS_OF_SEL]);
          await clientSel.query('COMMIT');
        }, true);
        assert.strictEqual(divPb.rows.find((r) => r.code === SEL_CODES[2]).filter_status, 'FAIL', 'div+pb: 分红归零股票必须判 FAIL');

        const divRest = await assertMixedParity('div+pb_restore', async () => {
          await clientSel.query('BEGIN');
          await stockProjectionRepo.upsertCorporateAction({
            instrumentId: instIds[2], actionType: 'dividend', fiscalPeriodEnd: '2025-12-31', announcedAt: '2026-05-01', exDate: '2026-06-15',
            status: '实施', cashPerSharePreTax: 0.5, stockDividendRatio: 0, capitalizationRatio: 0, totalCashAmount: 1e8, currencyCode: 'CNY',
            sourceId, sourceKey: `F06R6-DIV-${instIds[2]}-2025`,
          }, clientSel);
          await clientSel.query(`UPDATE market.daily_valuations SET pb = 1.1 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[0], AS_OF_SEL]);
          await clientSel.query('COMMIT');
        }, true);
        assert.strictEqual(divRest.passed, 4, 'div+pb_restore: 恢复后 4 股必须全部 PASS');

        const indPb = await assertMixedParity('ind+pb', async () => {
          await clientSel.query('BEGIN');
          await clientSel.query(`UPDATE core.company_industry_memberships SET valid_to='2026-11-17', is_current=false WHERE membership_id=$1`, [memIds[2]]);
          await clientSel.query(`UPDATE market.daily_valuations SET pb = 2.7 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[0], AS_OF_SEL]);
          await clientSel.query('COMMIT');
        }, true);
        assert.strictEqual(indPb.rows.find((r) => r.code === SEL_CODES[2]).industry_code, null, 'ind+pb: 到期行业归属必须被清除');

        await assertMixedParity('ind+pb_restore', async () => {
          await clientSel.query('BEGIN');
          await clientSel.query(`UPDATE core.company_industry_memberships SET valid_to=NULL, is_current=true WHERE membership_id=$1`, [memIds[2]]);
          await clientSel.query(`UPDATE market.daily_valuations SET pb = 1.1 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[0], AS_OF_SEL]);
          await clientSel.query('COMMIT');
        }, true);

        const fact1 = factIds.find((f) => f.idx === 1 && f.year === 2025);
        await assertMixedParity('fact+pb', async () => {
          await clientSel.query('BEGIN');
          await clientSel.query(`UPDATE fundamental.financial_facts SET numeric_value = -1e9 WHERE fact_id = $1`, [fact1.factId]);
          await clientSel.query(`UPDATE market.daily_valuations SET pb = 2.8 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[0], AS_OF_SEL]);
          await clientSel.query('COMMIT');
        }, true);

        // 宽表 statement_balance_cas + PB 变更、停牌/分红删除、全局表增删均须正确识别或回退全量
        const sigBeforeBal = await selectionRepo.loadSelectionInputSignature({ market: 'CN', asOfDate: AS_OF_SEL });
        await clientSel.query('BEGIN');
        await clientSel.query(`UPDATE fundamental.statement_balance_cas SET bs_tca = 1e9 WHERE statement_id = $1`, [balIds[3].statementId]);
        await clientSel.query(`UPDATE market.daily_valuations SET pb = 2.9 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[0], AS_OF_SEL]);
        await clientSel.query('COMMIT');
        const diffBal = await selectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: AS_OF_SEL, sinceTimestamp: sigBeforeBal.dbNow, expectedInputSignature: sigBeforeBal });
        assert.ok(!diffBal.eligible || (diffBal.codes.includes(SEL_CODES[0]) && diffBal.codes.includes(SEL_CODES[3])), `bal+pb 必须含两股或回退全量: ${JSON.stringify(diffBal)}`);

        const sigBeforeSusp = await selectionRepo.loadSelectionInputSignature({ market: 'CN', asOfDate: AS_OF_SEL });
        await clientSel.query(`INSERT INTO market.stock_suspend_calendar(instrument_id,trade_date,suspend_type,source_id) VALUES($1,$2::date,'S',$3)`, [instIds[1], AS_OF_SEL, sourceId]);
        suspKeys.push([instIds[1], AS_OF_SEL]);
        const diffSuspIns = await selectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: AS_OF_SEL, sinceTimestamp: sigBeforeSusp.dbNow, expectedInputSignature: sigBeforeSusp });
        assert.strictEqual(diffSuspIns.eligible, false, '停牌新增必须回退全量');

        const sigBeforeCaDel = await selectionRepo.loadSelectionInputSignature({ market: 'CN', asOfDate: AS_OF_SEL });
        const ca3_2025 = caIds.find((c) => c.idx === 3 && c.year === 2025);
        await clientSel.query(`DELETE FROM fundamental.corporate_actions WHERE action_id = $1`, [ca3_2025.actionId]);
        const diffCaDel = await selectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: AS_OF_SEL, sinceTimestamp: sigBeforeCaDel.dbNow, expectedInputSignature: sigBeforeCaDel });
        assert.strictEqual(diffCaDel.eligible, false);
        assert.strictEqual(diffCaDel.reason, 'input_row_set_changed');

        const sigBeforeNode = await selectionRepo.loadSelectionInputSignature({ market: 'CN', asOfDate: AS_OF_SEL });
        const { rows: [gn] } = await clientSel.query(`INSERT INTO core.industry_nodes(taxonomy_id,industry_code,industry_name,level) VALUES($1,'RT_F06_TMP','F06临时行业',1) RETURNING industry_node_id`, [tax.taxonomy_id]);
        tmpGlobalNodeId = gn.industry_node_id;
        const diffNodeIns = await selectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: AS_OF_SEL, sinceTimestamp: sigBeforeNode.dbNow, expectedInputSignature: sigBeforeNode });
        assert.strictEqual(diffNodeIns.eligible, false);
        assert.strictEqual(diffNodeIns.reason, 'global_table_changed');
        const sigBeforeNodeDel = await selectionRepo.loadSelectionInputSignature({ market: 'CN', asOfDate: AS_OF_SEL });
        await clientSel.query(`DELETE FROM core.industry_nodes WHERE industry_node_id = $1`, [tmpGlobalNodeId]);
        tmpGlobalNodeId = null;
        const diffNodeDel = await selectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: AS_OF_SEL, sinceTimestamp: sigBeforeNodeDel.dbNow, expectedInputSignature: sigBeforeNodeDel });
        assert.strictEqual(diffNodeDel.eligible, false);
        assert.strictEqual(diffNodeDel.reason, 'input_row_set_changed');

        // 跨事务：先开始写事务 → 读取基座签名 → 写事务提交 → 必须捕获变更
        const txWriter = await pool.connect();
        try {
          await txWriter.query('BEGIN');
          await txWriter.query(`UPDATE market.daily_valuations SET pb = 3.3 WHERE instrument_id = $1 AND trade_date = $2::date`, [instIds[3], AS_OF_SEL]);
          const midSig = await selectionRepo.loadSelectionInputSignature({ market: 'CN', asOfDate: AS_OF_SEL });
          await txWriter.query('COMMIT');
          const diffCross = await selectionRepo.loadChangedSecurityCodesSince({ market: 'CN', asOfDate: AS_OF_SEL, sinceTimestamp: midSig.dbNow, expectedInputSignature: midSig });
          assert.ok(!diffCross.eligible || diffCross.codes.includes(SEL_CODES[3]), `跨事务变更必须捕获 699304.SH 或回退全量: ${JSON.stringify(diffCross)}`);
        } finally {
          txWriter.release();
        }
      } finally {
        if (prevIncrementalEnabled === undefined) delete process.env.SCREEN_INCREMENTAL_ENABLED;
        else process.env.SCREEN_INCREMENTAL_ENABLED = prevIncrementalEnabled;
        selectionRepo.loadUniverse = origLoadUniverse;
        realtimeCache.clearUnifiedScreenCache();
        await clientSel.query('ROLLBACK').catch(() => {});
        for (const [id, td] of suspKeys) await clientSel.query(`DELETE FROM market.stock_suspend_calendar WHERE instrument_id=$1 AND trade_date=$2::date`, [id, td]).catch(() => {});
        if (instIds.length) await clientSel.query(`DELETE FROM analytics.stock_daily_pb_picked WHERE instrument_id = ANY($1::bigint[])`, [instIds]).catch(() => {});
        if (balIds.length) await clientSel.query(`DELETE FROM fundamental.statement_balance_cas WHERE statement_id = ANY($1::bigint[])`, [balIds.map((b) => b.statementId)]).catch(() => {});
        if (repIds.length) {
          await clientSel.query(`DELETE FROM fundamental.financial_facts WHERE report_id = ANY($1::bigint[])`, [repIds]).catch(() => {});
          await clientSel.query(`DELETE FROM fundamental.financial_reports WHERE report_id = ANY($1::bigint[])`, [repIds]).catch(() => {});
        }
        if (caIds.length) await clientSel.query(`DELETE FROM fundamental.corporate_actions WHERE action_id = ANY($1::bigint[])`, [caIds.map((c) => c.actionId)]).catch(() => {});
        if (memIds.length) await clientSel.query(`DELETE FROM core.company_industry_memberships WHERE membership_id = ANY($1::bigint[])`, [memIds]).catch(() => {});
        if (instIds.length) {
          await clientSel.query(`DELETE FROM market.daily_valuations WHERE instrument_id = ANY($1::bigint[])`, [instIds]).catch(() => {});
          await clientSel.query(`DELETE FROM market.daily_bars WHERE instrument_id = ANY($1::bigint[])`, [instIds]).catch(() => {});
          await clientSel.query(`DELETE FROM core.company_instruments WHERE instrument_id = ANY($1::bigint[])`, [instIds]).catch(() => {});
          await clientSel.query(`DELETE FROM core.instruments WHERE instrument_id = ANY($1::bigint[])`, [instIds]).catch(() => {});
        }
        if (compIds.length) await clientSel.query(`DELETE FROM core.companies WHERE company_id = ANY($1::bigint[])`, [compIds]).catch(() => {});
        if (tmpGlobalNodeId) await clientSel.query(`DELETE FROM core.industry_nodes WHERE industry_node_id = $1`, [tmpGlobalNodeId]).catch(() => {});
        if (tmpNodeId) await clientSel.query(`DELETE FROM core.industry_nodes WHERE industry_node_id = $1`, [tmpNodeId]).catch(() => {});
        if (insertedCal.length) await clientSel.query(`DELETE FROM market.trade_calendar WHERE exchange='SSE' AND trade_date = ANY($1::date[])`, [insertedCal]).catch(() => {});
        if (insertedIdx) await clientSel.query(`DELETE FROM market.index_valuation_history WHERE index_code='000985' AND trade_date=$1::date`, [AS_OF_SEL]).catch(() => {});
        clientSel.release();
      }
    }

    console.log('OK perf-db-migration-and-replay.test.js: 迁移 265、版本向量、回滚隔离、F-01 5行真实API矩阵与影子捕获、F-02真库隔离门禁与并发CAS、F-03入队/抢占/超时/僵尸接管/领取令牌、F-06两市场真SQL变更识别与第六轮混合来源端到端等价回归全部通过');
  } finally {
    await cleanup();
    await pool.end().catch(() => {});
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

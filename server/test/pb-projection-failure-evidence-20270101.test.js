'use strict';

// 失败证据跨轮次不丢失。使用独立迁移库，验证实际分区、月汇总、轮换与成功水位。
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { testDatabaseConfig } = require('./lib/testDatabase');
const { createMigratedDatabase } = require('./helpers/migrated-database');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

async function verify(pool) {
  const sync = require('../services/pbProjectionSync');
  const repo = require('../repositories/pbProjectionRepository');
  const master = require('../repositories/stockProjectionRepository');
  const { publishDatasetPartition } = require('../services/datasetPartitions');
  const query = async (sql, args) => (await pool.query(sql, args)).rows;
  const sources = await master.sourceIds(pool);
  const ids = [];
  for (const code of [TOXIC_FIXTURES.HOMOMORPHIC_CODES.cnStock, TOXIC_FIXTURES.HOMOMORPHIC_CODES.dualCn]) {
    await master.ensureMaster(pool, code, sources, { ts_code: code, market: '主板', name: code, list_date: '20010101' });
    const [row] = await query('SELECT instrument_id FROM core.instruments WHERE canonical_code=$1', [code]);
    ids.push(Number(row.instrument_id));
  }
  const market = 'CN';
  const today = sync.todayShanghai();
  const old = '2017-12-20';
  const state = (partitionKey = today) => repo.readPbProjectionPartitionState({ market, partitionKey });
  const reject = (partitionKey, diagnostics) => publishDatasetPartition('pb_projection', market, {
    partitionKey, status: 'rejected', diagnostics: { quality_status: 'failed', ...diagnostics },
  });
  const setWrong = (id, first, last, days) => query(`
    UPDATE analytics.instrument_pb_monthly_summary SET exempt_days=$4
     WHERE instrument_id=$1 AND cal_year=2017 AND cal_month BETWEEN $2 AND $3`, [id, first, last, days]);
  const run = () => sync.reconcilePbProjectionSample({ markets: [market], force: true });
  await query(`INSERT INTO market.daily_valuations
    (instrument_id,trade_date,source_id,pb,pe_ttm,total_market_cap,currency_code)
    VALUES ($1,'2017-10-10',$2,1,1,1,'CNY')`, [ids[0], sources.tushare]);
  await repo.writeSyncCursor({ scopeKey: 'pb_projection:CN', datasetCode: 'pb_projection', lastSuccessDate: today });
  await sync.ensureInstrumentMonthlyCoverage({ market, instrumentIds: ids });
  const failures = [];
  const check = (actual, expected, label) => {
    try { assert.deepEqual(actual, expected, label); } catch (err) { failures.push(err.message); }
  };
  for (const [a, b] of [ids, ids.slice().reverse()]) {
    await query("DELETE FROM ops.dataset_partitions WHERE dataset_code='pb_projection'");
    await query("DELETE FROM ops.sync_cursors WHERE scope_key LIKE 'pb_projection:reconcile%'");
    await query("DELETE FROM ops.pb_reconcile_samples WHERE market='CN'");
    for (const week of [sync.weekStartMonday(today), sync.weekStartMonday(old)]) {
      await query(`INSERT INTO ops.pb_reconcile_samples
        (market,week_start,algorithm_version,cutoff_month,instrument_id,reason,ordinal)
        VALUES ('CN',$1::date,'v1','2017-09',$2,'rotating',1)`, [week, b]);
    }
    const prior = { scope_instruments: [a], window_months: ['2017-01'] };
    await setWrong(a, 1, 1, 9);
    await reject(today, prior);
    await setWrong(b, 2, 8, 9);
    const original = repo.readPbProjectionPartitionState;
    let injected = false;
    try {
      repo.readPbProjectionPartitionState = async () => {
        injected = true;
        throw new Error('injected prior state read error');
      };
      const blocked = await run();
      assert.ok(injected && !blocked.ok && blocked.markets.CN.pendingFullRebuild);
    } finally {
      repo.readPbProjectionPartitionState = original;
    }
    check((await state()).diagnostics.scope_instruments, [a], '二次失败读异常必须保留原分区');
    await setWrong(b, 2, 8, 0);
    check((await run()).ok, false, '仅修乙时甲仍有差异');
    check(await query("SELECT scope_key FROM ops.sync_cursors WHERE scope_key LIKE 'pb_projection:reconcile%'"),
      [], '未复核原范围时不得推进水位与轮换');

    // 读恢复后重复失败，两份范围均须保留。先修甲、只修乙、全修和幂等重跑。
    await reject(today, prior);
    await setWrong(b, 2, 8, 9);
    assert.equal((await run()).ok, false);
    check(new Set((await state()).diagnostics.scope_instruments), new Set(ids), '同日两轮失败对象须保留');
    const groups = (await state()).diagnostics.failure_scopes;
    check(groups?.find(group => group.scope_instruments.includes(a)), prior, '甲原始月份必须独立复核');
    await setWrong(a, 1, 1, 0);
    check((await run()).ok, false, '只修甲不得发布');
    await setWrong(a, 1, 1, 9);
    await setWrong(b, 2, 8, 0);
    check((await run()).ok, false, '只修乙不得发布');
    await setWrong(a, 1, 1, 0);
    assert.equal((await run()).ok, true);
    assert.equal((await state()).status, 'published');
    assert.equal((await run()).ok, true);

    for (const diagnostics of [
      { reason: 'other_failure' },
      { scope_instruments: [], window_months: [] },
      { scope_instruments: null, window_months: null },
      { scope_instruments: [b, TOXIC_FIXTURES.UNSAFE_NUMERIC_STRING_ID], window_months: ['2017-01'] },
      { scope_instruments: [b], window_months: ['2017-01', 'bad-month'] },
      { scope_instruments: [b], window_months: ['2017-01'], failure_scopes: [prior] },
    ]) {
      await reject(old, diagnostics);
      try { await run(); }
      catch (error) { failures.push('坏清单不得中断整轮对账 ' + error.message); }
      check((await state(old)).status, 'rejected', '显式空清单和损坏清单均不得缩小或替换范围');
    }
    await reject(old, { reason: 'pb_projection_reconcile' });
    // 本次先自愈乙的一处缺行。历史冻结证据读取出错仍须拦住水位，再次执行才能恢复。
    await query("DELETE FROM ops.sync_cursors WHERE scope_key LIKE 'pb_projection:reconcile%'");
    await query(`DELETE FROM analytics.instrument_pb_monthly_summary
      WHERE instrument_id=$1 AND cal_year=2017 AND cal_month=2`, [b]);
    const readWeek = repo.readFrozenReconcileWindowForWeek;
    try {
      repo.readFrozenReconcileWindowForWeek = async () => { throw new Error('injected frozen read error'); };
      const repaired = await run();
      assert.equal(repaired.markets.CN.repairedMissingMonths, 1);
      check(repaired.ok, false, '补行后仍须处理旧分区读取失败');
      check(repaired.markets.CN.recoveryReadFailed, true, '冻结样本读异常必须显式上报');
      check((await state(old)).status, 'rejected', '不可用的冻结样本不得代替恢复证据');
      check(await query("SELECT scope_key FROM ops.sync_cursors WHERE scope_key LIKE 'pb_projection:reconcile%'"),
        [], '补行成功但读不到旧证据时不得推进水位与轮换');
    } finally {
      repo.readFrozenReconcileWindowForWeek = readWeek;
    }
    const legacy = await run();
    assert.deepEqual(legacy.markets.CN.recoveredPartitions, [old]);
    assert.equal((await state(old)).status, 'published');
  }
  assert.deepEqual(failures, []);
}

async function main() {
  const admin = new Client(testDatabaseConfig());
  const name = 'portfolio_test_pb_evidence_' + randomBytes(6).toString('hex');
  await admin.connect();
  try {
    await createMigratedDatabase(admin, name);
    process.env.PB_PROJECTION_SYNC_IN_TESTS = '1';
    await verify(require('../db/connection').pool);
  } finally {
    try {
      if (process.env.PGDATABASE === name) {
        await require('../db/connection').pool.end();
        await admin.query('DROP DATABASE "' + name + '" WITH (FORCE)');
      }
    } finally { await admin.end(); }
  }
}

main().then(() => console.log('OK PB failure evidence')).catch(err => { console.error(err); process.exitCode = 1; });

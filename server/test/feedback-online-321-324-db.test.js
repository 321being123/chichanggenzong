'use strict';

// #321 / #324 真实 PostgreSQL 事务回滚回归（覆盖 ops.raw_records 唯一约束幂等与 nav_history.hk_rate 同步）
const assert = require('assert');
const { pool } = require('../db');
const arbRepo = require('../repositories/arbitrageServiceRepository');
const cashRepo = require('../repositories/cashIncomeRepository');

async function main() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // #321: save -> idempotent re-save -> empty/incomplete guard -> same-day update -> read
    const srcRes = await client.query("SELECT source_code FROM ops.data_sources WHERE source_code='lixinger_official' LIMIT 1");
    assert.ok(srcRes.rows[0], 'ops.data_sources 应已注册 lixinger_official');

    const saved = await arbRepo.saveHkMutualMarketSnapshot({
      sourceCode: 'lixinger_official',
      asOfDate: '2099-12-31',
      codes: ['700', '001788.HK', '03319'],
      complete: true,
      sourceUpdatedAt: '2099-12-31T01:00:00.000Z',
    }, client);
    assert.strictEqual(saved.saved, true);
    assert.strictEqual(saved.count, 3);

    const resaved = await arbRepo.saveHkMutualMarketSnapshot({
      sourceCode: 'lixinger_official',
      asOfDate: '2099-12-31',
      codes: ['03319', '700', '1788'],
      complete: true,
      sourceUpdatedAt: '2099-12-31T02:00:00.000Z',
    }, client);
    assert.strictEqual(resaved.saved, true);
    const cnt = await client.query(
      "SELECT count(*)::int AS c FROM ops.raw_records WHERE dataset_code='hk_mutual_market_universe' AND source_key='2099-12-31'"
    );
    assert.strictEqual(cnt.rows[0].c, 1, '同日相同名单重复写入必须幂等');

    assert.strictEqual((await arbRepo.saveHkMutualMarketSnapshot({
      sourceCode: 'lixinger_official', asOfDate: '2099-12-31', codes: [], complete: true,
    }, client)).saved, false);
    assert.strictEqual((await arbRepo.saveHkMutualMarketSnapshot({
      sourceCode: 'lixinger_official', asOfDate: '2099-12-31', codes: ['700'], complete: false,
    }, client)).saved, false);

    const latestA = await arbRepo.readLatestHkMutualMarketSnapshot(client);
    assert.deepStrictEqual(latestA.codes, ['00700.HK', '01788.HK', '03319.HK']);

    await arbRepo.saveHkMutualMarketSnapshot({
      sourceCode: 'lixinger_official',
      asOfDate: '2099-12-31',
      codes: ['700', '00941'],
      complete: true,
      sourceUpdatedAt: '2099-12-31T03:00:00.000Z',
    }, client);
    const latestB = await arbRepo.readLatestHkMutualMarketSnapshot(client);
    assert.deepStrictEqual(latestB.codes, ['00700.HK', '00941.HK']);
    console.log('  PASS #321 real PG ops.raw_records idempotent save/guard/update/read');

    // #324: update_nav_history syncs hk_rate when > 0 and preserves existing when null
    const u = 'reg_fx_sync_324';
    const a = 'reg_fx_acct_324';
    const id = 'f8a9c1d2e3b405162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8';
    await client.query("INSERT INTO users(username,password,accounts,status,auth_version) VALUES($1,'x',$2,'active',1)", [u, JSON.stringify([a])]);
    await client.query('INSERT INTO accounts(id,username,account_name,cash_base,hk_rate) VALUES($1,$2,$3,0,0.85)', [id, u, a]);
    await client.query("INSERT INTO nav_history(username,account_name,account_id,nav_date,nav,total_asset,invested,hk_rate,snapshot_source,calc_status) VALUES($1,$2,$3,'2026-12-25',1,1000,1000,0.8527,'legacy','estimated')", [u, a, id]);

    await cashRepo.update_nav_history([u, a, '2026-12-25', 1000, 1, { homepageBasis: { hkRate: 0.853382 } }, false, new Date().toISOString(), 0.853382], client);
    const r1 = await client.query("SELECT hk_rate::float8 FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date='2026-12-25'", [u, a]);
    assert.strictEqual(r1.rows[0].hk_rate, 0.853382, 'hk_rate 必须同步更新为 0.853382');

    await cashRepo.update_nav_history([u, a, '2026-12-25', 1000, 1, { homepageBasis: { hkRate: 0.853382 } }, false, new Date().toISOString(), null], client);
    const r2 = await client.query("SELECT hk_rate::float8 FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date='2026-12-25'", [u, a]);
    assert.strictEqual(r2.rows[0].hk_rate, 0.853382, '第 9 参数为空时必须保留原 hk_rate');
    console.log('  PASS #324 real PG update_nav_history hk_rate sync + null guard');

    console.log('feedback-online-321-324-db.test.js PASS');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('回归失败:', err);
  process.exit(1);
});

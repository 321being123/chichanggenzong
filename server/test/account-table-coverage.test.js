// 账户级表覆盖不变量（2026-10-26 线上告警根因防复发）
// 事故：账户改名只覆盖 7 张表，漏了 nav_position_snapshots / nav_import_batches，
// 导致导入持仓锚点按新名查不到，净值投影链从改名前断到当天，nav_snapshot 连续失败并告警。
// 本测试做五件事：
//   1) 动态发现结果必须与架构基线集合完全一致（新增表未登记、登记表缺失都会失败）；
//   2) 每张账户级表都必须具备不可变 account_id（迁移 176 的架构要求）；
//   3) 源码不得再出现手写表清单；
//   4) 真实执行一次改名，确认旧账户名零残留且新名下可见；
//   5) 改名不得改动 account_id（不可变主键语义）。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { renameAccountData, deleteAccountData } = require('../db/accounts');
const {
  ACCOUNT_SCOPED_TABLES,
  ACCOUNT_METADATA_TABLE,
  listAccountScopedTables,
  auditAccountScopedTables,
} = require('../db/accountScopedTables');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');
const { migration176AccountIdCompletion } = require('../db/migrations/era09AccountIdentity');

const U = 'account_table_coverage_test';
const A = '改名覆盖回归旧名';
const B = '改名覆盖回归新名';

function qualified(name) {
  return name.includes('.') ? name : 'public.' + name;
}

(async () => {
  try {
    const db = (await pool.query('SELECT current_database() AS name')).rows[0].name;
    assert(/test/.test(db), '账户表覆盖回归只能使用隔离测试库');

    // 迁移 176 幂等执行：保证 account_id 列存在（测试库不依赖外部预跑顺序）
    await migration176AccountIdCompletion(pool);

    // 1) 清单里每张表都必须真实存在，防止拼错表名后被静默跳过
    const existsRows = (await pool.query(
      `SELECT table_schema||'.'||table_name AS t FROM information_schema.tables WHERE table_type='BASE TABLE'`
    )).rows.map(r => r.t);
    for (const table of ACCOUNT_SCOPED_TABLES) {
      assert(existsRows.includes(qualified(table)), `账户级表清单里的 ${table} 在数据库中不存在`);
    }

    // 2) 动态发现必须与基线集合完全一致：多出来=新表未登记，少掉=登记了不存在的表
    const discovered = (await listAccountScopedTables(pool)).map(row => row.table).sort();
    const expected = ACCOUNT_SCOPED_TABLES.map(qualified).sort();
    const uncovered = discovered.filter(t => !expected.includes(t));
    const missing = expected.filter(t => !discovered.includes(t));
    assert.deepStrictEqual(uncovered, [], `以下带 account_name 的表未登记为账户级表：${uncovered.join(', ')}`);
    assert.deepStrictEqual(missing, [], `清单中登记但数据库里没有 account_name 的表：${missing.join(', ')}`);

    // 3) 架构要求：账户级表必须持有不可变 account_id（含 event.stock_swap_settlements）
    const noId = (await pool.query(
      `SELECT t.table_schema||'.'||t.table_name AS name FROM information_schema.tables t
        WHERE t.table_type='BASE TABLE' AND t.table_schema IN ('public','analytics','event')
          AND (t.table_schema||'.'||t.table_name) = ANY($1::text[])
          AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
                           WHERE c.table_schema=t.table_schema AND c.table_name=t.table_name
                             AND c.column_name='account_id')`,
      [expected]
    )).rows.map(r => r.name);
    assert.deepStrictEqual(noId, [], `以下账户级表缺少不可变 account_id：${noId.join(', ')}`);

    // 3b) 操作语义校验（Item 01/15）：event.stock_swap_settlements 支持改名与自检，但不进入通用删除
    const renameTables = (await listAccountScopedTables(pool, { operation: 'rename' })).map(r => r.table);
    const deleteTables = (await listAccountScopedTables(pool, { operation: 'delete' })).map(r => r.table);
    assert(renameTables.includes('event.stock_swap_settlements'), '改名清单必须包含 event.stock_swap_settlements');
    assert(!deleteTables.includes('event.stock_swap_settlements'), '删除清单不得直接包含 event.stock_swap_settlements');

    // 3c) 独立元数据审计（Item 15）：全库非系统 schema 差集为 0
    const audit = await auditAccountScopedTables(pool);
    assert.deepStrictEqual(audit.uncoveredTables, [], `存在未纳管账户表：${audit.uncoveredTables.join(', ')}`);

    // 4) 源码不得再出现第二份硬编码表清单（历史事故就是三处各写一份、各自漏表）
    //    只认旧清单的固定片段，避免误伤数据集名数组等无关字面量。
    const LEGACY_TABLE_LIST = /'daily_prices'\s*,\s*'index_history'/;
    const dbDir = path.join(__dirname, '..', 'db');
    for (const file of ['accounts.js', 'brokers.js']) {
      const source = fs.readFileSync(path.join(dbDir, file), 'utf8');
      assert(!LEGACY_TABLE_LIST.test(source),
        `${file} 仍硬编码账户表清单，必须改用 accountScopedTables 的动态发现`);
    }

    // 5) 真实改名回归：写入旧名数据 → 改名 → 旧名零残留、新名可见、account_id 不变
    for (const table of ACCOUNT_SCOPED_TABLES.concat([ACCOUNT_METADATA_TABLE])) {
      await pool.query(`DELETE FROM ${table} WHERE username=$1`, [U]);
    }
    await pool.query('DELETE FROM users WHERE username=$1', [U]);
    await pool.query(
      `INSERT INTO users(username,password,accounts,role,status) VALUES($1,'x',$2,'user','active')`,
      [U, JSON.stringify([A])]
    );
    const id = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
    await pool.query(
      `INSERT INTO accounts(id,username,account_name,cash_base,hk_rate,version,updated_at)
       VALUES($1,$2,$3,100,1,0,'2026-10-26 15:00:00')`, [id, U, A]
    );
    await pool.query(`INSERT INTO account_data(username,account_name,data,version) VALUES($1,$2,'{}',0)`, [U, A]);
    await pool.query(
      `INSERT INTO nav_position_snapshots(snapshot_id,username,account_name,account_id,snapshot_date,instrument_code,quantity,price,
         quote_currency,fx_rate_to_cny,market_value_cny,source)
       VALUES('cov-snap-1',$1,$2,$3,'2026-10-16','600000',100,10,'CNY',1,1000,'manual_reconciliation')`, [U, A, id]
    );
    await pool.query(
      `INSERT INTO nav_import_batches(id,username,account_name,account_id,range_start,range_end,row_count,input_hash,status)
       VALUES('cov-batch-1',$1,$2,$3,'2026-10-01','2026-10-16',3,'cov-hash','done')`, [U, A, id]
    );
    await pool.query(
      `INSERT INTO index_baseline_settled(username,account_name,account_id,index_name,baseline_date)
       VALUES($1,$2,$3,'000300.SH','2026-10-16')`, [U, A, id]
    );

    // 5b) 构造换股结算与关联两条调整交易（Item 01），确认改名同步迁移且保留结算 ID 与 64 位 hex account_id
    const srcRow = (await pool.query(`SELECT source_id FROM ops.data_sources LIMIT 1`)).rows[0];
    const swapOld = (await pool.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,status,delist_date)
       VALUES('699881.SH','覆盖测旧股','stock','CN','SSE','delisted','2026-10-19')
       ON CONFLICT (canonical_code) DO UPDATE SET name=EXCLUDED.name RETURNING instrument_id`
    )).rows[0];
    const swapNew = (await pool.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,status)
       VALUES('699882.SH','覆盖测新股','stock','CN','SSE','listed')
       ON CONFLICT (canonical_code) DO UPDATE SET name=EXCLUDED.name RETURNING instrument_id`
    )).rows[0];
    const swapCase = (await pool.query(
      `INSERT INTO event.arbitrage_cases(market,strategy_type,source_id,source_key,target_instrument_id,reference_instrument_id,swap_ratio,event_status,review_status)
       VALUES('CN','a_share_swap',$1,'cov_rename_swap_fixture',$2,$3,0.5,'completed','approved')
       ON CONFLICT (source_id, source_key) DO UPDATE SET swap_ratio=EXCLUDED.swap_ratio RETURNING case_id`,
      [srcRow.source_id, swapOld.instrument_id, swapNew.instrument_id]
    )).rows[0];
    await pool.query(
      `INSERT INTO trades(id,username,account_name,account_id,date,created_at,trade_date_d,code,name,direction,price,quantity,amount,type,market,subtype)
       VALUES('cov-swap-leg-1',$1,$2,$3,'2026-10-27 23:59:00','2026-10-27 23:59:00','2026-10-27','699881','覆盖测旧股','adjust',10,0,0,'股权','沪市','沪市'),
             ('cov-swap-leg-2',$1,$2,$3,'2026-10-27 23:59:00','2026-10-27 23:59:00','2026-10-27','699882','覆盖测新股','adjust',10,70,700,'股权','沪市','沪市')`,
      [U, A, id]
    );
    const swapRow = (await pool.query(
      `INSERT INTO event.stock_swap_settlements
         (case_id,username,account_name,account_id,source_instrument_id,target_instrument_id,settlement_date,ratio_applied,
          source_quantity,target_quantity,existing_target_quantity,cost_total_before,cost_unit_after,status,applied_trade_ids)
       VALUES($1,$2,$3,$4,$5,$6,'2026-10-27',0.5,100,50,20,1000,10,'applied','["cov-swap-leg-1","cov-swap-leg-2"]'::jsonb)
       RETURNING settlement_id`,
      [swapCase.case_id, U, A, id, swapOld.instrument_id, swapNew.instrument_id]
    )).rows[0];

    const renamed = await renameAccountData(U, A, B);
    assert.strictEqual(renamed.ok, true, `改名应成功，实际：${renamed.conflict || ''}`);
    assert.strictEqual(renamed.accountId, id, '64 位十六进制 account_id 往返必须逐字一致');

    const leftover = [];
    for (const table of ACCOUNT_SCOPED_TABLES) {
      const row = (await pool.query(`SELECT count(*)::int AS c FROM ${table} WHERE username=$1 AND account_name=$2`, [U, A])).rows[0];
      if (row.c > 0) leftover.push(`${table}:${row.c}`);
    }
    assert.deepStrictEqual(leftover, [], `改名后旧账户名仍残留数据：${leftover.join(', ')}`);

    for (const table of ['nav_position_snapshots', 'nav_import_batches', 'index_baseline_settled', 'account_data', 'event.stock_swap_settlements']) {
      const row = (await pool.query(`SELECT count(*)::int AS c FROM ${table} WHERE username=$1 AND account_name=$2`, [U, B])).rows[0];
      assert.strictEqual(row.c, 1, `${table} 的数据没有跟随改名迁移到新账户名`);
    }

    const swapAfter = (await pool.query(
      `SELECT settlement_id, account_id, account_name, status FROM event.stock_swap_settlements WHERE settlement_id=$1`,
      [swapRow.settlement_id]
    )).rows[0];
    assert.strictEqual(swapAfter.account_name, B, '换股结算记录未迁移到新账户名');
    assert.strictEqual(swapAfter.account_id, id, '换股结算记录的 account_id 不得改变');
    assert.strictEqual(swapAfter.status, 'applied', '换股结算状态不得被改写');

    // 5c) 删除留存策略校验：删除账户时保留已应用的换股结算审计记录，不静默级联清除
    await deleteAccountData(U, B);
    const swapRetained = (await pool.query(
      `SELECT count(*)::int AS c FROM event.stock_swap_settlements WHERE settlement_id=$1`,
      [swapRow.settlement_id]
    )).rows[0];
    assert.strictEqual(swapRetained.c, 1, '删除账户不应静默级联清除已应用换股结算审计记录');

    const stillSame = (await pool.query(
      `SELECT count(*)::int AS c FROM nav_position_snapshots WHERE username=$1 AND account_name=$2 AND account_id=$3`,
      [U, B, id]
    )).rows[0];
    assert.strictEqual(stillSame.c, 0, '删除账户应清理可删业务表');

    // 清理自建测试换股案与证券
    await pool.query('DELETE FROM event.stock_swap_settlements WHERE settlement_id=$1', [swapRow.settlement_id]);
    await pool.query('DELETE FROM event.arbitrage_cases WHERE case_id=$1', [swapCase.case_id]);
    await pool.query(`DELETE FROM core.instruments WHERE canonical_code IN ('699881.SH','699882.SH')`);

    console.log('✅ 账户级表覆盖不变量通过（动态发现一致、account_id 齐备、无孤儿、改名全表迁移）');
  } finally {
    for (const table of ACCOUNT_SCOPED_TABLES.concat([ACCOUNT_METADATA_TABLE])) {
      await pool.query(`DELETE FROM ${table} WHERE username=$1`, [U]).catch(() => {});
    }
    await pool.query('DELETE FROM users WHERE username=$1', [U]).catch(() => {});
    await pool.end();
  }
})().catch(error => {
  console.error('❌ 账户级表覆盖不变量失败：', error.message);
  process.exit(1);
});

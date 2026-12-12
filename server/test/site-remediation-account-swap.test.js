// Item 01 & 15 专项回归：账户改名 × 换股结算并发锁序、冲突回滚、同名他户隔离、旧名复用防继承、独立元数据审计
'use strict';

const assert = require('assert');
const { pool } = require('../db/connection');
const { renameAccountData, deleteAccountData } = require('../db/accounts');
const { auditAccountScopedTables } = require('../db/accountScopedTables');
const swapService = require('../services/stockSwapSettlement');
const effectivePrice = require('../services/effectivePrice');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

const U1 = 'remed_swap_user_1';
const U2 = 'remed_swap_user_2';
const OLD_NAME = '改名换股旧账户';
const NEW_NAME = '改名换股新账户';
const HEX_ID_1 = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
const HEX_ID_2 = 'b'.repeat(64);
const HEX_ID_REUSED = 'c'.repeat(64);

const SRC_CODE = '699701.SH';
const DST_CODE = '699702.SH';

let sourceId = null;
let caseId = null;
let docId = null;
let srcInstId = null;
let dstInstId = null;

async function cleanup() {
  for (const u of [U1, U2]) {
    await pool.query('DELETE FROM event.stock_swap_settlements WHERE username=$1', [u]).catch(() => {});
    for (const t of ['positions', 'trades', 'nav_history', 'cash_flows', 'daily_prices', 'index_history',
      'account_data', 'index_baseline_settled', 'nav_position_snapshots', 'nav_import_batches', 'accounts']) {
      await pool.query(`DELETE FROM ${t} WHERE username=$1`, [u]).catch(() => {});
    }
    await pool.query('DELETE FROM users WHERE username=$1', [u]).catch(() => {});
  }
  if (caseId) {
    await pool.query('DELETE FROM event.arbitrage_case_documents WHERE case_id=$1', [caseId]).catch(() => {});
    await pool.query('DELETE FROM event.arbitrage_cases WHERE case_id=$1', [caseId]).catch(() => {});
  }
  if (docId) await pool.query('DELETE FROM event.documents WHERE document_id=$1', [docId]).catch(() => {});
  await pool.query('DELETE FROM core.instruments WHERE canonical_code = ANY($1::text[])', [[SRC_CODE, DST_CODE]]).catch(() => {});
}

async function seedUserAccount(username, accountId, accountName, qtySrc, qtyDst) {
  await pool.query(
    `INSERT INTO users(username,password,accounts,role,status,auth_version) VALUES($1,'x',$2,'user','active',1)
     ON CONFLICT (username) DO UPDATE SET accounts=EXCLUDED.accounts`,
    [username, JSON.stringify([accountName])]
  );
  await pool.query(
    `INSERT INTO accounts(id,username,account_name,cash_base,hk_rate,version,updated_at)
     VALUES($1,$2,$3,50000,1,0,'2026-10-20 15:00:00')`,
    [accountId, username, accountName]
  );
  await pool.query(
    `INSERT INTO account_data(username,account_name,data,version,pos_version,trade_version)
     VALUES($1,$2,'{}',0,0,0)`,
    [username, accountName]
  );
  await pool.query(
    `INSERT INTO positions(id,username,account_name,account_id,code,name,price,quantity,cost,type,market,subtype,instrument_id)
     VALUES($1,$2,$3,$4,'699701','换股旧标的',10,$5,10,'股权','沪市','沪市',$6),
           ($7,$2,$3,$4,'699702','换股新标的',20,$8,20,'股权','沪市','沪市',$9)`,
    [`pos-src-${accountId.slice(0, 8)}`, username, accountName, accountId, qtySrc, srcInstId,
      `pos-dst-${accountId.slice(0, 8)}`, qtyDst, dstInstId]
  );
}

(async () => {
  try {
    const db = (await pool.query('SELECT current_database() AS name')).rows[0].name;
    assert(/test/.test(db), '只能在隔离测试库运行');
    await cleanup();

    sourceId = (await pool.query(`SELECT source_id FROM ops.data_sources WHERE source_code='sse'`)).rows[0].source_id;
    srcInstId = (await pool.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,status,delist_date)
       VALUES($1,'换股旧标的','stock','CN','SSE','delisted','2026-10-19') RETURNING instrument_id`,
      [SRC_CODE]
    )).rows[0].instrument_id;
    dstInstId = (await pool.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,status)
       VALUES($1,'换股新标的','stock','CN','SSE','listed') RETURNING instrument_id`,
      [DST_CODE]
    )).rows[0].instrument_id;
    caseId = (await pool.query(
      `INSERT INTO event.arbitrage_cases
         (market,strategy_type,source_id,source_key,target_instrument_id,reference_instrument_id,swap_ratio,event_status,review_status)
       VALUES('CN','a_share_swap',$1,'remed_swap_case_01',$2,$3,0.5,'completed','approved') RETURNING case_id`,
      [sourceId, srcInstId, dstInstId]
    )).rows[0].case_id;
    docId = (await pool.query(
      `INSERT INTO event.documents(document_type,title,announced_at,url,source_id)
       VALUES('announcement','换股实施结果公告','2026-10-27','https://remed.test/swap-01',$1) RETURNING document_id`,
      [sourceId]
    )).rows[0].document_id;
    await pool.query(
      `INSERT INTO event.arbitrage_case_documents(case_id,document_id,relation_type,announced_at)
       VALUES($1,$2,'announcement','2026-10-27')`,
      [caseId, docId]
    );

    // 1) 同名两用户 U1 与 U2
    await seedUserAccount(U1, HEX_ID_1, OLD_NAME, 100, 20);
    await seedUserAccount(U2, HEX_ID_2, OLD_NAME, 100, 20);

    const caseRow = {
      case_id: caseId,
      source_instrument_id: srcInstId,
      target_instrument_id: dstInstId,
      swap_ratio: 0.5,
      source_code: SRC_CODE,
      source_name: '换股旧标的',
      target_code: DST_CODE,
      target_name: '换股新标的',
      evidence_document_id: docId,
      evidence_announced_at: '2026-10-27',
    };
    const planWithOldName = swapService.buildPlan(
      caseRow,
      { username: U1, account_name: OLD_NAME, account_id: HEX_ID_1, quantity: 100, cost_total: 1000, type: '股权', subtype: '沪市' },
      { quantity: 20, costTotal: 400, type: '股权', subtype: '沪市' }
    );

    // 2) 并发竞争：renameAccountData 与 settleOne(持旧名计划但带不可变 HEX_ID_1) 同时并发执行
    const [renameRes, settleRes] = await Promise.all([
      renameAccountData(U1, OLD_NAME, NEW_NAME),
      swapService.settleOne(caseRow, planWithOldName, { dryRun: false, now: '2026-10-29T10:00:00+08:00' }),
    ]);
    assert.strictEqual(renameRes.ok, true, `并发改名应成功：${renameRes.conflict || ''}`);
    assert.strictEqual(settleRes.status, 'applied', `并发换股应成功：${settleRes.error || settleRes.reason}`);

    // 再次重试同一计划（仍带旧名 + HEX_ID_1），必须幂等跳过且不产生第二份结算/交易
    const retryRes = await swapService.settleOne(caseRow, planWithOldName, { dryRun: false, now: '2026-10-29T10:05:00+08:00' });
    assert.strictEqual(retryRes.status, 'skipped', '重跑必须 skipped，不能重复结算');

    // 验证 U1 仅有一份换股结算、位于 NEW_NAME、account_id === HEX_ID_1、合并后 70 股、旧名零残留
    const u1Swaps = (await pool.query(
      'SELECT settlement_id, account_name, account_id, status, applied_trade_ids FROM event.stock_swap_settlements WHERE username=$1',
      [U1]
    )).rows;
    assert.strictEqual(u1Swaps.length, 1, 'U1 只能有一份换股结算记录');
    assert.strictEqual(u1Swaps[0].account_name, NEW_NAME, '结算记录必须位于新账户名下');
    assert.strictEqual(u1Swaps[0].account_id, HEX_ID_1, '64 位十六进制 account_id 必须保持不变');
    assert.strictEqual(u1Swaps[0].status, 'applied');
    assert.strictEqual(Array.isArray(u1Swaps[0].applied_trade_ids) && u1Swaps[0].applied_trade_ids.length, 2);

    const u1TargetPos = (await pool.query(
      "SELECT quantity::float8 AS q FROM positions WHERE username=$1 AND account_name=$2 AND code='699702'",
      [U1, NEW_NAME]
    )).rows[0];
    assert.strictEqual(u1TargetPos.q, 70, '换股合并后持仓应为 70 股');

    // 验证同名另一用户 U2 完全不受影响
    const u2Pos = (await pool.query(
      "SELECT quantity::float8 AS q FROM positions WHERE username=$1 AND account_name=$2 AND code='699701'",
      [U2, OLD_NAME]
    )).rows[0];
    assert.strictEqual(u2Pos.q, 100, '同名其他用户的旧名账户不得被影响');

    // 3) 写入合并方过渡期确认终盘价，核对改名后过渡期换股参考价依然可解析
    await pool.query(
      `INSERT INTO daily_prices(username,account_name,account_id,price_date,code,name,price,quality,is_final,source,market,evidence)
       VALUES($1,$2,$3,'2026-10-20','699702','换股新标的',30,'confirmed',true,'history_backfill:test','CN','{"price_adjust":"none"}'::jsonb)`,
      [U1, NEW_NAME, HEX_ID_1]
    );
    const refAfterRename = await effectivePrice.loadSwapReferenceCandidates(U1, NEW_NAME, pool.query.bind(pool));
    assert.strictEqual(refAfterRename.length, 1, '改名后新账户名下过渡期换股参考价应完整可解析');
    assert.strictEqual(Number(refAfterRename[0].target_price), 30);

    // 4) 旧名被新账户复用（不同 account_id）：新账户不得继承旧换股参考价，改名冲突时整体回滚
    await pool.query(
      `INSERT INTO accounts(id,username,account_name,cash_base,hk_rate,version,updated_at)
       VALUES($1,$2,$3,1000,1,0,'2026-10-30 15:00:00')`,
      [HEX_ID_REUSED, U1, OLD_NAME]
    );
    const refReused = await effectivePrice.loadSwapReferenceCandidates(U1, OLD_NAME, pool.query.bind(pool));
    assert.strictEqual(refReused.length, 0, '旧名重建的新账户不得继承旧账户的换股参考价');

    const conflictRename = await renameAccountData(U1, NEW_NAME, OLD_NAME);
    assert.strictEqual(conflictRename.ok, false, '目标名已存在时改名必须冲突回滚');
    assert.strictEqual(conflictRename.status, 409);

    // 确认回滚后 NEW_NAME 的换股结算仍在原位
    const afterConflictSwap = (await pool.query(
      'SELECT account_name FROM event.stock_swap_settlements WHERE settlement_id=$1',
      [u1Swaps[0].settlement_id]
    )).rows[0];
    assert.strictEqual(afterConflictSwap.account_name, NEW_NAME, '冲突回滚后结算记录必须保持原账户名');

    // 5) 独立元数据审计覆盖全部非系统 schema，且删除留存校验通过
    const audit = await auditAccountScopedTables(pool);
    assert.deepStrictEqual(audit.uncoveredTables, [], '所有账户表均应纳入独立元数据审计');

    // 删除新建的 OLD_NAME 账户（无结算）应成功；删除 NEW_NAME（有 applied 结算且有 account_id）保留审计记录
    await deleteAccountData(U1, OLD_NAME);
    await deleteAccountData(U1, NEW_NAME);
    const retained = (await pool.query(
      'SELECT count(*)::int AS c FROM event.stock_swap_settlements WHERE settlement_id=$1',
      [u1Swaps[0].settlement_id]
    )).rows[0];
    assert.strictEqual(retained.c, 1, '删除账户后已应用换股结算审计记录应留存');

    console.log('✅ Item 01 & 15 专项回归通过（并发改名/换股、64位hex ID、冲突回滚、同名隔离、旧名复用防护与元数据审计）');
  } finally {
    await cleanup();
    await pool.end();
  }
})().catch(e => {
  console.error('❌ Item 01 & 15 专项回归失败:', e);
  process.exit(1);
});

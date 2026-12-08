// 2026-12-08 生产净值快照告警根治回归：
// 1) 主账本建仓/调仓/清仓/首笔交易/清空交易走真实 Express 路由时，在首次建仓当日自动维护 nav_position_snapshots；
//    已有历史锚点或券商 imported 锚点绝不覆盖；暂缺实时价时自动入队 account_price_backfill 兜底；
// 2) navSnapshot 对「0 持仓但留有历史 nav_history」与「所持市场当日全休市」显式返回 verifiedNoChange=true 及原因，
//    不再误标 incomplete 阻断全站 nav_snapshot 分区发布；同时锁住“有持仓缺基准快照必须报 partial”的红线。
const assert = require('assert');
const express = require('express');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { TOXIC_FIXTURES, withExpressBridge } = require('./helpers/regression-harness');

let pass = 0;
let fail = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('  ✓ ' + name);
  } catch (error) {
    fail += 1;
    failures.push(`${name} :: ${error && error.message}`);
    console.log(`  ✗ ${name} —— ${error && error.message}`);
  }
}

(async () => {
  const { pool } = require('../db');
  const required = ['users', 'accounts', 'account_data', 'positions', 'trades', 'nav_history', 'nav_position_snapshots', 'daily_prices'];
  const { rows: tableRows } = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1::text[])`,
    [required]
  );
  const missing = required.filter(name => !tableRows.some(row => row.table_name === name));
  if (missing.length) {
    console.log('[SKIP] 测试库缺少表 ' + missing.join(','));
    await pool.end();
    process.exit(0);
  }

  const CoreDate = require('../../public/shared/core-date.js');
  const accountsRouter = require('../routes/accounts');
  const tradeLedger = require('../services/tradeLedger');
  const jobSlots = require('../services/jobScheduleSlots');
  const basisService = require('../services/accountPositionBasis');
  const navSnapshot = require('../jobs/navSnapshot');

  const RUN_ID = Date.now();
  const USER_PREFIX = `nav_basis_reg_${RUN_ID}`;
  const U_IMPORT = `${USER_PREFIX}_imp`;
  const U_PROTECT = `${USER_PREFIX}_prot`;
  const U_BACKFILL = `${USER_PREFIX}_bf`;
  const U_EMPTY = `${USER_PREFIX}_empty`;
  const U_HK_CLOSED = `${USER_PREFIX}_hkc`;
  const U_NO_BASIS = `${USER_PREFIX}_nobasis`;
  const ALL_USERS = [U_IMPORT, U_PROTECT, U_BACKFILL, U_EMPTY, U_HK_CLOSED, U_NO_BASIS];
  const ACCT = '默认账户';

  const TODAY = CoreDate.todayInZone('Asia/Shanghai');
  // 选用明确的历史交易日做 nav_snapshot 次日/休市回放验证，避免受运行当日盘中时刻干扰。
  const D_PREV = '2026-12-04';
  const D_TARGET = '2026-12-07';
  const D_HK_CLOSED = '2026-10-19'; // 2026-10-19 周一，A 股开市，测试隔离写入 HK closed 验证纯港股休市收口

  const origRefresh = tradeLedger.refreshPositionPrices;
  const origEnqueue = jobSlots.enqueueManualJob;

  async function cleanupUser(username) {
    for (const table of ['trades', 'nav_position_snapshots', 'nav_history', 'positions', 'daily_prices', 'cash_flows', 'account_data']) {
      await pool.query(`DELETE FROM ${table} WHERE username=$1`, [username]);
    }
    await pool.query('DELETE FROM accounts WHERE username=$1', [username]);
    await pool.query('DELETE FROM users WHERE username=$1', [username]);
  }

  async function seedUserAccount(username, accountId, cashBase = 0) {
    const { rows: uRows } = await pool.query(
      `INSERT INTO users(username, password, accounts) VALUES($1,'test',$2)
       ON CONFLICT (username) DO UPDATE SET accounts = EXCLUDED.accounts
       RETURNING subject_id::text AS subject_id, COALESCE(auth_version, 1)::int AS auth_version`,
      [username, JSON.stringify([ACCT])]
    );
    await pool.query(
      `INSERT INTO accounts(id, username, account_name, cash_base, hk_rate, version, updated_at)
       VALUES($1,$2,$3,$4,0.8501,0,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (username, account_name) DO NOTHING`,
      [accountId, username, ACCT, cashBase]
    );
    await pool.query(
      `INSERT INTO account_data(username, account_name, data, version, pos_version, trade_version, nav_version, cashflow_version)
       VALUES($1,$2,'{}',0,0,0,0,0)
       ON CONFLICT (username, account_name) DO NOTHING`,
      [username, ACCT]
    );
    return uRows[0];
  }

  function makeApp(sessionUser, userAuth) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        user: sessionUser,
        subjectId: userAuth && userAuth.subject_id,
        authVersion: (userAuth && userAuth.auth_version) || 1,
      };
      next();
    });
    app.use('/api', accountsRouter);
    return app;
  }

  async function readVersion(username) {
    const { rows } = await pool.query('SELECT COALESCE(version,0)::int AS v FROM account_data WHERE username=$1 AND account_name=$2', [username, ACCT]);
    return rows[0] ? rows[0].v : 0;
  }

  async function readBasisRows(username, date = TODAY) {
    const { rows } = await pool.query(
      `SELECT snapshot_date::text AS date, instrument_code AS code, quantity::float8 AS qty,
              price::float8 AS price, quote_currency, fx_rate_to_cny::float8 AS fx, source
         FROM nav_position_snapshots
        WHERE username=$1 AND account_name=$2 AND snapshot_date=$3::date
        ORDER BY instrument_code, source`,
      [username, ACCT, date]
    );
    return rows;
  }

  try {
    // 清理可能残留的旧样本
    const stale = await pool.query(`SELECT username FROM users WHERE username LIKE 'nav\\_basis\\_reg\\_%'`);
    for (const row of stale.rows) await cleanupUser(row.username);

    // 准备港币汇率（覆盖历史日与今日）
    for (const fxDate of [D_HK_CLOSED, D_PREV, D_TARGET, TODAY]) {
      await pool.query(
        `INSERT INTO market.fx_rates(base_currency, quote_currency, rate_date, source_id, rate, fetched_at)
         VALUES('HKD','CNY',$1::date,7,0.8501,now())
         ON CONFLICT (base_currency, quote_currency, rate_date) DO NOTHING`,
        [fxDate]
      );
    }

    // =========================================================================
    // 场景 1：真实路由分批智能导入 + 同日调仓 + 同日清仓 + 同形 A/H 代码 → 自动维护当日基准快照
    // =========================================================================
    await test('真实路由分批建仓、同日调仓与清仓后，同日持仓基准快照精确收敛且次日净值闭合', async () => {
      // 使用毒性 64 位十六进制 ID，确保账户 ID 全程保留字符串
      const hex64Id = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
      const userAuth = await seedUserAccount(U_IMPORT, hex64Id, 0);

      // 仅在最外层替换行情刷新，模拟实时价回写 positions.price（A 股 000001 与港股 00001 同形代码并存）
      const quotePrices = { '000001': 12.18, '00001': 42.5, '111027': 108.5, '600519': 1500.0 };
      tradeLedger.refreshPositionPrices = async (username, accountName, codes) => {
        for (const c of codes || []) {
          if (quotePrices[c]) {
            await pool.query('UPDATE positions SET price=$1 WHERE username=$2 AND account_name=$3 AND code=$4', [quotePrices[c], username, accountName, c]);
          }
        }
        return { ok: true, refreshed: codes || [], unavailable: [] };
      };

      const queuedCalls = [];
      jobSlots.enqueueManualJob = async (jobCode, payload) => {
        queuedCalls.push({ jobCode, payload });
        return { slot_id: 'mock-slot-1' };
      };

      await withExpressBridge(makeApp(U_IMPORT, userAuth), async ({ baseUrl }) => {
        const encAcct = encodeURIComponent(ACCT);
        // 第 1 批智能导入：A 股 000001 + 港股 00001 + 转债 111027
        let v = await readVersion(U_IMPORT);
        let resp = await fetch(`${baseUrl}/api/accounts/${encAcct}/ledger/position-events/batch?version=${v}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            events: [
              { code: '000001', name: '平安银行', direction: 'open', price: 9.5, quantity: 1000, type: '股权', market: '深市', subtype: '股票', date: `${TODAY} 09:30:00`, import_batch_id: 'imp_b1' },
              { code: '00001', name: '长和', direction: 'open', price: 40.0, quantity: 500, type: '股权', market: '港股', subtype: '股票', quote_currency: 'HKD', date: `${TODAY} 09:30:00`, import_batch_id: 'imp_b1' },
              { code: '111027', name: '测试转债', direction: 'open', price: 100.0, quantity: 10, type: '债权', market: '沪市', subtype: '可转债', date: `${TODAY} 09:30:00`, import_batch_id: 'imp_b1' },
            ],
          }),
        });
        assert.strictEqual(resp.status, 200, '第 1 批智能导入应返回 200');
        let rows = await readBasisRows(U_IMPORT, TODAY);
        assert.strictEqual(rows.length, 3, '第 1 批后应即时建立 3 条当日基准快照');
        assert.deepStrictEqual(rows.map(r => [r.code, r.qty, r.quote_currency]), [
          ['000001', 1000, 'CNY'],
          ['00001', 500, 'HKD'],
          ['111027', 10, 'CNY'],
        ]);

        // 第 2 批智能导入追加 600519
        v = await readVersion(U_IMPORT);
        resp = await fetch(`${baseUrl}/api/accounts/${encAcct}/ledger/position-events/batch?version=${v}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            events: [
              { code: '600519', name: '贵州茅台', direction: 'open', price: 1480.0, quantity: 100, type: '股权', market: '沪市', subtype: '股票', date: `${TODAY} 09:35:00`, import_batch_id: 'imp_b2' },
            ],
          }),
        });
        assert.strictEqual(resp.status, 200, '第 2 批智能导入应返回 200');

        // 同日 adjust 调整港股 00001 数量 500 -> 800
        v = await readVersion(U_IMPORT);
        resp = await fetch(`${baseUrl}/api/accounts/${encAcct}/ledger/position-events?version=${v}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: { code: '00001', name: '长和', direction: 'adjust', price: 40.0, quantity: 800, type: '股权', market: '港股', subtype: '股票', quote_currency: 'HKD', date: `${TODAY} 09:40:00` },
          }),
        });
        assert.strictEqual(resp.status, 200, '同日 adjust 调仓应返回 200');

        // 同日 adjust qty=0 清仓误导入的 111027
        v = await readVersion(U_IMPORT);
        resp = await fetch(`${baseUrl}/api/accounts/${encAcct}/ledger/position-events?version=${v}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: { code: '111027', name: '测试转债', direction: 'adjust', price: 100.0, quantity: 0, type: '债权', market: '沪市', subtype: '可转债', date: `${TODAY} 09:45:00` },
          }),
        });
        assert.strictEqual(resp.status, 200, '同日 adjust 清仓应返回 200');

        // 核验最终当日基准快照：00001 已更新为 800，600519 已补入，111027 已清理，无缺价入队
        rows = await readBasisRows(U_IMPORT, TODAY);
        assert.deepStrictEqual(rows.map(r => [r.code, r.qty]), [
          ['000001', 1000],
          ['00001', 800],
          ['600519', 100],
        ], '同日多次建仓/调仓/清仓后基准快照必须精确收敛为最终 3 只持仓');
        assert.strictEqual(queuedCalls.length, 0, '全部持仓已有实时价覆盖，不应额外入队补齐任务');
      });

      // 把基准快照日期与首日净值模拟平移至 D_PREV (2026-12-04)，补入 D_TARGET (2026-12-07) 确认收盘价，验次日 nav_snapshot 完整闭合
      await pool.query(`UPDATE nav_position_snapshots SET snapshot_date=$3::date WHERE username=$1 AND account_name=$2`, [U_IMPORT, ACCT, D_PREV]);
      await pool.query(`UPDATE trades SET trade_date_d=$3::date, date=$3 WHERE username=$1 AND account_name=$2`, [U_IMPORT, ACCT, D_PREV]);
      await pool.query(
        `INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status, diagnostics)
         VALUES($1,$2,$3,$4::date,1.0,190000,190000,'legacy','complete','{"homepageBasis":{"version":"homepage-v1","initial":true,"totalAsset":190000}}'::jsonb)`,
        [U_IMPORT, ACCT, hex64Id, D_PREV]
      );
      for (const [code, mkt, prevPx, targetPx] of [['000001', 'CN', 12.18, 12.5], ['00001', 'HK', 42.5, 43.0], ['600519', 'CN', 1500.0, 1510.0]]) {
        await pool.query(
          `INSERT INTO daily_prices(username, account_name, price_date, code, price, quality, is_final, source, market)
           VALUES($1,$2,$3::date,$4,$5,'confirmed',true,'test_close',$6),
                 ($1,$2,$7::date,$4,$8,'confirmed',true,'test_close',$6)`,
          [U_IMPORT, ACCT, D_PREV, code, prevPx, mkt, D_TARGET, targetPx]
        );
      }
      const navRes = await navSnapshot.recordNavSnapshots(U_IMPORT, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(navRes.ok, true, `次日净值应成功生成，实际: ${JSON.stringify(navRes)}`);
      assert.strictEqual(navRes.days, 1, '应为目标交易日生成 1 条净值记录');
      const nh = (await pool.query(`SELECT total_asset::float8 AS ta FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`, [U_IMPORT, ACCT, D_TARGET])).rows[0];
      const fxRow = (await pool.query(`SELECT rate::float8 AS rate FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date<=$1::date ORDER BY rate_date DESC, fetched_at DESC LIMIT 1`, [D_TARGET])).rows[0];
      const expectedTa = 1000 * 12.5 + 800 * 43.0 * fxRow.rate + 100 * 1510.0;
      assert.ok(nh && Math.abs(nh.ta - expectedTa) < 0.05, `总资产应精确等于更新后 3 只持仓市值 ${expectedTa.toFixed(2)}（不含已清仓 111027），实际 ${nh && nh.ta}`);
    });

    // =========================================================================
    // 场景 2：受保护的历史锚点与券商 imported 快照绝不被当日交易/调仓覆盖
    // =========================================================================
    await test('账户已有历史锚点时，当日交易与调仓必须跳过基准同步且不改写既有快照', async () => {
      await seedUserAccount(U_PROTECT, `prot-${RUN_ID}`, 50000);
      // 预先植入一条早于今日的历史锚点（D_PREV）
      await pool.query(
        `INSERT INTO nav_position_snapshots(snapshot_id, username, account_name, snapshot_date, instrument_code, quantity, price, quote_currency, fx_rate_to_cny, market_value_cny, source)
         VALUES('hist-anchor-1',$1,$2,$3::date,'000001',1000,12.0,'CNY',1,12000,'manual_reconciliation')`,
        [U_PROTECT, ACCT, D_PREV]
      );
      await pool.query(
        `INSERT INTO positions(id, username, account_name, code, name, price, quantity, cost, type, market, subtype)
         VALUES('pos-prot-1',$1,$2,'000001','平安银行',12.5,1000,10.0,'股权','深市','股票')`,
        [U_PROTECT, ACCT]
      );
      tradeLedger.refreshPositionPrices = async () => ({ ok: true, refreshed: ['000001'], unavailable: [] });

      const syncRes = await basisService.syncInitialAccountPositionBasis(U_PROTECT, ACCT, { date: TODAY });
      assert.strictEqual(syncRes.reason, 'anchor_already_exists');
      assert.strictEqual(syncRes.created, 0);
      assert.strictEqual(syncRes.updated, 0);
      assert.strictEqual(syncRes.deleted, 0);

      const todayRows = await readBasisRows(U_PROTECT, TODAY);
      assert.strictEqual(todayRows.length, 0, '已有历史锚点时，绝不应在当日再写入覆盖性基准快照');
      const histRows = await readBasisRows(U_PROTECT, D_PREV);
      assert.strictEqual(histRows.length, 1);
      assert.strictEqual(histRows[0].qty, 1000, '历史锚点必须保持原样');
    });

    // =========================================================================
    // 场景 3：盘中暂缺实时价（positions.price=0）时，路由自动入队 account_price_backfill 兜底
    // =========================================================================
    await test('首次建仓遇实时价暂缺时，路由自动入队 account_price_backfill 受管任务', async () => {
      const userAuth = await seedUserAccount(U_BACKFILL, `bf-${RUN_ID}`, 0);
      // 模拟行情刷新失败/暂不可用，positions.price 保持 0
      tradeLedger.refreshPositionPrices = async () => ({ ok: false, refreshed: [], unavailable: ['601995'] });
      const queuedCalls = [];
      jobSlots.enqueueManualJob = async (jobCode, payload) => {
        queuedCalls.push({ jobCode, payload });
        return { slot_id: 'bf-slot-1' };
      };

      await withExpressBridge(makeApp(U_BACKFILL, userAuth), async ({ baseUrl }) => {
        const v = await readVersion(U_BACKFILL);
        const resp = await fetch(`${baseUrl}/api/accounts/${encodeURIComponent(ACCT)}/ledger/position-events?version=${v}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: { code: '601995', name: '中金公司', direction: 'open', price: 30.0, quantity: 200, type: '股权', market: '沪市', subtype: '股票', date: TODAY },
          }),
        });
        assert.strictEqual(resp.status, 200, '即使暂缺实时价，建仓响应也必须成功返回 200');
      });

      assert.strictEqual(queuedCalls.length, 1, '首次建仓缺价未能覆盖基准时必须入队 1 次 account_price_backfill');
      assert.strictEqual(queuedCalls[0].jobCode, 'account_price_backfill');
      assert.strictEqual(queuedCalls[0].payload.username, U_BACKFILL);
      assert.strictEqual(queuedCalls[0].payload.accountName, ACCT);
      assert.strictEqual(queuedCalls[0].payload.targetDate, TODAY);
    });

    // =========================================================================
    // 场景 4：复现线上 1751cb0c —— 0 持仓 0 交易 0 现金但留有历史 nav_history，返回 verifiedNoChange=true
    // =========================================================================
    await test('已清空持仓但留有历史净值的账户，recordNavSnapshots 必须显式返回 verifiedNoChange=true（verified_no_holdings）', async () => {
      // 顺便覆盖毒性跨 UTC 日界 PG Date 输入经 CoreDate 规范化（UTC 12-04 16:30+ => 上海 12-05）
      const crossUtcDate = CoreDate.dateInZone(TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY(), 'Asia/Shanghai');
      assert.strictEqual(crossUtcDate, '2026-12-05', '毒性跨 UTC 日界时刻应按上海时区归一');

      await seedUserAccount(U_EMPTY, `empty-${RUN_ID}`, 0);
      await pool.query(
        `INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
         VALUES($1,$2,$3,$4::date,1.0,7415.49,0,'legacy','complete')`,
        [U_EMPTY, ACCT, `empty-${RUN_ID}`, D_PREV]
      );

      const res = await navSnapshot.recordNavSnapshots(U_EMPTY, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.days, 0);
      assert.strictEqual(res.verifiedNoChange, true, '无活跃持仓合法跳过时必须显式返回 verifiedNoChange=true，不能被误标为 incomplete');
      assert.strictEqual(res.verifiedNoChangeReason, 'verified_no_holdings');
    });

    // =========================================================================
    // 场景 5：同类防漏 —— 纯港股账户遇到「A 股开市、港股休市日」，返回 verifiedNoChange=true
    // =========================================================================
    await test('纯港股持仓账户在港股休市日（A 股开市日）必须显式返回 verifiedNoChange=true（verified_markets_closed）', async () => {
      await seedUserAccount(U_HK_CLOSED, `hkc-${RUN_ID}`, 0);
      // 植入 2026-10-19 HK 休市日历事实（隔离测试仅作用于该日期）
      const prevCal = await pool.query(`SELECT is_open, source_code, raw_payload FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date`, [D_HK_CLOSED]);
      await pool.query(
        `INSERT INTO market.trade_calendar(exchange, trade_date, is_open, source_code, raw_payload, ingested_at)
         VALUES('HKEX', $1::date, false, 'test_hk_holiday', '{"official_schedule":{"is_open":false,"status":"closed"}}'::jsonb, now())
         ON CONFLICT (exchange, trade_date) DO UPDATE SET is_open=false, source_code='test_hk_holiday', raw_payload=EXCLUDED.raw_payload`,
        [D_HK_CLOSED]
      );
      try {
        await pool.query(
          `INSERT INTO positions(id, username, account_name, code, name, price, quantity, cost, type, market, subtype)
           VALUES('pos-hkc-1',$1,$2,'00001','长和',42.0,500,40.0,'股权','港股','股票')`,
          [U_HK_CLOSED, ACCT]
        );
        await pool.query(
          `INSERT INTO nav_position_snapshots(snapshot_id, username, account_name, snapshot_date, instrument_code, quantity, price, quote_currency, fx_rate_to_cny, market_value_cny, source)
           VALUES('snap-hkc-1',$1,$2,'2026-10-16'::date,'00001',500,42.0,'HKD',0.8501,17852.1,'manual_reconciliation')`,
          [U_HK_CLOSED, ACCT]
        );
        await pool.query(
          `INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
           VALUES($1,$2,$3,'2026-10-16'::date,1.0,17852.1,17852.1,'legacy','complete')`,
          [U_HK_CLOSED, ACCT, `hkc-${RUN_ID}`]
        );

        const res = await navSnapshot.recordNavSnapshots(U_HK_CLOSED, ACCT, null, D_HK_CLOSED, D_HK_CLOSED);
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.days, 0);
        assert.strictEqual(res.verifiedNoChange, true, '所持港股市场当日休市时必须显式返回 verifiedNoChange=true');
        assert.strictEqual(res.verifiedNoChangeReason, 'verified_markets_closed');
      } finally {
        if (prevCal.rows.length) {
          const r = prevCal.rows[0];
          await pool.query(
            `UPDATE market.trade_calendar SET is_open=$2, source_code=$3, raw_payload=$4 WHERE exchange='HKEX' AND trade_date=$1::date`,
            [D_HK_CLOSED, r.is_open, r.source_code, r.raw_payload]
          );
        } else {
          await pool.query(`DELETE FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date`, [D_HK_CLOSED]);
        }
      }
    });

    // =========================================================================
    // 场景 6：负向红线 —— 有活跃持仓却确实缺失基准快照时，严禁返回 verifiedNoChange，必须报 partial
    // =========================================================================
    await test('负向红线：有活跃持仓却缺失基准快照时，必须返回 partial 且 missingCodes 包含「持仓基准快照」', async () => {
      await seedUserAccount(U_NO_BASIS, `nobasis-${RUN_ID}`, 0);
      await pool.query(
        `INSERT INTO positions(id, username, account_name, code, name, price, quantity, cost, type, market, subtype)
         VALUES('pos-nb-1',$1,$2,'000001','平安银行',12.0,1000,10.0,'股权','深市','股票')`,
        [U_NO_BASIS, ACCT]
      );
      await pool.query(
        `INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
         VALUES($1,$2,$3,$4::date,1.0,12000,12000,'legacy','complete')`,
        [U_NO_BASIS, ACCT, `nobasis-${RUN_ID}`, D_PREV]
      );

      const res = await navSnapshot.recordNavSnapshots(U_NO_BASIS, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, false, '有持仓却缺基准快照时严禁报成功');
      assert.strictEqual(res.status, 'partial');
      assert.notStrictEqual(res.verifiedNoChange, true, '真实缺失绝不能伪装为 verifiedNoChange');
      assert.ok(Array.isArray(res.missingCodes) && res.missingCodes.includes('持仓基准快照'), '必须明确报告「持仓基准快照」缺失');
    });
  } finally {
    tradeLedger.refreshPositionPrices = origRefresh;
    jobSlots.enqueueManualJob = origEnqueue;
    for (const u of ALL_USERS) {
      await cleanupUser(u).catch(() => {});
    }
    await pool.end();
  }

  console.log(`\n[nav-snapshot-basis-and-empty-regression] 通过 ${pass} / 失败 ${fail}`);
  if (fail > 0) {
    console.error('失败明细:\n' + failures.join('\n'));
    process.exit(1);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// 2026-12-08 净值快照告警根治回归（B 方案 + 统一持仓时间线 + 账户级分区）：
// 1) 账本自洽起点：没有券商导入/人工校准快照的账户，账本重放与当前持仓一致时以首笔交易前空仓为锚点，
//    智能导入分批建仓、同日调仓/清仓、跨日改单都由完整重放自动算对，不再写派生基准快照；
//    账本对不上或首笔交易前已有净值时仍报「持仓基准快照」，禁止倒推；
// 2) 只持现金的账户按「总资产 = 现金」记录净值，持仓与现金均为零才算可核验无变化；
// 3) 单账户缺口进入账户级分区 nav_snapshot_account 与账户级告警，只由同账户同日分区证据关闭；
//    共享依赖缺口、区间内历史缺口、所有账户同时失败仍阻断全站；
// 4) navSnapshot / replayNav / navAttribution 共用 domain/holdingsTimeline 的锚点判定。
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
  // ---------- 纯领域：统一时间线与账户缺口分级（零数据库） ----------
  const Timeline = require('../domain/holdingsTimeline');
  const { planAccountGaps } = require('../jobs/navSnapshot');

  await test('统一时间线：账本自洽时以首笔交易前空仓为锚点，同日 adjust 按成交顺序绝对设置', async () => {
    const data = {
      positionSnapshots: [], navHistory: [{ date: '2026-12-04', nav: 1 }],
      positions: [{ code: '00586', market: '港股', subtype: '股票', quantity: 4000 }, { code: '601995', market: '沪市', subtype: '股票', quantity: 1465 }],
      trades: [
        { code: '00586', direction: 'open', quantity: 4000, market: '港股', quote_currency: 'HKD', trade_date: '2026-12-04', created_at: '2026-12-04 09:48:45' },
        { code: '601995', direction: 'open', quantity: 1465, market: '沪市', trade_date: '2026-12-04', created_at: '2026-12-04 09:48:45' },
        { code: '00586', direction: 'adjust', quantity: 4000, market: '港股', quote_currency: 'HKD', trade_date: '2026-12-04', created_at: '2026-12-04 09:51:13' },
        { code: '111027', direction: 'open', quantity: 10, market: '沪市', trade_date: '2026-12-04', created_at: '2026-12-04 09:58:11' },
        { code: '111027', direction: 'adjust', quantity: 0, market: '沪市', trade_date: '2026-12-04', created_at: '2026-12-04 10:05:31' },
      ],
    };
    const anchor = Timeline.resolvePositionAnchor(data, '2026-12-07');
    assert.ok(anchor && anchor.source === 'ledger_genesis', '账本自洽必须得到账本起点锚点');
    const held = Timeline.holdingsAsOf(data, '2026-12-07', anchor);
    assert.strictEqual(held.get('HK|00586').qty, 4000, '同日 open 后 adjust 必须按绝对数量 4000，不能累加成 8000');
    assert.strictEqual(held.get('CN|601995').qty, 1465);
    assert.strictEqual(held.get('CN|111027').qty, 0, '同日清仓必须归零');
  });

  await test('统一时间线：账本对不上、首笔交易前已有净值、存在券商导入时都不得使用账本起点', async () => {
    const base = { positionSnapshots: [], navHistory: [], trades: [{ code: '000001', direction: 'open', quantity: 1000, market: '深市', trade_date: '2026-12-04' }] };
    assert.strictEqual(Timeline.ledgerGenesisAnchor({ ...base, positions: [{ code: '000001', market: '深市', quantity: 900 }] }), null, '数量对不上不得倒推');
    assert.strictEqual(Timeline.ledgerGenesisAnchor({ ...base, positions: [{ code: '000001', market: '深市', quantity: 1000 }],
      navHistory: [{ date: '2026-11-30', nav: 1 }] }), null, '首笔交易前已有净值说明存在未入账历史持仓');
    assert.strictEqual(Timeline.ledgerGenesisAnchor({ ...base, positions: [{ code: '000001', market: '深市', quantity: 1000 }],
      navHistory: [{ date: '2026-12-04', snapshotSource: 'imported' }] }), null, '有券商导入时必须走导入锚点');
    // A/H 同形代码不得合并：港股 00001 与 A 股 000001 各自对账
    const homomorphic = { positionSnapshots: [], navHistory: [],
      positions: [{ code: '00001', market: '港股', quantity: 500 }, { code: '000001', market: '深市', quantity: 1000 }],
      trades: [{ code: '00001', direction: 'open', quantity: 500, quote_currency: 'HKD', trade_date: '2026-12-04' },
        { code: '000001', direction: 'open', quantity: 1000, market: '深市', trade_date: '2026-12-04' }] };
    assert.ok(Timeline.ledgerGenesisAnchor(homomorphic), 'A/H 同形代码分别对账后应自洽');
    assert.strictEqual(Timeline.instrumentMarket('00001', '股票', null, null), 'HK', '缺市场与币种的 5 位代码按港股兜底');
  });

  await test('统一时间线：券商导入作底座、人工校准按证券覆盖，各证券只重放自身锚点之后的交易', async () => {
    const data = {
      navHistory: [{ date: '2026-10-01', snapshotSource: 'imported', isLocked: true, importBatchId: 'b1' }],
      positionSnapshots: [
        { snapshotId: 'b1', snapshotDate: '2026-10-01', code: '600000', quantity: 100, quoteCurrency: 'CNY', source: 'imported' },
        { snapshotId: 'b1', snapshotDate: '2026-10-01', code: '600036', quantity: 200, quoteCurrency: 'CNY', source: 'imported' },
        { snapshotId: 'm1', snapshotDate: '2026-10-10', code: '600036', quantity: 250, quoteCurrency: 'CNY', source: 'manual_reconciliation' },
      ],
      positions: [],
      trades: [
        { code: '600000', direction: 'buy', quantity: 999, trade_date: '2026-09-20' },
        { code: '600000', direction: 'buy', quantity: 50, trade_date: '2026-10-05' },
        { code: '600036', direction: 'buy', quantity: 10, trade_date: '2026-10-05' },
        { code: '600036', direction: 'buy', quantity: 5, trade_date: '2026-10-12' },
      ],
    };
    const anchor = Timeline.resolvePositionAnchor(data, '2026-10-15');
    const held = Timeline.holdingsAsOf(data, '2026-10-15', anchor);
    assert.strictEqual(held.get('CN|600000').qty, 150, '导入锚点之前的交易不得重复累加');
    assert.strictEqual(held.get('CN|600036').qty, 255, '人工校准覆盖后只重放校准日之后的交易');
  });

  await test('账户缺口分级：目标日锚点类缺口记账户级；行情缺口、区间内历史缺口、全部账户失败仍阻断', async () => {
    const T = '2026-12-07';
    const current = [{ accountName: 'A', status: 'complete' }, { accountName: 'B', status: 'incomplete' }, { accountName: 'C', status: 'verified_no_change' }];
    let plan = planAccountGaps([{ accountId: 'b', accountName: 'B', missingDates: [T], missingCodes: ['持仓基准快照'] }], current, T);
    assert.strictEqual(plan.accountGaps.length, 1);
    assert.strictEqual(plan.blocking.length, 0);
    plan = planAccountGaps([{ accountId: 'b', accountName: 'B', missingDates: [T], missingCodes: ['600519'] }], current, T);
    assert.strictEqual(plan.blocking.length, 1, '缺行情属于共享事实，必须阻断');
    plan = planAccountGaps([{ accountId: 'b', accountName: 'B', missingDates: ['2026-12-04', T], missingCodes: ['持仓基准快照'] }], current, T);
    assert.strictEqual(plan.blocking.length, 1, '补算区间内的历史缺口不能由目标日账户分区代替');
    plan = planAccountGaps([{ accountId: 'b', accountName: 'B', missingDates: [T], missingCodes: ['持仓基准快照'] }],
      [{ accountName: 'B', status: 'incomplete' }, { accountName: 'C', status: 'verified_no_change' }], T);
    assert.strictEqual(plan.systemic, true, '所有需要计算的账户都失败时视为系统性问题');
    assert.strictEqual(plan.blocking.length, 1);
  });

  // ---------- 真实 PostgreSQL + 真实 Express 路由 ----------
  const { pool } = require('../db');
  const required = ['users', 'accounts', 'account_data', 'positions', 'trades', 'nav_history', 'nav_position_snapshots', 'daily_prices'];
  const { rows: tableRows } = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1::text[])`, [required]);
  if (required.some(name => !tableRows.some(row => row.table_name === name))) {
    console.log('[SKIP] 测试库缺少必要表，真实库场景未验证');
    await pool.end();
    process.exit(fail ? 1 : 0);
  }

  const CoreDate = require('../../public/shared/core-date.js');
  // 只在最外层网络边界替身：第三方行情（腾讯/Tushare 等，含 fetch 与 http/https 直连）一律阻断，
  // 站内账本、路由、行情缓存读取与数据库全部真实运行，同时避免盘中写入 market_quote_cache 污染同库后续用例。
  const tencentQuote = require('../services/tencentQuote');
  const realFetchTencentQuotes = tencentQuote.fetchTencentQuotes;
  tencentQuote.fetchTencentQuotes = async () => { throw new Error('测试禁止访问外部腾讯行情'); };
  const realFetch = global.fetch;
  global.fetch = (url, options) => (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(String(url && url.url || url))
    ? realFetch(url, options)
    : Promise.reject(new Error('测试禁止访问外部行情源')));

  const accountsRouter = require('../routes/accounts');
  const tradeLedger = require('../services/tradeLedger');
  const navSnapshot = require('../jobs/navSnapshot');
  const { verifyAlertScope } = require('../services/jobAlertMailer');

  const RUN_ID = Date.now();
  const USER_PREFIX = `nav_basis_reg_${RUN_ID}`;
  const U_LEDGER = `${USER_PREFIX}_ledger`;
  const U_MISMATCH = `${USER_PREFIX}_mismatch`;
  const U_EMPTY = `${USER_PREFIX}_empty`;
  const U_CASH = `${USER_PREFIX}_cash`;
  const U_HK_CLOSED = `${USER_PREFIX}_hkc`;
  const ALL_USERS = [U_LEDGER, U_MISMATCH, U_EMPTY, U_CASH, U_HK_CLOSED];
  const ACCT = '默认账户';
  const D_PREV = '2026-12-04';
  const D_TARGET = '2026-12-07';
  const D_HK_CLOSED = '2026-10-19';

  async function cleanupUser(username) {
    for (const table of ['trades', 'nav_position_snapshots', 'nav_history', 'positions', 'daily_prices', 'cash_flows', 'account_data']) {
      await pool.query(`DELETE FROM ${table} WHERE username=$1`, [username]);
    }
    await pool.query('DELETE FROM accounts WHERE username=$1', [username]);
    await pool.query('DELETE FROM users WHERE username=$1', [username]);
  }

  async function seedUserAccount(username, accountId, cashBase = 0) {
    const { rows } = await pool.query(
      `INSERT INTO users(username, password, accounts) VALUES($1,'test',$2)
       ON CONFLICT (username) DO UPDATE SET accounts = EXCLUDED.accounts
       RETURNING subject_id::text AS subject_id, COALESCE(auth_version, 1)::int AS auth_version`,
      [username, JSON.stringify([ACCT])]);
    await pool.query(
      `INSERT INTO accounts(id, username, account_name, cash_base, hk_rate, version, updated_at)
       VALUES($1,$2,$3,$4,0.8501,0,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (username, account_name) DO NOTHING`, [accountId, username, ACCT, cashBase]);
    await pool.query(
      `INSERT INTO account_data(username, account_name, data, version, pos_version, trade_version, nav_version, cashflow_version)
       VALUES($1,$2,'{}',0,0,0,0,0) ON CONFLICT (username, account_name) DO NOTHING`, [username, ACCT]);
    return rows[0];
  }

  function makeApp(sessionUser, userAuth) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = { user: sessionUser, subjectId: userAuth && userAuth.subject_id, authVersion: (userAuth && userAuth.auth_version) || 1 };
      next();
    });
    app.use('/api', accountsRouter);
    return app;
  }

  async function readVersion(username) {
    const { rows } = await pool.query('SELECT COALESCE(version,0)::int AS v FROM account_data WHERE username=$1 AND account_name=$2', [username, ACCT]);
    return rows[0] ? rows[0].v : 0;
  }

  async function postJson(baseUrl, username, route, body) {
    const v = await readVersion(username);
    const resp = await fetch(`${baseUrl}/api/accounts/${encodeURIComponent(ACCT)}${route}?version=${v}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await resp.text();
    assert.strictEqual(resp.status, 200, `${route} 应返回 200，实际 ${resp.status}：${text.slice(0, 200)}`);
  }

  async function seedClose(username, rows) {
    for (const [date, code, market, price] of rows) {
      await pool.query(
        `INSERT INTO daily_prices(username, account_name, price_date, code, price, quality, is_final, source, market)
         VALUES($1,$2,$3::date,$4,$5,'confirmed',true,'test_close',$6)`, [username, ACCT, date, code, price, market]);
    }
  }

  async function navRow(username, date) {
    return (await pool.query(`SELECT nav::float8 AS nav, total_asset::float8 AS ta FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
      [username, ACCT, date])).rows[0] || null;
  }

  async function hkRate(date) {
    return (await pool.query(`SELECT rate::float8 AS rate FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date<=$1::date ORDER BY rate_date DESC, fetched_at DESC LIMIT 1`, [date])).rows[0].rate;
  }

  const seededCalendarKeys = [];
  try {
    const stale = await pool.query(`SELECT username FROM users WHERE username LIKE 'nav\\_basis\\_reg\\_%'`);
    for (const row of stale.rows) await cleanupUser(row.username);
    for (const fxDate of [D_HK_CLOSED, D_PREV, D_TARGET]) {
      await pool.query(
        `INSERT INTO market.fx_rates(base_currency, quote_currency, rate_date, source_id, rate, fetched_at)
         VALUES('HKD','CNY',$1::date,7,0.8501,now()) ON CONFLICT (base_currency, quote_currency, rate_date) DO NOTHING`, [fxDate]);
    }
    // CI 空库仅覆盖 2026-10-17..2026-11-08 的 SSE 日历，缺少 HKEX 及 12 月交易日历（含跨周末 12-05/12-06 休市）；按需幂等预置并在 finally 仅清本轮新增行。
    for (const [exchange, calDate, isOpen] of [
      ['SSE', D_HK_CLOSED, true], ['SSE', D_PREV, true], ['SSE', '2026-12-05', false], ['SSE', '2026-12-06', false], ['SSE', D_TARGET, true],
      ['HKEX', D_HK_CLOSED, false], ['HKEX', D_PREV, true], ['HKEX', '2026-12-05', false], ['HKEX', '2026-12-06', false], ['HKEX', D_TARGET, true],
    ]) {
      const ins = await pool.query(
        `INSERT INTO market.trade_calendar(exchange, trade_date, is_open, source_code)
         VALUES($1, $2::date, $3, 'test_seed')
         ON CONFLICT (exchange, trade_date) DO NOTHING
         RETURNING exchange, trade_date::text AS trade_date`,
        [exchange, calDate, isOpen]
      );
      if (ins.rows.length) seededCalendarKeys.push([ins.rows[0].exchange, ins.rows[0].trade_date]);
    }

    await test('终盘后批量建仓及单笔调整复用共享确认价，不把成交价写作终盘', async () => {
      const user = USER_PREFIX + '_late', source = USER_PREFIX + '_shared';
      const RealDate = Date;
      const instant = RealDate.parse(D_PREV + 'T16:48:00+08:00');
      try {
        const auth = await seedUserAccount(user, TOXIC_FIXTURES.HEX64_ACCOUNT_ID);
        await seedUserAccount(source, TOXIC_FIXTURES.HEX64_BENCHMARK_ACCOUNT_ID);
        await seedClose(source, [[D_PREV, '600331', 'CN', 19], [D_PREV, '563300', 'CN', 2]]);
        global.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [instant])); }
          static now() { return instant; }
        };
        await withExpressBridge(makeApp(user, auth), async ({ baseUrl }) => {
          const event = { code: '600331', name: '宏达股份', direction: 'open', price: 10, quantity: 100,
            type: '股权', market: '沪市', subtype: '股票', date: D_PREV, import_batch_id: 'late_batch' };
          await postJson(baseUrl, user, '/ledger/position-events/batch', { events: [event] });
          await postJson(baseUrl, user, '/ledger/position-events', { event: { ...event, code: '563300', name: '563300', subtype: 'ETF' } });
        });
        const rows = await pool.query(`SELECT code,price::float8 FROM daily_prices WHERE username=$1
          AND price_date=$2 AND quality='confirmed' AND is_final ORDER BY code`, [user, D_PREV]);
        assert.deepStrictEqual(rows.rows, [{ code: '563300', price: 2 }, { code: '600331', price: 19 }]);
      } finally {
        global.Date = RealDate;
        await cleanupUser(user);
        await cleanupUser(source);
      }
    });

    await test('真实路由智能导入分批建仓+同日调仓/清仓：不写派生快照，次日净值按账本起点完整重放闭合', async () => {
      const accountId = TOXIC_FIXTURES.HEX64_ACCOUNT_ID; // 64 位十六进制账户 ID 全程保持字符串
      const userAuth = await seedUserAccount(U_LEDGER, accountId, 0);
      await withExpressBridge(makeApp(U_LEDGER, userAuth), async ({ baseUrl }) => {
        await postJson(baseUrl, U_LEDGER, '/ledger/position-events/batch', { events: [
          { code: '000001', name: '平安银行', direction: 'open', price: 9.5, quantity: 1000, type: '股权', market: '深市', subtype: '股票', date: `${D_PREV} 09:30:00`, import_batch_id: 'imp_b1' },
          { code: '00001', name: '长和', direction: 'open', price: 40.0, quantity: 500, type: '股权', market: '港股', subtype: '股票', quote_currency: 'HKD', date: `${D_PREV} 09:30:00`, import_batch_id: 'imp_b1' },
          { code: '111027', name: '测试转债', direction: 'open', price: 100.0, quantity: 10, type: '债权', market: '沪市', subtype: '可转债', date: `${D_PREV} 09:30:00`, import_batch_id: 'imp_b1' },
        ] });
        await postJson(baseUrl, U_LEDGER, '/ledger/position-events/batch', { events: [
          { code: '600519', name: '贵州茅台', direction: 'open', price: 1480.0, quantity: 100, type: '股权', market: '沪市', subtype: '股票', date: `${D_PREV} 09:35:00`, import_batch_id: 'imp_b2' },
        ] });
        await postJson(baseUrl, U_LEDGER, '/ledger/position-events', { event:
          { code: '00001', name: '长和', direction: 'adjust', price: 40.0, quantity: 800, type: '股权', market: '港股', subtype: '股票', quote_currency: 'HKD', date: `${D_PREV} 09:40:00` } });
        await postJson(baseUrl, U_LEDGER, '/ledger/position-events', { event:
          { code: '111027', name: '测试转债', direction: 'adjust', price: 100.0, quantity: 0, type: '债权', market: '沪市', subtype: '可转债', date: `${D_PREV} 09:45:00` } });
      });
      const snapCount = (await pool.query('SELECT count(*)::int n FROM nav_position_snapshots WHERE username=$1', [U_LEDGER])).rows[0].n;
      assert.strictEqual(snapCount, 0, 'B 方案不再写派生基准快照，避免出现第二份事实');
      // 首日净值按收盘重算（对应线上恢复步骤：首日净值不得停留在盘中首批导入时的资产）
      await pool.query(`INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
        VALUES($1,$2,$3,$4::date,1.0,0,0,'legacy','complete')`, [U_LEDGER, ACCT, accountId, D_PREV]);
      await seedClose(U_LEDGER, [
        [D_PREV, '000001', 'CN', 12.18], [D_PREV, '00001', 'HK', 42.5], [D_PREV, '600519', 'CN', 1500.0],
        [D_TARGET, '000001', 'CN', 12.5], [D_TARGET, '00001', 'HK', 43.0], [D_TARGET, '600519', 'CN', 1510.0],
      ]);
      const recompute = await require('../jobs/replayNav').recomputeNav(U_LEDGER, ACCT, D_PREV);
      assert.strictEqual(recompute.ok, true, `首日净值按收盘重算应成功：${JSON.stringify(recompute).slice(0, 300)}`);
      const rate = await hkRate(D_TARGET);
      const prevRate = await hkRate(D_PREV);
      const firstTa = 1000 * 12.18 + 800 * 42.5 * prevRate + 100 * 1500;
      const first = await navRow(U_LEDGER, D_PREV);
      assert.ok(first && Math.abs(first.ta - firstTa) < 0.05 && Math.abs(first.nav - 1) < 1e-9,
        `首日净值必须按收盘全部持仓重算为 ${firstTa.toFixed(2)} 且净值 1.0，实际 ${JSON.stringify(first)}`);
      const res = await navSnapshot.recordNavSnapshots(U_LEDGER, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, true, `次日净值应成功：${JSON.stringify(res).slice(0, 400)}`);
      const nextTa = 1000 * 12.5 + 800 * 43.0 * rate + 100 * 1510;
      const next = await navRow(U_LEDGER, D_TARGET);
      assert.ok(next && Math.abs(next.ta - nextTa) < 0.05, `次日总资产应为 ${nextTa.toFixed(2)}，实际 ${next && next.ta}`);
      assert.ok(Math.abs(next.nav - nextTa / firstTa) < 1e-5, '次日净值必须接在按收盘重算后的首日资产上，不得出现凭空收益');
    });

    await test('跨日改单：次日补录前一日的持仓更正，净值按完整账本重放自动生效', async () => {
      // 用户 12-07 发现 12-04 长和录错，补一笔 12-04 的 adjust 到 600 股
      await tradeLedger.applyTrade(U_LEDGER, ACCT, { code: '00001', name: '长和', direction: 'adjust', price: 40.0, quantity: 600,
        type: '股权', market: '港股', subtype: '股票', quote_currency: 'HKD', date: `${D_PREV} 14:00:00` }, null, await readVersion(U_LEDGER));
      await pool.query('DELETE FROM nav_history WHERE username=$1 AND nav_date=$2::date', [U_LEDGER, D_TARGET]);
      const res = await navSnapshot.recordNavSnapshots(U_LEDGER, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, true, JSON.stringify(res).slice(0, 300));
      const rate = await hkRate(D_TARGET);
      const next = await navRow(U_LEDGER, D_TARGET);
      const expected = 1000 * 12.5 + 600 * 43.0 * rate + 100 * 1510;
      assert.ok(Math.abs(next.ta - expected) < 0.05, `跨日更正必须生效：期望 ${expected.toFixed(2)}，实际 ${next.ta}`);
    });

    await test('负向红线：持仓表与账本对不上时不得倒推，必须报「持仓基准快照」缺口', async () => {
      await seedUserAccount(U_MISMATCH, `mismatch-${RUN_ID}`, 0);
      await pool.query(`INSERT INTO positions(id, username, account_name, code, name, price, quantity, cost, type, market, subtype)
        VALUES('pos-mm-1',$1,$2,'000001','平安银行',12.0,1000,10.0,'股权','深市','股票')`, [U_MISMATCH, ACCT]);
      await pool.query(`INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
        VALUES($1,$2,$3,$4::date,1.0,12000,12000,'legacy','complete')`, [U_MISMATCH, ACCT, `mismatch-${RUN_ID}`, D_PREV]);
      const res = await navSnapshot.recordNavSnapshots(U_MISMATCH, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, false);
      assert.notStrictEqual(res.verifiedNoChange, true);
      assert.ok((res.missingCodes || []).includes('持仓基准快照'), JSON.stringify(res.missingCodes));
    });

    await test('持仓与现金均为零的留旧净值账户：显式返回 verified_no_holdings', async () => {
      await seedUserAccount(U_EMPTY, `empty-${RUN_ID}`, 0);
      await pool.query(`INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
        VALUES($1,$2,$3,$4::date,1.0,7415.49,0,'legacy','complete')`, [U_EMPTY, ACCT, `empty-${RUN_ID}`, D_PREV]);
      const res = await navSnapshot.recordNavSnapshots(U_EMPTY, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.verifiedNoChange, true);
      assert.strictEqual(res.verifiedNoChangeReason, 'verified_no_holdings');
    });

    await test('只持现金的账户：按「总资产 = 现金」记录净值，不冒充无资产', async () => {
      await seedUserAccount(U_CASH, `cash-${RUN_ID}`, 50000);
      // 首条净值按系统写入时的真实形态带 homepageBasis.initial 标记
      await pool.query(`INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status, diagnostics)
        VALUES($1,$2,$3,$4::date,1.0,50000,50000,'legacy','complete','{"homepageBasis":{"version":"homepage-v1","initial":true,"totalAsset":50000}}'::jsonb)`, [U_CASH, ACCT, `cash-${RUN_ID}`, D_PREV]);
      const res = await navSnapshot.recordNavSnapshots(U_CASH, ACCT, null, D_TARGET, D_TARGET);
      assert.strictEqual(res.ok, true, JSON.stringify(res).slice(0, 300));
      assert.notStrictEqual(res.verifiedNoChange, true, '有现金不能当成无资产跳过');
      const row = await navRow(U_CASH, D_TARGET);
      assert.ok(row && Math.abs(row.ta - 50000) < 0.01 && Math.abs(row.nav - 1) < 1e-9, `现金账户净值应为 1、总资产 50000，实际 ${JSON.stringify(row)}`);
    });

    await test('纯港股持仓遇港股休市（A 股开市日）：显式返回 verified_markets_closed', async () => {
      await seedUserAccount(U_HK_CLOSED, `hkc-${RUN_ID}`, 0);
      const prevCal = await pool.query(`SELECT is_open, source_code, raw_payload FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date`, [D_HK_CLOSED]);
      await pool.query(`INSERT INTO market.trade_calendar(exchange, trade_date, is_open, source_code, raw_payload, ingested_at)
        VALUES('HKEX',$1::date,false,'test_hk_holiday','{"official_schedule":{"is_open":false,"status":"closed"}}'::jsonb,now())
        ON CONFLICT (exchange, trade_date) DO UPDATE SET is_open=false, source_code='test_hk_holiday', raw_payload=EXCLUDED.raw_payload`, [D_HK_CLOSED]);
      try {
        await pool.query(`INSERT INTO positions(id, username, account_name, code, name, price, quantity, cost, type, market, subtype)
          VALUES('pos-hkc-1',$1,$2,'00001','长和',42.0,500,40.0,'股权','港股','股票')`, [U_HK_CLOSED, ACCT]);
        await pool.query(`INSERT INTO nav_position_snapshots(snapshot_id, username, account_name, snapshot_date, instrument_code, quantity, price, quote_currency, fx_rate_to_cny, market_value_cny, source)
          VALUES('snap-hkc-1',$1,$2,'2026-10-16'::date,'00001',500,42.0,'HKD',0.8501,17852.1,'manual_reconciliation')`, [U_HK_CLOSED, ACCT]);
        await pool.query(`INSERT INTO nav_history(username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_source, calc_status)
          VALUES($1,$2,$3,'2026-10-16'::date,1.0,17852.1,17852.1,'legacy','complete')`, [U_HK_CLOSED, ACCT, `hkc-${RUN_ID}`]);
        const res = await navSnapshot.recordNavSnapshots(U_HK_CLOSED, ACCT, null, D_HK_CLOSED, D_HK_CLOSED);
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.verifiedNoChangeReason, 'verified_markets_closed');
      } finally {
        if (prevCal.rows.length) {
          const r = prevCal.rows[0];
          await pool.query(`UPDATE market.trade_calendar SET is_open=$2, source_code=$3, raw_payload=$4 WHERE exchange='HKEX' AND trade_date=$1::date`,
            [D_HK_CLOSED, r.is_open, r.source_code, r.raw_payload]);
        } else {
          await pool.query(`DELETE FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date`, [D_HK_CLOSED]);
        }
      }
    });

    await test('账户级分区：缺口账户发布 rejected，补齐后 published/passed，账户级告警作用域按同账户同日证据恢复', async () => {
      const accountId = `acctgap${RUN_ID}`;
      const scopeKey = `nav_snapshot_account:account:${accountId}:${D_TARGET}`;
      await pool.query(`DELETE FROM ops.dataset_partitions WHERE dataset_code='nav_snapshot_account' AND scope_key=$1`, [`account:${accountId}`]);
      try {
        let summary = await navSnapshot.publishAccountPartitions([{ accountId, accountName: ACCT, status: 'incomplete' }],
          [{ accountId, accountName: ACCT, missingDates: [D_TARGET], missingCodes: ['持仓基准快照'] }], D_TARGET);
        assert.strictEqual(summary.rejected, 1);
        const alert = { alert_type: 'data_quality', scope_type: 'dataset', scope_key: scopeKey, job_code: 'nav_snapshot' };
        let verdict = await verifyAlertScope(alert, pool.query.bind(pool), { historical: true });
        assert.strictEqual(verdict.recovered, false, 'rejected 分区不能作为恢复证据');
        // 其他账户的通过分区不能关闭本账户告警
        await navSnapshot.publishAccountPartitions([{ accountId: `${accountId}x`, accountName: '其他', status: 'complete' }], [], D_TARGET);
        verdict = await verifyAlertScope(alert, pool.query.bind(pool), { historical: true });
        assert.strictEqual(verdict.recovered, false, '其他账户的证据不能跨作用域关闭');
        summary = await navSnapshot.publishAccountPartitions([{ accountId, accountName: ACCT, status: 'complete' }], [], D_TARGET);
        assert.strictEqual(summary.published, 1);
        verdict = await verifyAlertScope(alert, pool.query.bind(pool), { historical: true });
        assert.strictEqual(verdict.recovered, true, '同账户同日 published/passed 分区才可关闭');
      } finally {
        await pool.query(`DELETE FROM ops.dataset_partitions WHERE dataset_code='nav_snapshot_account' AND scope_key = ANY($1::text[])`,
          [[`account:${accountId}`, `account:${accountId}x`]]);
      }
    });

    await test('统一锚点：归因模块对账本自洽账户给出历史总资产（不再依赖盘中首页基准）', async () => {
      const { computeNavHistoryTotals } = require('../services/navAttribution');
      const { loadAccountData } = require('../db');
      const data = await loadAccountData(U_LEDGER, ACCT);
      const totals = await computeNavHistoryTotals(U_LEDGER, ACCT, data, pool.query.bind(pool));
      assert.ok(totals[D_PREV] != null && Number.isFinite(Number(totals[D_PREV])), `首日历史总资产应可计算，实际 ${JSON.stringify(totals)}`);
    });

    // 跨 UTC 日界毒性夹具：PG timestamptz 时刻必须按上海时区归一，不能截成 UTC 日期
    await test('毒性夹具：跨 UTC 日界时刻按上海时区归一', async () => {
      assert.strictEqual(CoreDate.dateInZone(TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY(), 'Asia/Shanghai'), '2026-12-05');
    });
  } finally {
    tencentQuote.fetchTencentQuotes = realFetchTencentQuotes;
    global.fetch = realFetch;
    for (const u of ALL_USERS) await cleanupUser(u).catch(() => {});
    for (const [exchange, calDate] of seededCalendarKeys) {
      await pool.query(`DELETE FROM market.trade_calendar WHERE exchange=$1 AND trade_date=$2::date AND source_code='test_seed'`, [exchange, calDate]).catch(() => {});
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

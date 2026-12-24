// 12.3 B/C 真库回归：持仓精简投影、摘要内容 ETag、净值精简回执/409 原因码/回执查询、
// 系统净值保存跳过重复派生计算。使用隔离测试库（库名必须含 test）。
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const { testSession } = require('./helpers/session-subject');
const { pool } = require('../db');

const RealDate = Date;
const fixedTime = '2026-09-24T15:30:00+08:00';
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [fixedTime])); }
  static now() { return RealDate.parse(fixedTime); }
};

const U = 'perf_round2_account_test';
const A = '持仓投影账户';
const B = '净值回执账户';
const C = '无基准账户';
let server = null;
let futureFxBackup = [];

function acctId(name) {
  return crypto.createHash('sha256').update(U + '\n' + name).digest('hex');
}

async function cleanup() {
  const tables = ['positions', 'trades', 'nav_history', 'cash_flows', 'daily_prices', 'nav_position_snapshots',
    'nav_import_batches', 'account_data', 'accounts'];
  for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE username=$1`, [U]);
  await pool.query('DELETE FROM users WHERE username=$1', [U]);
}

(async () => {
  try {
    const dbName = (await pool.query('SELECT current_database() AS name')).rows[0].name;
    assert(/test/.test(dbName), '本回归只能使用隔离测试库，当前：' + dbName);
    await cleanup();
    await pool.query('DELETE FROM market.fx_rates WHERE base_currency=$1 AND quote_currency=$2 AND rate_date=$3::date',
      ['HKD', 'CNY', '2026-09-24']);
    // 测试把业务时间固定在 2026-09-24，但数据库 CURRENT_DATE 是真实当天，会取到更晚的真实汇率行；
    // 暂时移除 2026-09-24 之后的港币人民币汇率并在结束后恢复，让摘要汇率日期断言稳定。
    futureFxBackup = (await pool.query(
      `SELECT * FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date > '2026-09-24'::date`
    )).rows;
    await pool.query(
      `DELETE FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date > '2026-09-24'::date`
    );
    await pool.query(`INSERT INTO users(username,password,accounts,role,status) VALUES($1,'x',$2,'user','active')`,
      [U, JSON.stringify([A, B, C])]);
    for (const name of [A, B, C]) {
      await pool.query(`INSERT INTO accounts(id,username,account_name,cash_base,hk_rate,version,updated_at)
        VALUES($1,$2,$3,100,1,0,'2026-09-24 15:30:00')`, [acctId(name), U, name]);
      await pool.query(`INSERT INTO account_data(username,account_name,data,version) VALUES($1,$2,'{}',0)`, [U, name]);
    }
    // 账户 A：包含 A 股与港股，验证持仓投影的涨跌/昨收/统一估值字段。
    await pool.query(`INSERT INTO positions(id,username,account_name,code,name,quantity,price,cost,type,subtype)
      VALUES('proj-a-sh',$1,$2,'600000','浦发测试',10,12,10,'股权','沪市')`, [U, A]);
    await pool.query(`INSERT INTO positions(id,username,account_name,code,name,quantity,price,cost,type,subtype)
      VALUES('proj-a-hk',$1,$2,'00700','腾讯测试',5,50,45,'股权','港股')`, [U, A]);
    await pool.query(`INSERT INTO daily_prices(username,account_name,price_date,code,name,price,quality,is_final,source,market)
      VALUES($1,$2,'2026-09-24','600000','浦发测试',12,'confirmed',true,'test_close','CN'),
             ($1,$2,'2026-09-24','00700','腾讯测试',50,'confirmed',true,'test_close','HK')`, [U, A]);
    await pool.query(`INSERT INTO market.fx_rates(base_currency,quote_currency,rate_date,source_id,rate,fetched_at)
      VALUES('HKD','CNY','2026-09-24',7,0.90,now())
      ON CONFLICT (base_currency,quote_currency,rate_date) DO UPDATE SET rate=EXCLUDED.rate, fetched_at=now()`);

    // 账户 C：持有缺价证券且无初始净值基准，系统写入必须返回 NAV_BASIS_INCOMPLETE。
    await pool.query(`INSERT INTO positions(id,username,account_name,code,name,quantity,price,cost,type,subtype)
      VALUES('nobasis-c',$1,$2,'999999','缺价测试',10,NULL,10,'股权','沪市')`, [U, C]);

    // 账户 B：沿用净值写入基准夹具（导入锚点 + 历史两条 + 收盘证据）。
    await pool.query(`INSERT INTO positions(id,username,account_name,code,name,quantity,price,cost,type,subtype)
      VALUES('nav-b-sh',$1,$2,'600000','浦发银行',10,12,10,'股权','沪市')`, [U, B]);
    await pool.query(`INSERT INTO nav_history(username,account_name,nav_date,nav,total_asset,invested,hk_rate,snapshot_at,snapshot_source,source_priority,is_locked,cash_cny,market_value_cny,system_market_value_at_snapshot)
      VALUES($1,$2,'2026-09-22',2,200,100,1,'2026-09-22T07:00:00Z','imported',100,true,100,100,100),
            ($1,$2,'2026-09-23',2.04,200,100,1,'2026-09-23T07:00:00Z','legacy',0,false,NULL,NULL,NULL)`, [U, B]);
    await pool.query(`INSERT INTO nav_position_snapshots(snapshot_id,username,account_name,snapshot_date,instrument_code,quantity,price,quote_currency,fx_rate_to_cny,market_value_cny,source)
      VALUES('perf-nav-anchor',$1,$2,'2026-09-22','600000',10,10,'CNY',1,100,'manual_reconciliation')`, [U, B]);
    await pool.query(`INSERT INTO daily_prices(username,account_name,price_date,code,name,price,quality,is_final,source,market)
      VALUES($1,$2,'2026-09-22','600000','浦发银行',10,'confirmed',true,'test_close','CN'),
             ($1,$2,'2026-09-23','600000','浦发银行',11,'confirmed',true,'test_close','CN'),
             ($1,$2,'2026-09-24','600000','浦发银行',12,'confirmed',true,'test_close','CN')`, [U, B]);

    // 行情外部调用替换为离线夹具，避免测试触达外网。
    const marketService = require('../services/market');
    marketService.fetchQuotesByCodes = async () => ({
      '600000': { change: 0.1, price: 12 }, '00700': { change: 0.2, price: 50 },
    });
    const router = require('../routes/accounts');
    const { loadAccountDataInSession, upsertNav, readNavSaveReceipt } = require('../db');
    const app = express();
    app.use(express.json());
    app.use(async (req, res, next) => {
      try { req.session = await testSession(U); next(); } catch (e) { next(e); }
    });
    app.use('/api', router);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;

    // 1. 持仓精简投影：不返回交易/净值历史/现金流/指数/归因/业绩，但带持仓所需字段
    const hRes = await fetch(base + '/api/data/' + encodeURIComponent(A) + '?scope=holdings');
    assert.strictEqual(hRes.status, 200);
    const holdings = await hRes.json();
    assert.strictEqual(holdings.scope, 'holdings');
    assert.ok(Array.isArray(holdings.positions) && holdings.positions.length === 2, '持仓投影必须返回持仓');
    for (const key of ['trades', 'navHistory', 'cashFlows', 'positionSnapshots', 'indexHistory', 'navAttribution', 'performanceHistory']) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(holdings, key), false, '持仓投影不得包含完整字段 ' + key);
    }
    assert.ok(holdings.changes && typeof holdings.changes === 'object', '必须带当前涨跌');
    assert.ok(holdings.previousPrices && holdings.previousPricesDate, '必须带昨收参考价');
    assert.ok(holdings.valuation && typeof holdings.valuation === 'object', '必须带统一估值');
    assert.strictEqual(typeof holdings.version, 'number');
    console.log('  ✓ 持仓精简投影字段与体积范围');

    // 2. 完整读取仍保留全部字段
    const fRes = await fetch(base + '/api/data/' + encodeURIComponent(A));
    const full = await fRes.json();
    assert.ok(Array.isArray(full.trades) && Array.isArray(full.navHistory) && Array.isArray(full.performanceHistory), '完整读取必须仍含明细与派生');
    console.log('  ✓ 完整读取默认兼容');

    // 3. 摘要 ETag 覆盖行情/汇率变化：账户版本不变时换汇率也必须失效
    const s1 = await fetch(base + '/api/data/' + encodeURIComponent(A) + '?scope=summary');
    const s1Body = await s1.json();
    assert.strictEqual(s1Body.hkRateDate, '2026-09-24', '摘要必须返回汇率业务日期');
    assert.ok(s1Body.hkRateFetchedAt, '摘要必须返回汇率抓取时间，供前端整体比较汇率快照');
    const etag1 = s1.headers.get('etag');
    assert.ok(etag1, '摘要必须带私有 ETag');
    const s2 = await fetch(base + '/api/data/' + encodeURIComponent(A) + '?scope=summary', { headers: { 'If-None-Match': etag1 } });
    assert.strictEqual(s2.status, 304, '内容未变时仍可复用 304');
    await pool.query(`UPDATE market.fx_rates SET rate=0.92, fetched_at=now()+interval '1 second'
      WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date='2026-09-24'::date`);
    const s3 = await fetch(base + '/api/data/' + encodeURIComponent(A) + '?scope=summary', { headers: { 'If-None-Match': etag1 } });
    assert.strictEqual(s3.status, 200, '账户版本未变但汇率变化时不得返回旧 304');
    const s3Body = await s3.json();
    const etag3 = s3.headers.get('etag');
    assert.notStrictEqual(etag3, etag1, '汇率变化后摘要 ETag 必须变化');
    assert.notStrictEqual(s3Body.hkRate, s1Body.hkRate, '摘要汇率必须反映新值');
    console.log('  ✓ 摘要内容 ETag 随汇率/估值变化失效');

    // 4. 净值精简回执
    const putNav = async (account, date, version, extra) => {
      const r = await fetch(base + '/api/nav/' + date + '?version=' + version, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ account, calculationMode: 'system', receipt: 'compact' }, extra || {})),
      });
      return { status: r.status, body: await r.json() };
    };
    const receiptToken = 'nav-receipt-token-001';
    const saved = await putNav(B, '2026-09-24', 0, { receiptToken });
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    assert.ok(saved.body.receipt, '精简回执必须返回 receipt');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(saved.body, 'data'), false, '精简回执不得附带完整 data');
    const rc = saved.body.receipt;
    assert.strictEqual(rc.status, 'saved');
    assert.strictEqual(rc.date, '2026-09-24');
    assert.ok(rc.row && Number(rc.row.nav) > 0 && rc.row.date === '2026-09-24', '回执必须含正式日期与净值行');
    assert.ok(rc.versions && Number(rc.versions.version) >= 1 && Number(rc.versions.navVersion) >= 1, '回执必须含最新版本号');
    assert.strictEqual(rc.valuationComplete, true, '回执必须含估值完整性');
    assert.ok(Array.isArray(rc.performanceHistory), '回执必须含业绩差量');
    assert.strictEqual(rc.row.diagnostics && rc.row.diagnostics.receiptToken, receiptToken, '回执必须携带本次操作标识');
    console.log('  ✓ 净值精简回执（不生成完整账户响应）');

    // 5. 回执查询接口
    const gRes = await fetch(base + '/api/accounts/' + encodeURIComponent(B) + '/nav/2026-09-24');
    assert.strictEqual(gRes.status, 200);
    const gBody = await gRes.json();
    assert.ok(gBody.receipt.row && gBody.receipt.row.date === '2026-09-24', '回执查询必须返回已保存行');
    assert.strictEqual(gBody.receipt.row.diagnostics && gBody.receipt.row.diagnostics.receiptToken, receiptToken, '回执查询必须返回操作标识供断网核对');
    assert.ok(gBody.receipt.versions && typeof gBody.receipt.versions.version === 'number');
    console.log('  ✓ 单日净值回执查询');

    // 6. 409 稳定原因码：版本冲突 vs 基准不完整
    const conflict = await putNav(B, '2026-09-24', 0);
    assert.strictEqual(conflict.status, 409);
    assert.strictEqual(conflict.body.code, 'VERSION_CONFLICT', '版本冲突必须返回稳定原因码');

    const noBasis = await putNav(C, '2026-09-24', 0);
    assert.strictEqual(noBasis.status, 409);
    assert.strictEqual(noBasis.body.code, 'NAV_BASIS_INCOMPLETE', '基准不完整必须返回 NAV_BASIS_INCOMPLETE');
    console.log('  ✓ 409 原因码区分版本冲突与基准不完整');

    // 7. 受保护导入快照不可覆盖：精简回执标明跳过
    await pool.query(`UPDATE nav_history SET source_priority=100, is_locked=true, snapshot_source='imported'
      WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`, [U, B]);
    const protectedRes = await putNav(B, '2026-09-24', rc.versions.version);
    assert.strictEqual(protectedRes.status, 200);
    assert.strictEqual(protectedRes.body.receipt.status, 'skipped_protected', '受保护快照必须明确返回跳过状态');
    console.log('  ✓ 受保护导入快照回执返回 skipped_protected');

    // 8. 系统写入跳过派生计算：includeDerived=false 不返回归因/业绩
    const client = await pool.connect();
    try {
      const light = await loadAccountDataInSession(U, B, client, { includeDerived: false });
      assert.strictEqual(Object.prototype.hasOwnProperty.call(light, 'performanceHistory'), false, '基础事实读取不得计算业绩');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(light, 'navAttribution'), false, '基础事实读取不得计算归因');
      assert.deepStrictEqual(light.indexHistory, [], '基础事实读取不得加载指数历史');
      const heavy = await loadAccountDataInSession(U, B, client, { includeDerived: true });
      assert.ok(Array.isArray(heavy.performanceHistory), '默认读取仍计算业绩');
      assert.ok(heavy.navAttribution && typeof heavy.navAttribution === 'object', '默认读取仍计算归因');
    } finally { client.release(); }
    console.log('  ✓ 净值写入基础事实读取跳过重复派生计算');

    // 9. F-11：其它写入入口（后台自动保存/手工修改）必须清除旧 receiptToken，断网回执不得误认
    await pool.query(`UPDATE nav_history SET source_priority=0, is_locked=false, snapshot_source='legacy'
      WHERE username=$1 AND account_name=$2 AND nav_date='2026-09-24'`, [U, B]);
    await upsertNav(U, B, { date: '2026-09-24', calculationMode: 'system', receiptToken: 'nav-receipt-token-0001' }, null, null, true);
    let diag = (await readNavSaveReceipt(U, B, '2026-09-24')).row.diagnostics;
    assert.strictEqual(diag && diag.receiptToken, 'nav-receipt-token-0001', '本次自动保存后的操作标识应保留');
    // 后台自动保存/重算不带客户端操作标识：必须清除旧标识
    await upsertNav(U, B, { date: '2026-09-24', calculationMode: 'system' }, null, null, false);
    diag = (await readNavSaveReceipt(U, B, '2026-09-24')).row.diagnostics;
    assert.ok(!diag || diag.receiptToken == null, '后台自动保存/重算后不得保留旧的操作标识');
    // 前端再次保存带新标识，并检查事务内返回的回执快照不会随之后的并发修改而混入新数据
    const firstSaved = await upsertNav(U, B, { date: '2026-09-24', calculationMode: 'system', receiptToken: 'nav-receipt-token-0002' }, null, null, true);
    assert.ok(firstSaved.receipt && firstSaved.receipt.status === 'saved', '保存事务必须返回属于本次提交的精简回执');
    assert.strictEqual(firstSaved.receipt.row.diagnostics.receiptToken, 'nav-receipt-token-0002');
    const capturedVersion = firstSaved.receipt.versions.version;
    const capturedTotal = firstSaved.receipt.row.totalAsset;
    diag = (await readNavSaveReceipt(U, B, '2026-09-24')).row.diagnostics;
    assert.strictEqual(diag && diag.receiptToken, 'nav-receipt-token-0002');
    // 模拟保存提交后另一窗口立即手工修改：事务内已生成的第一份回执对象必须保持第一次提交的数据
    await upsertNav(U, B, { date: '2026-09-24', nav: 2.2, totalAsset: 220, invested: 100, hkRate: 1, calculationMode: 'manual' }, null, null, true);
    assert.strictEqual(firstSaved.receipt.versions.version, capturedVersion, '回执版本号必须属于第一次提交，不得混入后续写入');
    assert.strictEqual(firstSaved.receipt.row.totalAsset, capturedTotal, '回执净值行必须属于第一次提交');
    assert.strictEqual(firstSaved.receipt.row.diagnostics.receiptToken, 'nav-receipt-token-0002', '回执操作标识不得被后续操作替换');
    diag = (await readNavSaveReceipt(U, B, '2026-09-24')).row.diagnostics;
    assert.ok(diag && diag.manualNavOverride === true, '手工修改必须写入 manualNavOverride');
    assert.ok(diag.receiptToken == null, '手工修改后旧的操作标识不得继续保留');
    console.log('  ✓ 后台重算与手工修改均清除旧操作标识，保存回执在事务内固定不混入后继写入');

    await pool.query('DELETE FROM market.fx_rates WHERE base_currency=$1 AND quote_currency=$2 AND rate_date=$3::date',
      ['HKD', 'CNY', '2026-09-24']);
    await cleanup();
    console.log('performance-account-nav: 持仓投影、摘要 ETag、精简回执、原因码、操作标识清理与派生计算拆分通过');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    try {
      if (futureFxBackup.length) {
        await pool.query(
          `INSERT INTO market.fx_rates SELECT * FROM json_populate_recordset(NULL::market.fx_rates, $1::json) ON CONFLICT DO NOTHING`,
          [JSON.stringify(futureFxBackup)]
        );
      }
    } catch (_) { /* 恢复汇率失败不掩盖原结论 */ }
    await pool.end().catch(() => {});
  }
})().catch(err => { console.error(err && err.stack || err); process.exit(1); });

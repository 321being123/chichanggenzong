const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-calendar-test-'));
process.env.HOLIDAY_CONFIG_PATH = path.join(temporary, 'holidays.json');
const { pool } = require('../db/connection');
// 数据层第七轮收口后直连 `services/tushare`（不再经 `services/market`），桩必须打在它上面，
// 并且要在其它模块加载前替换。只改 `market.tushareQuery` 拦不住数据层，测试会真的发起外采；
// 本测试又把 `Date.now` 冻结在 2026-09-30，守卫的节流等待永远等不到，整个进程会挂住（2026-10-31 定位）。
const tusharePath = require.resolve('../services/tushare');
const realTushare = require(tusharePath);
let calls = [];
let responseKind = 'complete';
const fakeTushareQuery = async (api, params) => {
  calls.push({ api, params });
  const calendar = require('../jobs/holidaySync');
  const dates = calendar.datesForYear(Number(params.start_date.slice(0, 4))).filter(date => date.replace(/-/g, '') >= params.start_date && date.replace(/-/g, '') <= params.end_date);
  if (responseKind === 'empty') return { fields: ['cal_date', 'is_open'], items: [] };
  return { fields: ['cal_date', 'is_open'], items: dates.map(date => [date.replace(/-/g, ''),
    date === '2026-10-01' || [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) ? '0' : '1']) };
};
require.cache[tusharePath].exports = Object.assign({}, realTushare, { tushareQuery: fakeTushareQuery });
const market = require('../services/market');
const realQuery = realTushare.tushareQuery;
const calendar = require('../jobs/holidaySync');
const { getJobDefinition, stageCompletionEvidence } = require('../services/jobDefinitions');
const analysisSchedule = getJobDefinition('stock_analysis_refresh');
assert.strictEqual(analysisSchedule.hour, 8);
assert.strictEqual(analysisSchedule.minute, 20);
assert.strictEqual(analysisSchedule.afterTradingDay, true);
assert.strictEqual(analysisSchedule.dataDatePolicy, 'previous_trading_day');
assert(analysisSchedule.dependencyCodes.includes('convertible_bond_universe_refresh'), '股票分析必须等待共享采集的同一收盘日');
const { loadHolidays, saveHolidays } = require('../config/holidays');
const { verifySlotRecoveryEvidence } = require('../services/jobRecoveryEvidence');
const { readSnapshot } = require('../services/datasetPartitionRegistry');
const { verifiedStockDataDate } = require('../jobs/stockAnalysisRefresh');
const { verifyIpoCalendarBondInputs } = require('../jobs/ipoCalendarRefresh');

async function main() {
  const client = await pool.connect();
  const realConnect = pool.connect;
  const realPoolQuery = pool.query;
  const realNow = Date.now;
  // The fixture's freshness is part of this scenario, independent of the host's date.
  Date.now = () => Date.parse('2026-09-30T08:00:00+08:00');
  pool.connect = async () => ({ query: client.query.bind(client), release() {} });
  try {
    await client.query('BEGIN');
    // IPO-CALENDAR-INPUTS-001：真实分区隔离，资料阶段失败不能阻塞日报。
    pool.query = client.query.bind(client);
    // STOCK-SUSPENSION-TRACKED-COVERAGE-036：跟踪A股也参与缺口检查，不能只检查转债正股；HK不混入SSE日历。
    await client.query('SAVEPOINT tracked_suspension_scope');
    const {findSuspensionCoverageGaps}=require('../services/convertibleBondSuspensionSync');
    // 测试库可能来自空快照（如 CI），所需用户与证券身份在隔离事务内补齐，结束即回滚。
    await client.query(`INSERT INTO users(username,password,accounts,status,auth_version) VALUES('ops_calendar_fixture_user','x','[]','active',1) ON CONFLICT(username) DO NOTHING`);
    await client.query(`INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code)
      VALUES ('600998.SH','测试跟踪正股','stock','CN','SSE','CNY'),
             ('00941.HK','中国移动','stock','HK','HKEX','HKD')
      ON CONFLICT(canonical_code) DO NOTHING`);
    const sourceId=(await client.query("SELECT source_id FROM ops.data_sources WHERE source_code='tushare'")).rows[0].source_id;
    const username=(await client.query('SELECT username FROM users LIMIT 1')).rows[0].username;
    const candidate=(await client.query(`SELECT i.instrument_id,i.canonical_code FROM core.instruments i
      WHERE i.asset_class='stock' AND i.canonical_code LIKE '%.SH'
      AND NOT EXISTS(SELECT 1 FROM fundamental.convertible_bond_profiles p WHERE p.stock_instrument_id=i.instrument_id)
      AND NOT EXISTS(SELECT 1 FROM positions p WHERE p.instrument_id=i.instrument_id)
      AND NOT EXISTS(SELECT 1 FROM stock_watchlist w WHERE w.ts_code=i.canonical_code) LIMIT 1`)).rows[0];
    assert(candidate,'回归需要一只尚未被跟踪的非转债正股');
    const scopeDate='2099-10-13';
    await client.query("DELETE FROM market.trade_calendar WHERE exchange='SSE' AND trade_date=$1",[scopeDate]);
    await client.query("INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload) VALUES('SSE',$1,true,'test','{}')",[scopeDate]);
    const gaps=()=>findSuspensionCoverageGaps({startDate:scopeDate,endDate:scopeDate,stockSourceId:sourceId,suspensionSourceId:sourceId});
    const before=(await gaps())[0]||{expectedCount:0,coveredCount:0};
    await client.query('INSERT INTO stock_watchlist(username,ts_code,name) VALUES($1,$2,\'\')',[username,candidate.canonical_code]);
    const missing=(await gaps())[0];
    assert.equal(missing.expectedCount,before.expectedCount+1);
    assert.equal(missing.coveredCount,before.coveredCount,'缺行情且缺停牌事实不能被已发布全局分区掩盖');
    await client.query("INSERT INTO market.stock_suspend_calendar(instrument_id,trade_date,suspend_type,source_id,raw_payload) VALUES($1,$2,'S',$3,'{}')",[candidate.instrument_id,scopeDate,sourceId]);
    const covered=(await gaps())[0];
    assert.equal(covered.coveredCount,before.coveredCount+1,'真实停牌证据补入后才计入覆盖');
    const hk=(await client.query("SELECT canonical_code FROM core.instruments WHERE asset_class='stock' AND canonical_code LIKE '%.HK' AND canonical_code NOT IN(SELECT ts_code FROM stock_watchlist) LIMIT 1")).rows[0];
    assert(hk);
    await client.query('INSERT INTO stock_watchlist(username,ts_code,name) VALUES($1,$2,\'\')',[username,hk.canonical_code]);
    assert.equal((await gaps())[0].expectedCount,covered.expectedCount,'港股不得成为A股停牌缺口');
    await client.query('ROLLBACK TO SAVEPOINT tracked_suspension_scope');
    const partitionDate = '2099-10-13';
    await client.query('DELETE FROM ops.dataset_partitions WHERE partition_key=$1::date', [partitionDate]);
    await client.query(`INSERT INTO ops.dataset_partitions(dataset_code,scope_key,partition_key,status,is_stale,diagnostics)
      VALUES ('bond_issuance_events','CN',$1,'published',false,'{"quality_status":"passed"}'),
             ('bond_listing_liquidity','CN',$1,'published',false,'{"quality_status":"passed","query_status":"success","coverage_status":"verified_no_change"}'),
             ('bond_analysis_inputs','CN',$1,'rejected',true,'{"quality_status":"failed"}')`, [partitionDate]);
    await verifyIpoCalendarBondInputs(partitionDate);
    await assert.rejects(verifyIpoCalendarBondInputs('2099-10-12'), { code: 'DATASET_INCOMPLETE' });
    await client.query("UPDATE ops.dataset_partitions SET diagnostics=$2::jsonb WHERE dataset_code='bond_listing_liquidity' AND partition_key=$1", [partitionDate, JSON.stringify({quality_status:'failed'})]);
    await assert.rejects(verifyIpoCalendarBondInputs(partitionDate), { code: 'DATASET_INCOMPLETE' });
    await client.query("UPDATE ops.dataset_partitions SET diagnostics=$2::jsonb,is_stale=true WHERE dataset_code='bond_listing_liquidity' AND partition_key=$1", [partitionDate, JSON.stringify({quality_status:'passed'})]);
    await assert.rejects(verifyIpoCalendarBondInputs(partitionDate), { code: 'DATASET_INCOMPLETE' });
    await client.query("UPDATE ops.dataset_partitions SET is_stale=false WHERE dataset_code='bond_listing_liquidity' AND partition_key=$1", [partitionDate]);
    await client.query("DELETE FROM ops.dataset_partitions WHERE dataset_code='bond_issuance_events' AND partition_key=$1", [partitionDate]);
    await assert.rejects(verifyIpoCalendarBondInputs(partitionDate), { code: 'DATASET_INCOMPLETE' });
    pool.query = realPoolQuery;
    await client.query("DELETE FROM market.trade_calendar WHERE exchange='SSE' AND trade_date BETWEEN '2026-01-01' AND '2026-12-31'");
    saveHolidays({ updatedAt: '2026-09-15', years: { 2026: ['2026-10-01'] } });
    assert.strictEqual(calendar.datesForYear(2024).length, 366);
    const all = calendar.datesForYear(2026);
    const data = await market.tushareQuery('trade_cal', { start_date: '20260101', end_date: '20261231' });
    const rows = calendar.validateCalendarRows(data, all);
    await client.query(`INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload)
      SELECT 'SSE',x.trade_date,x.is_open,'tushare','{}'::jsonb FROM jsonb_to_recordset($1::jsonb) AS x(trade_date date,is_open boolean)`,
    [JSON.stringify(rows.filter(row => row.trade_date <= '2026-09-30'))]);
    calls = [];
    const result = await calendar.ensureHolidaysCurrent({ businessDate: '2026-09-30' });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls.length, 1, '新鲜JSON不能短路共享SSE缺口');
    assert.strictEqual(calls[0].params.start_date, '20261001', '只补缺失日期范围');
    assert.strictEqual(result.datasetDiagnostics.trade_calendar.next_trade_date, '2026-10-02');
    calls = [];
    await calendar.ensureHolidaysCurrent({ businessDate: '2026-09-30' });
    assert.strictEqual(calls.length, 0, '完整日历命中数据库，不重复请求');
    await client.query("DELETE FROM market.trade_calendar WHERE exchange='SSE' AND trade_date='2026-06-02'");
    responseKind = 'empty';
    await assert.rejects(calendar.ensureHolidaysCurrent({ businessDate: '2026-09-30' }), /覆盖不完整/);
    assert.deepStrictEqual(loadHolidays().years[2026], ['2026-10-01'], '空结果不覆盖原配置');
    responseKind = 'complete';
    await calendar.ensureHolidaysCurrent({ businessDate: '2026-09-30' });
    assert.strictEqual(calls[calls.length - 1].params.start_date, '20260602', '最大日期完整也要发现中间缺日');
    await calendar.saveManualHolidays('2026', ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07']);
    assert.strictEqual((await client.query("SELECT is_open FROM market.trade_calendar WHERE exchange='SSE' AND trade_date='2026-10-02'")).rows[0].is_open, false);
    const manual = loadHolidays();
    saveHolidays({ ...manual, updatedAt: '2026-01-01' });
    calls = [];
    assert.strictEqual((await calendar.ensureHolidaysCurrent({ businessDate: '2026-09-30' })).datasetDiagnostics.trade_calendar.next_trade_date, '2026-10-08');
    assert.strictEqual(calls.length, 0, '人工维护年度不得被月度自动覆盖');
    await assert.rejects(calendar.saveManualHolidays('2026', ['2025-10-01']), /维护年份/);
    await client.query("DELETE FROM market.trade_calendar WHERE exchange='SSE' AND trade_date BETWEEN '2027-01-01' AND '2027-12-31'");
    assert.strictEqual((await calendar.ensureHolidaysCurrent({ businessDate: '2026-12-31' })).datasetDiagnostics.trade_calendar.next_trade_date, '2027-01-01', '年末提前验证下一年度');
    assert.throws(() => calendar.validateCalendarRows({ fields: ['cal_date', 'is_open'], items: [['20261001', 0], ['20261001', 0]] }, ['2026-10-01']), /重复/);
    const definition = getJobDefinition('ipo_history_sync');
    const request = { mode: 'targeted', targetCodes: ['301716'], targetFields: ['business_exposure'] };
    const targeted = { ok: true, status: 'succeeded', mode: 'targeted', stageComplete: true,
      codes: ['301716'], targetFields: ['business_exposure'] };
    assert.strictEqual(stageCompletionEvidence(definition, targeted, request), true);
    assert.strictEqual(stageCompletionEvidence(definition, { ...targeted, codes: [] }, request), false);
    assert.strictEqual(stageCompletionEvidence(definition, { ...targeted, stageComplete: false }, request), false);
    assert.strictEqual(stageCompletionEvidence(definition, { ...targeted, mode: 'core' }, request), false);
    assert.strictEqual(stageCompletionEvidence(definition, { ...targeted, targetFields: [] }, request), false);
    const slot = { slot_id: 111, job_code: 'ipo_history_sync', business_date: '2026-09-30', status: 'succeeded', request_payload: request };
    const query = async sql => {
      assert(sql.includes('FROM job_runs'), '定向恢复不依赖无关的全局分区');
      return { rows: [{ id: 1, slot_id: 111, status: 'done', result_json: targeted }] };
    };
    assert.strictEqual((await verifySlotRecoveryEvidence(slot, query)).recovered, true);
    assert.strictEqual((await verifySlotRecoveryEvidence({ ...slot, request_payload: { ...request, targetCodes: ['001246'] } }, query)).recovered, false);
    assert.strictEqual((await verifySlotRecoveryEvidence(slot, query, { alertType: 'data_quality' })).recovered, false,
      '任务阶段完成不能代替数据质量告警证据');
    const suspensionQuery = async () => ({ rows: [{ expected_count: 2, suspended_count: 2, calendar_count: 4, calendar_days: 4 }] });
    const suspension = await verifiedStockDataDate('601198.SH', '2026-09-14', '2026-09-18', suspensionQuery);
    assert.strictEqual(suspension.dataAsOf, '2026-09-18');
    assert.strictEqual(suspension.lastTradeDate, '2026-09-14', '停牌核验不改最后成交日');
    for (const incomplete of [{ expected_count: 0 }, { expected_count: 2, suspended_count: 1, calendar_count: 4, calendar_days: 4 },
      { expected_count: 2, suspended_count: 2, calendar_count: 3, calendar_days: 4 }]) {
      assert.strictEqual((await verifiedStockDataDate('601198.SH', '2026-09-14', '2026-09-18', async () => ({ rows: [incomplete] }))).dataAsOf, '2026-09-14');
    }
    await readSnapshot('trade_calendar', {}, async sql => {
      assert(sql.includes("exchange='SSE'"), 'HKEX覆盖不得替代SSE');
      return { rows: [{ row_count: 365, data_as_of: '2026-12-31' }] };
    });
    const navPartition = await readSnapshot('nav_snapshot', { partitionKey: '1900-01-01' }, client.query.bind(client));
    assert.strictEqual(navPartition.rowCount, 0, '真实PG文本日期按精确分区查询，空日期不能借用全局净值');
    await client.query(`SELECT to_char(nav_date, 'YYYY-MM-DD') AS date FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
      ['test_nav_date_type', 'fixture', '1900-01-01']);
    console.log('calendar coverage, manual edits and targeted recovery tests passed');
  } finally {
    Date.now = realNow;
    await client.query('ROLLBACK');
    pool.connect = realConnect;
    pool.query = realPoolQuery;
    client.release();
    market.tushareQuery = realQuery;
    await pool.end();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

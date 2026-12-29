const assert = require('assert');
const db = require('../db');
const state = require('../services/marketState');
const partitions = require('../services/datasetPartitionRegistry');
// 此测试隔离净值分区/历史缺口；收益事务在 cash-income-db 中独立验收。
require('../services/cashIncome').settleCashIncome = async (username,accountName,options) => {
  assert.strictEqual(options.targetDate,'2026-09-30');
  return {status:'not_enabled'};
};
let currentExists = true;
let emptyCash = 0;
let published = [];
let historicalGap = true;
let expectedHistoricalGap = true;
const upsertCalls = [];
db.tryClaimJob = async () => true;
db.releaseJob = async () => {};
db.startJobRun = async () => 1;
db.finishJobRun = async () => {};
db.upsertNav = async (username, accountName, rec) => { upsertCalls.push({ accountName, rec }); throw new Error('缺持仓基准不能补造净值'); };
db.loadAccountData = async (username, accountName) => accountName === '空账户'
  ? { positions: [], trades: [], cashFlows: [], positionSnapshots: [], navHistory: [], cashBase: emptyCash }
  : ({ positions: [{ code: '600000', name: '测试股', quantity: 100 }],
  trades: [], cashFlows: [], positionSnapshots: [], navHistory: [
    { date: '2026-07-02', nav: 1, totalAsset: 1000, snapshotSource: 'imported', isLocked: true },
    ...(currentExists ? [{ date: '2026-09-30', nav: 1, totalAsset: 1000 }] : []),
  ] });
state.isCnTradingDate = () => true;
state.getMarketState = async () => ({ status: 'open' });
state.prefetchMarketFacts = async () => {};
db.pool.query = async (sql, params) => {
  if (sql.includes('ops.nav_replay_queue')) return { rows: sql.includes('COUNT(*)') ? [{ c: 0, cnt: 0, remaining: 0, blocked: 0 }] : [] };
  if (sql.includes('SELECT cash_base')) return { rows: [{ cash_base: emptyCash }] };
  if (sql.includes('FROM accounts')) return { rows: [{ username: 'test', account_name: '账户甲' }, { username: 'test', account_name: '账户乙' }, { username: 'test', account_name: '空账户' }] };
  if (sql.includes('FROM daily_prices')) return { rows: historicalGap ? [{ date: '2026-07-03', code: '600000', price: 10 }] : [] };
  if (sql.includes('FROM market.fx_rates')) return { rows: [] };
  if (sql.includes('FROM nav_history')) {
    assert.strictEqual(params[2], '2026-09-30');
    return { rows: currentExists && params[1] !== '空账户' ? [{ date: params[2] }] : [] };
  }
  throw new Error(`未声明查询: ${sql}`);
};
partitions.publishDatasetSnapshot = async (code, options) => {
  assert.strictEqual(code, 'nav_snapshot');
  assert.strictEqual(options.partitionKey, '2026-09-30');
  assert.strictEqual(options.diagnostics.quality_status, 'passed');
  assert.deepStrictEqual(options.diagnostics.historical_missing_dates, expectedHistoricalGap && historicalGap ? ['2026-07-03'] : []);
  assert.strictEqual(options.diagnostics.checked_accounts, 3);
  published.push(options);
  return { published: true, datasetCode: code, partitionKey: options.partitionKey };
};
const { runNavSnapshotJob } = require('../jobs/navSnapshot');
(async () => {
  const result = await runNavSnapshotJob({ targetDate: '2026-09-30' });
  assert.strictEqual(result.ok, false, '历史缺口不能被当日净值成功掩盖');
  assert.strictEqual(result.currentDate.complete, true);
  assert.strictEqual(result.dataAsOf, '2026-09-30');
  assert.strictEqual(result.failedAccounts.length, 2);
  assert.strictEqual(result.currentDate.accounts[2].status, 'verified_no_change');
  assert.strictEqual(published.length, 1, '当日完整分区应独立发布');
  currentExists = false;
  const missingCurrent = await runNavSnapshotJob({ targetDate: '2026-09-30' });
  assert.strictEqual(missingCurrent.currentDate.complete, false);
  assert.strictEqual(missingCurrent.dataAsOf, null, '未完成目标日不得返回恢复水位');
  assert.strictEqual(published.length, 1, '当日缺真实基准不得发布');
  currentExists = true;
  emptyCash = 100;
  upsertCalls.length = 0;
  const cashOnly = await runNavSnapshotJob({ targetDate: '2026-09-30' });
  // 有现金的账户不能冒充无资产：必须按「总资产 = 现金」尝试记录净值，而不是跳过。
  assert.ok(upsertCalls.some(call => call.accountName === '空账户'), '只持现金的账户必须尝试记录净值，不能当成无资产跳过');
  assert.notStrictEqual(cashOnly.currentDate.accounts[2].status, 'verified_no_change', '有现金的账户不能冒充无资产');
  // ADR-0003 2026-12-08：该账户记录失败只作为账户级缺口，全站当日分区照常发布并标注 partial_accounts。
  assert.strictEqual(cashOnly.currentDate.complete, true, '单账户缺口不得拖垮全站当日分区');
  assert.strictEqual(cashOnly.currentDate.allAccountsComplete, false);
  assert.strictEqual((cashOnly.accountGaps || []).length, 1, '该账户必须进入账户级缺口清单');
  assert.strictEqual(cashOnly.datasetDiagnostics.nav_snapshot.coverage_status, 'partial_accounts');
  assert.strictEqual(cashOnly.ok, false, '范围内的历史缺口仍然阻断');
  assert.strictEqual(published.length, 2);
  // NAV-RECOVERY-WATERMARK-001：零新增也必须传递经核验的目标日，不借用运行当天。
  historicalGap = false;
  emptyCash = 0;
  const complete = await runNavSnapshotJob({ targetDate: '2026-09-30' });
  assert.strictEqual(complete.ok, true);
  assert.strictEqual(complete.days, 0);
  assert.strictEqual(complete.dataAsOf, '2026-09-30');
  // NAV-QUALITY-DIAGNOSTICS-002: 编排器重复发布仍须携带原账户核验质量证据。
  assert.strictEqual(complete.datasetDiagnostics.nav_snapshot.quality_status,'passed');
  assert.strictEqual(complete.datasetDiagnostics.nav_snapshot.checked_accounts,3);
  // NAV-REQUESTED-RANGE-001：旧缺口保留，但日任务/指定区间不得被范围外七月缺口阻断。
  historicalGap = true;
  expectedHistoricalGap = false;
  const scoped = await runNavSnapshotJob({targetDate:'2026-09-30',fromDate:'2026-09-30'});
  assert.strictEqual(scoped.ok,true);
  assert.deepStrictEqual(scoped.requestedRange,{fromDate:'2026-09-30',throughDate:'2026-09-30'});
  assert.deepStrictEqual(scoped.missingDates,[]);
  expectedHistoricalGap = true;
  const inRange = await runNavSnapshotJob({targetDate:'2026-09-30',fromDate:'2026-07-02'});
  assert.strictEqual(inRange.ok,false,'区间内缺口仍须阻断，不以当日成功替代历史恢复');
  assert.deepStrictEqual(inRange.missingDates,['2026-07-03']);
  await assert.rejects(()=>runNavSnapshotJob({targetDate:'2026-09-30',fromDate:'2026-10-01'}),/起始日无效/);
  const navModule=require('../jobs/navSnapshot');
  const originalRunner=navModule.runNavSnapshotJob;
  const runnerCalls=[];
  try {
    navModule.runNavSnapshotJob=async options=>{runnerCalls.push(options);return {ok:true};};
    const {runJobByCode}=require('../services/jobRunners');
    await runJobByCode('nav_snapshot','manual-retry','2026-09-30',{mode:'core',fromDate:'2026-08-17',throughDate:'2026-09-30'});
    await runJobByCode('nav_snapshot','scheduled','2026-09-30',{mode:'core'});
    assert.deepStrictEqual(runnerCalls,[{targetDate:'2026-09-30',fromDate:'2026-08-17'},{targetDate:'2026-09-30',fromDate:'2026-09-30'}]);
    await assert.rejects(()=>runJobByCode('nav_snapshot','manual-retry','2026-09-30',{throughDate:'2026-09-29'}),/截止日必须匹配/);
  } finally {navModule.runNavSnapshotJob=originalRunner;}
  historicalGap = false;
  const { verifySlotRecoveryEvidence } = require('../services/jobRecoveryEvidence');
  const slot = { slot_id: 1446206, job_code: 'nav_snapshot', business_date: '2026-09-30', status: 'succeeded', result_summary: complete };
  const query = async sql => sql.includes('FROM job_runs')
    ? { rows: [{ id: 1, slot_id: slot.slot_id, status: 'done', result_json: complete }] }
    : { rows: [{ dataset_code: 'nav_snapshot', scope_key: 'GLOBAL', status: 'published', is_stale: false, diagnostics: { quality_status: 'passed' } }] };
  assert.strictEqual((await verifySlotRecoveryEvidence(slot, query)).recovered, true);
  const scopedSlot={...slot,request_payload:{fromDate:'2026-08-17',throughDate:'2026-09-30'}};
  const scopedQuery=async sql=>sql.includes('FROM job_runs')?{rows:[{id:1,slot_id:slot.slot_id,status:'done',result_json:scoped}]}:query(sql);
  assert.strictEqual((await verifySlotRecoveryEvidence(scopedSlot,scopedQuery)).reason,'nav_requested_range_mismatch','不能借缩小补算范围关闭原区间告警');
  assert.strictEqual((await verifySlotRecoveryEvidence({ ...slot, result_summary: { ...complete, dataAsOf: null } }, async sql => sql.includes('FROM job_runs')
    ? {rows:[{id:1,slot_id:slot.slot_id,status:'done',result_json:{...complete,dataAsOf:null}}]} : query(sql))).recovered, false);
  // NAV-RECOVERY-LEGACY-001：旧成功记录不改写，后续复验仍须同日/模式/账户与运行水位。
  const { verifyAlertScope } = require('../services/jobAlertMailer');
  const original = { ...slot, scheduled_for:'2026-09-30T08:20:00Z', request_payload:{}, result_summary:{...complete,dataAsOf:null} };
  const later = { ...slot,slot_id:1446207,scheduled_for:'2026-10-13T08:00:00Z',request_payload:{} };
  let laterResult = complete;
  const recoveryQuery = async (sql,params) => {
    if(sql.includes('FROM job_runs')) return {rows:[{id:params[0],slot_id:params[0],status:'done',result_json:params[0]===original.slot_id?original.result_summary:laterResult}]};
    if(sql.includes('scheduled_for>')) {
      // 完整范围条件已前置到 SQL：前三个参数固定为任务/业务日/计划时间，阶段紧随其后，
      // 末尾是本次取数上限（自动 1 次、历史 3 次）。
      assert.deepStrictEqual(params.slice(0,3),[original.job_code,original.business_date,original.scheduled_for]);
      assert.strictEqual(params[3],'core','候选查询必须按同阶段过滤，不同阶段不能互相抵消');
      const limit=params[params.length-1];
      assert.strictEqual(limit===1||limit===3,true);
      return {rows:[later]};
    }
    if(sql.includes('FROM ops.job_schedule_slots')) return {rows:[original]};
    return query(sql);
  };
  const alert={alert_type:'failure_warning',scope_type:'slot',scope_key:String(original.slot_id)};
  assert.strictEqual((await verifyAlertScope(alert,recoveryQuery)).recovered,true);
  assert.strictEqual((await verifyAlertScope(alert,recoveryQuery,{historical:true})).recovered,false,'历史调和仍要求三次连续同日成功');
  laterResult={...complete,dataAsOf:null};
  assert.strictEqual((await verifyAlertScope(alert,recoveryQuery)).recovered,false);
  laterResult={...complete,ok:false,failedDatasets:['nav_snapshot']};
  assert.strictEqual((await verifyAlertScope(alert,recoveryQuery)).recovered,false);
  const historyOriginal={...original,status:'blocked',request_payload:{mode:'core',fromDate:'2026-08-17',throughDate:'2026-09-30'}};
  let candidatePayload={mode:'core'};
  const rangeRecoveryQuery=async(sql,params)=>{
    if(sql.includes('scheduled_for>')) return {rows:[{...later,request_payload:candidatePayload}]};
    if(sql.includes('FROM ops.job_schedule_slots')) return {rows:[historyOriginal]};
    return recoveryQuery(sql,params);
  };
  laterResult={...complete,requestedRange:{fromDate:'2026-09-30',throughDate:'2026-09-30'}};
  assert.strictEqual((await verifyAlertScope(alert,rangeRecoveryQuery)).recovered,false,'日任务成功不能关闭历史区间任务的告警');
  candidatePayload=historyOriginal.request_payload;
  assert.strictEqual((await verifyAlertScope(alert,rangeRecoveryQuery)).recovered,false,'仅状态成功但实际执行范围缩小仍不能恢复');
  laterResult={...complete,requestedRange:{fromDate:'2026-08-17',throughDate:'2026-09-30'}};
  assert.strictEqual((await verifyAlertScope(alert,rangeRecoveryQuery)).recovered,true,'相同范围、真实运行及分区通过才能恢复');
  console.log('nav current partition and historical gaps independently verified');
})().catch(error => { console.error(error); process.exitCode = 1; });

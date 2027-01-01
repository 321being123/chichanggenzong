'use strict';

// 2027-01-01 PB 对账告警回归（首轮验收 F-03 / F-05 反例固化）：
//   F-03 停牌/日历同步的月份入参必须是 {year, month} 对象，传字符串月份不得静默跳过
//   F-05 分区发布失败不得推进成功水位与抽样轮换；限定范围对账不得恢复历史失败分区
const assert = require('assert');

// pbProjectionSync 在加载时解构 publishDatasetPartition，因此必须先替换模块导出再加载它。
const datasetPartitions = require('../services/datasetPartitions');
const publishCalls = [];
let publishMode = 'ok';
datasetPartitions.publishDatasetPartition = async (datasetCode, scopeKey, payload) => {
  publishCalls.push({ datasetCode, scopeKey, partitionKey: payload && payload.partitionKey, status: payload && payload.status });
  if (publishMode === 'throw') throw new Error('simulated partition write failure');
  return { ok: true };
};
const jobAlertMailer = require('../services/jobAlertMailer');
jobAlertMailer.sendAlert = async () => {};

const pbSync = require('../services/pbProjectionSync');
const pbRepo = require('../repositories/pbProjectionRepository');

const origRepo = {};
for (const key of [
  'readSyncCursor', 'writeSyncCursor', 'upsertCursorValue', 'projectionInitialized',
  'readFrozenReconcileSamples', 'listReconcileCandidates', 'readLatestCursorValue', 'listAnnualCoveredInstrumentIds',
  'loadRawMonthlyAggregates', 'loadProjectedMonthlyRows', 'loadRawPickedRange', 'loadProjectedPickedRange',
  'loadRawMarketDates', 'loadProjectedMarketDates',
  'listRejectedPbProjectionPartitions', 'readPbProjectionPartitionDiagnostics',
  'rebuildProjectionRange', 'rebuildMonthlySummaryMonth',
]) origRepo[key] = pbRepo[key];

function baseSummaryRow(instrumentId = 101) {
  return {
    instrument_id: instrumentId, cal_year: 2026, cal_month: 11,
    listed_days: 20, exempt_days: 0, covered_days: 5, observed_days: 5, non_positive_days: 0, invalid_days: 0,
    max_pb: '1.5', max_positive_pb: '1.5', min_positive_pb: '1.2',
    min_pb_date: '2026-11-01', max_pb_date: '2026-11-30', effective_start: '2026-11-01',
    series_digest: '123', series_rows: 5, picked_version: 1,
  };
}

// 某些证券的投影被故意做脏（值差异）：可用它模拟「原失败范围仍有差异」。
let dirtyIds = new Set();

function installMocks({ rejected = [], partitionDiagnostics = {} } = {}) {
  const writes = { syncCursor: [], cursorValues: [] };
  pbRepo.readSyncCursor = async () => null;
  pbRepo.writeSyncCursor = async (payload) => { writes.syncCursor.push(payload); return payload; };
  pbRepo.upsertCursorValue = async (payload) => { writes.cursorValues.push(payload); return payload; };
  pbRepo.projectionInitialized = async () => ({ summaryRows: 10, hasCursor: true });
  pbRepo.readFrozenReconcileSamples = async () => [{ instrumentId: 101, reason: 'rotating' }];
  pbRepo.listReconcileCandidates = async () => [];
  pbRepo.readLatestCursorValue = async () => null;
  pbRepo.listAnnualCoveredInstrumentIds = async () => [];
  pbRepo.loadRawMonthlyAggregates = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds : [101];
    return ids.map(id => baseSummaryRow(Number(id)));
  };
  pbRepo.loadProjectedMonthlyRows = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds : [101];
    return ids.map(id => (dirtyIds.has(Number(id)) ? { ...baseSummaryRow(Number(id)), covered_days: 9 } : baseSummaryRow(Number(id))));
  };
  pbRepo.loadRawPickedRange = async () => [];
  pbRepo.loadProjectedPickedRange = async () => [];
  pbRepo.loadRawMarketDates = async () => [];
  pbRepo.loadProjectedMarketDates = async () => [];
  pbRepo.listRejectedPbProjectionPartitions = async () => rejected;
  pbRepo.readPbProjectionPartitionDiagnostics = async ({ partitionKey }) => partitionDiagnostics[partitionKey] || null;
  pbRepo.rebuildProjectionRange = async () => ({ picked: 0, marketDates: 0, summaries: 0 });
  pbRepo.rebuildMonthlySummaryMonth = async () => 1;
  return writes;
}

async function runReconcile(options = {}) {
  return pbSync.reconcilePbProjectionSample({
    markets: ['CN'], force: true, enabled: true,
    latestMonth: { year: 2026, month: 11 },
    monthList: [{ year: 2026, month: 11 }],
    weekStart: '2026-12-28',
    ...options,
  });
}

function restoreRepo() {
  for (const [key, value] of Object.entries(origRepo)) pbRepo[key] = value;
}

async function testMonthParamsNotSilentlySkipped() {
  // F-03：字符串月份数组曾是「静默跳过」的元凶，现在必须直接报错而不是返回 ok:true skipped:no_months
  await assert.rejects(
    () => pbSync.syncCalendarChange({ market: 'CN', months: ['2017-08'] }),
    /months 需为 \{ year, month \} 对象数组/,
    '字符串月份必须报错，不能被当成空操作',
  );
  await assert.rejects(
    () => pbSync.syncSuspendChange({ market: 'CN', months: ['2017-08'] }),
    /months 需为 \{ year, month \} 对象数组/,
  );
  // 正确对象数组仍能执行（走重建月汇总的仓储调用）
  const result = await pbSync.syncCalendarChange({ market: 'CN', months: [{ year: 2017, month: 8 }] });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.months, 1);
}

async function testPublishFailureBlocksSuccessWatermark() {
  dirtyIds = new Set();
  const writes = installMocks();
  publishMode = 'throw';
  publishCalls.length = 0;
  try {
    const report = await runReconcile({ instrumentIds: [101] });
    assert.strictEqual(report.ok, false, '分区写入失败时对账不得返回成功');
    assert.strictEqual(report.lastSuccessCursorSkipped, true, '分区写入失败不得推进对账成功水位');
    assert.strictEqual(report.reason, 'partition_publish_failed');
    assert.strictEqual(writes.syncCursor.length, 0, '成功水位不得写入');
    assert.strictEqual(writes.cursorValues.length, 0, '抽样轮换进度不得推进');
    assert.ok(publishCalls.some((c) => c.status === 'published'), '确实尝试过发布成功分区');
  } finally {
    publishMode = 'ok';
  }
}

async function testScopedReconcileCannotRecoverRejectedPartition() {
  dirtyIds = new Set();
  const rejectedKey = '2026-12-20';
  const writes = installMocks({
    rejected: [rejectedKey],
    partitionDiagnostics: { [rejectedKey]: { scope_instruments: [101], window_months: ['2026-11'] } },
  });
  publishCalls.length = 0;
  const report = await runReconcile({ instrumentIds: [101] });
  assert.strictEqual(report.ok, true, '本轮限定范围对账自身无差异');
  const recovered = publishCalls.filter((c) => c.partitionKey === rejectedKey);
  assert.strictEqual(recovered.length, 0, '限定范围的核对结果不得恢复历史失败分区');
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, []);
  assert.ok(writes.syncCursor.some((c) => c.scopeKey === pbSync.RECONCILE_SCOPE));
}

async function testRecoveredOnlyWhenOriginalScopeClean() {
  const rejectedKey = '2026-12-20';
  const diag = { scope_instruments: [999], window_months: ['2026-11'] };

  // 本轮全市场核对零差异，但原失败范围（证券 999）仍有差异 → 不得把历史失败分区改回 published
  dirtyIds = new Set([999]);
  installMocks({ rejected: [rejectedKey], partitionDiagnostics: { [rejectedKey]: diag } });
  publishCalls.length = 0;
  const blocked = await runReconcile({});
  assert.strictEqual(blocked.ok, true, '本轮对账自身无差异');
  assert.strictEqual(
    publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0,
    '原失败范围仍有差异时不得恢复历史分区',
  );
  assert.deepStrictEqual(blocked.markets.CN.recoveredPartitions, []);

  // 原失败范围确实零差异 → 才允许恢复历史失败分区
  dirtyIds = new Set();
  installMocks({ rejected: [rejectedKey], partitionDiagnostics: { [rejectedKey]: diag } });
  publishCalls.length = 0;
  const recovered = await runReconcile({});
  assert.strictEqual(recovered.ok, true);
  assert.deepStrictEqual(recovered.markets.CN.recoveredPartitions, [rejectedKey]);
  assert.ok(publishCalls.some((c) => c.partitionKey === rejectedKey && c.status === 'published'));

  // 没有原范围证据的 rejected 分区不得自动关闭
  dirtyIds = new Set();
  installMocks({ rejected: [rejectedKey], partitionDiagnostics: {} });
  publishCalls.length = 0;
  const noEvidence = await runReconcile({});
  assert.strictEqual(noEvidence.ok, true);
  assert.deepStrictEqual(noEvidence.markets.CN.recoveredPartitions, []);
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0);
}

async function testTargetedRepairVerifyScopeBounded() {
  // F-04/A-10：缺行定向补齐后，复验只查「缺行的那只证券 × 那个月」，不再扩成全市场复验
  dirtyIds = new Set();
  installMocks();
  const missingUntilRepaired = new Set([202]);
  const repairedIds = new Set();
  const verifyCalls = [];
  pbRepo.rebuildMonthlySummaryMonth = async ({ instrumentIds }) => {
    for (const id of instrumentIds || []) repairedIds.add(Number(id));
    return 1;
  };
  pbRepo.loadRawMonthlyAggregates = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds : [101, 202];
    return ids.map(id => baseSummaryRow(Number(id)));
  };
  pbRepo.loadProjectedMonthlyRows = async ({ instrumentIds }) => {
    verifyCalls.push(Array.isArray(instrumentIds) ? instrumentIds.slice() : null);
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds : [101];
    return ids
      .filter(id => !missingUntilRepaired.has(Number(id)) || repairedIds.has(Number(id)))
      .map(id => baseSummaryRow(Number(id)));
  };
  publishCalls.length = 0;
  const report = await runReconcile({ instrumentIds: [101, 202] });
  assert.strictEqual(report.ok, true, '定向补齐后缺行归零，对账应通过');
  assert.strictEqual(Number(report.markets.CN.repairedMissingMonths || report.repairedMissingMonths || 0) >= 1, true,
    '缺行必须走定向补齐');
  const verifyScopes = verifyCalls.slice(2); // 前两次是抽样核对与最新月核对
  assert.ok(verifyScopes.length >= 1, '必须有定向修复后的复验调用');
  assert.ok(verifyScopes.every((scope) => scope !== null), '复验不得扩成全市场（instrumentIds 不能为 null）');
  assert.ok(verifyScopes.some((scope) => scope.length === 1 && Number(scope[0]) === 202),
    '复验范围必须限定在缺行的那只证券');
}

async function main() {
  try {
    await testMonthParamsNotSilentlySkipped();
    await testPublishFailureBlocksSuccessWatermark();
    await testScopedReconcileCannotRecoverRejectedPartition();
    await testRecoveredOnlyWhenOriginalScopeClean();
    await testTargetedRepairVerifyScopeBounded();
  } finally {
    restoreRepo();
  }
  console.log('OK pb-reconcile-recovery-20270101.test.js (all assertions passed)');
}

main().catch((err) => { console.error(err); process.exit(1); });

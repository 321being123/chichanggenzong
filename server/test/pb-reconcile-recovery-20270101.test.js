'use strict';

// 2027-01-01 PB 对账告警回归（首轮验收 F-03 / F-05 反例固化）：
//   F-03 停牌/日历同步的月份入参必须是 {year, month} 对象，传字符串月份不得静默跳过
//   F-05 分区发布失败不得推进成功水位与抽样轮换；限定范围对账不得恢复历史失败分区
const assert = require('assert');

// pbProjectionSync 在加载时解构 publishDatasetPartition，因此必须先替换模块导出再加载它。
const datasetPartitions = require('../services/datasetPartitions');
const publishCalls = [];
let publishMode = 'ok';
let publishThrowKey = null;
datasetPartitions.publishDatasetPartition = async (datasetCode, scopeKey, payload) => {
  publishCalls.push({ datasetCode, scopeKey, partitionKey: payload && payload.partitionKey, status: payload && payload.status, diagnostics: payload && payload.diagnostics });
  if (publishMode === 'throw') throw new Error('simulated partition write failure');
  if (publishThrowKey && payload && payload.partitionKey === publishThrowKey) {
    throw new Error('simulated history recovery write failure');
  }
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
  'readPbProjectionPartitionState', 'readFrozenReconcileWindowForWeek',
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
// 可编程夹具：当日分区既有状态、冻结样本回退、每日选源 fixture、当次重建是否修好。
let priorState = null;
let frozenWindow = null;
let pickedRawFixture = [];
let pickedProjectedFixture = [];
let rebuildFixesValueDirty = true;
let valueDirtySeed = new Map();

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
  pbRepo.readPbProjectionPartitionState = async () => priorState;
  pbRepo.readFrozenReconcileWindowForWeek = async () => frozenWindow;
  pbRepo.loadRawMonthlyAggregates = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds : [101];
    return ids.map(id => baseSummaryRow(Number(id)));
  };
  pbRepo.loadProjectedMonthlyRows = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds : [101];
    return ids.map((id) => {
      const num = Number(id);
      const valueDirty = dirtyIds.has(num) || (valueDirtySeed.has(num) && !rebuildFixesValueDirty);
      return valueDirty ? { ...baseSummaryRow(num), covered_days: 9 } : baseSummaryRow(num);
    });
  };
  pbRepo.loadRawPickedRange = async () => pickedRawFixture;
  pbRepo.loadProjectedPickedRange = async () => pickedProjectedFixture;
  pbRepo.loadRawMarketDates = async () => [];
  pbRepo.loadProjectedMarketDates = async () => [];
  pbRepo.listRejectedPbProjectionPartitions = async () => rejected;
  pbRepo.readPbProjectionPartitionDiagnostics = async ({ partitionKey }) => partitionDiagnostics[partitionKey] || null;
  pbRepo.rebuildProjectionRange = async () => {
    if (rebuildFixesValueDirty) valueDirtySeed = new Map();
    return { picked: 0, marketDates: 0, summaries: 0 };
  };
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

function resetFixture() {
  dirtyIds = new Set();
  priorState = null;
  frozenWindow = null;
  pickedRawFixture = [];
  pickedProjectedFixture = [];
  rebuildFixesValueDirty = true;
  valueDirtySeed = new Map();
  publishMode = 'ok';
  publishThrowKey = null;
  publishCalls.length = 0;
}

async function testScopedSuccessCannotOverwriteSameDayRejected() {
  resetFixture();
  // 当日分区原本 rejected，原失败范围（证券 999 的 2026-11）仍有差异；
  // 另一只证券（101）限定范围核对干净，绝不能把当日失败分区改成 published。
  priorState = {
    status: 'rejected', isStale: false, qualityStatus: 'failed',
    diagnostics: { scope_instruments: [999], window_months: ['2026-11'] },
  };
  dirtyIds = new Set([999]);
  installMocks();
  const report = await runReconcile({ instrumentIds: [101] });
  assert.strictEqual(report.ok, false, '原失败范围未恢复时本次不得判成功');
  assert.strictEqual(report.markets.CN.priorFailureUnconfirmed, true);
  const publishedToday = publishCalls.filter((c) => c.partitionKey === report.at && c.status === 'published');
  assert.strictEqual(publishedToday.length, 0, '限定范围的成功不得覆盖当日失败分区');
}

async function testRecoveryRequiresFullCoverage() {
  resetFixture();
  const rejectedKey = '2026-12-20';
  installMocks({
    rejected: [rejectedKey],
    partitionDiagnostics: { [rejectedKey]: { scope_instruments: [8888], window_months: ['2026-11'] } },
  });
  // 原证券已不存在：原始口径与投影都返回空集，不能当作「零差异」恢复
  pbRepo.loadRawMonthlyAggregates = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds.map(Number) : [101];
    return ids.filter((id) => id !== 8888).map((id) => baseSummaryRow(id));
  };
  pbRepo.loadProjectedMonthlyRows = async ({ instrumentIds }) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds.map(Number) : [101];
    return ids.filter((id) => id !== 8888).map((id) => baseSummaryRow(id));
  };
  const report = await runReconcile({});
  assert.strictEqual(report.ok, true, '本轮自身核对干净');
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '空结果不得判定为恢复');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0);
}

async function testRecoveryRechecksDailySource() {
  resetFixture();
  // 月汇总会被重建修好，但每日来源（source_id）仍然错误：复验必须发现并保持 rejected
  valueDirtySeed = new Map([[101, true]]);
  installMocks();
  pickedRawFixture = [{ instrument_id: 101, trade_date: '2026-11-05', source_id: 1, pb: '1.5' }];
  pickedProjectedFixture = [{ instrument_id: 101, trade_date: '2026-11-05', source_id: 7, pb: '1.5' }];
  const report = await runReconcile({});
  assert.strictEqual(report.ok, false, '来源仍然错误时对账不得判成功');
  assert.ok(Number(report.markets.CN.postRepairDiffCount) > 0, '复验必须包含每日来源差异');
  assert.strictEqual(report.markets.CN.unresolved, true);
  assert.ok(publishCalls.some((c) => c.status === 'rejected'), '未收口必须发布 rejected 分区');
  assert.strictEqual(publishCalls.filter((c) => c.status === 'published').length, 0);
}

async function testRecoveryPublishFailureBlocksRotation() {
  resetFixture();
  const rejectedKey = '2026-12-20';
  const writes = installMocks({
    rejected: [rejectedKey],
    partitionDiagnostics: { [rejectedKey]: { scope_instruments: [999], window_months: ['2026-11'] } },
  });
  publishThrowKey = rejectedKey;
  try {
    const report = await runReconcile({});
    assert.strictEqual(report.ok, false, '历史恢复发布失败时必须判失败');
    assert.strictEqual(report.reason, 'partition_publish_failed');
    assert.strictEqual(writes.cursorValues.length, 0, '历史恢复发布失败时不得推进抽样轮换');
  } finally {
    publishThrowKey = null;
  }
}

async function testPriorStateReadFailureKeepsRejectedPartition() {
  // A-23：读取旧失败状态抛错不等于「没有旧失败」。必须保留原分区与诊断，暂停成功水位与轮换。
  resetFixture();
  const rejectedKey = '2026-12-22';
  const writes = installMocks({
    rejected: [rejectedKey],
    partitionDiagnostics: { [rejectedKey]: { scope_instruments: [999], window_months: ['2026-11'] } },
  });
  priorState = {
    status: 'rejected', isStale: false, qualityStatus: 'failed',
    diagnostics: { scope_instruments: [999], window_months: ['2026-11'] },
  };
  pbRepo.readPbProjectionPartitionState = async () => { throw new Error('simulated state read failure'); };
  const report = await runReconcile({});
  assert.strictEqual(report.ok, false, '读不到旧失败状态时对账不得判成功');
  assert.strictEqual(report.lastSuccessCursorSkipped, true, '读失败不得推进成功水位');
  assert.strictEqual(writes.syncCursor.length, 0, '成功水位不得写入');
  assert.strictEqual(writes.cursorValues.length, 0, '读失败不得推进抽样轮换');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === report.at).length, 0,
    '读不到旧失败状态时不得改写当日分区（保留原失败证据）');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0,
    '读失败时不得尝试恢复历史分区');
  assert.strictEqual(report.markets.CN.unresolved, true);
}

async function testHistoricalRecoveryRequiresSameWeekFrozenSamples() {
  // A-24：旧失败分区缺范围时，只能回溯「原失败分区所在周」的冻结样本，且核实截止月与算法版本；
  // 缺失、跨周、版本不符时保留失败状态。每步都给出逐月完备的月汇总夹具（120 个月），
  // 确保拦住恢复的只能是「原批次样本证据」不成立，而不是月覆盖不足。
  const rejectedKey = '2026-12-22'; // 所在周周一 = 2026-12-21
  const monthsWithRows = (instrumentIds, months) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds.map(Number) : [101];
    const list = Array.isArray(months) && months.length ? months : [{ year: 2026, month: 11 }];
    const out = [];
    for (const id of ids) {
      for (const m of list) out.push({ ...baseSummaryRow(id), cal_year: Number(m.year), cal_month: Number(m.month) });
    }
    return out;
  };
  const installFullWindow = (opts) => {
    const writes = installMocks(opts);
    pbRepo.loadRawMonthlyAggregates = async ({ instrumentIds, months }) => monthsWithRows(instrumentIds, months);
    pbRepo.loadProjectedMonthlyRows = async ({ instrumentIds, months }) => monthsWithRows(instrumentIds, months);
    return writes;
  };

  // ops.dataset_partitions.diagnostics 为 NOT NULL JSONB，旧版有诊断对象但没有两个范围字段。
  const legacy = { [rejectedKey]: { quality_status: 'failed', reason: 'pb_projection_reconcile' } };
  // 1) 仅存在更早一周（12-14 周）的冻结样本：即便该范围逐月核对一致，也不是原失败批次的样本
  resetFixture();
  frozenWindow = { weekStart: '2026-12-14', cutoffMonth: '2026-11', algorithmVersion: 'v1', instrumentIds: [101] };
  installFullWindow({ rejected: [rejectedKey], partitionDiagnostics: legacy });
  let report = await runReconcile({});
  assert.strictEqual(report.ok, true, '本轮自身核对干净');
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '跨周冻结样本不得用于恢复历史失败分区');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0);

  // 2) 当周无冻结样本 → 缺少原批次范围证据，保留失败
  resetFixture();
  frozenWindow = null;
  installFullWindow({ rejected: [rejectedKey], partitionDiagnostics: legacy });
  report = await runReconcile({});
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '当周冻结样本缺失时不得恢复');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0);

  // 3) 当周样本的算法版本不是 v1 → 不得用来证明恢复
  resetFixture();
  frozenWindow = { weekStart: '2026-12-21', cutoffMonth: '2026-11', algorithmVersion: 'v2', instrumentIds: [101] };
  installFullWindow({ rejected: [rejectedKey], partitionDiagnostics: legacy });
  report = await runReconcile({});
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '非原算法版本样本不得用于恢复');

  // 无法取得诊断对象时，即使有同周样本也不能假设是旧版分区。
  resetFixture();
  frozenWindow = { weekStart: '2026-12-21', cutoffMonth: '2026-11', algorithmVersion: 'v1', instrumentIds: [101] };
  installFullWindow({ rejected: [rejectedKey], partitionDiagnostics: {} });
  assert.deepStrictEqual((await runReconcile({})).markets.CN.recoveredPartitions, [], '无诊断对象不能当成旧版清单');

  // 4) 补齐当周（12-21 周）v1 样本且原范围（证券 101 × 120 个月）逐月核对一致 → 才允许恢复
  resetFixture();
  frozenWindow = { weekStart: '2026-12-21', cutoffMonth: '2026-11', algorithmVersion: 'v1', instrumentIds: [101] };
  installFullWindow({ rejected: [rejectedKey], partitionDiagnostics: legacy });
  report = await runReconcile({});
  assert.strictEqual(report.ok, true);
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [rejectedKey],
    '同周冻结样本按原窗口核齐后必须恢复');
  assert.ok(publishCalls.some((c) => c.partitionKey === rejectedKey && c.status === 'published'));
}

async function testHistoricalDiagnosticsReadFailureOrPartialScopeNeverRecover() {
  // A-27：原失败分区诊断读取抛错、或诊断只剩一维（范围残缺）时，
  // 不得用当周冻结样本（乙）补全后恢复——已知的原对象不得被其他样本覆盖。
  const rejectedKey = '2026-12-22';
  const monthsWithRows = (instrumentIds, months) => {
    const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds.map(Number) : [101];
    const list = Array.isArray(months) && months.length ? months : [{ year: 2026, month: 11 }];
    const out = [];
    for (const id of ids) {
      for (const m of list) out.push({ ...baseSummaryRow(id), cal_year: Number(m.year), cal_month: Number(m.month) });
    }
    return out;
  };
  const cleanFullWindow = (opts) => {
    const writes = installMocks(opts);
    pbRepo.loadRawMonthlyAggregates = async ({ instrumentIds, months }) => monthsWithRows(instrumentIds, months);
    pbRepo.loadProjectedMonthlyRows = async ({ instrumentIds, months }) => monthsWithRows(instrumentIds, months);
    return writes;
  };
  const diagWith = (diag) => ({ [rejectedKey]: diag });

  // 1) 仅让历史诊断读取抛错：本轮干净、当周冻结样本（乙）可核齐 120 月，仍不得恢复/推进水位与轮换
  resetFixture();
  frozenWindow = { weekStart: '2026-12-21', cutoffMonth: '2026-11', algorithmVersion: 'v1', instrumentIds: [202] };
  const writes = cleanFullWindow({ rejected: [rejectedKey], partitionDiagnostics: {} });
  pbRepo.readPbProjectionPartitionDiagnostics = async () => { throw new Error('simulated diagnostics read failure'); };
  let report = await runReconcile({});
  assert.strictEqual(report.ok, false, '历史诊断读取失败时对账不得判成功');
  assert.strictEqual(report.lastSuccessCursorSkipped, true, '读取失败不得推进成功水位');
  assert.strictEqual(writes.syncCursor.length, 0, '成功水位不得写入');
  assert.strictEqual(writes.cursorValues.length, 0, '读取失败不得推进抽样轮换');
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '读取失败不得恢复历史失败分区');
  assert.strictEqual(report.markets.CN.recoveryReadFailed, true);
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0, '不得改写原失败分区');

  // 2) 诊断只剩证券清单、缺月份窗口：不得用冻结样本补另一维后恢复
  resetFixture();
  frozenWindow = { weekStart: '2026-12-21', cutoffMonth: '2026-11', algorithmVersion: 'v1', instrumentIds: [202] };
  cleanFullWindow({ rejected: [rejectedKey], partitionDiagnostics: diagWith({ scope_instruments: [999] }) });
  report = await runReconcile({});
  assert.strictEqual(report.ok, true, '本轮自身核对干净');
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '范围残缺（缺月份窗口）不得用冻结样本补齐恢复');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0);

  // 3) 诊断只剩月份窗口、缺证券清单：同样不得恢复
  resetFixture();
  frozenWindow = { weekStart: '2026-12-21', cutoffMonth: '2026-11', algorithmVersion: 'v1', instrumentIds: [202] };
  cleanFullWindow({ rejected: [rejectedKey], partitionDiagnostics: diagWith({ window_months: ['2026-11'] }) });
  report = await runReconcile({});
  assert.deepStrictEqual(report.markets.CN.recoveredPartitions, [], '范围残缺（缺证券清单）不得用冻结样本补齐恢复');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === rejectedKey).length, 0);
}

async function testSameDaySecondFailureKeepsEarlierFailureEvidence() {
  // A-28：同日第二次失败（乙 2～8 月 7 个脏月触发 pendingFullRebuild）不得覆盖前一次失败的证据（甲 2026-11）；
  // 只有全部失败对象逐一确认恢复后才允许发布通过。
  resetFixture();
  const instA = 101;
  const instB = 202;
  const sevenMonths = [2, 3, 4, 5, 6, 7, 8].map((m) => ({ year: 2026, month: m }));
  let fixA = false;
  let fixB = false;
  const rowOf = (id, m) => ({ ...baseSummaryRow(id), cal_year: Number(m.year), cal_month: Number(m.month) });
  const isDirty = (id, m) => {
    if (id === instB && m.year === 2026 && m.month >= 2 && m.month <= 8) return !fixB;
    if (id === instA && m.year === 2026 && m.month === 11) return !fixA;
    return false;
  };
  const install = () => {
    installMocks();
    priorState = { status: 'rejected', isStale: false, qualityStatus: 'failed',
      diagnostics: priorDiag };
    pbRepo.readFrozenReconcileSamples = async () => [{ instrumentId: instB, reason: 'rotating' }];
    pbRepo.loadRawMonthlyAggregates = async ({ months, instrumentIds }) => {
      const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds.map(Number) : [instB];
      const list = Array.isArray(months) && months.length ? months : sevenMonths;
      const out = [];
      for (const id of ids) {
        for (const m of list) out.push(rowOf(id, m));
      }
      return out;
    };
    pbRepo.loadProjectedMonthlyRows = async ({ months, instrumentIds }) => {
      const ids = Array.isArray(instrumentIds) && instrumentIds.length ? instrumentIds.map(Number) : [instB];
      const list = Array.isArray(months) && months.length ? months : sevenMonths;
      const out = [];
      for (const id of ids) {
        for (const m of list) out.push(isDirty(id, m) ? { ...rowOf(id, m), covered_days: 9 } : rowOf(id, m));
      }
      return out;
    };
  };
  let priorDiag = { scope_instruments: [instA], window_months: ['2026-11'] };
  const syncPriorFromLastRejected = (reportAt) => {
    const last = publishCalls.filter((c) => c.partitionKey === reportAt && c.status === 'rejected').pop();
    assert.ok(last && last.diagnostics, '必须写入 rejected 分区诊断');
    priorDiag = last.diagnostics;
    return last.diagnostics;
  };

  // 1) 甲已失败的同一天，乙 7 个脏月再次失败 → 新诊断必须并集保留甲乙与两个范围
  install();
  const report1 = await runReconcile({ monthList: sevenMonths, latestMonth: { year: 2026, month: 7 } });
  assert.strictEqual(report1.ok, false, 'pendingFullRebuild 时对账必须判失败');
  const merged = syncPriorFromLastRejected(report1.at);
  assert.ok(Array.isArray(merged.scope_instruments) && merged.scope_instruments.includes(instA),
    '同日再次失败不得丢掉前一次的证券（甲）');
  assert.ok(merged.scope_instruments.includes(instB), '本轮失败证券（乙）也要保留');
  assert.ok(Array.isArray(merged.window_months) && merged.window_months.includes('2026-11'),
    '前一次的失败月份（2026-11）不得丢失');
  assert.ok(merged.window_months.includes('2026-02'), '本轮失败月份（2026-02）要保留');

  // 2) 只修甲（乙仍 7 月脏）→ 仍失败，不得发布通过
  fixA = true;
  publishCalls.length = 0;
  install();
  const report2a = await runReconcile({ monthList: sevenMonths, latestMonth: { year: 2026, month: 7 } });
  assert.strictEqual(report2a.ok, false, '乙仍错时不得判成功');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === report2a.at && c.status === 'published').length, 0);
  syncPriorFromLastRejected(report2a.at);

  // 3) 只修乙（甲仍错）→ 仍失败，不得发布通过
  fixA = false;
  fixB = true;
  publishCalls.length = 0;
  install();
  const report2b = await runReconcile({ monthList: sevenMonths, latestMonth: { year: 2026, month: 7 } });
  assert.strictEqual(report2b.ok, false, '甲仍错时不得判成功（只修乙不够）');
  assert.strictEqual(publishCalls.filter((c) => c.partitionKey === report2b.at && c.status === 'published').length, 0,
    '甲仍未恢复时不得发布通过分区');
  assert.strictEqual(report2b.markets.CN.unresolved, true);

  // 4) 甲乙都修好 → 才允许发布通过
  fixA = true;
  fixB = true;
  publishCalls.length = 0;
  install();
  const report3 = await runReconcile({ monthList: sevenMonths, latestMonth: { year: 2026, month: 7 } });
  assert.strictEqual(report3.ok, true, '全部失败对象确认恢复后应通过对账');
  assert.ok(publishCalls.some((c) => c.partitionKey === report3.at && c.status === 'published'),
    '全部确认恢复后才发布通过分区');
}

async function main() {
  try {
    await testMonthParamsNotSilentlySkipped();
    resetFixture();
    await testPublishFailureBlocksSuccessWatermark();
    resetFixture();
    await testScopedReconcileCannotRecoverRejectedPartition();
    resetFixture();
    await testRecoveredOnlyWhenOriginalScopeClean();
    resetFixture();
    await testTargetedRepairVerifyScopeBounded();
    await testScopedSuccessCannotOverwriteSameDayRejected();
    await testRecoveryRequiresFullCoverage();
    await testRecoveryRechecksDailySource();
    await testRecoveryPublishFailureBlocksRotation();
    await testPriorStateReadFailureKeepsRejectedPartition();
    await testHistoricalRecoveryRequiresSameWeekFrozenSamples();
    await testHistoricalDiagnosticsReadFailureOrPartialScopeNeverRecover();
    await testSameDaySecondFailureKeepsEarlierFailureEvidence();
  } finally {
    restoreRepo();
  }
  console.log('OK pb-reconcile-recovery-20270101.test.js (all assertions passed)');
}

main().catch((err) => { console.error(err); process.exit(1); });

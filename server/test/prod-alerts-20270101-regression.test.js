'use strict';

// 2027-01-01 线上告警回归：
//   1) 净值夜间对账与收益曲线共用「导入覆盖」口径：被券商导入历史覆盖的旧系统记录只作审计，不算缺口；
//   2) 空仓账本不能反向抹掉首页净值快照保存的历史持仓事实；
//   3) 对账未完成必须给出可读原因，确定性数据问题不自动重试。
const assert = require('assert');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');
const { buildNavPerformance, resolveImportedCoverage } = require('../services/navAttribution');
const { computeNavShadowComparison } = require('../jobs/replayNav');
const { runNavReconcileJob } = require('../jobs/navSnapshot');
const navReplayRepository = require('../repositories/navReplayRepository');
const datasetPartitions = require('../services/datasetPartitions');
const HoldingsTimeline = require('../domain/holdingsTimeline');

function testImportedCoverageSharedRule() {
  const navHistory = [
    { date: '2026-07-03', nav: 1.05, totalAsset: 105000, snapshotSource: 'system' },
    { date: '2026-08-16', nav: 1.2, totalAsset: 120000, snapshotSource: 'imported' },
    { date: '2026-08-20', nav: 1.22, totalAsset: 122000, snapshotSource: 'system' },
  ];
  const coverage = resolveImportedCoverage(navHistory);
  assert.strictEqual(coverage.importedThrough, '2026-08-16');
  assert.strictEqual(coverage.isSuperseded(navHistory[0]), true, '导入覆盖前的旧系统记录必须判为被覆盖');
  assert.strictEqual(coverage.isSuperseded(navHistory[1]), false, '导入记录本身仍参与核对');
  assert.strictEqual(coverage.isSuperseded(navHistory[2]), false, '导入覆盖之后的记录仍参与核对');

  // 手工锁定（manualNavOverride）的记录即使早于导入覆盖日也必须保留
  const manual = { date: '2026-07-10', nav: 1.07, totalAsset: 107000, diagnostics: { manualNavOverride: true } };
  assert.strictEqual(coverage.isSuperseded(manual), false, '手工锁定记录不得被当成被覆盖旧记录');
}

async function testNightlyReconcileIgnoresSupersededLegacyRows() {
  const inputSnapshot = {
    navHistory: [
      { date: '2026-07-03', nav: 1.05, totalAsset: 105000, snapshotSource: 'system', snapshot_at: '2026-07-03T16:00:00+08:00' },
      { date: '2026-08-16', nav: 1.2, totalAsset: 120000, snapshotSource: 'imported', snapshot_at: '2026-08-16T16:00:00+08:00' },
    ],
    trades: [],
    cashFlows: [],
    cashBase: 0,
    positions: [],
  };
  const cmp = await computeNavShadowComparison('u1', 'acc', {
    inputSnapshot,
    query: async () => ({ rows: [] }),
  });
  assert.strictEqual(cmp.uncoveredDates.includes('2026-07-03'), false, '被导入覆盖的旧记录不得再判为缺失日期');
  assert.deepStrictEqual(cmp.supersededDates, ['2026-07-03']);
  assert.ok(cmp.coveredDates.includes('2026-08-16'), '导入记录仍必须被正常核对');
  assert.strictEqual(cmp.ok, true);

  // 权威算法同样排除旧记录（与对账口径一致）
  const totals = { '2026-08-16': 120000 };
  const perf = await buildNavPerformance(inputSnapshot, totals);
  assert.deepStrictEqual(perf.map(r => String(r.date).slice(0, 10)), ['2026-08-16']);
}

function testEmptyLedgerKeepsHistorySnapshotHolding() {
  const data = {
    navHistory: [{
      date: '2026-12-04', nav: 1, totalAsset: 0,
      snapshotSource: 'system', snapshot_at: '2026-12-04T10:00:00+08:00',
      diagnostics: {
        homepageBasis: {
          version: 'homepage-v1', initial: true,
          positions: [{ code: '00700', name: '腾讯控股', quantity: 100, quoteCurrency: 'HKD' }],
        },
      },
    }],
    positionSnapshots: [],
    trades: [],
    cashFlows: [],
    positions: [],
  };
  const anchor = HoldingsTimeline.resolvePositionAnchor(data, '2026-12-04');
  assert.ok(anchor, '必须返回锚点');
  assert.strictEqual(anchor.source, 'system_nav', '空账本有历史快照时不得退回空仓起点');
  assert.strictEqual(anchor.rows.length, 1);
  assert.strictEqual(anchor.anchorDate, '2026-12-04');
  const holdings = HoldingsTimeline.holdingsAsOf(data, '2026-12-04', anchor);
  assert.strictEqual(holdings.size, 1, '历史快照持仓不得被当前空仓抹掉');
  const [row] = [...holdings.values()];
  assert.strictEqual(Number(row.qty), 100);
  assert.strictEqual(row.market, 'HK');

  // 负向：没有任何历史快照的空账本仍按账本自洽起点处理
  const empty = { ...data, navHistory: [] };
  const emptyAnchor = HoldingsTimeline.resolvePositionAnchor(empty, '2026-12-04');
  assert.ok(emptyAnchor);
  assert.strictEqual(emptyAnchor.source, 'ledger_genesis');
}

async function testReconcileIncompleteGivesReadableReason() {
  const hexAccount = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
  const orig = {
    readReconcileState: navReplayRepository.readReconcileState,
    upsertReconcileState: navReplayRepository.upsertReconcileState,
    readAccountNavDigest: navReplayRepository.readAccountNavDigest,
    readQuarantineRecord: navReplayRepository.readQuarantineRecord,
    setAccountQuarantine: navReplayRepository.setAccountQuarantine,
    getPartition: datasetPartitions.getPartition,
  };
  let savedState = null;
  try {
    navReplayRepository.readReconcileState = async () => savedState;
    navReplayRepository.upsertReconcileState = async (st) => { savedState = st; return st; };
    navReplayRepository.readAccountNavDigest = async () => 'stable-digest-v1';
    navReplayRepository.readQuarantineRecord = async () => null;
    navReplayRepository.setAccountQuarantine = async () => null;
    datasetPartitions.getPartition = async () => ({
      partition_key: '2027-01-01', status: 'published', is_stale: false,
      diagnostics: { quality_status: 'passed' },
    });

    const run = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => [{ id: hexAccount, username: 'u1', account_name: '账户A' }],
      compareFn: async () => ({
        ok: true,
        checkedDays: 5,
        expectedDates: ['2026-12-29', '2026-12-30', '2026-12-31'],
        coveredDates: ['2026-12-29', '2026-12-31'],
        uncoveredDates: ['2026-12-30'],
        supersededDates: ['2026-07-03', '2026-07-06'],
        mismatches: [],
      }),
    });
    assert.strictEqual(run.ok, false, '有未覆盖日期时对账不得判完成');
    assert.ok(String(run.error || '').includes('净值夜间对账未完成'), '必须给出可读失败原因');
    assert.ok(String(run.error).includes('1 条历史记录'), '必须说明涉及的记录数');
    assert.ok(String(run.error).includes('2 条被导入历史覆盖'), '必须说明被覆盖旧记录已归为审计');
    assert.strictEqual(run.errorType, 'non_retryable', '确定性数据缺口不应机械重试四次');
    assert.strictEqual(run.stageComplete, false);

    // 正常通过时不得伪造错误信息
    savedState = null;
    const okRun = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => [{ id: hexAccount, username: 'u1', account_name: '账户A' }],
      compareFn: async () => ({
        ok: true, checkedDays: 2, expectedDates: ['2026-12-31'], coveredDates: ['2026-12-31'],
        uncoveredDates: [], supersededDates: [], mismatches: [],
      }),
    });
    assert.strictEqual(okRun.ok, true);
    assert.strictEqual(okRun.error || null, null);
    assert.strictEqual(okRun.errorType, undefined);
  } finally {
    navReplayRepository.readReconcileState = orig.readReconcileState;
    navReplayRepository.upsertReconcileState = orig.upsertReconcileState;
    navReplayRepository.readAccountNavDigest = orig.readAccountNavDigest;
    navReplayRepository.readQuarantineRecord = orig.readQuarantineRecord;
    navReplayRepository.setAccountQuarantine = orig.setAccountQuarantine;
    datasetPartitions.getPartition = orig.getPartition;
  }
}

async function main() {
  testImportedCoverageSharedRule();
  await testNightlyReconcileIgnoresSupersededLegacyRows();
  testEmptyLedgerKeepsHistorySnapshotHolding();
  await testReconcileIncompleteGivesReadableReason();
  console.log('OK prod-alerts-20270101-regression.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

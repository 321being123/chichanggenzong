'use strict';

// 2027-01-01 线上告警回归（含首轮验收反例固化）：
//   A-02/A-03 历史重建只能用目标日当时有效的快照；未来导入不得覆盖历史对账范围
//   A-04 全部有效日期已被权威记录覆盖时不得判为"覆盖不完整"
//   A-05 账户历史类型、核对结果、缺口原因、是否重试分开判断；成功账户的覆盖统计也汇总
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
  const coverage = resolveImportedCoverage(navHistory, '2026-12-31');
  assert.strictEqual(coverage.importedThrough, '2026-08-16');
  assert.strictEqual(coverage.isSuperseded(navHistory[0]), true, '导入覆盖前的旧系统记录必须判为被覆盖');
  assert.strictEqual(coverage.isSuperseded(navHistory[1]), false, '导入记录本身仍参与核对');
  assert.strictEqual(coverage.isSuperseded(navHistory[2]), false, '导入覆盖之后的记录仍参与核对');

  // 手工锁定（manualNavOverride）的记录即使早于导入覆盖日也必须保留
  const manual = { date: '2026-07-10', nav: 1.07, totalAsset: 107000, diagnostics: { manualNavOverride: true } };
  assert.strictEqual(coverage.isSuperseded(manual), false, '手工锁定记录不得被当成被覆盖旧记录');

  // A-02：截止日之后的导入记录不能把截止日之前的历史判成"被覆盖"
  const withFuture = [
    ...navHistory,
    { date: '2099-01-01', nav: 1.5, totalAsset: 150000, snapshotSource: 'imported' },
  ];
  const bounded = resolveImportedCoverage(withFuture, '2026-12-31');
  assert.strictEqual(bounded.importedThrough, '2026-08-16', '未来日期的导入不得抬高覆盖截止点');
  assert.strictEqual(bounded.isSuperseded({ date: '2026-09-01', snapshotSource: 'system' }), false,
    '未来导入不得让 2026 年的真实记录变成被覆盖');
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
  assert.ok(cmp.checkedDays > 0, '权威导入记录也属于已覆盖的有效日期');
  assert.strictEqual(cmp.ok, true);

  // A-02 反例：存在 2099 年的未来导入记录时，2026 年的旧记录不能被误判成"被覆盖"、核对日数不能变成 0
  const futureInput = {
    ...inputSnapshot,
    navHistory: [
      ...inputSnapshot.navHistory,
      { date: '2026-09-01', nav: 1.25, totalAsset: 125000, snapshotSource: 'system', snapshot_at: '2026-09-01T16:00:00+08:00' },
      { date: '2099-01-01', nav: 1.5, totalAsset: 150000, snapshotSource: 'imported', snapshot_at: '2099-01-01T16:00:00+08:00' },
    ],
  };
  const futureCmp = await computeNavShadowComparison('u1', 'acc', {
    inputSnapshot: futureInput,
    query: async () => ({ rows: [] }),
  });
  assert.deepStrictEqual(futureCmp.supersededDates, ['2026-07-03'],
    '未来日期的导入不得把 2026 年的真实系统记录判成被覆盖');
  assert.ok(futureCmp.checkedDays > 0, '未来导入不得把本期核对挤成 0 天');
  assert.strictEqual(futureCmp.ok, true);

  // 权威算法同样排除旧记录（与对账口径一致）
  const totals = { '2026-08-16': 120000 };
  const perf = await buildNavPerformance(inputSnapshot, totals);
  assert.deepStrictEqual(perf.map(r => String(r.date).slice(0, 10)), ['2026-08-16']);
}

function testSnapshotAnchorRespectsTargetDate() {
  const data = {
    navHistory: [
      {
        date: '2026-12-04', nav: 1, totalAsset: 0,
        snapshotSource: 'system', snapshot_at: '2026-12-04T10:00:00+08:00',
        diagnostics: {
          homepageBasis: {
            version: 'homepage-v1', initial: true,
            positions: [{ code: '00700', name: '腾讯控股', quantity: 100, quoteCurrency: 'HKD' }],
          },
        },
      },
      {
        date: '2026-12-10', nav: 1, totalAsset: 0,
        snapshotSource: 'system', snapshot_at: '2026-12-10T10:00:00+08:00',
        diagnostics: {
          homepageBasis: {
            version: 'homepage-v1',
            positions: [{ code: '00700', name: '腾讯控股', quantity: 200, quoteCurrency: 'HKD' }],
          },
        },
      },
      {
        date: '2026-12-20', nav: 1, totalAsset: 0,
        snapshotSource: 'system', snapshot_at: '2026-12-20T10:00:00+08:00',
        diagnostics: { homepageBasis: { version: 'homepage-v1', positions: [] } },
      },
      {
        date: '2026-12-25', nav: 1, totalAsset: 0,
        snapshotSource: 'system', snapshot_at: '2026-12-25T10:00:00+08:00',
        diagnostics: {
          homepageBasis: { version: 'homepage-v2', positions: [{ code: '00700', name: '腾讯控股', quantity: 300, quoteCurrency: 'HKD' }] },
        },
      },
    ],
    positionSnapshots: [],
    trades: [],
    cashFlows: [],
    positions: [],
  };
  const qtyOn = (date) => {
    const anchor = HoldingsTimeline.resolvePositionAnchor(data, date);
    return [...HoldingsTimeline.holdingsAsOf(data, date, anchor).values()]
      .reduce((sum, row) => sum + Number(row.qty || 0), 0);
  };
  // A-03：只能用目标日当时（含）最近的一条快照，未来快照绝不能出现
  assert.strictEqual(qtyOn('2026-12-03'), 0, '12-03 尚无持仓依据，不得取到后面的快照');
  assert.strictEqual(qtyOn('2026-12-04'), 100, '12-04 只能用当天的 100 股');
  assert.strictEqual(qtyOn('2026-12-10'), 200, '12-10 用 200 股');
  assert.strictEqual(qtyOn('2026-12-15'), 200, '12-20 的快照不得提前生效');
  // 明确空仓的快照：从这天起就是空仓，不能再向前穿透取旧持仓
  assert.strictEqual(qtyOn('2026-12-20'), 0, '明确空仓的快照不得被忽略');
  assert.strictEqual(qtyOn('2026-12-22'), 0);
  // 未知版本快照不采纳：仍沿用最近一条 homepage-v1 快照
  assert.strictEqual(qtyOn('2026-12-25'), 0, '未知版本的快照不得被采纳');

  // 负向：没有任何历史快照的空账本仍按账本自洽起点处理
  const empty = { ...data, navHistory: [] };
  const emptyAnchor = HoldingsTimeline.resolvePositionAnchor(empty, '2026-12-04');
  assert.ok(emptyAnchor);
  assert.strictEqual(emptyAnchor.source, 'ledger_genesis');
}

async function testReconcileIncompleteAndMismatchClassification() {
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
  const quarantined = new Map();
  try {
    navReplayRepository.readReconcileState = async () => savedState;
    navReplayRepository.upsertReconcileState = async (st) => { savedState = st; return st; };
    navReplayRepository.readAccountNavDigest = async () => 'stable-digest-v1';
    navReplayRepository.readQuarantineRecord = async (id) => quarantined.get(id) || null;
    navReplayRepository.setAccountQuarantine = async (payload) => {
      quarantined.set(payload.accountId, { account_id: payload.accountId, quarantined: true });
      return payload;
    };
    datasetPartitions.getPartition = async () => ({
      partition_key: '2027-01-01', status: 'published', is_stale: false,
      diagnostics: { quality_status: 'passed' },
    });
    const accounts = [{ id: hexAccount, username: 'u1', account_name: '账户A' }];

    // 1. 普通缺口（缺行情等临时缺口）：给出可读原因，但保留自动重试机会
    const run = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => accounts,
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
    assert.ok(String(run.error).includes('另有 2 条被导入历史覆盖'), '必须说明被覆盖旧记录已归为审计');
    assert.strictEqual(run.errorType, undefined, '临时行情缺口应保留自动重试');
    assert.strictEqual(run.stageComplete, false);
    assert.strictEqual(run.supersededCount, 2, '被覆盖旧记录数必须汇总');

    // 2. 仅有历史快照的孤立账户：确定性数据问题，不自动重试
    savedState = null;
    const runSnapshotOnly = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => accounts,
      compareFn: async () => ({
        ok: true,
        checkedDays: 1,
        expectedDates: ['2026-12-04'],
        coveredDates: [],
        uncoveredDates: ['2026-12-04'],
        supersededDates: [],
        diagnosis: 'snapshot_only_history',
        mismatches: [],
      }),
    });
    assert.strictEqual(runSnapshotOnly.ok, false);
    assert.ok(String(runSnapshotOnly.error).includes('仅有历史快照、缺少后续账本'), '必须单独说明孤立账户类型');
    assert.strictEqual(runSnapshotOnly.errorType, 'non_retryable', '孤立快照账户属确定性数据问题，不机械重试');
    assert.strictEqual(runSnapshotOnly.errorCode, 'NAV_RECONCILE_INCOMPLETE');

    // 3. 有历史快照、金额存在差异：仍要隔离并保留分类，同时不重复重试
    savedState = null;
    const runMismatch = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => accounts,
      compareFn: async () => ({
        ok: false,
        checkedDays: 1,
        expectedDates: ['2026-12-04'],
        coveredDates: ['2026-12-04'],
        uncoveredDates: [],
        supersededDates: [],
        diagnosis: 'snapshot_only_history',
        mismatches: [{ date: '2026-12-04', diffs: [{ field: 'totalAsset', full: 200, stored: 400 }] }],
      }),
    });
    assert.strictEqual(runMismatch.ok, false);
    assert.strictEqual(quarantined.has(hexAccount), true, '金额差异账户必须隔离');
    assert.strictEqual(runMismatch.mismatchAccounts[0].diagnosis, 'snapshot_only_history', '孤立账户分类不得因金额差异消失');
    assert.ok(String(runMismatch.error).includes('计算差异账户 1 个'));
    assert.ok(String(runMismatch.error).includes('仅有历史快照'), '金额差异的攻击面也要说明孤立账户类型');
    assert.strictEqual(runMismatch.errorType, 'non_retryable', '确定性金额差异不应机械重试四次');

    // 4. 正常通过：不得伪造错误信息
    savedState = null;
    quarantined.clear();
    const okRun = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => [
        { id: hexAccount, username: 'u1', account_name: '账户A' },
        // 正常账户也带被导入覆盖的旧记录：统计不能漏掉它
        { id: 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd', username: 'u2', account_name: '账户B' },
      ],
      compareFn: async (u) => ({
        ok: true, checkedDays: 2, expectedDates: ['2026-12-31'], coveredDates: ['2026-12-31'],
        uncoveredDates: [], supersededDates: u === 'u2' ? ['2026-07-03', '2026-07-06', '2026-07-08'] : [], mismatches: [],
      }),
    });
    assert.strictEqual(okRun.ok, true);
    assert.strictEqual(okRun.error || null, null);
    assert.strictEqual(okRun.errorType, undefined);
    assert.strictEqual(okRun.supersededCount, 3, '成功账户中被导入覆盖的旧记录也必须计入汇总');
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
  testSnapshotAnchorRespectsTargetDate();
  await testReconcileIncompleteAndMismatchClassification();
  console.log('OK prod-alerts-20270101-regression.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

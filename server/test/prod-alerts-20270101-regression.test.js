'use strict';

// 2027-01-01 线上告警回归（含首轮验收反例固化）：
//   A-02/A-03 历史重建只能用目标日当时有效的快照；未来导入不得覆盖历史对账范围
//   A-04 全部有效日期已被权威记录覆盖时不得判为"覆盖不完整"
//   A-05 账户历史类型、核对结果、缺口原因、是否重试分开判断；成功账户的覆盖统计也汇总
const assert = require('assert');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');
const { buildNavPerformance, resolveImportedCoverage } = require('../services/navAttribution');
const { computeNavShadowComparison, resolveUncoveredReason } = require('../jobs/replayNav');
const { runNavReconcileJob } = require('../jobs/navSnapshot');
const navReplayRepository = require('../repositories/navReplayRepository');
const datasetPartitions = require('../services/datasetPartitions');
const { getJobDefinition, stageCompletionEvidence } = require('../services/jobDefinitions');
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

async function testCurveAndReconcileUseSameCutoff() {
  // A-02 反例：截止日之后、今天之前的导入记录不得干扰历史对账
  const navHistory = [
    { date: '2026-12-04', nav: 1.05, totalAsset: 105000, snapshotSource: 'system', snapshot_at: '2026-12-04T16:00:00+08:00' },
    { date: '2026-12-20', nav: 1.2, totalAsset: 120000, snapshotSource: 'imported', snapshot_at: '2026-12-20T16:00:00+08:00' },
  ];
  const data = { navHistory, trades: [], cashFlows: [], cashBase: 0, positions: [] };
  const totals = { '2026-12-04': 108000, '2026-12-20': 120000 };
  const asOf = await buildNavPerformance(data, totals, { requireLive: false, asOfDate: '2026-12-05' });
  assert.ok(asOf.some(r => String(r.date).slice(0, 10) === '2026-12-04'),
    '截止日 12-05 时 12-04 的记录必须仍在历史曲线内（不得被 12-20 的导入覆盖）');
  const todayCurve = await buildNavPerformance(data, totals, { requireLive: false });
  assert.ok(!todayCurve.some(r => String(r.date).slice(0, 10) === '2026-12-04'),
    '对照：按今天看时，12-04 已被后来导入覆盖（说明必须显式传截止日）');

  const cmp = await computeNavShadowComparison('u1', 'acc', {
    inputSnapshot: data,
    fromDate: '2026-12-04',
    toDate: '2026-12-05',
    query: async () => ({ rows: [] }),
  });
  assert.ok(cmp.expectedDates.includes('2026-12-04'), '截止日 12-05 的核对范围必须包含 12-04');
  assert.strictEqual(cmp.supersededDates.includes('2026-12-04'), false,
    '12-20 的导入不得让 12-04 被误判成「被覆盖」');
  assert.ok(cmp.uncoveredDates.includes('2026-12-04'),
    '简化夹具没有行情依据时，12-04 应表现为待核对缺口（说明它仍参与核对），而不是被偷偷跳过');

  const cmpToday = await computeNavShadowComparison('u1', 'acc', {
    inputSnapshot: data,
    fromDate: '2026-12-04',
    toDate: '2027-01-01',
    query: async () => ({ rows: [] }),
  });
  assert.ok(cmpToday.supersededDates.includes('2026-12-04'),
    '对照：按今天核对时 12-04 属于被导入覆盖的旧记录');
}

async function testMixedFailureKeepsRetryableGap() {
  const hexAccount = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
  const hexAccountB = 'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd';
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
    const accounts = [
      { id: hexAccount, username: 'u1', account_name: '账户A' },
      { id: hexAccountB, username: 'u2', account_name: '账户B' },
    ];
    const run = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => accounts,
      compareFn: async (u) => (u === 'u1'
        ? {
          ok: false, checkedDays: 2, expectedDates: ['2026-12-04'],
          coveredDates: ['2026-12-04'], uncoveredDates: [], supersededDates: [],
          diagnosis: 'snapshot_only_history',
          mismatches: [{ date: '2026-12-04', diffs: [{ field: 'totalAsset', full: 200, stored: 400 }] }],
        }
        : {
          ok: true, checkedDays: 5, expectedDates: ['2026-12-29', '2026-12-30', '2026-12-31'],
          coveredDates: ['2026-12-29', '2026-12-31'], uncoveredDates: ['2026-12-30'], supersededDates: [],
          mismatches: [],
        }),
    });
    assert.strictEqual(run.ok, false);
    assert.ok(run.mismatchAccounts.length === 1);
    assert.ok(run.incompleteAccounts.length === 1, '另一账户的临时缺口必须保留在未完成清单中');
    assert.ok(String(run.error).includes('计算差异账户 1 个'));
    assert.ok(String(run.error).includes('覆盖不完整 1 个'), '错误摘要必须同时列出临时缺口');
    assert.strictEqual(run.errorType, undefined,
      '混合场景只要仍有可重试缺口，就不能因为已有确定性差异取消重试');

    // 同一账户同时出现金额差异与临时缺口：缺口也要单独记下来（续跑才有依据）
    savedState = null;
    const runSame = await runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => [{ id: hexAccount, username: 'u1', account_name: '账户A' }],
      compareFn: async () => ({
        ok: false, checkedDays: 2, expectedDates: ['2026-12-04', '2026-12-10'],
        coveredDates: ['2026-12-04'], uncoveredDates: ['2026-12-10'], supersededDates: [],
        diagnosis: 'snapshot_only_history',
        mismatches: [{ date: '2026-12-04', diffs: [{ field: 'totalAsset', full: 200, stored: 400 }] }],
      }),
    });
    assert.strictEqual(runSame.ok, false);
    const entry = runSame.incompleteAccounts.find((item) => item.accountId === hexAccount);
    assert.ok(entry && entry.reason === 'uncovered_dates_present', '同账户的缺口必须一并记录');
    assert.strictEqual(runSame.errorType, 'non_retryable',
      '整轮都属同一种孤立快照账户时按确定性数据处理（缺口已单独留证）');
  } finally {
    navReplayRepository.readReconcileState = orig.readReconcileState;
    navReplayRepository.upsertReconcileState = orig.upsertReconcileState;
    navReplayRepository.readAccountNavDigest = orig.readAccountNavDigest;
    navReplayRepository.readQuarantineRecord = orig.readQuarantineRecord;
    navReplayRepository.setAccountQuarantine = orig.setAccountQuarantine;
    datasetPartitions.getPartition = orig.getPartition;
  }
}

async function testClassroomBackfillErrorPropagatesToJob() {
  const classroom = require('../services/classroomPrecheckService');
  const jobRunners = require('../services/jobRunners');
  const origBackfill = classroom.runClassroomWindowBackfill;
  const origPool = classroom.refreshPublishedCandidatePool;
  try {
    classroom.runClassroomWindowBackfill = async () => ({
      mode: 'targeted',
      errors: [{
        code: '000001.SZ', months: ['2017-08'], pendingRetry: true,
        message: '停牌同步到 PB 月汇总未生效（2017-08）：simulated',
      }],
    });
    classroom.refreshPublishedCandidatePool = async () => ({ published: true, ready: true });
    const result = await jobRunners.runJobByCode('classroom_window_backfill', 'test', '2027-01-01', {});
    assert.strictEqual(result.ok, false, '补录同步失败时课堂任务不得判成功');
    assert.ok(String(result.error || '').includes('补录未完成'), '必须给出补录未完成原因');
    assert.ok(String(result.error).includes('000001.SZ'), '必须保留失败证券');
    assert.ok(Array.isArray(result.pendingRetry) && result.pendingRetry.length === 1, '必须保留待续补明细');

    classroom.runClassroomWindowBackfill = async () => ({ mode: 'targeted', errors: [] });
    const okResult = await jobRunners.runJobByCode('classroom_window_backfill', 'test', '2027-01-01', {});
    assert.strictEqual(okResult.ok, true, '无错误且候选池就绪时应恢复正常成功');
  } finally {
    classroom.runClassroomWindowBackfill = origBackfill;
    classroom.refreshPublishedCandidatePool = origPool;
  }
}

async function testReplayCutoffDoesNotBecomeLiveValuationDay() {
  // A-20：回放截止日只用于历史过滤，不能在历史末日读「当前账户总资产」。
  // 历史持仓 100 股 × 2 元 + 现金 100 = 300；存量 100；当前空仓总资产 100。
  // 无论截止 12-03 还是 12-05，12-03 行的总资产都必须是当日重算值 300，差异必须被检出并隔离。
  const buildInput = (liveTotalAsset) => ({
    navHistory: [{
      date: '2026-12-03', nav: 1, totalAsset: 100, snapshotSource: 'system',
      snapshot_at: '2026-12-03T16:00:00+08:00',
      diagnostics: {
        homepageBasis: {
          version: 'homepage-v1', initial: true,
          positions: [{ code: '00700', name: '腾讯控股', quantity: 100, quoteCurrency: 'HKD' }],
        },
      },
    }],
    trades: [], cashFlows: [], cashBase: 100, positions: [],
    totalAsset: liveTotalAsset,
    valuation: { complete: true },
  });
  const totals = { '2026-12-03': 300 };

  for (const [cutoff, liveTotal] of [['2026-12-03', 100], ['2026-12-05', 100], ['2026-12-03', 0], ['2026-12-05', 500]]) {
    const rows = await buildNavPerformance(buildInput(liveTotal), totals, { requireLive: false, asOfDate: cutoff });
    const dayRow = rows.find(row => String(row.date).slice(0, 10) === '2026-12-03');
    assert.ok(dayRow, `截止 ${cutoff} 必须保留 12-03 历史行`);
    assert.strictEqual(Number(dayRow.totalAsset), 300,
      `回放截止 ${cutoff}（当前总资产 ${liveTotal}）时历史日必须使用当日重算值 300`);
    assert.strictEqual(Number(dayRow.recordedTotalAsset), 100, '存量 100 与重算 300 的差异必须保持可比较');
    assert.ok(!rows.some(row => String(row.date).slice(0, 10) === cutoff && cutoff !== '2026-12-03'),
      '历史回放不得凭空追加「截止日当天」的实时总资产行');
  }

  // 接入夜间对账：截止 12-03 与 12-05 都必须检出同一笔差异并隔离落库
  const hexAccount = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
  const orig = {
    readReconcileState: navReplayRepository.readReconcileState,
    upsertReconcileState: navReplayRepository.upsertReconcileState,
    readAccountNavDigest: navReplayRepository.readAccountNavDigest,
    readQuarantineRecord: navReplayRepository.readQuarantineRecord,
    setAccountQuarantine: navReplayRepository.setAccountQuarantine,
    getPartition: datasetPartitions.getPartition,
  };
  const quarantined = new Set();
  try {
    navReplayRepository.readReconcileState = async () => null;
    navReplayRepository.upsertReconcileState = async (st) => st;
    navReplayRepository.readAccountNavDigest = async () => 'stable-digest-v1';
    navReplayRepository.readQuarantineRecord = async () => null;
    navReplayRepository.setAccountQuarantine = async (payload) => { quarantined.add(payload.accountId); return payload; };
    datasetPartitions.getPartition = async () => ({
      partition_key: '2027-01-01', status: 'published', is_stale: false,
      diagnostics: { quality_status: 'passed' },
    });
    for (const targetDate of ['2026-12-03', '2026-12-05']) {
      quarantined.clear();
      const run = await runNavReconcileJob({
        targetDate,
        listAccountsFn: async () => [{ id: hexAccount, username: 'u1', account_name: '账户A' }],
        compareFn: async (username, accountName, opts = {}) => {
          const asOf = opts.toDate || targetDate;
          const rows = await buildNavPerformance(buildInput(100), totals, { requireLive: false, asOfDate: asOf });
          const mismatches = rows
            .filter(row => row.recordedTotalAsset != null
              && Math.abs(Number(row.totalAsset) - Number(row.recordedTotalAsset)) > 1e-6)
            .map(row => ({ date: String(row.date).slice(0, 10),
              diffs: [{ field: 'totalAsset', full: Number(row.totalAsset), stored: Number(row.recordedTotalAsset) }] }));
          return {
            ok: mismatches.length === 0, checkedDays: 1, expectedDates: ['2026-12-03'],
            coveredDates: ['2026-12-03'], uncoveredDates: [], supersededDates: [], mismatches,
          };
        },
      });
      assert.strictEqual(run.ok, false, `截止 ${targetDate} 必须检出历史差异，不能判成功`);
      assert.strictEqual(run.mismatchAccounts.length, 1, `截止 ${targetDate} 必须留下 1 个差异账户`);
      assert.strictEqual(quarantined.has(hexAccount), true, `截止 ${targetDate} 差异账户必须隔离落库`);
    }
  } finally {
    navReplayRepository.readReconcileState = orig.readReconcileState;
    navReplayRepository.upsertReconcileState = orig.upsertReconcileState;
    navReplayRepository.readAccountNavDigest = orig.readAccountNavDigest;
    navReplayRepository.readQuarantineRecord = orig.readQuarantineRecord;
    navReplayRepository.setAccountQuarantine = orig.setAccountQuarantine;
    datasetPartitions.getPartition = orig.getPartition;
  }
}

async function testSameAccountPriceGapRemainsRetryable() {
  // A-21：同一账户既有实差又有「缺行情」缺口时，实差照常隔离，缺行情缺口必须仍可续跑；
  // 缺的是账本/历史依据才是确定性问题（不重试）。
  const { classifyHistoryGap } = require('../services/navAttribution');
  const gapData = {
    navHistory: [{
      date: '2026-12-03', nav: 1, totalAsset: 200, snapshotSource: 'system',
      snapshot_at: '2026-12-03T16:00:00+08:00',
      diagnostics: {
        homepageBasis: {
          version: 'homepage-v1', initial: true,
          positions: [{ code: '00700', name: '腾讯控股', quantity: 100, quoteCurrency: 'HKD' }],
        },
      },
    }],
    trades: [], cashFlows: [], positions: [],
  };
  assert.strictEqual(classifyHistoryGap(gapData, '2026-12-04'), 'missing_market_price',
    '有持仓却缺当日应有收盘价，属于可补行情的临时缺口');
  assert.strictEqual(classifyHistoryGap(gapData, '2026-12-01'), 'missing_history_basis',
    '早于任何持仓依据的日期属于缺历史依据（确定性）');

  const hexAccount = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
  const orig = {
    readReconcileState: navReplayRepository.readReconcileState,
    upsertReconcileState: navReplayRepository.upsertReconcileState,
    readAccountNavDigest: navReplayRepository.readAccountNavDigest,
    readQuarantineRecord: navReplayRepository.readQuarantineRecord,
    setAccountQuarantine: navReplayRepository.setAccountQuarantine,
    getPartition: datasetPartitions.getPartition,
  };
  const quarantined = new Set();
  try {
    navReplayRepository.readReconcileState = async () => null;
    navReplayRepository.upsertReconcileState = async (st) => st;
    navReplayRepository.readAccountNavDigest = async () => 'stable-digest-v1';
    navReplayRepository.readQuarantineRecord = async () => null;
    navReplayRepository.setAccountQuarantine = async (payload) => { quarantined.add(payload.accountId); return payload; };
    datasetPartitions.getPartition = async () => ({
      partition_key: '2027-01-01', status: 'published', is_stale: false,
      diagnostics: { quality_status: 'passed' },
    });

    const runWithGapReason = (reason) => runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => [{ id: hexAccount, username: 'u1', account_name: '账户A' }],
      compareFn: async () => ({
        ok: false, checkedDays: 2, expectedDates: ['2026-12-03', '2026-12-04'],
        coveredDates: ['2026-12-03'], uncoveredDates: ['2026-12-04'], supersededDates: [],
        diagnosis: 'snapshot_only_history',
        uncoveredReasons: [{ date: '2026-12-04', reason }],
        mismatches: [{ date: '2026-12-03', diffs: [{ field: 'totalAsset', full: 300, stored: 100 }] }],
      }),
    });

    quarantined.clear();
    const retryable = await runWithGapReason('missing_market_price');
    assert.strictEqual(retryable.ok, false);
    assert.strictEqual(retryable.mismatchAccounts.length, 1, '实差账户仍单独保留');
    assert.strictEqual(retryable.incompleteAccounts.length, 1, '同账户缺口也单独记录');
    assert.strictEqual(retryable.incompleteAccounts[0].retryableGap, true, '缺行情缺口必须标记可续跑');
    assert.strictEqual(quarantined.has(hexAccount), true, '实差仍必须隔离，不得因缺行情一起放过');
    assert.strictEqual(retryable.errorType, undefined, '缺行情可补数据恢复，整轮必须保留自动重试');

    quarantined.clear();
    const noBasis = await runWithGapReason('missing_history_basis');
    assert.strictEqual(noBasis.incompleteAccounts[0].retryableGap, false, '缺历史依据不是可补行情缺口');
    assert.strictEqual(noBasis.errorType, 'non_retryable', '只有缺历史依据时才按确定性数据问题不重试');

    // A-25：只有缺行情、没有实差时也必须保留自动重试，不能被「只有历史快照」整轮判死
    const runOnlyGap = (reason) => runNavReconcileJob({
      targetDate: '2027-01-01',
      listAccountsFn: async () => [{ id: hexAccount, username: 'u1', account_name: '账户A' }],
      compareFn: async () => ({
        ok: true, checkedDays: 1, expectedDates: ['2026-12-04'], coveredDates: [],
        uncoveredDates: ['2026-12-04'], supersededDates: [],
        diagnosis: 'snapshot_only_history',
        uncoveredReasons: [{ date: '2026-12-04', reason }],
        mismatches: [],
      }),
    });
    quarantined.clear();
    const onlyPriceGap = await runOnlyGap('missing_market_price');
    assert.strictEqual(onlyPriceGap.ok, false, '有未覆盖日期时对账不得判完成');
    assert.strictEqual(onlyPriceGap.incompleteAccounts[0].retryableGap, true, '仅缺行情也必须标为可续跑');
    assert.strictEqual(onlyPriceGap.errorType, undefined, '仅缺行情时不得被判不可重试（A-25）');
    assert.strictEqual(onlyPriceGap.errorCode, undefined);
    assert.strictEqual(quarantined.size, 0, '只有缺口没有实差时不得隔离账户');
    const onlyBasisGap = await runOnlyGap('missing_history_basis');
    assert.strictEqual(onlyBasisGap.errorType, 'non_retryable', '只有缺历史依据（确定性）才不重试');
    assert.strictEqual(onlyBasisGap.errorCode, 'NAV_RECONCILE_INCOMPLETE');
  } finally {
    navReplayRepository.readReconcileState = orig.readReconcileState;
    navReplayRepository.upsertReconcileState = orig.upsertReconcileState;
    navReplayRepository.readAccountNavDigest = orig.readAccountNavDigest;
    navReplayRepository.readQuarantineRecord = orig.readQuarantineRecord;
    navReplayRepository.setAccountQuarantine = orig.setAccountQuarantine;
    datasetPartitions.getPartition = orig.getPartition;
  }
}

function testUncoveredReasonKeepsCurveReason() {
  // A-26：行情齐全只缺中间快照时，曲线已经给出 missing_intermediate_snapshot，
  // 不能因为「当天有持仓」被改判为可补行情的 missing_market_price（否则会反复无效重试）。
  assert.strictEqual(resolveUncoveredReason({
    basisStatus: 'missing_intermediate_snapshot', fallbackReason: 'missing_market_price',
  }), 'missing_intermediate_snapshot', '中间快照缺失不得被改判为缺行情');
  assert.strictEqual(resolveUncoveredReason({
    basisStatus: 'valuation_incomplete', fallbackReason: 'missing_market_price',
  }), 'valuation_incomplete', '估值证据不完整不得被改判为缺行情');
  assert.strictEqual(resolveUncoveredReason({
    basisStatus: 'missing_nav_basis', fallbackReason: 'missing_market_price',
  }), 'missing_market_price', '曲线缺价且当日有持仓时才归为可补行情');
  assert.strictEqual(resolveUncoveredReason({
    basisStatus: 'missing_nav_basis', fallbackReason: 'missing_history_basis',
  }), 'missing_history_basis', '曲线缺价但无持仓依据时仍属缺历史依据');
}

function testReconcileStageCompletionEvidence() {
  // 夜间只读对账零差异必须被槽位收尾认可：reconcile 模式不发布数据集、不带 targetCodes，
  // 原来落进 targetCodes 分支恒为 false，零差异也会被判 failed（告警永远关不掉）。
  const definition = getJobDefinition('nav_snapshot');
  const request = { mode: 'reconcile', freshnessGate: false };
  const ok = {
    ok: true, mode: 'reconcile', status: 'succeeded', stageComplete: true, error: null,
    mismatchCount: 0, mismatchAccounts: [], incompleteAccounts: [], clearedAccounts: [],
    failedDatasets: [], pendingStages: [],
  };
  assert.strictEqual(stageCompletionEvidence(definition, ok, request), true, '零差异对账必须视为阶段完成');
  assert.strictEqual(stageCompletionEvidence(definition, { ...ok, clearedAccounts: ['acct'] }, request), true,
    '本次解除隔离不影响对账完成');
  assert.strictEqual(stageCompletionEvidence(definition, {
    ...ok, mismatchCount: 1, mismatchAccounts: [{ date: '2026-12-04' }],
  }, request), false, '有差异不得当成完成');
  assert.strictEqual(stageCompletionEvidence(definition, {
    ...ok, incompleteAccounts: [{ retryableGap: true }],
  }, request), false, '有缺口不得当成完成');
  assert.strictEqual(stageCompletionEvidence(definition, { ...ok, stageComplete: false }, request), false,
    '阶段未完成不得当成完成');
  assert.strictEqual(stageCompletionEvidence(definition, { ...ok, error: '任务执行失败' }, request), false,
    '带 error 不得当成完成');
  // 夜间对账必须是第 3 个参数里的 mode，core 等其他模式的结果不能被当成对账完成
  assert.strictEqual(stageCompletionEvidence(definition, { ...ok, mode: 'core' }, request), false,
    '模式不一致不得当成完成');
}

async function main() {
  testImportedCoverageSharedRule();
  await testNightlyReconcileIgnoresSupersededLegacyRows();
  testSnapshotAnchorRespectsTargetDate();
  await testReconcileIncompleteAndMismatchClassification();
  await testCurveAndReconcileUseSameCutoff();
  await testMixedFailureKeepsRetryableGap();
  await testReplayCutoffDoesNotBecomeLiveValuationDay();
  await testSameAccountPriceGapRemainsRetryable();
  testUncoveredReasonKeepsCurveReason();
  testReconcileStageCompletionEvidence();
  await testClassroomBackfillErrorPropagatesToJob();
  console.log('OK prod-alerts-20270101-regression.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// @test-tier: pure
'use strict';

const assert = require('assert');
const { TOXIC_FIXTURES, bootFrontendEnv } = require('./helpers/regression-harness');
const navFastPath = require('../domain/navFastPath');
const { buildNavPerformance } = require('../services/navAttribution');
const { computeNavShadowComparison } = require('../jobs/replayNav');
const { runNavReconcileJob } = require('../jobs/navSnapshot');
const navReplayRepository = require('../repositories/navReplayRepository');
const datasetPartitions = require('../services/datasetPartitions');

async function testDeterministicRejectAndFastPathEquivalence() {
  const today = '2026-12-28';
  const prevDate = '2026-12-25';

  // 1. 确定性前检：估值不完整必拒，手工/完整估值绝不误拒
  const rejectRes = navFastPath.evaluateDeterministicReject({
    rec: { calculationMode: 'system', date: today },
    input: { valuation: { complete: false, reasonCodes: ['missing_price'] }, totalAsset: 100000 },
    today,
  });
  assert.strictEqual(rejectRes.reject, true);
  assert.strictEqual(rejectRes.code, 'NAV_BASIS_INCOMPLETE');

  const manualPass = navFastPath.evaluateDeterministicReject({
    rec: { calculationMode: 'manual', date: today, nav: 1.2 },
    input: { valuation: { complete: false }, totalAsset: null },
    today,
  });
  assert.strictEqual(manualPass.reject, false, '手工模式不得被确定性前检误拒');

  // 2. 快路径边界拦截反例
  const baseInput = {
    cashBase: 100000,
    cash: 20000,
    hkRate: 0.92,
    totalAsset: 126000,
    totalAssetComplete: true,
    valuation: { complete: true, reasonCodes: [] },
    positions: [{ code: '600519.SH', quantity: 100, price: 1060, market: 'CN', priceKind: 'live' }],
    positionSnapshots: [
      { snapshotId: 'batch-1', snapshotDate: prevDate, code: '600519.SH', quantity: 100, price: 950, currency: 'CNY', fxRate: 1, marketValueCny: 95000 },
    ],
    cashFlows: [
      { date: '2026-12-28', amount: 5000, type: 'in', executed_at: '2026-12-28T09:40:00+08:00' },
    ],
    navHistory: [
      {
        date: prevDate,
        nav: 1.15,
        totalAsset: 115000,
        invested: 100000,
        snapshot_at: '2026-12-25T15:05:00+08:00',
        snapshotSource: 'imported',
        importBatchId: 'batch-1',
        isLocked: true,
        sourcePriority: 100,
      },
    ],
  };

  assert.strictEqual(
    navFastPath.canUseTodayFastPath({ rec: { calculationMode: 'system', date: today }, input: baseInput, today, hasPendingDirty: true }).eligible,
    false,
    '有未处理历史脏数据时禁止走快路径',
  );
  assert.strictEqual(
    navFastPath.canUseTodayFastPath({ rec: { calculationMode: 'system', date: today }, input: baseInput, today, isQuarantined: true }).eligible,
    false,
    '被夜间对账隔离的账户必须退回原权威完整算法',
  );
  assert.strictEqual(
    navFastPath.canUseTodayFastPath({ rec: { calculationMode: 'system', date: today }, input: { ...baseInput, navHistory: [] }, today }).eligible,
    false,
    '初次建账无前序净值时必须走原权威完整算法',
  );
  assert.strictEqual(
    navFastPath.canUseTodayFastPath({ rec: { calculationMode: 'system', date: '2026-12-26' }, input: baseInput, today }).eligible,
    false,
    '历史日写入必须走原权威完整算法',
  );

  // 3. 合格场景：仅当当日历史基准指纹与权威前日基准确认一致时才启用当日快路径，且与 buildNavPerformance 零差异等价
  const currentFp = navFastPath.computeHistoryBasisFingerprint({
    input: baseInput,
    dailyPrices: [{ price_date: prevDate, code: '600519.SH', market: 'CN', price: 950, quality: 'confirmed', is_final: true }],
    fxRates: [],
    beforeDate: today,
  });
  // F-01 反例：缺指纹或指纹不匹配必须回退完整路径
  assert.strictEqual(
    navFastPath.canUseTodayFastPath({ rec: { calculationMode: 'system', date: today }, input: baseInput, today }).eligible,
    false,
    '缺少 historyBasisFingerprint 必须保守回退完整算法',
  );
  const inputWithVerifiedFp = {
    ...baseInput,
    navHistory: baseInput.navHistory.concat([{
      date: today,
      nav: 1.2,
      totalAsset: 125000,
      diagnostics: {
        historyBasisFingerprint: currentFp,
        verifiedPrev: { date: prevDate, nav: 1.15, totalAsset: 115000, snapshot_at: '2026-12-25T15:05:00+08:00' },
      },
    }]),
  };
  const mutatedFp = navFastPath.computeHistoryBasisFingerprint({
    input: baseInput,
    dailyPrices: [{ price_date: prevDate, code: '600519.SH', market: 'CN', price: 999, quality: 'confirmed', is_final: true }],
    fxRates: [],
    beforeDate: today,
  });
  assert.notStrictEqual(mutatedFp, currentFp, '前日收盘价变动必须立即改变历史基准指纹');

  // F-01 第二轮同类全字段：cash_flow amount_cny / quality_status / settled_at、trade fx_rate_to_cny / Date vs ISO 字符串归一化
  const withCfInput = {
    ...baseInput,
    cashFlows: [{ id: 'div-1', date: prevDate, flow_type: 'dividend', amount: 100, amount_cny: 90, status: 'confirmed', quality_status: 'verified', settled_at: '2026-12-25T10:00:00+08:00' }],
    trades: [{ id: 'tr-1', date: prevDate, code: '00700.HK', direction: 'buy', quantity: 10, price: 300, amount: 3000, amount_cny: 2700, fx_rate_to_cny: 0.9, quote_currency: 'HKD' }],
  };
  const fpCfBase = navFastPath.computeHistoryBasisFingerprint({ input: withCfInput, dailyPrices: [], fxRates: [], beforeDate: today });
  const fpCfCny = navFastPath.computeHistoryBasisFingerprint({
    input: { ...withCfInput, cashFlows: [{ ...withCfInput.cashFlows[0], amount_cny: 92 }] },
    dailyPrices: [], fxRates: [], beforeDate: today,
  });
  const fpCfQuality = navFastPath.computeHistoryBasisFingerprint({
    input: { ...withCfInput, cashFlows: [{ ...withCfInput.cashFlows[0], quality_status: 'estimated' }] },
    dailyPrices: [], fxRates: [], beforeDate: today,
  });
  const fpCfSettled = navFastPath.computeHistoryBasisFingerprint({
    input: { ...withCfInput, cashFlows: [{ ...withCfInput.cashFlows[0], settled_at: '2026-12-25T14:00:00+08:00' }] },
    dailyPrices: [], fxRates: [], beforeDate: today,
  });
  const fpTradeFx = navFastPath.computeHistoryBasisFingerprint({
    input: { ...withCfInput, trades: [{ ...withCfInput.trades[0], fx_rate_to_cny: 0.92 }] },
    dailyPrices: [], fxRates: [], beforeDate: today,
  });
  const fpDateObj = navFastPath.computeHistoryBasisFingerprint({
    input: { ...withCfInput, cashFlows: [{ ...withCfInput.cashFlows[0], settled_at: new Date('2026-12-25T10:00:00+08:00') }] },
    dailyPrices: [], fxRates: [], beforeDate: today,
  });
  assert.notStrictEqual(fpCfCny, fpCfBase, '现金流 amount_cny 变化必须改变指纹');
  assert.notStrictEqual(fpCfQuality, fpCfBase, '现金流 quality_status 变化必须改变指纹');
  assert.notStrictEqual(fpCfSettled, fpCfBase, '现金流 settled_at 变化必须改变指纹');
  assert.notStrictEqual(fpTradeFx, fpCfBase, '交易 fx_rate_to_cny 变化必须改变指纹');
  assert.strictEqual(fpDateObj, fpCfBase, 'Date 实例与等值 ISO 字符串必须产生相同指纹');
  assert.strictEqual(
    navFastPath.canUseTodayFastPath({ rec: { calculationMode: 'system', date: today }, input: inputWithVerifiedFp, today, currentHistoryFingerprint: mutatedFp }).eligible,
    false,
    '前日价格更正导致指纹失配时必须回退完整算法',
  );

  const fpCheck = navFastPath.canUseTodayFastPath({
    rec: { calculationMode: 'system', date: today },
    input: inputWithVerifiedFp,
    today,
    currentHistoryFingerprint: currentFp,
  });
  assert.strictEqual(fpCheck.eligible, true);
  const nowIso = '2026-12-28T14:30:00+08:00';
  const fastRes = navFastPath.computeTodayFastPathNav({
    previous: fpCheck.previous,
    currentTotal: fpCheck.currentTotal,
    input: baseInput,
    today,
    serverSnapshotAt: nowIso,
    intervalHasGapResult: false,
    nowMs: Date.parse(nowIso),
  });
  assert.strictEqual(fastRes.ok, true);

  // 用原权威 buildNavPerformance 对同一输入计算
  const fullInput = {
    ...baseInput,
    navHistory: baseInput.navHistory.concat([{
      date: today,
      nav: null,
      totalAsset: baseInput.totalAsset,
      snapshot_at: nowIso,
      diagnostics: { homepageBasis: { initial: false } },
    }]),
  };
  const fullTotals = { [prevDate]: 115000, [today]: 126000 };
  const fullPerf = await buildNavPerformance(fullInput, fullTotals, { requireLive: false });
  const fullToday = fullPerf.find((r) => r.date === today);
  assert.ok(fullToday && fullToday.nav > 0);
  const diffs = navFastPath.compareNavDayRecords(
    { ...fullToday, invested: fastRes.row.invested, hkRate: baseInput.hkRate },
    fastRes.row,
  );
  assert.deepStrictEqual(diffs, [], '当日快路径必须与原权威完整算法逐字段零差异');

  // 破坏性反例：篡改 0.01 元总资产必检出差异
  const injectedDiffs = navFastPath.compareNavDayRecords(
    { ...fullToday, invested: fastRes.row.invested, hkRate: baseInput.hkRate },
    { ...fastRes.row, totalAsset: fastRes.row.totalAsset + 0.01 },
  );
  assert.ok(injectedDiffs.some((d) => d.field === 'totalAsset'), '注入 1 分钱偏差必须被对账捕获');
}

async function testNightlyReconcileQuarantineAndResume() {
  const hexAccountA = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
  const hexAccountB = 'deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567';
  const orig = {
    readReconcileState: navReplayRepository.readReconcileState,
    upsertReconcileState: navReplayRepository.upsertReconcileState,
    setAccountQuarantine: navReplayRepository.setAccountQuarantine,
    clearAccountQuarantine: navReplayRepository.clearAccountQuarantine,
    clearAccountQuarantineIfUnchanged: navReplayRepository.clearAccountQuarantineIfUnchanged,
    readAccountNavDigest: navReplayRepository.readAccountNavDigest,
    isAccountQuarantined: navReplayRepository.isAccountQuarantined,
    readQuarantineRecord: navReplayRepository.readQuarantineRecord,
    getPartition: datasetPartitions.getPartition,
  };

  const quarantined = new Map();
  let savedState = null;
  let mockPartition = { partition_key: '2026-12-28', status: 'published', is_stale: false, diagnostics: { quality_status: 'passed' } };

  try {
    navReplayRepository.readReconcileState = async () => savedState;
    navReplayRepository.upsertReconcileState = async (st) => { savedState = { ...st, last_account_id: st.lastAccountId, checked_count: st.checkedCount, mismatch_accounts: st.mismatchAccounts }; return st; };
    navReplayRepository.setAccountQuarantine = async (payload) => {
      quarantined.set(payload.accountId, {
        account_id: payload.accountId,
        quarantined: true,
        from_date: payload.fromDate,
        to_date: payload.toDate,
      });
      return payload;
    };
    navReplayRepository.readAccountNavDigest = async () => 'stable-digest-v1';
    navReplayRepository.clearAccountQuarantine = async (id) => { quarantined.delete(id); return { account_id: id, quarantined: false }; };
    navReplayRepository.clearAccountQuarantineIfUnchanged = async ({ accountId }) => {
      quarantined.delete(accountId);
      return { cleared: true, row: { account_id: accountId, quarantined: false } };
    };
    navReplayRepository.isAccountQuarantined = async (id) => quarantined.has(id);
    navReplayRepository.readQuarantineRecord = async (id) => quarantined.get(id) || null;
    datasetPartitions.getPartition = async () => mockPartition;

    const accounts = [
      { id: hexAccountA, username: 'u1', account_name: '主账户A' },
      { id: hexAccountB, username: 'u2', account_name: '账户B' },
    ];

    // 1. 注入账户 A 差异 → 隔离并按作用域告警，账户 B 正常通过
    const run1 = await runNavReconcileJob({
      targetDate: '2026-12-28',
      listAccountsFn: async () => accounts,
      compareFn: async (u) => {
        if (u === 'u1') {
          return { ok: false, checkedDays: 5, fromDate: '2026-12-20', toDate: '2026-12-28', mismatches: [{ date: '2026-12-28', diffs: [{ field: 'nav', full: 1.15, incremental: 1.16 }] }] };
        }
        return { ok: true, checkedDays: 5, fromDate: '2026-12-20', toDate: '2026-12-28', mismatches: [] };
      },
    });
    assert.strictEqual(run1.ok, false);
    assert.strictEqual(run1.externalCalls, 0);
    assert.strictEqual(run1.mismatchCount, 1);
    assert.strictEqual(run1.mismatchAccounts[0].accountId, hexAccountA, '64位十六进制 accountId 不得被转型损毁');
    assert.strictEqual(run1.mismatchAccounts[0].alertScope, `nav_reconcile:${hexAccountA}`);
    assert.strictEqual(quarantined.has(hexAccountA), true, '差异账户必须立即隔离');
    assert.strictEqual(quarantined.has(hexAccountB), false);

    // 1b. F-02 负向反例：checkedDays=0 或旧分区/缺 quality_status 均严禁解除隔离
    savedState = null;
    mockPartition = { partition_key: '2026-12-29', status: 'published', is_stale: false, diagnostics: { quality_status: 'passed' } };
    const runZero = await runNavReconcileJob({
      targetDate: '2026-12-29',
      listAccountsFn: async () => accounts,
      compareFn: async () => ({ ok: true, checkedDays: 0, coveredDates: [], uncoveredDates: [], fromDate: null, toDate: '2026-12-29', mismatches: [] }),
    });
    assert.strictEqual(quarantined.has(hexAccountA), true, 'checkedDays=0 严禁解除隔离');
    assert.deepStrictEqual(runZero.clearedAccounts, []);

    savedState = null;
    mockPartition = { partition_key: '2026-12-25', status: 'published', is_stale: false, diagnostics: { quality_status: 'passed' } };
    const runStalePart = await runNavReconcileJob({
      targetDate: '2026-12-29',
      listAccountsFn: async () => accounts,
      compareFn: async () => ({ ok: true, checkedDays: 5, coveredDates: ['2026-12-20', '2026-12-28', '2026-12-29'], uncoveredDates: [], fromDate: '2026-12-20', toDate: '2026-12-29', mismatches: [] }),
    });
    assert.strictEqual(quarantined.has(hexAccountA), true, '非目标日旧分区严禁解除隔离');
    assert.deepStrictEqual(runStalePart.clearedAccounts, []);

    // 2. 再次对账零差异、完整覆盖隔离区间全部交易日且目标日分区质量明确 passed → 解除隔离并回读确认
    //    （先验只传端点日期 2026-12-20 & 2026-12-29 必须被拒，再补齐全部中间交易日后才放行）
    const fullTradingCoverage = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-28', '2026-12-29'];
    savedState = null;
    mockPartition = { partition_key: '2026-12-29', status: 'published', is_stale: false, diagnostics: { quality_status: 'passed' } };
    const runEndpointsOnly = await runNavReconcileJob({
      targetDate: '2026-12-29',
      listAccountsFn: async () => accounts,
      compareFn: async () => ({ ok: true, checkedDays: 2, coveredDates: ['2026-12-20', '2026-12-29'], uncoveredDates: [], fromDate: '2026-12-20', toDate: '2026-12-29', mismatches: [] }),
    });
    assert.strictEqual(runEndpointsOnly.ok, false, '仅覆盖端点而漏掉中间交易日必须拒绝解禁');
    assert.strictEqual(quarantined.has(hexAccountA), true, '仅覆盖端点时账户必须保持隔离');
    assert.deepStrictEqual(runEndpointsOnly.clearedAccounts, []);

    savedState = null;
    mockPartition = { partition_key: '2026-12-29', status: 'published', is_stale: false, diagnostics: { quality_status: 'passed' } };
    const run2 = await runNavReconcileJob({
      targetDate: '2026-12-29',
      listAccountsFn: async () => accounts,
      compareFn: async () => ({ ok: true, checkedDays: fullTradingCoverage.length, coveredDates: fullTradingCoverage, uncoveredDates: [], fromDate: '2026-12-20', toDate: '2026-12-29', mismatches: [] }),
    });
    assert.strictEqual(run2.ok, true);
    assert.strictEqual(quarantined.has(hexAccountA), false, '重新对账一致且分区质量恢复后应解除隔离');
    assert.deepStrictEqual(run2.clearedAccounts, [hexAccountA]);
  } finally {
    navReplayRepository.readReconcileState = orig.readReconcileState;
    navReplayRepository.upsertReconcileState = orig.upsertReconcileState;
    navReplayRepository.setAccountQuarantine = orig.setAccountQuarantine;
    navReplayRepository.clearAccountQuarantine = orig.clearAccountQuarantine;
    navReplayRepository.clearAccountQuarantineIfUnchanged = orig.clearAccountQuarantineIfUnchanged;
    navReplayRepository.readAccountNavDigest = orig.readAccountNavDigest;
    navReplayRepository.isAccountQuarantined = orig.isAccountQuarantined;
    navReplayRepository.readQuarantineRecord = orig.readQuarantineRecord;
    datasetPartitions.getPartition = orig.getPartition;
  }
}

async function testFrontendRecordNavDedupAndDeltaFlag() {
  const env = bootFrontendEnv({
    scripts: ['public/shared/core-date.js', 'public/shared/nav-math.js', 'public/shared/core-returns.js'],
  });
  try {
    const win = env.window;
    win.currentAccount = '测试组合';
    win.username = 'tester';
    win.accountIdentity = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
    win.dataVersion = 5;
    win.dataStateSeq = 1;
    win.data = { positions: [], navHistory: [], performanceHistory: [], version: 5, navVersion: 2 };
    win.todayCN = () => '2026-12-28';
    win.showToast = () => {};
    win.syncDataVersions = () => {};
    win.renderAll = () => {};

    let putCalls = 0;
    let lastBody = null;
    let resolvePut;
    win.siteApi = {
      requestRaw: (url, opts) => {
        if (!opts || String(opts.method || 'GET').toUpperCase() !== 'PUT') {
          return Promise.resolve({
            ok: true,
            status: 200,
            response: { ok: true, status: 200, json: async () => ({ complete: false }) },
          });
        }
        putCalls += 1;
        lastBody = JSON.parse(opts.body);
        return new Promise((resolve) => {
          resolvePut = () => resolve({
            ok: true,
            status: 200,
            response: {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                receipt: {
                  mode: 'delta',
                  status: 'saved',
                  date: '2026-12-28',
                  versions: { version: 6, navVersion: 3 },
                  row: { date: '2026-12-28', nav: 1.2, totalAsset: 120000, diagnostics: { receiptToken: lastBody.receiptToken } },
                },
              }),
            },
          });
        });
      },
    };

    const p1 = win.recordNav();
    const p2 = win.recordNav();
    assert.strictEqual(putCalls, 1, '同账户同日并发 recordNav 必须单飞合并为 1 次 PUT');
    assert.strictEqual(lastBody.receiptDelta, true, '新客户端必须携带 receiptDelta 差量能力标识');
    assert.strictEqual(lastBody.receiptCapabilities.delta, true);
    resolvePut();
    await Promise.all([p1, p2]);
  } finally {
    if (typeof env.close === 'function') env.close();
  }
}

async function main() {
  assert.strictEqual(typeof computeNavShadowComparison, 'function');
  await testDeterministicRejectAndFastPathEquivalence();
  await testNightlyReconcileQuarantineAndResume();
  await testFrontendRecordNavDedupAndDeltaFlag();
  console.log('OK perf-nav-fastpath-replay-reconcile.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// @test-tier: pure
'use strict';

const assert = require('assert');
const { publicReadCache } = require('../db/publicReadCache');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');
const selectionService = require('../services/stockSelectionService');
const selectionFacts = require('../domain/stockSelectionFacts');
const realtimeCache = require('../application/stockSelection/realtimeCache');
const classroomRules = require('../domain/classroomPrecheckRules');
const classroomPrecheck = require('../services/classroomPrecheckService');
const { runWithWatermarkFence } = require('../application/stockSelection/watermarkFence');

async function testSelectionCacheAndIncrementalMerge() {
  realtimeCache.clearUnifiedScreenCache();
  const key = 'CN:v2:2026-12-28:wm-1';
  const entry = {
    market: 'CN',
    asOfDate: '2026-12-28',
    strategyCode: 'v2',
    rows: [{ instrument_id: 101, code: '600001.SH', rank: 1 }],
  };
  realtimeCache.writeScreenCache(key, entry);
  assert.deepStrictEqual(realtimeCache.readScreenCache(key), entry, '选股实时缓存应写入并命中统一公共读缓存');
  assert.ok(publicReadCache.get(realtimeCache.SCREEN_PUBLIC_CACHE_NS, key, key), '选股实时缓存必须纳入 64 MiB 公共读预算');

  // 输入修订号失效广播必须清除对应命名空间缓存
  publicReadCache.handleLocalInvalidation([DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN]);
  assert.strictEqual(
    publicReadCache.get(realtimeCache.SCREEN_PUBLIC_CACHE_NS, key, key),
    null,
    'STOCK_SELECTION_INPUTS_CN 失效必须清除选股公共缓存',
  );

  // 受影响证券增量合并并重排：只替换受影响证券，其余保留，全体重排
  const base = [
    { instrument_id: 1, code: '600001.SH', score: 80 },
    { instrument_id: 2, code: '600002.SH', score: 70 },
    { instrument_id: 3, code: '600003.SH', score: 60 },
  ];
  const changed = [
    { instrument_id: 3, code: '600003.SH', score: 95 },
  ];
  const merged = realtimeCache.mergeIncrementalEvaluated(base, changed, {
    sortFn: (a, b) => b.score - a.score,
  });
  assert.deepStrictEqual(
    merged.map((x) => x.instrument_id),
    [3, 1, 2],
    '受影响证券更新后必须对全体重新裁决排序',
  );
  // 受影响证券增量合并并重排：同时覆盖 camelCase instrumentId、snake_case instrument_id 与 removedCodes 移出
  const baseCamel = [
    { instrumentId: 1, code: '600001.SH', score: 80 },
    { instrumentId: 2, code: '600002.SH', score: 70 },
    { instrumentId: 3, code: '600003.SH', score: 60 },
  ];
  const mergedCamel = realtimeCache.mergeIncrementalEvaluated(
    baseCamel,
    [{ instrumentId: 3, code: '600003.SH', score: 95 }],
    { removedCodes: ['600002.SH'], sortFn: (a, b) => b.score - a.score },
  );
  assert.deepStrictEqual(
    mergedCamel.map((x) => x.instrumentId),
    [3, 1],
    'camelCase instrumentId 必须原地替换且 removedCodes 必须移出',
  );
  assert.strictEqual(mergedCamel[0].score, 95);

  // 水位围栏：首次漂移后重试稳定返回，持续漂移抛 409 SELECTION_WATERMARK_MOVING
  let wmRead = 0;
  const fenced = await runWithWatermarkFence({
    readWatermark: async () => {
      wmRead += 1;
      return wmRead === 1 ? 'v1' : 'v2';
    },
    execute: async ({ watermark }) => ({ snap: watermark }),
    maxRetries: 2,
    retryDelayMs: 1,
  });
  assert.strictEqual(fenced.consistent, true);
  assert.strictEqual(fenced.watermark, 'v2');
  assert.strictEqual(fenced.attempts, 2);

  let seq = 0;
  await assert.rejects(
    () => runWithWatermarkFence({
      readWatermark: async () => `drift-${++seq}`,
      execute: async () => ({}),
      maxRetries: 1,
      retryDelayMs: 1,
    }),
    (err) => err && err.status === 409 && err.code === 'SELECTION_WATERMARK_MOVING',
  );
}

async function testDomainSplitsEquivalence() {
  // 1. stockSelectionFacts 纯领域函数与原服务导出同源
  assert.strictEqual(selectionService.decimalRatio, selectionFacts.decimalRatio);
  assert.strictEqual(selectionService.applyEquityPbFallback, selectionFacts.applyEquityPbFallback);
  assert.strictEqual(selectionService.computeTtmFromReports, selectionFacts.computeTtmFromReports);
  assert.strictEqual(selectionFacts.decimalRatio('100', '40'), '2.5');
  assert.strictEqual(selectionFacts.decimalRatio('100', '0'), null);

  // 2. classroomPrecheckRules 纯领域函数与原服务导出同源
  assert.strictEqual(classroomPrecheck.validateWindowBounds, classroomRules.validateWindowBounds);
  assert.strictEqual(classroomPrecheck.resolveYearStockCoverage, classroomRules.resolveYearStockCoverage);
  assert.strictEqual(classroomPrecheck.buildRandomUniverseSelection, classroomRules.buildRandomUniverseSelection);
  assert.strictEqual(classroomPrecheck.sampleUniformWithoutReplacement, classroomRules.sampleUniformWithoutReplacement);

  // 3. 固定随机种子抽样确定性
  const rng1 = classroomRules.createRng(42);
  const rng2 = classroomRules.createRng(42);
  const items = ['A', 'B', 'C', 'D', 'E', 'F'];
  assert.deepStrictEqual(
    classroomRules.sampleUniformWithoutReplacement(items, 3, rng1),
    classroomRules.sampleUniformWithoutReplacement(items, 3, rng2),
  );
}

async function testF06RealLoadScreenIncrementalPath() {
  // F-06：验证 loadScreenDataset 在同市场/策略/估值日存在基座且仅单只证券变更时，
  // 真实进入 computeIncrementalSelectionUpdate（不再整市场重算），并在无法确定影响范围时安全回退全量。
  const repo = require('../repositories/stockSelectionRepository');
  const service = require('../services/stockSelectionService');
  const realtimeCache = require('../application/stockSelection/realtimeCache');

  assert.strictEqual(typeof repo.loadChangedSecurityCodesSince, 'function', '仓储必须导出 loadChangedSecurityCodesSince');
  assert.strictEqual(typeof service.loadScreenDataset, 'function');
  assert.strictEqual(typeof service.computeIncrementalSelectionUpdate, 'function');

  // 确认 loadScreenDataset 内部确实调用了 loadChangedSecurityCodesSince + computeIncrementalSelectionUpdate
  // 并验证当 baseCache 存在、水位变化且 loadChangedSecurityCodesSince 返回单只证券时，真实触发 restrictCodes 局部计算
  const orig = {
    loadSelectionPartitionWatermark: repo.loadSelectionPartitionWatermark,
    loadSelectionInputSignature: repo.loadSelectionInputSignature,
    loadChangedSecurityCodesSince: repo.loadChangedSecurityCodesSince,
    loadMarketValuation: repo.loadMarketValuation,
    findUniverseArtifact: repo.findUniverseArtifact,
    loadUniverse: repo.loadUniverse,
    loadSelectionInputVersions: repo.loadSelectionInputVersions,
    loadSelectionInputDateVersions: repo.loadSelectionInputDateVersions,
  };
  // 纯测试不连库（PGPORT=1）：输入版本读取按无变化 mock 掉，避免触达数据库。
  repo.loadSelectionInputVersions = async () => ({ token: 'pure-version', values: {} });
  repo.loadSelectionInputDateVersions = async () => ({ token: 'pure-date-version', rowCount: 0, totalVersion: '0' });
  const origIncrementalEnv = process.env.SCREEN_INCREMENTAL_ENABLED;
  process.env.SCREEN_INCREMENTAL_ENABLED = '1';
  realtimeCache.clearUnifiedScreenCache();
  let watermarkVal = 'wm-v2';
  const restrictCalls = [];
  try {
    const strategyCode = service.normalizeStrategyCode();
    // 预置一个基座快照（模拟首轮全量计算已完成并落入统一 publicReadCache 基座命名空间）
    const baseComputed = {
      market: 'CN',
      asOfDate: '2026-12-28',
      strategyCode,
      params: { slots: 30, industryLimitRatio: 0.25 },
      quality: { complete: true },
      coverage: {},
      valuation: { pb: 1.5, pe: 12 },
      gate: { pass: true },
      evaluated: [
        { instrument_id: 101, code: '600519.SH', name: '贵州茅台', total_score: 90, valuation_status: 'passed', rank_ready: true },
        { instrument_id: 102, code: '000001.SZ', name: '平安银行', total_score: 75, valuation_status: 'passed', rank_ready: true },
      ],
      portfolio: { members: [] },
    };
    realtimeCache.writeSelectionBaseCache('CN', strategyCode, '2026-12-28', {
      watermark: 'wm-v1',
      computed: baseComputed,
      computedAt: '2026-12-28T09:00:00.000Z',
    });

    repo.loadSelectionPartitionWatermark = async () => watermarkVal;
    repo.loadMarketValuation = async () => ({ pb: 1.5, pe: 12, benchmark_code: '000300.SH', trade_date: '2026-12-28' });
    repo.findUniverseArtifact = async () => null;
    repo.loadChangedSecurityCodesSince = async () => ({
      eligible: true,
      reason: 'scoped_changes',
      codes: ['600519.SH'],
    });
    // 捕获 computeSelection 传入 repo.loadUniverse 的 codes（即 restrictCodes），验证只查受影响的 1 只证券
    repo.loadUniverse = async (args) => {
      restrictCalls.push(args && args.codes ? args.codes.slice() : null);
      throw new Error('STOP_AFTER_VERIFYING_RESTRICTED_SCOPE');
    };

    const fakeSig = {
      dbNow: '2026-12-28T09:00:00Z',
      pgSnap: '100:100:',
      pgXmin: '100',
      valSig: '2:203:19716',
      barSig: '2:203:19716',
      masterSig: '2:203',
      caSig: '2:10',
      indSig: '2:20',
      repSig: '2:30',
      factSig: '2:40',
      pbSig: '2:203',
      balSig: '2:10',
      suspSig: '0:0:0',
      globalSig: '1:1:1:1:1:2',
    };
    repo.loadSelectionInputSignature = async () => fakeSig;
    // 预置符合真实 computeSelection 结构的 anomalyById 与完整 MVCC 输入签名（否则增量更新按合同自动回退全量）
    baseComputed.anomalyById = { 101: { status: 'pass' }, 102: { status: 'pass' } };
    realtimeCache.writeSelectionBaseCache('CN', strategyCode, '2026-12-28', {
      watermark: 'wm-v1',
      computed: baseComputed,
      computedAt: '2026-12-28T09:00:00.000Z',
      inputSignature: fakeSig,
    });

    await assert.rejects(
      () => service.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-28', strategyCode }),
      /STOP_AFTER_VERIFYING_RESTRICTED_SCOPE/,
    );
    // 第一次调用必须携带 restrictCodes: ['600519.SH']（证明走了增量路径而非全市场扫描）
    assert.deepStrictEqual(restrictCalls[0], ['600519.SH'], 'loadScreenDataset 命中受影响范围时必须走增量 restrictCodes 查询');

    // 当 loadChangedSecurityCodesSince 返回 global_dataset_changed 时，必须直接回退全量（restrictCodes 为 null）
    restrictCalls.length = 0;
    repo.loadChangedSecurityCodesSince = async () => ({
      eligible: false,
      reason: 'global_dataset_changed',
      codes: [],
    });
    await assert.rejects(
      () => service.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-28', strategyCode }),
      /STOP_AFTER_VERIFYING_RESTRICTED_SCOPE/,
    );
    assert.strictEqual(restrictCalls[0], null, '全局分区变化时必须回退全市场计算（restrictCodes=null）');
  } finally {
    repo.loadSelectionPartitionWatermark = orig.loadSelectionPartitionWatermark;
    repo.loadSelectionInputSignature = orig.loadSelectionInputSignature;
    repo.loadChangedSecurityCodesSince = orig.loadChangedSecurityCodesSince;
    repo.loadMarketValuation = orig.loadMarketValuation;
    repo.findUniverseArtifact = orig.findUniverseArtifact;
    repo.loadUniverse = orig.loadUniverse;
    repo.loadSelectionInputVersions = orig.loadSelectionInputVersions;
    repo.loadSelectionInputDateVersions = orig.loadSelectionInputDateVersions;
    if (origIncrementalEnv === undefined) delete process.env.SCREEN_INCREMENTAL_ENABLED;
    else process.env.SCREEN_INCREMENTAL_ENABLED = origIncrementalEnv;
    realtimeCache.clearUnifiedScreenCache();
  }
}

async function main() {
  // 纯测试不连库（PGPORT=1）：数据完整性门控在本文件按就绪处理；门控与覆盖口径由独立库回归验证。
  const readinessSvc = require('../services/stockSelectionReadiness');
  const origAssess = readinessSvc.assessPeriodReadiness;
  readinessSvc.assessPeriodReadiness = async () => ({
    ready: true, readinessStatus: 'ready', waitReason: null, missingDatasets: [], missingDomains: [], evidence: {},
  });
  try {
    await testSelectionCacheAndIncrementalMerge();
    await testDomainSplitsEquivalence();
    await testF06RealLoadScreenIncrementalPath();
  } finally {
    readinessSvc.assessPeriodReadiness = origAssess;
  }
  console.log('OK perf-selection-incremental-and-split.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

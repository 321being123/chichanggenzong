// @test-tier: pure
'use strict';

/**
 * 部署后自动验收、预期任务漏排与已知缺陷精确匹配单元测试（B/C/P1 强化）
 */

const rawAssert = require('assert');
let executedAssertions = 0;
const assert = new Proxy(rawAssert, {
  get(target, prop) {
    const val = target[prop];
    if (typeof val === 'function' && prop !== 'AssertionError') {
      return (...args) => { executedAssertions += 1; return val.apply(target, args); };
    }
    return val;
  },
});
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ACCEPTANCE_CHECKPOINTS,
  findMissedExpectedSlots,
  evaluateAcceptanceCheckpoint,
  shanghaiScheduledIso,
} = require('../services/postDeployAcceptance');
const {
  matchesExpectedDefect,
  buildBusinessCoverageReport,
} = require('./lib/businessCoverage');
const { parseArgs, mergeEvidence } = require('../scripts/postDeployAcceptance');

async function main() {
  // 1. 8 个验收时点完整登记
  assert.strictEqual(ACCEPTANCE_CHECKPOINTS.length, 8);
  assert.ok(ACCEPTANCE_CHECKPOINTS.some((c) => c.id === 'post_2330_nav_reconcile'));

  // 2. fail-closed：缺证据（unverified）默认 ok=false（严禁假通过！）
  const unverifiedFail = evaluateAcceptanceCheckpoint('post_2330_nav_reconcile', {});
  assert.strictEqual(unverifiedFail.ok, false, '未验证任何必检项时必须 ok=false');
  assert.strictEqual(unverifiedFail.complete, false);
  assert.strictEqual(unverifiedFail.unverifiedCount, 3);

  // 显式 allowUnverified 才允许返回 ok=true，且 complete 仍为 false
  const allowedPartial = evaluateAcceptanceCheckpoint('immediate', {
    version_match: true,
    process_active: true,
    health_ok: true,
  }, { allowUnverified: true });
  assert.strictEqual(allowedPartial.ok, true);
  assert.strictEqual(allowedPartial.complete, false);
  assert.strictEqual(allowedPartial.unverifiedCount, 2);

  // 3. --offline 参数真实支持
  const parsed = parseArgs(['--checkpoint=post_2330_nav_reconcile', '--offline', '--evidence=a.json']);
  assert.strictEqual(parsed.offline, true);
  assert.strictEqual(parsed.checkpoint, 'post_2330_nav_reconcile');

  // 4. 核心漏排检测反例 A：前一日的手工 reconcile 记录不得冒充当日 scheduled 23:30
  const yesterdayManual = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      {
        job_code: 'nav_snapshot',
        business_date: '2026-12-27',
        trigger_type: 'manual',
        request_payload: { mode: 'reconcile' },
        scheduled_for: shanghaiScheduledIso('2026-12-27', 23, 30),
      },
    ],
  });
  assert.strictEqual(yesterdayManual.ok, false);
  assert.ok(yesterdayManual.missed.some((m) => m.jobCode === 'nav_snapshot' && m.mode === 'reconcile' && m.reason === 'expected_slot_never_generated'));

  // 5. 核心漏排检测反例 B：当日 reconcile 错排在 19:00（而非 23:30）必须检出 timeMismatch
  const wrongTime = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      {
        job_code: 'nav_snapshot',
        business_date: '2026-12-28',
        trigger_type: 'scheduled',
        request_payload: { mode: 'reconcile' },
        scheduled_for: shanghaiScheduledIso('2026-12-28', 19, 0),
      },
    ],
  });
  assert.strictEqual(wrongTime.ok, false);
  assert.ok(wrongTime.timeMismatches.some((m) => m.jobCode === 'nav_snapshot' && m.mode === 'reconcile'));

  // 6. 同时间多模式碰撞必须检出
  const collision = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'nav_snapshot', business_date: '2026-12-28', request_payload: { mode: 'core' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 18, 30) },
      { job_code: 'nav_snapshot', business_date: '2026-12-28', request_payload: { mode: 'reconcile' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 18, 30) },
    ],
  });
  assert.strictEqual(collision.modeCollisions.length, 1);

  // 7. 已知缺陷精确匹配：无关 TypeError 不得被吞为已知缺陷！
  const defect = {
    suite: 'T05',
    scenario: 'security_hub_remain_size_yuan_to_yi',
    expectedErrorType: 'AssertionError',
    expectedErrorPattern: 'remain_size 必须由元转换为亿元',
  };
  const typeErr = Object.assign(new TypeError('Cannot read properties of undefined'), { name: 'TypeError' });
  const assertErr = Object.assign(new assert.AssertionError({ message: 'remain_size 必须由元转换为亿元' }), { name: 'AssertionError' });
  assert.strictEqual(matchesExpectedDefect(defect, { suiteId: 'T05', scenarioName: 'security_hub_remain_size_yuan_to_yi', error: typeErr }).matched, false, 'TypeError 绝不能被已知 AssertionError 吞掉');
  assert.strictEqual(matchesExpectedDefect(defect, { suiteId: 'T05', scenarioName: 'security_hub_remain_size_yuan_to_yi', error: assertErr }).matched, true);

  // 8. 缺失 trigger_type 的记录严禁冒充自动计划
  const missingTrigger = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'nav_snapshot', business_date: '2026-12-28', request_payload: { mode: 'reconcile' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 23, 30) },
    ],
  });
  assert.ok(missingTrigger.missed.some((m) => m.jobCode === 'nav_snapshot' && m.mode === 'reconcile'), '缺失 trigger_type 不得视为 scheduled');

  // 9. PG Date JSON 跨 UTC 日界（2026-12-27T16:00:00.000Z = 上海 2026-12-28）必须正确识别为当日
  const crossUtcMatch = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'nav_snapshot', business_date: '2026-12-27T16:00:00.000Z', trigger_type: 'scheduled', request_payload: { mode: 'reconcile' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 23, 30) },
    ],
  });
  assert.ok(!crossUtcMatch.missed.some((m) => m.jobCode === 'nav_snapshot' && m.mode === 'reconcile'), '跨 UTC 日界 ISO 日期应识别为上海当日 2026-12-28');

  // 10. 周六凌晨港股日终任务（2026-12-19，前一天周五 2026-12-18 港股开市）必须被检测为预期槽位
  const satHkNightly = findMissedExpectedSlots({
    businessDate: '2026-12-19',
    marketStates: { CN: 'closed', HK: 'closed' },
    convergence: true,
    existingSlots: [],
  });
  assert.ok(satHkNightly.missed.some((m) => m.jobCode === 'hk_stock_eod_sync'), '周六凌晨必须检测前一交易日的港股日终任务漏排');

  // 11. 业务覆盖报告缺专项或零场景专项均标记 complete=false
  const partialCov = buildBusinessCoverageReport({
    suiteSummaries: [{ suiteId: 'T01', total: 14, passed: 14, failed: 0, knownOpenDefects: [], fixedReadyToClose: [] }],
  });
  assert.strictEqual(partialCov.complete, false);
  assert.strictEqual(partialCov.missingSuites.length, 7);

  const zeroCov = buildBusinessCoverageReport({
    suiteSummaries: ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08'].map((suiteId) => ({
      suiteId, total: 0, passed: 0, failed: 0, knownOpenDefects: [], fixedReadyToClose: [],
    })),
  });
  assert.strictEqual(zeroCov.complete, false, '八组全零场景严禁判定 complete=true');
  assert.strictEqual(zeroCov.emptySuites.length, 8);

  // 12. 反向港股次日任务反例：2026-07-02（前一日 2026-07-01 港股回归日休市，当日港股开市）不得误要求 hk_stock_eod_sync
  const july2 = findMissedExpectedSlots({
    businessDate: '2026-07-02',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [],
  });
  assert.ok(!july2.missed.some((m) => m.jobCode === 'hk_stock_eod_sync'), '前一日港股明确休市时不得回退当日开市状态误报漏排');

  // 13. F04 证据合并防覆盖：文件严禁覆盖实时 HTTP 探测失败
  const mVer = mergeEvidence(
    { version_match: { ok: false, detail: 'actual=0.9.7.2 expected=0.9.7.3' } },
    { version_match: true, cache_connected: true }
  );
  assert.strictEqual(mVer.version_match.ok, false, '文件不得把版本不符覆盖为通过');
  assert.strictEqual(mVer.cache_connected, true, '文件可以补充实时缺失的缓存字段');

  const mRedis = mergeEvidence(
    { cache_connected: { ok: false, detail: 'redis down' } },
    { cache_connected: true }
  );
  assert.strictEqual(mRedis.cache_connected.ok, false, '文件不得把 Redis 故障覆盖为通过');

  const mHealth = mergeEvidence(
    { health_ok: { ok: false, detail: 'HTTP 503' } },
    { health_ok: true }
  );
  assert.strictEqual(mHealth.health_ok.ok, false, '文件不得把健康失败覆盖为通过');

  // 14. F07 重复专项与 runId/codeTreeHash 绑定校验
  const dupCov = buildBusinessCoverageReport({
    runStats: { runId: 'run-1', codeTreeHash: 'abc123' },
    suiteSummaries: ['T01', 'T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08'].map((suiteId) => ({
      suiteId, total: 1, passed: 1, failed: 0, knownOpenDefects: [], fixedReadyToClose: [],
    })),
  });
  assert.strictEqual(dupCov.complete, false, '重复出现同一专项必须判 complete=false');
  assert.deepStrictEqual(dupCov.duplicateSuites, ['T01']);
  assert.strictEqual(dupCov.runId, 'run-1');
  assert.strictEqual(dupCov.codeTreeHash, 'abc123');

  // 15. P1-02：全部 8 个验收时点统一拒绝旧版本证据（0.9.7.3 vs expected 0.9.7.4）
  const staleEvidenceByCheckpoint = {
    immediate: { version: '0.9.7.3', version_match: true, process_active: true, health_ok: true, static_assets_ok: true, cache_connected: true },
    post_5m: { version: '0.9.7.3', slow_request_rate: true, error_rate: true, cache_prewarm_verified: true },
    post_30m: { version: '0.9.7.3', perf_vs_baseline: true },
    market_open: { version: '0.9.7.3', quote_freshness: true, bond_auto_refresh: true, hk_rate_fresh: true },
    pre_close: { version: '0.9.7.3', expected_slots_complete: true, no_mode_collisions: true },
    post_1830_nav_snapshot: { version: '0.9.7.3', nav_snapshot_coverage: true, nav_snapshot_quality: true },
    post_2330_nav_reconcile: { version: '0.9.7.3', nav_reconcile_executed: true, nav_reconcile_coverage: true, nav_reconcile_diff_zero: true },
    post_nightly: { version: '0.9.7.3', nightly_datasets_complete: true, no_unresolved_failures: true, alert_recovery_evidence: true },
  };
  for (const cp of ACCEPTANCE_CHECKPOINTS) {
    const res = evaluateAcceptanceCheckpoint(cp.id, staleEvidenceByCheckpoint[cp.id], { expectedVersion: '0.9.7.4' });
    assert.strictEqual(res.ok, false, `验收时点 ${cp.id} 必须拒绝旧版本 0.9.7.3 证据`);
    assert.ok(res.metadataErrors.length >= 1, `验收时点 ${cp.id} 必须返回明确的版本绑定错误`);
  }

  // 16. P1-02：静态资源提取只采集同源 script/stylesheet，忽略外链与 data URI
  const { extractLocalStaticAssetUrls } = require('../scripts/postDeployAcceptance');
  const assets = extractLocalStaticAssetUrls(
    '<html><head><link rel="stylesheet" href="/css/app.css?v=1"><link href="/css/mobile.css" rel="stylesheet"></head><body><script src="/js/main.js"></script><script src="https://cdn.example.com/x.js"></script><script src="data:text/javascript,1"></script></body></html>',
    'https://cunzaitouzi.cn'
  );
  assert.deepStrictEqual(assets.sort(), [
    'https://cunzaitouzi.cn/css/app.css?v=1',
    'https://cunzaitouzi.cn/css/mobile.css',
    'https://cunzaitouzi.cn/js/main.js',
  ]);

  // 17. P1-05：间隔执行任务（site_analytics_rollup）缺失槽位时必须被检出漏排
  const intervalMissed = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [],
  });
  assert.ok(
    intervalMissed.missed.some((m) => m.jobCode === 'site_analytics_rollup' && m.reason === 'expected_interval_slot_never_generated'),
    '间隔任务 site_analytics_rollup 缺失槽位必须被检出漏排'
  );
  const intervalPresent = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'site_analytics_rollup', business_date: '2026-12-28', trigger_type: 'scheduled', request_payload: { mode: 'core' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 10, 15) },
    ],
  });
  assert.ok(
    !intervalPresent.missed.some((m) => m.jobCode === 'site_analytics_rollup'),
    '间隔任务已有合规 15 分钟对齐槽位时不得误报漏排'
  );

  // 18. P2-04：已知缺陷匹配强制要求四个字段同时存在，缺任一字段一律拒绝
  const incompleteDefs = [
    { scenario: 's', expectedErrorType: 'TypeError', expectedErrorPattern: 'oops' },
    { suite: 'T05', expectedErrorType: 'TypeError', expectedErrorPattern: 'oops' },
    { suite: 'T05', scenario: 's', expectedErrorPattern: 'oops' },
    { suite: 'T05', scenario: 's', expectedErrorType: 'TypeError' },
  ];
  for (const def of incompleteDefs) {
    const m = matchesExpectedDefect(def, { suiteId: 'T05', scenarioName: 's', error: new TypeError('oops') });
    assert.strictEqual(m.matched, false, `缺字段的已知缺陷定义必须拒绝匹配: ${JSON.stringify(def)}`);
  }

  // 19. P1-04 + F-06：业务覆盖报告明细为空、空场景名、重复场景名或未登记缺陷均必须 complete=false
  const fakeFullCov = buildBusinessCoverageReport({
    suiteSummaries: ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08'].map((suiteId) => ({
      suiteId, total: 10, passed: 0, failed: 0, knownOpenDefects: [], fixedReadyToClose: [], scenarios: [],
    })),
  });
  assert.strictEqual(fakeFullCov.complete, false, '声明执行 10 个但通过 0 且明细为空必须 complete=false');
  assert.ok(fakeFullCov.consistencyErrors.length >= 8);

  const dupScenarioCov = buildBusinessCoverageReport({
    suiteSummaries: ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08'].map((suiteId) => ({
      suiteId, total: 2, passed: 2, failed: 0, knownOpenDefects: [], fixedReadyToClose: [],
      scenarios: [{ name: 'same', status: 'pass' }, { name: 'same', status: 'pass' }],
    })),
  });
  assert.strictEqual(dupScenarioCov.complete, false, '重复场景名必须判 complete=false');
  const blankScenarioCov = buildBusinessCoverageReport({
    suiteSummaries: ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08'].map((suiteId) => ({
      suiteId, total: 1, passed: 1, failed: 0, knownOpenDefects: [], fixedReadyToClose: [],
      scenarios: [{ name: '  ', status: 'pass' }],
    })),
  });
  assert.strictEqual(blankScenarioCov.complete, false, '空场景名必须判 complete=false');
  const unknownDefectCov = buildBusinessCoverageReport({
    suiteSummaries: ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08'].map((suiteId) => ({
      suiteId, total: 1, passed: 0, failed: 0, knownOpenDefects: [{ id: 'UNREGISTERED-999' }], fixedReadyToClose: [],
      scenarios: [{ name: 'a', status: 'known_open_defect' }],
    })),
  });
  assert.strictEqual(unknownDefectCov.complete, false, '未登记已知缺陷 ID 必须判 complete=false');

  // 20. F-05：严格验收元数据绑定反例（缺采集时间、未来时间、1位SHA、立即离线缺version、异常间隔槽位）
  const baseEv = { version: '0.9.7.4', commit: 'e03ac80d', slow_request_rate: true, error_rate: true, cache_prewarm_verified: true };
  assert.strictEqual(evaluateAcceptanceCheckpoint('post_5m', baseEv, { expectedVersion: '0.9.7.4', maxAgeMinutes: 5 }).ok, false, '指定有效期但缺 collectedAt 必须拒绝');
  assert.strictEqual(evaluateAcceptanceCheckpoint('post_5m', { ...baseEv, collectedAt: '2099-01-01T00:00:00.000Z' }, { expectedVersion: '0.9.7.4', maxAgeMinutes: 5 }).ok, false, '未来 collectedAt 必须拒绝');
  assert.strictEqual(evaluateAcceptanceCheckpoint('post_5m', { ...baseEv, commit: 'e' }, { expectedVersion: '0.9.7.4', expectedCommit: 'e03ac80d' }).ok, false, '1 位短 SHA 必须拒绝');
  assert.strictEqual(evaluateAcceptanceCheckpoint('immediate', { version_match: true, process_active: true, health_ok: true, static_assets_ok: true, cache_connected: true }, { expectedVersion: '0.9.7.4' }).ok, false, '立即离线缺 version 必须拒绝');

  const wrongIntervalDate = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'site_analytics_rollup', business_date: '2026-12-28', trigger_type: 'scheduled', request_payload: { mode: 'core' }, scheduled_for: shanghaiScheduledIso('2026-12-27', 10, 15) },
    ],
  });
  assert.ok(wrongIntervalDate.missed.some((m) => m.jobCode === 'site_analytics_rollup'), '间隔任务计划时间在前一天必须拒收');
  const wrongIntervalMode = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'site_analytics_rollup', business_date: '2026-12-28', trigger_type: 'scheduled', request_payload: { mode: 'wrong' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 10, 15) },
    ],
  });
  assert.ok(wrongIntervalMode.missed.some((m) => m.jobCode === 'site_analytics_rollup'), '间隔任务模式错误必须拒收');
  const offSecondSlot = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    existingSlots: [
      { job_code: 'site_analytics_rollup', business_date: '2026-12-28', trigger_type: 'scheduled', request_payload: { mode: 'core' }, scheduled_for: '2026-12-28T02:15:45.000Z' },
    ],
  });
  assert.ok(offSecondSlot.missed.some((m) => m.jobCode === 'site_analytics_rollup'), '间隔任务秒数非零 (10:15:45) 必须拒收');

  // 21. F-05 三轮：requireIdentity 强制版本绑定、CLI 短 SHA/非法 max-age 拒收、间隔任务中途停排检出
  assert.strictEqual(
    evaluateAcceptanceCheckpoint('post_5m', { slow_request_rate: true, error_rate: true, cache_prewarm_verified: true }, { requireIdentity: true }).ok,
    false,
    '正式验收未指定 expectedVersion 必须拒绝放行'
  );
  assert.throws(() => parseArgs(['--checkpoint=post_5m', '--expected-commit=e']), /7～40/);
  assert.throws(() => parseArgs(['--checkpoint=post_5m', '--max-age-minutes=abc']), /正数/);
  assert.throws(() => parseArgs(['--checkpoint=post_5m', '--max-age-minutes=-5']), /正数/);

  // 凌晨 00:00 跑一次后停排至 14:45 -> 必须检出 expected_interval_slot_stale
  const staleInterval = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    now: shanghaiScheduledIso('2026-12-28', 14, 45),
    existingSlots: [
      { job_code: 'site_analytics_rollup', business_date: '2026-12-28', trigger_type: 'scheduled', request_payload: { mode: 'core' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 0, 0) },
    ],
  });
  assert.ok(
    staleInterval.missed.some((m) => m.jobCode === 'site_analytics_rollup' && m.reason === 'expected_interval_slot_stale'),
    '间隔任务凌晨跑一次后停排至下午 14:45 必须检出 stale'
  );

  // 22. F-01 三轮：mutationCheck classifyRunOutcome 严禁把 ENOENT 或非预期场景失败计为 killed
  const { classifyRunOutcome } = require('../scripts/mutationCheck');
  const enoentOut = '[COVERAGE] ' + JSON.stringify({
    suiteId: 'T01',
    failedScenarios: [{ name: 'all_jobs_normal_trading_day_no_unregistered_collisions', errorType: 'Error', error: 'ENOENT: no such file or directory' }],
  });
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: enoentOut, expectedScenario: 'all_jobs_normal_trading_day_no_unregistered_collisions' }),
    'infra_error',
    'ENOENT 必须归为 infra_error 而非 killed'
  );
  const wrongScenarioOut = '[COVERAGE] ' + JSON.stringify({
    suiteId: 'T01',
    failedScenarios: [{ name: 'unrelated_scenario', errorType: 'AssertionError', error: 'boom' }],
  });
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: wrongScenarioOut, expectedScenario: 'all_jobs_normal_trading_day_no_unregistered_collisions' }),
    'unexpected_failure',
    '非预期场景失败必须归为 unexpected_failure 而非 killed'
  );

  // 23. F-05 四轮：未来间隔槽位（22:00）不得满足 14:45 验收；非法 --now 拒收；正式持续性验收缺 now 拒收
  const futureIntervalSlot = findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    now: shanghaiScheduledIso('2026-12-28', 14, 45),
    existingSlots: [
      { job_code: 'site_analytics_rollup', business_date: '2026-12-28', trigger_type: 'scheduled', request_payload: { mode: 'core' }, scheduled_for: shanghaiScheduledIso('2026-12-28', 22, 0) },
    ],
  });
  assert.ok(
    futureIntervalSlot.missed.some((m) => m.jobCode === 'site_analytics_rollup' && m.reason === 'expected_interval_slot_no_past_slot'),
    '14:45 验收时仅存在未来 22:00 间隔槽位必须拒收'
  );
  assert.throws(() => parseArgs(['--checkpoint=pre_close', '--now=invalid']), /合法 ISO/);
  assert.throws(() => findMissedExpectedSlots({
    businessDate: '2026-12-28',
    marketStates: { CN: 'open', HK: 'open' },
    convergence: true,
    requireIntervalContinuity: true,
    existingSlots: [],
  }), /必须提供合法验收时刻/);
  assert.strictEqual(
    evaluateAcceptanceCheckpoint('post_5m', { version: '0.9.7.4', collectedAt: '2026-01-01T00:00:00.000Z', slow_request_rate: true, error_rate: true, cache_prewarm_verified: true }, { expectedVersion: '0.9.7.4', maxAgeMinutes: 5, now: 'invalid' }).ok,
    false,
    '非法 now 参数必须导致验收失败而不是跳过过期检查'
  );

  // 24. F-01 四轮：ReferenceError / ETIMEDOUT / 泛化 Error 不得误判为 killed
  const refErrOut = '[COVERAGE] ' + JSON.stringify({
    suiteId: 'T01',
    failedScenarios: [{ name: 'all_jobs_normal_trading_day_no_unregistered_collisions', errorType: 'ReferenceError', error: 'foo is not defined' }],
  });
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: refErrOut, expectedScenario: 'all_jobs_normal_trading_day_no_unregistered_collisions' }),
    'infra_error',
    'ReferenceError 必须归为 infra_error 而非 killed'
  );
  const timeoutErrOut = '[COVERAGE] ' + JSON.stringify({
    suiteId: 'T01',
    failedScenarios: [{ name: 'all_jobs_normal_trading_day_no_unregistered_collisions', errorType: 'Error', error: 'ETIMEDOUT' }],
  });
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: timeoutErrOut, expectedScenario: 'all_jobs_normal_trading_day_no_unregistered_collisions' }),
    'infra_error',
    'ETIMEDOUT 必须归为 infra_error 而非 killed'
  );

  // 25. F-05 五轮：正式 pre_close 验收必须拒绝跨业务日期（12-28 或 12-30 验收业务日 12-29）
  for (const crossDayNow of [shanghaiScheduledIso('2026-12-28', 14, 45), shanghaiScheduledIso('2026-12-30', 14, 45)]) {
    const crossDayRes = findMissedExpectedSlots({
      businessDate: '2026-12-29',
      marketStates: { CN: 'open', HK: 'open' },
      convergence: true,
      now: crossDayNow,
      requireIntervalContinuity: true,
      existingSlots: [
        { job_code: 'site_analytics_rollup', business_date: '2026-12-29', trigger_type: 'scheduled', request_payload: { mode: 'core' }, scheduled_for: shanghaiScheduledIso('2026-12-29', 0, 0) },
      ],
    });
    assert.ok(
      crossDayRes.missed.some((m) => m.jobCode === 'site_analytics_rollup' && m.reason === 'evaluation_date_business_date_mismatch'),
      `跨日验收时刻 ${crossDayNow} 验收业务日 2026-12-29 必须被拒绝`
    );
  }

  // 26. F-01 五轮：反向交叉匹配自检，确保同场景不同变异的 expectedErrorPattern 不会相互顶替
  const { MUTANTS } = require('../scripts/mutationCheck');
  const findMutant = (id) => MUTANTS.find((m) => m.id === id);
  const tradeDateErrOut = '[COVERAGE] ' + JSON.stringify({
    suiteId: 'T03',
    failedScenarios: [{ name: 'same_day_equal_row_correction_detected_by_version', errorType: 'AssertionError', error: '写入字段 trade_date 不符: 实得 2026-12-27' }],
  });
  const instMut = findMutant('T03_bond_list_insert_wrong_instrument');
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: tradeDateErrOut, expectedScenario: instMut.expectedScenario, expectedErrorPattern: instMut.expectedErrorPattern }),
    'unexpected_failure',
    'trade_date 错误绝不能被 instrument_id 变异误认检出'
  );
  const doubleLowMut = findMutant('T03_bond_list_wrong_double_low');
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: tradeDateErrOut, expectedScenario: doubleLowMut.expectedScenario, expectedErrorPattern: doubleLowMut.expectedErrorPattern }),
    'unexpected_failure',
    'trade_date 错误绝不能被 double_low 变异误认检出'
  );
  const eventTypeErrOut = '[COVERAGE] ' + JSON.stringify({
    suiteId: 'T06',
    failedScenarios: [{ name: 'mixed_history_today_retry_idempotency_and_persistence', errorType: 'AssertionError', error: '强赎事件 event_type 不符: 实得 invalid_type' }],
  });
  const annMut = findMutant('T06_redemption_wrong_announced_at');
  assert.strictEqual(
    classifyRunOutcome({ status: 1, timedOut: false, output: eventTypeErrOut, expectedScenario: annMut.expectedScenario, expectedErrorPattern: annMut.expectedErrorPattern }),
    'unexpected_failure',
    'event_type 错误绝不能被 announced_at 变异误认检出'
  );

  // 27. 清理临时目录检查
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pda-'));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`PASS post-deploy-acceptance.test.js: ${executedAssertions}/${executedAssertions} assertions`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

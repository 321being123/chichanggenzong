// @test-tier: pure
'use strict';

/**
 * 部署后自动验收、预期任务漏排与已知缺陷精确匹配单元测试（B/C/P1 强化）
 */

const assert = require('assert');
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

  // 15. 清理临时目录检查
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pda-'));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('PASS post-deploy-acceptance.test.js: 15/15');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

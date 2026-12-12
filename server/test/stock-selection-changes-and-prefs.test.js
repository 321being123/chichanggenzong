// Item 16 & 23 专项回归：选股模块化仓储、水位围栏并发一致性、选股筛选偏好乐观锁与结果跨期变化
'use strict';

const assert = require('assert');
const { pool } = require('../db/connection');
const { compareSelectionRuns, buildConditionFingerprint } = require('../domain/stockSelectionChanges');
const { runWithWatermarkFence } = require('../application/stockSelection/watermarkFence');
const { readFilterPreference, saveFilterPreference, normalizeFilterPreference } = require('../db/displayPreferences');
const stockSelectionRepo = require('../repositories/stockSelectionRepository');
const settingsRepo = require('../repositories/stockSelection/settingsRepository');
const backtestRepo = require('../repositories/stockSelection/backtestRepository');

async function testPureDomainChanges() {
  const baseRun = {
    run_id: 101, market: 'CN', strategy_id: 1, strategy_version: 'v2.1',
    period_type: 'day', period_key: '2026-12-09', as_of_date: '2026-12-09',
    run_kind: 'daily', valuation_method: 'pb_pe', input_manifest: { strategyCode: 'v2' },
  };
  const currentRun = {
    ...baseRun,
    run_id: 102, period_key: '2026-12-10', as_of_date: '2026-12-10',
  };

  // 1) 同数量换股：[22, 11] -> [11, 33]（数量均为 2，必须识别 1 进、1 出、1 排名上升）
  const diff = compareSelectionRuns({
    currentRun,
    baseRun,
    baseMembers: [
      { instrument_id: '22', code: '600022.SH', name: '旧股22', slot_no: 1 },
      { instrument_id: '11', code: '600011.SH', name: '留存11', slot_no: 2 },
    ],
    currentMembers: [
      { instrument_id: '11', code: '600011.SH', name: '留存11', slot_no: 1 },
      { instrument_id: '33', code: '600033.SH', name: '新进33', slot_no: 2 },
    ],
    currentCandidatesByInstrument: new Map([
      ['33', { valuation_pass_reason: 'pb_pe_joint_pass' }],
    ]),
  });
  assert.strictEqual(diff.comparable, true);
  assert.strictEqual(diff.comparisonKind, 'cross_period');
  assert.strictEqual(diff.currentCount, 2);
  assert.strictEqual(diff.baseCount, 2);
  assert.strictEqual(diff.entered.length, 1);
  assert.strictEqual(diff.entered[0].instrumentId, '33');
  assert.strictEqual(diff.entered[0].rank, 2);
  assert.strictEqual(diff.entered[0].reasonAvailable, true);
  assert.strictEqual(diff.exited.length, 1);
  assert.strictEqual(diff.exited[0].instrumentId, '22');
  assert.strictEqual(diff.exited[0].previousRank, 1);
  assert.strictEqual(diff.exited[0].reasonAvailable, false);
  assert.strictEqual(diff.exited[0].reasonText, '档案未保存该项');
  assert.strictEqual(diff.moved.length, 1);
  assert.strictEqual(diff.moved[0].instrumentId, '11');
  assert.strictEqual(diff.moved[0].previousRank, 2);
  assert.strictEqual(diff.moved[0].rank, 1);
  assert.strictEqual(diff.moved[0].rankDelta, 1);
  assert.strictEqual(diff.unchangedCount, 0);

  // 2) 首次运行：无基准返回 comparable:false
  const firstRun = compareSelectionRuns({ currentRun, baseRun: null, currentMembers: [] });
  assert.strictEqual(firstRun.comparable, false);
  assert.strictEqual(firstRun.reasonCode, 'NO_BASE_RUN');

  // 3) 条件变化（排除规则不同）返回 comparable:false
  const changedCondRun = {
    ...currentRun,
    input_manifest: { strategyCode: 'v2', exclusion: { excludedCodes: ['600519.SH'] } },
  };
  const nonComp = compareSelectionRuns({ currentRun: changedCondRun, baseRun, currentMembers: [], baseMembers: [] });
  assert.strictEqual(nonComp.comparable, false);
  assert.strictEqual(nonComp.reasonCode, 'CONDITIONS_CHANGED');

  // 4) 同日期/同周期修订标为 same_period_revision
  const sameDayRev = compareSelectionRuns({
    currentRun: { ...baseRun, run_id: 103, revision: 2 },
    baseRun,
    currentMembers: [{ instrument_id: '11', slot_no: 1 }],
    baseMembers: [{ instrument_id: '11', slot_no: 1 }],
  });
  assert.strictEqual(sameDayRev.comparable, true);
  assert.strictEqual(sameDayRev.comparisonKind, 'same_period_revision');
  assert.strictEqual(sameDayRev.comparisonLabel, '本期修订');
  assert.strictEqual(sameDayRev.unchangedCount, 1);

  // 5) 条件指纹忽略顺序差异（集合去重排序）
  const fp1 = buildConditionFingerprint({ ...baseRun, input_manifest: { exclusion: { excludedCodes: ['600001.SH', '600002.SH'] } } });
  const fp2 = buildConditionFingerprint({ ...baseRun, input_manifest: { exclusion: { excludedCodes: ['600002.SH', '600001.SH', '600001.SH'] } } });
  assert.strictEqual(fp1.fingerprint, fp2.fingerprint);
}

async function testWatermarkFence() {
  // 1) 首次读取期间水位变化，第 2 次重试稳定通过
  let reads = 0;
  const okRes = await runWithWatermarkFence({
    readWatermark: async () => {
      reads += 1;
      return reads === 1 ? { v: 1 } : { v: 2 };
    },
    execute: async ({ attempt }) => ({ attempt, ok: true }),
    maxRetries: 2,
    retryDelayMs: 5,
  });
  assert.strictEqual(okRes.consistent, true);
  assert.strictEqual(okRes.attempts, 2);
  assert.strictEqual(okRes.value.attempt, 2);

  // 2) 持续变化超过上限，拒绝混合快照并返回 409 SELECTION_WATERMARK_MOVING
  let seq = 0;
  let caught = null;
  try {
    await runWithWatermarkFence({
      readWatermark: async () => ({ v: ++seq }),
      execute: async () => ({ mixed: true }),
      maxRetries: 1,
      retryDelayMs: 5,
    });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, '持续变化必须抛出 409 错误');
  assert.strictEqual(caught.status, 409);
  assert.strictEqual(caught.code, 'SELECTION_WATERMARK_MOVING');
}

async function testModularRepoWiring() {
  assert.strictEqual(stockSelectionRepo.readUserSettings, settingsRepo.readUserSettings);
  assert.strictEqual(stockSelectionRepo.saveUserSettings, settingsRepo.saveUserSettings);
  assert.strictEqual(stockSelectionRepo.previousPublishedRun, backtestRepo.previousPublishedRun);
  assert.strictEqual(stockSelectionRepo.findPreviousComparablePublishedRun, backtestRepo.findPreviousComparablePublishedRun);
}

async function testDbStockSelectionFilterPreferences() {
  const db = (await pool.query('SELECT current_database() AS name')).rows[0].name;
  assert(/test/.test(db), '只能在隔离测试库运行');
  const U = 'remed_ss_pref_user';
  try {
    await pool.query('DELETE FROM users WHERE username = $1', [U]);
    await pool.query(
      `INSERT INTO users(username, password, accounts, role, status) VALUES($1, 'x', '[]', 'user', 'active')`,
      [U]
    );

    // 禁止把排除规则或资金金额混入展示筛选偏好
    const rejected = normalizeFilterPreference('stock_selection', { market: 'CN', excludedCodes: ['600519.SH'] });
    assert.strictEqual(rejected.ok, false);

    // 先保存 bond_list 偏好，确保后续保存 stock_selection 不覆盖 bond_list
    await saveFilterPreference(U, 'bond_list', { histLow: true });

    const init = await readFilterPreference(U, 'stock_selection');
    assert.strictEqual(init.filters, null);
    assert.strictEqual(init.revision, 0);

    const saved1 = await saveFilterPreference(U, 'stock_selection', {
      market: 'HK', strategy: 'v2', periodType: 'week', filterStatus: 'PASS', orderBy: 'rank',
    }, { expectedRevision: 0 });
    assert.strictEqual(saved1.revision, 1);
    assert.strictEqual(saved1.filters.market, 'HK');
    assert.strictEqual(saved1.filters.strategy, 'v2');

    // 旧 revision 必须触发 409 冲突
    let conflict = null;
    try {
      await saveFilterPreference(U, 'stock_selection', { market: 'CN' }, { expectedRevision: 0 });
    } catch (e) {
      conflict = e;
    }
    assert.ok(conflict && conflict.statusCode === 409, '过期 expectedRevision 必须返回 409 冲突');
    assert.strictEqual(conflict.currentRevision, 1);

    // 确认 bond_list 未被破坏
    const bondPref = await readFilterPreference(U, 'bond_list');
    assert.strictEqual(bondPref.filters && bondPref.filters.histLow, true);
  } finally {
    await pool.query('DELETE FROM users WHERE username = $1', [U]).catch(() => {});
  }
}

(async () => {
  try {
    await testPureDomainChanges();
    await testWatermarkFence();
    await testModularRepoWiring();
    await testDbStockSelectionFilterPreferences();
    console.log('✅ Item 16 & 23 专项回归通过（仓储拆分转发、水位围栏、筛选偏好版本锁与跨期双向差集）');
  } finally {
    await pool.end();
  }
})().catch(e => {
  console.error('❌ Item 16 & 23 专项回归失败:', e);
  process.exit(1);
});

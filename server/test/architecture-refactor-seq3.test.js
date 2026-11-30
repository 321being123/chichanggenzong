'use strict';

const assert = require('node:assert/strict');
const { calcTradeFees, getFeeSettings } = require('../../public/shared/core-fees');
const { resolveDisplayHkRate, DEFAULT_ACCOUNT_HK_RATE } = require('../services/fxRate');
const { isWeekendDate, isWeekdayDate } = require('../services/marketState');
const { priceRowMarket } = require('../services/effectivePrice');
const { canTransitionSlot, assertValidSlotTransition } = require('../domain/jobSlotStateMachine');
const { recordDegraded, degradedResult, listDegraded, clearDegraded, persistDegradedIssue } = require('../dataAccess/degradedLog');
const { pool } = require('../db/connection');

async function main() {
  console.log('=== 序 3 综合回归（FIX-01..06C / FIX-11C / FIX-14..16）===');

  // FIX-01: Node 直接调用 calcTradeFees / getFeeSettings 无全局 data 不抛 ReferenceError
  assert.equal(typeof global.data, 'undefined');
  const settings = getFeeSettings({ feeSettings: { ashare_stock: { commissionRate: 0.0002, commissionMin: 5 } } });
  assert.equal(settings.ashare_stock.commissionRate, 0.0002);
  const fee = calcTradeFees('sell', 100000, '沪市', { ashare_stock: { commissionRate: 0.0002, commissionMin: 5 } });
  assert.equal(fee.commission, 20);
  assert.equal(fee.stamp_tax, 50);
  console.log('  ✓ FIX-01 core-fees 无全局 data 直接调用通过');

  // FIX-03: priceRowMarket 唯一口径
  assert.equal(priceRowMarket({ code: '000001', market: 'CN' }), 'CN');
  assert.equal(priceRowMarket({ code: '00001', market: 'HK' }), 'HK');
  assert.equal(priceRowMarket({ code: '000001', market: 'UNKNOWN' }), 'UNKNOWN');
  assert.equal(priceRowMarket({ code: '00700' }), 'HK');
  console.log('  ✓ FIX-03 priceRowMarket 市场判定唯一口径通过');

  // FIX-06B: resolveDisplayHkRate 去除 0.868 确认语义
  assert.deepEqual(resolveDisplayHkRate({ marketRate: 0.92, accountRate: 0.88 }), { rate: 0.92, source: 'market', degraded: false });
  assert.deepEqual(resolveDisplayHkRate({ marketRate: null, accountRate: 0.88 }), { rate: 0.88, source: 'account', degraded: true });
  assert.deepEqual(resolveDisplayHkRate({}), { rate: DEFAULT_ACCOUNT_HK_RATE, source: 'default', degraded: true });
  console.log('  ✓ FIX-06B resolveDisplayHkRate 降级语义通过');

  // FIX-06C: 统一周末/工作日判断
  assert.equal(isWeekendDate('2026-11-28'), true);
  assert.equal(isWeekendDate('2026-11-29'), true);
  assert.equal(isWeekdayDate('2026-11-30'), true);
  console.log('  ✓ FIX-06C marketState 周末/工作日判断通过');

  // FIX-11C: SlotStateMachine 状态转移表
  assert.equal(canTransitionSlot('pending', 'running'), true);
  assert.equal(canTransitionSlot('running', 'succeeded'), true);
  assert.equal(canTransitionSlot('waiting_readiness', 'succeeded'), false);
  assert.throws(() => assertValidSlotTransition('waiting_readiness', 'succeeded'), /非法槽位状态转移/);
  console.log('  ✓ FIX-11C SlotStateMachine 合法/非法转移校验通过');

  // FIX-15: degradedLog + 持久化到 ops.quality_issue_scope（同作用域去重）
  clearDegraded();
  const dr = degradedResult({ dataset: 'index_close', source: 'tencent', scope: '2026-11-28', error: Object.assign(new Error('timeout'), { code: 'NETWORK_TIMEOUT' }), cachedData: [] });
  assert.equal(dr.ok, false);
  assert.equal(dr.degraded, true);
  assert.equal(dr.errorCode, 'NETWORK_TIMEOUT');
  assert.equal(listDegraded().length, 1);

  await pool.query(`DELETE FROM ops.quality_issue_scope WHERE subject_scope_key LIKE 'index_close|tencent|__seq3__%'`);
  const row1 = await persistDegradedIssue(pool, { dataset: 'index_close', source: 'tencent', scope: '__seq3__', error: Object.assign(new Error('timeout'), { code: 'NETWORK_TIMEOUT' }) });
  const row2 = await persistDegradedIssue(pool, { dataset: 'index_close', source: 'tencent', scope: '__seq3__', error: Object.assign(new Error('timeout2'), { code: 'NETWORK_TIMEOUT' }) });
  assert.equal(row1.issue_id, row2.issue_id, '同作用域降级工单应幂等更新而非重复新增');
  await pool.query(`DELETE FROM ops.quality_issue_scope WHERE subject_scope_key LIKE 'index_close|tencent|__seq3__%'`);
  console.log('  ✓ FIX-15 degradedLog 与 ops.quality_issue_scope 幂等入库通过');

  // FIX-16: toTushareDailyUnits 单位换算
  const { toTushareDailyUnits } = require('../dataAccess/adapters/lixingerDatasetAdapter');
  assert.deepEqual(toTushareDailyUnits({ volume: 1000, amount: 50000 }), { vol: 10, amount: 50 });
  assert.deepEqual(toTushareDailyUnits({ volume: 0, amount: '' }), { vol: 0, amount: null });
  console.log('  ✓ FIX-16 toTushareDailyUnits 单一单位换算通过');

  await pool.end();
  console.log('序 3 综合回归完成：7 项通过');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// 第三轮验收 F-08 回归：季度归档未就绪不得写入完成清单/不得发布空快照，恢复续跑必须补算季度。
'use strict';
const assert = require('assert');
const refresh = require('../jobs/stockAnalysisRefresh');
const service = require('../services/stockSelectionService');
const datasetRegistry = require('../services/datasetPartitionRegistry');

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

const TARGET_DATE = '2026-09-30';
const STRATEGIES = refresh.archiveLightStrategies();

async function run() {
  const originals = {
    runPeriodic: service.runPeriodic,
    runQuarterly: service.runQuarterly,
    resolvePeriodTarget: service.resolvePeriodTarget,
    publishSnapshot: datasetRegistry.publishDatasetSnapshot,
  };
  let periodicCalls = 0;
  let quarterlyCalls = 0;
  let publishCalls = [];
  let quarterHandler = async () => ({});
  let publishHandler = async () => ({ published: true });
  service.runPeriodic = async () => {
    periodicCalls += 1;
    return { ok: true, status: 'succeeded', runId: 1, selectedCount: 1, stageCompletedKind: 'daily_recorded' };
  };
  service.runQuarterly = async (input) => {
    quarterlyCalls += 1;
    return quarterHandler(input);
  };
  service.resolvePeriodTarget = async ({ date }) => ({ asOfDate: date });
  datasetRegistry.publishDatasetSnapshot = async (code, options) => {
    publishCalls.push({ code, options });
    return publishHandler(code, options);
  };
  try {
    // 1) 行情不完整：三个季度策略 not_ready → 不进完成清单、不写快照分区、按等待处理。
    quarterlyCalls = 0;
    publishCalls = [];
    periodicCalls = 0;
    quarterHandler = async () => ({
      ok: true, status: 'not_ready', reason: 'selection_not_ready', readinessStatus: 'not_ready',
      published: false, runId: null, selectedCount: 0, qualityStatus: null, businessStatus: null,
      quarterDate: TARGET_DATE, nextCheckAt: '2026-10-01T01:05:00.000Z',
    });
    const first = await refresh.runSelectionArchiveLight('test', { targetDate: TARGET_DATE });
    eq(publishCalls.length, 0, '未就绪季度不得写入任何快照分区（保留原有有效分区）');
    const quarterKeysFirst = (first.completedKeys || []).filter(key => key.includes(':quarter:'));
    eq(quarterKeysFirst.length, 0, '未就绪季度不得进入 completedKeys 完成清单');
    const quarterItems = first.items.filter(item => item.periodType === 'quarter');
    eq(quarterItems.length, 2 * STRATEGIES.length, '每个市场×策略都必须有季度项');
    ok(quarterItems.every(item => item.status === 'not_ready'), '未就绪季度项必须显式标 not_ready');
    eq(first.stageComplete, false, '未就绪时阶段不得标记完成');
    eq(first.waitReason, 'selection_not_ready', '未就绪必须按等待原因处理');
    ok(!/quarter/.test((first.datasetDiagnostics && Object.keys(first.datasetDiagnostics).filter(code => code.endsWith('_snapshot')).map(code => first.datasetDiagnostics[code].coverage_status).join(',')) || ''),
      '季度快照分区覆盖率不得标成已发布');

    // 2) 补齐行情后，用原任务的完成清单续跑：季度必须真正补算并各发布一次快照。
    quarterlyCalls = 0;
    publishCalls = [];
    quarterHandler = async (input) => ({
      ok: true, status: 'succeeded', reason: null, readinessStatus: null,
      quarterDate: TARGET_DATE, selectedCount: 1, qualityStatus: 'passed', businessStatus: 'eligible',
      runId: 900 + quarterlyCalls, published: true, quarter: input.quarter,
    });
    const resumed = await refresh.runSelectionArchiveLight('test', {
      targetDate: TARGET_DATE, completedKeys: first.completedKeys,
    });
    eq(quarterlyCalls, 2 * STRATEGIES.length, '用原完成清单续跑时未完成季度必须全部重新计算');
    eq(publishCalls.length, 2 * STRATEGIES.length, '续跑成功后每个季度各发布一次快照');
    const completedAfter = new Set(resumed.completedKeys || []);
    const quarterKeysAfter = [...completedAfter].filter(key => key.includes(':quarter:'));
    eq(quarterKeysAfter.length, 2 * STRATEGIES.length, '成功季度必须进入完成清单');
    ok(publishCalls.every(item => item.options.diagnostics.run_id), '季度快照必须带对应正式批次 run_id');
    eq(resumed.stageComplete, true, '恢复后全部完成时阶段必须完成');

    // 3) 续跑时已完成项不重复计算。
    quarterlyCalls = 0;
    publishCalls = [];
    const again = await refresh.runSelectionArchiveLight('test', {
      targetDate: TARGET_DATE, completedKeys: resumed.completedKeys,
    });
    eq(quarterlyCalls, 0, '已成功季度在后续续跑不得重复计算');
    eq(publishCalls.length, 0, '已成功季度在后续续跑不得重复发布快照');
    ok(again.items.filter(item => item.periodType === 'quarter').every(item => item.reason === 'already_completed'),
      '已完成季度必须显式标记 already_completed');

    // 4) 快照写入失败：不得记为已完成，任务保持未完成待续跑。
    quarterlyCalls = 0;
    publishCalls = [];
    publishHandler = async (code) => (code.endsWith('_snapshot_cn')
      ? { published: false, error: 'boom' } : { published: true });
    const failedPublish = await refresh.runSelectionArchiveLight('test', { targetDate: TARGET_DATE });
    const failedKeys = (failedPublish.completedKeys || []).filter(key => key.includes(':quarter:'));
    ok(failedKeys.length < 2 * STRATEGIES.length, '快照写入失败的季度不得进入完成清单');
    eq(failedPublish.stageComplete, false, '快照写入失败时阶段不得标记完成');
    ok((failedPublish.failedDatasets || []).includes('stock_selection_snapshot_cn'), '快照写入失败必须记入失败数据集');

    // 5) 真实零入选（市场关闭/无合格股票）仍是有效终态：允许发布 0 行快照并记完成。
    publishHandler = async () => ({ published: true });
    quarterlyCalls = 0;
    publishCalls = [];
    quarterHandler = async () => ({
      ok: true, status: 'succeeded', reason: null, readinessStatus: null,
      quarterDate: TARGET_DATE, selectedCount: 0, qualityStatus: 'passed', businessStatus: 'insufficient_candidates',
      runId: 990, published: true, quarter: '2026Q3',
    });
    const zeroSelected = await refresh.runSelectionArchiveLight('test', { targetDate: TARGET_DATE });
    eq(zeroSelected.stageComplete, true, '真实零入选属于有效终态，阶段必须完成');
    ok(publishCalls.every(item => item.options.allowEmpty === true), '零入选必须允许发布 0 行快照');
    eq((zeroSelected.completedKeys || []).filter(key => key.includes(':quarter:')).length, 2 * STRATEGIES.length,
      '真实零入选的季度必须进入完成清单');

    // 6) 单季度模式（selection_quarterly）：未就绪同样不得发布快照、不得标记完成。
    publishCalls = [];
    quarterHandler = async () => ({
      ok: true, status: 'not_ready', reason: 'selection_not_ready', readinessStatus: 'not_ready',
      published: false, runId: null, selectedCount: 0, quarterDate: TARGET_DATE,
      nextCheckAt: '2026-10-01T01:05:00.000Z', missingDatasets: ['stock_daily'], missingDomains: ['cn_daily_bars'],
    });
    const single = await refresh.runSelectionMode('selection_quarterly', 'test', { market: 'CN', quarter: '2026Q3' });
    eq(publishCalls.length, 0, '单季度未就绪不得写入快照分区');
    eq(single.stageComplete, false, '单季度未就绪不得标记阶段完成');
    eq(single.stageCompletedKind, 'not_ready', '单季度未就绪终态必须是 not_ready');
    eq(single.waitReason, 'selection_not_ready', '单季度未就绪必须登记等待原因');
    eq(single.continuationRequired, true, '单季度未就绪必须要求续跑');
  } finally {
    service.runPeriodic = originals.runPeriodic;
    service.runQuarterly = originals.runQuarterly;
    service.resolvePeriodTarget = originals.resolvePeriodTarget;
    datasetRegistry.publishDatasetSnapshot = originals.publishSnapshot;
  }
  console.log(`OK feedback-f08-quarterly-archive: ${checks} 项季度归档未就绪与续跑通过`);
}

run().then(() => process.exit(0)).catch(error => {
  console.error(error && (error.stack || error.message));
  process.exit(1);
});

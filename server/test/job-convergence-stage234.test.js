'use strict';
// 阶段 2/3/4：凌晨波次前移、任务码收敛与旧告警映射、存量候选清理回归。
// 运行：npm.cmd run test:file -- server/test/job-convergence-stage234.test.js
//
// 覆盖：
//  A. 跨日契约与排程开关（纯函数 + 真实 syncScheduleSlots 收敛/回滚）
//  B. 失败隔离必过反例（现金分红→换股结算、安全评分→估值分区、CN/HK/选股归档）
//  C. LEGACY_JOB_ALIAS_MAP 历史告警按数据集分区 / 连续 3 次成功证据归档，以及拒绝空证据/跨作用域
//  D. pruneSelectionCandidates 真实清理、入选行全保留、断链 0、生产缺 --allow-production 拒绝执行

const assert = require('assert');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');
const { todayInZone } = require('../../public/shared/core-date');

process.env.NODE_ENV = 'test';
process.env.ALERT_EMAIL_TO = '';
process.env.ALERT_EMAIL_FROM = '';

const { pool } = require('../db/connection');
const { initSchema } = require('../db/migrations');
const definitions = require('../services/jobDefinitions');
const slots = require('../services/jobScheduleSlots');
const convergence = require('../services/jobConvergence');
const recovery = require('../services/jobRecoveryEvidence');
const { verifyAlertScope } = require('../services/jobAlertMailer');
const { publishDatasetPartition } = require('../services/datasetPartitions');
const prune = require('../scripts/pruneSelectionCandidates');

const CONVERGED = ['cn_stock_eod_sync', 'hk_stock_eod_sync', 'convertible_bond_eod_sync', 'exchange_announcements_sync',
  'bond_analytics_refresh', 'stock_analytics_refresh', 'system_retention'];
const SUPERSEDED = ['convertible_bond_universe_refresh', 'company_financial_incremental_sync', 'hk_trade_rules_sync',
  'hk_trade_calendar_sync', 'index_recent', 'market_volatility_sync', 'convertible_bond_revision_motive_inputs_sync',
  'convertible_bond_announcement_history_sync', 'arbitrage_sync', 'ipo_history_sync', 'convertible_bond_valuation_refresh',
  'bond_safety_refresh', 'stock_analysis_refresh', 'site_analytics_retention', 'storage_retention'];
const SCHEDULE_DATES = ['2027-01-15', '2027-01-16'];

const failures = [];
function check(name, fn) {
  try {
    fn();
    console.log('  [PASS] ' + name);
  } catch (error) {
    failures.push(name + ' :: ' + (error && error.message || error));
    console.log('  [FAIL] ' + name + ' :: ' + (error && error.message || error));
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    console.log('  [PASS] ' + name);
  } catch (error) {
    failures.push(name + ' :: ' + (error && error.stack || error));
    console.log('  [FAIL] ' + name + ' :: ' + (error && error.message || error));
  }
}
function definitionOf(code) {
  return definitions.JOB_DEFINITIONS.find(item => item.jobCode === code);
}

function contractChecks() {
  check('7 个凌晨收敛任务已登记且带波次二时刻', () => {
    const expected = {
      cn_stock_eod_sync: [1, 0], hk_stock_eod_sync: [1, 15], convertible_bond_eod_sync: [1, 30],
      exchange_announcements_sync: [1, 45], bond_analytics_refresh: [2, 30], stock_analytics_refresh: [2, 30],
      system_retention: [4, 0],
    };
    for (const [code, [hour, minute]] of Object.entries(expected)) {
      const def = definitionOf(code);
      assert.ok(def, `${code} 未登记`);
      assert.strictEqual(def.hour, hour, `${code} 时刻错误`);
      assert.strictEqual(def.minute, minute, `${code} 分钟错误`);
    }
  });

  check('夜班任务声明 afterTradingDay/previous_trading_day，且波次一三品种时刻未变', () => {
    for (const code of ['cn_stock_eod_sync', 'hk_stock_eod_sync', 'convertible_bond_eod_sync', 'exchange_announcements_sync', 'bond_analytics_refresh', 'stock_analytics_refresh']) {
      const def = definitionOf(code);
      assert.strictEqual(def.afterTradingDay, true, `${code} 必须次日凌晨执行`);
      assert.strictEqual(def.dataDatePolicy, 'previous_trading_day', `${code} 目标日必须是上一交易日`);
    }
    for (const code of ['market_close:A股', 'market_close:可转债', 'market_close:LOF/ETF']) {
      const def = definitionOf(code);
      assert.strictEqual(def.hour, 15);
      assert.strictEqual(def.minute, 30);
      assert.strictEqual(def.afterTradingDay, false);
    }
    const hkClose = definitionOf('market_close:港股');
    assert.strictEqual(hkClose.marketCalendarPolicy, 'hk-close');
    assert.strictEqual(hkClose.minute, 30);
    const hkRate = definitionOf('hk_rate');
    assert.strictEqual(hkRate.marketCalendarPolicy, 'hk-rate', 'hk_rate 必须保持独立日历策略');
    assert.strictEqual(hkRate.hour, 16);
    assert.strictEqual(hkRate.minute, 15);
    const nav = definitionOf('nav_snapshot');
    assert.strictEqual(nav.hour, 16);
    assert.strictEqual(nav.minute, 20);
    assert.deepStrictEqual(nav.readinessCheckpoints, ['18:30']);
    assert.ok(nav.readinessDatasetDependencies.some(item => item.datasetCode === 'repo_daily_rates'));
    const ipo = definitionOf('ipo_calendar_refresh');
    assert.strictEqual(ipo.hour, 18);
    assert.strictEqual(ipo.minute, 5);
  });

  check('15 个旧任务码保留定义与 manual 入口并标注 supersededBy', () => {
    assert.strictEqual(SUPERSEDED.length, 15);
    for (const code of SUPERSEDED) {
      const def = definitionOf(code);
      assert.ok(def, `${code} 定义被删除，旧槽查询与既有单测会失效`);
      assert.ok(Array.isArray(def.supersededBy) && def.supersededBy.length, `${code} 缺少 supersededBy`);
      for (const successor of def.supersededBy) {
        assert.ok(CONVERGED.includes(successor), `${code} 的 supersededBy 指向未知任务 ${successor}`);
      }
    }
    assert.strictEqual(definitions.CONVERGED_JOB_CODES.length, 7);
  });

  check('holiday_sync 保持原任务码并调整到每月 1 日 04:30', () => {
    const def = definitionOf('holiday_sync');
    assert.strictEqual(def.monthly, true);
    assert.strictEqual(def.hour, 4);
    assert.strictEqual(def.minute, 30);
  });

  check('新任务逐模式声明契约且依赖数据集均已注册', () => {
    const { DATASET_PARTITION_REGISTRY } = require('../services/datasetPartitionRegistry');
    for (const code of CONVERGED) {
      const def = definitionOf(code);
      assert.ok(def.datasetPublicationByMode && def.datasetPublicationByMode.core, `${code} 缺少 core 阶段发布契约`);
      assert.strictEqual(def.datasetPublicationByMode.core.requireStageComplete, true, `${code} 必须要求阶段完成`);
      assert.deepStrictEqual(def.modeDependencyCodes.core || [], [], `${code} 必须显式声明无任务码依赖`);
      assert.ok(Array.isArray(def.modeDatasetDependencies.core), `${code} 缺少逐模式数据集依赖`);
      for (const requirement of def.modeDatasetDependencies.core) {
        assert.ok(def.consumesDatasets.includes(requirement.datasetCode), `${code} 依赖 ${requirement.datasetCode} 未在 consumesDatasets`);
        assert.ok(DATASET_PARTITION_REGISTRY[requirement.datasetCode], `${code} 依赖 ${requirement.datasetCode} 未注册`);
      }
      assert.strictEqual(def.requiresDataWatermark, false, `${code} 已由分区证据收口，不得再要求任务级水位`);
    }
    const bond = definitionOf('bond_analytics_refresh');
    assert.deepStrictEqual(bond.datasetDependencies.map(item => item.datasetCode).sort(),
      ['bond_daily', 'bond_master', 'stock_daily', 'stock_financial_reports', 'stock_suspend_calendar'].sort());
    const exchange = definitionOf('exchange_announcements_sync');
    assert.ok(exchange.datasetDependencies.some(item => item.datasetCode === 'bond_master'));
  });

  check('360 分钟转债估值与 60 分钟个股/选股彻底拆槽', () => {
    const bond = definitionOf('bond_analytics_refresh');
    const stock = definitionOf('stock_analytics_refresh');
    assert.strictEqual(bond.deadlineMinutes, 360);
    assert.strictEqual(bond.timeoutMinutes, 360);
    assert.strictEqual(stock.deadlineMinutes, 60);
    assert.strictEqual(stock.timeoutMinutes, 60);
    assert.notStrictEqual(bond.jobCode, stock.jobCode);
  });
}

function crossDayChecks() {
  check('周五收盘→周六凌晨目标日严格为周五，周日/周一不空跑', () => {
    assert.strictEqual(slots.isWeekday('2026-11-27'), true, '2026-11-27 应为交易日');
    assert.strictEqual(slots.isWeekday('2026-11-28'), false, '2026-11-28 应为周六');
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-28', { afterTradingDay: true, weekdays: true }), true);
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-29', { afterTradingDay: true, weekdays: true }), false);
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-30', { afterTradingDay: true, weekdays: true }), false);
    assert.strictEqual(slots.expectedDataDate('cn_stock_eod_sync', '2026-11-28'), '2026-11-27');
    assert.strictEqual(slots.expectedDataDate('bond_analytics_refresh', '2026-11-28'), '2026-11-27');
  });

  check('ipo_calendar_refresh 目标日严格为下一工作日（不随凌晨前移漂移）', () => {
    assert.strictEqual(slots.expectedDataDate('ipo_calendar_refresh', '2026-11-27'), '2026-11-30');
    assert.strictEqual(slots.expectedDataDate('ipo_calendar_refresh', '2026-11-26'), '2026-11-27');
  });

  check('港开 A 休的次日凌晨允许生成港股槽位（CN 口径则拒绝）', () => {
    const holidays = require('../config/holidays.json');
    const list2026 = (holidays.years && holidays.years['2026']) || [];
    const weekdayHoliday = list2026.find(date => {
      const day = new Date(`${date}T00:00:00Z`).getUTCDay();
      return day >= 1 && day <= 5;
    });
    assert.ok(weekdayHoliday, '2026 年应至少有一个工作日的休市日用于本反例');
    const next = new Date(`${weekdayHoliday}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const runDay = next.toISOString().slice(0, 10);
    const hkDefinition = definitionOf('hk_stock_eod_sync');
    assert.strictEqual(slots.isSlotDayAllowed(runDay, hkDefinition), true, '港股任务必须按港交所日历判断前一交易日');
    assert.strictEqual(slots.isSlotDayAllowed(runDay, { afterTradingDay: true, weekdays: true }), false,
      'CN 交易日口径在 A 股休市时应拒绝，反例才能证明两套日历不同');
  });

  check('JOB_CONVERGENCE_ENABLED 默认开启，显式 0 才回退', () => {
    const backup = process.env.JOB_CONVERGENCE_ENABLED;
    try {
      delete process.env.JOB_CONVERGENCE_ENABLED;
      assert.strictEqual(definitions.jobConvergenceEnabled(), true);
      process.env.JOB_CONVERGENCE_ENABLED = '1';
      assert.strictEqual(definitions.jobConvergenceEnabled(), true);
      process.env.JOB_CONVERGENCE_ENABLED = '0';
      assert.strictEqual(definitions.jobConvergenceEnabled(), false);
    } finally {
      if (backup === undefined) delete process.env.JOB_CONVERGENCE_ENABLED;
      else process.env.JOB_CONVERGENCE_ENABLED = backup;
    }
  });

  check('周一/节后首日排周末套利公告，周二至周六不重复排；交易日傍晚排打新前置', () => {
    const def = definitionOf('exchange_announcements_sync');
    assert.ok(Array.isArray(def.additionalSchedules) && def.additionalSchedules.length === 3, '应声明 3 项附加排程');
    const weekend = def.additionalSchedules.find(item => item.mode === 'weekend_arbitrage');
    const evening = def.additionalSchedules.find(item => item.mode === 'ipo_evening');
    const enrich = def.additionalSchedules.find(item => item.mode === 'ipo_evening_enrichment');
    assert.ok(weekend && weekend.onlyAfterNonTradingDay === true && weekend.hour === 1 && weekend.minute === 45);
    assert.ok(evening && evening.hour === 17 && evening.minute === 30 && evening.afterTradingDay === false);
    assert.ok(enrich && enrich.hour === 19 && enrich.minute === 30 && enrich.afterTradingDay === false);
    // 2026-11-30 为周一（前一日周日休市）：仅周一触发 weekend_arbitrage
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-30', { ...def, ...weekend }), true, '周一应触发周末套利公告');
    assert.strictEqual(slots.isSlotDayAllowed('2026-12-01', { ...def, ...weekend }), false, '周二已有 core 凌晨公告，不得重复触发 weekend_arbitrage');
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-28', { ...def, ...weekend }), false, '周六非交易日不得触发 weekend_arbitrage');
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-29', { ...def, ...weekend }), false, '周日非交易日不得触发 weekend_arbitrage');
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-30', { ...def, ...evening }), true, '交易日傍晚应触发 ipo_evening');
    assert.strictEqual(slots.isSlotDayAllowed('2026-11-28', { ...def, ...evening }), false, '周六不得触发 ipo_evening');
    assert.deepStrictEqual(def.modeDatasetDependencies.ipo_evening, [], '傍晚打新前置不得被前日 bond_master 阻塞');
    assert.deepStrictEqual(def.modeDatasetDependencies.weekend_arbitrage, [], '周一周末套利不得被前日 bond_master 阻塞');
  });

  check('收敛后在役旧任务手工补跑不再被已收敛任务码阻塞', () => {
    const backup = process.env.JOB_CONVERGENCE_ENABLED;
    const legacy = definitionOf('bond_safety_refresh');
    const slot = { job_code: 'bond_safety_refresh', request_payload: { mode: 'core' } };
    try {
      process.env.JOB_CONVERGENCE_ENABLED = '1';
      assert.deepStrictEqual(slots.scheduledDependenciesFor(legacy, slot), [],
        '旧任务的任务码依赖已由新任务数据集依赖承接，手工补跑不得永久阻塞');
      process.env.JOB_CONVERGENCE_ENABLED = '0';
      assert.deepStrictEqual(slots.scheduledDependenciesFor(legacy, slot), ['convertible_bond_universe_refresh'],
        '回退时必须恢复原任务码依赖');
    } finally {
      if (backup === undefined) delete process.env.JOB_CONVERGENCE_ENABLED;
      else process.env.JOB_CONVERGENCE_ENABLED = backup;
    }
  });
}

async function clearScheduleFixtures() {
  await pool.query(
    `DELETE FROM ops.job_schedule_slots
      WHERE business_date >= $1::date AND business_date <= $2::date`,
    [SCHEDULE_DATES[0], SCHEDULE_DATES[1]],
  );
}

async function scheduledCodesOn(date) {
  const { rows } = await pool.query(
    `SELECT DISTINCT job_code FROM ops.job_schedule_slots
      WHERE (scheduled_for AT TIME ZONE 'Asia/Shanghai')::date = $1::date`,
    [date],
  );
  return rows.map(row => row.job_code);
}

async function scheduleSwitchChecks() {
  const backup = process.env.JOB_CONVERGENCE_ENABLED;
  const { invalidateMarketStateCache } = require('../services/marketState');
  let seededHkCalendar = false;
  try {
    // 空库 CI 的 market.trade_calendar 不一定预置 2027-01-15 港交所开市日，显式夹具准备并在 finally 还原。
    const existingHk = await pool.query(
      `SELECT 1 FROM market.trade_calendar WHERE exchange = 'HKEX' AND trade_date = '2027-01-15'::date LIMIT 1`,
    );
    if (!existingHk.rows.length) {
      await pool.query(
        `INSERT INTO market.trade_calendar (exchange, trade_date, is_open, raw_payload)
         VALUES ('HKEX', '2027-01-15'::date, true, '{"source":"test_fixture"}'::jsonb)
         ON CONFLICT (exchange, trade_date) DO NOTHING`,
      );
      seededHkCalendar = true;
    }
    invalidateMarketStateCache({ market: 'HK' });
    await clearScheduleFixtures();
    process.env.JOB_CONVERGENCE_ENABLED = '1';
    await slots.syncScheduleSlots(new Date('2027-01-16T10:00:00+08:00'));
    const converged = await scheduledCodesOn('2027-01-16');
    for (const code of CONVERGED) {
      assert.ok(converged.includes(code), `收敛开启时 ${code} 未生成计划槽`);
    }
    for (const code of SUPERSEDED) {
      assert.ok(!converged.includes(code), `收敛开启时旧任务 ${code} 不得再自动排槽`);
    }

    await clearScheduleFixtures();
    process.env.JOB_CONVERGENCE_ENABLED = '0';
    await slots.syncScheduleSlots(new Date('2027-01-16T10:00:00+08:00'));
    const legacy = await scheduledCodesOn('2027-01-16');
    for (const code of CONVERGED) {
      assert.ok(!legacy.includes(code), `回退时新任务 ${code} 不得排程`);
    }
    assert.ok(legacy.includes('bond_safety_refresh'), '回退时必须恢复旧排程（bond_safety_refresh）');
    assert.ok(legacy.includes('convertible_bond_universe_refresh'), '回退时必须恢复旧排程（convertible_bond_universe_refresh）');

    process.env.JOB_CONVERGENCE_ENABLED = '1';
    await clearScheduleFixtures();
    await slots.syncScheduleSlots(new Date('2027-01-15T10:00:00+08:00'));
    const weekday = await scheduledCodesOn('2027-01-15');
    for (const code of ['market_close:A股', 'market_close:可转债', 'market_close:LOF/ETF']) {
      assert.ok(weekday.includes(code), `波次一 ${code} 必须保持原有交易日排程`);
    }
  } finally {
    if (backup === undefined) delete process.env.JOB_CONVERGENCE_ENABLED;
    else process.env.JOB_CONVERGENCE_ENABLED = backup;
    await clearScheduleFixtures();
    if (seededHkCalendar) {
      await pool.query(`DELETE FROM market.trade_calendar WHERE exchange = 'HKEX' AND trade_date = '2027-01-15'::date`).catch(() => {});
      invalidateMarketStateCache({ market: 'HK' });
    }
  }
}

function fakeSuccess(mode, datasets, partitionDate) {
  const diagnostics = {};
  // 严格质量数据集（ipo_history / bond_redemption_events 等）的发布门禁要求 quality_status=passed。
  for (const code of datasets) diagnostics[code] = { partition_row_count: 1, coverage_status: 'complete', quality_status: 'passed', query_status: 'success' };
  return { ok: true, mode, status: 'succeeded', stageComplete: true, dataAsOf: partitionDate, partitionKey: partitionDate, publishDatasetCodes: datasets, datasetDiagnostics: diagnostics };
}

async function clearDatasetFixtures(date) {
  await pool.query(
    `DELETE FROM ops.dataset_partitions
      WHERE partition_key = $1::date AND dataset_code = ANY($2::text[])`,
    [date, ['bond_master', 'bond_daily', 'stock_financial_reports', 'arbitrage_cases', 'stock_cash_dividend_facts',
      'stock_swap_settlements', 'bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events',
      'ipo_history', 'bond_valuation', 'bond_analysis_snapshot', 'bond_safety_snapshot']],
  );
}

async function failureIsolationChecks() {
  const target = '2027-01-15';
  await clearDatasetFixtures(target);
  try {
    await checkAsync('现金分红失败不阻断换股结算', async () => {
      const calls = [];
      const result = await convergence.runExchangeAnnouncementsSync('test', '2027-01-16', { targetTradeDate: target }, async (code, reason, businessDate, context) => {
        calls.push(`${code}:${context.mode}`);
        if (context.mode === 'cash_dividends') throw new Error('模拟现金分红失败');
        if (code === 'convertible_bond_announcement_history_sync') return fakeSuccess('core', ['bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events'], target);
        if (code === 'ipo_history_sync') return fakeSuccess('core', ['ipo_history'], target);
        if (context.mode === 'stock_swap_settle') return fakeSuccess('stock_swap_settle', ['stock_swap_settlements'], target);
        return fakeSuccess('core', ['arbitrage_cases'], target);
      });
      assert.ok(calls.includes('arbitrage_sync:cash_dividends'), '现金分红阶段必须执行');
      assert.ok(calls.includes('arbitrage_sync:stock_swap_settle'), '现金分红失败时换股结算仍必须执行');
      assert.ok(calls.indexOf('arbitrage_sync:cash_dividends') < calls.indexOf('arbitrage_sync:stock_swap_settle'), '顺序必须先分红后结算');
      assert.deepStrictEqual(result.failedDatasets, ['stock_cash_dividend_facts']);
      assert.strictEqual(result.ok, false);
      assert.ok(result.stageSummaries.some(item => item.stage === 'stock_swap_settle' && item.status === 'succeeded'));
    });

    await checkAsync('套利案件失败时才跳过换股结算（依赖方向正确）', async () => {
      const calls = [];
      const result = await convergence.runExchangeAnnouncementsSync('test', '2027-01-16', { targetTradeDate: target }, async (code, reason, businessDate, context) => {
        calls.push(`${code}:${context.mode}`);
        if (context.mode === 'core' && code === 'arbitrage_sync') throw new Error('模拟套利案件失败');
        if (code === 'convertible_bond_announcement_history_sync') return fakeSuccess('core', ['bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events'], target);
        if (code === 'ipo_history_sync') return fakeSuccess('core', ['ipo_history'], target);
        return fakeSuccess(context.mode, ['stock_cash_dividend_facts'], target);
      });
      assert.ok(!calls.includes('arbitrage_sync:stock_swap_settle'), '案件未成功时换股结算必须跳过');
      assert.ok(result.failedDatasets.includes('arbitrage_cases'));
      assert.ok(result.failedDatasets.includes('stock_swap_settlements'));
    });

    await checkAsync('安全评分失败不回滚已发布估值分区', async () => {
      const result = await convergence.runBondAnalyticsRefresh('test', '2027-01-16', { targetTradeDate: target }, async (code) => {
        if (code === 'bond_safety_refresh') throw new Error('模拟安全评分失败');
        return fakeSuccess('core', ['bond_valuation', 'bond_analysis_snapshot'], target);
      });
      assert.deepStrictEqual(result.failedDatasets, ['bond_safety_snapshot']);
      assert.strictEqual(result.ok, false);
      assert.ok(result.stageSummaries.some(item => item.stage === 'bond_valuation' && item.status === 'succeeded'));
      const { rows } = await pool.query(
        `SELECT dataset_code, status FROM ops.dataset_partitions
          WHERE partition_key = $1::date AND dataset_code = ANY($2::text[]) ORDER BY dataset_code`,
        [slots.expectedDataDate('bond_analytics_refresh', '2027-01-16'), ['bond_valuation', 'bond_analysis_snapshot', 'bond_safety_snapshot']],
      );
      assert.deepStrictEqual(rows.map(row => row.dataset_code), ['bond_analysis_snapshot', 'bond_valuation'], '估值分区必须保持已发布');
      assert.ok(rows.every(row => row.status === 'published'));
    });

    await checkAsync('个股分析 CN 失败不回滚 HK/选股轻量归档', async () => {
      const result = await convergence.runStockAnalyticsRefresh('test', '2027-01-16', {}, async (code, reason, businessDate, context) => {
        if (context.mode === 'core') throw new Error('模拟 CN 个股分析失败');
        return { ok: true, mode: context.mode, status: 'succeeded', stageComplete: true, stageCompletedKind: 'archive_light_completed', dataAsOf: '2027-01-15' };
      });
      assert.strictEqual(result.ok, false);
      assert.ok(result.failedDatasets.includes('stock_analysis_snapshot'));
      const selection = result.stageSummaries.find(item => item.stage === 'selection_archive_light');
      assert.ok(selection && selection.status === 'succeeded', '选股轻量归档必须独立完成');
      const hk = result.stageSummaries.find(item => item.stage === 'stock_analysis_hk');
      assert.ok(hk && ['succeeded', 'skipped'].includes(hk.status), 'HK 分析不得因 CN 失败而失败');
    });

    // 失败归属不能拿阶段声明兜底：未启用的影子分区和本轮已发布的正式分区都不是缺口，
    // 否则一条 HK 未就绪会被放大成 6 个数据集故障并凭虚假缺口触发数据集熔断。
    await checkAsync('子阶段失败只记自报清单，不放大到全部声明数据集', async () => {
      // 只给"本轮实际尝试的数据集"，不给 failedDatasets：这正是兜底分支的入口。
      const result = await convergence.runStockAnalyticsRefresh('test', '2027-01-16', {}, async (code, reason, businessDate, context) => {
        if (context.mode === 'selection_archive_light') {
          return {
            ok: false, status: 'partial', error: 'selection_archive_light_partial',
            publishDatasetCodes: ['stock_selection_daily_cn', 'stock_selection_daily_hk',
              'stock_selection_weekly_cn', 'stock_selection_weekly_hk'],
          };
        }
        return fakeSuccess(context.mode, ['stock_analysis_snapshot'], target);
      });
      assert.deepStrictEqual(result.failedDatasets, ['stock_selection_daily_cn', 'stock_selection_daily_hk',
        'stock_selection_weekly_cn', 'stock_selection_weekly_hk'],
      '失败数据集只能取本轮实际尝试的集合');
      assert.ok(!result.failedDatasets.includes('stock_selection_shadow_cn'), '未启用的影子数据集不得计入失败');
      assert.ok(!result.failedDatasets.includes('stock_selection_shadow_hk'), '未启用的影子数据集不得计入失败');
      assert.strictEqual(result.ok, false);
    });

    await checkAsync('子阶段自报失败清单优先于阶段声明', async () => {
      const result = await convergence.runStockAnalyticsRefresh('test', '2027-01-16', {}, async (code, reason, businessDate, context) => {
        if (context.mode === 'selection_archive_light') {
          return {
            ok: false, status: 'partial', error: 'selection_archive_light_partial',
            failedDatasets: ['stock_selection_daily_hk', 'stock_selection_weekly_hk'],
            publishDatasetCodes: ['stock_selection_daily_cn', 'stock_selection_daily_hk',
              'stock_selection_weekly_cn', 'stock_selection_weekly_hk'],
          };
        }
        return fakeSuccess(context.mode, ['stock_analysis_snapshot'], target);
      });
      assert.deepStrictEqual(result.failedDatasets, ['stock_selection_daily_hk', 'stock_selection_weekly_hk'],
        '有精确失败清单时不得回退到整个尝试集合');
      assert.ok(!result.failedDatasets.includes('stock_selection_daily_cn'), '本轮已发布的 CN 分区不得计入失败');
      assert.strictEqual(result.ok, false);
    });

    await checkAsync('选股归档未就绪按等待处理，不写数据集失败', async () => {
      const refresh = require('../jobs/stockAnalysisRefresh');
      const selectionService = require('../services/stockSelectionService');
      const originRunPeriodic = selectionService.runPeriodic;
      const originResolveTarget = selectionService.resolvePeriodTarget;
      try {
        selectionService.runPeriodic = async () => ({
          ok: true, status: 'not_ready', reason: 'selection_not_ready',
          nextCheckAt: '2027-01-18T01:05:00.000Z', runId: null,
        });
        selectionService.resolvePeriodTarget = async ({ periodType, date }) => (periodType === 'quarter'
          ? { asOfDate: '2027-03-31', reason: 'period_not_finished' }
          : { asOfDate: date, periodKey: (periodType === 'week' ? 'W:' : 'D:') + date, periodStart: date, periodEnd: date, reason: null });
        const result = await refresh.runSelectionArchiveLight('test', { targetDate: '2027-01-15' });
        assert.strictEqual(result.ok, true, '未就绪不得判为任务失败');
        assert.strictEqual(result.status, 'partial');
        assert.deepStrictEqual(result.failedDatasets, [], '未就绪不得写数据集失败');
        assert.ok(result.notReadyDatasets.length > 0, '必须记录未就绪数据集');
        assert.strictEqual(result.waitReason, 'selection_not_ready');
        assert.strictEqual(result.nextCheckAt, '2027-01-18T01:05:00.000Z', '必须透传下一次复查时刻');
        assert.ok(Object.values(result.datasetDiagnostics).every(item => item.query_status === 'not_run'),
          '未就绪不得标成接口失败');
      } finally {
        selectionService.runPeriodic = originRunPeriodic;
        selectionService.resolvePeriodTarget = originResolveTarget;
      }
    });

    await checkAsync('选股归档真失败仍上报对应数据集，不含影子', async () => {
      const refresh = require('../jobs/stockAnalysisRefresh');
      const selectionService = require('../services/stockSelectionService');
      const originRunPeriodic = selectionService.runPeriodic;
      const originResolveTarget = selectionService.resolvePeriodTarget;
      try {
        selectionService.runPeriodic = async ({ market }) => {
          if (String(market).toUpperCase() === 'HK') throw new Error('模拟港股选股失败');
          return { ok: true, status: 'daily_recorded', runId: null, selectedCount: 1, stageCompletedKind: 'daily_recorded' };
        };
        selectionService.resolvePeriodTarget = async ({ periodType, date }) => (periodType === 'quarter'
          ? { asOfDate: '2027-03-31', reason: 'period_not_finished' }
          : { asOfDate: date, periodKey: (periodType === 'week' ? 'W:' : 'D:') + date, periodStart: date, periodEnd: date, reason: null });
        const result = await refresh.runSelectionArchiveLight('test', { targetDate: '2027-01-15' });
        assert.strictEqual(result.ok, false);
        assert.ok(result.failedDatasets.includes('stock_selection_daily_hk'), '港股日度失败必须上报');
        assert.ok(result.failedDatasets.includes('stock_selection_weekly_hk'), '港股周度失败必须上报');
        assert.ok(!result.failedDatasets.some(code => code.includes('shadow')), '未启用的影子数据集不得上报');
        assert.ok(!result.failedDatasets.some(code => code.endsWith('_cn')), 'CN 成功项不得上报');
      } finally {
        selectionService.runPeriodic = originRunPeriodic;
        selectionService.resolvePeriodTarget = originResolveTarget;
      }
    });

    // 每日全市场港股当日快照：选股就绪要的是 T 日当天的行情与 PB。
    // 快照没补齐必须让该阶段记失败触发续跑，但不得阻断同任务里的 PB 投影与后续阶段。
    await checkAsync('港股日终包含当日快照阶段，失败不阻断估值投影', async () => {
      let snapshotCalls = 0;
      const result = await convergence.runHkStockEodSync('test', '2027-01-16', {
        targetTradeDate: '2027-01-15',
        hkSnapshotSync: async ({ asOfDate }) => {
          snapshotCalls += 1;
          assert.strictEqual(asOfDate, '2027-01-15', '当日快照必须用目标交易日，不用执行日');
          return { ok: false, status: 'partial', reason: 'hk_daily_bar_gap', targetCount: 10, missingBarAfter: 1 };
        },
        pbProjectionSync: { safeSyncValuations: async () => ({ ok: true, synced: 0 }) },
      }, async (code, reason, businessDate, context) => fakeSuccess(context.mode, ['hk_trade_calendar'], '2027-01-15'));
      assert.strictEqual(snapshotCalls, 1, '港股日终必须调用当日快照补齐');
      const snap = result.stageSummaries.find(item => item.stage === 'hk_close_snapshot');
      assert.ok(snap && snap.status === 'failed', '快照未补齐时该阶段必须记失败以触发续跑');
      const pb = result.stageSummaries.find(item => item.stage === 'pb_projection');
      assert.ok(pb && pb.status === 'succeeded', '快照失败不得阻断 PB 投影');
    });

    // F-04：新股补月失败必须让日终阶段失败并进入续跑，不得被上游估值同步的 ok 覆盖成成功。
    await checkAsync('日终新股补月失败必须上报阶段失败并保留待续跑', async () => {
      const result = await convergence.runHkStockEodSync('test', '2027-01-16', {
        targetTradeDate: '2027-01-15',
        hkSnapshotSync: async () => ({ ok: true }),
        pbProjectionSync: {
          safeSyncValuations: async () => ({ ok: true, dates: ['2027-01-15'] }),
          safeSyncStaleListDateSummaries: async () => ({ ok: true }),
          safeEnsureRecentListedCoverage: async () => ({ ok: false, error: 'simulated coverage failure' }),
        },
      }, async (code, reason, businessDate, context) => fakeSuccess(context.mode, ['hk_trade_calendar'], '2027-01-15'));
      const pb = result.stageSummaries.find(item => item.stage === 'pb_projection');
      assert.ok(pb && pb.status === 'failed', '补月失败必须让 PB 投影阶段失败');
      assert.strictEqual(result.ok, false, '补月失败时整个日终不得判成功');
      assert.ok(Array.isArray(result.pendingStages) && result.pendingStages.includes('pb_projection'),
        '失败的补月阶段必须进入待续跑清单');
    });

    // F-04（A-16）：A 股日终同样必须把补月失败上报为阶段失败并保留续跑，不能被上游估值同步的 ok 掩盖。
    await checkAsync('A 股日终新股补月失败必须上报阶段失败并保留待续跑', async () => {
      const cnStubDatasets = ['bond_master', 'bond_daily', 'stock_daily', 'stock_valuation', 'stock_adj_factor',
        'stock_suspend_calendar', 'repo_daily_rates', 'stock_financial_reports', 'index_daily', 'market_volatility'];
      const stageDatasets = (code, context) => {
        if (context && context.mode === 'selection_inputs') return [];
        if (code === 'convertible_bond_universe_refresh') {
          return ['bond_master', 'bond_daily', 'stock_daily', 'stock_valuation', 'stock_adj_factor',
            'stock_suspend_calendar', 'repo_daily_rates'];
        }
        if (code === 'company_financial_incremental_sync') return ['stock_financial_reports'];
        if (code === 'index_recent') return ['index_daily'];
        if (code === 'market_volatility_sync') return ['market_volatility'];
        return [];
      };
      const run = (coverage) => convergence.runCnStockEodSync('test', '2027-01-16', {
        targetTradeDate: target,
        pbProjectionSync: {
          safeSyncValuations: async () => ({ ok: true, dates: [target] }),
          safeSyncStaleListDateSummaries: async () => ({ ok: true }),
          safeEnsureRecentListedCoverage: async () => coverage,
        },
      }, async (code, reason, businessDate, context) => fakeSuccess(context.mode, stageDatasets(code, context), target));
      try {
        const failed = await run({ ok: false, error: 'simulated coverage failure' });
        const pbFailed = failed.stageSummaries.find(item => item.stage === 'pb_projection');
        assert.ok(pbFailed && pbFailed.status === 'failed', 'A 股补月失败必须让 PB 投影阶段失败');
        assert.strictEqual(failed.ok, false, 'A 股补月失败时整个日终不得判成功');
        assert.ok(Array.isArray(failed.pendingStages) && failed.pendingStages.includes('pb_projection'),
          'A 股失败的补月阶段必须进入待续跑清单');
        // 成功对照：解除故障后再次执行必须判成功且不留下待续跑阶段。
        const retried = await run({ ok: true, rows: 1 });
        const pbOk = retried.stageSummaries.find(item => item.stage === 'pb_projection');
        assert.ok(pbOk && pbOk.status === 'succeeded', '补月恢复后 PB 投影阶段必须成功');
        assert.strictEqual(retried.ok, true,
          '补月恢复后 A 股日终必须判成功，实际错误：' + JSON.stringify(retried.error || retried.stageSummaries.filter(i => i.status === 'failed')));
        assert.ok(!(retried.pendingStages || []).includes('pb_projection'), '恢复后不得残留待续跑阶段');
      } finally {
        await pool.query(
          'DELETE FROM ops.dataset_partitions WHERE partition_key = $1::date AND dataset_code = ANY($2::text[])',
          [target, cnStubDatasets],
        ).catch(() => {});
      }
    });

    // 港股当日快照服务本体：只补当日缺口，停牌/无成交标的由目标池口径排除，不判失败。
    await checkAsync('港股当日快照只补当日缺口并按目标池口径判完成', async () => {
      const sync = require('../services/stockSelectionInputsSync');
      let missingCalls = 0;
      const result = await sync.syncHkTargetDaySnapshot({
        asOfDate: '2027-01-15',
        deps: {
          listHkReadyTargetCodes: async () => ['00001.HK', '00002.HK'],
          listCodesMissingDailyBar: async () => { missingCalls += 1; return missingCalls === 1 ? ['00001.HK'] : []; },
          resolveInstrumentsByCodes: async () => [{ code: '00001.HK', instrumentId: 1 }, { code: '00002.HK', instrumentId: 2 }],
          readStockDailySeries: async () => [{ trade_date: '20270115', close: 10 }],
          writeHkBars: async () => 1,
          resolveBatchFsTableTypes: async () => new Map([['00001.HK', 'non_financial'], ['00002.HK', 'non_financial']]),
          collectHkValuationSnapshot: async () => ({ supported: true, written: 1, filledCodes: new Set(['00002.HK']), gaps: { missingCodes: [] } }),
          store: { sourceIds: async () => ({ lixinger_official: 1 }) },
        },
      });
      assert.strictEqual(result.targetCount, 2, '目标池必须用当日可评估口径');
      assert.strictEqual(result.missingBarBefore, 1, '必须先挑出当日缺 K 线的代码');
      assert.strictEqual(result.filledBars, 1, '缺 K 线的代码必须逐只补齐');
      assert.strictEqual(result.missingBarAfter, 0, '补齐后当日行情缺口必须归零');
      assert.strictEqual(result.valuationWritten, 1, '当日估值必须批量写入');
      assert.strictEqual(result.ok, true, '当日行情补齐且快照无报错时必须判完成');

      const emptyPool = await sync.syncHkTargetDaySnapshot({
        asOfDate: '2027-01-15',
        deps: { listHkReadyTargetCodes: async () => [] },
      });
      assert.strictEqual(emptyPool.ok, false);
      assert.strictEqual(emptyPool.reason, 'hk_target_pool_empty', '目标池为空必须显式留证，不能当成功');
    });

    await checkAsync('续跑只重试 pendingStages，已成功子阶段不重复执行', async () => {
      const calls = [];
      const result = await convergence.runExchangeAnnouncementsSync('test', '2027-01-16',
        { targetTradeDate: target, pendingStages: ['cash_dividends'] }, async (code, reason, businessDate, context) => {
          calls.push(`${code}:${context.mode}`);
          return fakeSuccess(context.mode, context.mode === 'cash_dividends' ? ['stock_cash_dividend_facts'] : ['arbitrage_cases'], target);
        });
      assert.deepStrictEqual(calls, ['arbitrage_sync:cash_dividends'], '续跑不得重跑已成功阶段');
      assert.strictEqual(result.ok, true);
      assert.ok(result.stageSummaries.some(item => item.stage === 'arbitrage_cases' && item.reason === 'already_completed'));
    });
  } finally {
    await clearDatasetFixtures(target);
  }
}

// ---------------- LEGACY_JOB_ALIAS_MAP 回归 ----------------
const ALIAS_LEGACY_SLOT = 990001;
const ALIAS_BASE_DATE = '2030-01-09';

async function resetAliasFixtures() {
  await pool.query(
    `DELETE FROM ops.job_schedule_slots WHERE slot_id = ANY($1::bigint[]) OR (job_code = ANY($2::text[]) AND business_date BETWEEN '2030-01-01' AND '2030-02-28')`,
    [[ALIAS_LEGACY_SLOT, ALIAS_LEGACY_SLOT + 1], ['bond_analytics_refresh', 'bond_safety_refresh', 'market_close:A股', 'hk_rate']],
  );
  await pool.query(
    `DELETE FROM ops.dataset_partitions WHERE partition_key BETWEEN '2030-01-01' AND '2030-02-28'
        AND dataset_code = ANY($1::text[])`,
    [['bond_valuation', 'bond_analysis_snapshot', 'bond_safety_snapshot']],
  );
}

async function insertLegacySlot(slotId, jobCode, businessDate, payload) {
  await pool.query(
    `INSERT INTO ops.job_schedule_slots (slot_id, job_code, scheduled_for, business_date, trigger_type, status, request_payload)
     VALUES ($1, $2, ($3::date + time '08:30') AT TIME ZONE 'Asia/Shanghai', $3::date, 'scheduled', 'failed', $4::jsonb)`,
    [slotId, jobCode, businessDate, JSON.stringify(payload || { mode: 'core' })],
  );
}

async function insertSuccessorSlot(slotId, jobCode, businessDate, dataAsOf, status = 'succeeded') {
  await pool.query(
    `INSERT INTO ops.job_schedule_slots (slot_id, job_code, scheduled_for, business_date, trigger_type, status, data_as_of, result_summary)
     VALUES ($1, $2, ($3::date + time '02:30') AT TIME ZONE 'Asia/Shanghai', $3::date, 'scheduled', $4, $5::date, '{}'::jsonb)`,
    [slotId, jobCode, businessDate, status, dataAsOf],
  );
}

function aliasAlert(alertType = 'failure') {
  return {
    alert_id: 1,
    job_code: 'bond_safety_refresh',
    alert_type: alertType,
    scope_type: 'slot',
    scope_key: String(ALIAS_LEGACY_SLOT),
    slot_id: ALIAS_LEGACY_SLOT,
    last_seen_at: '2030-01-09T04:00:00.000Z',
  };
}

async function legacyAliasChecks() {
  check('LEGACY_JOB_ALIAS_MAP 覆盖 9 组映射 + 不变家族', () => {
    assert.strictEqual(recovery.LEGACY_JOB_ALIAS_GROUPS.length, 9);
    const map = recovery.LEGACY_JOB_ALIAS_MAP;
    assert.ok(map['convertible_bond_universe_refresh|core'].successors.some(item => item.jobCode === 'cn_stock_eod_sync'));
    assert.ok(map['company_financial_incremental_sync|selection_inputs:HK'].successors.some(item => item.jobCode === 'hk_stock_eod_sync'));
    assert.ok(map['company_financial_incremental_sync|selection_inputs:CN'].successors.some(item => item.jobCode === 'cn_stock_eod_sync'));
    assert.ok(map['hk_trade_rules_sync|core'].successors.some(item => item.jobCode === 'hk_stock_eod_sync'));
    assert.ok(map['index_recent|core'].successors.some(item => item.jobCode === 'cn_stock_eod_sync'));
    assert.ok(map['arbitrage_sync|core'].successors.some(item => item.jobCode === 'exchange_announcements_sync'));
    assert.ok(map['stock_analysis_refresh|selection_archive_light'].successors.some(item => item.jobCode === 'stock_analytics_refresh'));
    assert.ok(map['storage_retention|core'].successors.some(item => item.jobCode === 'system_retention'));
    for (const code of ['market_close:A股', 'hk_rate', 'nav_snapshot', 'ipo_calendar_refresh', 'holiday_sync']) {
      assert.ok(map[`${code}|*`] && map[`${code}|*`].unchanged, `${code} 必须登记为任务码不变`);
      assert.strictEqual(recovery.legacyJobAlias(code, 'core').unchanged, true, `${code} 不得套用别名归档`);
    }
  });

  await resetAliasFixtures();
  try {
    await checkAsync('同数据集分区已发布且质量通过才允许归档', async () => {
      await insertLegacySlot(ALIAS_LEGACY_SLOT, 'bond_safety_refresh', ALIAS_BASE_DATE);
      const partitionKey = slots.expectedDataDate('bond_analytics_refresh', ALIAS_BASE_DATE);
      for (const code of ['bond_valuation', 'bond_analysis_snapshot', 'bond_safety_snapshot']) {
        await publishDatasetPartition(code, 'CN', {
          partitionKey, dataAsOf: partitionKey, rowCount: 1,
          diagnostics: { quality_status: 'passed', query_status: 'success' },
        });
      }
      const result = await recovery.verifyLegacyAliasEvidence(aliasAlert());
      assert.strictEqual(result.recovered, true);
      assert.strictEqual(result.evidence.mode, 'legacy_alias_dataset_partition');
      assert.strictEqual(result.evidence.successorJobCode, 'bond_analytics_refresh');
      assert.strictEqual(result.evidence.businessDate, ALIAS_BASE_DATE);
      assert.ok(result.evidence.datasets.every(item => item.published));
    });

    await checkAsync('空证据（无分区、无后续成功）拒绝归档', async () => {
      await pool.query('DELETE FROM ops.dataset_partitions WHERE partition_key BETWEEN \'2030-01-01\' AND \'2030-02-28\'');
      const result = await recovery.verifyLegacyAliasEvidence(aliasAlert());
      assert.strictEqual(result.recovered, false);
      assert.strictEqual(result.reason, 'legacy_alias_evidence_insufficient');
    });

    await checkAsync('新任务连续 3 次成功且 data_as_of 达标才允许归档', async () => {
      await insertSuccessorSlot(990101, 'bond_analytics_refresh', '2030-01-10', '2030-01-09');
      await insertSuccessorSlot(990102, 'bond_analytics_refresh', '2030-01-11', '2030-01-10');
      const partial = await recovery.verifyLegacyAliasEvidence(aliasAlert());
      assert.strictEqual(partial.recovered, false, '只有 2 次成功不得归档');

      await insertSuccessorSlot(990103, 'bond_analytics_refresh', '2030-01-12', '2030-01-11');
      const result = await recovery.verifyLegacyAliasEvidence(aliasAlert());
      assert.strictEqual(result.recovered, true);
      assert.strictEqual(result.evidence.mode, 'legacy_alias_three_consecutive_successes');
      assert.strictEqual(result.evidence.requiredCount, 3);
      assert.ok(result.evidence.sequence.every(item => item.dataAsOf && item.expectedDataAsOf && item.dataAsOf >= item.expectedDataAsOf));
    });

    await checkAsync('连续序列最新一条失败即拒绝归档', async () => {
      await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id = ANY($1::bigint[])', [[990101, 990102, 990103]]);
      await insertSuccessorSlot(990104, 'bond_analytics_refresh', '2030-01-10', '2030-01-09');
      await insertSuccessorSlot(990105, 'bond_analytics_refresh', '2030-01-11', '2030-01-10');
      await insertSuccessorSlot(990106, 'bond_analytics_refresh', '2030-01-12', null, 'failed');
      const result = await recovery.verifyLegacyAliasEvidence(aliasAlert());
      assert.strictEqual(result.recovered, false);
    });

    await checkAsync('data_as_of 未达标不得归档（不能拿旧数据日期冒充恢复）', async () => {
      await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id = ANY($1::bigint[])', [[990104, 990105, 990106]]);
      await insertSuccessorSlot(990107, 'bond_analytics_refresh', '2030-01-10', '2030-01-01');
      await insertSuccessorSlot(990108, 'bond_analytics_refresh', '2030-01-11', '2030-01-02');
      await insertSuccessorSlot(990109, 'bond_analytics_refresh', '2030-01-12', '2030-01-03');
      const result = await recovery.verifyLegacyAliasEvidence(aliasAlert());
      assert.strictEqual(result.recovered, false);
    });

    await checkAsync('跨作用域拒绝：任务码不变家族与数据质量告警不参与别名归档', async () => {
      await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id = ANY($1::bigint[])', [[990107, 990108, 990109]]);
      const unchanged = await recovery.verifyLegacyAliasEvidence({ ...aliasAlert(), job_code: 'hk_rate', slot_id: null, scope_type: 'job' });
      assert.strictEqual(unchanged, null, '任务码不变不得套用别名');
      const quality = await verifyAlertScope({ ...aliasAlert('data_quality') });
      assert.strictEqual(quality.recovered, false);
      assert.strictEqual(quality.legacyAlias, undefined, 'data_quality 必须走数据集作用域证据');
    });

    await checkAsync('回退开关开启时不使用新任务证据（旧任务仍在排程）', async () => {
      const backup = process.env.JOB_CONVERGENCE_ENABLED;
      process.env.JOB_CONVERGENCE_ENABLED = '0';
      try {
        const result = await recovery.verifyLegacyAliasEvidence(aliasAlert());
        assert.strictEqual(result, null);
      } finally {
        if (backup === undefined) delete process.env.JOB_CONVERGENCE_ENABLED;
        else process.env.JOB_CONVERGENCE_ENABLED = backup;
      }
    });

    await checkAsync('端到端：slot 作用域历史失败告警经映射证据关闭', async () => {
      await insertSuccessorSlot(990110, 'bond_analytics_refresh', '2030-01-13', '2030-01-12');
      await insertSuccessorSlot(990111, 'bond_analytics_refresh', '2030-01-14', '2030-01-13');
      await insertSuccessorSlot(990112, 'bond_analytics_refresh', '2030-01-15', '2030-01-14');
      const verification = await verifyAlertScope(aliasAlert());
      assert.strictEqual(verification.recovered, true);
      assert.strictEqual(verification.evidence.mode, 'legacy_alias_three_consecutive_successes');
      await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id = ANY($1::bigint[])', [[990110, 990111, 990112]]);
    });
  } finally {
    await resetAliasFixtures();
  }
}

// ---------------- 阶段 4 清理脚本回归 ----------------
const PRUNE_TAG = 'PRUNE_' + Date.now().toString(36).toUpperCase();

async function pruneChecks() {
  let strategyId = null;
  const runIds = [];
  try {
    const strategy = await pool.query(
      `INSERT INTO analytics.stock_selection_strategies (strategy_code, market, version, formula_version, content_hash)
       VALUES ($1, 'CN', '1', '1', $1) RETURNING strategy_id`,
      [PRUNE_TAG],
    );
    strategyId = Number(strategy.rows[0].strategy_id);
    const mkRun = async (kind, asOf, selected) => {
      const { rows } = await pool.query(
        `INSERT INTO analytics.stock_selection_runs
           (strategy_id, market, run_kind, as_of_date, knowledge_cutoff, input_hash, selected_count)
         VALUES ($1, 'CN', $2, $3::date, now(), $4, $5) RETURNING run_id`,
        [strategyId, kind, asOf, `${PRUNE_TAG}-${kind}-${asOf}`, selected],
      );
      const runId = Number(rows[0].run_id);
      runIds.push(runId);
      return runId;
    };
    const insertCandidate = (runId, instrumentId) => pool.query(
      `INSERT INTO analytics.stock_selection_candidates (run_id, instrument_id, code, name, filter_status, data_quality_status)
       VALUES ($1, $2, $3, $3, 'passed', 'passed')`,
      [runId, instrumentId, `${PRUNE_TAG}_${instrumentId}`],
    );
    const insertMember = (runId, instrumentId, slotNo) => pool.query(
      `INSERT INTO analytics.stock_selection_portfolio_members
         (run_id, instrument_id, slot_no, weight_in_market_budget, weight_in_equity_target)
       VALUES ($1, $2, $3, 0.03, 0.03)`,
      [runId, instrumentId, slotNo],
    );
    const dailyRun = await mkRun('daily', '2099-01-05', 3);
    for (let index = 1; index <= 5; index += 1) await insertCandidate(dailyRun, 900000 + index);
    for (let index = 1; index <= 3; index += 1) await insertMember(dailyRun, 900000 + index, index);
    const weeklyRun = await mkRun('weekly', '2099-01-06', 1);
    for (let index = 1; index <= 4; index += 1) await insertCandidate(weeklyRun, 900100 + index);
    await insertMember(weeklyRun, 900101, 1);
    const quarterlyRun = await mkRun('quarterly', '2099-03-31', 2);
    for (let index = 1; index <= 2; index += 1) await insertCandidate(quarterlyRun, 900200 + index);
    for (let index = 1; index <= 2; index += 1) await insertMember(quarterlyRun, 900200 + index, index);

    const countCandidates = async () => Number((await pool.query(
      'SELECT COUNT(*)::int AS c FROM analytics.stock_selection_candidates WHERE run_id = ANY($1::bigint[])', [runIds],
    )).rows[0].c);
    const countMembers = async () => Number((await pool.query(
      'SELECT COUNT(*)::int AS c FROM analytics.stock_selection_portfolio_members WHERE run_id = ANY($1::bigint[])', [runIds],
    )).rows[0].c);

    await checkAsync('默认 dry-run 只统计不写库', async () => {
      const before = await countCandidates();
      const code = await prune.main([]);
      assert.strictEqual(code, 0);
      assert.strictEqual(await countCandidates(), before, 'dry-run 不得删除任何行');
    });

    await checkAsync('--execute 只删未入选行，入选行与季度批次全保留', async () => {
      const membersBefore = await countMembers();
      const code = await prune.main(['--execute']);
      assert.strictEqual(code, 0);
      const remaining = await countCandidates();
      // daily 保留 3 行（入选），weekly 保留 1 行，quarterly 2 行不动
      assert.strictEqual(remaining, 6);
      assert.strictEqual(await countMembers(), membersBefore, 'portfolio_members 一行都不能删');
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS broken
           FROM analytics.stock_selection_portfolio_members m
           LEFT JOIN analytics.stock_selection_candidates c
             ON c.run_id = m.run_id AND c.instrument_id = m.instrument_id
          WHERE c.run_id IS NULL AND m.run_id = ANY($1::bigint[])`,
        [runIds],
      );
      assert.strictEqual(rows[0].broken, 0, '入选成员必须仍能 JOIN 到候选行');
      const quarterly = await pool.query(
        'SELECT COUNT(*)::int AS c FROM analytics.stock_selection_candidates WHERE run_id = $1', [quarterlyRun],
      );
      assert.strictEqual(quarterly.rows[0].c, 2, '默认不清理季度批次');
    });

    await checkAsync('NODE_ENV=production 缺少 --allow-production 必须拒绝执行', async () => {
      const backup = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await assert.rejects(() => prune.main(['--execute']), /allow-production/);
      } finally {
        process.env.NODE_ENV = backup;
      }
    });
  } finally {
    if (runIds.length) {
      await pool.query('DELETE FROM analytics.stock_selection_runs WHERE run_id = ANY($1::bigint[])', [runIds]).catch(() => {});
    }
    if (strategyId) {
      await pool.query('DELETE FROM analytics.stock_selection_strategies WHERE strategy_id = $1', [strategyId]).catch(() => {});
    }
  }
}

async function main() {
  await initSchema();

  console.log('\n[A] 契约与排程定义');
  contractChecks();
  console.log('\n[B] 跨日契约');
  crossDayChecks();
  console.log('\n[C] 收敛开关（真实计划槽）');
  await checkAsync('JOB_CONVERGENCE_ENABLED=1/0 槽位收敛与回滚', scheduleSwitchChecks);
  console.log('\n[D] 失败隔离');
  await failureIsolationChecks();
  await checkAsync('线上反馈 #143：exchange_announcements_sync 傍晚打新前置与周末套利模式真实发布目标分区', async () => {
    const calls = [];
    const eveningDate = '2027-01-15';
    const mondayDate = '2027-01-18';
    const cleanup = async () => {
      await pool.query(
        `DELETE FROM ops.dataset_partitions
          WHERE partition_key = ANY($1::date[]) AND dataset_code = ANY($2::text[])`,
        [[eveningDate, mondayDate], [
          'bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events',
          'bond_listing_liquidity', 'ipo_history', 'arbitrage_cases', 'stock_swap_settlements',
        ]],
      );
    };
    await cleanup();
    try {
      const ev = await convergence.runExchangeAnnouncementsSync('scheduled', eveningDate, { mode: 'ipo_evening' }, async (jobCode, reason, businessDate, stageContext) => {
        calls.push(`${jobCode}:${stageContext.mode}`);
        if (jobCode === 'convertible_bond_announcement_history_sync') {
          return fakeSuccess('calendar', ['bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events', 'bond_listing_liquidity'], eveningDate);
        }
        if (stageContext.mode === 'prediction_ready') return fakeSuccess('prediction_ready', [], eveningDate);
        return fakeSuccess('core', ['ipo_history'], eveningDate);
      });
      assert.strictEqual(ev.ok, true);
      assert.strictEqual(ev.mode, 'ipo_evening');
      assert.strictEqual(ev.targetTradeDate, eveningDate, '傍晚前置必须发布 T 日分区以供 ipo_calendar_refresh');
      assert.deepStrictEqual(ev.publishDatasetCodes, [
        'bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events', 'bond_listing_liquidity', 'ipo_history',
      ], 'ipo_evening 必须显式回传本模式实际尝试的数据集清单');
      // 模拟 jobRunnerProcess 收尾必经的 publishJobDatasets 门禁校验：缺 publishDatasetCodes 会触发阶段契约不一致
      await require('../services/datasetPartitionRegistry').publishJobDatasets('exchange_announcements_sync', eveningDate, ev);
      assert.deepStrictEqual(calls, [
        'convertible_bond_announcement_history_sync:calendar',
        'ipo_history_sync:prediction_ready',
        'ipo_history_sync:core',
      ]);
      const { rows: evParts } = await pool.query(
        `SELECT dataset_code, status, is_stale,
                COALESCE(diagnostics->>'quality_status', quality_status) AS quality_status
           FROM ops.dataset_partitions
          WHERE partition_key = $1::date AND dataset_code = ANY($2::text[])`,
        [eveningDate, ['ipo_history', 'bond_issuance_events', 'bond_listing_liquidity']],
      );
      assert.strictEqual(evParts.length, 3, '打新日报依赖的 3 个 T 日分区必须全部发布落库');
      assert.ok(
        evParts.every(r => r.status === 'published' && !r.is_stale && r.quality_status === 'passed'),
        '3 个分区必须已发布且质量为 passed',
      );

      calls.length = 0;
      const enrich = await convergence.runExchangeAnnouncementsSync('scheduled', eveningDate, { mode: 'ipo_evening_enrichment' }, async (jobCode, reason, businessDate, stageContext) => {
        calls.push(`${jobCode}:${stageContext.mode}`);
        return { ok: true, mode: 'enrichment', status: 'succeeded', stageComplete: true, publishDatasetCodes: [] };
      });
      assert.strictEqual(enrich.ok, true);
      assert.strictEqual(enrich.mode, 'ipo_evening_enrichment');
      assert.deepStrictEqual(enrich.publishDatasetCodes, []);
      assert.deepStrictEqual(calls, ['ipo_history_sync:enrichment']);
      await require('../services/datasetPartitionRegistry').publishJobDatasets('exchange_announcements_sync', eveningDate, enrich);

      calls.length = 0;
      const wk = await convergence.runExchangeAnnouncementsSync('scheduled', mondayDate, { mode: 'weekend_arbitrage' }, async (jobCode, reason, businessDate, stageContext) => {
        calls.push(`${jobCode}:${stageContext.mode}`);
        if (stageContext.mode === 'stock_swap_settle') return fakeSuccess('stock_swap_settle', ['stock_swap_settlements'], mondayDate);
        return fakeSuccess('core', ['arbitrage_cases'], mondayDate);
      });
      assert.strictEqual(wk.ok, true);
      assert.strictEqual(wk.mode, 'weekend_arbitrage');
      assert.deepStrictEqual(wk.publishDatasetCodes, ['arbitrage_cases', 'stock_swap_settlements']);
      assert.deepStrictEqual(calls, ['arbitrage_sync:core', 'arbitrage_sync:stock_swap_settle']);
      await require('../services/datasetPartitionRegistry').publishJobDatasets('exchange_announcements_sync', mondayDate, wk);

      const blockedEvening = await convergence.runExchangeAnnouncementsSync('scheduled', '', { mode: 'ipo_evening' }, async () => {
        throw new Error('缺少业务日期时不应执行子阶段');
      });
      assert.strictEqual(blockedEvening.ok, false);
      assert.deepStrictEqual(blockedEvening.publishDatasetCodes, []);
      await require('../services/datasetPartitionRegistry').publishJobDatasets('exchange_announcements_sync', eveningDate, blockedEvening);
    } finally {
      await cleanup();
    }
  });
  await checkAsync('后台告警根因回归：凌晨公告、IPO、分红与换股子阶段使用目标交易日', async () => {
    const scheduledAt = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY();
    const execDate = todayInZone('Asia/Shanghai', scheduledAt);
    const tradeDate = scheduledAt.toISOString().slice(0, 10);
    assert.notStrictEqual(execDate, tradeDate);
    const { normalizeIpoDiagnostics } = require('../jobs/ipoHistorySync');
    const { publishDatasetPartition } = require('../services/datasetPartitions');
    const { publishJobDatasets } = require('../services/datasetPartitionRegistry');
    const cleanup = async () => {
      await pool.query(
        `DELETE FROM ops.dataset_partitions
          WHERE partition_key = ANY($1::date[]) AND dataset_code = ANY($2::text[])`,
        [[tradeDate, execDate], [
          'bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events',
          'ipo_history', 'arbitrage_cases', 'stock_cash_dividend_facts', 'stock_swap_settlements',
        ]],
      );
    };
    await cleanup();
    const ipoFixtureCode = 'IPO_NIGHT_DATE_FIXTURE';
    try {
      await pool.query(`INSERT INTO ipo_history(security_code, security_name, market_code, ipo_date, updated_at)
                        VALUES($1, '凌晨核验夹具', 'CN', '2026-12-07', $2)`, [ipoFixtureCode, tradeDate]);
      const seenArbitrageTargets = {};
      const res = await convergence.runExchangeAnnouncementsSync('scheduled', execDate, { targetTradeDate: tradeDate }, async (jobCode, reason, businessDate, stageContext) => {
        if (jobCode === 'convertible_bond_announcement_history_sync') {
          assert.strictEqual(businessDate, tradeDate, '转债公告必须扫描目标交易日');
          const analysis = require('../services/convertibleBondAnalysis');
          const original = analysis.syncConvertibleBondAnnouncementHistories;
          try {
            analysis.syncConvertibleBondAnnouncementHistories = async ({ toDate }) => {
              assert.strictEqual(toDate, tradeDate, '真实 Runner 必须用目标交易日作为公告扫描终点');
              return fakeSuccess('core', ['bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events'], toDate);
            };
            return await require('../services/jobRunners').runJobByCode(jobCode, reason, businessDate, stageContext);
          } finally {
            analysis.syncConvertibleBondAnnouncementHistories = original;
          }
        }
        if (jobCode === 'ipo_history_sync') {
          assert.strictEqual(businessDate, tradeDate, 'IPO Runner 的核验基准日必须与分区日期相同');
          // 返回 Python 核心同步的诊断形状，不替它预填发布日或覆盖编排器的分区键。
          return normalizeIpoDiagnostics({
            ok: true, mode: 'core', dataAsOf: businessDate, publishDatasetCodes: ['ipo_history'],
            datasetDiagnostics: { ipo_history: { ingestion_run_id: 35668, quality_status: 'passed', target_date: '2026-12-07' } },
          }, businessDate);
        }
        seenArbitrageTargets[stageContext.mode] = stageContext.targetDate;
        if (stageContext.mode === 'cash_dividends') {
          // 真实 cashDividendFacts 行为：按传入的 targetDate 自行发布分区并返回 publishDatasets: false
          const publishKey = stageContext.targetDate || businessDate;
          await publishDatasetPartition('stock_cash_dividend_facts', 'GLOBAL', {
            partitionKey: publishKey, dataAsOf: publishKey, status: 'published', rowCount: 2,
            diagnostics: { quality_status: 'passed', query_status: 'success' },
          });
          return { ok: true, mode: 'cash_dividends', status: 'succeeded', stageComplete: true, dataAsOf: publishKey, publishDatasets: false, publishDatasetCodes: ['stock_cash_dividend_facts'] };
        }
        if (stageContext.mode === 'stock_swap_settle') {
          const publishKey = stageContext.targetDate || businessDate;
          await publishDatasetPartition('stock_swap_settlements', 'GLOBAL', {
            partitionKey: publishKey, dataAsOf: publishKey, status: 'published', rowCount: 0,
            diagnostics: { quality_status: 'passed', verified_no_change: true },
          });
          return { ok: true, mode: 'stock_swap_settle', status: 'succeeded', stageComplete: true, dataAsOf: publishKey, publishDatasets: false, publishDatasetCodes: ['stock_swap_settlements'] };
        }
        return fakeSuccess('core', ['arbitrage_cases'], tradeDate);
      });
      assert.strictEqual(seenArbitrageTargets.core, tradeDate, 'arbitrage_cases 必须收到目标交易日');
      assert.strictEqual(seenArbitrageTargets.cash_dividends, tradeDate, 'cash_dividends 必须收到目标交易日，不得退回执行日');
      assert.strictEqual(seenArbitrageTargets.stock_swap_settle, tradeDate, 'stock_swap_settle 必须收到目标交易日，不得退回执行日');
      assert.strictEqual(res.ok, true, `core 聚合必须成功，实际错误：${res.error || '无'}`);
      assert.deepStrictEqual(res.failedDatasets, []);
      await publishJobDatasets('exchange_announcements_sync', tradeDate, res);
      const { rows: ipoPartitions } = await pool.query(
        `SELECT partition_key::text AS partition_key, status, diagnostics->>'partition_key' AS evidence_date,
                diagnostics->>'target_date' AS disclosure_date, diagnostics->>'quality_status' AS quality
           FROM ops.dataset_partitions
          WHERE dataset_code='ipo_history' AND scope_key='GLOBAL' AND partition_key=ANY($1::date[])`,
        [[tradeDate, execDate]],
      );
      assert.deepStrictEqual(ipoPartitions, [{
        partition_key: tradeDate, status: 'published', evidence_date: tradeDate,
        disclosure_date: '2026-12-07', quality: 'passed',
      }]);

      const mismatchedIpo = normalizeIpoDiagnostics({
        ok: true, mode: 'core', dataAsOf: execDate, publishDatasetCodes: ['ipo_history'],
        datasetDiagnostics: { ipo_history: { ingestion_run_id: 35669, quality_status: 'passed', target_date: '2026-12-07' } },
      }, execDate);
      await assert.rejects(publishJobDatasets('ipo_history_sync', tradeDate, mismatchedIpo), /partition_evidence_date_mismatch/,
        '发布器拒绝用其他日期的通过证据覆盖原分区');
      const { rows: [retainedIpo] } = await pool.query(
        `SELECT diagnostics->>'ingestion_run_id' AS ingestion_run_id FROM ops.dataset_partitions
          WHERE dataset_code='ipo_history' AND scope_key='GLOBAL' AND partition_key=$1::date`, [tradeDate],
      );
      assert.strictEqual(retainedIpo.ingestion_run_id, '35668');
      const { rows } = await pool.query(
        `SELECT dataset_code, partition_key::text AS partition_key, status
           FROM ops.dataset_partitions
          WHERE dataset_code = ANY($1::text[]) AND partition_key = ANY($2::date[])
          ORDER BY dataset_code, partition_key`,
        [['stock_cash_dividend_facts', 'stock_swap_settlements'], [tradeDate, execDate]],
      );
      assert.deepStrictEqual(rows, [
        { dataset_code: 'stock_cash_dividend_facts', partition_key: tradeDate, status: 'published' },
        { dataset_code: 'stock_swap_settlements', partition_key: tradeDate, status: 'published' },
      ], '分红与换股分区必须严格落在目标交易日而非执行日');

      // 破坏性反例：若子阶段错误写到执行日而目标交易日无分区，发布门禁仍必须拦截并产出诊断告警
      await cleanup();
      const bad = await convergence.runExchangeAnnouncementsSync('scheduled', execDate, { targetTradeDate: tradeDate, pendingStages: ['cash_dividends'] }, async (jobCode, reason, businessDate, stageContext) => {
        await publishDatasetPartition('stock_cash_dividend_facts', 'GLOBAL', {
          partitionKey: execDate, dataAsOf: execDate, status: 'published', rowCount: 1,
          diagnostics: { quality_status: 'passed', query_status: 'success' },
        });
        return { ok: true, mode: 'cash_dividends', status: 'succeeded', stageComplete: true, dataAsOf: execDate, publishDatasets: false, publishDatasetCodes: ['stock_cash_dividend_facts'] };
      });
      assert.strictEqual(bad.ok, false, '目标交易日分区缺失时必须拒绝通过');
      assert.deepStrictEqual(bad.failedDatasets, ['stock_cash_dividend_facts']);
      assert.deepStrictEqual(bad.publishDatasetCodes, ['stock_cash_dividend_facts']);
      const { buildDatasetDiagnosticAlerts } = require('../services/jobOrchestrator');
      const diagAlerts = buildDatasetDiagnosticAlerts({ job_code: 'exchange_announcements_sync', business_date: execDate, request_payload: { targetTradeDate: tradeDate } }, bad);
      assert.strictEqual(diagAlerts.length, 1, '失败数据集仍必须产出降级诊断告警');
      assert.strictEqual(diagAlerts[0].scopeKey, `stock_cash_dividend_facts:GLOBAL:${tradeDate}`);
    } finally {
      await pool.query('DELETE FROM ipo_history WHERE security_code=$1', [ipoFixtureCode]);
      await cleanup();
    }
  });
  await checkAsync('线上反馈 #143：stock_analytics_refresh 跨日重试刷新当日 CN 快照，选股仍严格锚定原上一交易日', async () => {
    const calls = [];
    const mockChild = async (jobCode, reason, businessDate, stageContext) => {
      calls.push({ jobCode, businessDate, stageContext });
      return { ok: true, status: 'succeeded', mode: stageContext.mode || 'core' };
    };
    const res = await convergence.runStockAnalyticsRefresh(
      'auto-retry',
      '2026-11-28',
      { now: new Date('2026-11-29T03:00:00+08:00') },
      mockChild,
    );
    assert.strictEqual(res.ok, true);
    const cnCall = calls.find(c => c.stageContext && c.stageContext.mode === 'core');
    const selCall = calls.find(c => c.stageContext && c.stageContext.mode === 'selection_archive_light');
    assert.ok(cnCall && selCall);
    assert.strictEqual(cnCall.stageContext.targetDate, '2026-11-29', '跨日重试 CN 快照日应推进到上海当日避免 historical_target_unsupported');
    assert.strictEqual(selCall.stageContext.targetDate, '2026-11-27', '选股轻量归档目标日必须严格保持原上一交易日 2026-11-27');
  });
  console.log('\n[E] LEGACY_JOB_ALIAS_MAP 历史告警映射');
  await legacyAliasChecks();
  console.log('\n[F] 阶段 4 存量候选清理');
  await pruneChecks();

  console.log(`\n${failures.length ? failures.length + ' 项失败' : '全部通过'}`);
  if (failures.length) {
    for (const item of failures) console.error('  - ' + item);
    process.exitCode = 1;
  }
}

main()
  .catch(error => {
    console.error(error && error.stack || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });

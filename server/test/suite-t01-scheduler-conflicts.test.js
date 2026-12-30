// @test-tier: pure
'use strict';

/**
 * T01 全站后台任务调度冲突测试（14 个业务场景）
 *
 * 读取真实 JOB_DEFINITIONS（全部 41 个任务定义），通过真实 resolveScheduleForDate /
 * isSlotDayAllowed / scheduledDate / expectedDataDate / slotMode / dependenciesForMode
 * 在隔离内存中模拟全场景计划生成与冲突检测。
 * 以后新增任何后台任务都会自动纳入本测试矩阵。
 */

const assert = require('assert');
const { pool } = require('../db/connection');
const { scheduleForDate } = require('../config/hkexAnnualSchedules');
const marketState = require('../services/marketState');
const {
  JOB_DEFINITIONS,
  CONVERGED_JOB_CODES,
  jobConvergenceEnabled,
  getJobDefinition,
} = require('../services/jobDefinitions');
const {
  resolveScheduleForDate,
  isSlotDayAllowed,
  expectedDataDate,
  slotMode,
  dependenciesForMode,
  selectionBusinessKeyOf,
} = require('../services/jobScheduleSlots');

function scheduledDate(dateTextValue, hour, minute) {
  const [year, month, day] = String(dateTextValue).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute, 0));
}
const { createSuiteTracker } = require('./lib/businessCoverage');
const { withEnvVars } = require('./helpers/regression-harness');

const originalQuery = pool.query;

function calendarRow(date) {
  const schedule = scheduleForDate(date);
  if (!schedule) return null;
  return {
    trade_date: date,
    is_open: schedule.isOpen,
    source_code: 'hkex_official_schedule',
    raw_payload: {
      official_schedule: {
        is_open: schedule.isOpen,
        session_type: schedule.sessionType,
        close_time: schedule.closeTime,
        source: 'hkex_official_schedule',
      },
    },
  };
}

function installCalendarStub() {
  pool.query = async (sql, params = []) => {
    if (String(sql).includes('FROM market.trade_calendar') && String(sql).includes("exchange='HKEX'")) {
      const dates = Array.isArray(params[0]) ? params[0] : [params[0]];
      return { rows: dates.map((value) => calendarRow(String(value).slice(0, 10))).filter(Boolean) };
    }
    throw new Error(`T01 禁止未预期数据库查询: ${sql}`);
  };
}

function expandSchedules(definition) {
  const base = [{ hour: definition.hour, minute: definition.minute, mode: definition.mode || 'core' }];
  const extra = Array.isArray(definition.additionalSchedules) ? definition.additionalSchedules : [];
  return [...base, ...extra];
}

// 模拟隔离内存计划表：复现 ops.job_schedule_slots 对 (job_code, scheduled_for) 覆盖与终态保护
function createInMemoryPlanTable() {
  const slots = new Map();
  let seq = 1;
  return {
    slots,
    upsert({ jobCode, scheduledFor, businessDate, mode, triggerType = 'scheduled', payload = {} }) {
      const key = `${jobCode}@@${scheduledFor.toISOString()}`;
      const existing = slots.get(key);
      if (existing) {
        if (existing.status === 'succeeded' || existing.status === 'skipped') {
          return { action: 'preserved_terminal', slot: existing };
        }
        if (existing.mode !== mode) {
          return { action: 'mode_collision', existing, incoming: { jobCode, scheduledFor, mode } };
        }
        return { action: 'idempotent_hit', slot: existing };
      }
      const created = {
        slot_id: seq++,
        job_code: jobCode,
        scheduled_for: scheduledFor,
        business_date: businessDate,
        mode,
        trigger_type: triggerType,
        request_payload: { mode, ...payload },
        status: 'pending',
      };
      slots.set(key, created);
      return { action: 'inserted', slot: created };
    },
  };
}

async function generatePlanForDate(businessDate, options = {}) {
  const table = options.table || createInMemoryPlanTable();
  const convergence = options.convergence !== undefined ? options.convergence : jobConvergenceEnabled();
  const collisions = [];
  const generated = [];

  for (const def of JOB_DEFINITIONS) {
    if (def.manualOnly || def.disabled) continue;
    if (convergence && def.supersededBy) continue;
    if (!convergence && CONVERGED_JOB_CODES.includes(def.jobCode)) continue;
    if (def.intervalMinutes && def.intervalMinutes > 0) continue;

    for (const schedule of expandSchedules(def)) {
      const scheduleDef = { ...def, ...schedule };
      if (scheduleDef.monthly && businessDate.slice(8, 10) !== '01') continue;
      if (!isSlotDayAllowed(businessDate, scheduleDef)) continue;
      marketState.invalidateMarketStateCache({ market: 'HK', businessDate });
      const resolved = await resolveScheduleForDate(def, scheduleDef, businessDate);
      if (!resolved) continue;
      const at = scheduledDate(businessDate, resolved.hour, resolved.minute);
      const mode = resolved.mode || 'core';
      const result = table.upsert({
        jobCode: def.jobCode,
        scheduledFor: at,
        businessDate,
        mode,
        payload: resolved.market ? { market: resolved.market } : {},
      });
      if (result.action === 'mode_collision') {
        collisions.push({
          jobCode: def.jobCode,
          businessDate,
          time: `${String(resolved.hour).padStart(2, '0')}:${String(resolved.minute).padStart(2, '0')}`,
          existingMode: result.existing.mode,
          incomingMode: result.incoming.mode,
        });
      }
      generated.push({ jobCode: def.jobCode, mode, hour: resolved.hour, minute: resolved.minute, scheduledFor: at });
    }
  }
  return { table, generated, collisions };
}

async function main() {
  installCalendarStub();
  const tracker = createSuiteTracker('T01', '全站后台任务调度冲突');

  try {
    // 1. 真实缺陷回归：nav_snapshot 23:30 reconcile 模式不得被 nav-snapshot 策略覆写为 18:30
    await tracker.runScenario('nav_snapshot_reconcile_schedule_preserved', async () => {
      const def = getJobDefinition('nav_snapshot');
      const reconcile = (def.additionalSchedules || []).find((s) => s.mode === 'reconcile');
      assert.ok(reconcile, 'nav_snapshot 必须声明 reconcile 模式');
      marketState.invalidateMarketStateCache({ market: 'HK', businessDate: '2026-12-28' });
      const resolved = await resolveScheduleForDate(def, { ...def, ...reconcile }, '2026-12-28');
      assert.ok(resolved, '正常交易日必须生成 nav_snapshot reconcile 槽位');
      assert.deepStrictEqual(
        [resolved.hour, resolved.minute],
        [23, 30],
        `nav_snapshot reconcile 被覆写为 ${resolved.hour}:${resolved.minute}，与 core(18:30) 碰撞！`
      );
    }, { defectId: 'BUG-20261229-NAV-RECONCILE-SLOT' });

    // 2. 全量注册任务：正常两市交易日 (2026-12-28 周一) 计划生成与多模式碰撞扫描
    await tracker.runScenario('all_jobs_normal_trading_day_no_unregistered_collisions', async () => {
      const { generated, collisions } = await generatePlanForDate('2026-12-28', { convergence: true });
      assert.ok(generated.length >= 10, `正常交易日应生成充足槽位，实际 ${generated.length}`);
      const unexpected = collisions.filter((c) => !(c.jobCode === 'nav_snapshot' && c.incomingMode === 'reconcile'));
      assert.deepStrictEqual(unexpected, [], `发现未登记的任务模式冲突: ${JSON.stringify(unexpected)}`);
      // 核心槽位必须齐全
      const codes = new Set(generated.map((g) => g.jobCode));
      for (const required of ['market_close:A股', 'market_close:港股', 'hk_rate', 'nav_snapshot', 'ipo_calendar_refresh']) {
        assert.ok(codes.has(required), `正常交易日漏排必需任务: ${required}`);
      }
    });

    // 3. A股开市、港股休市 (2026-07-01)
    await tracker.runScenario('cn_open_hk_closed_isolation', async () => {
      const { generated } = await generatePlanForDate('2026-07-01', { convergence: true });
      const codes = new Set(generated.map((g) => g.jobCode));
      assert.ok(codes.has('market_close:A股'), 'A股开市日必须生成 A 股收盘任务');
      assert.ok(codes.has('hk_rate'), 'A股单开市日仍需按 16:15 采集港币汇率');
      assert.ok(!codes.has('market_close:港股'), '港股休市日不得生成港股收盘任务');
      assert.ok(!codes.has('hk_ipo_preopen'), '港股休市日不得生成港股 IPO 盘前任务');
      assert.ok(!codes.has('hk_ipo_postclose'), '港股休市日不得生成港股 IPO 盘后任务');
      assert.ok(codes.has('nav_snapshot'), 'A股开市日仍必须生成净值快照');
    });

    // 4. 港股开市、A股休市 (2026-09-25)
    await tracker.runScenario('hk_open_cn_closed_isolation', async () => {
      const { generated } = await generatePlanForDate('2026-09-25', { convergence: true });
      const codes = new Set(generated.map((g) => g.jobCode));
      assert.ok(!codes.has('market_close:A股'), 'A股休市日不得生成 A 股收盘任务');
      assert.ok(codes.has('market_close:港股'), '港股开市日必须生成港股收盘任务');
      assert.ok(codes.has('nav_snapshot'), '港股独立开市日必须生成净值快照');
      // 港股 IPO 任务若处于下线状态(disabled)，不得自动生成槽位；但其 hk-open 日历解析策略仍须正确返回
      const hkIpo = getJobDefinition('hk_ipo_preopen');
      if (hkIpo.disabled) {
        assert.ok(!codes.has('hk_ipo_preopen'), '已下线(disabled)的港股 IPO 任务不得自动排程');
      } else {
        assert.ok(codes.has('hk_ipo_preopen'), '启用状态的港股 IPO 盘前任务必须在港股独立开市日生成');
      }
      marketState.invalidateMarketStateCache({ market: 'HK', businessDate: '2026-09-25' });
      assert.ok(await resolveScheduleForDate(hkIpo, hkIpo, '2026-09-25'), 'hk_ipo_preopen 日历策略在港股独立开市日仍应解析为有效槽位');
    });

    // 5. 港股半日市 (2026-12-24 平安夜)
    await tracker.runScenario('hk_half_day_schedule_times', async () => {
      const { generated } = await generatePlanForDate('2026-12-24', { convergence: true });
      const hkClose = generated.find((g) => g.jobCode === 'market_close:港股');
      const hkRate = generated.find((g) => g.jobCode === 'hk_rate');
      const navCore = generated.find((g) => g.jobCode === 'nav_snapshot' && g.mode === 'core');
      assert.ok(hkClose, '半日市必须生成港股收盘槽位');
      assert.deepStrictEqual([hkClose.hour, hkClose.minute], [12, 30], '半日市港股收盘须为 12:30');
      assert.ok(hkRate, '半日市必须生成港币汇率槽位');
      assert.deepStrictEqual([hkRate.hour, hkRate.minute], [12, 35], '半日市港币汇率须为 12:35');
      assert.ok(navCore, '半日市必须生成净值快照槽位');
      assert.deepStrictEqual([navCore.hour, navCore.minute], [18, 30], '净值快照主模式须保持 18:30');
    });

    // 6. 周末与双休市节假日 (2026-10-01 国庆 & 2026-12-26 周六)
    await tracker.runScenario('holiday_and_weekend_suppress_market_jobs', async () => {
      const holiday = await generatePlanForDate('2026-10-01', { convergence: true });
      const hCodes = new Set(holiday.generated.map((g) => g.jobCode));
      for (const marketJob of ['market_close:A股', 'market_close:港股', 'hk_rate', 'nav_snapshot', 'hk_ipo_preopen']) {
        assert.ok(!hCodes.has(marketJob), `双休市日不得生成 ${marketJob}`);
      }
      // 周六（前一天 2026-12-25 周五为圣诞，香港休市但 A 股开市）→ afterTradingDay 的 A 股凌晨收敛任务必须运行
      const saturday = await generatePlanForDate('2026-12-26', { convergence: true });
      const sCodes = new Set(saturday.generated.map((g) => g.jobCode));
      assert.ok(sCodes.has('cn_stock_eod_sync'), '周五 A 股收盘后的周六凌晨必须运行 cn_stock_eod_sync');
      assert.ok(!sCodes.has('market_close:A股'), '周六白天不得生成 A 股收盘任务');
    });

    // 7. 月末/月初/季末/年末日期与月度任务
    await tracker.runScenario('month_quarter_year_end_monthly_jobs', async () => {
      const dec31 = await generatePlanForDate('2026-12-31', { convergence: true });
      const jan01 = await generatePlanForDate('2027-01-01', { convergence: true });
      assert.ok(!dec31.generated.some((g) => g.jobCode === 'holiday_sync'), '非每月 1 日不得生成 holiday_sync');
      assert.ok(jan01.generated.some((g) => g.jobCode === 'holiday_sync'), '每月 1 日必须生成 holiday_sync');
      const d = expectedDataDate('cn_stock_eod_sync', '2027-01-01');
      assert.strictEqual(d, '2026-12-31', '跨年 2027-01-01 凌晨任务的预期数据日必须回溯至 2026-12-31');
    });

    // 8. 跨午夜与北京/UTC 时区转换一致
    await tracker.runScenario('midnight_crossover_timezone_exact', async () => {
      const at0100 = scheduledDate('2026-12-29', 1, 0);
      assert.strictEqual(at0100.toISOString(), '2026-12-28T17:00:00.000Z', '北京时间 12-29 01:00 对应 UTC 12-28 17:00');
      const at2330 = scheduledDate('2026-12-28', 23, 30);
      assert.strictEqual(at2330.toISOString(), '2026-12-28T15:30:00.000Z', '北京时间 12-28 23:30 对应 UTC 12-28 15:30');
      assert.ok(at0100.getTime() > at2330.getTime(), '次日 01:00 必须严格晚于前日 23:30');
    });

    // 9. 服务在执行前、执行中、执行后重启：已成功槽位绝不被重排改写
    await tracker.runScenario('restart_preserves_succeeded_and_idempotent_regen', async () => {
      const first = await generatePlanForDate('2026-12-28', { convergence: true });
      const navSlot = [...first.table.slots.values()].find((s) => s.job_code === 'nav_snapshot');
      assert.ok(navSlot);
      navSlot.status = 'succeeded';
      navSlot.result_summary = { marker: 'completed-before-restart' };
      const second = await generatePlanForDate('2026-12-28', { convergence: true, table: first.table });
      const after = first.table.slots.get(`nav_snapshot@@${navSlot.scheduled_for.toISOString()}`);
      assert.strictEqual(after.status, 'succeeded', '重排不得改写已成功槽位状态');
      assert.deepStrictEqual(after.result_summary, { marker: 'completed-before-restart' }, '重排不得擦除已完成结果摘要');
      assert.strictEqual(second.table.slots.size, first.table.slots.size, '同一日重复生成计划不得产生重复槽位');
    });

    // 10. 同一任务多执行模式声明时间不得重复（除明确允许的同点不同条件模式外）
    await tracker.runScenario('same_job_multi_mode_distinct_slots', async () => {
      const conflicts = [];
      for (const def of JOB_DEFINITIONS) {
        if (def.disabled || def.manualOnly) continue;
        const schedules = expandSchedules(def);
        const byTime = new Map();
        for (const s of schedules) {
          const clock = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
          const prev = byTime.get(clock);
          if (prev && prev.mode !== s.mode) {
            // exchange_announcements_sync 周末补扫仅在 onlyAfterNonTradingDay 执行，与常规 weekday 互斥
            const mutuallyExclusive = Boolean(s.onlyAfterNonTradingDay) !== Boolean(prev.onlyAfterNonTradingDay);
            if (!mutuallyExclusive) {
              conflicts.push({ jobCode: def.jobCode, clock, modes: [prev.mode, s.mode] });
            }
          }
          byTime.set(clock, s);
        }
      }
      assert.deepStrictEqual(conflicts, [], `任务定义存在非互斥的同点多模式声明: ${JSON.stringify(conflicts)}`);
    });

    // 11. 手工补跑与自动任务共存：选股规范业务键区分影子/正式/不同周期
    await tracker.runScenario('manual_and_scheduled_selection_keys_isolated', async () => {
      const normalKey = selectionBusinessKeyOf({ mode: 'selection_weekly', market: 'CN', strategyCode: 'investment_essentials_adapted_v2', periodKey: 'W:2026-12-25', shadow: false });
      const shadowKey = selectionBusinessKeyOf({ mode: 'selection_weekly', market: 'CN', strategyCode: 'investment_essentials_adapted_v2', periodKey: 'W:2026-12-25', shadow: true });
      const hkKey = selectionBusinessKeyOf({ mode: 'selection_weekly', market: 'HK', strategyCode: 'investment_essentials_adapted_v2', periodKey: 'W:2026-12-25', shadow: false });
      assert.notStrictEqual(normalKey, shadowKey, '正式与影子模式业务键必须隔离');
      assert.notStrictEqual(normalKey, hkKey, 'CN 与 HK 市场业务键必须隔离');
      assert.strictEqual(slotMode({ request_payload: { mode: 'reconcile' } }), 'reconcile');
      assert.strictEqual(slotMode({ request_payload: {} }), 'core');
    });

    // 12. 只读/无外采模式契约：声明零外采与不发布数据集的模式必须一致
    await tracker.runScenario('readonly_modes_zero_external_calls_and_no_publish', async () => {
      const nav = getJobDefinition('nav_snapshot');
      assert.strictEqual(nav.modeExternalCallLimits.reconcile, 0, 'nav_snapshot.reconcile 必须 0 外采');
      assert.deepStrictEqual(nav.datasetPublicationByMode.reconcile.publish, [], 'nav_snapshot.reconcile 不得发布业务净值分区');
      assert.strictEqual(nav.datasetPublicationByMode.reconcile.requiresDataWatermark, false);
      assert.deepStrictEqual(dependenciesForMode(nav.modeReadinessDatasetDependencies, 'reconcile', nav.readinessDatasetDependencies), [], '只读对账不得被当日回购利率就绪门禁阻塞');
      // 全部纯本地计算任务不得声明外部接口
      for (const def of JOB_DEFINITIONS) {
        if (def.disabled) continue;
        if (def.mayConsumeQuota === false) {
          assert.strictEqual(def.maxExternalCallsPerRun || 0, 0, `${def.jobCode} 声明无配额消耗，但 maxExternalCallsPerRun != 0`);
        }
      }
    });

    // 13. 依赖数据延迟发布：收敛与旧排程切换开关一致（2026-12-29 周二，前一日 2026-12-28 为交易日，触发 afterTradingDay）
    await tracker.runScenario('convergence_switch_consistent_and_no_missing_active_jobs', async () => {
      await withEnvVars({ JOB_CONVERGENCE_ENABLED: '0' }, async () => {
        const legacy = await generatePlanForDate('2026-12-29', { convergence: false });
        assert.ok(!legacy.generated.some((g) => CONVERGED_JOB_CODES.includes(g.jobCode)), '回退旧排程时不得生成收敛任务');
        assert.ok(legacy.generated.some((g) => g.jobCode === 'convertible_bond_universe_refresh'), '回退旧排程时必须恢复共享收盘采集');
      });
      await withEnvVars({ JOB_CONVERGENCE_ENABLED: '1' }, async () => {
        const converged = await generatePlanForDate('2026-12-29', { convergence: true });
        for (const code of CONVERGED_JOB_CODES) {
          assert.ok(converged.generated.some((g) => g.jobCode === code), `收敛模式正常次日凌晨漏排 ${code}`);
        }
      });
    });

    // 14. 未知港股日历年份保持 unknown（绝不按星期几猜测排程）
    await tracker.runScenario('unknown_future_hk_calendar_blocks_guessing', async () => {
      const { generated } = await generatePlanForDate('2028-01-03', { convergence: true });
      const codes = new Set(generated.map((g) => g.jobCode));
      assert.ok(!codes.has('market_close:港股'), '港股日历未知时不得猜测开市生成港股收盘');
      assert.ok(!codes.has('hk_ipo_preopen'), '港股日历未知时不得生成港股 IPO 盘前');
    });

    tracker.finish();
  } finally {
    pool.query = originalQuery;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

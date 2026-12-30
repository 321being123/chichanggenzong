'use strict';

/**
 * 部署后自动验收与预期任务漏跑检测（全站测试体系升级 C）
 *
 * 严格 fail-closed：
 *  - evaluateAcceptanceCheckpoint：任何必检项缺失证据（unverified）均视为 ok=false，禁止假通过；
 *  - findMissedExpectedSlots：同时核对业务日期、任务模式、实际应排时刻（含港股半日市）
 *    以及触发类型（trigger_type === 'scheduled'），防止前日记录、手工补跑或错时槽位顶替漏排告警。
 */

const {
  JOB_DEFINITIONS,
  CONVERGED_JOB_CODES,
  jobConvergenceEnabled,
} = require('./jobDefinitions');
const { isSlotDayAllowed } = require('./jobScheduleSlots');

const ACCEPTANCE_CHECKPOINTS = Object.freeze([
  { id: 'immediate', label: '部署后立即', checks: ['version_match', 'process_active', 'health_ok', 'static_assets_ok', 'cache_connected'] },
  { id: 'post_5m', label: '部署后5分钟', checks: ['slow_request_rate', 'error_rate', 'cache_prewarm_verified'] },
  { id: 'post_30m', label: '部署后30分钟', checks: ['perf_vs_baseline'] },
  { id: 'market_open', label: '每日开盘后', checks: ['quote_freshness', 'bond_auto_refresh', 'hk_rate_fresh'] },
  { id: 'pre_close', label: '每日收盘前', checks: ['expected_slots_complete', 'no_mode_collisions'] },
  { id: 'post_1830_nav_snapshot', label: '18:30净值快照完成后', checks: ['nav_snapshot_coverage', 'nav_snapshot_quality'] },
  { id: 'post_2330_nav_reconcile', label: '23:30夜间对账完成后', checks: ['nav_reconcile_executed', 'nav_reconcile_coverage', 'nav_reconcile_diff_zero'] },
  { id: 'post_nightly', label: '次日凌晨任务完成后', checks: ['nightly_datasets_complete', 'no_unresolved_failures', 'alert_recovery_evidence'] },
]);

function expandExpectedModes(def) {
  const base = [{ hour: def.hour, minute: def.minute, mode: def.mode || 'core' }];
  const extra = Array.isArray(def.additionalSchedules) ? def.additionalSchedules : [];
  return [...base, ...extra];
}

function slotModeOf(slot) {
  const payload = slot && slot.request_payload;
  const mode = payload && typeof payload === 'object' ? payload.mode : null;
  return typeof mode === 'string' && mode ? mode : (slot && slot.mode ? String(slot.mode) : 'core');
}

function slotBusinessDateOf(slot) {
  const raw = slot && slot.business_date;
  if (!raw) return null;
  if (raw instanceof Date) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(raw);
  }
  const text = String(raw).trim();
  // 纯日期字符串直接返回；带时间戳/Z 的 ISO 序列化 Date 必须按上海时区折算，防跨 UTC 日界错位
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(parsed);
  }
  return null;
}

function previousCalendarDate(businessDate) {
  const d = new Date(`${businessDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function shanghaiScheduledIso(businessDate, hour, minute) {
  const [y, m, d] = String(businessDate).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hour - 8, minute, 0)).toISOString();
}

function resolveExpectedClock(schedDef, marketStates) {
  const policy = schedDef.marketCalendarPolicy;
  const hkOpen = marketStates.HK === 'open';
  const cnOpen = marketStates.CN === 'open';
  const hkCloseTime = marketStates.hkCloseQuoteTime || (marketStates.hkSessionType === 'half_day' ? '12:30' : '16:30');
  const [hkCloseH, hkCloseM] = hkCloseTime.split(':').map(Number);

  if (policy === 'hk-open') {
    if (!hkOpen) return null;
    return { hour: schedDef.hour, minute: schedDef.minute };
  }
  if (policy === 'hk-close') {
    if (!hkOpen) return null;
    return { hour: hkCloseH, minute: hkCloseM };
  }
  if (policy === 'hk-rate') {
    if (hkOpen) {
      const total = hkCloseH * 60 + hkCloseM + 5;
      return { hour: Math.floor(total / 60), minute: total % 60 };
    }
    if (cnOpen) return { hour: 16, minute: 15 };
    return null;
  }
  if (policy === 'nav-snapshot') {
    if (!hkOpen && !cnOpen) return null;
    // reconcile 等显式附加模式保留自身计划时点，仅 core 主模式归至 18:30
    if ((schedDef.mode || 'core') !== 'core') {
      return { hour: schedDef.hour, minute: schedDef.minute };
    }
    return { hour: 18, minute: 30 };
  }
  return { hour: schedDef.hour, minute: schedDef.minute };
}

/**
 * 检测预期应该生成、但在 ops.job_schedule_slots 中缺失（漏排）、日期不符、
 * 触发类型非 scheduled、时刻偏移或模式碰撞的任务。
 */
function findMissedExpectedSlots({
  definitions = JOB_DEFINITIONS,
  existingSlots = [],
  businessDate,
  marketStates = { CN: 'open', HK: 'open' },
  previousMarketStates = null,
  convergence = jobConvergenceEnabled(),
} = {}) {
  const existingExact = new Map();
  const existingByJobTime = new Map();
  const timeMismatches = [];

  for (const slot of existingSlots) {
    const mode = slotModeOf(slot);
    const slotDate = slotBusinessDateOf(slot);
    // 缺失 trigger_type 严禁默认当作 scheduled，防止不明来源记录顶替自动计划
    const triggerType = slot && slot.trigger_type != null ? String(slot.trigger_type).trim() : '';
    const sf = slot.scheduled_for ? new Date(slot.scheduled_for) : null;
    const sfValid = sf && !Number.isNaN(sf.getTime());

    if (sfValid) {
      const jtKey = `${slot.job_code}::${sf.toISOString()}`;
      if (!existingByJobTime.has(jtKey)) existingByJobTime.set(jtKey, []);
      existingByJobTime.get(jtKey).push({ ...slot, mode });
    }

    // 仅当日 + 显式 scheduled 触发的槽位才有资格满足当日计划
    if (slotDate === businessDate && triggerType === 'scheduled') {
      const exactKey = `${slot.job_code}::${mode}::${sfValid ? sf.toISOString() : 'NO_TIME'}`;
      existingExact.set(exactKey, slot);
    }
  }

  const missed = [];
  const modeCollisions = [];

  for (const [key, list] of existingByJobTime.entries()) {
    const modes = [...new Set(list.map((s) => s.mode))];
    if (modes.length > 1) {
      const [jobCode, iso] = key.split('::');
      modeCollisions.push({ jobCode, scheduledFor: iso, modes });
    }
  }

  for (const def of definitions) {
    if (def.manualOnly || def.disabled) continue;
    if (convergence && def.supersededBy) continue;
    if (!convergence && CONVERGED_JOB_CODES.includes(def.jobCode)) continue;
    if (def.intervalMinutes && def.intervalMinutes > 0) continue;

    for (const sched of expandExpectedModes(def)) {
      const schedDef = { ...def, ...sched };
      if (schedDef.monthly && businessDate.slice(8, 10) !== '01') continue;
      if (!isSlotDayAllowed(businessDate, schedDef)) continue;

      // afterTradingDay 任务必须严格按前一日（实际交易日）的市场状态判断，
      // 港股前一日明确休市时绝不能回退到当天市场状态而误报漏排（如 2026-07-02）。
      let calendarStates = marketStates;
      if (schedDef.afterTradingDay) {
        if (previousMarketStates) {
          calendarStates = previousMarketStates;
        } else {
          const prevDate = previousCalendarDate(businessDate);
          const hkPrev = require('../config/hkexAnnualSchedules').scheduleForDate(prevDate);
          calendarStates = {
            CN: marketStates.CN,
            HK: hkPrev ? (hkPrev.isOpen ? 'open' : 'closed') : 'unknown',
          };
        }
      }
      const resolved = resolveExpectedClock(schedDef, calendarStates);
      if (!resolved) continue;

      const mode = schedDef.mode || 'core';
      const expectedIso = shanghaiScheduledIso(businessDate, resolved.hour, resolved.minute);
      const exactKey = `${def.jobCode}::${mode}::${expectedIso}`;

      if (!existingExact.has(exactKey)) {
        const wrongTimeSlot = existingSlots.find((s) =>
          s.job_code === def.jobCode
          && slotModeOf(s) === mode
          && slotBusinessDateOf(s) === businessDate
          && s.trigger_type != null && String(s.trigger_type).trim() === 'scheduled'
        );
        if (wrongTimeSlot) {
          timeMismatches.push({
            jobCode: def.jobCode,
            mode,
            businessDate,
            expectedScheduledFor: expectedIso,
            actualScheduledFor: wrongTimeSlot.scheduled_for ? new Date(wrongTimeSlot.scheduled_for).toISOString() : null,
          });
        }
        missed.push({
          jobCode: def.jobCode,
          mode,
          expectedClock: `${String(resolved.hour).padStart(2, '0')}:${String(resolved.minute).padStart(2, '0')}`,
          expectedScheduledFor: expectedIso,
          businessDate,
          severity: def.importance === 'high' || def.jobCode === 'nav_snapshot' ? 'critical' : 'warning',
          reason: wrongTimeSlot ? 'expected_slot_time_mismatch' : 'expected_slot_never_generated',
        });
      }
    }
  }

  return {
    ok: missed.length === 0 && modeCollisions.length === 0,
    businessDate,
    missed,
    timeMismatches,
    modeCollisions,
  };
}

function evaluateAcceptanceCheckpoint(checkpointId, evidence = {}, options = {}) {
  const checkpoint = ACCEPTANCE_CHECKPOINTS.find((c) => c.id === checkpointId);
  if (!checkpoint) throw new Error(`未知部署验收时点: ${checkpointId}`);
  const allowUnverified = Boolean(options.allowUnverified);

  const results = [];
  for (const checkName of checkpoint.checks) {
    const val = evidence[checkName];
    if (val === undefined) {
      results.push({ check: checkName, status: 'unverified', detail: '未提供该项运行证据' });
    } else if (val === true || (val && val.ok === true)) {
      results.push({ check: checkName, status: 'pass', detail: (val && val.detail) || '通过' });
    } else {
      results.push({ check: checkName, status: 'fail', detail: (val && val.detail) || '核验未通过' });
    }
  }

  const failed = results.filter((r) => r.status === 'fail');
  const unverified = results.filter((r) => r.status === 'unverified');
  const ok = failed.length === 0 && (allowUnverified || unverified.length === 0);
  return {
    checkpointId: checkpoint.id,
    label: checkpoint.label,
    ok,
    complete: failed.length === 0 && unverified.length === 0,
    failedCount: failed.length,
    unverifiedCount: unverified.length,
    results,
  };
}

module.exports = {
  ACCEPTANCE_CHECKPOINTS,
  findMissedExpectedSlots,
  evaluateAcceptanceCheckpoint,
  shanghaiScheduledIso,
};

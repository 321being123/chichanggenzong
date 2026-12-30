const layerSql = require('../repositories/jobScheduleSlotsRepository');
const os = require('os');
const { pool } = require('../db/connection');
const { JOB_DEFINITIONS, getJobDefinition, getRegisteredJobDefinition, PARTITION_DATE_POLICIES, stageCompletionEvidence, CONVERGED_JOB_CODES, jobConvergenceEnabled } = require('./jobDefinitions');
const { getMarketState, isCnTradingDate, prefetchMarketFacts, parseClock } = require('./marketState');
const { sanitizeJobError, sanitizeJobResult } = require('./jobErrorSanitizer');
const { ACTIVE_ALERT_WHERE } = require('./jobAlertMailer');
const { sameSlotRecoveryScope, slotWaitingState, businessDateText, slotVersionText } = require('./jobRecoveryEvidence');
const classifyCode = require('../../public/js/code-classify');
const { appVersion } = require('../../package.json');
const txControl = require('../repositories/transactionControl');
const jobScheduleSlotsRepository = require('../repositories/jobScheduleSlotsRepository');
const jobAlertMailerRepository = require('../repositories/jobAlertMailerRepository.js');
const repository = require('../repositories/jobScheduleSlotsRepository.js');
const { taskDependencyStates } = jobScheduleSlotsRepository;

const HOSTNAME = os.hostname();

function workerIdForRole(role = 'worker') {
  return `${HOSTNAME}:${String(role || 'worker').slice(0, 32)}`;
}

const WORKER_ID = workerIdForRole(process.env.JOB_PROCESS_ROLE || 'worker');

function shanghaiParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short'
  }).formatToParts(date);
  return Object.fromEntries(parts.map(item => [item.type, item.value]));
}

function dateText(date = new Date()) {
  const p = shanghaiParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

function normalizeBusinessDate(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return dateText(value);
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : dateText(parsed);
}

function scheduledDate(dateTextValue, hour, minute) {
  const [year, month, day] = dateTextValue.split('-').map(Number);
  // Date.UTC 的字段作为北京时间字段使用，再减去东八区偏移得到真实时刻。
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute, 0));
}

function isWeekday(dateTextValue) {
  return isCnTradingDate(dateTextValue);
}

function previousDate(dateTextValue) {
  const d = new Date(`${dateTextValue}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// 计划实例的执行日有两种口径：
//   afterTradingDay：收盘日的次日执行。适用于收盘后才产生的数据（盘后公告、完整行情），
//     这样周五收盘后的数据周六就能同步，不必等到下周一；遇节假日自动落在假期第一天
//     （因为前一天是最后一个交易日），假期其余日期因前一天没有收盘而不再执行。
//   weekdays：交易日当天执行。适用于收盘价、净值等当天即可取到的数据。
// 两者都复用 isWeekday，已内置节假日判断。
function isSlotDayAllowed(dateTextValue, definition) {
  // 周一或节后首个交易日（前一天非交易日、当天为交易日），用于周末/假日公告开盘前补扫
  if (definition.onlyAfterNonTradingDay) {
    return isWeekday(dateTextValue) && !isWeekday(previousDate(dateTextValue));
  }
  if (definition.afterTradingDay) {
    const previous = previousDate(dateTextValue);
    // 港股波次任务按港交所日历判断“前一天是否港股开市日”：CN 休市而港股开市时必须照常生成槽位。
    // 港交所日历本身是异步的，这里只做“前一工作日”粗筛，实际开市由 resolveScheduleForDate 的 hk-open 复核。
    if (definition.marketCalendarPolicy && String(definition.marketCalendarPolicy).startsWith('hk')) {
      const day = new Date(`${previous}T00:00:00Z`).getUTCDay();
      return day >= 1 && day <= 5;
    }
    return isWeekday(previous);
  }
  if (definition.calendarWeekdays) {
    const day = new Date(`${dateTextValue}T00:00:00Z`).getUTCDay();
    return day >= 1 && day <= 5;
  }
  if (definition.weekdays) return isWeekday(dateTextValue);
  return true;
}

function formatClock(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0 || minutes >= 24 * 60) return null;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

async function resolveScheduleForDate(definition, schedule, businessDate) {
  const policy = schedule.marketCalendarPolicy || definition.marketCalendarPolicy;
  if (!policy) return schedule;
  // afterTradingDay 任务在“收盘日的次日”执行：市场日历必须按实际交易日（前一天）判断，
  // 否则周六凌晨的港股槽会因“周六休市”被整批丢弃。scheduledFor 仍落在执行日。
  const calendarDate = (schedule.afterTradingDay != null ? schedule.afterTradingDay : definition.afterTradingDay)
    ? previousDate(businessDate) : businessDate;
  const hk = await getMarketState({ market: 'HK', businessDate: calendarDate, time: '00:00' });
  if (policy === 'hk-open') return hk.status === 'open' ? schedule : null;
  const cn = await getMarketState({ market: 'CN', businessDate: calendarDate, time: '00:00' });
  if (policy === 'hk-close') {
    if (hk.status !== 'open' || !hk.closeQuoteTime) return null;
    const minute = parseClock(hk.closeQuoteTime);
    return { ...schedule, hour: Math.floor(minute / 60), minute: minute % 60 };
  }
  if (policy === 'hk-rate') {
    if (hk.status === 'open' && hk.closeQuoteTime) {
      const minute = parseClock(hk.closeQuoteTime) + 5;
      return { ...schedule, hour: Math.floor(minute / 60), minute: minute % 60 };
    }
    if (hk.status === 'closed' && cn.status === 'open') return { ...schedule, hour: 16, minute: 15 };
    return null;
  }
  if (policy === 'nav-snapshot') {
    // 净值快照（core）依赖当日回购利率（Tushare repo_daily 收盘清算后傍晚才发布，实测 16:40 为空、18:00 后可得），
    // 因此不再跟着收盘就绪时间走，统一安排到 18:30；夜间只读对账（reconcile）保留自身排程时间（23:30）。
    // 休市日（两市都不开）仍不生成槽位。
    if (hk.status !== 'open' && cn.status !== 'open') return null;
    if (String(schedule.mode || 'core') === 'reconcile') return schedule;
    return { ...schedule, hour: 18, minute: 30 };
  }
  throw new Error(`未知市场日历调度策略：${policy}`);
}

function expectedDataDate(jobCode, businessDate) {
  const normalized = normalizeBusinessDate(businessDate);
  if (!normalized) return null;
  // 打新日报在当天 18:00 生成下一个交易日的建议，不能把当天旧日报当成新鲜数据。
  if (jobCode === 'ipo_calendar_refresh') {
    let cursor = normalized;
    do { cursor = new Date(`${cursor}T00:00:00Z`); cursor.setUTCDate(cursor.getUTCDate() + 1); cursor = cursor.toISOString().slice(0, 10); }
    while (!isWeekday(cursor));
    return cursor;
  }
  if (getJobDefinition(jobCode).dataDatePolicy !== 'previous_trading_day') return normalized;
  let cursor = previousDate(normalized);
  while (!isWeekday(cursor)) cursor = previousDate(cursor);
  return cursor;
}

function resolveDatasetPartitionDate(requirement = {}, slot = {}, definition = {}) {
  const businessDate = normalizeBusinessDate(slot.business_date);
  if (!businessDate) return null;
  const policy = String(requirement.partitionDatePolicy || 'business_date');
  if (!PARTITION_DATE_POLICIES.includes(policy)) {
    throw new Error(`不支持的 partitionDatePolicy：${policy}`);
  }
  if (policy === 'business_date') return businessDate;
  if (policy === 'expected_data_date') return expectedDataDate(definition.jobCode, businessDate);
  let cursor = previousDate(businessDate);
  while (!isWeekday(cursor)) cursor = previousDate(cursor);
  return cursor;
}

// 排程级目标交易日（2026-11-10，方案 27.38 P0）。
// 日常按需补数必须在「已收盘的交易日」上审计缺口：用当天会把未收盘的一天算成
// "全市场缺一天"，所有证券都变成待补（生产 11-10 实证：HK 全市场无当日估值、A 股同样缺 T 日）。
// 只认本地交易日历明确的 open；日历缺失或连续 20 个自然日都取不到就不生成槽位，
// 不按"周一到周五"猜开市。
async function previousTradingDateOf(market, businessDate) {
  const normalized = normalizeBusinessDate(businessDate);
  const marketCode = String(market || '').toUpperCase();
  if (!normalized || !['CN', 'HK'].includes(marketCode)) return null;
  const { getMarketState } = require('./marketState');
  let cursor = previousDate(normalized);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const state = await getMarketState({ market: marketCode, businessDate: cursor, time: '00:00' })
      .catch(() => null);
    if (state && String(state.status || '') === 'open') return cursor;
    cursor = previousDate(cursor);
  }
  return null;
}

// 排程声明的 targetTradeDate 策略解析：目前只支持「按本地交易日历取上一交易日」。
async function resolveScheduleTargetTradeDate(schedule = {}, businessDate) {
  if (String(schedule.targetTradeDate || '') !== 'previous_trading_day') return null;
  return previousTradingDateOf(schedule.market, businessDate);
}

async function ensureSlot(jobCode, scheduledFor, businessDate, triggerType = 'scheduled', requestPayload = {}) {
  if (!getRegisteredJobDefinition(jobCode)) {
    throw new Error(`未知任务 jobCode，禁止创建执行槽位：${jobCode}`);
  }
  const normalizedPayload = requestPayload && typeof requestPayload === 'object' ? requestPayload : {};
  const { rows } = await repository.insert_ops_job_schedule_slots([jobCode, scheduledFor, businessDate, triggerType, JSON.stringify(normalizedPayload)]);
  const slot = rows[0] || null;
  if (slot && slot.mode_conflict === true) {
    const existingMode = slot.request_payload && typeof slot.request_payload === 'object' ? (slot.request_payload.mode || 'core') : 'core';
    const requestedMode = normalizedPayload.mode || 'core';
    const err = new Error(`调度槽位模式冲突：${jobCode} @ ${new Date(scheduledFor).toISOString()} 已存在模式 ${existingMode}，拒绝覆盖为 ${requestedMode}`);
    err.code = 'SLOT_MODE_CONFLICT';
    err.slotId = slot.slot_id;
    throw err;
  }
  return slot;
}

/* taskDependencyStates 已迁入 server/repositories/jobScheduleSlotsRepository.js */

// 同一任务的不同模式消耗的数据集/前置任务并不相同（例如个股分析刷新新增的选股模式
// 不依赖可转债共享行情链）。这里按 slot.request_payload.mode 解析，空数组表示"该模式显式无此依赖"，
// 不能用 `||` 退回全局默认值，否则港股选股会被 A 股转债链一直挡住。
function slotMode(slot) {
  const payload = slot && slot.request_payload;
  const mode = payload && typeof payload === 'object' ? payload.mode : null;
  return typeof mode === 'string' && mode ? mode : 'core';
}

function dependenciesForMode(modeMap, mode, fallback) {
  if (modeMap && Object.prototype.hasOwnProperty.call(modeMap, mode)) return modeMap[mode] || [];
  return fallback || [];
}

/**
 * 阶段 3 收敛后的任务码依赖解析：带 supersededBy 的旧任务不再自动排程，其任务码依赖
 * （如 convertible_bond_universe_refresh）已由新收敛任务的数据集分区依赖承接。
 * 手工补跑/重试旧任务时不能因“已收敛的上游没有计划槽”被永久判为依赖未成功；
 * 数据集分区门禁（datasetDependencyState）仍照常执行，不放松任何完成证据。
 */
function scheduledDependenciesFor(definition, slot) {
  const dependencies = dependenciesForMode(definition.modeDependencyCodes, slotMode(slot), definition.dependencyCodes);
  if (jobConvergenceEnabled() && definition && definition.supersededBy) return [];
  return dependencies;
}

function readinessDatasetRequirements(slot, definition) {
  const fallback = Array.isArray(definition.readinessDatasetDependencies)
    && definition.readinessDatasetDependencies.length
    ? definition.readinessDatasetDependencies
    : definition.datasetDependencies;
  return dependenciesForMode(definition.modeReadinessDatasetDependencies, slotMode(slot), fallback);
}

// 收盘试点把“本任务自己要产出的终盘分区”同时登记为复查证据，
// 但它不能成为唤醒原 Runner 的前置条件：分区只有在 Runner 运行后才会出现。
// 只有全部未就绪要求都属于本任务声明的产出时，检查点才可以放行一次原槽续跑；
// IPO 等真正的依赖消费者仍必须等待上游分区质量通过。
function readinessCanWakeProducer(slot, definition, state) {
  if (!state || state.ready || !state.hasRequirements) return false;
  const requirements = readinessDatasetRequirements(slot, definition);
  const produced = new Set(Array.isArray(definition.producesDatasets) ? definition.producesDatasets : []);
  return requirements.length > 0 && requirements.every(requirement => produced.has(requirement.datasetCode));
}

async function datasetDependencyState(slot, definition, options = {}) {
  const requirements = options.readiness
    ? readinessDatasetRequirements(slot, definition)
    : dependenciesForMode(definition.modeDatasetDependencies, slotMode(slot), definition.datasetDependencies);
  if (!requirements.length) {
    return { ready: true, failed: false, checked: false, hasRequirements: false, detail: '' };
  }
  if (!getRegisteredJobDefinition(definition.jobCode)) {
    return { ready: false, failed: true, detail: 'unknown_job_definition', scopeKeys: [] };
  }
  const failures = [];
  const scopeKeys = [];
  const observations = [];
  const mode = slotMode(slot);
  for (const requirement of requirements) {
    // node-postgres 对 date 字段默认返回 Date；直接 String(Date).slice(0, 10)
    // 会得到“Wed Sep 02”，再传给 PostgreSQL::date 就会导致整个调度轮次失败。
    let partitionKey;
    try {
      partitionKey = resolveDatasetPartitionDate(requirement, slot, definition);
    } catch (error) {
      failures.push(`${requirement.datasetCode || 'unknown'}@invalid-partition-date-policy`);
      const scopeKey = `${requirement.datasetCode || 'unknown'}:${requirement.scopeKey || ''}:invalid`;
      scopeKeys.push(scopeKey);
      observations.push({
        datasetCode: requirement.datasetCode || 'unknown', scopeKey: requirement.scopeKey || '',
        businessDate: normalizeBusinessDate(slot.business_date), mode, partitionKey: null,
        status: 'invalid', qualityStatus: null, ready: false, error: 'invalid-partition-date-policy',
      });
      continue;
    }
    if (!partitionKey) {
      failures.push(`${requirement.datasetCode}@invalid-business-date`);
      const scopeKey = `${requirement.datasetCode}:${requirement.scopeKey || ''}:invalid`;
      scopeKeys.push(scopeKey);
      observations.push({
        datasetCode: requirement.datasetCode, scopeKey: requirement.scopeKey || '',
        businessDate: normalizeBusinessDate(slot.business_date), mode, partitionKey: null,
        status: 'invalid', qualityStatus: null, ready: false, error: 'invalid-business-date',
      });
      continue;
    }
    const scopeKey = `${requirement.datasetCode}:${requirement.scopeKey || ''}:${partitionKey}`;
    const { rows } = await repository.select_ops_dataset_partitions([requirement.datasetCode, requirement.scopeKey || '', partitionKey]);
    const partition = rows[0];
    if (!partition) {
      failures.push(`${requirement.datasetCode}@${partitionKey}=missing`);
      scopeKeys.push(scopeKey);
      observations.push({
        datasetCode: requirement.datasetCode, scopeKey: requirement.scopeKey || '',
        businessDate: normalizeBusinessDate(slot.business_date), mode, partitionKey,
        status: 'missing', qualityStatus: null, ready: false, error: 'partition_missing',
      });
      continue;
    }
    const diagnostics = partition.diagnostics && typeof partition.diagnostics === 'object'
      ? partition.diagnostics : {};
    const qualityStatus = diagnostics.quality_status;
    const coverageKinds = Array.isArray(diagnostics.coverage_kinds) ? diagnostics.coverage_kinds : [];
    // 共享终盘分区由 A股/转债/基金多个品种共用：覆盖和质量都必须读本品种自己的结论。
    // 只看整行 quality_status 会让"基金补齐"把转债的未就绪冲掉（反之亦然）。
    const kindCoverage = requirement.coverageKind && diagnostics.coverage_by_kind
      && typeof diagnostics.coverage_by_kind === 'object'
      ? diagnostics.coverage_by_kind[requirement.coverageKind] : null;
    const kindReady = kindCoverage && kindCoverage.status
      ? (kindCoverage.status === 'complete' || kindCoverage.status === 'no_target')
      : null;
    const coverageReady = !requirement.coverageKind
      || (kindReady === null ? coverageKinds.includes(requirement.coverageKind) : kindReady);
    const qualityReady = kindReady === null
      ? (!requirement.requireQualityStatus || qualityStatus === requirement.requireQualityStatus)
      : kindReady;
    const ready = partition.status === 'published' && !partition.is_stale && coverageReady && qualityReady;
    observations.push({
      datasetCode: requirement.datasetCode, scopeKey: requirement.scopeKey || '',
      businessDate: normalizeBusinessDate(slot.business_date), mode, partitionKey,
      status: partition.status, qualityStatus: qualityStatus || null, ready,
      coverageKind: requirement.coverageKind || null,
      coverageStatus: kindCoverage ? kindCoverage.status : null,
      expectedCount: kindCoverage ? Number(kindCoverage.expected || 0) : null,
      coveredCount: kindCoverage ? Number(kindCoverage.covered || 0) : null,
      error: ready ? null : (partition.is_stale ? 'partition_stale'
        : !coverageReady ? (kindReady === false ? 'partition_coverage_partial' : 'partition_coverage_kind_missing')
          : 'partition_quality_not_passed'),
    });
    if (!ready) {
      failures.push(`${requirement.datasetCode}@${partitionKey}=${partition.status}/${qualityStatus || 'unknown'}`);
      scopeKeys.push(scopeKey);
    }
  }
  return {
    ready: failures.length === 0,
    failed: failures.length > 0,
    checked: true,
    hasRequirements: true,
    detail: failures.join(', '),
    scopeKeys,
    gapCount: failures.length,
    observations,
  };
}

const SELECTION_JOB_MODES = new Set([
  'selection_quarterly', 'selection_preview', 'selection_daily', 'selection_weekly',
  'selection_backtest', 'selection_inputs',
]);

/**
 * V2 选股槽位的规范业务键（方案 27.8）：模式/市场/策略/周期键/目标日/影子/季度。
 * 现役 `request_payload @>` 是"槽包含请求"的匹配，普通请求会命中多带 shadow 的旧槽，
 * 同一天不同周期也会互相吃槽；这里把身份写成单字段并要求两边相等。
 * 其他任务不带该字段，仍走原包含合同，不受影响。
 */
function selectionBusinessKeyOf(payload) {
  const mode = String((payload && payload.mode) || '');
  if (!SELECTION_JOB_MODES.has(mode)) return null;
  const market = String(payload.market || '').toUpperCase();
  const strategy = String(payload.strategyCode || '').toLowerCase();
  const periodType = String(payload.periodType
    || (mode === 'selection_daily' ? 'day'
      : mode === 'selection_weekly' ? 'week'
        : mode === 'selection_quarterly' ? 'quarter' : ''));
  const periodKey = String(payload.periodKey || '')
    || (periodType === 'quarter' && payload.quarter ? `Q:${payload.quarter}` : '');
  const targetDate = String(payload.targetDate || payload.businessDate || '');
  const shadow = payload.shadow === true || payload.shadow === 'true' ? '1' : '0';
  return [mode, market, strategy, periodType, periodKey || targetDate, shadow, String(payload.quarter || '')].join('|');
}

async function enqueueManualJob(jobCode, requestPayload = {}, transactionClient = null) {
  const definition = JOB_DEFINITIONS.find(item => item.jobCode === jobCode);
  if (!definition) return null;
  if (definition.disabled) throw new Error(definition.disabledReason);
  const safePayload = sanitizeJobResult(requestPayload || {});
  // 选股模式补规范业务键：槽位去重与领取都按它精确相等，避免影子/普通/不同周期互相复用。
  const selectionKey = selectionBusinessKeyOf(safePayload);
  if (selectionKey) safePayload.selectionBusinessKey = selectionKey;
  const client = transactionClient || await pool.connect();
  try {
    if(!transactionClient) await txControl.begin(client);
    await repository.select_data([jobCode, JSON.stringify(safePayload)], client);
    const active = await repository.select_ops_job_schedule_slots([jobCode, Number(definition.maxAttempts || 3), JSON.stringify(safePayload)], client);
    if (active.rows[0]) {
      if(!transactionClient) await txControl.commit(client);
      return active.rows[0];
    }
    const scheduledFor = new Date();
    const { rows } = await repository.insert_ops_job_schedule_slots_1([jobCode, scheduledFor, dateText(scheduledFor), JSON.stringify(safePayload)], client);
    if(!transactionClient) await txControl.commit(client);
    return rows[0] || null;
  } catch (error) {
    if(!transactionClient) await txControl.rollback(client).catch(() => {});
    throw error;
  } finally {
    if(!transactionClient) client.release();
  }
}

// 接管旧槽只接受“同一件事的后续完整成功”：同任务、同业务日、同阶段，且账户/市场、
// 日期区间、证券和字段范围一致的候选，逐个核验运行、阶段完整性和分区发布质量。
const TAKEOVER_STATUSES = ['pending', 'failed', 'waiting_external', 'blocked', 'degraded'];
const TAKEOVER_PAGE_SIZE = 20;

// pending 只有在已到期、没有有效等待、也不是人工刚重置时，才可能是漏跑的旧槽。
function pendingNeedsTakeoverCheck(slot, now) {
  if (slot.trigger_type === 'manual_retry') return false;
  if (slot.result_summary && slot.result_summary.dependencyRecovery) return false;
  if (slotWaitingState(slot, now).waiting) return false;
  const nextAttemptAt = slot.next_attempt_at ? new Date(slot.next_attempt_at) : null;
  return !(nextAttemptAt && nextAttemptAt.getTime() > new Date(now).getTime());
}

async function findStrictRecoverySlot(slot) {
  const { verifySlotRecoveryEvidence, recoveryScopeFilter, sameSlotRecoveryScope } = require('./jobRecoveryEvidence');
  // 完整范围条件全部进 WHERE：候选集合在 SQL 就已经是同任务/同日/同阶段/同账户区间证券字段，
  // 分页只用来跳过“范围匹配但证据还不满足”的候选，因此不再有固定页数上限。
  const scope = recoveryScopeFilter(slot, 5);
  const limitIndex = scope.nextIndex;
  const offsetIndex = limitIndex + 1;
  for (let offset = 0; ; offset += TAKEOVER_PAGE_SIZE) {
    const { rows } = await jobScheduleSlotsRepository.selectStrictRecoveryCandidates({
      slot, limit: TAKEOVER_PAGE_SIZE, offset,
    });
    for (const candidate of rows) {
      // SQL 用双向包含表达集合相等，这里再按同一规则复核一次，防止表达差异放宽范围。
      if (!sameSlotRecoveryScope(slot, candidate)) continue;
      const evidence = await verifySlotRecoveryEvidence(candidate, undefined, { candidateStatus: candidate.status })
        .catch(error => ({ recovered: false, reason: `recovery_evidence_query_failed`, error: error && error.message }));
      if (evidence.recovered) return { candidate, evidence };
    }
    if (rows.length < TAKEOVER_PAGE_SIZE) break;
  }
  return null;
}

// 接管写入必须在一条语句里同时核对状态、版本和触发方式：先 SELECT 再 UPDATE 会留出
// “人工刚重置（仍为 pending）”被扫描覆盖的窗口。
async function supersedeStaleSlot(slot, recovery, reason) {
  const version = slotVersionText(slot);
  // 版本只接受数据库精确时间（微秒级）：JS Date 只剩毫秒，用 ±1 毫秒容差会把 0.5 毫秒后
  // 写入的新一次续批当成同一版本，从而覆盖新的执行意图。拿不到精确版本就不写。
  if (!version) {
    console.warn(`[job-slot] 接管跳过 slot=${slot.slot_id}：缺少数据库精确版本，无法安全核对`);
    return null;
  }
  const { rows } = await repository.update_ops_job_schedule_slots([slot.slot_id, reason, slot.status, version, slot.trigger_type || null]);
  const superseded = rows[0] || null;
  if (!superseded) return null;
  superseded.superseded_by = recovery && recovery.candidate ? recovery.candidate.slot_id : null;
  const { resolveJobSlotAlerts } = require('./jobAlertMailer');
  await resolveJobSlotAlerts(superseded).catch(error => console.warn('[job-alert] 后续成功实例收敛旧告警失败:', error.message));
  return superseded;
}

// 续批止损：只有“原因已登记 + 有未来复查时间 + 证据字段齐备 + 未超过最长等待”的有效等待才豁免；
// 任意未登记原因、过期或无证据的等待都必须按续批上限止损，不能靠未来的 next_attempt_at 永久 pending。
async function expireContinuationSlot(slot, definition, now) {
  const summary = slot.result_summary || {};
  const waiting = slotWaitingState(slot, now);
  if (waiting.exempt) return null;
  const startedAt = Date.parse(summary.continuationStartedAt || '');
  if (!Number.isFinite(startedAt)) return null;
  // 已登记原因的有效期可以长于通用续批上限（例如选股等待要跨周末与长假）：
  // 通用 24h 不能在上游正常发布前先把槽停掉；最终仍受该原因自己的硬上限约束。
  const policy = require('./jobRecoveryEvidence').waitReasonPolicy(summary.waitReason, slot.job_code);
  const policyHours = policy ? Math.max(Number(policy.maxWaitHours || 0), 0) : 0;
  // 只有显式允许的原因才把通用续批上限延长到自身有效期；其他原因维持原续批止损语义。
  const extensionHours = policy && policy.extendsContinuationMaxAge ? policyHours : 0;
  const maxAgeHours = Math.max(
    Number(summary.continuationMaxAgeHours || definition.continuationMaxAgeHours || 24),
    extensionHours,
    1,
  );
  // 已登记原因但超过该原因的最长等待时限时，按原因时限判定，不再无限延长。
  const reasonExpired = Boolean(policy) && policyHours > 0
    && new Date(now).getTime() - startedAt >= policyHours * 3600000;
  if (!reasonExpired && new Date(now).getTime() - startedAt < maxAgeHours * 3600000) return null;
  const cause = reasonExpired
    ? `等待原因 ${policy.key} 已超过 ${policy.maxWaitHours} 小时有效期限`
    : `续批已超过 ${maxAgeHours} 小时仍未清空剩余工作`;
  const message = `${cause}，已停止自动续批并等待人工处理`;
  const version = slotVersionText(slot);
  if (!version) {
    console.warn(`[job-slot] 续批止损跳过 slot=${slot.slot_id}：缺少数据库精确版本，无法安全核对`);
    return null;
  }
  const { rows } = await repository.update_ops_job_schedule_slots_1([slot.slot_id, message, version]);
  if (!rows[0]) return null;
  // 方案 27.38 P1：告警摘要必须给出"在等什么"——目标市场/周期/目标日 + 剩余阶段与数量，
  // 只有一句"未登记/剩余 -"时运维无法判断是数据没到还是代码卡住。
  const waitContext = summary.waitContext && typeof summary.waitContext === 'object' ? summary.waitContext : null;
  const contextText = waitContext
    ? `，目标：${[waitContext.market, waitContext.periodKey || waitContext.targetDate].filter(Boolean).join(' / ') || '-'}`
    : '';
  const { notifyJobFailure } = require('./jobAlertMailer');
  await notifyJobFailure({
    jobCode: slot.job_code,
    slotId: slot.slot_id,
    alertKey: `slot:${slot.slot_id}:continuation-expired`,
    alertType: 'failure',
    subject: `后台任务续批止损：${definition.label}`,
    summary: `${message}。等待原因：${summary.waitReason || '未登记'}，剩余阶段：${(summary.pendingStages || []).join('/') || '-'}，剩余数量：${summary.remaining ?? '-'}${contextText}`,
  }).catch(error => console.warn('[job-alert] 续批止损告警失败:', error.message));
  return rows[0];
}

// 阻塞原因分类（F06）。
//
// 修复前 reconcileSlot 对 blocked 只看"依赖是否就绪"：无依赖模式直接放行、有依赖模式在
// 前置就绪后放行，完全不看为什么阻塞。于是续批止损、无进展、权限不足、人工暂停这些
// 明确需要人工介入的阻塞，会被下一次调度扫描悄悄撤销，止损形同虚设。
// 这里把写入端已经在用的原因（result_summary 标记 + last_error 前缀）集中解析成可判定值，
// 只有 dependency 允许由依赖恢复解除；其它原因各自等自己的证据。
const MANUAL_BLOCK_FLAGS = Object.freeze([
  ['permissionDenied', 'permission'],
  ['continuationBlocked', 'continuation_stop'],
  ['requiresManualAction', 'manual'],
]);
const DEPENDENCY_BLOCK_PREFIXES = Object.freeze(['依赖任务未成功', '依赖数据分区未发布']);

function blockReasonOf(slot) {
  const summary = slot && slot.result_summary && typeof slot.result_summary === 'object' ? slot.result_summary : {};
  for (const [flag, reason] of MANUAL_BLOCK_FLAGS) {
    if (summary[flag] === true) return reason;
  }
  if (Number(summary.missingRecoverAtCount || 0) > 0) return 'external_no_recovery_time';
  if (summary.datasetBreaker) return 'dataset';
  const error = String((slot && slot.last_error) || '');
  if (DEPENDENCY_BLOCK_PREFIXES.some(prefix => error.startsWith(prefix))) return 'dependency';
  if (/^数据集 .*连续 \d+ 次未完成/.test(error)) return 'dataset';
  return 'unknown';
}

async function reconcileSlot(slot) {
  if (!slot || new Date(slot.scheduled_for) > new Date()) return slot;
  const definition = getJobDefinition(slot.job_code);
  if (definition.disabled) return slot;
  // succeeded 和 skipped 都是终态：succeeded 是执行终态，skipped 是归档终态。
  // 二者都不能再被旧 job_runs 反推成 failed，否则已接管/已归档的槽会反复收敛、反复失败。
  if (slot.status === 'succeeded' || slot.status === 'skipped') return slot;
  // 就绪硬截止后的失败是终止证据，不得被旧的水位重验、接管或普通扫描翻回可领取。
  // 只有 retryJobSlot 的人工重试会清除 readinessExpiredAt 并建立新的失败预算周期。
  if (slot.result_summary && slot.result_summary.readinessExpiredAt
      && slot.trigger_type !== 'manual_retry') return slot;
  // 人工补跑刚重置为 pending 时，旧的失败 job_runs 仍然存在；此时不能被旧记录立即回滚为 failed，
  // 必须先让统一执行器领取并生成新的 manual_retry 运行记录。
  if (slot.status === 'pending' && slot.trigger_type === 'manual_retry') return slot;
  if (slot.status === 'pending' && slot.result_summary?.dependencyRecovery) return slot;
  const now = new Date();
  const waiting = slotWaitingState(slot, now);
  // 同一业务日、同一阶段、同一范围如果已有更晚实例完成并通过严格证据，旧实例已被接管。
  // 等待外部来源的槽也参与这里的纯证据核对；但未到复查时间、人工刚重置、部分完成和无证据
  // 的槽都不满足接管条件，不会被误跳过。
  if (TAKEOVER_STATUSES.includes(slot.status)
      && (slot.status !== 'pending' || pendingNeedsTakeoverCheck(slot, now))) {
    const recovery = await findStrictRecoverySlot(slot)
      .catch(error => { console.warn('[job-slot] 接管证据核对失败:', error.message); return null; });
    if (recovery) {
      const superseded = await supersedeStaleSlot(slot, recovery,
        '同业务日同范围的后续实例已完成并通过运行、阶段和分区证据核验，本实例不再执行');
      if (superseded) return superseded;
    }
  }
  // 外部来源等待期间保留等待状态，不能被旧的失败运行记录在调度扫描时覆盖；
  // 到达 next_attempt_at 后由统一执行器重新领取并继续执行。
  if (slot.status === 'waiting_external') return slot;
  // 就绪等待只由 reconcileReadinessSlots 按检查点和硬截止处理，这里不做状态推进，
  // 避免同一槽被两个入口各判一次；但接管核对仍在这里做——同业务日同范围已有后续完整
  // 成功的实例时，这个等待已经没必要继续，不能白等到硬截止再报超期。
  if (slot.status === 'waiting_readiness') {
    const recovery = await findStrictRecoverySlot(slot)
      .catch(error => { console.warn('[job-slot] 就绪等待接管核对失败:', error.message); return null; });
    if (recovery) {
      const superseded = await supersedeStaleSlot(slot, recovery,
        '同业务日同范围的后续实例已完成并通过运行、阶段和分区证据核验，本等待不再继续');
      if (superseded) return superseded;
    }
    return slot;
  }
  // 续批止损：有效等待（原因已登记且未超时限）在 expireContinuationSlot 内部豁免，
  // 这里不再用“有没有 waitReason 字符串”做开关，避免任意原因长期免于止损。
  if (slot.status === 'pending' && waiting.continuationRequired) {
    const expired = await expireContinuationSlot(slot, definition, now).catch(error => {
      console.warn('[job-slot] 续批止损判定失败:', error.message); return null;
    });
    if (expired) return expired;
  }
  // degraded 只做数据库水位重验，绝不重新调用业务 Runner 或外部接口。
  if (['failed', 'waiting_external'].includes(slot.status)
      && definition.reconcileByWatermark === true) {
    const actualDataAsOf = await queryDataAsOf(slot.job_code, slot.business_date).catch(() => null);
    if (isDataAsOfFresh(actualDataAsOf, slot.business_date, definition)) {
      const { verifySlotRecoveryEvidence } = require('./jobRecoveryEvidence');
      const evidence = await verifySlotRecoveryEvidence(
        { ...slot, status: 'succeeded', data_as_of: actualDataAsOf },
        (sql, params) => jobScheduleSlotsRepository.runQuery(sql, params)
      );
      if (!evidence.recovered) return slot;
      const { rows: recoveredRows } = await repository.update_ops_job_schedule_slots_2([slot.slot_id, actualDataAsOf]);
      if (recoveredRows[0]) {
        const { resolveJobSlotAlerts } = require('./jobAlertMailer');
        await resolveJobSlotAlerts(recoveredRows[0]).catch(error => console.warn('[job-alert] 外部水位恢复告警处理失败:', error.message));
        return recoveredRows[0];
      }
    }
  }
  // degraded 只做数据库水位重验，绝不重新调用业务 Runner 或外部接口。
  if (slot.status === 'degraded' && definition.requiresDataWatermark !== false) {
    const actualDataAsOf = await queryDataAsOf(slot.job_code, slot.business_date).catch(() => null);
    if (isDataAsOfFresh(actualDataAsOf, slot.business_date, definition)) {
      const { verifySlotRecoveryEvidence } = require('./jobRecoveryEvidence');
      const evidence = await verifySlotRecoveryEvidence(slot, (sql, params) => jobScheduleSlotsRepository.runQuery(sql, params), { candidateStatus: 'succeeded' });
      if (!evidence.recovered) return slot;
      const { rows: recoveredRows } = await repository.update_ops_job_schedule_slots_3([slot.slot_id, actualDataAsOf]);
      if (recoveredRows[0]) {
        const { resolveJobSlotAlerts } = require('./jobAlertMailer');
        await resolveJobSlotAlerts(recoveredRows[0]).catch(error => console.warn('[job-alert] 降级状态恢复告警处理失败:', error.message));
        return recoveredRows[0];
      }
    }
    return slot;
  }
  if (slot.status === 'blocked') {
    // F06：先判阻塞原因。只有"依赖未就绪"这一类由依赖恢复解除；
    // 续批止损、无进展、权限、人工暂停、数据集断路都必须保持阻塞，等它自己的证据。
    if (blockReasonOf(slot) !== 'dependency') return slot;
    // R4-01：阻塞恢复与待执行筛选、领取必须用同一套按模式解析的依赖，
    // 否则选股模式（显式无依赖）会被 core 的转债链一直挡在 blocked。
    const mode = slotMode(slot);
    const declared = definition.modeDependencyCodes && Object.prototype.hasOwnProperty.call(definition.modeDependencyCodes, mode);
    const dependencies = dependenciesForMode(definition.modeDependencyCodes, mode, definition.dependencyCodes);
    const datasetRequirements = dependenciesForMode(definition.modeDatasetDependencies, mode, definition.datasetDependencies);
    if (declared && !dependencies.length && !(datasetRequirements || []).length) {
      // 该模式显式声明"无前置任务/无数据集依赖"：历史被 core 依赖错标成 blocked 的槽必须释放，
      // 否则会永远停在 blocked，待执行筛选又把它列为 due，形成领取僵局。
      const { rows: releasedRows } = await repository.update_ops_job_schedule_slots_4([slot.slot_id]);
      return releasedRows[0] || slot;
    }
    if (dependencies.length || (datasetRequirements || []).length) {
      const states = await taskDependencyStates(slot, dependencies);
      const datasets = await datasetDependencyState(slot, definition);
      if (dependencies.every(code => states.get(code) === 'succeeded') && datasets.ready) {
        const { rows: releasedRows } = await repository.update_ops_job_schedule_slots_4([slot.slot_id]);
        return releasedRows[0] || slot;
      }
    }
    return slot;
  }
  if (slot.status === 'failed' && slot.result_summary && slot.result_summary.timed_out) return slot;
  const { rows } = await repository.select_job_runs([slot.slot_id]);
  let run = rows[0];
  if (!run) {
    const legacy = await repository.select_job_runs_1([slot.job_code, slot.scheduled_for, Number(getJobDefinition(slot.job_code).deadlineMinutes || 180)]);
    run = legacy.rows[0];
  }
  if (!run || !['done', 'failed'].includes(run.status)) return slot;
  const requestedStatus = run.status === 'done' ? 'succeeded' : 'failed';
  const requiresDataWatermark = definition.requiresDataWatermark !== false;
  const runResult = run.result_json && typeof run.result_json === 'object' ? run.result_json : {};
  // 正常续批的本批运行记录虽然是 done，但槽位已经回到 pending；不能被恢复扫描误收敛为 succeeded。
  if (run.status === 'done' && (runResult.continuationRequired === true || runResult.ok === false)) return slot;
  const skipWatermark = runResult.watermarkNotRequired === true || stageCompletionEvidence(definition, runResult, slot.request_payload || {});
  const dataAsOf = requestedStatus === 'succeeded' && requiresDataWatermark && !skipWatermark
    ? await queryDataAsOf(slot.job_code, slot.business_date).catch(() => null)
    : null;
  const nextStatus = requestedStatus === 'succeeded' && requiresDataWatermark && !skipWatermark
    && !isDataAsOfFresh(dataAsOf, slot.business_date, definition) ? 'degraded' : requestedStatus;
  const resultSummary = { ...runResult, source: 'job_runs', runId: run.id, detail: sanitizeJobError(run.detail || '') };
  if (nextStatus === 'succeeded') {
    const { verifySlotRecoveryEvidence } = require('./jobRecoveryEvidence');
    const evidence = await verifySlotRecoveryEvidence(
      { ...slot, status: 'succeeded', data_as_of: dataAsOf || slot.data_as_of, result_summary: resultSummary },
      (sql, params) => jobScheduleSlotsRepository.runQuery(sql, params)
    );
    if (!evidence.recovered) return slot;
  }
  const version = slotVersionText(slot);
  if (!version) {
    console.warn(`[job-slot] 恢复写入跳过 slot=${slot.slot_id}：缺少数据库精确版本，无法安全核对`);
    return slot;
  }
  const updated = await repository.update_ops_job_schedule_slots_5([slot.slot_id, nextStatus, run.id, dataAsOf,
      nextStatus === 'failed' ? sanitizeJobError(run.detail || '') : nextStatus === 'degraded' ? '运行记录成功但未形成可确认的数据日期' : null,
      JSON.stringify(resultSummary), version]);
  if (updated.rows[0] && nextStatus === 'degraded') {
    const { notifyJobFailure } = require('./jobAlertMailer');
    await notifyJobFailure({
      jobCode: slot.job_code,
      slotId: slot.slot_id,
      alertKey: `slot:${slot.slot_id}:degraded`,
      alertType: 'degraded',
      subject: `后台任务数据未确认：${getJobDefinition(slot.job_code).label}`,
      summary: '任务执行记录显示成功，但没有找到不早于计划日期的数据日期，请检查上游接口和入库结果。',
      }).catch(error => console.warn('[job-alert] 降级告警失败:', error.message));
  }
  if (updated.rows[0] && nextStatus === 'succeeded') {
    const { resolveJobSlotAlerts } = require('./jobAlertMailer');
    await resolveJobSlotAlerts(updated).catch(error => console.warn('[job-alert] 重新校验恢复告警处理失败:', error.message));
  }
  return updated.rows[0] || slot;
}

async function syncScheduleSlots(now = new Date()) {
  const today = dateText(now);
  const allDates = [today];
  let cursor = today;
  for (let i = 0; i < 31; i++) {
    cursor = previousDate(cursor);
    allDates.push(cursor);
  }
  await prefetchMarketFacts('HK', allDates);
  const created = [];
  const conflicts = [];
  // 阶段 2/3 波次收敛（方案 5.2 / 5.3）：默认只排波次一 + 7 个凌晨收敛任务；
  // 带 supersededBy 的旧任务保留定义、手工补跑与旧槽查询，但不再自动生成计划槽。
  // JOB_CONVERGENCE_ENABLED=0 时恢复旧排程并跳过新收敛任务，一键回退。
  const convergenceEnabled = jobConvergenceEnabled();
  for (const definition of JOB_DEFINITIONS) {
    if (definition.manualOnly || definition.disabled) continue;
    if (convergenceEnabled && definition.supersededBy) continue;
    if (!convergenceEnabled && CONVERGED_JOB_CODES.includes(definition.jobCode)) continue;
    if (definition.intervalMinutes && definition.intervalMinutes > 0) {
      const shParts = shanghaiParts(now);
      const curH = Number(shParts.hour);
      const curM = Number(shParts.minute);
      const totalMins = (Number.isFinite(curH) ? curH : 0) * 60 + (Number.isFinite(curM) ? curM : 0);
      const interval = Math.max(1, Number(definition.intervalMinutes));
      const bucketStartMin = Math.floor(totalMins / interval) * interval;
      const bucketHour = Math.floor(bucketStartMin / 60);
      const bucketMinute = bucketStartMin % 60;
      const scheduledFor = scheduledDate(today, bucketHour, bucketMinute);
      const slot = await ensureSlot(definition.jobCode, scheduledFor, today, 'scheduled', { mode: definition.mode || 'core' });
      const current = await reconcileSlot(slot);
      created.push(current);
      continue;
    }
    const schedules = [
      { hour: definition.hour, minute: definition.minute, mode: definition.mode || 'core' },
      ...(definition.additionalSchedules || []),
    ];
    for (const schedule of schedules) {
      const scheduleDefinition = { ...definition, ...schedule };
      const candidateDates = allDates.filter(date =>
        isSlotDayAllowed(date, scheduleDefinition) && (!scheduleDefinition.monthly || date.slice(8, 10) === '01'));
      const dates = definition.catchupMode === 'latest_only' ? candidateDates.slice(0, 1) : allDates;
      for (const businessDate of dates) {
        if (scheduleDefinition.monthly && businessDate.slice(8, 10) !== '01') continue;
        if (!isSlotDayAllowed(businessDate, scheduleDefinition)) continue;
        const resolvedSchedule = await resolveScheduleForDate(definition, scheduleDefinition, businessDate);
        if (!resolvedSchedule) continue;
        const scheduledFor = scheduledDate(businessDate, resolvedSchedule.hour, resolvedSchedule.minute);
        const windowMinutes = definition.catchupWindowMinutes || definition.deadlineMinutes || 180;
        if (businessDate !== today && scheduledFor.getTime() + windowMinutes * 60000 < now.getTime()) continue;
        // 日常补数槽必须带明确市场与目标交易日：缺目标交易日就不生成槽，
        // 不能让 Runner 退回"业务日=当天"把未收盘的一天算成缺口。
        const targetTradeDate = await resolveScheduleTargetTradeDate(resolvedSchedule, businessDate);
        if (resolvedSchedule.targetTradeDate && !targetTradeDate) continue;
        const requestPayload = { mode: resolvedSchedule.mode || 'core' };
        if (resolvedSchedule.market) requestPayload.market = String(resolvedSchedule.market).toUpperCase();
        if (targetTradeDate) requestPayload.targetTradeDate = targetTradeDate;
        if (Object.prototype.hasOwnProperty.call(resolvedSchedule, 'freshnessGate')) requestPayload.freshnessGate = Boolean(resolvedSchedule.freshnessGate);
        let slot;
        try {
          slot = await ensureSlot(definition.jobCode, scheduledFor, businessDate, 'scheduled', requestPayload);
        } catch (error) {
          // F-01：单槽模式冲突绝不得抛穿 syncScheduleSlots 拖垮全站 Worker 调度；保留原槽并继续其余排程。
          if (error && error.code === 'SLOT_MODE_CONFLICT') {
            console.error('[job-slot] ' + error.message);
            conflicts.push({
              jobCode: definition.jobCode,
              scheduledFor: scheduledFor.toISOString(),
              businessDate,
              requestedMode: requestPayload.mode || 'core',
              slotId: error.slotId || null,
              error: error.message,
            });
            continue;
          }
          throw error;
        }
        if (slot && businessDate === today && Number.isInteger(definition.previousScheduledMinute)) {
          const previousScheduledFor = scheduledDate(businessDate, resolvedSchedule.hour, definition.previousScheduledMinute);
          await repository.skipReplacedScheduledSlot(definition.jobCode, previousScheduledFor, slot.slot_id);
        }
        const current = await reconcileSlot(slot);
        // 漏跑只看“已过计划期限且没有有效等待”。官方待披露、字段复查冷却和正常续批
        // 都有 next_attempt_at 和阶段证据，属于等待而不是故障，不能按计划时间误报。
        const waitingState = slotWaitingState(current, now);
        if (current.status === 'pending' && !waitingState.waiting
            && now.getTime() > scheduledFor.getTime() + definition.deadlineMinutes * 60000) {
          const { notifyJobFailure } = require('./jobAlertMailer');
          await notifyJobFailure({
            jobCode: definition.jobCode,
            slotId: current.slot_id,
            alertKey: `slot:${current.slot_id}:late`,
            alertType: 'late',
            subject: `后台任务漏跑：${definition.label}`,
            summary: `计划时间 ${scheduledFor.toISOString()} 后仍未完成，请在后台任务页面补跑或确认接管。`,
          }).catch(error => console.warn('[job-alert] 漏跑告警处理失败:', error.message));
        }
        created.push(current);
      }
    }
  }
  return { ok: true, count: created.length, slots: created, conflicts };
}

async function claimSlot(slotId, workerId = WORKER_ID, triggerType = 'scheduled') {
  const lookup = await repository.select_ops_job_schedule_slots_1([slotId]);
  if (!lookup.rows[0]) return null;
  const definition = getJobDefinition(lookup.rows[0].job_code);
  if (definition.disabled) return null;
  // R4-01：领取必须按槽位模式解析依赖。原实现读全局 dependencyCodes，
  // 导致显式声明"无依赖"的选股模式仍被 A 股转债链挡住（待执行筛选却已按模式放行），
  // 出现"列为 due 但永远领不到"的僵局。
  const dependencies = scheduledDependenciesFor(definition, lookup.rows[0]);
  if (dependencies.length) {
    const states = await taskDependencyStates(lookup.rows[0], dependencies);
    if (dependencies.some(code => ['failed', 'degraded', 'blocked'].includes(states.get(code)))) {
      await repository.update_ops_job_schedule_slots_6([slotId, `依赖任务未成功：${dependencies.map(code => `${code}=${states.get(code) || 'missing'}`).join(', ')}`]);
      return null;
    }
    if (dependencies.some(code => !states.has(code) || ['pending', 'running', 'waiting_external'].includes(states.get(code)))) return null;
  }
  const datasets = await datasetDependencyState(lookup.rows[0], definition);
  if (!datasets.ready) {
    if (datasets.failed) {
      await repository.update_ops_job_schedule_slots_6([slotId, `依赖数据分区未发布：${datasets.detail}`]);
    }
    return null;
  }
  // 执行令牌（2026-10-25）：每次领取生成唯一令牌，接管时必然更换。
  // 旧执行后续的续租/状态写入/收件进度必须因令牌不匹配而影响 0 行，不能写回新执行。
  const executionToken = require('crypto').randomUUID();
  const { rows } = await repository.update_ops_job_schedule_slots_7([slotId, workerId, triggerType, definition.maxAttempts || 3, definition.timeoutMinutes || 30, executionToken]);
  return rows[0] || null;
}

async function recoverExpiredSlots() {
  await repository.update_job_runs();
  const { rows } = await repository.select_ops_job_schedule_slots_2();
  for (const slot of rows) {
    const definition = getJobDefinition(slot.job_code);
    // 租约回收由仓储按合同结算：counters 槽结算一次 fail_count，legacy 槽不加新列
    // （它的失败已由领取时的 attempt_count+1 表达）。这里按结算后的序号判定是否还能继续。
    const progress = retryProgressOf(slot);
    const nextStatus = progress.current <= (definition.maxAttempts || 3) ? 'pending' : 'failed';
    const retryDelays = Array.isArray(definition.retryDelaysMinutes) ? definition.retryDelaysMinutes : [5, 15, 45];
    const retryDelay = definition.retryPolicy === 'external'
      ? Number(retryDelays[Math.min(progress.delayIndex, retryDelays.length - 1)] || 15)
      : Number(retryDelays[Math.min(progress.delayIndex, retryDelays.length - 1)] || 5);
    await repository.update_ops_job_schedule_slots_8([slot.slot_id, nextStatus, retryDelay]);
    if (nextStatus === 'failed') {
      const { notifyJobFailure } = require('./jobAlertMailer');
      await notifyJobFailure({
        jobCode: slot.job_code,
        slotId: slot.slot_id,
        alertKey: `slot:${slot.slot_id}:lease-exhausted`,
        alertType: 'failure',
        subject: `后台任务租约失败：${slot.job_code}`,
        summary: `计划实例 ${slot.slot_id} 的租约已过期并达到最大尝试次数，请在后台检查后手工处理。`,
      }).catch(error => console.warn('[job-alert] 租约失败告警发送失败:', error.message));
    }
  }
  return rows.length;
}

function attemptLimit(slot,definition){
  return (definition.maxAttempts||3)+(slot.job_code==='nav_snapshot'&&slot.result_summary?.dependencyRecovery?1:0);
}

// 失败预算的读取口径（迁移 206 的 retry_contract 边界）：
//   legacy  —— 存量未结槽，旧 attempt_count 已含本次领取（领取时 +1），不再加一；
//   counters —— 新槽，fail_count 只在结算时增长，本次失败是 count+1。
// 返回 current=本次失败后的序号、delayIndex=退避档位下标。
function retryProgressOf(slot) {
  const legacy = Boolean(slot && slot.retry_contract === 'legacy');
  const count = legacy ? Number(slot && slot.attempt_count || 0) : Number(slot && slot.fail_count || 0);
  return {
    legacy,
    count,
    current: count + (legacy ? 0 : 1),
    delayIndex: legacy ? Math.max(count - 1, 0) : count,
  };
}

async function recoverNavDependencies(query=(sql,params)=>jobScheduleSlotsRepository.runQuery(sql,params)){
  const {rows}=await layerSql.recoverNavDependenciesLayerQuery1(query, []);
  for(const slot of rows){
    const summary=slot.result_summary||{};
    if((slot.request_payload?.mode||'core')!=='core'||summary.continuationStopReason||summary.continuationBlocked)continue;
    if(!require('../jobs/navSnapshot').isCashIncomeDependencyWait(summary.failedAccounts||[],summary.repoRates))continue;
    const date=businessDateText(slot.business_date),evidence=[];
    let ready=true;
    for(const account of summary.failedAccounts){
      for(const diagnostic of account.diagnostics){
        if(diagnostic.date&&diagnostic.date!==date){ready=false;break;}
        for(const pending of diagnostic.pending){
          if(pending.date&&pending.date!==date){ready=false;break;}
          let result;
          if(pending.reason==='missing_repo_daily_rate'){
            result=await layerSql.recoverNavDependenciesLayerQuery2(query, [], [date]);
          }else{
            result=await layerSql.recoverNavDependenciesLayerQuery3(query, [], [pending.code,date,require('./cashDividendFacts').PARSER]);
          }
          if(result.rows.length!==1){ready=false;break;}
          evidence.push({reason:pending.reason,code:pending.code,...result.rows[0]});
        }
      }
    }
    if(!ready||!evidence.some(e=>new Date(e.evidence_at)>new Date(slot.updated_at)))continue;
    await query(`UPDATE ops.job_schedule_slots SET status='pending',next_attempt_at=now(),trigger_type='auto_retry',
      result_summary=result_summary||jsonb_build_object('dependencyRecovery',$2::jsonb),updated_at=now()
      WHERE slot_id=$1 AND status='blocked' AND acknowledged_at IS NULL AND NOT(result_summary ? 'dependencyRecovery')`,
      [slot.slot_id,JSON.stringify({evidence,businessDate:date,previousAttempts:slot.attempt_count})]);
  }
}

// 存量旧槽核对入口：syncScheduleSlots 只覆盖本次候选日期和补偿窗口，过期记录会永远
// 留在 pending/failed/waiting_external 里。这里在 Worker 周期内按 slot_id 轮转分页，
// 保证超过一页也能最终遍历，且只做数据库证据核对，不触发外部采集或重跑任务。
const SWEEP_MIN_AGE_MINUTES = 60;
const SWEEP_PAGE_SIZE_MAX = 50;
let sweepCursor = 0;

async function sweepStaleSlots(limit = 20) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), SWEEP_PAGE_SIZE_MAX);
  // 到期的就绪等待先重验：它们是当天关键路径（收盘/净值），不能被旧槽分页排在后面。
  // 这里仍然是同一个周期入口，不新增轮询器。
  const readiness = await reconcileReadinessSlots(Math.min(safeLimit, 20)).catch(error => {
    console.warn('[job-slot] 就绪等待重验失败:', error.message);
    return null;
  });
  const rows = await jobScheduleSlotsRepository.listStaleSlots(sweepCursor, SWEEP_MIN_AGE_MINUTES, safeLimit);
  if (!rows.length) {
    const wrapped = sweepCursor > 0;
    sweepCursor = 0;
    return { ok: true, scanned: 0, changed: 0, changes: [], cursorReset: wrapped, readiness };
  }
  const changes = [];
  for (const slot of rows) {
    sweepCursor = Number(slot.slot_id);
    const after = await reconcileSlot(slot).catch(error => {
      console.warn(`[job-slot] 旧槽核对失败 slot=${slot.slot_id}:`, error.message);
      return slot;
    });
    if (after && after.status !== slot.status) {
      changes.push({ slotId: Number(slot.slot_id), jobCode: slot.job_code, from: slot.status, to: after.status });
    }
  }
  return { ok: true, scanned: rows.length, changed: changes.length, changes, cursor: sweepCursor, readiness };
}

async function listDueSlots(limit = 20, options = {}) {
  await recoverNavDependencies();
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  // R2-006：分类（tier）由编排层按任务定义算出，SQL 只按它排序/过滤，
  // 这样"核心候选"和"历史候选"可以分别取，不会让历史积压把核心挤到 LIMIT 之外。
  const retryPolicies = JOB_DEFINITIONS.filter(definition => !definition.disabled).map(definition => ({
    job_code: definition.jobCode,
    max_attempts: definition.maxAttempts || 3,
    tier: typeof options.tierOf === 'function' ? options.tierOf(definition) : 1,
  }));
  const tierFilter = Array.isArray(options.tiers) && options.tiers.length ? options.tiers : null;
  const { rows } = await repository.select_ops_job_schedule_slots_3([safeLimit, JSON.stringify(retryPolicies), tierFilter]);
  const due = [];
  for (const slot of rows) {
    const definition = getJobDefinition(slot.job_code);
    if (retryProgressOf(slot).count >= attemptLimit(slot,definition)) continue;
    const dependencies = scheduledDependenciesFor(definition, slot);
    if (dependencies.length) {
      const states = await taskDependencyStates(slot, dependencies);
      const dependencyFailed = dependencies.some(code => ['failed', 'degraded', 'blocked'].includes(states.get(code)));
      const dependencyPending = dependencies.some(code => !states.has(code) || ['pending', 'running', 'waiting_external'].includes(states.get(code)));
      if (dependencyFailed) {
        const blocked = await repository.update_ops_job_schedule_slots_9([slot.slot_id, `依赖任务未成功：${dependencies.map(code => `${code}=${states.get(code) || 'missing'}`).join(', ')}`]);
        if (blocked.rows[0]) {
          const { notifyJobFailure } = require('./jobAlertMailer');
          await notifyJobFailure({
            jobCode: slot.job_code,
            slotId: slot.slot_id,
            alertKey: `slot:${slot.slot_id}:blocked`,
            alertType: 'dependency_blocked',
            subject: `后台任务被依赖任务阻塞：${definition.label}`,
            summary: blocked.rows[0].last_error,
          }).catch(error => console.warn('[job-alert] 依赖阻塞告警失败:', error.message));
        }
        continue;
      }
      if (dependencyPending) continue;
      if (slot.status === 'blocked') {
        await repository.update_ops_job_schedule_slots_10([slot.slot_id]);
        slot.status = 'pending';
      }
    }
    const datasets = await datasetDependencyState(slot, definition);
    if (!datasets.ready) {
      if (datasets.failed) {
        if (isReadinessPilot(definition)) {
          // 试点任务：分区缺失/未达标只是"还没就绪"，转 waiting_readiness 等检查点，
          // 不写数据集故障告警、不判永久失败；硬截止才升级。
          const entry = readinessEnterPatch(slot, definition, new Date(), 'dependency', datasets.scopeKeys && datasets.scopeKeys[0]);
          const waiting = await repository.update_ops_job_schedule_slots_25([
            slot.slot_id, entry.nextCheckAt, JSON.stringify(entry.patch),
            `等待数据分区就绪：${datasets.detail}`,
          ]);
          if (waiting.rows[0]) {
            slot.status = 'waiting_readiness';
            continue;
          }
        }
        const blocked = await repository.update_ops_job_schedule_slots_9([slot.slot_id, `依赖数据分区未发布：${datasets.detail}`]);
        if (blocked.rows[0]) {
          const { notifyJobFailure } = require('./jobAlertMailer');
          await notifyJobFailure({
            jobCode: slot.job_code,
            slotId: slot.slot_id,
            ...(datasets.scopeKeys && datasets.scopeKeys[0] ? { scopeType: 'dataset', scopeKey: datasets.scopeKeys[0] } : {}),
            alertKey: `slot:${slot.slot_id}:dataset-blocked`,
            alertType: 'dependency_blocked',
            subject: `后台任务数据依赖未发布：${definition.label}`,
            summary: `任务未执行，已保留上一份有效结果。${datasets.detail}`,
          }).catch(error => console.warn('[job-alert] 数据依赖阻断告警失败:', error.message));
        }
      }
      continue;
    }
    due.push(slot);
  }
  return due;
}

function normalizeDataAsOf(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function isDataAsOfFresh(dataAsOf, businessDate, definition = {}, now = new Date()) {
  if (!dataAsOf || !businessDate) return false;
  const actual = new Date(dataAsOf).getTime();
  if (!Number.isFinite(actual)) return false;
  if (definition.freshnessMode === 'max_age') {
    const reference = new Date(now).getTime();
    const maxAgeMinutes = Math.max(Number(definition.freshnessMaxAgeMinutes) || 0, 0);
    if (!Number.isFinite(reference) || maxAgeMinutes <= 0) return false;
    const age = reference - actual;
    return age >= 0 && age < maxAgeMinutes * 60000;
  }
  const expectedDate = expectedDataDate(definition.jobCode || '', businessDate);
  const expected = expectedDate ? new Date(`${expectedDate}T00:00:00Z`).getTime() : NaN;
  const maxLagDays = Math.max(Number(definition.freshnessMaxLagDays) || 0, 0);
  const earliestAccepted = expected - maxLagDays * 86400000;
  return Number.isFinite(expected) && actual >= earliestAccepted;
}

async function queryDataAsOf(jobCode, businessDate) {
  if (jobCode === 'holiday_sync') {
    const { loadHolidays } = require('../config/holidays');
    return normalizeDataAsOf(loadHolidays().updatedAt);
  }
  const queries = {
    // 手动回查可能晚于正式快照写入、但数据日期更旧；水位必须取所有快照中的最新数据日期。
    bond_safety_refresh: `SELECT MAX(COALESCE(source_updated_at, refreshed_at)) AS data_as_of FROM bond_safety_snapshots`,
    hk_rate: `SELECT max(rate_date)::text AS data_as_of FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY'`,
    nav_snapshot: `SELECT to_char(max(nav_date), 'YYYY-MM-DD') AS data_as_of FROM nav_history`,
    index_baseline: `SELECT max(date)::text AS data_as_of FROM index_history`,
    index_recent: `SELECT max(date)::text AS data_as_of FROM index_history`,
    ipo_calendar_refresh: `SELECT max(to_date(report_date, 'YYYYMMDD'))::text AS data_as_of
      FROM ipo_reports WHERE report_date ~ '^\\d{8}$'`,
    ipo_history_sync: `SELECT max(last_success_date)::text AS data_as_of FROM ops.sync_cursors WHERE scope_key='global:ipo_history'`,
    stock_analysis_refresh: `SELECT max(NULLIF(snapshot.payload->>'latest_market_trade_date','')::date)::text AS data_as_of
      FROM analytics.stock_overview_latest latest
      JOIN LATERAL (
        SELECT payload FROM analytics.analysis_snapshots
         WHERE instrument_id=latest.instrument_id AND as_of_date=latest.as_of_date AND snapshot_type='stock_analysis'
         ORDER BY created_at DESC LIMIT 1
      ) snapshot ON true`,
    hk_trade_rules_sync: `SELECT max(source_updated_at)::text AS data_as_of FROM market.instrument_trade_rules`,
    // 套利任务必须同时确认港交所、上交所和深交所；取 max 会被单一来源的成功掩盖另一来源的落后。
    arbitrage_sync: `SELECT LEAST(
      COALESCE((SELECT max(last_success_date) FROM ops.sync_cursors WHERE scope_key='arbitrage_hkex' AND dataset_code='hkex_announcements'), '1900-01-01'::date),
      COALESCE((SELECT max(last_success_date) FROM ops.sync_cursors WHERE scope_key='arbitrage_sse' AND dataset_code='sse_announcements'), '1900-01-01'::date),
      COALESCE((SELECT max(last_success_date) FROM ops.sync_cursors WHERE scope_key='arbitrage_szse' AND dataset_code='szse_announcements'), '1900-01-01'::date)
    )::text AS data_as_of`,
    convertible_bond_announcement_history_sync: `SELECT max(last_success_date)::text AS data_as_of
      FROM ops.sync_cursors WHERE scope_key='convertible_bond_announcement_history' AND dataset_code='official_announcements'`,
    convertible_bond_universe_refresh: `SELECT max(last_success_date)::text AS data_as_of
      FROM ops.sync_cursors WHERE scope_key='convertible_bond_universe' AND dataset_code='cb_basic_cb_daily'`,
    convertible_bond_valuation_refresh: `SELECT max(trade_date)::text AS data_as_of FROM analytics.convertible_bond_valuation_daily`,
    market_volatility_sync: `SELECT LEAST(
      COALESCE((SELECT max(trade_date) FROM market.market_valuation_daily WHERE market_code='CN' AND benchmark_code='CSI300' AND source_code='lixinger_official'), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM market.market_valuation_daily WHERE market_code='CN' AND benchmark_code='CSIALL' AND source_code='lixinger_official'), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM market.market_valuation_daily WHERE market_code='HK' AND benchmark_code='HSI' AND source_code IN ('hsi_official','lixinger_official')), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM market.sovereign_yield_daily WHERE market_code='CN' AND tenor_years=10 AND source_code IN ('chinabond','lixinger_official')), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM market.sovereign_yield_daily WHERE market_code='US' AND tenor_years=10 AND source_code='tushare_us_tycr'), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM analytics.graham_index_daily WHERE market_code='CN' AND benchmark_code='CSI300'), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM analytics.graham_index_daily WHERE market_code='CN' AND benchmark_code='CSIALL'), '1900-01-01'::date),
      COALESCE((SELECT max(month) FROM market.money_supply_monthly WHERE market_code='CN'), '1900-01-01'::date),
      COALESCE((SELECT max(trade_date) FROM market.a_share_market_cap_daily WHERE source_code IN ('tushare_daily_basic','lixinger_official')), '1900-01-01'::date)
    )::text AS data_as_of`,
  };
  const marketClosePredicates = {
    'market_close:A股': `p.code ~ '^(00|30|60|68|92|4|8)' AND char_length(p.code)>=6 AND COALESCE(p.market,'') <> '港股' AND COALESCE(p.subtype,'') <> '港股' AND COALESCE(p.name,'') !~ '(债|转债)'`,
    'market_close:港股': `(COALESCE(p.market,'')='港股' OR COALESCE(p.subtype,'')='港股' OR char_length(p.code)=5)`,
    'market_close:可转债': `p.code ~ '^(11|12)' AND COALESCE(p.market,'') <> '港股' AND COALESCE(p.subtype,'') <> '港股'`,
    'market_close:LOF/ETF': `p.code ~ '${classifyCode.FUND_ETF_SQL_PREFIX}' AND char_length(p.code)=6 AND COALESCE(p.market,'') <> '港股' AND COALESCE(p.subtype,'') <> '港股'`,
  };
  const marketPredicate = marketClosePredicates[jobCode];
  const isHkClose = jobCode === 'market_close:港股';
  // 收盘水位必须使用同一账户、市场和证券的已确认终盘价。候选价、旧价或
  // UNKNOWN 市场不能让编排器跳过 Runner；港股五位与六位前导零代码属于同一身份。
  const priceIdentity = isHkClose
    ? `dp.market='HK' AND (dp.code=p.code OR (dp.code ~ '^[0-9]{5,6}$' AND p.code ~ '^[0-9]{5,6}$'
        AND dp.code ~ '[1-9]' AND p.code ~ '[1-9]'
        AND regexp_replace(dp.code, '^0+', '')=regexp_replace(p.code, '^0+', '')))`
    : `dp.market='CN' AND dp.code=p.code`;
  const sql = queries[jobCode] || (marketPredicate
    ? `SELECT CASE WHEN NOT EXISTS (
         SELECT 1
         FROM positions p
        WHERE (${marketPredicate}) AND NOT EXISTS (
          SELECT 1 FROM daily_prices dp
           WHERE dp.username=p.username AND dp.account_name=p.account_name AND dp.price_date=$1::date
             AND ${priceIdentity} AND dp.quality='confirmed' AND dp.is_final=true
        )
      ) THEN $1::text ELSE NULL END AS data_as_of`
    : null);
  if (!sql) return null;
  const normalizedBusinessDate = normalizeBusinessDate(businessDate);
  // 仓储这一层返回的是行数组本身（不是 { rows }）；按 { rows } 解构会拿到 undefined，
  // 导致水位判定抛错被下面的 catch 吞成 null，凡是靠本函数取水位的任务都会被误判“数据日期缺失”。
  const rows = await jobScheduleSlotsRepository.selectDataAsOfDate(sql, marketPredicate ? [normalizedBusinessDate] : []);
  if (!rows[0] || !rows[0].data_as_of) return null;
  if (jobCode === 'hk_rate') return normalizeDataAsOf(rows[0].data_as_of);
  const raw = String(rows[0].data_as_of).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : normalizeDataAsOf(rows[0].data_as_of);
}

async function resolveDataAsOf(jobCode, businessDate, resultSummary = {}) {
  const candidates = [
    resultSummary?.data_as_of,
    resultSummary?.dataAsOf,
    resultSummary?.window_end,
    resultSummary?.trade_date,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeDataAsOf(candidate);
    if (normalized) return normalized;
  }
  return queryDataAsOf(jobCode, businessDate).catch(() => null);
}

async function completeSlot(slotId, status, resultSummary, errorMessage, runId, expectedToken) {
  const allowed = ['succeeded', 'degraded', 'failed', 'blocked', 'skipped'];
  const requestedStatus = allowed.includes(status) ? status : 'failed';
  const current = await repository.select_ops_job_schedule_slots_4([slotId]);
  if (!current.rows[0]) return null;
  const definition = getJobDefinition(current.rows[0].job_code);
  resultSummary = await mergeSlotExternalCallSummary(slotId, resultSummary || {}, expectedToken);
  const request = current.rows[0].request_payload || {};
  const requestedMode = request.mode || (request.targetCodes?.length ? 'targeted' : definition.mode || 'core');
  const phase = definition.datasetPublicationByMode?.[requestedMode];
  // 任何失败结果都不能被调用方传入的 succeeded 覆盖，避免后台显示假成功。
  const resultFailed = resultSummary && (
    resultSummary.ok === false || resultSummary.status === 'failed' || Boolean(resultSummary.error)
    || (phase?.requireStageComplete && resultSummary.stageComplete !== true)
    || (phase?.requiresDataWatermark === false
      && !stageCompletionEvidence(definition, resultSummary, current.rows[0].request_payload || {}))
  );
  const effectiveStatus = requestedStatus === 'succeeded' && resultFailed ? 'failed' : requestedStatus;
  const skipWatermark = resultSummary && (resultSummary.watermarkNotRequired === true
    || stageCompletionEvidence(definition, resultSummary, current.rows[0].request_payload || {}));
  const requiresDataWatermark = definition.requiresDataWatermark !== false && !skipWatermark;
  const dataAsOf = effectiveStatus === 'succeeded' && requiresDataWatermark
    ? await resolveDataAsOf(current.rows[0].job_code, current.rows[0].business_date, resultSummary)
    : null;
  const nextStatus = effectiveStatus === 'succeeded' && requiresDataWatermark
    && !isDataAsOfFresh(dataAsOf, current.rows[0].business_date, definition) ? 'degraded' : effectiveStatus;
  const finalError = nextStatus === 'degraded' && !errorMessage
    ? (dataAsOf ? `任务数据日期过旧：${normalizeBusinessDate(dataAsOf)}，未达到计划要求；请检查受影响证券明细和上游数据` : '任务完成但数据日期缺失，请检查上游返回和入库结果')
    : errorMessage;
  const { assertValidSlotTransition } = require('../domain/jobSlotStateMachine');
  if (current.rows[0].status) {
    assertValidSlotTransition(current.rows[0].status, nextStatus, `completeSlot:${slotId}`);
  }
  const { rows } = await repository.update_ops_job_schedule_slots_11([slotId, nextStatus, JSON.stringify(sanitizeJobResult(resultSummary || {})), finalError ? sanitizeJobError(finalError) : null, runId || null, dataAsOf,
      expectedToken || null]);
  const completed = rows[0] || null;
  // 传了执行令牌却影响 0 行：说明令牌被接管或租约已过期，本次收尾不被承认。
  // 保留 running 让恢复流程回收重跑，绝不在日志之外伪装成成功。
  if (!completed && expectedToken) {
    console.warn(`[job-slot] 收尾被拒绝（执行资格已失效）slot=${slotId} status=${nextStatus}`);
  }
  if (completed && nextStatus === 'succeeded') {
    const { resolveJobSlotAlerts } = require('./jobAlertMailer');
    await resolveJobSlotAlerts(completed).catch(error => console.warn('[job-alert] 恢复告警处理失败:', error.message));
  }
  if (completed && nextStatus === 'degraded') {
    const { notifyJobFailure } = require('./jobAlertMailer');
    await notifyJobFailure({
      jobCode: current.rows[0].job_code,
      slotId,
      alertKey: `slot:${slotId}:degraded`,
      alertType: 'degraded',
      subject: `后台任务数据未确认：${getJobDefinition(current.rows[0].job_code).label}`,
      summary: completed.last_error || '任务执行成功，但产出数据日期早于计划日期。',
    }).catch(error => console.warn('[job-alert] 降级告警失败:', error.message));
  }
  return completed;
}

async function deferSlot(slotId, errorMessage, resultSummary, delayMinutes = 5, runId = null, expectedToken = null) {
  resultSummary = await mergeSlotExternalCallSummary(slotId, resultSummary || {}, expectedToken);
  const { rows } = await repository.update_ops_job_schedule_slots_12([slotId, String(Math.max(Number(delayMinutes) || 5, 1)), JSON.stringify(sanitizeJobResult(resultSummary || {})),
      errorMessage ? sanitizeJobError(errorMessage) : null, runId, expectedToken || null]);
  if (!rows[0] && expectedToken) {
    console.warn(`[job-slot] 退避写入被拒绝（执行资格已失效）slot=${slotId}`);
  }
  return rows[0] || null;
}

async function waitForExternalSlot(slotId, errorMessage, resultSummary, retryAt = null, runId = null, expectedToken = null) {
  const parsedRetryAt = retryAt ? new Date(retryAt) : null;
  const nextAttemptAt = parsedRetryAt && !Number.isNaN(parsedRetryAt.getTime())
    ? parsedRetryAt : new Date(Date.now() + 30 * 60 * 1000);
  resultSummary = await mergeSlotExternalCallSummary(slotId, resultSummary || {}, expectedToken);
  const safeSummary = sanitizeJobResult({
    ...(resultSummary || {}),
    waitingExternal: true,
    recoverAt: nextAttemptAt.toISOString(),
  });
  const { rows } = await repository.update_ops_job_schedule_slots_13([slotId, nextAttemptAt, JSON.stringify(safeSummary), runId,
      errorMessage ? sanitizeJobError(errorMessage) : null, expectedToken || null]);
  return rows[0] || null;
}

// ===== 就绪等待（方案 2026-11-18 P0-A）=====
// 发布、锁争用和依赖分区未就绪都不是"任务执行失败"。旧实现把它们按普通 failed 处理，
// 零外采的等待也会吃掉失败预算（生产 2568029 两次 DATASET_LOCKED 即此）。
// 这里把三类等待统一为 waiting_readiness，失败预算只留给真实执行失败。
// 就绪检查点和边界均按上海时间换算。
const {
  READINESS_WAIT_KINDS: READINESS_KINDS,
  readinessMoment, isReadinessPilot, nextReadinessCheckpoint, readinessBoundaryMoment,
} = require('./jobReadiness');

// 进入就绪等待时写入的摘要增量：一个作用域只记录一个下一检查点，
// 首次观测（firstReadyAt）由后续阶段写入并保留最早值，这里不覆盖它。
function readinessEnterPatch(slot, definition, now, waitKind, target) {
  const nextCheckAt = nextReadinessCheckpoint(slot, definition, now);
  const escalateAt = readinessBoundaryMoment(slot, definition, 'readinessEscalateAt');
  const stopAt = readinessBoundaryMoment(slot, definition, 'readinessStopAt');
  return {
    nextCheckAt,
    patch: sanitizeJobResult({
      waitingReadiness: true,
      waitingExternal: false,
      waitKind,
      readinessBusinessDate: normalizeBusinessDate(slot.business_date),
      readinessNextCheckAt: nextCheckAt.toISOString(),
      readinessEscalateAt: escalateAt ? escalateAt.toISOString() : null,
      readinessStopAt: stopAt ? stopAt.toISOString() : null,
      ...(target ? { readinessTarget: String(target).slice(0, 200) } : {}),
    }),
  };
}

async function waitForReadinessSlot(slotId, options = {}, runId = null, expectedToken = null) {
  const lookup = await repository.select_ops_job_schedule_slots_4([slotId]);
  const slot = lookup.rows[0];
  if (!slot) return null;
  const definition = getJobDefinition(slot.job_code);
  const now = new Date();
  const requested = options.nextCheckAt ? new Date(options.nextCheckAt) : null;
  const requestedFuture = requested && !Number.isNaN(requested.getTime()) && requested.getTime() > now.getTime()
    ? requested : null;
  const configuredNext = requestedFuture || nextReadinessCheckpoint(slot, definition, now);
  const waitKind = READINESS_KINDS.includes(options.waitKind) ? options.waitKind : 'dependency';
  const escalateAt = readinessBoundaryMoment(slot, definition, 'readinessEscalateAt');
  const stopAt = readinessBoundaryMoment(slot, definition, 'readinessStopAt');
  const nextCheckAt = stopAt && !Number.isNaN(stopAt.getTime()) && stopAt.getTime() <= now.getTime()
    ? now
    : (stopAt && !Number.isNaN(stopAt.getTime()) && configuredNext.getTime() > stopAt.getTime() ? stopAt : configuredNext);
  const merged = await mergeSlotExternalCallSummary(slotId, options.resultSummary || {}, expectedToken);
  const safeSummary = sanitizeJobResult({
    ...(merged || {}),
    waitingReadiness: true,
    waitingExternal: false,
    waitKind,
    readinessBusinessDate: normalizeBusinessDate(slot.business_date),
    readinessNextCheckAt: nextCheckAt.toISOString(),
    readinessEscalateAt: escalateAt ? escalateAt.toISOString() : null,
    readinessStopAt: stopAt ? stopAt.toISOString() : null,
    ...(options.target ? { readinessTarget: String(options.target).slice(0, 200) } : {}),
  });
  const { rows } = await repository.update_ops_job_schedule_slots_21([
    slotId, nextCheckAt, JSON.stringify(safeSummary), runId,
    options.errorMessage ? sanitizeJobError(options.errorMessage) : null, expectedToken || null,
  ]);
  return rows[0] || null;
}

async function escalateReadinessSlot(slot, reason) {
  const { notifyJobFailure } = require('./jobAlertMailer');
  const definition = getJobDefinition(slot.job_code);
  const summary = slot.result_summary && typeof slot.result_summary === 'object' ? slot.result_summary : {};
  const kind = String(summary.waitKind || 'dependency');
  await notifyJobFailure({
    jobCode: slot.job_code,
    slotId: slot.slot_id,
    alertKey: `slot:${slot.slot_id}:readiness:${kind}`,
    alertType: reason === 'expired' ? 'failure' : 'failure_warning',
    severity: reason === 'expired' ? 'critical' : 'warning',
    subject: reason === 'expired'
      ? `后台任务数据就绪超期：${definition.label}`
      : `后台任务等待数据就绪：${definition.label}`,
    summary: reason === 'expired'
      ? `本业务日硬截止前仍未就绪（等待类型 ${kind}，目标 ${summary.readinessTarget || '未登记'}）。${slot.last_error || ''}`
      : `已超过升级时刻仍在等待数据就绪（等待类型 ${kind}，目标 ${summary.readinessTarget || '未登记'}），将在硬截止前继续复查。${slot.last_error || ''}`,
  }).catch(error => console.warn('[job-alert] 就绪等待告警失败:', error.message));
}

function readinessObservationKey(observation = {}) {
  return [
    observation.datasetCode || observation.dataset_code || 'unknown',
    observation.scopeKey || observation.scope_key || '',
    observation.businessDate || observation.business_date || '',
    observation.mode || 'core',
  ].join('|');
}

function mergeReadinessEvidence(summary = {}, evidence = {}) {
  const existing = Array.isArray(summary.readinessObservations) ? summary.readinessObservations : [];
  const incoming = Array.isArray(evidence.observations) ? evidence.observations : [];
  const byKey = new Map();
  for (const item of existing) byKey.set(readinessObservationKey(item), item);
  for (const item of incoming) {
    const key = readinessObservationKey(item);
    const prior = byKey.get(key);
    byKey.set(key, {
      ...(prior || {}), ...item,
      observationKey: key,
      firstReadyAt: prior && prior.firstReadyAt
        ? prior.firstReadyAt
        : (item.ready === true ? evidence.observedAt : null),
      lastObservedAt: evidence.observedAt,
    });
  }
  const observations = Array.from(byKey.values()).slice(0, 100);
  const firstReadyCandidates = observations
    .map(item => item.firstReadyAt)
    .filter(Boolean)
    .map(value => new Date(value))
    .filter(value => !Number.isNaN(value.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  return {
    readinessFirstReadyAt: firstReadyCandidates.length
      ? firstReadyCandidates[0].toISOString()
      : (summary.readinessFirstReadyAt || null),
    readinessObservations: observations,
    readinessObservationSource: evidence.source || summary.readinessObservationSource || null,
  };
}

// 升级判定只算一次，供"延期等待"和"自产分区唤醒"两条路径共用：
// 后者原先直接 continue，越过升级时刻也不会告警，硬截止前一直静默。
function readinessEscalationPlan(slot, summary, definition, now) {
  const nextCheckAt = nextReadinessCheckpoint(slot, definition, now);
  const escalateAt = summary && summary.readinessEscalateAt ? new Date(summary.readinessEscalateAt)
    : readinessBoundaryMoment(slot, definition, 'readinessEscalateAt');
  const shouldEscalate = Boolean(escalateAt) && !Number.isNaN(escalateAt.getTime())
    && now.getTime() >= escalateAt.getTime() && !(summary && summary.readinessEscalatedAt);
  return { nextCheckAt, escalateAt, shouldEscalate };
}

// 统一重验入口：由 sweepStaleSlots 的同一周期驱动，不新增轮询器。
// 取证只读数据库（数据集分区状态），不代替上游发请求；转回原槽 pending 后仍由原 Runner 续跑。
async function reconcileReadinessSlots(limit = 10) {
  const rows = await repository.listDueReadinessSlots(Math.min(Math.max(Number(limit) || 10, 1), 50));
  const now = new Date();
  const result = { scanned: rows.length, resumed: 0, deferred: 0, escalated: 0, expired: 0 };
  for (const slot of rows) {
    const definition = getJobDefinition(slot.job_code);
    const summary = slot.result_summary && typeof slot.result_summary === 'object' ? slot.result_summary : {};
    const revision = slot.updated_at_exact || slot.updated_at;
    const stopAt = summary.readinessStopAt ? new Date(summary.readinessStopAt)
      : readinessBoundaryMoment(slot, definition, 'readinessStopAt');
    // ① 超过本业务日硬截止：这才升级为真实故障并扣一次失败预算。
    if (stopAt && !Number.isNaN(stopAt.getTime()) && now.getTime() >= stopAt.getTime()) {
      const expiredSummary = { ...summary, waitingReadiness: false, readinessExpiredAt: stopAt.toISOString() };
      const failed = await repository.update_ops_job_schedule_slots_24([
        slot.slot_id, JSON.stringify(sanitizeJobResult(expiredSummary)),
        `就绪等待超过本业务日硬截止 ${stopAt.toISOString()}：${summary.waitKind || 'dependency'} 仍未就绪`, revision,
      ]);
      if (failed.rows[0]) {
        result.expired += 1;
        await escalateReadinessSlot(failed.rows[0], 'expired');
      }
      continue;
    }
    const waitKind = READINESS_KINDS.includes(summary.waitKind) ? summary.waitKind : 'dependency';
    // ② 锁争用是短时占用：到期即允许原槽再试一次，锁状态本身不可查询，不能凭空延后。
    if (waitKind === 'lock') {
      const resumed = await repository.update_ops_job_schedule_slots_22([slot.slot_id, revision, null]);
      if (resumed.rows[0]) result.resumed += 1;
      continue;
    }
    // ③ 发布/依赖：按数据集分区实际状态核验，缺失或不达标只是"还没就绪"，不是永久失败。
    const state = await datasetDependencyState(slot, definition, { readiness: true })
      .catch(error => ({ ready: false, failed: true, checked: false, hasRequirements: true, detail: error.message }));
    if (!state.hasRequirements) {
      // 任务没有声明可供统一重验的分区依赖时，检查点只负责唤醒原槽重跑。
      // 不生成首次就绪证据，避免把零次分区查询误记为数据已恢复。
      const resumed = await repository.update_ops_job_schedule_slots_22([slot.slot_id, revision, null]);
      if (resumed.rows[0]) result.resumed += 1;
      continue;
    }
    if (state.ready) {
      const readyEvidence = {
        waitKind,
        observedAt: now.toISOString(),
        businessDate: normalizeBusinessDate(slot.business_date),
        source: 'dataset_partitions',
        gapCount: Number(state.gapCount || 0),
        lastError: null,
        attemptKind: 'readiness_recheck',
        detail: String(state.detail || '').slice(0, 500),
        scopeKeys: Array.isArray(state.scopeKeys) ? state.scopeKeys.slice(0, 50) : [],
        observations: Array.isArray(state.observations) ? state.observations.slice(0, 100) : [],
      };
      const evidencePatch = mergeReadinessEvidence(summary, readyEvidence);
      const resumed = await repository.update_ops_job_schedule_slots_22([
        slot.slot_id, revision, JSON.stringify({ ...readyEvidence, ...evidencePatch }),
      ]);
      if (resumed.rows[0]) result.resumed += 1;
      continue;
    }
    if (readinessCanWakeProducer(slot, definition, state)) {
      // 这里的分区缺失/未达标是“尚未运行本任务”的负观测，不是外部依赖故障。
      // 到检查点只唤醒原槽；Runner 会在首个允许窗口内做一次受控终盘取数，
      // 由它自己发布按品种和目标证券核验过的分区，不能在此处伪造 ready 证据。
      // 但“唤醒”不等于“可以静默等待”：越过升级时刻仍缺自产分区时，
      // 必须在硬截止前至少告警一次（按告警键去重），否则检查点会反复唤醒、告警数一直是 0。
      const escalation = readinessEscalationPlan(slot, summary, definition, now);
      const escalatePatch = escalation.shouldEscalate
        ? JSON.stringify(sanitizeJobResult({
          ...summary,
          // 唤醒即不再等待：仓储 update_22 先清 waitingReadiness 再合并本补丁，
          // 若这里把旧摘要的 true 写回来，唤醒后的槽会一直被当成"等待中"。
          waitingReadiness: false,
          readinessEscalatedAt: now.toISOString(),
          readinessLastCheckedAt: now.toISOString(),
          readinessLastDetail: String(state.detail || '').slice(0, 500),
        }))
        : null;
      const producerWake = await repository.update_ops_job_schedule_slots_22([slot.slot_id, revision, escalatePatch]);
      if (producerWake.rows[0]) {
        result.resumed += 1;
        if (escalation.shouldEscalate) {
          result.escalated += 1;
          await escalateReadinessSlot(producerWake.rows[0], 'escalate');
        }
      }
      continue;
    }
    // ④ 仍未就绪：推进下一个检查点，并在越过升级时刻时至少告警一次（按告警键去重）。
    const escalation = readinessEscalationPlan(slot, summary, definition, now);
    const nextCheckAt = escalation.nextCheckAt;
    const shouldEscalate = escalation.shouldEscalate;
    const readinessEvidence = mergeReadinessEvidence(summary, {
      waitKind,
      observedAt: now.toISOString(),
      businessDate: normalizeBusinessDate(slot.business_date),
      source: 'dataset_partitions',
      gapCount: Number(state.gapCount || 0),
      lastError: String(state.detail || '').slice(0, 500) || null,
      attemptKind: 'readiness_recheck',
      detail: String(state.detail || '').slice(0, 500),
      scopeKeys: Array.isArray(state.scopeKeys) ? state.scopeKeys.slice(0, 50) : [],
      observations: Array.isArray(state.observations) ? state.observations.slice(0, 100) : [],
    });
    const nextSummary = {
      ...summary,
      ...readinessEvidence,
      waitingReadiness: true,
      waitKind,
      readinessNextCheckAt: nextCheckAt.toISOString(),
      readinessLastCheckedAt: now.toISOString(),
      readinessLastDetail: String(state.detail || '').slice(0, 500),
      ...(shouldEscalate ? { readinessEscalatedAt: now.toISOString() } : {}),
    };
    const deferred = await repository.update_ops_job_schedule_slots_23([
      slot.slot_id, nextCheckAt, JSON.stringify(sanitizeJobResult(nextSummary)),
      `等待数据就绪：${String(state.detail || '分区未发布').slice(0, 300)}`, revision,
    ]);
    if (deferred.rows[0]) {
      result.deferred += 1;
      if (shouldEscalate) {
        result.escalated += 1;
        await escalateReadinessSlot(deferred.rows[0], 'escalate');
      }
    }
  }
  return result;
}

// 单槽位累计调用量必须由数据库原子累加，不能由多个 Worker 读旧值后覆盖。
// 传 executionToken 时同时校验执行归属：接管后的旧执行不得再累加或覆盖进度。
async function mergeSlotExternalCallSummary(slotId, resultSummary = {}, expectedToken = null) {
  const attemptExternalCalls = Math.max(Number(
    resultSummary.attemptExternalCalls ?? resultSummary.externalCalls ?? resultSummary.externalCallCount ?? 0
  ) || 0, 0);
  const { rows } = await repository.update_ops_job_schedule_slots_14([slotId, JSON.stringify(sanitizeJobResult(resultSummary || {})), attemptExternalCalls, expectedToken || null]);
  const stored = rows[0] && rows[0].result_summary || {};
  const storedLimit = Number(stored.slotExternalCallsLimit || 0);
  return { ...(resultSummary || {}), attemptExternalCalls, externalCalls: attemptExternalCalls,
    ...(stored.dependencyRecovery?{dependencyRecovery:stored.dependencyRecovery}:{}),
    slotExternalCallsTotal: Number(stored.slotExternalCallsTotal || 0),
    slotExternalCallsLimit: Number(resultSummary.slotExternalCallsLimit || storedLimit) || null };
}

async function continueSlot(slotId, resultSummary = {}, delayMinutes = 1, runId = null, expectedToken = null) {
  resultSummary = await mergeSlotExternalCallSummary(slotId, resultSummary || {}, expectedToken);
  const nextAttemptAt = resultSummary.nextAttemptAt ? new Date(resultSummary.nextAttemptAt) : new Date(Date.now() + Math.max(Number(delayMinutes) || 1, 1) * 60000);
  const safeNext = Number.isNaN(nextAttemptAt.getTime()) ? new Date(Date.now() + 60000) : nextAttemptAt;
  const { rows } = await repository.update_ops_job_schedule_slots_15([slotId, safeNext, JSON.stringify(sanitizeJobResult({ ...resultSummary, continuationRequired: true, nextAttemptAt: safeNext.toISOString() })), runId,
      expectedToken || null]);
  if (!rows[0] && expectedToken) {
    console.warn(`[job-slot] 续批写入被拒绝（执行资格已失效）slot=${slotId}`);
  }
  return rows[0] || null;
}

async function touchSlot(slotId, workerId = WORKER_ID, expectedToken = null) {
  const { rows } = await repository.select_ops_job_schedule_slots_5([slotId]);
  const timeoutMinutes = rows[0] ? Number(getJobDefinition(rows[0].job_code).timeoutMinutes || 30) : 30;
  await repository.update_ops_job_schedule_slots_16([slotId, workerId, timeoutMinutes, expectedToken || null]);
}

async function retryJobSlot(slotId) {
  const lookup = await repository.select_ops_job_schedule_slots_5([slotId]);
  const definition = getJobDefinition(lookup.rows[0]?.job_code);
  if (definition.disabled) throw new Error(definition.disabledReason);
  const { rows } = await repository.update_ops_job_schedule_slots_17([slotId]);
  return rows[0] || null;
}

async function acknowledgeSlot(slotId) {
  const { rows } = await repository.update_ops_job_schedule_slots_18([slotId]);
  return rows[0] ? {
    ...rows[0],
    last_error: rows[0].last_error ? sanitizeJobError(rows[0].last_error, 2000) : null,
    result_summary: sanitizeJobResult(rows[0].result_summary || {}),
  } : null;
}

const COLLAPSIBLE_SLOT_STATUSES = new Set(['pending', 'succeeded', 'skipped']);

function collapseIntervalJobSlots(mappedSlots) {
  const result = [];
  const groups = new Map();
  for (const slot of mappedSlots) {
    const def = getJobDefinition(slot.job_code);
    const interval = Number(def && def.intervalMinutes) || 0;
    const triggerType = String(slot.trigger_type || 'scheduled');
    if (interval <= 0 || !COLLAPSIBLE_SLOT_STATUSES.has(String(slot.status || '')) || triggerType === 'manual_retry') {
      result.push(slot);
      continue;
    }
    const key = `${slot.job_code}|${slot.business_date}`;
    let group = groups.get(key);
    if (!group) {
      group = { items: [], placeholderIndex: result.length };
      groups.set(key, group);
      result.push(null);
    }
    group.items.push(slot);
  }
  for (const group of groups.values()) {
    const items = group.items;
    if (items.length === 1) {
      result[group.placeholderIndex] = items[0];
      continue;
    }
    const succeededCount = items.filter(s => s.status === 'succeeded').length;
    const pendingCount = items.filter(s => s.status === 'pending').length;
    const skippedCount = items.filter(s => s.status === 'skipped').length;
    // 代表行优先选最近一条已完成（succeeded/skipped），若全部待执行则选最近将执行或列表首条
    const rep = items.find(s => s.status === 'succeeded')
      || items.find(s => s.status === 'skipped')
      || items[0];
    const times = items.map(s => new Date(s.scheduled_for).getTime()).filter(Number.isFinite);
    const earliestAt = times.length ? new Date(Math.min(...times)).toISOString() : rep.scheduled_for;
    const latestAt = times.length ? new Date(Math.max(...times)).toISOString() : rep.scheduled_for;
    result[group.placeholderIndex] = {
      ...rep,
      collapsed_count: items.length,
      collapsed_succeeded: succeededCount,
      collapsed_pending: pendingCount,
      collapsed_skipped: skippedCount,
      collapsed_earliest_at: earliestAt,
      collapsed_latest_at: latestAt,
    };
  }
  return result.filter(Boolean);
}

async function listJobSlots(options = {}) {
  const businessDate = options.date && /^\d{4}-\d{2}-\d{2}$/.test(String(options.date)) ? String(options.date) : dateText();
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 100, 1), 300);
  const fetchLimit = Math.min(Math.max(limit * 3, 250), 500);
  const status = ['pending', 'running', 'succeeded', 'degraded', 'failed', 'blocked', 'skipped', 'waiting_external', 'waiting_readiness'].includes(options.status) ? options.status : null;
  const triggerType = String(options.trigger || '').trim() || null;
  const keyword = String(options.keyword || '').trim() || null;
  const category = String(options.category || '').trim() || null;
  const categoryCodes = category ? JOB_DEFINITIONS.filter(item => item.category === category).map(item => item.jobCode) : null;
  const keywordCodes = keyword
    ? JOB_DEFINITIONS.filter(item => item.jobCode.toLowerCase().includes(keyword.toLowerCase()) || item.label.includes(keyword)).map(item => item.jobCode)
    : null;
  const { rows } = await repository.select_ops_job_schedule_slots_6([businessDate, status, fetchLimit, triggerType, keyword, categoryCodes, keywordCodes]);
  const labels = new Map(JOB_DEFINITIONS.map(item => [item.jobCode, item.label]));
  const mapped = rows.map(row => {
    const definition = getJobDefinition(row.job_code);
    const lateAt = new Date(row.scheduled_for).getTime() + Number(definition.deadlineMinutes || 180) * 60000;
    const waitingState = slotWaitingState(row);
    return { ...row,
      last_error: row.last_error ? sanitizeJobError(row.last_error) : null,
      result_summary: sanitizeJobResult(row.result_summary || {}),
      request_payload: sanitizeJobResult(row.request_payload || {}),
      label: labels.get(row.job_code) || row.job_code,
      category: definition.category, importance: definition.importance,
      // R4-01：展示的依赖也要按槽位模式解析，不能显示 core 的转债链而实际可领取。
      // 阶段 3 收敛后旧任务的任务码依赖已由新任务数据集依赖承接，展示同步为空。
      dependency_codes: scheduledDependenciesFor(definition, row),
      deadline_at: new Date(lateAt).toISOString(), max_attempts: definition.maxAttempts,
      waiting_state: waitingState,
      is_late: ['pending', 'running', 'failed', 'degraded'].includes(row.status) && lateAt < Date.now()
        && !waitingState.waiting };
  });
  return collapseIntervalJobSlots(mapped).slice(0, limit);
}

async function getJobSlot(slotId) {
  const { rows } = await repository.select_ops_job_schedule_slots_7([slotId]);
  if (!rows[0]) return null;
  const definition = getJobDefinition(rows[0].job_code);
  const [runs, dependencies, alerts, audits] = await Promise.all([
    repository.select_job_runs_2([slotId, rows[0].last_run_id || 0]),
    repository.select_ops_job_schedule_slots_8([rows[0].business_date,
      scheduledDependenciesFor(definition, rows[0]), rows[0].scheduled_for]),
    repository.select_ops_alert_notifications([slotId]),
    repository.select_admin_audit_log([String(slotId)]),
  ]);
  const freshnessRequired = definition.requiresDataWatermark !== false;
  const freshnessValid = !freshnessRequired || (Boolean(rows[0].data_as_of) && isDataAsOfFresh(rows[0].data_as_of, rows[0].business_date, definition));
  return {
    ...rows[0],
    last_error: rows[0].last_error ? sanitizeJobError(rows[0].last_error) : null,
    result_summary: sanitizeJobResult(rows[0].result_summary || {}),
    request_payload: sanitizeJobResult(rows[0].request_payload || {}),
    definition,
    waiting_state: slotWaitingState(rows[0]),
    runs: runs.rows.map(run => ({ ...run, detail: sanitizeJobError(run.detail || '', 4000) })),
    business_execution: sanitizeJobResult(rows[0].result_summary || {}),
    freshness_validation: {
      required: freshnessRequired,
      status: !freshnessRequired ? 'not_required' : freshnessValid ? 'passed' : 'degraded',
      dataAsOf: rows[0].data_as_of || null,
      businessDate: rows[0].business_date,
    },
    dependencies: dependencies.rows.map(dep => ({ ...dep, last_error: dep.last_error ? sanitizeJobError(dep.last_error) : null })),
    alerts: alerts.rows.map(alert => ({
      ...alert,
      subject: sanitizeJobError(alert.subject || '', 500),
      summary: sanitizeJobError(alert.summary || '', 4000),
      last_send_error: alert.last_send_error ? sanitizeJobError(alert.last_send_error, 1000) : null,
    })),
    audits: audits.rows.map(audit => ({
      ...audit,
      detail: sanitizeJobError(audit.detail || '', 500),
      metadata: sanitizeJobResult(audit.metadata || {}),
    })),
  };
}

async function heartbeat(role = 'worker', status = 'running') {
  const workerId = workerIdForRole(role);
  // 兼容旧版本留下的“主机＋进程号＋随机值”记录：同一主机同一角色启动后，
  // 先把旧进程标记为 stopped，避免旧记录继续被误判为多个在线 Worker。
  await repository.update_ops_worker_heartbeats([role, `${HOSTNAME}:%`, workerId]);
  // 带上启动时固定的完整提交号（APP_COMMIT 或仓库 HEAD），供部署脚本核对同一次发布。
  const commit = (() => { try { return require('./buildIdentity').commit || ''; } catch (_) { return ''; } })();
  await repository.insert_ops_worker_heartbeats([workerId, role, String(process.pid), process.env.APP_VERSION || appVersion || '', status, commit || null]);
}

async function getJobOverview() {
  const today = dateText();
  const [counts, slots, alerts, workers] = await Promise.all([
    repository.select_ops_job_schedule_slots_9([today]),
    repository.select_ops_job_schedule_slots_10([today]),
    jobAlertMailerRepository.countAlertGroupsByStatus().then(result => result.rows || []),
    repository.with_ops_worker_heartbeats(),
  ]);
  return {
    today,
    definitions: JOB_DEFINITIONS,
    counts: counts.rows,
    slots: slots.rows.map(slot => ({ ...slot, last_error: slot.last_error ? sanitizeJobError(slot.last_error) : null })),
    // countAlertsByStatus 直接返回 [{status,count}] 数组，前端按数组消费；再取 .rows 会变成 undefined。
    // countAlertsByStatus 直接返回 [{status,count}] 数组，前端按数组消费；再取 .rows 会变成 undefined。
    alerts,
    workers: workers.rows,
    health: {
      durableScheduler: process.env.DURABLE_SCHEDULER !== '0',
      emailConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.ALERT_EMAIL_TO),
      schedulerOnline: workers.rows.some(worker =>
        worker.status !== 'stale' && (worker.role === 'worker' || (worker.role === 'web' && process.env.DISABLE_SCHEDULER !== '1'))
      ),
    },
  };
}

async function validateJobSlot(slotId) {
  const { rows } = await repository.select_ops_job_schedule_slots_11([slotId]);
  if (!rows[0]) return null;
  const slot = rows[0];
  const definition = getJobDefinition(slot.job_code);
  if (getJobDefinition(slot.job_code).requiresDataWatermark === false) {
    if (slot.status === 'degraded') {
      const runResult = slot.last_run_id
        ? await repository.select_job_runs_3([slot.last_run_id])
        : { rows: [] };
      const runSucceeded = runResult.rows[0] && runResult.rows[0].status === 'done';
      const summarySucceeded = slot.result_summary && slot.result_summary.ok === true;
      if (runSucceeded || summarySucceeded) {
        const recovered = await repository.update_ops_job_schedule_slots_19([slotId]);
        const updated = recovered.rows[0] || { ...slot, status: 'succeeded', last_error: null, data_as_of: null };
        const { resolveJobSlotAlerts } = require('./jobAlertMailer');
        await resolveJobSlotAlerts(updated).catch(error => console.warn('[job-alert] 重新校验恢复告警处理失败:', error.message));
        return { valid: true, slotId: slot.slot_id, status: 'succeeded', dataAsOf: null, message: '任务执行结果正常' };
      }
    }
    return {
      valid: slot.status === 'succeeded', slotId: slot.slot_id, status: slot.status, dataAsOf: slot.data_as_of || null,
      message: slot.status === 'succeeded' ? '任务执行结果正常' : '该任务无需数据水位校验，请查看执行结果',
    };
  }
  const actualDataAsOf = await queryDataAsOf(slot.job_code, slot.business_date).catch(() => null);
  const freshness = isDataAsOfFresh(actualDataAsOf, slot.business_date, definition);
  const canValidate = ['succeeded', 'degraded'].includes(slot.status);
  const valid = canValidate && Boolean(actualDataAsOf) && freshness;
  let updated = slot;
  if (canValidate) {
    const result = await repository.update_ops_job_schedule_slots_20([slotId, actualDataAsOf, Boolean(actualDataAsOf && freshness)]);
    updated = result.rows[0] || { ...slot, status: valid ? 'succeeded' : 'degraded', data_as_of: actualDataAsOf };
    if (valid && slot.status === 'degraded') {
      const { resolveJobSlotAlerts } = require('./jobAlertMailer');
      await resolveJobSlotAlerts(updated).catch(error => console.warn('[job-alert] 重新校验恢复告警处理失败:', error.message));
    }
  }
  return { valid, slotId: slot.slot_id, status: canValidate ? (valid ? 'succeeded' : 'degraded') : slot.status, dataAsOf: actualDataAsOf || null,
    message: valid ? '任务状态和数据时间均正常' : '任务尚未形成可确认的数据结果' };
}

/**
 * V2 选股槽位入队（方案 27.8）：先把业务键规范化并显式化，再做相等去重。
 * 原仓储用 `request_payload @> 请求JSON` 做包含匹配：普通请求没带 shadow 时可能命中
 * 一条多带 shadow 的旧槽，从而把"影子"和"正式"混成同一个任务。
 * 这里把 shadow（false 也显式）、strategyCode、periodKey、targetDate 全部写死进载荷，
 * 并附 payloadHash；同 requestId 不同载荷直接 409，不允许借 JSON 子集复用。
 */
async function enqueueSelectionPeriodJob({ jobCode, payload, requestId }) {
  const crypto = require('crypto');
  const normalized = { ...(payload || {}) };
  normalized.shadow = normalized.shadow === true;
  normalized.strategyCode = String(normalized.strategyCode || 'investment_essentials_adapted_v2');
  if (!normalized.periodKey && normalized.targetDate) {
    const { periodKeyOf } = require('./stockSelectionPeriods');
    const type = String(normalized.mode || '').includes('weekly') ? 'week' : 'day';
    normalized.periodKey = periodKeyOf(type, String(normalized.targetDate).slice(0, 10)) || undefined;
  }
  if (requestId) normalized.requestId = String(requestId).slice(0, 100);
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  normalized.payloadHash = payloadHash;
  if (normalized.requestId) {
    const existing = await layerSql.select_job_slot_by_request_id([jobCode, normalized.requestId]);
    const row = existing && existing.rows ? existing.rows[0] : null;
    if (row) {
      const storedHash = (row.request_payload || {}).payloadHash || null;
      if (storedHash !== payloadHash) {
        const error = new Error('同一请求编号已提交过不同参数，请刷新后重试');
        error.status = 409;
        throw error;
      }
      return row;
    }
  }
  return enqueueManualJob(jobCode, normalized);
}

module.exports = {
  WORKER_ID, workerIdForRole, JOB_DEFINITIONS, dateText, normalizeBusinessDate, shanghaiParts, ensureSlot, enqueueManualJob, syncScheduleSlots, slotMode, dependenciesForMode,
  enqueueSelectionPeriodJob, selectionBusinessKeyOf,
  claimSlot, completeSlot, deferSlot, waitForExternalSlot, continueSlot, mergeSlotExternalCallSummary, touchSlot, recoverExpiredSlots, listDueSlots, retryJobSlot, acknowledgeSlot,
  waitForReadinessSlot, reconcileReadinessSlots, isReadinessPilot, nextReadinessCheckpoint, readinessMoment,
  listJobSlots, collapseIntervalJobSlots, getJobSlot, validateJobSlot, heartbeat, getJobOverview, queryDataAsOf, isDataAsOfFresh, resolveDataAsOf, expectedDataDate,
  isSlotDayAllowed, isWeekday, previousDate, resolveScheduleForDate,
  scheduledDependenciesFor,
  previousTradingDateOf, resolveScheduleTargetTradeDate,
  resolveDatasetPartitionDate, datasetDependencyState, recoverNavDependencies, attemptLimit, retryProgressOf, sweepStaleSlots,
  reconcileSlot, pendingNeedsTakeoverCheck, blockReasonOf,
};

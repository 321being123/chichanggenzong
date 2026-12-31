const { pool, startJobRun } = require('../db');
const { fork, execFile } = require('child_process');
const path = require('path');
const { sanitizeJobError, sanitizeJobResult } = require('./jobErrorSanitizer');
const { JOB_DEFINITIONS, getJobDefinition, getRegisteredJobDefinition } = require('./jobDefinitions');
const { readRunStatus } = require('../repositories/jobOrchestratorRepository.js');
const repository = require('../repositories/jobOrchestratorRepository.js');
const { waitReasonPolicy } = require('./jobRecoveryEvidence');
const {
  WORKER_ID, syncScheduleSlots, recoverExpiredSlots, listDueSlots, sweepStaleSlots,
  claimSlot, completeSlot, deferSlot, waitForExternalSlot, continueSlot, mergeSlotExternalCallSummary, touchSlot, queryDataAsOf, isDataAsOfFresh, expectedDataDate,
  waitForReadinessSlot, isReadinessPilot, retryProgressOf,
} = require('./jobScheduleSlots');

let executorStarted = false;
// dispatching 只防止"扫描/派发"重入（R2-006）；长任务在运行集合里，不再让整轮执行把下一 tick 卡成 busy。
let dispatching = false;
let stopping = false;
let executorTimer = null;
let activeRuns = 0;
const activeControllers = new Set();
const activeRunMeta = new Set();
const stopWaiters = [];
const DEFAULT_DATASET_FAILURE_THRESHOLD = 3;

// ---------- 执行容量与候选公平（R2-006）----------
// 分类只决定"谁先占执行槽"，不改变任务定义、依赖和数据集契约：
//   0 = 核心（当日必须完成）、1 = 普通、2 = 历史/补全（可延后）。
// 未知模式一律按普通处理（保守，不冒充核心也不放进低优先级冷宫）。
const TIER_CORE = 0;
const TIER_NORMAL = 1;
const TIER_HISTORY = 2;
const TIER_NAMES = { 0: 'core', 1: 'normal', 2: 'history' };
const HISTORY_MODES = new Set(['enrichment', 'backfill', 'history']);

function executionTier(definition = {}) {
  const mode = String(definition.mode || '').toLowerCase();
  if (HISTORY_MODES.has(mode)) return TIER_HISTORY;
  if (definition.importance === 'high') return TIER_CORE;
  return TIER_NORMAL;
}

function slotTier(slot) {
  const definition = getJobDefinition(slot && slot.job_code) || {};
  const payloadMode = String((slot && slot.request_payload && slot.request_payload.mode) || '').toLowerCase();
  // 请求里显式声明补全/历史模式的槽同样按历史处理（同一任务可能既有核心模式又有补全模式）。
  if (HISTORY_MODES.has(payloadMode)) return TIER_HISTORY;
  return executionTier(definition);
}

function tierOfDefinition(definition) {
  return executionTier(definition);
}

// 选股模式（selection_*）的请求参数必须真正送进任务上下文。
// 2026-11-03 线上实证：人工入队把市场写进 request_payload 后，执行上下文是白名单构造的，
// market 没被带进来 → runSelectionMode 在入口直接判 selection_market_required 阻断，
// 任务 12 秒失败，季度批次永远生成不出来，页面永久空白。
// 同类字段一起补：market（必需）、quarter（管理员指定季度）、requestId（可追溯）、
// targetDate（预览/补数必须按管理员指定目标日，不能用槽位业务日顶替）、
// batchLimit（补数批次大小——漏了会静默退回默认 20 只，吞吐被批次间隔拖垮）。
function selectionContextOf(claimed) {
  const payload = (claimed && claimed.request_payload) || {};
  const mode = String(payload.mode || '');
  if (!mode.startsWith('selection_')) return {};
  const market = String(payload.market || '').toUpperCase();
  const targetDate = String(payload.targetDate || payload.targetTradeDate || '').slice(0, 10);
  const batchLimit = Number(payload.batchLimit);
  return {
    ...(market ? { market } : {}),
    ...(payload.quarter ? { quarter: String(payload.quarter) } : {}),
    ...(payload.requestId ? { requestId: String(payload.requestId) } : {}),
    ...(targetDate ? { targetDate } : {}),
    ...(Number.isInteger(batchLimit) && batchLimit > 0 ? { batchLimit } : {}),
    ...(claimed.job_code === 'company_financial_incremental_sync' && targetDate ? { targetTradeDate: targetDate } : {}),
    // V2（方案 27.8）：影子必须在验证、去重、领取、恢复、执行和完成证据全链路显式传递，
    // 缺了它，影子请求会被当成正式批次执行——那是最危险的一种"看起来成功"。
    ...(payload.strategyCode ? { strategyCode: String(payload.strategyCode) } : {}),
    ...(payload.periodKey ? { periodKey: String(payload.periodKey) } : {}),
    ...(payload.actor ? { actor: String(payload.actor) } : {}),
    ...(payload.shadow === true ? { shadow: true } : {}),
    ...(claimed.slot_id ? { slotId: String(claimed.slot_id) } : {}),
    ...(claimed.execution_token ? { executionToken: String(claimed.execution_token) } : {}),
  };
}

// 续批等待解析（方案 27.38 P1）。
// Runner 已经能给出绝对复查时间 nextCheckAt（如选股"输入未就绪，30 分钟后再看"），
// 但编排器此前只认间隔字段 nextAttemptInMinutes，取不到就退回 1 分钟——生产实测 11-09 的
// 日选股槽在两小时内重复计算 466 次，每次都在等同一份尚未到达的估值事实，最后撞 24 小时止损。
// 规则：
//   ① 合法绝对时间（可解析、晚于现在、不超过续批止损上限）→ 直接用它，统一写回 nextAttemptAt；
//   ② 缺失/非法/已过期 → 回退 nextAttemptInMinutes（默认 1 分钟），并记下回退原因；
//   ③ 超过续批止损上限 → 截到上限，避免"等得比止损还久"把豁免窗口拉长；
//   ④ 间隔永远不小于 1 分钟，避免零延迟热循环。
function resolveContinuationWait(result = {}, options = {}) {
  const source = result && typeof result === 'object' ? result : {};
  const nowValue = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const now = Number.isNaN(nowValue.getTime()) ? new Date() : nowValue;
  const maxAgeHours = Math.max(Number(source.continuationMaxAgeHours || options.maxAgeHours || 24), 1);
  const fallbackMinutes = Math.max(Number(source.nextAttemptInMinutes || options.fallbackMinutes || 1), 1);
  const fallbackAt = new Date(now.getTime() + fallbackMinutes * 60000);
  const raw = source.nextCheckAt || source.nextAttemptAt;
  const parsed = raw ? new Date(raw) : null;
  const invalid = !parsed || Number.isNaN(parsed.getTime());
  if (invalid) {
    return { nextAttemptAt: fallbackAt, nextAttemptInMinutes: fallbackMinutes, rejected: raw ? 'next_check_at_invalid' : 'next_check_at_absent' };
  }
  if (parsed.getTime() <= now.getTime()) {
    return { nextAttemptAt: fallbackAt, nextAttemptInMinutes: fallbackMinutes, rejected: 'next_check_at_past' };
  }
  const maxAt = new Date(now.getTime() + maxAgeHours * 3600000);
  if (parsed.getTime() > maxAt.getTime()) {
    return {
      nextAttemptAt: maxAt,
      nextAttemptInMinutes: Math.max(Math.round((maxAt.getTime() - now.getTime()) / 60000), 1),
      rejected: 'next_check_at_beyond_max_age',
    };
  }
  return {
    nextAttemptAt: parsed,
    nextAttemptInMinutes: Math.max(Math.round((parsed.getTime() - now.getTime()) / 60000), 1),
    rejected: null,
  };
}

// 本进程可同时执行的任务数；历史类最多占 historyCapacity，保证核心任务始终留得住槽位。
const EXECUTOR_CAPACITY = Math.max(Number(process.env.JOB_EXECUTOR_CAPACITY) || 2, 1);
// 历史类可占的并发上限：容量 >=2 时至少给核心留一个槽；容量为 1 时历史退化为串行执行
// （上限 1），否则 historyCapacity=0 会让历史任务永远派不出去（验收 V-02）。
const HISTORY_CAPACITY = EXECUTOR_CAPACITY <= 1
  ? 1
  : Math.max(Math.min(Number(process.env.JOB_EXECUTOR_HISTORY_CAPACITY) || 1, EXECUTOR_CAPACITY - 1), 1);
const CORE_CANDIDATE_LIMIT = 20;
const HISTORY_CANDIDATE_LIMIT = 5;

// 有界执行 + 补位调度（纯逻辑，便于受控屏障测试）。
// 2026-11-01 验收 V-02 修正三点：
//   1) 未领取队列按 slot 去重：同一槽位每个 tick 都会被扫出来，重复入队会让队列无限膨胀；
//   2) 每次补位都按「最新优先级」重排，而不是先进先出——历史任务先排队不能把核心任务压在后面；
//   3) 历史类等待超过阈值时优先派发一次（双向不饥饿），容量为 1 时历史退化为串行执行而不是永不执行。
const TIER_ORDER = { core: 0, normal: 1, history: 2 };
const HISTORY_STARVATION_MS = Math.max(Number(process.env.JOB_EXECUTOR_HISTORY_STARVATION_MS) || 10 * 60 * 1000, 0);

function slotKey(slot) {
  if (!slot) return 'unknown';
  if (slot.slot_id !== undefined && slot.slot_id !== null) return `slot:${slot.slot_id}`;
  return `job:${slot.job_code || 'unknown'}@${slot.business_date || ''}`;
}

function createDispatchScheduler({
  capacity, historyCapacity, launch,
  now = () => Date.now(),
  historyStarvationMs = HISTORY_STARVATION_MS,
}) {
  const runningJobs = new Map();
  const runningByTier = { core: 0, normal: 0, history: 0 };
  const pending = new Map();
  let sequence = 0;
  const totalRunning = () => runningByTier.core + runningByTier.normal + runningByTier.history;

  function canStart(tier, jobCode) {
    if (totalRunning() >= capacity) return false;
    if (jobCode && runningJobs.get(jobCode)) return false;
    if (tier === 'history' && runningByTier.history >= historyCapacity) return false;
    return true;
  }

  // 候选排序：先按分类（核心→普通→历史），同分类按入队顺序；
  // 历史项等待超过阈值时临时提到最前，保证持续有核心任务时历史也不会被永久饿死。
  function orderedCandidates(nowMs) {
    const items = [...pending.values()];
    const byPriority = (a, b) => (TIER_ORDER[a.tier] - TIER_ORDER[b.tier]) || (a.queuedAt - b.queuedAt) || (a.seq - b.seq);
    const starved = items
      .filter(item => item.tier === 'history' && historyStarvationMs > 0 && nowMs - item.queuedAt >= historyStarvationMs)
      .sort((a, b) => (a.queuedAt - b.queuedAt) || (a.seq - b.seq))[0];
    if (starved) {
      return [starved, ...items.filter(item => item !== starved).sort(byPriority)];
    }
    return items.sort(byPriority);
  }

  function idle() {
    if (totalRunning() === 0) notifyStopWaiters();
  }

  function start(slot, tier) {
    const jobCode = slot && slot.job_code;
    if (jobCode) runningJobs.set(jobCode, (runningJobs.get(jobCode) || 0) + 1);
    runningByTier[tier] = (runningByTier[tier] || 0) + 1;
    // 同步发起（async 函数的同步前缀会立刻累加 activeRuns），避免"已派发但看起来空闲"的误判。
    let task;
    try { task = Promise.resolve(launch(slot, tier)); } catch (error) { task = Promise.reject(error); }
    task
      .catch(error => console.warn('[job-orchestration] 任务派发失败:', String(error && error.message).slice(0, 160)))
      .finally(() => {
        if (jobCode) {
          const left = (runningJobs.get(jobCode) || 1) - 1;
          if (left > 0) runningJobs.set(jobCode, left); else runningJobs.delete(jobCode);
        }
        runningByTier[tier] = Math.max((runningByTier[tier] || 1) - 1, 0);
        pump();
        idle();
      });
  }

  function pump() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const item of orderedCandidates(now())) {
        if (!canStart(item.tier, item.slot && item.slot.job_code)) continue;
        pending.delete(item.key);
        start(item.slot, item.tier);
        progressed = true;
        break; // 重新排序后再取下一个，保证"每次补位都按最新优先级"
      }
    }
    return pending.size;
  }

  // 同一槽位只保留一条候选：重复入队只更新内容，保留最早的排队时间（饥饿计时用）。
  function enqueue(slot, tier) {
    const key = slotKey(slot);
    const existing = pending.get(key);
    if (existing) {
      existing.slot = slot;
      existing.tier = tier;
      return { key, duplicate: true };
    }
    sequence += 1;
    pending.set(key, { key, slot, tier, queuedAt: now(), seq: sequence });
    return { key, duplicate: false };
  }

  return {
    enqueue, pump, start,
    pendingCount: () => pending.size,
    pendingKeys: () => [...pending.keys()],
    running: () => totalRunning(),
    runningByTier: () => ({ ...runningByTier }),
    isRunning: jobCode => Boolean(runningJobs.get(jobCode)),
    clearPending: () => { const n = pending.size; pending.clear(); return n; },
  };
}

let dispatchScheduler = null;

function ensureScheduler() {
  if (!dispatchScheduler) {
    dispatchScheduler = createDispatchScheduler({
      capacity: EXECUTOR_CAPACITY,
      historyCapacity: HISTORY_CAPACITY,
      // 派发出去的每个任务自己维护 activeRuns/控制器/心跳；这里只负责容量与补位。
      launch: slot => runSlot(slot, reasonForSlot(slot)),
    });
  }
  return dispatchScheduler;
}

function notifyStopWaiters() {
  if (activeRuns === 0 && !dispatching) stopWaiters.splice(0).forEach(resolve => resolve());
}

function triggerType(reason) {
  if (reason === 'manual-retry') return 'manual_retry';
  if (reason === 'auto-retry') return 'auto_retry';
  if (reason === 'startup-catchup') return 'startup_catchup';
  return 'scheduled';
}

function reasonForSlot(slot) {
  if (slot && slot.trigger_type === 'manual_retry') return 'manual-retry';
  if (slot && slot.trigger_type === 'auto_retry') return 'auto-retry';
  if (slot && slot.trigger_type === 'startup_catchup') return 'startup-catchup';
  return 'scheduled';
}

function resolveSkippedSlotOutcome(result) {
  if (!hasSkippedSignal(result)) return null;
  if (['failed', 'error'].includes(result.reason)) return 'fail';
  if (['fresh', 'already-ran-today'].includes(result.reason)) return 'fresh';
  if (result.ok === true && result.skipDatasetPublication === true) return 'skip_phase';
  if (result.reason === 'not_configured') return 'not_configured';
  return 'defer';
}

function isSkippedPhaseResult(result) {
  return Boolean(result && (
    result.partitionPublication === 'skipped_non_trading_day'
    || result.skipped === true
    || result.status === 'skipped'
  ));
}

function hasSkippedSignal(value) {
  if (!value || !value.skipped) return false;
  return !Array.isArray(value.skipped) || value.skipped.length > 0;
}

function normalizeJobResult(result, externalCalls = 0) {
  const value = result && typeof result === 'object' ? { ...result } : {};
  const skippedFresh = hasSkippedSignal(value) && ['fresh', 'already-ran-today'].includes(value.reason);
  const failed = value.ok === false || value.status === 'failed' || Boolean(value.error);
  const status = value.status || (skippedFresh ? 'fresh' : failed ? 'failed' : value.partial ? 'partial' : 'succeeded');
  return {
    ...value,
    ok: !failed,
    status,
    dataAsOf: value.dataAsOf || value.data_as_of || value.trade_date || value.dataDate || null,
    attemptExternalCalls: Number.isFinite(Number(value.attemptExternalCalls))
      ? Number(value.attemptExternalCalls)
      : Number.isFinite(Number(value.externalCalls)) ? Number(value.externalCalls) : Number(externalCalls || 0),
    externalCalls: Number.isFinite(Number(value.attemptExternalCalls))
      ? Number(value.attemptExternalCalls)
      : Number.isFinite(Number(value.externalCalls)) ? Number(value.externalCalls) : Number(externalCalls || 0),
    datasets: Array.isArray(value.datasets) ? value.datasets : [],
  };
}

function recoveryDelayMinutes(recoverAt) {
  const timestamp = recoverAt ? new Date(recoverAt).getTime() : NaN;
  if (!Number.isFinite(timestamp) || timestamp <= Date.now()) return null;
  return Math.max(1, Math.ceil((timestamp - Date.now()) / 60000));
}

function recoverySchedule(slot, failure) {
  const timestamp = failure.recoverAt ? new Date(failure.recoverAt).getTime() : NaN;
  if (Number.isFinite(timestamp)) {
    return { retryAt: new Date(Math.max(timestamp, Date.now())), missingCount: 0, delayMinutes: timestamp > Date.now() ? recoveryDelayMinutes(failure.recoverAt) : 0 };
  }
  const previous = Number(slot.result_summary && slot.result_summary.missingRecoverAtCount || 0);
  const missingCount = previous + 1;
  const delayMinutes = Math.min(30 * (2 ** Math.max(missingCount - 1, 0)), 120);
  return { retryAt: new Date(Date.now() + delayMinutes * 60000), missingCount, delayMinutes };
}

function classifyFailure(error, result = {}) {
  const code = String((error && (error.code || error.errorCode)) || result.errorCode || '').toUpperCase();
  const type = String((error && (error.errorType || error.type)) || result.errorType || '').toLowerCase();
  const source = String((error && error.source) || result.source || '').toLowerCase() || null;
  const apiName = String((error && error.apiName) || result.apiName || '').trim() || null;
  const recoverAt = (error && error.recoverAt) || result.recoverAt || null;
  const message = String((error && error.message) || result.error || error || '任务执行失败');
  if (code === 'JOB_BUDGET_EXCEEDED' || type === 'non_retryable') {
    return { code: code || 'JOB_BUDGET_EXCEEDED', type: 'non_retryable', retryable: false, source, apiName, message };
  }
  if (code === 'QUOTA_EXHAUSTED' || /当日|每日|当天|日频|次数.*耗尽|额度.*耗尽|配额.*耗尽|daily.*quota|daily.*limit/i.test(message)) {
    return { code: code || 'QUOTA_EXHAUSTED', type: 'rate_limit', retryable: true,
      ...(recoverAt ? { recoverAt } : {}), source, apiName, message };
  }
  if (code === 'BUDGET_WAIT' || code === 'RATE_LIMIT' || code === 'CIRCUIT_OPEN' || type === 'rate_limit' || type === 'circuit_open' || /429|频率|频次|限速|配额|预算|rate.?limit|quota/i.test(message)) {
    const delayMinutes = recoveryDelayMinutes(recoverAt);
    return { code: code || 'RATE_LIMIT', type: 'rate_limit', retryable: true,
      ...(delayMinutes ? { delayMinutes } : {}), ...(recoverAt ? { recoverAt } : {}), source, apiName, message };
  }
  if (code === 'AUTH_ERROR' || /token\s*(无效|错误)|无效 token|invalid token|401/i.test(message)) {
    return { code: code || 'AUTH_ERROR', type: 'permission', retryable: false, source, apiName, message };
  }
  if (code === 'PERMISSION_DENIED' || code === 'INVALID_PARAMETER' || type === 'permission' || /权限|permission|积分不足|没有接口|无权限|参数错误|invalid parameter/i.test(message)) {
    return { code: code || 'NON_RETRYABLE', type: 'non_retryable', retryable: false, source, apiName, message };
  }
  if (code === 'EMPTY_DATA' || type === 'empty_data' || /数据为空|返回空|empty data/i.test(message)) {
    return { code: code || 'EMPTY_DATA', type: 'empty_data', retryable: true, source, apiName, message };
  }
  if (code === 'DATASET_LOCKED' || type === 'in_progress' || /DATASET_LOCKED|数据集正在由其他 Worker|正在请求中/i.test(message)) {
    return { code: 'DATASET_LOCKED', type: 'in_progress', retryable: true, delayMinutes: 1, source, apiName, message };
  }
  if (code === 'NETWORK_TIMEOUT' || code === 'UPSTREAM_5XX' || type === 'network' || /timeout|超时|上游.*5\d\d|\b5\d\d\b/i.test(message)) {
    return { code: code || 'NETWORK_ERROR', type: 'network', retryable: true, source, apiName, message };
  }
  return { code: code || 'JOB_FAILED', type: type || 'unknown', retryable: true, source, apiName, message };
}

function incompleteDatasets(definition, result = {}) {
  const declared = new Set(definition && definition.producesDatasets || []);
  return [...new Set((result.failedDatasets || []).map(String).filter(code => declared.has(code)))];
}

function datasetScopeKey(datasetCode) {
  const registry = require('./datasetPartitionRegistry').DATASET_PARTITION_REGISTRY;
  return registry[datasetCode] && registry[datasetCode].scopeKey || '';
}

function datasetPartitionKeyForSlot(slot, result = {}, datasetCode = null) {
  const diagnostic = datasetCode && result.datasetDiagnostics && typeof result.datasetDiagnostics === 'object'
    ? result.datasetDiagnostics[datasetCode] || {} : {};
  const datasetPartition = datasetCode && Array.isArray(result.datasets)
    ? result.datasets.find(item => item && item.datasetCode === datasetCode) || {} : {};
  const failedDatasets = Array.isArray(result.failedDatasets) ? result.failedDatasets.map(String) : [];
  const diagnosticsCount = result.datasetDiagnostics && typeof result.datasetDiagnostics === 'object'
    ? Object.keys(result.datasetDiagnostics).length : 0;
  const includeResultMissingDates = !datasetCode || failedDatasets.includes(datasetCode) || diagnosticsCount <= 1;
  const diagnosticMissingDates = Array.isArray(diagnostic.missingDates) ? diagnostic.missingDates
    : Array.isArray(diagnostic.missing_dates) ? diagnostic.missing_dates : [];
  const candidates = [
    // 已发布分区是实际数据集作用域，业务对象的下一交易日不能覆盖它。
    datasetPartition.published === true ? datasetPartition.partitionKey : null,
    datasetPartition.published === true ? datasetPartition.partition_key : null,
    diagnostic.targetTradeDate,
    diagnostic.target_trade_date,
    diagnostic.partitionKey,
    diagnostic.partition_key,
    diagnostic.targetDate,
    diagnostic.target_date,
    diagnostic.targetListingDate,
    diagnostic.target_listing_date,
    ...diagnosticMissingDates,
    datasetPartition.partitionKey,
    datasetPartition.partition_key,
    result.targetTradeDate,
    result.target_trade_date,
    result.partitionKey,
    result.partition_key,
    ...(includeResultMissingDates && Array.isArray(result.missingDates) ? result.missingDates : []),
    ...(includeResultMissingDates && Array.isArray(result.missing_dates) ? result.missing_dates : []),
    result.dataAsOf,
    result.data_as_of,
    expectedDataDate(slot.job_code, slot.business_date),
    slot.business_date,
  ];
  return candidates.map(value => String(value || '').slice(0, 10))
    .find(value => /^\d{4}-\d{2}-\d{2}$/.test(value)) || null;
}

async function applyDatasetFailureBreaker(slot, runId, normalized, failure, executionToken = null) {
  const definition = getJobDefinition(slot.job_code);
  const failed = incompleteDatasets(definition, normalized);
  if (!failed.length) return null;
  const previous = slot.result_summary && slot.result_summary.datasetFailureCounts || {};
  const counts = {};
  for (const dataset of definition.producesDatasets || []) {
    counts[dataset] = failed.includes(dataset) ? Number(previous[dataset] || 0) + 1 : 0;
  }
  const threshold = Math.max(Number(definition.datasetFailureThreshold) || DEFAULT_DATASET_FAILURE_THRESHOLD, 1);
  const blockedDatasets = failed.filter(dataset => counts[dataset] >= threshold);
  normalized.datasetFailureCounts = counts;
  normalized.datasetBreaker = { threshold, failedDatasets: failed, blockedDatasets };
  if (!blockedDatasets.length) return null;
  const summary = sanitizeJobResult(normalized);
  await finishManagedRun(runId, slot.job_code, false, normalized, failure).catch(() => {});
  // F07：数据集断路也是"状态变更"，必须和正常收尾走同一套执行令牌 + 租约校验。
  // 修复前这里直接 UPDATE ... WHERE slot_id AND status='running'，老执行租约过期、被新执行接管后
  // 仍能覆盖新执行的 lease/状态/run_id，还顺带发出一条错误断路告警。
  const blocked = await completeSlot(
    slot.slot_id,
    'blocked',
    summary,
    sanitizeJobError(`数据集 ${blockedDatasets.join(',')} 连续 ${threshold} 次未完成，任务已暂停，等待人工处理`),
    runId,
    executionToken,
  );
  if (!blocked) {
    // 影响 0 行 = 执行资格已经失效：停止旧执行的后续状态写入与告警动作。
    console.warn(`[job-orchestrator] 数据集断路收尾被拒绝（执行资格已失效）slot=${slot.slot_id}`);
    return null;
  }
  if (blocked) {
    const { notifyJobFailure } = require('./jobAlertMailer');
    const partitionKey = datasetPartitionKeyForSlot(slot, normalized, blockedDatasets[0]);
    await notifyJobFailure({
      jobCode: slot.job_code,
      slotId: slot.slot_id,
      scopeType: 'dataset',
      scopeKey: `${blockedDatasets[0]}:${datasetScopeKey(blockedDatasets[0])}:${partitionKey}`,
      alertKey: `slot:${slot.slot_id}:dataset-breaker`,
      alertType: 'data_quality',
      severity: 'critical',
      subject: `后台任务数据集连续未完成：${definition.label}`,
      summary: `数据集 ${blockedDatasets.join('、')} 已连续 ${threshold} 次未完成，任务已暂停，避免重复拉取全市场数据。请处理数据源后手动重试。`,
    }).catch(error => console.warn('[job-alert] 数据集熔断告警失败:', error.message));
  }
  return blocked;
}

async function notifyIncompleteDataset(slot, result) {
  const missingDates = result.missingDates || result.missing_dates || [];
  if (!missingDates.length) return;
  const definition = getJobDefinition(slot.job_code);
  const datasets = incompleteDatasets(definition, result);
  const { notifyJobFailure } = require('./jobAlertMailer');
  const partitionKey = datasetPartitionKeyForSlot(slot, result, datasets[0] || null);
  await notifyJobFailure({
    jobCode: slot.job_code,
    slotId: slot.slot_id,
    ...(datasets[0] ? { scopeType: 'dataset', scopeKey: `${datasets[0]}:${datasetScopeKey(datasets[0])}:${partitionKey}` } : {}),
    alertKey: `slot:${slot.slot_id}:dataset-incomplete`,
    alertType: 'data_quality',
    severity: 'warning',
    subject: `后台任务存在数据缺口：${definition.label}`,
    summary: `数据集 ${datasets.join('、') || '未指定'} 未完成，缺失日期：${missingDates.slice(0, 20).join('、')}。`,
  }).catch(error => console.warn('[job-alert] 数据缺口告警失败:', error.message));
}

function buildDatasetDiagnosticAlerts(slot, result = {}) {
  const diagnostics = result && result.datasetDiagnostics && typeof result.datasetDiagnostics === 'object'
    ? result.datasetDiagnostics : {};
  const declaredDatasets = new Set(getJobDefinition(slot.job_code).producesDatasets || []);
  const attemptedDatasets = new Set(Array.isArray(result.publishDatasetCodes)
    ? result.publishDatasetCodes : declaredDatasets);
  const alerts = [];
  for (const [datasetCode, diagnostic] of Object.entries(diagnostics)) {
    if (!diagnostic || typeof diagnostic !== 'object'
      || !declaredDatasets.has(datasetCode) || !attemptedDatasets.has(datasetCode)
      || diagnostic.query_status === 'not_run') continue;
    const partitionKey = datasetPartitionKeyForSlot(slot, result, datasetCode);
    if (!partitionKey) continue;
    const scopeKey = `${datasetCode}:${datasetScopeKey(datasetCode)}:${partitionKey}`;
    const failedQuery = !['success', 'verified_no_change'].includes(diagnostic.query_status);
    const failedQuality = ['failed', 'stale', 'blocked'].includes(diagnostic.quality_status);
    const incompleteCoverage = ['incomplete', 'failed'].includes(diagnostic.coverage_status);
    if (failedQuery || failedQuality || incompleteCoverage) {
      const reasons = [
        failedQuery ? `查询状态 ${diagnostic.query_status || 'unknown'}` : null,
        failedQuality ? `质量状态 ${diagnostic.quality_status}` : null,
        incompleteCoverage ? `覆盖状态 ${diagnostic.coverage_status}` : null,
      ].filter(Boolean).join('，');
      alerts.push({
        alertKey: `dataset:${scopeKey}:degraded`, alertType: 'data_quality', severity: 'warning',
        scopeType: 'dataset', scopeKey,
        subject: `数据集分区降级：${datasetCode}`,
        summary: `数据集 ${scopeKey} 本轮未达到发布质量要求：${reasons}。`,
      });
    }
    const reasons = Array.isArray(diagnostic.degraded_reason) ? diagnostic.degraded_reason : [];
    const seenSources = new Set();
    for (const reason of reasons) {
      const source = String(reason && reason.source || '').trim();
      const apiName = String(reason && (reason.apiName || reason.api_name) || '').trim();
      if (!source || !apiName) continue;
      const sourceScope = `${source}:${apiName}`;
      if (seenSources.has(sourceScope)) continue;
      seenSources.add(sourceScope);
      alerts.push({
        alertKey: `source:${sourceScope}:hk-ipo-subscription`, alertType: 'failure_warning', severity: 'warning',
        scopeType: 'source_endpoint', scopeKey: sourceScope,
        subject: `港股 IPO 动态来源异常：${sourceScope}`,
        summary: `港股 IPO 动态信号来源 ${sourceScope} 本轮出现异常：${String(reason.error || '未提供错误说明').slice(0, 800)}`,
      });
    }
  }
  return alerts;
}

async function notifyDatasetDiagnostics(slot, result = {}) {
  const alerts = buildDatasetDiagnosticAlerts(slot, result);
  if (!alerts.length) return 0;
  const { notifyJobFailure } = require('./jobAlertMailer');
  let sent = 0;
  for (const alert of alerts) {
    try {
      await notifyJobFailure({ ...alert, jobCode: slot.job_code, slotId: slot.slot_id });
      sent += 1;
    } catch (error) {
      console.warn('[job-alert] 数据集/来源诊断告警失败:', error.message);
    }
  }
  return sent;
}

async function startManagedRun(slot, reason) {
  const runId = await startJobRun(slot.job_code);
  if (!runId) return null;
  // 运行序号取领取序号（claim_count）：同一槽被租约回收后再次领取会得到新序号，
  // 不再像旧 attempt_count 那样在"领取+1、释放-1"之间反复得到重复的 attempt_no。
  await repository.update_job_runs([runId, slot.slot_id, Number(slot.claim_count || slot.attempt_count || 1), triggerType(reason), WORKER_ID]);
  return runId;
}

async function finishManagedRun(runId, jobCode, ok, result = {}, failure = null, statusOverride = null) {
  if (!runId) return;
  const safeResult = sanitizeJobResult(result || {});
  const runStatus = statusOverride || (ok ? 'done' : 'failed');
  await repository.update_job_runs_1([runId, runStatus, sanitizeJobError(failure ? failure.message : safeResult.error || '', 4000),
      JSON.stringify(safeResult), Number(safeResult.externalCalls || 0),
      JSON.stringify(safeResult.externalSources || getJobDefinition(jobCode).externalSources || []),
      JSON.stringify(safeResult.datasets || []), failure ? failure.code : safeResult.errorCode || null,
      failure ? failure.type : safeResult.errorType || null]);
  if (ok && runId) {
    const { rows: duplicateRows } = await repository.select_job_runs([runId, jobCode]);
    if (Number(duplicateRows[0]?.count || 0) > 0 && duplicateRows[0]?.business_date && duplicateRows[0]?.slot_id) {
      const { notifyJobFailure } = require('./jobAlertMailer');
      await notifyJobFailure({
        alertKey: `duplicate-success:${jobCode}:${duplicateRows[0].slot_id}`,
        alertType: 'duplicate_success',
        severity: 'critical',
        jobCode,
        slotId: duplicateRows[0].slot_id,
        subject: `后台任务出现重复成功记录：${jobCode}`,
        summary: `任务 ${jobCode} 的计划槽位 ${duplicateRows[0].slot_id}（业务日期 ${duplicateRows[0].business_date}）已出现第 2 条定时成功运行记录，请检查该槽位是否被重复执行。`,
      }).catch(error => console.warn('[job-alert] 重复成功告警失败:', error.message));
    }
  }
}

async function linkLatestRun(slot, startedAt, reason) {
  const { rows } = await repository.update_job_runs_2([slot.slot_id, Number(slot.claim_count || slot.attempt_count || 1), triggerType(reason), WORKER_ID, slot.job_code, startedAt]);
  return rows[0] ? rows[0].id : null;
}

/* readRunStatus 已迁入 server/repositories/jobOrchestratorRepository.js */

function killProcessTree(child, graceMs = 3000) {
  return new Promise(resolve => {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode) return resolve();
    let finished = false;
    let forceTimer = null;
    const done = () => {
      if (finished) return;
      finished = true;
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };
    child.once('exit', done);
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], done);
      return;
    }
    try { process.kill(-child.pid, 'SIGTERM'); }
    catch (_) {
      try { child.kill('SIGTERM'); } catch (_) { return done(); }
    }
    forceTimer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (_) { try { child.kill('SIGKILL'); } catch (_) {} }
      const settleTimer = setTimeout(done, 500);
    }, Math.max(Number(graceMs) || 3000, 500));
  });
}

function runJobInIsolatedProcess(jobCode, reason, businessDate, context, signal) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'jobRunnerProcess.js'), [], {
      detached: process.platform !== 'win32', silent: true,
      env: { ...process.env, DURABLE_JOB_RUN: '1' },
    });
    if (child.stdout) child.stdout.resume();
    if (child.stderr) child.stderr.resume();
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', abort);
      fn(value);
    };
    const abort = () => {
      killProcessTree(child).then(() => finish(reject, new Error('job aborted')));
    };
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
    }
    child.once('message', message => message && message.ok
      ? finish(resolve, message.result)
      : finish(reject, childErrorFromMessage(message)));
    child.once('error', error => finish(reject, error));
    child.once('exit', code => { if (!settled) finish(reject, new Error(`job child process exited ${code} without result`)); });
    child.send({ jobCode, reason, businessDate, context: context || {} });
  });
}

function childErrorFromMessage(message) {
  return Object.assign(new Error(message && message.error || 'job child process failed'), {
    code: message && message.errorCode,
    errorType: message && message.errorType,
    retryable: message && message.retryable,
    source: message && message.source,
    dataset: message && message.dataset,
    apiName: message && message.apiName,
    tokenFingerprint: message && message.tokenFingerprint,
    credentialProfile: message && message.credentialProfile,
    budgetWindow: message && message.budgetWindow,
    recoverAt: message && message.recoverAt,
    dataDiagnostics: message && message.dataDiagnostics,
    externalCallCount: message && message.externalCallCount,
    externalSources: message && message.externalSources,
  });
}

function resolveMaxAttempts(definition, failure = {}) {
  const configuredMax = Number(definition && definition.maxAttempts || 3);
  const requestedMax = Number(failure && failure.maxAttempts);
  const failureMax = Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : configuredMax;
  return Math.min(configuredMax, failureMax);
}

async function markRunFailed(runId, detail, failure = null, result = {}) {
  if (!runId) return;
  await repository.update_job_runs_3([runId, sanitizeJobError(detail || 'job interrupted'), failure && failure.code || null, failure && failure.type || null,
      Number(result.externalCalls || result.externalCallCount || 0), JSON.stringify(result.externalSources || {}), JSON.stringify(result.datasets || [])]);
}

async function failOrRetry(slot, error, runId, result = {}, executionToken = null) {
  const definition = getJobDefinition(slot.job_code);
  const failure = classifyFailure(error, result);
  const message = sanitizeJobError(failure.message || '任务执行失败');
  const maxAttempts = resolveMaxAttempts(definition, failure);
  const noRetry = definition.retryPolicy === 'no_retry' || failure.retryable === false;
  // Tushare 熔断由底层请求在拿到 Token 指纹后持久化；编排层没有指纹时禁止创建全局熔断。
  const normalized = normalizeJobResult({
    ...result, error: message, errorCode: failure.code, errorType: failure.type, apiName: failure.apiName,
  }, result.externalCalls);
  normalized.slotExternalCallsLimit = Number(definition.slotExternalCallsLimit || 0) || null;
  // 数据集锁争用（DATASET_LOCKED）是零外采的等待：别的执行正在占同一数据集分区，
  // 本次连上游请求都没发出。按普通 failed 处理会白吃失败预算（生产 2568029 两次即此），
  // 所以试点任务转 waiting_readiness/lock，到期由统一重验入口放行原槽。
  if (failure.code === 'DATASET_LOCKED' && definition.retryPolicy !== 'no_retry' && isReadinessPilot(definition)) {
    // #312：锁争用属零外采等待，运行记录标为 waiting_lock（等待共享行情），避免误显示为红色失败。
    await finishManagedRun(runId, slot.job_code, false, { ...normalized, waitingSharedQuote: true }, failure, 'waiting_lock').catch(() => {});
    const waiting = await waitForReadinessSlot(slot.slot_id, {
      waitKind: 'lock',
      errorMessage: message,
      resultSummary: { ...sanitizeJobResult(normalized), readinessTarget: String(failure.dataset || '').slice(0, 200) },
    }, runId, executionToken);
    if (waiting) return waiting;
    // 写入被拒（执行资格已失效）：退回普通失败路径，由租约与接管机制处理，不吞掉错误。
  }
  // 缺价、网络失败等继续走统一的任务退避；内地报价锁争用在上方单独处理。
  await notifyDatasetDiagnostics(slot, normalized);
  await notifyIncompleteDataset(slot, normalized);
  const blocked = await applyDatasetFailureBreaker(slot, runId, normalized, failure, executionToken);
  if (blocked) return blocked;
  const externalRecoveryFailure = definition.retryPolicy !== 'no_retry'
    && ['BUDGET_WAIT', 'RATE_LIMIT', 'QUOTA_EXHAUSTED', 'CIRCUIT_OPEN'].includes(failure.code);
  if (externalRecoveryFailure) {
    const recovery = recoverySchedule(slot, failure);
    if (recovery.missingCount >= 3) {
      const blockedSummary = {
        ...sanitizeJobResult(normalized), missingRecoverAtCount: recovery.missingCount,
        waitingExternal: false, requiresManualAction: true,
      };
      await finishManagedRun(runId, slot.job_code, false, normalized, failure).catch(() => {});
      const completed = await completeSlot(slot.slot_id, 'blocked', blockedSummary,
        `${message}；外部来源连续 3 次未提供恢复时间，已停止自动重试`, runId, executionToken);
      const { notifyJobFailure } = require('./jobAlertMailer');
      await notifyJobFailure({
        jobCode: slot.job_code, slotId: slot.slot_id,
        alertKey: `slot:${slot.slot_id}:missing-recover-at`, alertType: 'failure', severity: 'critical',
        subject: `后台任务缺少外部恢复时间：${definition.label}`,
        summary: '外部来源连续 3 次未提供可用恢复时间，任务已转为阻塞并等待人工处理。' + message,
      }).catch(mailError => console.warn('[job-alert] 恢复时间缺失告警失败:', mailError.message));
      return completed;
    }
    await finishManagedRun(runId, slot.job_code, false, normalized, failure).catch(() => {});
    const waiting = await waitForExternalSlot(slot.slot_id, message, {
      ...sanitizeJobResult(normalized), retryInMinutes: recovery.delayMinutes,
      missingRecoverAtCount: recovery.missingCount,
    }, recovery.retryAt, runId, executionToken);
    if (waiting && !(slot.result_summary && slot.result_summary.waitingExternal)) {
      const { notifyJobFailure } = require('./jobAlertMailer');
      await notifyJobFailure({
        jobCode: slot.job_code,
        slotId: slot.slot_id,
        alertKey: `slot:${slot.slot_id}:external-wait`,
        alertType: 'failure_warning',
        severity: 'warning',
        subject: `后台任务等待外部来源恢复：${definition.label}`,
        summary: `外部来源暂时不可用，任务将在 ${new Date(waiting.next_attempt_at).toISOString()} 后自动继续，不消耗业务重试次数。${message}`,
      }).catch(mailError => console.warn('[job-alert] 外部等待告警处理失败:', mailError.message));
    }
    return waiting;
  }
  // CNINFO 等外部接口明确返回 403/无权限时，重试不会改变结果；
  // 将计划实例置为 blocked，并保留人工处理标记，避免继续消耗额度。
  if (failure.code === 'PERMISSION_DENIED') {
    const blockedSummary = {
      ...sanitizeJobResult(normalized),
      waitingExternal: false,
      requiresManualAction: true,
      permissionDenied: true,
    };
    await finishManagedRun(runId, slot.job_code, false, blockedSummary, failure).catch(() => {});
    const completed = await completeSlot(
      slot.slot_id,
      'blocked',
      blockedSummary,
      `外部来源返回无权限，任务已暂停，等待人工处理：${message}`,
      runId,
      executionToken
    );
    const { notifyJobFailure } = require('./jobAlertMailer');
    await notifyJobFailure({
      jobCode: slot.job_code,
      slotId: slot.slot_id,
      ...(failure.source && failure.apiName ? {
        scopeType: 'source_endpoint', scopeKey: `${failure.source}:${failure.apiName}`,
      } : {}),
      alertKey: `slot:${slot.slot_id}:permission-denied`,
      alertType: 'failure',
      severity: 'critical',
      subject: `后台任务外部接口无权限：${definition.label}`,
      summary: `接口 ${failure.apiName || failure.source || '外部来源'} 返回无权限，任务已阻塞，不再自动重试。请补充权限或切换来源后手动重试。${message}`,
    }).catch(mailError => console.warn('[job-alert] 无权限阻塞告警失败:', mailError.message));
    return completed;
  }
  if (noRetry || retryProgressOf(slot).current >= maxAttempts) {
    await finishManagedRun(runId, slot.job_code, false, normalized, failure).catch(() => {});
    const completed = await completeSlot(slot.slot_id, 'failed', { ...sanitizeJobResult(normalized), attempts: retryProgressOf(slot).current }, message, runId, executionToken);
    const { notifyJobFailure } = require('./jobAlertMailer');
    await notifyJobFailure({
      jobCode: slot.job_code,
      slotId: slot.slot_id,
      ...(failure.source && failure.apiName ? {
        scopeType: 'source_endpoint', scopeKey: `${failure.source}:${failure.apiName}`,
      } : {}),
      alertKey: `slot:${slot.slot_id}:max-attempts`,
      alertType: 'failure',
      subject: `后台任务最终失败：${definition.label}`,
      summary: noRetry ? `错误类型 ${failure.type} 不自动重试。${message}` : `已达到最大尝试次数 ${maxAttempts} 次。${message}`,
    }).catch(mailError => console.warn('[job-alert] 最终失败告警处理失败:', mailError.message));
    return completed;
  }
  const delays = Array.isArray(definition.retryDelaysMinutes) ? definition.retryDelaysMinutes : [5, 15, 45];
  // 退避档位按"已真实失败次数"取，等待与续批不再占用档位（legacy 槽按旧领取次数取值）。
  const progress = retryProgressOf(slot);
  const delay = Number(failure.delayMinutes || delays[Math.min(progress.delayIndex, delays.length - 1)] || 15);
  await finishManagedRun(runId, slot.job_code, false, normalized, failure).catch(() => {});
  const deferred = await deferSlot(slot.slot_id, message, { ...sanitizeJobResult(normalized), retryInMinutes: delay, errorType: failure.type }, delay, runId, executionToken);
  if (progress.current === 2) {
    const { notifyJobFailure } = require('./jobAlertMailer');
    await notifyJobFailure({
      jobCode: slot.job_code,
      slotId: slot.slot_id,
      alertKey: `slot:${slot.slot_id}:retry-warning`,
      alertType: 'failure_warning',
      severity: 'warning',
      subject: `后台任务连续失败：${definition.label}`,
      summary: `任务已连续失败 2 次，将在 ${delay} 分钟后自动重试。${message}`,
    }).catch(mailError => console.warn('[job-alert] 连续失败告警处理失败:', mailError.message));
  }
  return deferred;
}

async function runWithAbort(jobCode, reason, businessDate, context, signal) {
  const task = runJobInIsolatedProcess(jobCode, reason, businessDate, context, signal);
  task.catch(() => {});
  if (!signal) return task;
  if (signal.aborted) throw new Error('任务已取消');
  return task;
}

async function runSlot(slot, reason = reasonForSlot(slot)) {
  if (stopping) return { ok: false, skipped: true, reason: 'executor_stopping' };
  activeRuns += 1;
  const claimed = await claimSlot(slot.slot_id, WORKER_ID, triggerType(reason));
  if (!claimed) {
    activeRuns -= 1;
    notifyStopWaiters();
    return { ok: false, skipped: true, reason: 'not_claimed' };
  }
  const definition = getRegisteredJobDefinition(claimed.job_code);
  // 本次领取的唯一执行令牌：后续所有槽位状态写入都带上它，
  // 被接管后旧执行的影响行数为 0，不能续租、不能改状态、不能写收件进度。
  const executionToken = claimed.execution_token || null;
  if (!definition) {
    const message = `未知任务定义，禁止执行：${claimed.job_code}`;
    await completeSlot(claimed.slot_id, 'blocked', { ok: false, unknownJobDefinition: true }, message, null, executionToken).catch(() => {});
    activeRuns -= 1;
    notifyStopWaiters();
    return { ok: false, skipped: true, reason: 'unknown_job_definition' };
  }
  if (stopping) {
    await deferSlot(claimed.slot_id, 'Worker 正在停机，任务已回到补偿队列', { workerStopping: true }, 1, null, executionToken).catch(() => {});
    activeRuns -= 1;
    notifyStopWaiters();
    return { ok: false, skipped: true, reason: 'executor_stopping' };
  }

  const startedAt = new Date();
  let runId = null;
  let timeoutTimer;
  let task;
  const controller = new AbortController();
  activeControllers.add(controller);
  const heartbeatTimer = setInterval(() => {
    touchSlot(claimed.slot_id, WORKER_ID, executionToken).catch(() => {});
    if (runId) repository.update_job_runs_4([runId, Number(getJobDefinition(claimed.job_code).timeoutMinutes || 30) + 10]).catch(() => {});
  }, 60 * 1000);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  const runMeta = {
    controller,
    startedAt: Date.now(),
    timeoutMs: Number(definition.timeoutMinutes || 30) * 60 * 1000,
  };
  activeRunMeta.add(runMeta);
  const runContext = {
    slotId: claimed.slot_id,
    executionToken: executionToken,
    // 站内通知投递：只消费后台确认后固定的批次，不在此处重新计算名单
    ...(claimed.job_code === 'notification_dispatch' && claimed.request_payload?.batchId
      ? { batchId: String(claimed.request_payload.batchId) } : {}),
    force: Boolean(claimed.request_payload && claimed.request_payload.force === true),
    mode: String(claimed.request_payload && claimed.request_payload.mode || 'core'),
    ...(claimed.job_code === 'convertible_bond_universe_refresh' && claimed.request_payload?.mode === 'stock_lifecycle'
      ? { targetCodes: claimed.request_payload.targetCodes } : {}),
    ...(claimed.job_code === 'company_financial_incremental_sync' && claimed.request_payload?.mode === 'stock_analysis'
      ? { targetCodes: claimed.request_payload.targetCodes } : {}),
    ...(claimed.job_code==='nav_snapshot'&&claimed.request_payload?.mode==='cash_income'
      ? {username:claimed.request_payload.username,accountName:claimed.request_payload.accountName,enabled:claimed.request_payload.enabled===true}:{}),
    // 导入后补齐任务按账户执行：目标日取请求里固定的业务日，避免跨天续批时把基准写到新的一天。
    ...(claimed.job_code==='account_price_backfill'&&claimed.request_payload
      ? {username:claimed.request_payload.username,accountName:claimed.request_payload.accountName,basisDate:claimed.request_payload.targetDate}:{}),
    ...(claimed.job_code==='nav_snapshot'&&(!claimed.request_payload?.mode||claimed.request_payload.mode==='core')
      ? {fromDate:claimed.request_payload?.fromDate,throughDate:claimed.request_payload?.throughDate}:{}),
    failedDatasets: claimed.result_summary && Array.isArray(claimed.result_summary.failedDatasets)
      ? claimed.result_summary.failedDatasets : [],
    externalCallCount: 0,
    slotExternalCallsTotal: Number(claimed.result_summary && claimed.result_summary.slotExternalCallsTotal || 0),
    slotExternalCallsLimit: Number(definition.slotExternalCallsLimit || 0) || null,
    targetDate: claimed.result_summary && claimed.result_summary.targetDate || claimed.business_date,
    // 港股单股刷新与 HK 定向计算模式：市场必须显式传入，HK 不得退回 CN。
    ...(claimed.request_payload && ['CN', 'HK'].includes(String(claimed.request_payload.market || '').toUpperCase())
      ? { market: String(claimed.request_payload.market).toUpperCase() } : {}),
    // 选股模式：market/quarter/requestId/targetDate 必须从 request_payload 带进上下文，
    // 否则任务在入口被判缺市场参数而直接阻断。放在 targetDate 之后，按请求里固定目标日覆盖。
    ...selectionContextOf(claimed),
    pendingStages: claimed.result_summary && Array.isArray(claimed.result_summary.pendingStages)
      ? claimed.result_summary.pendingStages : [],
    // 凌晨收敛任务在计划槽里固定「上一交易日」目标；业务日只是执行日，不能顶替目标交易日。
    ...(claimed.request_payload && /^\d{4}-\d{2}-\d{2}$/.test(String(claimed.request_payload.targetTradeDate || ''))
      ? { targetTradeDate: String(claimed.request_payload.targetTradeDate).slice(0, 10) } : {}),
    // 选股轻量归档续跑：同一目标日已成功子项不重复计算（旧单任务与收敛聚合任务同口径）。
    ...((claimed.job_code === 'stock_analysis_refresh' || claimed.job_code === 'stock_analytics_refresh') && claimed.result_summary && Array.isArray(claimed.result_summary.completedKeys)
      ? { completedKeys: claimed.result_summary.completedKeys } : {}),
    continuationCount: Number(claimed.result_summary && claimed.result_summary.continuationCount || 0),
    initialRemaining: claimed.result_summary && claimed.result_summary.initialRemaining,
    lastRemaining: claimed.result_summary && claimed.result_summary.lastRemaining,
    noProgressCount: Number(claimed.result_summary && claimed.result_summary.noProgressCount || 0),
    continuationMaxBatches: claimed.result_summary && claimed.result_summary.continuationMaxBatches,
    continuationStartedAt: claimed.result_summary && claimed.result_summary.continuationStartedAt,
    continuationMaxAgeHours: Number(definition.continuationMaxAgeHours || 24),
    ...(process.env.NODE_ENV === 'test' && claimed.request_payload && claimed.request_payload.testScenario
      ? { testScenario: String(claimed.request_payload.testScenario) } : {}),
    ...(claimed.request_payload && claimed.request_payload.manualCorrection
      ? { manualCorrection: claimed.request_payload.manualCorrection } : {}),
    ...(claimed.job_code === 'hk_ipo_enrichment' && Array.isArray(claimed.request_payload && claimed.request_payload.targetCodes)
      ? { targetCodes: claimed.request_payload.targetCodes } : {}),
    ...(claimed.job_code === 'ipo_history_sync' && Array.isArray(claimed.request_payload && claimed.request_payload.targetCodes)
      ? { targetCodes: claimed.request_payload.targetCodes } : {}),
    ...(claimed.job_code === 'ipo_history_sync' && Array.isArray(claimed.request_payload && claimed.request_payload.targetFields)
      ? { targetFields: claimed.request_payload.targetFields } : {}),
    ...(claimed.job_code==='convertible_bond_announcement_history_sync'&&['analysis_inputs','analysis_inputs_targeted'].includes(claimed.request_payload?.mode)&&Array.isArray(claimed.request_payload.targetCodes)
      ? {targetCodes:claimed.request_payload.targetCodes}:{}),
  };
  // FIX-07 ~ FIX-10：按声明式 Zod 合同透传定向参数，消除硬编码白名单截断
  const { applyContextPassthrough } = require('../domain/jobContextPassthrough');
  Object.assign(runContext, applyContextPassthrough(runContext, claimed).context);
  const freshnessGateEnabled = claimed.request_payload
    && Object.prototype.hasOwnProperty.call(claimed.request_payload, 'freshnessGate')
    ? Boolean(claimed.request_payload.freshnessGate) : definition.freshnessGate;

  try {
    runId = await startManagedRun(claimed, reason);
    // 收盘 Runner 还负责重建共享日线缺口及补发布；账户确认价全部存在也不能代替这些阶段。
    if (freshnessGateEnabled && !claimed.job_code.startsWith('market_close:') && !runContext.force && !['prediction_ready', 'enrichment', 'targeted','analysis_inputs','analysis_inputs_targeted','stock_lifecycle'].includes(runContext.mode)) {
      const dataAsOf = await queryDataAsOf(claimed.job_code, claimed.business_date).catch(() => null);
      const partitionDate = expectedDataDate(claimed.job_code, claimed.business_date);
      const datasetsPublished = !definition.strictDatasetPublication
        || await require('./datasetPartitionRegistry').areJobDatasetsPublished(claimed.job_code, partitionDate);
      if (datasetsPublished && dataAsOf && isDataAsOfFresh(dataAsOf, claimed.business_date, definition)) {
        const freshResult = normalizeJobResult({ ok: true, status: 'fresh', dataAsOf, externalCalls: 0 });
        await finishManagedRun(runId, claimed.job_code, true, freshResult);
        await completeSlot(claimed.slot_id, 'succeeded', freshResult, null, runId, executionToken);
        return freshResult;
      }
    }
    task = runWithAbort(
      claimed.job_code,
      reason,
      String(claimed.business_date || '').slice(0, 10),
      runContext,
      controller.signal
    );
    task.catch(() => {});
    const timeoutMinutes = Number(definition.timeoutMinutes || 30);
    const timeout = new Promise((resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        controller.abort();
        task.then(
          () => reject(new Error(`任务执行超过 ${timeoutMinutes} 分钟`)),
          () => reject(new Error(`任务执行超过 ${timeoutMinutes} 分钟`))
        );
      }, timeoutMinutes * 60 * 1000);
    });
    const rawResult = await Promise.race([task, timeout]);
    const result = normalizeJobResult(rawResult);
    result.slotExternalCallsLimit = Number(definition.slotExternalCallsLimit || 0) || null;
    const hasSkipped = hasSkippedSignal(result);

    if (result && result.unsupported) {
      await finishManagedRun(runId, claimed.job_code, true, result);
      await completeSlot(claimed.slot_id, 'blocked', result, result.error, runId, executionToken);
      return result;
    }
    const skippedOutcome = resolveSkippedSlotOutcome(result);
    if (skippedOutcome === 'fail') {
      await failOrRetry(claimed, result.error || result.reason, runId, result, executionToken);
      return result;
    }
    if (skippedOutcome === 'fresh') {
      result.status = 'fresh';
      await finishManagedRun(runId, claimed.job_code, true, result);
      await completeSlot(claimed.slot_id, 'succeeded', result, null, runId, executionToken);
      return result;
    }
    if (skippedOutcome === 'skip_phase') {
      await finishManagedRun(runId, claimed.job_code, true, result);
      await completeSlot(claimed.slot_id, 'skipped', result,
        result.skipReason || result.reason || '本阶段无需发布数据集，按跳过收尾',
        runId, executionToken);
      return { ok: true, result };
    }
    if (skippedOutcome === 'defer') {
      const failure = classifyFailure(result.error || result.reason, result);
      await finishManagedRun(runId, claimed.job_code, false, result, failure);
      await deferSlot(claimed.slot_id, result.reason || '任务被其他实例占用', result, 5, runId, executionToken);
      return result;
    }
    if (skippedOutcome === 'not_configured') {
      await finishManagedRun(runId, claimed.job_code, true, result);
      await completeSlot(claimed.slot_id, 'skipped', result, '当前任务未配置，保留上一份有效数据', runId, executionToken);
      return result;
    }
    // Runner 明确表示"目标数据集当日还没就绪"（如逆回购利率未发布）时，
    // 试点任务按任务定义的检查点进入 waiting_readiness，由统一重验按分区证据唤醒；
    // 不再用 60 分钟续跑自行轮询，也不占失败预算。真实执行失败不走这里。
    if (result && result.readinessWait && isReadinessPilot(definition)) {
      const waitKind = result.readinessWait.waitKind === 'publication' ? 'publication' : 'dependency';
      await finishManagedRun(runId, claimed.job_code, false, result).catch(() => {});
      const waiting = await waitForReadinessSlot(claimed.slot_id, {
        waitKind,
        errorMessage: result.error || '等待目标数据集就绪',
        resultSummary: { ...sanitizeJobResult(result) },
        target: result.readinessWait.target,
      }, runId, executionToken);
      if (waiting) return { ok: true, result, readiness: true };
    }
    if (result && result.continuationRequired === true) {
      const slotLimit = Number(definition.slotExternalCallsLimit || 0);
      const slotTotal = Number(runContext.slotExternalCallsTotal || 0) + Number(result.attemptExternalCalls || result.externalCalls || 0);
      const continuationStartedAt = result.continuationStartedAt || runContext.continuationStartedAt || new Date().toISOString();
      // 已登记等待原因的有效期可以长于通用续批上限：选股"输入未就绪"要等下一个交易日分区
      // （周五→周一约 62.5h，长假更久），通用 24h 会在上游正常发布前先把槽判成续批超龄。
      // 这里取两者较大值；原因自身的硬上限仍由 waitReasonPolicy 与续批止损共同执行。
      const waitPolicy = waitReasonPolicy(result.waitReason, claimed.job_code);
      const waitPolicyHours = waitPolicy && waitPolicy.extendsContinuationMaxAge
        ? Number(waitPolicy.maxWaitHours || 0) : 0;
      const continuationMaxAgeHours = Math.max(
        Number(result.continuationMaxAgeHours || runContext.continuationMaxAgeHours || 24),
        waitPolicyHours,
        1,
      );
      const continuationAgeExceeded = Number.isFinite(Date.parse(continuationStartedAt))
        && Date.now() - Date.parse(continuationStartedAt) >= continuationMaxAgeHours * 60 * 60 * 1000;
      result.continuationStartedAt = continuationStartedAt;
      result.continuationMaxAgeHours = continuationMaxAgeHours;
      if (slotLimit > 0 && slotTotal >= slotLimit && !result.continuationBlocked) {
        result.continuationBlocked = true;
        result.continuationStopReason = `已达到计划实例累计外部请求上限 ${slotLimit}，已停止自动续批`;
      } else if (continuationAgeExceeded && !result.continuationBlocked) {
        result.continuationBlocked = true;
        result.continuationStopReason = `续跑已超过${continuationMaxAgeHours}小时，已停止自动续批`;
      }
      // 绝对复查时间优先（方案 27.38 P1）：Runner 给出的 nextCheckAt 必须在这里消费，
      // 否则 30 分钟的复查节奏会被 1 分钟的普通续批覆盖，重复计算的根因就没有真正修掉。
      const wait = resolveContinuationWait(result, { maxAgeHours: continuationMaxAgeHours });
      result.nextAttemptAt = wait.nextAttemptAt.toISOString();
      result.nextAttemptInMinutes = wait.nextAttemptInMinutes;
      if (wait.rejected) result.nextCheckAtRejected = wait.rejected;
      await finishManagedRun(runId, claimed.job_code, true, result);
      if (result.continuationBlocked || result.continuationStopReason || result.blocked === true) {
        await completeSlot(claimed.slot_id, 'blocked', result,
          result.continuationStopReason || '续批达到停止条件，已暂停等待人工处理', runId, executionToken);
      } else {
        await continueSlot(claimed.slot_id, result, result.nextAttemptInMinutes, runId, executionToken);
      }
      return { ok: true, result, continuation: true };
    }
    if (result && result.ok === false && !hasSkipped) {
      await failOrRetry(claimed, result.error, runId, result, executionToken);
      return result;
    }
    if (rawResult === undefined && !runId) {
      await deferSlot(claimed.slot_id, '任务未产生运行记录，等待下一次自动补偿', {}, 5, null, executionToken);
      return { ok: false, skipped: true, reason: 'no_run_record' };
    }
    await finishManagedRun(runId, claimed.job_code, true, result);
    await notifyDatasetDiagnostics(claimed, result);
    // 本阶段按"正常跳过"收尾时（休市日回购利率、非交易时段转债刷新等）不能记成 succeeded：
    // 后台要能区分"确实执行并完成"与"无需执行直接跳过"。
    // 已真实执行成功、仅无数据集产出的阶段（如新股上市盘前提醒）仍按 succeeded 收尾，确保正常触发告警恢复。
    const skippedPhase = isSkippedPhaseResult(result);
    const skipMessage = result && (result.skipReason
      || (result.partitionPublication === 'skipped_non_trading_day'
        ? '目标日休市：本阶段无需发布数据集，按跳过收尾'
        : '本阶段无需发布数据集，按跳过收尾'));
    await completeSlot(claimed.slot_id, skippedPhase ? 'skipped' : 'succeeded', result || { ok: true },
      skippedPhase ? skipMessage : null,
      runId, executionToken);
    return { ok: true, result };
  } catch (error) {
    const timedOut = controller.signal.aborted;
    const errorResult = {
      ...(timedOut ? { timed_out: true } : {}),
      errorCode: error.code,
      errorType: error.errorType,
      source: error.source,
      dataset: error.dataset,
      apiName: error.apiName,
      recoverAt: error.recoverAt,
      credentialProfile: error.credentialProfile,
      tokenFingerprint: error.tokenFingerprint,
      budgetWindow: error.budgetWindow,
      dataDiagnostics: error.dataDiagnostics,
      externalCalls: Number(error.externalCallCount || 0),
      externalSources: error.externalSources || {},
    };
    const failure = classifyFailure(error, errorResult);
    await markRunFailed(runId, timedOut ? 'job timeout or worker shutdown' : error.message || error, failure, errorResult).catch(() => {});
    await failOrRetry(claimed, error, runId, { ...errorResult, errorCode: failure.code, errorType: failure.type }, executionToken);
    return { ok: false, error: sanitizeJobError(error.message || error), ...errorResult };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    clearInterval(heartbeatTimer);
    activeControllers.delete(controller);
    activeRunMeta.delete(runMeta);
    activeRuns -= 1;
    notifyStopWaiters();
  }
}

async function runDueSlots() {
  if (stopping) return { ok: false, skipped: true, reason: 'executor_stopping' };
  // 只挡"扫描/派发"重入：长任务已经在运行集合里，本 tick 仍能扫描并补位，
  // 不再因为上一轮长任务没跑完就把新到期的核心任务拖到下一轮（R2-006）。
  if (dispatching) return { ok: true, skipped: true, reason: 'executor_dispatching' };
  dispatching = true;
  try {
    const { sendDueAlerts } = require('./jobAlertMailer');
    await sendDueAlerts(20).catch(error => console.warn('[job-alert] 到期告警投递失败:', error.message));
    const { probeExpiredCircuits } = require('./circuitRecoveryProbe');
    await probeExpiredCircuits().catch(error => console.warn('[circuit-probe] 过期熔断恢复探测失败:', error.message));
    await recoverExpiredSlots();
    await syncScheduleSlots().catch(error => {
      console.error('[job-slot] 同步计划槽位失败（继续派发已到期槽位）:', error && error.message ? error.message : String(error));
    });
    // 存量旧槽核对必须在领取之前：它只做证据收敛，不会领取或重跑任务。
    await sweepStaleSlots(20).catch(error => console.warn('[job-slot] 存量旧槽核对失败:', error.message));
    // 分类取候选：核心/普通与历史分开取，避免历史补全占满前 20 条把核心挡在 LIMIT 之外。
    const priorityDue = await listDueSlots(CORE_CANDIDATE_LIMIT, { tierOf: tierOfDefinition, tiers: [TIER_CORE, TIER_NORMAL] });
    const historyDue = await listDueSlots(HISTORY_CANDIDATE_LIMIT, { tierOf: tierOfDefinition, tiers: [TIER_HISTORY] });
    const seen = new Set();
    const candidates = [];
    for (const slot of [...priorityDue, ...historyDue]) {
      const key = String(slot.slot_id);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(slot);
    }
    const scheduler = ensureScheduler();
    let queued = 0;
    for (const slot of candidates) {
      if (stopping) break;
      scheduler.enqueue(slot, TIER_NAMES[slotTier(slot)]);
      queued += 1;
    }
    scheduler.pump();
    return {
      ok: true, candidates: candidates.length, queued,
      running: scheduler.running(), pending: scheduler.pendingCount(),
      runningByTier: scheduler.runningByTier(),
    };
  } finally {
    dispatching = false;
    notifyStopWaiters();
  }
}

function startDurableExecutor() {
  if (executorStarted) return;
  stopping = false;
  executorStarted = true;
  const tick = () => runDueSlots().catch(error => console.warn('[job-orchestration] 统一执行器失败:', error.message));
  tick();
  executorTimer = setInterval(tick, 60 * 1000);
  // 这是独立 Worker 的主保活句柄；不能 unref，否则启动任务结束后进程会正常退出，持久化任务无人领取。
}

async function stopDurableExecutor(timeoutMs = 5000) {
  stopping = true;
  if (executorTimer) clearInterval(executorTimer);
  // 停机先停止新领取：清空尚未派发的候选，再按既有截止时间排空运行集合（R2-006）。
  if (dispatchScheduler) dispatchScheduler.clearPending();
  if (activeRuns === 0 && !dispatching) return;
  const configuredWaitMs = Math.max(Number(timeoutMs) || 0, 0);
  const taskWaitMs = Array.from(activeRunMeta).reduce((max, item) => {
    const remaining = Math.max(item.timeoutMs - (Date.now() - item.startedAt), 0);
    return Math.max(max, remaining);
  }, 0);
  const drainWaitMs = Math.max(configuredWaitMs, taskWaitMs);
  await Promise.race([
    new Promise(resolve => stopWaiters.push(resolve)),
    new Promise(resolve => setTimeout(resolve, drainWaitMs)),
  ]);
  // 先给正在执行的任务一个排空窗口；只有超时仍未结束才中止，避免部署主动制造失败。
  if (activeRuns > 0) {
    activeControllers.forEach(controller => controller.abort());
    await Promise.race([
      new Promise(resolve => stopWaiters.push(resolve)),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ]);
  }
  if (dispatching) {
    await Promise.race([
      new Promise(resolve => stopWaiters.push(resolve)),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ]);
  }
}

module.exports = { startDurableExecutor, stopDurableExecutor, runDueSlots, runSlot, JOB_DEFINITIONS, touchSlot, runJobInIsolatedProcess, childErrorFromMessage, classifyFailure, recoverySchedule, resolveMaxAttempts, hasSkippedSignal, resolveSkippedSlotOutcome, isSkippedPhaseResult, datasetPartitionKeyForSlot, buildDatasetDiagnosticAlerts, createDispatchScheduler, executionTier, slotTier, selectionContextOf, resolveContinuationWait, EXECUTOR_CAPACITY, HISTORY_CAPACITY };

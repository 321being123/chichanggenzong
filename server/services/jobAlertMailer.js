const layerSql = require('../repositories/jobAlertMailerRepository');
const { pool } = require('../db/connection');
const { auditEvent } = require('../db');
const { mailer } = require('../config');
const { sanitizeJobError } = require('./jobErrorSanitizer');
const { getRegisteredJobDefinition } = require('./jobDefinitions');
const {
  verifySlotRecoveryEvidence, sameSlotRecoveryScope, slotWaitingState, recoveryScopeFilter,
  verifyLegacyAliasEvidence, isRollingDailyTargetTradeDate,
} = require('./jobRecoveryEvidence');
const txControl = require('../repositories/transactionControl');
const { claimAlertDelivery, claimRecoverySummaryAlerts, loadResolutionCandidates } = require('../repositories/jobAlertMailerRepository.js');
const repository = require('../repositories/jobAlertMailerRepository.js');
const { ACTIVE_ALERT_WHERE } = repository;

const DELIVERY_RETRY_MINUTES = [1, 5, 15];
const MAX_DELIVERY_ATTEMPTS = DELIVERY_RETRY_MINUTES.length + 1;
const RECOVERY_SUMMARY_RETRY_MINUTES = 15;
const MAX_RECOVERY_SUMMARY_ATTEMPTS = 3;
const RECONCILIATION_COOLDOWN_MINUTES = [60, 360, 1440];
// 活动告警口径（SQL 片段）已下沉到数据层，由仓储导出共用。

function productionAlertsEnabled() {
  return process.env.NODE_ENV === 'production';
}

function recipients() {
  return String(process.env.ALERT_EMAIL_TO || '')
    .split(',').map(item => item.trim()).filter(Boolean);
}

function formatAlertDate(value) {
  if (!value) return '未提供';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

function alertKeyFor({ alertKey, jobCode, slotId, alertType = 'failure' }) {
  if (alertKey) return String(alertKey);
  return `${jobCode || 'unknown'}:${slotId || 'legacy'}:${alertType}`;
}

function alertScope(input = {}) {
  if (input.scopeType && input.scopeKey) return { type: String(input.scopeType), key: String(input.scopeKey) };
  if (input.slotId != null) return { type: 'slot', key: String(input.slotId) };
  if (input.jobCode) return { type: 'job', key: String(input.jobCode) };
  return { type: null, key: null };
}

const DATA_BOUND_ALERT_TYPES = new Set(['data_quality', 'dependency_blocked']);
const NOTIFICATION_ONLY_ALERT_TYPES = new Set([
  'recovery', 'worker_recovered', 'job_overdue_recovered', 'external_api_switch', 'external_api_interface_failover',
]);

// 故障告警的收敛策略注册表。未知类型允许写入和展示，但默认禁止自动关闭。
const ALERT_EVIDENCE_POLICIES = Object.freeze({
  failure: { autoResolve: true, verifier: 'slot_or_source', evidenceVersion: 1, scopes: ['slot', 'job', 'source_endpoint'] },
  failure_warning: { autoResolve: true, verifier: 'slot_or_source', evidenceVersion: 1, scopes: ['slot', 'job', 'source_endpoint'] },
  late: { autoResolve: true, verifier: 'slot', evidenceVersion: 1, scopes: ['slot', 'job'] },
  degraded: { autoResolve: true, verifier: 'slot', evidenceVersion: 1, scopes: ['slot', 'job'] },
  dependency_blocked: { autoResolve: true, verifier: 'slot_recovery_evidence', evidenceVersion: 1, scopes: ['slot', 'job'] },
  data_quality: { autoResolve: true, verifier: 'dataset_partition', evidenceVersion: 1, scopes: ['dataset', 'slot', 'job'] },
  source_fallback_degraded: { autoResolve: true, verifier: 'source_and_runtime', evidenceVersion: 1, scopes: ['source_endpoint'] },
  // 合同异常（接口返回结构/单位变化）：恢复必须由「同来源 + 同接口」的一次合同复验成功支持，
  // 普通 HTTP 200 只刷新熔断表 last_success_at，不能作为合同恢复证据（复验 RV-04）。
  source_contract: { autoResolve: true, verifier: 'source_contract_reverify', evidenceVersion: 1, scopes: ['source_endpoint'] },
  duplicate_success: { autoResolve: false, verifier: 'manual', evidenceVersion: 1, scopes: ['slot', 'job'] },
  worker_offline: { autoResolve: false, verifier: 'manual_worker_health', evidenceVersion: 1, scopes: ['job'] },
  ...Object.fromEntries([...NOTIFICATION_ONLY_ALERT_TYPES].map(type => [type, { autoResolve: false, verifier: 'notification', evidenceVersion: 1, notificationOnly: true, scopes: [] }])),
});

function parseAlertScope(alert = {}) {
  const type = String(alert.scope_type || '').trim();
  const key = String(alert.scope_key || '').trim();
  if (!type || !key) {
    if (alert.slot_id != null) return { type: 'slot', key: String(alert.slot_id) };
    if (alert.job_code) return { type: 'job', key: String(alert.job_code) };
  }
  return { type, key };
}

function allCircuitsClosed(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.every(row => row.state === 'closed');
}

function laterSlotLimit(historical) {
  return historical ? 3 : 1;
}

// 恢复证据只看已经产生结果的后续实例：pending/running/blocked/waiting_external 还没有结论，
// skipped 只是“被接管”的归档标记，二者都不能参与最近恢复序列。
const RECOVERY_SEQUENCE_STATUSES = Object.freeze(['succeeded', 'degraded', 'failed']);

// 最近恢复序列：同任务、同业务日、同阶段、同范围的后续实例，按计划时间从新到旧取 N 条
// （自动 1 条、历史 3 条），每一条都必须通过严格证据。
// 不能取最早的 N 条——最早那条旧失败会永久占据查询前缀，之后的连续成功永远收敛不了告警；
// 也不能把失败过滤掉只留成功——那会把“最新一次又失败”伪造成已恢复。
async function loadRecentRecoverySequence(row, limit, query) {
  const recoveryScope = recoveryScopeFilter(row, 4);
  const statusIndex = recoveryScope.nextIndex;
  const limitIndex = statusIndex + 1;
  const { rows } = await layerSql.loadRecentRecoverySequenceLayerQuery1(query, [statusIndex, recoveryScope.sql, limitIndex], [row.job_code, row.business_date, row.scheduled_for, ...recoveryScope.params,
      RECOVERY_SEQUENCE_STATUSES, limit]);
  return rows;
}

// 同业务日回退序列：只放宽业务日（及常规滚动排程的 previous_trading_day targetTradeDate），
// 任务/阶段/账户/区间/证券/字段范围仍由同一个范围过滤器限定。
async function loadCrossDayRecoverySequence(row, limit, query) {
  const ignoreRollingTargetTradeDate = isRollingDailyTargetTradeDate(row);
  const recoveryScope = recoveryScopeFilter(row, 4, { ignoreRollingTargetTradeDate });
  const statusIndex = recoveryScope.nextIndex;
  const limitIndex = statusIndex + 1;
  const { rows } = await layerSql.loadRecentRecoverySequenceLayerQuery2(query, [statusIndex, recoveryScope.sql, limitIndex], [row.job_code, row.business_date, row.scheduled_for, ...recoveryScope.params,
      RECOVERY_SEQUENCE_STATUSES, limit]);
  return rows;
}

// 审计与历史对账需要记录“用哪一版证据策略关的告警”，版本号与验证器都来自注册表。
function alertEvidencePolicy(alertType) {
  const policy = ALERT_EVIDENCE_POLICIES[String(alertType || '')];
  if (!policy) return null;
  return {
    verifier: policy.verifier || null,
    evidenceVersion: policy.evidenceVersion == null ? null : policy.evidenceVersion,
    autoResolve: policy.autoResolve !== false,
    notificationOnly: policy.notificationOnly === true,
  };
}

// 历史告警处置分类：恢复、正常等待、任务下线、人工处置和证据不足必须分开记录，
// 不能把“不满足自动恢复门槛”一律当成当前故障，也不能把“已确认”直接写成“已恢复”。
const ALERT_DISPOSITION_LABELS = Object.freeze({
  true_recovery: '真实恢复',
  normal_waiting: '正常等待',
  task_retired: '任务下线',
  manual_disposition: '历史人工处置',
  insufficient_evidence: '证据不足',
  not_a_fault: '通知型记录',
});

function classifyAlertDisposition(alert = {}, verification = {}) {
  const alertType = String(alert.alert_type || '');
  const policy = ALERT_EVIDENCE_POLICIES[alertType];
  if (policy && policy.notificationOnly) return { disposition: 'not_a_fault', reason: 'notification_only_alert' };
  if (!policy) return { disposition: 'manual_disposition', reason: 'unknown_alert_type_requires_manual_review' };
  if (policy.autoResolve === false) return { disposition: 'manual_disposition', reason: verification.reason || 'alert_type_not_auto_resolvable' };
  if (verification.recovered) return { disposition: 'true_recovery', reason: null };
  const reason = String(verification.reason || '');
  if (reason === 'waiting_evidence_not_due') return { disposition: 'normal_waiting', reason };
  const jobCode = String(alert.job_code || verification?.evidence?.slot?.job_code || '');
  const definition = jobCode ? getRegisteredJobDefinition(jobCode) : null;
  if (jobCode && (!definition || definition.disabled)) return { disposition: 'task_retired', reason: reason || 'job_not_registered_or_disabled' };
  if (['unknown_alert_type_requires_manual_review', 'alert_type_not_auto_resolvable'].includes(reason)) {
    return { disposition: 'manual_disposition', reason };
  }
  return { disposition: 'insufficient_evidence', reason: reason || 'evidence_insufficient' };
}

// 运行时自动收敛和历史告警调和共用这一个证据入口；historical 只表示历史槽位额外需要连续三次成功。
async function verifyAlertScopeCore(alert, query = (sql, params) => repository.runQuery(sql, params), options = {}) {
  const scope = parseAlertScope(alert);
  const historical = Boolean(options.historical);
  const alertType = String(alert.alert_type || '');
  const policy = ALERT_EVIDENCE_POLICIES[alertType];
  if (!policy) {
    return { recovered: false, evidence: null, reason: 'unknown_alert_type_requires_manual_review' };
  }
  if (policy.notificationOnly || policy.autoResolve === false) {
    return { recovered: false, evidence: null, reason: policy.notificationOnly ? 'notification_only_alert' : 'alert_type_not_auto_resolvable' };
  }
  if (scope.type === 'slot') {
    const { rows } = await layerSql.verifyAlertScopeLayerQuery1(query, [], [scope.key]);
    const row = rows[0];
    // dependency_blocked 允许复用同槽位成功运行 + 发布分区的严格证据；
    // data_quality 仍必须使用 dataset 作用域，不能被单次任务成功掩盖。
    if (DATA_BOUND_ALERT_TYPES.has(alertType) && alertType !== 'dependency_blocked') {
      return { recovered: false, evidence: row || null, reason: 'data_bound_alert_requires_dataset_evidence' };
    }
    if (row && row.status === 'succeeded') {
      const original = await verifySlotRecoveryEvidence(row, query, { alertType });
      if (original.recovered || row.job_code !== 'nav_snapshot' || original.reason !== 'watermark_evidence_missing') return original;
      // 旧成功记录缺日期时保留原审计，只接受同日同账户范围的后续完整复验。
      // 走同一条“最近恢复序列”：完整范围条件在 SQL 里筛完，按最新计划时间取数。
      const required = laterSlotLimit(historical);
      const later = await loadRecentRecoverySequence(row, required, query);
      if (later.length !== required) return original;
      const verifications = [];
      for (const candidate of later) {
        if (!sameSlotRecoveryScope(row, candidate)) {
          return { recovered: false, reason: 'nav_requested_range_mismatch', evidence: { original: row, candidate } };
        }
        const verified = await verifySlotRecoveryEvidence(candidate, query, { alertType });
        if (!verified.recovered) return verified;
        verifications.push(verified.evidence);
      }
      return { recovered: true, evidence: { mode: 'later_verified_same_date_scope', original: row, verifications } };
    }
    if (!row || !row.job_code || !row.scheduled_for) {
      return { recovered: false, evidence: row || null, reason: row ? 'original_slot_not_recovered' : 'slot_not_found' };
    }
    // 有效等待不是故障：官方尚未披露、字段复查冷却和正常续批按 next_attempt_at 保留，
    // 到期后仍未执行或出现新错误才重新成为可处理异常。
    const waitingState = slotWaitingState(row);
    if (waitingState.waiting) {
      return { recovered: false, evidence: { slot: row, waiting: waitingState }, reason: 'waiting_evidence_not_due' };
    }
    const limit = laterSlotLimit(historical);
    let later = await loadRecentRecoverySequence(row, limit, query);
    let crossDay = false;
    let evidenceMode = historical ? 'three_later_job_successes' : 'later_comparable_slot_success';
    // 每天只跑一次的任务在同一业务日内凑不出 3 次后续运行，历史告警会永久停在“证据不足”。
    // 同业务日序列不足时才回退到跨业务日序列：只放宽业务日，任务、阶段、账户、区间、
    // 证券和字段范围一项不减；每个业务日只取最新一次运行，最新业务日失败即视为未恢复。
    if (historical && later.length < limit) {
      const crossRows = await loadCrossDayRecoverySequence(row, limit, query);
      if (crossRows.length === limit) {
        later = crossRows;
        crossDay = true;
        evidenceMode = 'cross_day_job_successes';
      }
    }
    // 后续成功必须与原告警同任务、同阶段，且账户/市场、区间、证券和字段范围一致，
    // 并通过运行、阶段完整性和分区发布质量证据。不同任务或不同阶段不能互相抵消。
    // 序列按最新计划时间取，最后一条失败就说明最新状态仍是故障，不能被更早的成功掩盖。
    let recovered = later.length === limit;
    const verifications = [];
    for (const candidate of later) {
      if (!recovered) break;
      if (!sameSlotRecoveryScope(row, candidate, { ignoreBusinessDate: crossDay })) { recovered = false; break; }
      const verified = await verifySlotRecoveryEvidence(
        // 跨业务日时候选的业务日就是它自己的业务日，不能被原槽业务日覆盖。
        crossDay
          ? { ...candidate, job_code: row.job_code }
          : { ...candidate, job_code: row.job_code, business_date: row.business_date },
        query, { alertType }
      );
      if (!verified.recovered) { recovered = false; break; }
      verifications.push(verified.evidence);
    }
    return {
      recovered,
      evidence: {
        mode: evidenceMode,
        sequenceOrder: crossDay ? 'business_date_desc' : 'scheduled_for_desc', requiredCount: limit,
        original: row, later, verifications,
      },
      ...(recovered ? {} : { reason: 'insufficient_later_successes' }),
    };
  }
  if (scope.type === 'job') {
    if (DATA_BOUND_ALERT_TYPES.has(alertType)) {
      return { recovered: false, evidence: null, reason: 'data_bound_alert_requires_dataset_evidence' };
    }
    const { rows } = await layerSql.verifyAlertScopeLayerQuery2(query, [], [scope.key]);
    if (rows.length !== 3 || !rows.every(row => row.status === 'succeeded')) {
      return { recovered: false, evidence: rows, reason: 'insufficient_later_successes' };
    }
    // F-03：横向补齐 job 作用域时间下界——故障前已完成的 3 次历史成功不得关闭新告警。
    const lastSeen = alert.last_seen_at ? new Date(alert.last_seen_at).getTime() : NaN;
    if (Number.isFinite(lastSeen)) {
      const allNewer = rows.every(row => {
        const ts = row && row.scheduled_for ? new Date(row.scheduled_for).getTime() : NaN;
        return Number.isFinite(ts) && ts > lastSeen;
      });
      if (!allNewer) {
        return { recovered: false, evidence: rows, reason: 'job_success_not_newer_than_alert' };
      }
    }
    return { recovered: true, evidence: rows };
  }
  if (scope.type === 'dataset') {
    const parsedScope = parseDatasetScope(scope.key);
    if (!parsedScope) {
      return { recovered: false, evidence: null, reason: 'invalid_dataset_scope' };
    }
    const { datasetCode, scopeKey: datasetScope, partitionKey } = parsedScope;
    const { rows } = await layerSql.verifyAlertScopeLayerQuery3(query, [], [datasetCode, datasetScope, partitionKey]);
    const row = rows[0];
    // F08：与发布门禁/槽位恢复共用同一个判据。修复前这里只看 published + 非 stale + quality 缺省，
    // 连 query_status='failed' 都能判成恢复——"没有字段"被当成了"通过"。
    const { isPublishedDatasetEvidence } = require('./datasetPartitionRegistry');
    if (!isPublishedDatasetEvidence(row, datasetCode)) {
      return { recovered: false, evidence: row || null, reason: 'dataset_not_published_or_quality_failed' };
    }
    // P0-04：数据集恢复必须有晚于故障告警的新成功发布证据，严禁拿故障前的旧分区关新告警。
    const lastSeen = alert.last_seen_at ? new Date(alert.last_seen_at).getTime() : NaN;
    const publishedAt = row && row.published_at ? new Date(row.published_at).getTime() : NaN;
    const newerThanAlert = Number.isFinite(publishedAt)
      && (!Number.isFinite(lastSeen) || publishedAt > lastSeen);
    if (!newerThanAlert) {
      return { recovered: false, evidence: row || null, reason: 'dataset_publish_not_newer_than_alert' };
    }
    return { recovered: true, evidence: { ...row, datasetCode, scopeKey: datasetScope, partitionKey } };
  }
  if (scope.type === 'source_endpoint') {
    const separator = scope.key.indexOf(':');
    const source = separator >= 0 ? scope.key.slice(0, separator) : scope.key;
    const apiName = separator >= 0 ? scope.key.slice(separator + 1) : '*';
    const params = apiName === '*'
      ? [source]
      : [source, apiName];
    const { rows: queriedRows } = await layerSql.loadScopedCircuits(query, apiName === '*', params);
    // 查询和证据都做一次精确作用域过滤，避免错误 SQL、历史兼容层或测试替身把 source:* 混入具体接口。
    const rows = apiName === '*'
      ? queriedRows
      : queriedRows.filter(row => String(row.api_name || '') === apiName);
    const lastSeen = alert.last_seen_at ? new Date(alert.last_seen_at).getTime() : NaN;
    // 合同类告警单独走「合同复验」证据：同一来源+接口在告警之后有一次 contract_ok=true 的抽样。
    // 熔断关闭与 last_success_at 都不能替代它，否则一次普通 200 就把"接口结构变了"的告警关掉。
    if (alertType === 'source_contract') {
      const limit = 5;
      const { rows: verifications } = await layerSql.loadSourceContractVerifications(
        query, apiName === '*', apiName === '*' ? [source, limit] : [source, apiName, limit],
      );
      const scoped = apiName === '*'
        ? verifications
        : verifications.filter(item => String(item.api_name || '') === apiName);
      // 只认「最新一条」：查询已按 checked_at DESC 排序，若最新是失败（含空样本未验证），
      // 就不能拿更早的成功去关（复验 RR-03）。否则"成功 → 又失败"会被旧成功掩盖。
      const latest = scoped[0] || null;
      const latestAt = latest ? new Date(latest.checked_at).getTime() : NaN;
      const newerThanAlert = Boolean(latest) && Number.isFinite(latestAt)
        && (!Number.isFinite(lastSeen) || latestAt > lastSeen);
      const recovered = Boolean(latest && latest.contract_ok === true && newerThanAlert);
      const reason = !scoped.length
        ? 'contract_reverify_evidence_missing'
        : latest.contract_ok !== true
          ? 'latest_contract_verification_failed'
          : 'contract_reverify_not_newer_than_alert';
      return {
        recovered,
        evidence: { circuits: rows, verifications: scoped, latest },
        ...(recovered ? {} : { reason }),
      };
    }
    const hasNewProbeSuccess = rows.some(row => {
      const successAt = row.last_success_at && new Date(row.last_success_at).getTime();
      return Number.isFinite(successAt) && (!Number.isFinite(lastSeen) || successAt > lastSeen);
    });
    const recovered = allCircuitsClosed(rows) && hasNewProbeSuccess;
    if (alertType === 'source_fallback_degraded') {
      const runtimeApi = apiName === '*' ? 'arbitrage' : apiName;
      const { rows: runtime } = await layerSql.verifyAlertScopeLayerQuery4(query, [], [source, runtimeApi]);
      const runtimeRecovered = runtime.some(item => Number(item.consecutive_fallback_count || 0) === 0
        && item.last_primary_success_at
        && (!Number.isFinite(lastSeen) || new Date(item.last_primary_success_at).getTime() > lastSeen));
      return {
        recovered: allCircuitsClosed(rows) && runtimeRecovered,
        evidence: { circuits: rows, runtime },
        ...(!rows.length ? { reason: 'circuit_evidence_missing' } : !runtimeRecovered ? { reason: 'primary_source_recovery_evidence_missing' } : {}),
      };
    }
    return {
      recovered,
      evidence: rows,
      ...(!rows.length ? { reason: 'circuit_evidence_missing' } : !hasNewProbeSuccess ? { reason: 'probe_success_evidence_missing' } : {}),
    };
  }
  return { recovered: false, evidence: null, reason: 'unknown_scope' };
}

/**
 * 阶段 3 旧任务码告警的追加证据（方案 5.4）：原作用域证据不足时，只允许对
 * failure / failure_warning / late / degraded 四类按 LEGACY_JOB_ALIAS_MAP 追溯新任务证据；
 * 数据质量（dataset 作用域）与其他人工处置类告警不参与别名归档。
 */
const LEGACY_ALIAS_ALERT_TYPES = new Set(['failure', 'failure_warning', 'late', 'degraded']);

async function verifyAlertScope(alert, query = (sql, params) => repository.runQuery(sql, params), options = {}) {
  const verification = await verifyAlertScopeCore(alert, query, options);
  if (verification.recovered) return verification;
  const scope = parseAlertScope(alert);
  if (!['slot', 'job'].includes(scope.type)) return verification;
  if (!LEGACY_ALIAS_ALERT_TYPES.has(String(alert.alert_type || ''))) return verification;
  let alias = null;
  try {
    alias = await verifyLegacyAliasEvidence(alert, query);
  } catch (error) {
    return { ...verification, legacyAlias: { recovered: false, reason: 'legacy_alias_evidence_error', evidence: { error: error && error.message } } };
  }
  if (!alias) return verification;
  if (alias.recovered) return alias;
  return {
    ...verification,
    evidence: {
      ...(verification.evidence ? { base: verification.evidence } : {}),
      legacyAlias: alias.evidence,
    },
    legacyAlias: alias,
    aliasReason: alias.reason,
  };
}

async function recordResolutionFailure(error, context = {}) {
  await auditEvent({
    actor: 'system:worker', action: 'job_alert_resolution_failed',
    target: context.alertId || context.scopeKey || '',
    detail: error && error.message ? error.message : String(error), result: 'failure',
    metadata: { scopeType: context.scopeType, scopeKey: context.scopeKey, caller: context.caller },
  });
}

function reconcileSummaryWithSlotState(summary, slotStatus, nextAttemptAt) {
  const clean = sanitizeJobError(summary || '', 4000);
  const status = String(slotStatus || '').trim();
  if (!status) return clean;
  const staleRetryPattern = /将在\s*\d+\s*分钟后自动重试[。.]?/;
  if (status === 'blocked' && !nextAttemptAt) {
    if (staleRetryPattern.test(clean)) {
      return clean.replace(staleRetryPattern, '当前任务已暂停（阻塞），不再自动重试，等待人工处理或条件恢复。');
    }
    return clean.includes('已暂停') || clean.includes('阻塞')
      ? clean
      : `${clean}（当前任务已暂停（阻塞），等待人工处理或条件恢复）`;
  }
  if (status === 'failed' && !nextAttemptAt && staleRetryPattern.test(clean)) {
    return clean.replace(staleRetryPattern, '当前任务已最终失败，已停止自动重试。');
  }
  if (status === 'succeeded' && staleRetryPattern.test(clean)) {
    return clean.replace(staleRetryPattern, '原任务当前已恢复成功，待证据核对或确认。');
  }
  return clean;
}

function sanitizeAlertRecord(alert) {
  if (!alert) return null;
  const rawSummary = sanitizeJobError(alert.summary || '', 4000);
  const groupItems = Array.isArray(alert.group_items)
    ? alert.group_items.map(item => ({
      ...item,
      subject: sanitizeJobError(item.subject || '', 500),
      summary: reconcileSummaryWithSlotState(item.summary || '', item.slotStatus || item.slot_status, item.slotNextAttemptAt || item.slot_next_attempt_at),
      raw_summary: sanitizeJobError(item.summary || '', 4000),
    }))
    : alert.group_items;
  return {
    ...alert,
    subject: sanitizeJobError(alert.subject || '', 500),
    summary: reconcileSummaryWithSlotState(rawSummary, alert.slot_status, alert.slot_next_attempt_at),
    raw_summary: rawSummary,
    last_send_error: alert.last_send_error ? sanitizeJobError(alert.last_send_error, 1000) : null,
    group_items: groupItems,
  };
}

async function upsertAlert(input) {
  const key = alertKeyFor(input);
  const scope = alertScope(input);
  const { rows } = await repository.insert_ops_alert_notifications([key, input.alertType || 'failure', input.severity || 'critical', input.jobCode || null, input.slotId || null,
      scope.type, scope.key,
      sanitizeJobError(input.subject || `后台任务异常：${input.jobCode || '未知任务'}`, 500), sanitizeJobError(input.summary || '', 4000)]);
  return rows[0];
}

async function deliverAlert(alert) {
  // 最终邮件出口再做一次生产环境校验，防止测试或本地开发误加载真实 SMTP 后向真实收件人发信。
  if (!productionAlertsEnabled()) {
    await repository.update_ops_alert_notifications([alert.alert_id]);
    return { ok: true, suppressed: true, alertId: alert.alert_id, reason: 'non_production_environment' };
  }
  const claimed = await claimAlertDelivery(alert.alert_id);
  if (!claimed) return { ok: true, suppressed: true, alertId: alert.alert_id };
  const to = recipients();
  const attempt = Number(claimed.send_attempts || 0);
  const delay = DELIVERY_RETRY_MINUTES[Math.min(attempt - 1, DELIVERY_RETRY_MINUTES.length - 1)];
  if (attempt > MAX_DELIVERY_ATTEMPTS) return { ok: false, alertId: alert.alert_id, exhausted: true };

  if (!mailer || !to.length) {
    await repository.update_ops_alert_notifications_1([alert.alert_id, '未配置 SMTP 或 ALERT_EMAIL_TO', MAX_DELIVERY_ATTEMPTS, String(delay)]);
    return { ok: false, alertId: alert.alert_id, error: '未配置 SMTP 或 ALERT_EMAIL_TO' };
  }

  try {
    await mailer.sendMail({
      from: process.env.ALERT_EMAIL_FROM || `存在小站任务告警 <${process.env.SMTP_USER}>`,
      to,
      subject: `[${process.env.ALERT_ENVIRONMENT || process.env.NODE_ENV || 'development'}] ${sanitizeJobError(alert.subject || '', 500)}`,
      text: `${sanitizeJobError(alert.summary || '', 4000)}\n\n任务：${alert.job_code || '-'}\n告警时间：${new Date().toISOString()}`,
    });
    await repository.update_ops_alert_notifications_2([alert.alert_id]);
    return { ok: true, alertId: alert.alert_id };
  } catch (error) {
    await repository.update_ops_alert_notifications_1([alert.alert_id, sanitizeJobError(error.message || error, 1000), MAX_DELIVERY_ATTEMPTS, String(delay)]);
    return { ok: false, alertId: alert.alert_id, error: sanitizeJobError(error.message || error) };
  }
}

async function sendAlert(input, options = {}) {
  // 非生产环境不创建任务告警记录，也不触碰共享告警状态。
  if (!productionAlertsEnabled()) {
    return { ok: true, suppressed: true, reason: 'non_production_environment' };
  }
  let alert = await upsertAlert(input);
  const warning = String(input.severity || alert.severity || '').toLowerCase() === 'warning';
  const oneShotRecovery = ['recovery', 'worker_recovered', 'job_overdue_recovered', 'external_api_switch', 'external_api_interface_failover']
    .includes(String(input.alertType || ''));
  const repeatWindowMs = 6 * 60 * 60 * 1000;
  const force = Boolean(options.force || input.force);
  const manual = Boolean(options.manual || input.manual);
  const minOccurrences = Number(options.minOccurrences || input.minOccurrences || 1);
  if (oneShotRecovery && !manual && alert.last_sent_at) {
    return { ok: true, suppressed: true, alertId: alert.alert_id, reason: 'recovery_already_sent' };
  }
  // warning 首次只落库并进入每日摘要，不在故障现场即时发邮件；人工重发仍可显式发送。
  if (warning && !manual && !force) {
    await repository.update_ops_alert_notifications_3([alert.alert_id]);
    return { ok: true, deferred: true, alertId: alert.alert_id, reason: 'warning_daily_summary' };
  }
  if (force) {
    const { rows } = await repository.update_ops_alert_notifications_4([alert.alert_id]);
    if (rows[0]) alert = rows[0];
  }
  if (!force && Number(alert.occurrence_count || 0) < minOccurrences) {
    await repository.update_ops_alert_notifications_5([alert.alert_id]);
    return { ok: true, deferred: true, alertId: alert.alert_id };
  }
  if (!force && alert.next_send_at && new Date(alert.next_send_at).getTime() > Date.now()) {
    return { ok: true, suppressed: true, alertId: alert.alert_id };
  }
  if (!force && !manual && alert.last_sent_at && Date.now() - new Date(alert.last_sent_at).getTime() < repeatWindowMs) {
    await repository.update_ops_alert_notifications_6([alert.alert_id]);
    return { ok: true, suppressed: true, alertId: alert.alert_id };
  }
  return deliverAlert(alert);
}

/* claimAlertDelivery 已迁入 server/repositories/jobAlertMailerRepository.js */

async function sendDueAlerts(limit = 20) {
  if (!productionAlertsEnabled()) {
    return { ok: true, suppressed: true, count: 0, results: [], reason: 'non_production_environment' };
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  await repository.update_ops_alert_notifications_7([MAX_DELIVERY_ATTEMPTS]);
  const results = [];
  const recovery = await sendRecoverySummary();
  if (recovery) results.push(recovery);
  const { rows } = await repository.select_ops_alert_notifications([MAX_DELIVERY_ATTEMPTS, safeLimit]);
  for (const alert of rows) results.push(await deliverAlert(alert));
  return { ok: results.every(item => item.ok), count: results.length, results };
}

/* claimRecoverySummaryAlerts 已迁入 server/repositories/jobAlertMailerRepository.js */

async function releaseRecoverySummaryClaim(claim) {
  if (!claim || !claim.client) return;
  await repository.select_data(claim.client).catch(() => {});
  claim.client.release();
}

async function sendRecoverySummary() {
  if (!productionAlertsEnabled()) return null;
  const to = recipients();
  if (!mailer || !to.length) return null;
  const { rows: dueFailures } = await repository.select_ops_alert_notifications_1([MAX_RECOVERY_SUMMARY_ATTEMPTS]);
  if (!dueFailures.length) return null;
  try {
    await mailer.verify();
  } catch (_) {
    return null;
  }
  const claim = await claimRecoverySummaryAlerts();
  if (!claim) return null;
  const ids = claim.ids;
  if (!ids.length) {
    await releaseRecoverySummaryClaim(claim);
    return null;
  }
  try {
    const { rows } = await repository.select_ops_alert_notifications_2([ids], claim.client);
    const detailRows = rows.slice(0, 100);
    const lines = detailRows.map(row => `- ${row.job_code || '未知任务'}：${sanitizeJobError(row.subject, 500)}；累计 ${row.occurrence_count || 1} 次；${sanitizeJobError(row.summary, 1000)}`).join('\n');
    const omitted = rows.length > detailRows.length ? `\n- 另有 ${rows.length - detailRows.length} 条告警已合并处理` : '';
    await mailer.sendMail({
      from: process.env.ALERT_EMAIL_FROM || `存在小站任务告警 <${process.env.SMTP_USER}>`,
      to,
      subject: `[${process.env.ALERT_ENVIRONMENT || process.env.NODE_ENV || 'development'}] 后台告警投递已恢复`,
      text: `SMTP 恢复后，系统合并补发 ${rows.length} 条历史告警：\n\n${lines}${omitted}`,
    });
    await repository.update_ops_alert_notifications_8([ids], claim.client);
    return { ok: true, summary: true, count: rows.length };
  } catch (error) {
    await repository.update_ops_alert_notifications_9([ids, MAX_DELIVERY_ATTEMPTS, MAX_RECOVERY_SUMMARY_ATTEMPTS,
        String(RECOVERY_SUMMARY_RETRY_MINUTES), sanitizeJobError(error.message || error, 1000)], claim.client);
    return { ok: false, summary: true, count: rows.length, error: sanitizeJobError(error.message || error) };
  } finally {
    await releaseRecoverySummaryClaim(claim);
  }
}

async function notifyJobFailure(input) {
  const force = Boolean(input.force);
  return sendAlert(
    { ...input, alertType: input.alertType || 'failure', severity: input.severity || 'critical' },
    { force, minOccurrences: input.minOccurrences || 1 }
  );
}

async function sendTestEmail() {
  if (!productionAlertsEnabled()) {
    return { ok: false, suppressed: true, error: '非生产环境已禁止任务告警邮件' };
  }
  const to = recipients();
  if (!mailer || !to.length) return { ok: false, error: '未配置 SMTP 或 ALERT_EMAIL_TO' };
  await mailer.sendMail({
    from: process.env.ALERT_EMAIL_FROM || `存在小站任务告警 <${process.env.SMTP_USER}>`,
    to,
    subject: `[${process.env.ALERT_ENVIRONMENT || process.env.NODE_ENV || 'development'}] 后台任务邮件测试`,
    text: `后台任务邮件告警测试成功。\n时间：${new Date().toISOString()}`,
  });
  return { ok: true, recipients: to.length };
}

async function sendRecoveryAlert(input) {
  return sendAlert(
    { ...input, alertType: input.alertType || 'recovery', severity: input.severity || 'info' },
    { force: false, manual: false }
  );
}

function parseDatasetScope(rawKey) {
  const parts = String(rawKey || '').split(':');
  if (parts.length < 2) return null;
  const datasetCode = parts.shift();
  const partitionKey = parts.pop();
  const scopeKey = parts.join(':');
  if (!datasetCode || !partitionKey || !/^\d{4}-\d{2}-\d{2}$/.test(partitionKey)) return null;
  return { datasetCode, scopeKey, partitionKey };
}

// 关闭时要把"判定消费的那条合同验证记录"带进原子语句：只有它仍是最新且有效才允许关闭（RR-03-A）。
function consumedVerificationId(verification) {
  const latest = verification && verification.evidence && verification.evidence.latest;
  const id = latest && (latest.verification_id !== undefined ? latest.verification_id : latest.verificationId);
  return id === undefined || id === null ? null : String(id);
}

function consumedDatasetParams(alert) {
  const scope = parseAlertScope(alert);
  if (scope.type !== 'dataset') return [null, null, null, null];
  const parsed = parseDatasetScope(scope.key);
  if (!parsed) return [null, null, null, null];
  const { STRICT_QUALITY_DATASETS } = require('./datasetPartitionRegistry');
  return [parsed.datasetCode, parsed.scopeKey, parsed.partitionKey, STRICT_QUALITY_DATASETS.has(parsed.datasetCode)];
}

async function resolveAlertsByCandidates(candidates, caller) {
  const resolvedRows = [];
  for (const alert of candidates) {
    const verification = await verifyAlertScope(alert);
    if (!verification.recovered) continue;
    // 关闭条件带上读到的 last_seen_at：判定与关闭之间若又来了新失败，这里会不成立（复验 RR-03）。
    const { rows } = await repository.resolve_alert_with_evidence([
      alert.alert_id, alert.last_seen_at_version || alert.last_seen_at || null,
      consumedVerificationId(verification), false,
      ...consumedDatasetParams(alert),
    ]);
    if (rows[0]) resolvedRows.push({ ...rows[0], verification });
  }
  if (resolvedRows.length) {
    // 旧任务码告警按 LEGACY_JOB_ALIAS_MAP 归档时必须留下映射依据（槽号/业务日/data_as_of/新任务），
    // 便于事后核对“不是批量清零，而是按证据逐条归档”。
    for (const resolved of resolvedRows) {
      const evidence = resolved.verification && resolved.verification.evidence || {};
      if (!evidence.mode || !String(evidence.mode).startsWith('legacy_alias_')) continue;
      await auditEvent({
        actor: 'system:worker', action: 'job_alert_legacy_alias_resolved', target: String(resolved.alert_id || ''),
        detail: '旧任务码告警按映射证据归档', result: 'success',
        metadata: {
          legacyJobCode: evidence.legacyJobCode, legacyMode: evidence.legacyMode,
          aliasGroup: evidence.aliasGroup, successorJobCode: evidence.successorJobCode,
          legacySlotId: evidence.legacySlotId, businessDate: evidence.businessDate,
          partitionKey: evidence.partitionKey || null,
          dataAsOf: Array.isArray(evidence.sequence) ? evidence.sequence.map(item => item.dataAsOf) : null,
        },
      }).catch(error => console.warn('[job-alert] 旧任务码归档审计写入失败:', error.message));
    }
    const first = resolvedRows[0];
    await sendRecoveryAlert({
      alertKey: `slot:${first.slot_id || caller.slotId || 'job'}:recovered`,
      alertType: 'recovery', severity: 'info', jobCode: first.job_code || caller.jobCode, slotId: caller.slotId,
      subject: `后台任务已恢复：${first.job_code || caller.jobCode || '未知任务'}`,
      summary: `计划实例 ${caller.slotId || '-'} 已恢复成功，已按证据关闭 ${resolvedRows.length} 条相关告警，数据日期：${formatAlertDate(caller.data_as_of)}`,
    });
  }
  return resolvedRows.length;
}

/* loadResolutionCandidates 已迁入 server/repositories/jobAlertMailerRepository.js */

async function resolveJobSlotAlerts(slot) {
  if (!productionAlertsEnabled()) return 0;
  try {
    const candidates = await loadResolutionCandidates(
      `((scope_type='slot' AND scope_key=$1::text)
          OR (scope_type IS NULL AND slot_id=$2::bigint)
          OR (scope_type='job' AND scope_key=$3::text)
          OR (slot_id=$2::bigint AND scope_type IN ('dataset','source_endpoint')))`
      , [String(slot.slot_id), slot.slot_id, slot.job_code || '']
    );
    return resolveAlertsByCandidates(candidates, slot);
  } catch (error) {
    await recordResolutionFailure(error, { caller: 'resolveJobSlotAlerts', slotId: slot.slot_id, scopeType: 'slot', scopeKey: String(slot.slot_id) });
    throw error;
  }
}

async function resolveDatasetAlerts(datasetCode, scopeKey, partitionKey) {
  if (!productionAlertsEnabled()) return 0;
  const key = `${datasetCode}:${scopeKey || ''}:${String(partitionKey).slice(0, 10)}`;
  try {
    const candidates = await loadResolutionCandidates(`scope_type='dataset' AND scope_key=$1::text`, [key]);
    return resolveAlertsByCandidates(candidates, { scopeType: 'dataset', scopeKey: key });
  } catch (error) {
    await recordResolutionFailure(error, { caller: 'resolveDatasetAlerts', scopeType: 'dataset', scopeKey: key });
    throw error;
  }
}

async function resolveSourceEndpointAlerts(source, apiName) {
  if (!productionAlertsEnabled()) return 0;
  const key = `${source}:${apiName || '*'}`;
  try {
    const candidates = await loadResolutionCandidates(`scope_type='source_endpoint' AND scope_key=$1::text`, [key]);
    return resolveAlertsByCandidates(candidates, { scopeType: 'source_endpoint', scopeKey: key });
  } catch (error) {
    await recordResolutionFailure(error, { caller: 'resolveSourceEndpointAlerts', scopeType: 'source_endpoint', scopeKey: key });
    throw error;
  }
}

// Python 任务的探测成功不会经过 Node 请求链路；健康检查周期性补做一次同样的
// 来源证据核对，确保“熔断已关闭 + last_success_at 晚于告警”后才收敛告警。
async function reconcileRecoveredSourceAlerts(limit = 100) {
  if (!productionAlertsEnabled()) return 0;
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
  try {
    const { rows: candidates } = await repository.select_ops_alert_notifications_3([safeLimit]);
    let resolved = 0;
    for (const alert of candidates) {
      const verification = await verifyAlertScope(alert);
      if (!verification.recovered) continue;
      const { rows } = await repository.resolve_alert_with_evidence([
        alert.alert_id, alert.last_seen_at_version || alert.last_seen_at || null,
        consumedVerificationId(verification), false,
      ]);
      if (!rows[0]) continue;
      resolved += 1;
      const scope = parseAlertScope(rows[0]);
      await sendRecoveryAlert({
        alertKey: `source:${scope.key}:recovered`, alertType: 'recovery', severity: 'info',
        jobCode: rows[0].job_code || null, slotId: rows[0].slot_id || null,
        subject: `外部来源已恢复：${scope.key}`,
        summary: `来源 ${scope.key} 的全部相关熔断已关闭，且已记录新的探测成功时间；告警已按证据自动关闭。`,
      });
    }
    return resolved;
  } catch (error) {
    await recordResolutionFailure(error, { caller: 'reconcileRecoveredSourceAlerts', scopeType: 'source_endpoint' });
    throw error;
  }
}

function reconciliationCooldownMinutes(alert) {
  const occurrences = Math.max(1, Number(alert && alert.occurrence_count || 1));
  return RECONCILIATION_COOLDOWN_MINUTES[Math.min(RECONCILIATION_COOLDOWN_MINUTES.length - 1, occurrences - 1)];
}

// 健康检查使用的历史告警公平扫描：新告警优先，其余按到期时间轮转，并保留无证据告警。
async function reconcileHistoricalAlerts(limit = 100) {
  if (!productionAlertsEnabled()) return { checked: 0, resolved: 0, skipped: true };
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 100);
  const { rows: candidates } = await repository.select_ops_alert_notifications_4([safeLimit]);
  let resolved = 0;
  for (const alert of candidates) {
    let verification;
    try {
      verification = await verifyAlertScope(alert, undefined, { historical: true });
    } catch (error) {
      await recordResolutionFailure(error, { caller: 'reconcileHistoricalAlerts', alertId: alert.alert_id, scopeType: alert.scope_type, scopeKey: alert.scope_key });
      continue;
    }
    if (verification.recovered) {
      // 历史扫描与常规/来源周期共用同一条原子关闭语句（复验 RR-03-B）：判定后若又落库了新失败，
      // 或告警版本被推进，这里一行都不会更新，而不是绕过版本条件直接关。
      const { rows } = await repository.resolve_alert_with_evidence([
        alert.alert_id, alert.last_seen_at_version || alert.last_seen_at || null,
        consumedVerificationId(verification), true,
        ...consumedDatasetParams(alert),
      ]);
      resolved += rows.length;
    } else {
      const cooldown = reconciliationCooldownMinutes(alert);
      await repository.update_ops_alert_notifications_13([alert.alert_id, String(cooldown)]);
    }
  }
  return { checked: candidates.length, resolved };
}

async function reconcilePartialDataAlerts(limit = 100) {
  if (!productionAlertsEnabled()) return { checked: 0, created: 0, skipped: true };
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 100);
  const { rows } = await repository.select_ops_dataset_partitions([safeLimit]);
  let created = 0;
  for (const row of rows) {
    const result = await sendAlert({
      alertKey: `partial_published:${row.dataset_code}:${row.scope_key}:${row.partition_key}`,
      alertType: 'data_quality', severity: 'warning', scopeType: 'dataset',
      scopeKey: `${row.dataset_code}:${row.scope_key}:${row.partition_key}`,
      subject: `数据集分区长期部分发布：${row.dataset_code}`,
      summary: `分区 ${row.dataset_code}/${row.scope_key}/${row.partition_key} 已超过 2 个日历日仍未完整，继续保留部分事实和缺口证据。`,
    });
    if (result && result.alertId) created += 1;
  }
  return { checked: rows.length, created };
}

// Worker 离线告警的恢复：唯一证据是「故障之后仍收到在线心跳」。
// 读取顺序有硬要求（复验 RR-03-C）：先取告警的全精度版本快照，再读在线心跳。
// 反过来写会留下一个窗口——两次读取之间记录了新的离线故障时，后读到的已经是新版本，
// 版本条件自然通过，故障前读到的旧心跳就把刚发生的新故障关掉了。
// 关闭语句自身还会再复核一次心跳（见 resolve_alert_with_evidence），两层一起保证：
// 心跳不晚于告警 last_seen_at 时，无论怎么交错都关不掉。
async function resolveWorkerOfflineAlert(alertId) {
  if (!productionAlertsEnabled()) return 0;
  try {
    const { rows: snapshot } = await repository.select_ops_alert_notifications_5([alertId]);
    const alert = snapshot[0];
    if (!alert) return 0;
    if (['resolved', 'acknowledged'].includes(String(alert.status || ''))) return 0;
    // 没有全精度版本就无法核对并发，宁可不关，留给下次检查。
    if (!alert.last_seen_at_version) return 0;
    const { rows: workers } = await repository.select_ops_worker_heartbeats([alert.last_seen_at_version]);
    if (!workers.length) return 0;
    const { rows } = await repository.resolve_alert_with_evidence([
      alertId, alert.last_seen_at_version, null, false,
    ]);
    if (rows[0]) {
      await sendRecoveryAlert({
        alertKey: `worker:recovered:${rows[0].alert_id}`, alertType: 'worker_recovered', severity: 'info',
        subject: '后台 Worker 已恢复', summary: '已重新收到 Worker 心跳，后台定时任务恢复运行。',
      });
    }
    return rows.length;
  } catch (error) {
    await recordResolutionFailure(error, { caller: 'resolveWorkerOfflineAlert', alertId, scopeType: 'worker', scopeKey: 'worker:offline' });
    throw error;
  }
}

async function listAlerts(options = {}) {
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 200);
  const status = String(options.status || '').toLowerCase();
  const open = status === 'open' || status === 'unresolved';
  const history = status === 'history';
  const allowed = ['pending', 'sending', 'sent', 'suppressed', 'send_failed', 'resolved', 'acknowledged'];
  const exact = allowed.includes(status) ? status : null;
  const { rows } = await repository.listAlertPage({ open, exact, history, limit });
  return rows.map(sanitizeAlertRecord);
}

async function resendAlert(alertId) {
  if (!productionAlertsEnabled()) {
    return { ok: true, suppressed: true, alertId, reason: 'non_production_environment' };
  }
  const { rows } = await repository.select_ops_alert_notifications_5([alertId]);
  if (!rows[0]) return null;
  const { rows: resetRows } = await repository.update_ops_alert_notifications_15([alertId]);
  if (!resetRows[0]) return { ok: true, suppressed: true, alertId };
  const alert = resetRows[0];
  return sendAlert({
    alertKey: alert.alert_key,
    alertType: alert.alert_type,
    severity: alert.severity,
    jobCode: alert.job_code,
    slotId: alert.slot_id,
    subject: alert.subject,
    summary: alert.summary,
  }, { force: true, manual: true });
}

async function acknowledgeAlert(alertId) {
  const { rows } = await repository.update_ops_alert_notifications_16([alertId]);
  return sanitizeAlertRecord(rows[0]);
}

module.exports = {
  sendAlert, sendDueAlerts, sendRecoveryAlert, resolveJobSlotAlerts,
  resolveDatasetAlerts, resolveSourceEndpointAlerts,
  reconcileRecoveredSourceAlerts, reconcileHistoricalAlerts, reconcilePartialDataAlerts, resolveWorkerOfflineAlert, notifyJobFailure, sendTestEmail, listAlerts, resendAlert, acknowledgeAlert,
  ACTIVE_ALERT_WHERE, parseAlertScope, allCircuitsClosed, verifyAlertScope, ALERT_EVIDENCE_POLICIES,
  classifyAlertDisposition, ALERT_DISPOSITION_LABELS, alertEvidencePolicy, RECOVERY_SEQUENCE_STATUSES,
  reconcileSummaryWithSlotState, sanitizeAlertRecord,
};

// 告警服务挂载到数据集发布钩子：数据层不反向依赖本模块，加载时自动接线。
require('./datasetPartitions').setDatasetPublishedHook(resolveDatasetAlerts);

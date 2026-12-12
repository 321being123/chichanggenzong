// 后台数据质量视图服务（Item 18）
// 汇合分区注册表、发布/质量/执行状态与关联告警；严格只读、不放大计数、分母为 0 不输出 100%。
'use strict';

const repo = require('../repositories/dataQualityRepository');
const { DATASET_REGISTRY } = require('../services/datasetPartitionRegistry');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toNullableInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function classifyQualityOutcome(row) {
  const diag = (row.diagnostics && typeof row.diagnostics === 'object') ? row.diagnostics : {};
  const pubStatus = String(row.publication_status || '').toLowerCase();
  const qualStatus = String(row.quality_status || diag.quality_status || '').toLowerCase();
  const queryStatus = String(row.query_status || diag.query_status || '').toLowerCase();

  if (diag.verified_no_change === true && pubStatus === 'published' && qualStatus === 'passed') {
    return 'verified_no_change';
  }
  if (diag.not_applicable === true || qualStatus === 'not_applicable') return 'not_applicable';
  if (diag.not_disclosed === true || qualStatus === 'not_disclosed') return 'not_disclosed';
  if (queryStatus === 'failed' || pubStatus === 'failed') return 'collect_failed';
  if (pubStatus === 'rejected' || qualStatus === 'failed') return 'quality_failed';
  if (pubStatus === 'partial' || qualStatus === 'partial') return 'partial';
  if (row.is_stale === true) return 'stale';
  if (pubStatus === 'published' && (!qualStatus || qualStatus === 'passed')) return 'passed';
  return 'unknown';
}

function normalizePartitionRow(row) {
  const diag = (row.diagnostics && typeof row.diagnostics === 'object') ? row.diagnostics : {};
  const reg = (DATASET_REGISTRY && DATASET_REGISTRY[row.dataset_code]) || null;

  const expectedCount = toNullableInt(diag.expectedCount ?? diag.expected_count ?? diag.targetCount ?? diag.target_count);
  const eligibleCount = toNullableInt(diag.eligibleCount ?? diag.eligible_count ?? expectedCount);
  const coveredCount = toNullableInt(diag.coveredCount ?? diag.covered_count);
  const missingCount = toNullableInt(
    diag.missingCount ?? diag.missing_count
    ?? (eligibleCount != null && coveredCount != null ? Math.max(0, eligibleCount - coveredCount) : null)
  );
  // 分母为 0 或未知时返回 null，绝不显示 100%，也不用分区行数直接冒充证券覆盖数。
  const coverageRatio = (eligibleCount != null && eligibleCount > 0 && coveredCount != null)
    ? Math.round((Math.min(coveredCount, eligibleCount) / eligibleCount) * 10000) / 10000
    : null;

  const reasonCodes = [];
  if (row.stale_reason) reasonCodes.push(String(row.stale_reason));
  if (diag.reason) reasonCodes.push(String(diag.reason));
  if (Array.isArray(diag.reasonCodes)) {
    for (const c of diag.reasonCodes) if (c) reasonCodes.push(String(c));
  }
  if (Array.isArray(diag.reason_codes)) {
    for (const c of diag.reason_codes) if (c) reasonCodes.push(String(c));
  }

  // 账户级诊断默认只给脱敏汇总，不暴露具体个人账户明细。
  const isAccountScoped = row.dataset_code === 'nav_snapshot_account';
  const safeScopeKey = isAccountScoped ? `account_scope_masked` : row.scope_key;

  return {
    partitionId: row.partition_id,
    datasetCode: row.dataset_code,
    datasetName: (reg && reg.label) || row.dataset_code,
    scopeKey: safeScopeKey,
    targetDate: row.target_date,
    dataAsOf: row.data_as_of || null,
    publishedAt: row.published_at || null,
    updatedAt: row.updated_at || null,
    executionStatus: row.query_status || diag.query_status || (row.publication_status === 'published' ? 'success' : 'unknown'),
    publicationStatus: row.publication_status || 'unknown',
    qualityStatus: row.quality_status || diag.quality_status || 'unknown',
    outcome: classifyQualityOutcome(row),
    isStale: row.is_stale === true,
    rowCount: toNullableInt(row.row_count),
    expectedCount,
    eligibleCount,
    coveredCount,
    missingCount,
    coverageRatio,
    reasonCodes: Array.from(new Set(reasonCodes)),
    evidenceRefs: {
      sourceCode: row.source_code || null,
      activeAlertIds: Array.isArray(row.active_alert_ids) ? row.active_alert_ids : [],
      activeAlertCount: Number(row.active_alerts || 0),
      totalAlertCount: Number(row.total_alerts || 0),
      hasMissingSamples: Array.isArray(diag.missingSamples || diag.missing_samples) && (diag.missingSamples || diag.missing_samples).length > 0,
      missingSampleCount: Array.isArray(diag.missingSamples || diag.missing_samples) ? (diag.missingSamples || diag.missing_samples).length : 0,
    },
  };
}

async function getDataQualityOverview(query = {}) {
  const datasetCode = query.datasetCode ? String(query.datasetCode).trim() : null;
  const scopeKey = query.scopeKey ? String(query.scopeKey).trim() : null;
  const status = query.status ? String(query.status).trim() : null;
  let fromDate = query.from ? String(query.from).trim() : null;
  let toDate = query.to ? String(query.to).trim() : null;

  if (fromDate && !DATE_RE.test(fromDate)) {
    const err = new Error('from 日期格式必须为 YYYY-MM-DD');
    err.status = 400;
    throw err;
  }
  if (toDate && !DATE_RE.test(toDate)) {
    const err = new Error('to 日期格式必须为 YYYY-MM-DD');
    err.status = 400;
    throw err;
  }
  if (!fromDate && !toDate) {
    const latest = await repo.readLatestPartitionDate();
    if (latest) {
      fromDate = latest;
      toDate = latest;
    }
  }

  const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500);
  const offset = query.cursor ? Math.max(Number(query.cursor) || 0, 0) : Math.max(Number(query.offset) || 0, 0);

  const { rows, total } = await repo.listDataQualityPartitions({
    datasetCode,
    scopeKey,
    fromDate,
    toDate,
    status,
    limit,
    offset,
  });

  const items = rows.map(normalizePartitionRow);
  const byDateMap = new Map();
  for (const item of items) {
    if (!byDateMap.has(item.targetDate)) {
      byDateMap.set(item.targetDate, {
        targetDate: item.targetDate,
        total: 0,
        passed: 0,
        verifiedNoChange: 0,
        failed: 0,
        partial: 0,
        stale: 0,
        activeAlerts: 0,
      });
    }
    const bucket = byDateMap.get(item.targetDate);
    bucket.total += 1;
    if (item.outcome === 'passed') bucket.passed += 1;
    else if (item.outcome === 'verified_no_change') bucket.verifiedNoChange += 1;
    else if (item.outcome === 'quality_failed' || item.outcome === 'collect_failed') bucket.failed += 1;
    else if (item.outcome === 'partial') bucket.partial += 1;
    else if (item.outcome === 'stale') bucket.stale += 1;
    bucket.activeAlerts += item.evidenceRefs.activeAlertCount;
  }

  const nextCursor = offset + items.length < total ? String(offset + items.length) : null;

  return {
    filters: { datasetCode, scopeKey, from: fromDate, to: toDate, status },
    registeredDatasets: Object.keys(DATASET_REGISTRY || {}).sort(),
    dailyOverview: Array.from(byDateMap.values()),
    items,
    total,
    nextCursor,
    capacityTrend: { available: false, reason: 'no_baseline_series' },
  };
}

module.exports = {
  classifyQualityOutcome,
  normalizePartitionRow,
  getDataQualityOverview,
};

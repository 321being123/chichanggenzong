// 选股数据完整性统一门控（反馈 #342 / F-01 / F-02）。
// 日/周/季度/实时筛选/缓存读取/预热/手工重算共用同一入口：按本市场目标日的分区、
// 行情覆盖、估值覆盖与停牌豁免判定是否允许生成正式结果；同时提供缺口统计与不稳定响应体。
'use strict';

const readinessService = require('../../services/stockSelectionReadiness');

/**
 * 覆盖缺口分类计数：原始股票 = 目标日生命周期准入名单；可评估 = 近 60 天有行情、能进入计算；
 * 差额为暂不可评估（按原因分开统计）。
 */
function unavailableSummaryOf(excluded) {
  const counts = { no_recent_bars: 0, never_had_market_data: 0 };
  for (const item of excluded || []) {
    if (item && item.reason === 'never_had_market_data') counts.never_had_market_data += 1;
    else counts.no_recent_bars += 1;
  }
  return counts;
}

function universeAvailabilityOf(universeLoad) {
  const evidence = (universeLoad && universeLoad.evidence) || {};
  const evaluableCount = Array.isArray(universeLoad && universeLoad.rows) ? universeLoad.rows.length : 0;
  const rosterCount = Number(evidence.memberCount != null ? evidence.memberCount : evaluableCount);
  const counts = evidence.excludedCounts || unavailableSummaryOf(evidence.excluded);
  const sample = (evidence.excluded || []).slice(0, 20).map(item => ({
    code: item && item.code ? item.code : null,
    reason: item && item.reason ? item.reason : null,
  }));
  return {
    rosterCount,
    evaluableCount,
    unavailableCount: Math.max(rosterCount - evaluableCount, 0),
    unavailableReasons: {
      no_recent_bars: Number(counts.no_recent_bars || 0),
      never_had_market_data: Number(counts.never_had_market_data || 0),
    },
    unavailableSample: sample,
  };
}

async function assessSelectionIntegrity({ market, asOfDate, periodType = 'day', now } = {}) {
  return readinessService.assessPeriodReadiness({
    market: String(market || '').toUpperCase(), periodType, asOfDate, now,
  });
}

function selectionNotReadyPayload(readiness, { market, asOfDate, periodType } = {}) {
  const evidence = (readiness && readiness.evidence) || {};
  return {
    ready: false,
    readinessStatus: 'not_ready',
    waitReason: 'selection_not_ready',
    market, asOfDate, periodType,
    missingDatasets: (readiness && readiness.missingDatasets) || [],
    missingDomains: (readiness && readiness.missingDomains) || [],
    readinessEvidence: evidence,
    nextCheckAt: readiness && readiness.nextCheckAt ? readiness.nextCheckAt : null,
  };
}

/** 实时筛选的数据不完整响应：不返回任何正常组合与候选，不写缓存；仍回传原始股票数、实有数量与真实缺失域。 */
function screenNotReadyResponse({ market, asOfDate, strategyCode, positionRatio, input = {}, readiness }) {
  const evidence = (readiness && readiness.evidence) || {};
  const coverage = evidence.coverage || null;
  const rosterCount = coverage ? Number(coverage.rosterCount || 0) : 0;
  const barCount = coverage && coverage.barCount != null ? Number(coverage.barCount) : null;
  const missingDomains = (readiness && readiness.missingDomains) || [];
  const missingDatasets = (readiness && readiness.missingDatasets) || [];
  return {
    status: 'not_ready',
    reason: 'selection_not_ready',
    readinessStatus: 'not_ready',
    missingDomains,
    missingDatasets,
    readinessEvidence: evidence,
    market, asOfDate, strategyCode, positionRatio,
    quality: {
      publishable: false, reason: 'data_integrity_incomplete',
      reasons: ['data_integrity_incomplete'].concat(missingDomains),
      universeCount: 0, rosterCount, barCount, evaluableCount: 0, unavailableCount: rosterCount,
      unavailableReasons: null, unavailableSample: [],
      missingDomains, missingDatasets,
    },
    coverage: { universeCount: 0, rosterCount, barCount, missingDomains },
    valuation: null,
    gate: { eligible: false, status: 'data_not_ready', reason: 'selection_not_ready' },
    summary: {
      universeCount: 0, passedCount: 0, selectedCount: 0, pendingCount: 0,
      rosterCount, barCount, evaluableCount: 0, unavailableCount: rosterCount,
      unavailableReasons: null, unavailableSample: [],
      missingDomains, missingDatasets,
    },
    industryIdentityCounts: [],
    portfolio: {
      members: [], selectedCount: 0, slots: null, positionRatio: null, industryLimitRatio: null,
      industryBreakdown: [], equityWeightInMarketBudget: null, cashWeightInMarketBudget: null,
      unfilledSlots: null, excludedCount: 0, skipped: [], watchlist: [], weightBasis: null,
    },
    total: 0,
    limit: input.limit === undefined ? 50 : input.limit,
    offset: input.offset === undefined ? 0 : input.offset,
    candidates: [],
    cache: { key: null, hit: false, singleFlight: false, cacheable: false, watermarkError: null },
    computedAt: new Date().toISOString(),
  };
}

function selectionIntegrityError(integrity) {
  const error = new Error('选股所需数据不完整，禁止生成或发布正式结果');
  error.status = 409;
  error.code = 'SELECTION_DATA_NOT_READY';
  error.missingDomains = (integrity && integrity.missingDomains) || [];
  error.readinessEvidence = (integrity && integrity.evidence) || {};
  return error;
}

function notReadyReadinessFromError(error) {
  return {
    missingDomains: (error && error.missingDomains) || [],
    missingDatasets: (error && error.missingDatasets) || [],
    evidence: (error && error.readinessEvidence) || {},
    nextCheckAt: null,
  };
}

function quarterlyNotReadyResponse(readiness, { market, quarter, asOfDate }) {
  return Object.assign({
    ok: true, status: 'not_ready', reason: 'selection_not_ready',
    market, quarter, quarterDate: asOfDate, periodType: 'quarter', periodKey: `Q:${quarter}`,
    runId: null, reused: false, qualityStatus: null, businessStatus: null, published: false,
    selectedCount: 0, pendingCount: 0, qualityReasons: [],
  }, selectionNotReadyPayload(readiness, { market, asOfDate, periodType: 'quarter' }));
}

/** 正式批次（非影子）的数据完整性断言：计算前、计算后、发布指针前各调用一次，不通过即抛错回滚。 */
async function assertFormalIntegrity({ guarded, market, asOfDate, periodType }) {
  if (!guarded) return;
  const integrity = await assessSelectionIntegrity({ market, asOfDate, periodType });
  if (integrity.ready !== true) throw selectionIntegrityError(integrity);
}

/** 实时筛选加载结果：数据不完整（门控或计算后复核未通过）统一返回此形状，不带 entry 也不可缓存。 */
function screenLoadBlocked({ readiness, singleFlight = false }) {
  return {
    entry: null, cacheKey: null, cacheHit: false, singleFlight,
    cacheable: false, watermarkError: null, cacheWrite: null, notReady: true, readiness,
  };
}

/** 季度：门控在计算后/发布前发现数据变化时，转成标准 not_ready 响应（不暴露为正常发布）。 */
function quarterlyNotReadyFromError(error, context) {
  return quarterlyNotReadyResponse(notReadyReadinessFromError(error), context);
}

/** 日/周：同上，转成 runPeriodic 口径的 not_ready 结果。 */
function periodicNotReadyFromError(error, { market, periodType, target, shadow, strategyCode }) {
  const blocked = notReadyReadinessFromError(error);
  return {
    ok: true, status: 'not_ready', reason: 'selection_not_ready',
    readinessStatus: 'not_ready', waitReason: 'selection_not_ready',
    market, periodType, periodKey: target.periodKey, periodStart: target.periodStart, periodEnd: target.periodEnd,
    asOfDate: target.asOfDate, shadow, runId: null, reused: false,
    qualityStatus: null, businessStatus: null, published: false, selectedCount: 0, pendingCount: 0, qualityReasons: [],
    missingDatasets: blocked.missingDatasets, missingDomains: blocked.missingDomains,
    readinessEvidence: blocked.evidence, strategyCode, datasetPublication: null,
  };
}

/** 季度：门控在计算后/发布前发现数据变化时，转成标准 not_ready 响应（不暴露为正常发布）。 */
function quarterlyNotReadyFromError(error, context) {
  return quarterlyNotReadyResponse(notReadyReadinessFromError(error), context);
}

/** 日/周：同上，转成 runPeriodic 口径的 not_ready 结果。 */
function periodicNotReadyFromError(error, { market, periodType, target, shadow, strategyCode }) {
  const blocked = notReadyReadinessFromError(error);
  return {
    ok: true, status: 'not_ready', reason: 'selection_not_ready',
    readinessStatus: 'not_ready', waitReason: 'selection_not_ready',
    market, periodType, periodKey: target.periodKey, periodStart: target.periodStart, periodEnd: target.periodEnd,
    asOfDate: target.asOfDate, shadow, runId: null, reused: false,
    qualityStatus: null, businessStatus: null, published: false, selectedCount: 0, pendingCount: 0, qualityReasons: [],
    missingDatasets: blocked.missingDatasets, missingDomains: blocked.missingDomains,
    readinessEvidence: blocked.evidence, strategyCode, datasetPublication: null,
  };
}

module.exports = {
  unavailableSummaryOf, universeAvailabilityOf, assessSelectionIntegrity,
  selectionNotReadyPayload, screenNotReadyResponse, selectionIntegrityError, quarterlyNotReadyResponse,
  assertFormalIntegrity, screenLoadBlocked, notReadyReadinessFromError,
  quarterlyNotReadyFromError, periodicNotReadyFromError,
};

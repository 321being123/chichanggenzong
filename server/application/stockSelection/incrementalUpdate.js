'use strict';

// 投资策略选股中心：受控增量重算编排（2026-12-29 F-06 拆出以保持 stockSelectionService 行预算）
// 原则：仅在明确知道受影响证券集合且同策略/估值日基座具备完整证据时才走局部重算，
// 并新鲜读取市场指数估值/门槛，完整合并 universe/evaluated/anomalyById 后全量复算 ranked/portfolio/quality/coverage；
// 格雷厄姆策略或基座缺少必要证据时自动退回完整 computeSelection。

const RULES = require('../../domain/stockSelectionRules');
const RULES_V2 = require('../../domain/stockSelectionRulesV2');
const GRAHAM_RULES = require('../../domain/stockSelectionGrahamRules');
const PORTFOLIO = require('../../domain/stockSelectionPortfolio');
const { mergeIncrementalEvaluated } = require('./realtimeCache');

function createIncrementalUpdateService({
  computeSelection,
  normalizeStrategyCode,
  industryRequiredOf,
}) {
  return async function computeIncrementalSelectionUpdate({
    market,
    asOfDate,
    strategyCode,
    changedCodes = null,
    baseComputed = null,
    positionRatio = 1,
    excludedInstrumentIds = null,
    excludedIndustryCodes = null,
    excludedIndustryKeys = null,
  } = {}, tx) {
    const codes = Array.isArray(changedCodes)
      ? Array.from(new Set(changedCodes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean)))
      : [];
    const normalizedStrategy = normalizeStrategyCode(strategyCode || (baseComputed && baseComputed.strategyCode));
    const isGraham = normalizedStrategy === GRAHAM_RULES.STRATEGY_CODE_GRAHAM;
    if (
      isGraham
      || !baseComputed
      || !Array.isArray(baseComputed.evaluated)
      || !baseComputed.anomalyById
      || typeof baseComputed.anomalyById !== 'object'
      || !codes.length
    ) {
      return {
        incremental: false,
        computed: await computeSelection({
          market,
          asOfDate,
          strategyCode: normalizedStrategy,
          positionRatio,
          excludedInstrumentIds,
          excludedIndustryCodes,
          excludedIndustryKeys,
        }, tx),
      };
    }

    const partial = await computeSelection({
      market,
      asOfDate,
      strategyCode: normalizedStrategy,
      positionRatio,
      restrictCodes: codes,
      writeUniverseArtifact: false,
      allowUniverseDrift: true,
      excludedInstrumentIds,
      excludedIndustryCodes,
      excludedIndustryKeys,
    }, tx);

    const partialEvaluated = Array.isArray(partial.evaluated) ? partial.evaluated : [];
    const baseMarketDays = baseComputed.coverage && baseComputed.coverage.pbWindow && baseComputed.coverage.pbWindow.marketDays;
    if (baseMarketDays != null) {
      for (const item of partialEvaluated) {
        if (item && item.detail && item.detail.pbWindow && item.detail.pbWindow.marketDays != null) {
          item.detail = {
            ...item.detail,
            pbWindow: { ...item.detail.pbWindow, marketDays: baseMarketDays },
          };
        }
      }
    }
    const returnedCodes = new Set(partialEvaluated.map((item) => String((item && item.code) || '').trim().toUpperCase()).filter(Boolean));
    const removedCodes = codes.filter((c) => !returnedCodes.has(c));
    const mergedEvaluated = mergeIncrementalEvaluated(baseComputed.evaluated, partialEvaluated, { removedCodes });

    // 同步合并 universe，保持 coverage 与上游字段与全量完全一致
    const baseUniverse = Array.isArray(baseComputed.universe) ? baseComputed.universe : [];
    const partialUniverse = Array.isArray(partial.universe) ? partial.universe : [];
    const updatedUniById = new Map();
    const updatedUniCodes = new Set();
    for (const row of partialUniverse) {
      if (row && row.instrument_id != null) updatedUniById.set(Number(row.instrument_id), row);
      if (row && row.code) updatedUniCodes.add(String(row.code).trim().toUpperCase());
    }
    const removedSet = new Set(removedCodes);
    const mergedUniverse = [];
    const seenUniIds = new Set();
    for (const row of baseUniverse) {
      const id = row && row.instrument_id != null ? Number(row.instrument_id) : null;
      const code = String((row && row.code) || '').trim().toUpperCase();
      if (code && removedSet.has(code)) continue;
      if (id != null && updatedUniById.has(id)) {
        mergedUniverse.push(updatedUniById.get(id));
        seenUniIds.add(id);
      } else if (code && updatedUniCodes.has(code)) {
        continue;
      } else {
        mergedUniverse.push(row);
        if (id != null) seenUniIds.add(id);
      }
    }
    for (const [id, row] of updatedUniById.entries()) {
      if (!seenUniIds.has(id)) mergedUniverse.push(row);
    }

    // 同步合并 anomalyById（移除已删除/退市代码并更新已重算证券）
    const mergedAnomalyById = { ...baseComputed.anomalyById };
    if (removedCodes.length) {
      for (const item of baseComputed.evaluated) {
        const code = String((item && item.code) || '').trim().toUpperCase();
        if (removedSet.has(code)) {
          const id = item.instrumentId !== undefined ? item.instrumentId : item.instrument_id;
          if (id != null) delete mergedAnomalyById[Number(id)];
        }
      }
    }
    if (partial.anomalyById && typeof partial.anomalyById === 'object') {
      Object.assign(mergedAnomalyById, partial.anomalyById);
    }

    // 必须采用本次新鲜读取的市场指数估值与门槛（防止指数 PB 变化仍沿用基座旧门槛）
    const params = partial.params || baseComputed.params || RULES.DEFAULT_PARAMS;
    const isV2 = normalizedStrategy === RULES_V2.STRATEGY_CODE_V2;
    const valuation = partial.valuation !== undefined ? partial.valuation : baseComputed.valuation;
    const gate = partial.gate !== undefined ? partial.gate : baseComputed.gate;
    const ranking = isV2 ? RULES_V2.rankCandidatesV2(mergedEvaluated) : RULES.rankCandidates(mergedEvaluated);
    const { ranked, profitCount, poolSize, peRankFallback } = ranking;
    const portfolio = PORTFOLIO.buildPortfolio({
      ranked,
      anomalyById: mergedAnomalyById,
      positionRatio,
      slots: params.slotsPerMarket || params.slots,
      industryLimitRatio: params.industryLimitRatio,
      params,
      excludedInstrumentIds: excludedInstrumentIds || null,
      excludedIndustryCodes: excludedIndustryCodes || null,
      excludedIndustryKeys: excludedIndustryKeys || null,
    });

    // 完整复算 quality 与 coverage（与 computeSelection 全量口径逐字段一致）
    const pending = mergedEvaluated.filter((item) => item.filterStatus === RULES.STATUS.PENDING);
    const rankBlocked = mergedEvaluated.filter((item) => item.filterStatus === RULES.STATUS.PASS && item.rankReady === false);
    const anomalyPending = ranked.filter((item) => (mergedAnomalyById[item.instrumentId] || {}).status === RULES.STATUS.PENDING);
    const pendingCount = pending.length + rankBlocked.length + anomalyPending.length;
    const riskHeld = mergedEvaluated.filter((item) => item.filterStatus === RULES.STATUS.RISK);
    const notEvaluable = mergedEvaluated.filter((item) => item.filterStatus === RULES.STATUS.NOT_APPLICABLE);
    const anomalyNotEvaluable = ranked.filter((item) => (mergedAnomalyById[item.instrumentId] || {}).status === RULES.STATUS.NOT_APPLICABLE);
    const anomalyDividendSkipped = ranked.filter((item) => {
      const anomaly = mergedAnomalyById[item.instrumentId];
      return anomaly && anomaly.dividendComparable === false;
    }).length;
    const industryMissing = ranked.filter((item) => !item.industry).length;
    const stalePrice = mergedEvaluated.filter((item) => item.rules && item.rules.R01 && item.rules.R01.status === RULES.STATUS.PASS && !(item.detail && item.detail.priceDate)).length;
    const universeCount = mergedUniverse.length || mergedEvaluated.length;
    const reasons = [];
    if (!gate || !gate.eligible) reasons.push((gate && gate.reason) || 'market_not_eligible');
    if (!universeCount) reasons.push('universe_empty');
    if (pendingCount > 0) reasons.push('pending_objects_in_ranking_pool');
    const inputBlocked = !(gate && gate.eligible) || pendingCount > 0;
    if (portfolio.members.length === 0 && inputBlocked) reasons.push('no_eligible_member');

    const quality = {
      ...(baseComputed.quality || {}),
      publishable: reasons.length === 0,
      reason: reasons[0] || null,
      reasons,
      universeCount,
      poolSize,
      pendingCount,
      anomalyPendingCount: anomalyPending.length,
      rankBlockedCount: rankBlocked.length,
      riskHeldCount: riskHeld.length,
      notEvaluableCount: notEvaluable.length,
      anomalyNotEvaluableCount: anomalyNotEvaluable.length,
      anomalyDividendSkipped,
      industryMissing,
      stalePrice,
      profitCount,
      peRankFallback,
      failures: mergedEvaluated.filter((item) => item.filterStatus === RULES.STATUS.FAIL).length,
      passed: mergedEvaluated.filter((item) => item.filterStatus === RULES.STATUS.PASS).length,
    };

    const industryRequired = mergedEvaluated.filter((item) => industryRequiredOf(item));
    const companyIdSet = new Set(mergedUniverse.map((row) => row && row.company_id).filter((id) => id !== null && id !== undefined));
    const requiredFiscalYears = Number(params.requiredFiscalYears || RULES.DEFAULT_PARAMS.requiredFiscalYears);
    const coverage = {
      ...(baseComputed.coverage || {}),
      universeCount,
      withValuation: mergedUniverse.length
        ? mergedUniverse.filter((row) => row.pb !== null && row.pb !== undefined).length
        : (baseComputed.coverage && baseComputed.coverage.withValuation),
      withPrice: mergedUniverse.length
        ? mergedUniverse.filter((row) => row.price !== null && row.price !== undefined).length
        : (baseComputed.coverage && baseComputed.coverage.withPrice),
      withEquity: mergedEvaluated.filter((item) => item.equityCny !== null).length,
      withIndustry: mergedEvaluated.filter((item) => !!item.industry).length,
      industryRequiredCount: industryRequired.length,
      withIndustryRequired: industryRequired.filter((item) => !!item.industry).length,
      withAnnualHistory: mergedEvaluated.filter((item) => {
        const years = item && item.detail && item.detail.annual && Array.isArray(item.detail.annual.years)
          ? item.detail.annual.years
          : null;
        return years ? years.length >= requiredFiscalYears : false;
      }).length,
      companies: mergedUniverse.length ? companyIdSet.size : (baseComputed.coverage && baseComputed.coverage.companies),
      pbWindow: (baseComputed.coverage && baseComputed.coverage.pbWindow) || (partial.coverage && partial.coverage.pbWindow),
    };

    return {
      incremental: true,
      changedCount: codes.length,
      removedCount: removedCodes.length,
      computed: {
        ...baseComputed,
        valuation,
        gate,
        params,
        universe: mergedUniverse,
        evaluated: mergedEvaluated,
        ranked,
        anomalyById: mergedAnomalyById,
        portfolio,
        quality,
        coverage,
      },
    };
  };
}

module.exports = {
  createIncrementalUpdateService,
};

// 港股单股刷新：复用现役采集链路补缺口，逐域审计 + 持久化续跑 + 只读重算快照。
// 不发布整个 HK 市场财务/行情分区；单股只保留自身 scope 证据；失败域下次只续这些域。
'use strict';

const { datasetScope, getDatasetCursors, markDatasetSuccess } = require('./datasetCursors');
const { readHkCoverage } = require('../repositories/hkSecurityAnalysisRepository');
const { getMarketState, shanghaiDateTime } = require('./marketState');
const contract = require('../domain/securityAnalysisContract');

// 必需域决定「核心可用性」；官方未提供的域标客观不可得，不算失败也不伪装完成。
const REQUIRED_DOMAINS = Object.freeze(['master', 'bars', 'valuation', 'reports', 'snapshot']);
const OPTIONAL_DOMAINS = Object.freeze(['dividends', 'announcements']);
const NOT_APPLICABLE_DOMAINS = Object.freeze([]);
const ALL_DOMAINS = Object.freeze([...REQUIRED_DOMAINS, ...OPTIONAL_DOMAINS]);
const FULL_HISTORY_FLOOR = '1990-01-01';

function resolveHistoryStartDate(coverage) {
  const raw = coverage && coverage.listDate ? String(coverage.listDate).slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  return raw < FULL_HISTORY_FLOOR ? FULL_HISTORY_FLOOR : raw;
}

function isAdjustmentTailStale(coverage) {
  if (!coverage) return true;
  if (!coverage.barsDate) return false;
  if (!coverage.adjustmentsDate) return Number(coverage.adjustments || 0) === 0;
  return String(coverage.adjustmentsDate).slice(0, 10) < String(coverage.barsDate).slice(0, 10);
}

function needsEarlierFullHistory(coverage, historyStartDate, fullHistoryDone) {
  if (fullHistoryDone || !historyStartDate) return false;
  // 若本地最早财报、日线、估值或复权因子仍滞后于上市日，说明仍处于选股窗口或部分域未补齐，需向下补齐至上市日（#212/#213/#216）。
  const marketThreshold = shiftIsoDate(historyStartDate, 45);
  const reportThreshold = shiftIsoDate(historyStartDate, 370);
  if (!marketThreshold || !reportThreshold) return false;
  const reportsTooLate = !coverage.reportsMinDate || String(coverage.reportsMinDate).slice(0, 10) > reportThreshold;
  const barsTooLate = !coverage.barsMinDate || String(coverage.barsMinDate).slice(0, 10) > marketThreshold;
  const valuationTooLate = !coverage.valuationMinDate || String(coverage.valuationMinDate).slice(0, 10) > marketThreshold;
  const adjustmentsTooLate = !coverage.adjustmentsMinDate || String(coverage.adjustmentsMinDate).slice(0, 10) > marketThreshold;
  return reportsTooLate || barsTooLate || valuationTooLate || adjustmentsTooLate;
}

function coverageOf(domain, coverage) {
  switch (domain) {
    case 'master': return coverage.master;
    case 'bars': return coverage.bars > 0;
    case 'valuation': return coverage.valuations > 0;
    case 'reports': return coverage.reports > 0;
    case 'dividends': return coverage.dividends > 0;
    case 'announcements': return false; // 港股公告统一采集层尚未覆盖，明确登记能力边界
    case 'snapshot': return coverage.snapshots > 0;
    default: return false;
  }
}

function cursorSucceeded(cursor, targetDate) {
  if (!cursor || cursor.last_error) return false;
  if (!targetDate) return Boolean(cursor.last_success_date);
  return String(cursor.last_success_date || '').slice(0, 10) >= String(targetDate).slice(0, 10);
}

async function collectMissingDomains({ tsCode, asOfDate, missing, inputs, coverage, historyStartDate = null, fullHistoryDone = false }) {
  // 复用现役港股补数入口（已准入来源 + 统一 Guard + 标准层落库），不新建采集器。
  // 只按单只证券调用，不启动整个选股补数流程；helper 的 ok 不等于分析完整，下面仍按本地覆盖复查。
  const syncInputs = inputs || require('./stockSelectionInputsSync');
  const attempts = [];
  const needFullHistory = needsEarlierFullHistory(coverage, historyStartDate, fullHistoryDone);
  // 个股分析页需要完整历史股价与复权因子（反馈 #115/#117/#118/#212/#213）：
  // 缺复权因子、历史日线不足 500 交易日、复权尾部滞后于最新日线或尚未覆盖上市日起全历史时，触发补齐。
  const needsAdjustment = !coverage || Number(coverage.adjustments || 0) === 0 || Number(coverage.bars || 0) < 500
    || isAdjustmentTailStale(coverage) || needFullHistory;
  const needsMarket = needsAdjustment || missing.some(domain => domain === 'bars' || domain === 'valuation');
  const needsFacts = needFullHistory || missing.some(domain => domain === 'reports' || domain === 'dividends');
  if (needsMarket) {
    try {
      const marketGap = { code: tsCode, historyYears: 11, includeAdjustments: true };
      if (historyStartDate && needFullHistory) marketGap.historyStartDate = historyStartDate;
      attempts.push({ domain: 'hk_market', result: await syncInputs.collectHkMarketData(
        marketGap, asOfDate,
      ) });
    } catch (error) { attempts.push({ domain: 'hk_market', error: error.message }); }
  }
  if (needsFacts) {
    try {
      const factGap = { code: tsCode, profile: 'full' };
      if (historyStartDate && needFullHistory) factGap.historyStartDate = historyStartDate;
      attempts.push({ domain: 'hk_facts', result: await syncInputs.collectOne(factGap, asOfDate) });
    } catch (error) { attempts.push({ domain: 'hk_facts', error: error.message }); }
  }
  return attempts;
}

function attemptFailuresByDomain(attempts) {
  const failures = new Map();
  for (const attempt of attempts || []) {
    if (attempt.domain === 'hk_market') {
      if (attempt.error || !attempt.result || attempt.result.ok === false) {
        const reason = attempt.error || (attempt.result && attempt.result.reason) || 'hk_market_collection_failed';
        failures.set('bars', reason);
        failures.set('valuation', reason);
      } else {
        const requestedBars = !attempt.result.coverageSegments || (attempt.result.coverageSegments.bars || []).length > 0;
        const requestedVals = !attempt.result.coverageSegments || (attempt.result.coverageSegments.valuation || []).length > 0;
        if (requestedBars && !(Number(attempt.result.bars) > 0)) failures.set('bars', 'bars_not_written');
        if (attempt.result.partial || (requestedVals && !(Number(attempt.result.valuations) > 0))) {
          failures.set('valuation', attempt.result.partial ? 'valuations_partial' : 'valuations_not_written');
        }
      }
    } else if (attempt.domain === 'hk_facts') {
      if (attempt.error || !attempt.result || attempt.result.ok === false) {
        const reason = attempt.error || (attempt.result && attempt.result.reason) || 'hk_facts_collection_failed';
        failures.set('reports', reason);
        failures.set('dividends', reason);
      } else {
        if (attempt.result.financials !== true) failures.set('reports', 'financials_not_collected');
        if (attempt.result.dividends !== true) failures.set('dividends', 'dividends_not_collected');
      }
    }
  }
  return failures;
}

function shiftIsoDate(dateStr, deltaDays) {
  const ms = Date.parse(`${String(dateStr).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + deltaDays * 86400000).toISOString().slice(0, 10);
}

async function resolveExpectedHkMarketDate({ targetDate, time, marketStateFn }) {
  const queryState = marketStateFn || getMarketState;
  try {
    const live = await queryState({ market: 'HK', businessDate: targetDate, time: time || '23:59' });
    if (!live || live.status === 'unknown') return null;
    if (live.status === 'open' && live.isAfterMarketClose === true) return targetDate;
    for (let offset = 1; offset <= 15; offset++) {
      const candidate = shiftIsoDate(targetDate, -offset);
      if (!candidate) break;
      const state = await queryState({ market: 'HK', businessDate: candidate, time: '23:59' });
      if (!state || state.status === 'unknown') return null;
      if (state.status === 'open') return candidate;
    }
  } catch (_) {
    return null;
  }
  return null;
}

function isMarketDateFresh(actualDate, targetDate, expectedMarketDate) {
  if (!actualDate || !targetDate) return false;
  const actual = String(actualDate).slice(0, 10);
  if (expectedMarketDate) return actual >= String(expectedMarketDate).slice(0, 10);
  const actualMs = Date.parse(`${actual}T00:00:00Z`);
  const targetMs = Date.parse(`${String(targetDate).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(actualMs) || !Number.isFinite(targetMs)) return false;
  return ((targetMs - actualMs) / 86400000) <= 3;
}

function isDomainFresh(domain, coverage, expectedMarketDate, targetDate) {
  if (domain === 'bars') return isMarketDateFresh(coverage.barsDate, targetDate, expectedMarketDate);
  if (domain === 'valuation') return isMarketDateFresh(coverage.valuationDate, targetDate, expectedMarketDate);
  return true;
}

/**
 * 单股刷新结果始终带阶段结果、剩余进度、有效数据日与快照版本。
 * 成功域按目标日推进水位；失败/空结果不推进，下次只续这些域。
 */
async function runHkSingleStockRefresh(options = {}) {
  const tsCode = String(options.tsCode || '').toUpperCase();
  if (!contract.HK_CODE_RE.test(tsCode)) throw new Error('港股刷新必须指定完整标准代码');
  const nowInfo = shanghaiDateTime(options.now);
  const targetDate = String(options.targetDate || options.asOfDate || nowInfo.businessDate).slice(0, 10);
  const checkTime = options.time || (targetDate === nowInfo.businessDate ? nowInfo.time : '23:59');
  const deps = options.deps || {};
  const cursorsApi = deps.cursors || { getDatasetCursors, markDatasetSuccess };
  const readCoverage = deps.readHkCoverage || readHkCoverage;
  const hkService = deps.hkSecurityAnalysis || null;
  const expectedMarketDate = options.expectedMarketDate !== undefined
    ? options.expectedMarketDate
    : await resolveExpectedHkMarketDate({ targetDate, time: checkTime, marketStateFn: deps.getMarketState });
  const scope = datasetScope('hk_stock_analysis', tsCode);
  const cursors = await cursorsApi.getDatasetCursors(scope, [...ALL_DOMAINS, 'full_history']);
  let coverage = await readCoverage(tsCode);
  const historyStartDate = options.historyStartDate || resolveHistoryStartDate(coverage);
  const fullHistoryDone = options.fullHistory === true ? false : cursorSucceeded(cursors.get('full_history'));

  const isCursorFresh = (domain) => cursorSucceeded(cursors.get(domain), targetDate)
    && isDomainFresh(domain, coverage, expectedMarketDate, targetDate);

  const pending = ALL_DOMAINS.filter(domain => !isCursorFresh(domain));
  const attempts = await collectMissingDomains({
    tsCode, asOfDate: targetDate,
    missing: pending.filter(domain => ['bars', 'valuation', 'reports', 'dividends'].includes(domain)),
    inputs: deps.inputs,
    coverage,
    historyStartDate,
    fullHistoryDone,
  });
  const attemptFailures = attemptFailuresByDomain(attempts);
  // 采集后重查本地事实：接口成功但没落库不算覆盖。
  coverage = await readCoverage(tsCode);
  const marketResult = attempts.find(a => a.domain === 'hk_market')?.result;
  const segments = marketResult?.coverageSegments?.valuation;
  const prefix = segments?.length === 1 ? segments[0] : null;
  // 仅豁免已完整查询的上市日至首笔估值前一天。保留真实起点，不补造早年估值。
  const emptyValuationThrough = historyStartDate && !fullHistoryDone && marketResult?.ok === true
    && marketResult.valuationBatchesEmpty === true && marketResult.partial === false
    && attemptFailures.get('valuation') === 'valuations_not_written'
    && prefix?.startDate === historyStartDate && prefix.endDate >= historyStartDate
    && shiftIsoDate(prefix.endDate, 1) === coverage.valuationMinDate
    && coverage.valuations > 0 && isDomainFresh('valuation', coverage, expectedMarketDate, targetDate)
    ? prefix.endDate : null;
  if (emptyValuationThrough) attemptFailures.delete('valuation');
  if (historyStartDate && !fullHistoryDone && !attemptFailures.has('bars') && !attemptFailures.has('valuation') && !attemptFailures.has('reports')) {
    await cursorsApi.markDatasetSuccess(scope, 'full_history', {
      lastSuccessDate: targetDate,
      cursorPayload: {
        historyStartDate,
        barsMinDate: coverage.barsMinDate || null,
        valuationMinDate: coverage.valuationMinDate || null,
        ...(emptyValuationThrough ? { emptyValuationThrough } : {}),
        reportsMinDate: coverage.reportsMinDate || null,
      },
    });
  }

  const marketAttempt = attempts.find(item => item.domain === 'hk_market');
  const rawFactsAttempt = attempts.find(item => item.domain === 'hk_facts');
  const factsAttempt = rawFactsAttempt && rawFactsAttempt.result && rawFactsAttempt.result.dividendCoverage ? rawFactsAttempt : null;
  const collectedDividendCoverage = factsAttempt ? factsAttempt.result.dividendCoverage : null;
  if (collectedDividendCoverage && collectedDividendCoverage.complete === true) {
    await cursorsApi.markDatasetSuccess(datasetScope('hk', tsCode), 'dividends', {
      lastSuccessDate: targetDate,
      cursorPayload: collectedDividendCoverage,
    });
  }

  const stageResults = [];
  const remaining = [];
  for (const domain of ALL_DOMAINS) {
    if (isCursorFresh(domain)) {
      stageResults.push({ domain, status: 'skipped_already_succeeded', targetDate });
      continue;
    }
    const domainError = (domain === 'bars' || domain === 'valuation')
      ? (marketAttempt && marketAttempt.error)
      : ((domain === 'reports' || domain === 'dividends') ? (rawFactsAttempt && rawFactsAttempt.error) : null);
    if (attemptFailures.has(domain)) {
      // 上游采集失败或未落库时禁止推进目标日游标，否则同日再刷会跳过采集。
      const reason = attemptFailures.get(domain);
      remaining.push({ domain, status: 'pending', reason, required: REQUIRED_DOMAINS.includes(domain) });
      stageResults.push({ domain, status: 'failed', targetDate, reason });
      continue;
    }
    if (!isDomainFresh(domain, coverage, expectedMarketDate, targetDate)) {
      // 上游只吐出旧日期数据时库内覆盖日期仍滞后于应有港股交易日，不得推进目标日游标。
      const reason = 'stale_market_date';
      remaining.push({ domain, status: 'pending', reason, required: true });
      stageResults.push({ domain, status: 'failed', targetDate, reason });
      continue;
    }
    const covered = !domainError && (
      coverageOf(domain, coverage)
      || (domain === 'dividends' && Boolean(collectedDividendCoverage && collectedDividendCoverage.complete === true))
    );
    if (covered) {
      await cursorsApi.markDatasetSuccess(scope, domain, {
        lastSuccessDate: targetDate,
        ...(domain === 'dividends' && collectedDividendCoverage ? { cursorPayload: collectedDividendCoverage } : {}),
      });
      stageResults.push({ domain, status: 'succeeded', targetDate, source: 'local_coverage' });
    } else if (!domainError && OPTIONAL_DOMAINS.includes(domain)) {
      remaining.push({ domain, status: 'source_unavailable', reason: domain === 'announcements'
        ? '港股公告统一采集层尚未覆盖该市场' : '暂无已实施的现金分红记录', required: false });
      stageResults.push({ domain, status: 'blocked_optional', targetDate });
    } else {
      remaining.push({ domain, status: 'pending', reason: domainError || '本地覆盖缺失或来源未提供', required: !OPTIONAL_DOMAINS.includes(domain) });
      stageResults.push({ domain, status: 'failed', targetDate });
    }
  }
  const adjCovered = Number(coverage.adjustments || 0) > 0 && !isAdjustmentTailStale(coverage);
  stageResults.push({
    domain: 'adjustment',
    status: adjCovered ? 'succeeded' : 'pending',
    targetDate,
    reason: adjCovered
      ? `已有理杏仁比例前复权因子（${coverage.adjustments} 日，最新 ${coverage.adjustmentsDate || '--'}）`
      : (Number(coverage.adjustments || 0) > 0
        ? `复权因子尾部滞后（最新 ${coverage.adjustmentsDate || '--'} < 日线 ${coverage.barsDate || '--'}）`
        : '尚无理杏仁比例前复权因子，股价暂按未复权展示'),
  });

  // 快照：核心域齐备才只读重算；失败保留上次完整快照，不登记整股同步成功。
  let analysisVersion = null, snapshotStatus = 'retained_previous';
  const blocking = remaining.filter(item => item.required).map(item => item.domain);
  if (!blocking.includes('snapshot') || coverage.reports > 0) {
    try {
      const hk = hkService || require('./hkSecurityAnalysis');
      const analysis = await hk.refreshHkAnalysis(tsCode, {
        reason: 'manual-hk-single-stock', isoToday: targetDate,
        financial: options.financial === true,
      });
      analysisVersion = analysis && analysis.display ? analysis.display.analysis_version : null;
      snapshotStatus = 'rebuilt_read_only';
    } catch (error) {
      remaining.push({ domain: 'snapshot', status: 'pending', reason: error.message, required: true });
      snapshotStatus = 'retained_previous';
    }
  }
  const requiredMissing = remaining.filter(item => item.required).map(item => item.domain);
  const stageComplete = requiredMissing.length === 0;
  const requiredAttemptFailed = REQUIRED_DOMAINS.some(domain => attemptFailures.has(domain));
  const effectiveDataDate = coverage.valuationDate || coverage.barsDate || null;
  const scopeEvidence = contract.datasetScopeOf({ market: 'HK', targetDate, targetCodes: [tsCode] });

  return {
    ok: !requiredAttemptFailed,
    ...(attemptFailures.get('reports') === 'financials_not_collected'
      ? { error: `${tsCode} 财报未取得，本次保留历史数据，请核对财报接口及分批字段` }
      : {}),
    status: stageComplete ? 'succeeded' : (requiredAttemptFailed ? 'failed' : 'partial'),
    stageComplete,
    mode: 'stock_analysis',
    market: 'HK',
    tsCode,
    codes: [tsCode],
    targetFields: [],
    publishDatasets: false,
    publishDatasetCodes: [],
    stageResults,
    remaining,
    remainingCount: remaining.length,
    nextRunAt: stageComplete ? null : `${targetDate}T00:00:00+08:00`,
    effectiveDataDate,
    analysisVersion,
    snapshotStatus,
    attempts,
    scopeEvidence,
    // 单股完成不代表市场全集分区已发布，A 股分区也不能抵消 HK 缺口。
    datasetPublication: { market: 'HK', scope: scopeEvidence.scope, published: false, reason: 'single_stock_only' },
  };
}

module.exports = {
  runHkSingleStockRefresh,
  REQUIRED_DOMAINS,
  OPTIONAL_DOMAINS,
  coverageOf,
  cursorSucceeded,
  attemptFailuresByDomain,
};

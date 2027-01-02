// 投资策略选股中心：用例编排主入口（2026-12-28 Items 10 & 11 拆分领域与子用例并接入统一缓存与水位围栏）。
// 本文件只读库内已落库事实，页面与接口不得在这里触发外部采集。
'use strict';

const crypto = require('crypto');
const RULES = require('../domain/stockSelectionRules');
const { loadFinancialSourceGaps, sourceGapYearsOf, loadPbGapDays, pbGapFullyRegistered } = require('../domain/financialSourceGaps');
const RULES_V2 = require('../domain/stockSelectionRulesV2');
const GRAHAM_RULES = require('../domain/stockSelectionGrahamRules');
const PORTFOLIO = require('../domain/stockSelectionPortfolio');
const PERIODS = require('./stockSelectionPeriods');
const readinessService = require('./stockSelectionReadiness');
const repo = require('../repositories/stockSelectionRepository');
const { withTransaction, createReadOnlyTimeoutExecutor, normalizeQueryConcurrency } = require('../db/transaction');
const CoreDate = require('../../public/shared/core-date.js');
const requestTiming = require('./requestTiming');
const { runWithWatermarkFence } = require('../application/stockSelection/watermarkFence');
const facts = require('../domain/stockSelectionFacts');
const cacheMod = require('../application/stockSelection/realtimeCache');
const { unavailableSummaryOf, universeAvailabilityOf, assessSelectionIntegrity, screenNotReadyResponse, quarterlyNotReadyResponse, assertFormalIntegrity, screenLoadBlocked, quarterlyNotReadyFromError, periodicNotReadyFromError, readSelectionInputVersion, readScreenDateToken, inputChangedReadiness, validateSelectionInputVersion, portfolioSummaryOf } = require('../application/stockSelection/integrityGate');
const { createSimulationAndSettingsService } = require('../application/stockSelection/simulationAndSettingsService');
const { createInputAuditService } = require('../application/stockSelection/inputAuditService');

const {
  STRATEGY_VERSION, STRATEGY_CODES, DEFAULT_STRATEGY_CODE, MARKET_LABEL, PERIOD_TYPE_OF_KIND, CLOSE_CUTOFF,
  pad2, quarterOf, quarterEndDate, shiftYears, shiftMonths, knowledgeCutoffFor, hashOf, stableHashOf,
  normalizeMarket, normalizeStrategyCode, sanitizeV2Overrides, buildAnnualYears,
  normalizePeriodType, shiftYearsText, computeTtmFromReports, annualFactsOf, listingYearOf, buildRuleFacts,
  decimalRatio, applyEquityPbFallback,
} = facts;

async function runBatched(tasks, tx, options = {}) {
  if (tx && !tx.isParallelReadPool) {
    const results = [];
    for (const task of tasks) results.push(await task());
    return results;
  }
  if (tx && tx.isParallelReadPool) {
    const limit = normalizeQueryConcurrency(options.concurrency, 4);
    const results = new Array(tasks.length);
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor;
        cursor += 1;
        if (idx >= tasks.length) return;
        results[idx] = await tasks[idx]();
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    return results;
  }
  return Promise.all(tasks.map(task => task()));
}

async function resolveQuarterTarget({ market, quarter }, tx) {
  const end = quarterEndDate(quarter);
  if (!end) {
    const error = new Error('季度参数不合法');
    error.status = 400;
    throw error;
  }
  const start = shiftMonths(end, 1);
  const calendar = await repo.loadCalendar({ market, fromDate: start, toDate: end }, tx);
  if (!calendar.length) return { asOfDate: null, reason: 'calendar_unavailable', quarterEnd: end };
  const asOfDate = calendar[calendar.length - 1];
  if (asOfDate !== end) {
    const sameMonth = calendar.filter(day => day.slice(0, 7) === end.slice(0, 7));
    if (!sameMonth.length) return { asOfDate: null, reason: 'calendar_incomplete', quarterEnd: end };
    return { asOfDate: sameMonth[sameMonth.length - 1], quarterEnd: end };
  }
  return { asOfDate, quarterEnd: end };
}

const {
  SCREEN_PARTITION_DATASETS, realtimeSelectionEnabled, legacySelectionSlotsEnabled,
  screenStatementTimeoutMs, screenMaxConcurrent, screenWaitMs, screenQueryConcurrency,
  screenLocalWorkMem, screenFunnelEnabled, screenFunnelMinUniverse, screenIncrementalEnabled, screenCacheTtlMs,
  screenCacheMaxKeys, screenPrewarmEnabled, screenPrewarmIntervalMs,
  screenComputeState, screenDisabledError, acquireScreenComputeSlot, releaseScreenComputeSlot,
  screenCache, screenInflight, pruneScreenCache, readScreenCache, writeScreenCache,
  readSelectionBaseCache, writeSelectionBaseCache,
  clearUnifiedScreenCache, mergeIncrementalEvaluated,
} = cacheMod;

/**
 * 计算一次选股（不写库）。返回候选、排名、组合、覆盖与质量裁决。
 */
/**
 * 股票池 + 不可变 artifact（方案 27.11 / DEV-02）：
 * - 首次计算某目标日时固化证券集合与内容哈希（当天记 real_time_observation，历史记 pit_research_replay）；
 * - 已有 artifact 时以它为准：集合一致直接复用；集合漂移时保留旧集合并把差异写进质量原因，
 *   绝不用今天的主档替换已经固化的历史名单，也不把重建说成"当时真实可见"；
 * - 固化成员在新主档里完全找不到（或取不到任何行）时返回 universe_not_recoverable，回测据此判不可还原。
 */
async function loadUniverseWithArtifact({ market, asOfDate, knowledgeCutoff, writeArtifact = true, restrictCodes = null, queryConcurrency = undefined }, tx) {
  // 续批定点复核（B1-1）：只重读本批对象，不读/不写当日 artifact。
  // artifact 是"全市场冻结名单"的证据，用 20 只子集读写它会把名单偷换成子集。
  if (Array.isArray(restrictCodes) && restrictCodes.length) {
    const rows = await repo.loadUniverse({ market, asOfDate, availableBefore: knowledgeCutoff, codes: restrictCodes }, tx);
    return {
      rows,
      artifact: null,
      drift: null,
      evidence: {
        restricted: true,
        memberCount: rows.length,
        poolDefinition: 'restricted_reaudit',
        requestedCodes: restrictCodes.length,
      },
    };
  }
  // C0：先定"名单"（生命周期 + 市场/交易所准入，不含行情），再单独判断"能不能交易"。
  // 不能因为今天没行情就把证券从历史名单里抹掉，也不能用今天有行情的子集冒充目标池。
  // 三条只读查询彼此独立：在受控并行只读执行器下并发执行，单连接事务内由 runBatched 自动退化串行。
  const [roster, live, saved] = await runBatched([
    () => repo.loadUniverseRoster({ market, asOfDate }, tx),
    () => repo.loadUniverse({ market, asOfDate, availableBefore: knowledgeCutoff }, tx),
    () => repo.findUniverseArtifact({ market, targetDate: asOfDate }, tx),
  ], tx, { concurrency: queryConcurrency });
  const rosterIds = roster.map(row => Number(row.instrument_id)).sort((a, b) => a - b);
  const rosterHash = hashOf(rosterIds);
  const roleOfRoster = new Map(roster.map(row => [Number(row.instrument_id), row]));
  const excluded = roster
    .filter(row => row.has_recent_bars !== true)
    .map(row => ({
      instrumentId: Number(row.instrument_id),
      code: row.code,
      reason: row.has_any_data === true ? 'no_recent_bars_60d' : 'never_had_market_data',
    }));
  const today = CoreDate.todayInZone('Asia/Shanghai');
  const replayType = asOfDate === today ? 'real_time_observation' : 'pit_research_replay';

  if (!saved) {
    if (rosterIds.length && writeArtifact) {
      await repo.insertUniverseArtifact({
        market,
        targetDate: asOfDate,
        contentHash: rosterHash,
        instrumentIds: rosterIds,
        members: roster.map(row => ({
          instrumentId: Number(row.instrument_id),
          code: row.code,
          listDate: row.list_date || null,
          delistDate: row.delist_date || null,
          exchange: row.exchange_code || null,
          tradableAtTargetDate: row.has_recent_bars === true,
        })),
        excluded,
        knowledgeCutoff,
        sourceVersions: { universe: rosterHash, poolDefinition: 'lifecycle_admitted' },
        basis: {
          poolDefinition: 'lifecycle_admitted',
          filters: ['asset_class_stock', 'market', 'exchange', 'list_date<=T', 'delist_date>T'],
          rosterCount: rosterIds.length,
          tradableCount: live.length,
          excludedCount: excluded.length,
        },
        replayType,
      }, tx);
    }
    return {
      rows: live,
      artifact: null,
      drift: null,
      evidence: {
        contentHash: rosterHash,
        memberCount: rosterIds.length,
        tradableCount: live.length,
        excludedCount: excluded.length,
        poolDefinition: 'lifecycle_admitted',
        replayType,
        created: true,
        excluded: excluded.slice(0, 200),
        excludedCounts: unavailableSummaryOf(excluded),
      },
    };
  }

  // 已有 artifact：在池判定以名单为准，行情只影响"可交易子集"，不再触发池漂移。
  const savedIds = (saved.instrument_ids || []).map(Number).sort((a, b) => a - b);
  const savedSet = new Set(savedIds);
  const rosterSet = new Set(rosterIds);
  const missing = savedIds.filter(id => !rosterSet.has(id));
  const added = rosterIds.filter(id => !savedSet.has(id));
  const rows = live.filter(row => savedSet.has(Number(row.instrument_id)));
  const drift = missing.length || added.length ? { missing, added, rosterHash } : null;
  const evidence = {
    artifactId: Number(saved.artifact_id),
    contentHash: saved.content_hash,
    memberCount: savedIds.length,
    tradableCount: rows.length,
    excludedCount: excluded.length,
    poolDefinition: (saved.basis && saved.basis.poolDefinition) || 'lifecycle_admitted',
    replayType: saved.replay_type,
    knowledgeCutoff: saved.knowledge_cutoff || null,
    created: false,
    drift,
    excluded: excluded.slice(0, 200),
    excludedCounts: unavailableSummaryOf(excluded),
  };
  // 名单成员是否"还在主档"才是不可恢复的判据：
  // 全部成员都查不到（主档重建、证券合并/删除）才是历史池不可还原；
  // 成员都在、只是目标日取不到可评估行（行情未覆盖、知识截止早于行情）属正常空池，
  // 必须交给上层按 universe_empty 处理。
  // 旧写法只看 rows.length，导致首次算空池并固化 artifact 之后，同一天再算或回测
  // 会被判成"数据坏了"（2026-11-07 生产版本发布时实测到）。
  if (!rows.length && savedIds.length && missing.length === savedIds.length) {
    return {
      rows: [],
      artifact: saved,
      drift,
      evidence: Object.assign(evidence, { reason: 'universe_not_recoverable' }),
    };
  }
  // 名单内、但目标日不可交易（无近期行情）的数量单独计数，供质量裁决区分"空仓"与"缺数据"。
  const untradableInRoster = rosterIds.filter(id => {
    const row = roleOfRoster.get(id);
    return row && row.has_recent_bars !== true;
  }).length;
  evidence.untradableInRoster = untradableInRoster;
  return { rows, artifact: saved, drift, evidence };
}

/**
 * 名单漂移是否阻断本次计算（方案 27.11 的发布边界）：
 * 固化名单与新主档不一致时仍使用固化集合，差异只作证据，不静默换池；
 * 只有生产/预览发布路径显式放行，才不把新股/退市这类正常生命周期变化当质量阻断。
 * 回测与 G0 审计默认严格阻断，避免用今天的主档篡改历史池。
 */
function shouldBlockUniverseDrift(drift, allowUniverseDrift) {
  return Boolean(drift) && allowUniverseDrift !== true;
}

async function computeGrahamSelection(input, { market, asOfDate, strategyCode, positionRatio, valuation, knowledgeCutoff, universeLoad }, tx) {
  const params = Object.assign({}, GRAHAM_RULES.GRAHAM_PARAMS, input.internalParams || {});
  const gate = RULES_V2.evaluateMarketGateV2(valuation);
  const universe = universeLoad.rows;
  const companyIds = Array.from(new Set(universe.map(row => row.company_id).filter(id => id !== null && id !== undefined)));
  // PB 空值回退只作用于源站 PB 为空的标的；已有源站 PB 的发行人无需在格雷厄姆路径额外扫净资产表。
  const missingPbCompanyIds = Array.from(new Set(universe
    .filter(row => (row.pb === null || row.pb === undefined) && row.company_id !== null && row.company_id !== undefined)
    .map(row => row.company_id)));
  const [balances, industries, equityFacts] = await runBatched([
    () => repo.loadGrahamBalanceFacts({ companyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx),
    () => repo.loadIndustries({ companyIds, market, asOfDate }, tx),
    // B4-1B：格雷厄姆也走 loadUniverse，PB 空值回退同样复用批量净资产事实，
    // 保证 currentPb 等展示口径与投资要义路径一致、不因移除 LATERAL 而回归为 NULL。
    () => (missingPbCompanyIds.length
      ? repo.loadEquityFacts({ companyIds: missingPbCompanyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx)
      : Promise.resolve(new Map())),
  ], tx, { concurrency: input.queryConcurrency });
  applyEquityPbFallback(universe, equityFacts);

  const targetCurrency = market === 'HK' ? 'HKD' : 'CNY';
  const fxPairs = [];
  for (const row of universe) {
    const bal = row.company_id ? balances.get(String(row.company_id)) : null;
    const valCcy = String(row.valuation_currency || targetCurrency).toUpperCase();
    const balCcy = bal && bal.currency ? String(bal.currency).toUpperCase() : null;
    if (bal && balCcy && balCcy !== valCcy) {
      fxPairs.push({ currency: balCcy, date: asOfDate });
    }
  }
  const fxRates = await repo.loadFxRatesToCurrency({ pairs: fxPairs, targetCurrency }, tx);

  const evaluated = universe.map(row => {
    const companyKey = row.company_id !== null && row.company_id !== undefined ? String(row.company_id) : null;
    const bal = companyKey ? balances.get(companyKey) || null : null;
    const industry = companyKey ? industries.get(companyKey) || null : null;
    const valCcy = String(row.valuation_currency || targetCurrency).toUpperCase();
    const balCcy = bal && bal.currency ? String(bal.currency).toUpperCase() : null;
    const fx = (balCcy && balCcy !== valCcy) ? fxRates.get(`${balCcy}|${asOfDate}`) || null : null;

    const evalResult = GRAHAM_RULES.evaluateGrahamCandidate({
      market,
      asOfDate,
      tsCode: row.code,
      listDate: row.list_date,
      delistDate: row.delist_date,
      riskWarning: row.risk_warning,
      suspendType: row.suspend_type,
      fsTableType: bal ? bal.fsTableType : null,
      hasBalanceReport: Boolean(bal && bal.reportId),
      reportId: bal ? bal.reportId : null,
      periodEnd: bal ? bal.periodEnd : null,
      currentAssets: bal && !bal.currencyUnverified ? bal.currentAssets : null,
      totalLiabilities: bal && !bal.currencyUnverified ? bal.totalLiabilities : null,
      currentLiabilities: bal && !bal.currencyUnverified ? bal.currentLiabilities : null,
      balanceCurrency: balCcy,
      valuationCurrency: valCcy,
      totalMarketCap: row.total_market_cap,
      fxRate: fx ? fx.rate : null,
      fxDate: fx ? fx.date : null,
    });

    return {
      instrumentId: Number(row.instrument_id),
      companyId: row.company_id ? Number(row.company_id) : null,
      code: row.code,
      name: row.name,
      industry,
      currentPb: row.pb === null || row.pb === undefined ? null : Number(row.pb),
      historicalPbMax: null,
      historicalPbMin: null,
      currentPe: row.pe_ttm === null || row.pe_ttm === undefined ? null : Number(row.pe_ttm),
      profitStatus: 'unknown',
      dividendYield: row.dividend_yield_ttm === null || row.dividend_yield_ttm === undefined ? null : Number(row.dividend_yield_ttm),
      equityAmount: null,
      equityCurrency: balCcy,
      equityCny: null,
      fxRate: fx ? fx.rate : null,
      fxDate: fx ? fx.date : null,
      filterStatus: evalResult.status,
      dataQualityStatus: evalResult.status === RULES.STATUS.PENDING ? 'pending' : (evalResult.status === RULES.STATUS.NOT_APPLICABLE ? 'not_applicable' : 'complete'),
      exclusionReasons: evalResult.status === RULES.STATUS.PASS ? [] : [evalResult.reason],
      rules: { G01: evalResult.g01 },
      rankReady: evalResult.status === RULES.STATUS.PASS,
      rankBlockReasons: [],
      pbRank: null,
      peRank: null,
      dividendRank: null,
      totalScore: evalResult.rankingScore,
      selectionOrder: null,
      detail: {
        graham: evalResult.metrics,
        price: row.price === null || row.price === undefined ? null : Number(row.price),
        priceDate: row.price_date || null,
        valuationDate: row.valuation_date || null,
        periodEnd: bal ? bal.periodEnd : null,
        announcedAt: bal ? bal.announcedAt : null,
      },
    };
  });

  const ranked = evaluated
    .filter(item => item.filterStatus === RULES.STATUS.PASS && item.totalScore !== null)
    .sort((a, b) => {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      return String(a.code || '').localeCompare(String(b.code || ''));
    });
  ranked.forEach((item, idx) => { item.selectionOrder = idx + 1; });

  const excludedCodes = new Set((input.excludedCodes || []).map(c => String(c || '').trim().toUpperCase()).filter(Boolean));
  const excludedIndustries = new Set((input.excludedIndustryCodes || []).map(c => String(c || '').trim()).filter(Boolean));
  const excludedInstrumentIds = new Set((input.excludedInstrumentIds || []).map(id => Number(id)));
  const excludedIndustryKeys = new Set((input.excludedIndustryKeys || []).map(key => String(key)));
  const selected = [];
  for (const item of ranked) {
    if (selected.length >= params.slotsPerMarket) break;
    if (excludedCodes.has(String(item.code || '').toUpperCase())) continue;
    if (excludedInstrumentIds.has(Number(item.instrumentId))) continue;
    if (item.industry && item.industry.code) {
      if (excludedIndustries.has(String(item.industry.code))) continue;
      if (excludedIndustryKeys.has(PORTFOLIO.industryIdentityKey(item.industry))) continue;
    }
    selected.push(item);
  }
  // 席位与权重一律走共享构造器（buildSelectedPortfolio）：members 表的 slot_no /
  // weight_in_market_budget / weight_in_equity_target 都是非空带范围检查的列，
  // 早期这里自己拼对象只给 targetWeight，落库即报 slot_no 为空（2026-11-23 线上实证）。
  const portfolio = PORTFOLIO.buildSelectedPortfolio({
    selected,
    positionRatio,
    slots: params.slotsPerMarket,
    params,
  });

  const pendingCount = evaluated.filter(item => item.filterStatus === RULES.STATUS.PENDING).length;
  const riskHeld = evaluated.filter(item => item.filterStatus === RULES.STATUS.RISK);
  const notEvaluable = evaluated.filter(item => item.filterStatus === RULES.STATUS.NOT_APPLICABLE);
  const reasons = [];
  if (!gate.eligible) reasons.push(gate.reason || 'market_not_eligible');
  if (!universe.length) reasons.push('universe_empty');
  if (shouldBlockUniverseDrift(universeLoad.evidence.drift, input.allowUniverseDrift)) reasons.push('universe_drift');
  // 格雷厄姆方案的待补对象只做披露、不阻断发布（2026-11-22 用户决策）。
  // 净流动资产法只对有流动科目的实体成立，缺科目是数据侧长期边界
  // （2026-11-22 线上实测 5626 家 A股里 141 家缺，占 2.5%），拿它当永久阻断
  // 会让方案永远发不出组合，而合格候选本身不受这些标的影响。pendingCount 照常披露。
  // 投资要义方案走另一处质量判定，口径保持原状。

  const quality = {
    publishable: reasons.length === 0,
    reason: reasons[0] || null,
    reasons,
    universeCount: universe.length,
    ...universeAvailabilityOf(universeLoad),
    poolSize: ranked.length,
    passed: evaluated.filter(item => item.filterStatus === RULES.STATUS.PASS).length,
    pendingCount,
    anomalyPendingCount: 0,
    rankBlockedCount: 0,
    riskHeldCount: riskHeld.length,
    notEvaluableCount: notEvaluable.length,
    anomalyNotEvaluableCount: 0,
    anomalyDividendSkipped: 0,
    industryMissing: ranked.filter(item => !item.industry).length,
    stalePrice: evaluated.filter(item => item.filterStatus === RULES.STATUS.PASS && !item.detail.priceDate).length,
    profitCount: 0,
  };

  return {
    market,
    asOfDate,
    gate,
    valuation,
    params,
    positionRatio,
    strategyCode,
    isV2: true,
    universe,
    evaluated,
    anomalyById: {},
    candidates: evaluated,
    ranked,
    portfolio,
    quality,
    coverage: {
      universeCount: universe.length,
      withValuation: evaluated.filter(i => i.detail.graham && i.detail.graham.totalMarketCap > 0).length,
      withPrice: evaluated.filter(i => i.detail.price !== null).length,
      withEquity: evaluated.filter(i => i.detail.graham !== null).length,
      withIndustry: evaluated.filter(i => i.industry !== null).length,
      // B2-1：格雷厄姆按自身 G01 合同独立收窄（FAIL/NOT_APPLICABLE 不再要求行业）。
      industryRequiredCount: evaluated.filter(i => industryRequiredOf(i)).length,
      withIndustryRequired: evaluated.filter(i => industryRequiredOf(i) && i.industry !== null).length,
      pbWindow: null,
    },
    universeEvidence: universeLoad.evidence,
  };
}

/**
 * 纯计算参数解析（B4-1A / F-13）：computeSelection 与周度受控复用的「跑前预判」共用同一份口径，
 * 避免两处参数漂移导致同一输入得到不同哈希。internalParams 只给回测/审计的阶梯对照使用。
 */
function resolveSelectionParams(input) {
  const strategyCode = normalizeStrategyCode(input && input.strategyCode);
  const isV2 = strategyCode === RULES_V2.STRATEGY_CODE_V2;
  const params = isV2
    ? Object.assign({}, RULES_V2.V2_PARAMS, sanitizeV2Overrides(input && input.params), (input && input.internalParams) || {})
    : Object.assign({}, RULES.DEFAULT_PARAMS, (input && input.params) || {}, (input && input.internalParams) || {});
  return { strategyCode, isV2, params };
}

function buildShortCircuitedEvaluatedItem(row, { isV2, industry, r01 = null, r04 = null, r05 = null, equityFact = null, stage }) {
  const rules = {};
  if (r01 && r01.rule) rules.R01 = r01.rule;
  if (r04 && r04.rule) rules.R04 = r04.rule;
  if (r05 && r05.rule) rules.R05 = r05.rule;
  const exclusionReasons = [];
  ['R01', 'R04', 'R05'].forEach(code => {
    const ruleResult = rules[code];
    if (ruleResult && ruleResult.status === RULES.STATUS.FAIL) {
      exclusionReasons.push({ code: `${code}:${ruleResult.reason || ruleResult.status}`, rule: code, status: ruleResult.status });
    }
  });
  const currentPb = r01 && r01.pb !== undefined ? r01.pb : (row.pb === null || row.pb === undefined ? null : Number(row.pb));
  const currentPe = row.pe_ttm === null || row.pe_ttm === undefined ? null : Number(row.pe_ttm);
  const item = {
    instrumentId: Number(row.instrument_id),
    companyId: row.company_id === null || row.company_id === undefined ? null : Number(row.company_id),
    code: row.code,
    name: row.name || null,
    market: row.market,
    industry: industry || null,
    currentPb,
    historicalPbMax: null,
    historicalPbMin: null,
    currentPe,
    profitStatus: 'unknown',
    peNegative: currentPe !== null && currentPe < 0,
    dividendYield: r04 && r04.yield !== undefined ? r04.yield : null,
    equityAmount: equityFact && equityFact.amount !== null && equityFact.amount !== undefined ? Number(equityFact.amount) : null,
    equityCurrency: equityFact && equityFact.currency ? equityFact.currency : null,
    equityCny: r05 && r05.equityCny !== undefined ? r05.equityCny : null,
    fxRate: r05 && r05.fxRate !== undefined ? r05.fxRate : null,
    fxDate: r05 && r05.fxDate !== undefined ? r05.fxDate : null,
    rules,
    deterministicElimination: { eliminated: true, stage, status: RULES.STATUS.FAIL },
    filterStatus: RULES.STATUS.FAIL,
    riskHeld: !!(row.suspend_type || row.risk_warning),
    riskStatus: (row.suspend_type || row.risk_warning) ? RULES.STATUS.RISK : null,
    riskReasons: [],
    rankReady: false,
    rankBlockReasons: [],
    dataQualityStatus: 'partial',
    exclusionReasons,
    detail: {
      price: row.price === null || row.price === undefined ? null : Number(row.price),
      priceDate: row.price_date || null,
      peTtm: currentPe,
    },
  };
  if (isV2) {
    item.strategyCode = RULES_V2.STRATEGY_CODE_V2;
    item.pbPeProduct = r01 && r01.pbPeProduct !== undefined ? r01.pbPeProduct : null;
    item.pbPositiveExtremaRatio = null;
    item.ttmProfitStatus = 'unknown';
    item.ttmStatusBasis = 'funnel_short_circuited';
    item.ttmEvidenceRef = null;
    item.valuationStatus = r01 && r01.valuationStatus !== undefined ? r01.valuationStatus : null;
    item.valuationPass = r01 && r01.valuationPass !== undefined ? r01.valuationPass : false;
    item.valuationPassReason = r01 && r01.valuationPassReason !== undefined ? r01.valuationPassReason : null;
  }
  return item;
}

/**
 * 实时选股多阶段精确漏斗（A 股与港股共用，V1/V2 通用）：
 * - 只对规则已明确判 STATUS.FAIL 的标的提前剪枝（FAIL 在 aggregateRuleStatus 与 RISK 合成中严格支配
 *   PENDING / NOT_APPLICABLE / RISK / PASS），因此全市场每只标的的 filterStatus、全部 quality 计数、
 *   排名与 30 席组合与全市场一次取数 100% 等价；
 * - 行业映射保持全市场加载以维持 industryIdentityCounts 一致；
 * - loadPbWindow / loadAnnualProfits / loadTtmInputs 仅查穿过 R01+R05+R04 的小规模幸存池，
 *   loadAnnualDividends 仅查进入 PASS 的极小池；
 * - 非 PASS 行登记进 deferredHydrationIds，在分页/单股详情命中时由 hydrateProjectionRows 按需水合。
 */
async function computeSelectionFunnel(input, {
  market, asOfDate, gate, valuation, params, positionRatio, strategyCode, isV2, knowledgeCutoff, universeLoad,
}, tx) {
  const universe = universeLoad.rows;
  const companyIds = Array.from(new Set(universe.map(row => row.company_id).filter(id => id !== null && id !== undefined)));
  const missingPbCompanyIds = Array.from(new Set(universe
    .filter(row => (row.pb === null || row.pb === undefined) && row.company_id !== null && row.company_id !== undefined)
    .map(row => row.company_id)));
  const windowStart = shiftYears(asOfDate, params.pbLookbackYears);
  const dividendWindowStart = shiftMonths(asOfDate, params.dividendWindowMonths);

  // Stage 0：全市场行业（~70ms，保持 industryIdentityCounts 与全市场一致）+ 仅缺失 PB 标的的净资产回退。
  const [industries, missingPbEquity] = await runBatched([
    () => repo.loadIndustries({ companyIds, market, asOfDate }, tx),
    () => (missingPbCompanyIds.length
      ? repo.loadEquityFacts({ companyIds: missingPbCompanyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx)
      : Promise.resolve(new Map())),
  ], tx, { concurrency: input.queryConcurrency });

  const equity = new Map(missingPbEquity);
  applyEquityPbFallback(universe, equity);

  const evaluated = new Array(universe.length);
  const deferredHydrationIds = new Set();

  // Stage 1：基于宇宙现成估值字段精确淘汰 R01 === FAIL（0 次额外 SQL）。
  const stage1Survivors = [];
  for (let idx = 0; idx < universe.length; idx += 1) {
    const row = universe[idx];
    const companyKey = row.company_id === null || row.company_id === undefined ? null : String(row.company_id);
    const industry = companyKey ? industries.get(companyKey) || null : null;
    const pbPresent = row.pb !== null && row.pb !== undefined;
    let r01 = null;
    if (pbPresent) {
      if (isV2) {
        r01 = RULES_V2.evaluateValuationV2({
          pb: row.pb,
          pbRaw: String(row.pb),
          peTtm: row.pe_ttm,
          peTtmRaw: row.pe_ttm === null || row.pe_ttm === undefined ? null : String(row.pe_ttm),
          ttmStatus: { status: 'unknown', basis: 'funnel_stage1_deferred' },
        }, params);
      } else {
        r01 = RULES.evaluateCurrentPb({ pb: row.pb }, params);
      }
    }
    if (r01 && r01.rule && r01.rule.status === RULES.STATUS.FAIL) {
      evaluated[idx] = buildShortCircuitedEvaluatedItem(row, {
        isV2, industry, r01, stage: 'stage1_r01',
      });
      deferredHydrationIds.add(Number(row.instrument_id));
      continue;
    }
    stage1Survivors.push({ index: idx, row, industry, r01 });
  }

  // Stage 2：仅对 Stage 1 幸存池补查净资产与汇率，精确淘汰 R05 === FAIL。
  const stage2NeedEquityCompanyIds = Array.from(new Set(stage1Survivors
    .map(entry => entry.row.company_id)
    .filter(id => id !== null && id !== undefined && !equity.has(String(id)))));
  if (stage2NeedEquityCompanyIds.length) {
    const moreEquity = await repo.loadEquityFacts({
      companyIds: stage2NeedEquityCompanyIds, asOfDate, availableBefore: knowledgeCutoff, market,
    }, tx);
    moreEquity.forEach((value, key) => equity.set(key, value));
  }
  const fxPairs = [];
  const fxPairSeen = new Set();
  for (const entry of stage1Survivors) {
    const companyKey = entry.row.company_id === null || entry.row.company_id === undefined ? null : String(entry.row.company_id);
    const eqItem = companyKey ? equity.get(companyKey) || null : null;
    if (eqItem && eqItem.currency && eqItem.currency !== 'CNY' && eqItem.periodEnd) {
      const ccy = String(eqItem.currency).toUpperCase();
      const pairKey = `${ccy}|${eqItem.periodEnd}`;
      if (!fxPairSeen.has(pairKey)) {
        fxPairSeen.add(pairKey);
        fxPairs.push({ currency: ccy, date: eqItem.periodEnd });
      }
    }
  }
  const fx = await repo.loadFxRatesForPairs({ pairs: fxPairs }, tx);

  const stage2Survivors = [];
  for (const entry of stage1Survivors) {
    const { index, row, industry, r01 } = entry;
    const companyKey = row.company_id === null || row.company_id === undefined ? null : String(row.company_id);
    const eqItem = companyKey ? equity.get(companyKey) || null : null;
    const needsTtmForStalePrice = !row.price_date && isV2 && r01 && r01.rule
      && r01.rule.status === RULES.STATUS.PASS && r01.valuationPassReason === 'PB_PE_PRODUCT';
    let r05 = null;
    if (!needsTtmForStalePrice && eqItem && eqItem.amount !== null && eqItem.amount !== undefined) {
      const fxFact = (eqItem.currency && eqItem.currency !== 'CNY' && eqItem.periodEnd)
        ? fx.get(`${String(eqItem.currency).toUpperCase()}|${eqItem.periodEnd}`) || {}
        : {};
      r05 = RULES.evaluateEquity({
        equity: {
          amount: eqItem.amount, currency: eqItem.currency, periodEnd: eqItem.periodEnd,
          announcedAt: eqItem.announcedAt, reportId: eqItem.reportId,
          currencyUnverified: eqItem.currencyUnverified === true,
          availabilityBasis: eqItem.availabilityBasis || 'announced_at',
        },
        fx: fxFact,
      }, params);
    }
    if (r05 && r05.rule && r05.rule.status === RULES.STATUS.FAIL) {
      evaluated[index] = buildShortCircuitedEvaluatedItem(row, {
        isV2, industry, r01, r05, equityFact: eqItem, stage: 'stage2_r05',
      });
      deferredHydrationIds.add(Number(row.instrument_id));
      continue;
    }
    stage2Survivors.push({ index, row, industry, r01, r05, equityFact: eqItem, needsTtmForStalePrice });
  }

  // Stage 3：仅对 Stage 2 幸存池查近 12 个月分红窗口，精确淘汰 R04 === FAIL。
  const stage2InstrumentIds = stage2Survivors.map(entry => entry.row.instrument_id);
  const dividends = stage2InstrumentIds.length
    ? await repo.loadDividendWindow({ instrumentIds: stage2InstrumentIds, windowStart: dividendWindowStart, asOfDate, market }, tx)
    : new Map();

  const stage3Survivors = [];
  for (const entry of stage2Survivors) {
    const { index, row, industry, r01, r05, equityFact, needsTtmForStalePrice } = entry;
    const div = dividends.get(String(row.instrument_id)) || null;
    const dividendPayload = div ? Object.assign({}, div, {
      windowStart: dividendWindowStart,
      windowEnd: asOfDate,
      verifiedZero: div.count === 0 && div.hasDividendHistory === true,
    }) : { verifiedZero: false };
    let r04 = null;
    if (!needsTtmForStalePrice && (dividendPayload.verifiedZero === true
      || (dividendPayload.ttmPerShare !== null && dividendPayload.ttmPerShare !== undefined))) {
      r04 = RULES.evaluateDividendYield({
        price: row.price,
        priceCurrency: row.currency_code ? String(row.currency_code).toUpperCase() : null,
        dividend: dividendPayload,
      }, params);
    }
    if (r04 && r04.rule && r04.rule.status === RULES.STATUS.FAIL) {
      evaluated[index] = buildShortCircuitedEvaluatedItem(row, {
        isV2, industry, r01, r04, r05, equityFact, stage: 'stage3_r04',
      });
      deferredHydrationIds.add(Number(row.instrument_id));
      continue;
    }
    stage3Survivors.push({ index, row });
  }

  // Stage 4：仅对最终幸存小池并发读取十年 PB 窗口、年度利润与 TTM 三段报表。
  const survivorInstrumentIds = stage3Survivors.map(entry => entry.row.instrument_id);
  const survivorCompanyIds = Array.from(new Set(stage3Survivors
    .map(entry => entry.row.company_id)
    .filter(id => id !== null && id !== undefined)));
  const pbGapRegistry = loadPbGapDays();
  const pbGapCodes = stage3Survivors
    .map(entry => String(entry.row.code || '').toUpperCase())
    .filter(code => pbGapRegistry.has(code));

  const [pbWindow, profits, ttmReports, pbMissing] = await runBatched([
    () => (survivorInstrumentIds.length
      ? repo.loadPbWindow({ market, windowStart, asOfDate, instrumentIds: survivorInstrumentIds }, tx)
      : Promise.resolve({ byInstrument: new Map(), marketDays: 0, calendarDays: 0 })),
    () => (survivorCompanyIds.length
      ? repo.loadAnnualProfits({ companyIds: survivorCompanyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx)
      : Promise.resolve(new Map())),
    () => (survivorCompanyIds.length
      ? repo.loadTtmInputs({ companyIds: survivorCompanyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx)
      : Promise.resolve(new Map())),
    () => (pbGapCodes.length
      ? repo.loadPbMissingDaysForCodes({ market, codes: pbGapCodes, windowStart, asOfDate }, tx)
      : Promise.resolve(new Map())),
  ], tx, { concurrency: input.queryConcurrency });

  const ttm = new Map();
  survivorCompanyIds.forEach(companyId => {
    const key = String(companyId);
    ttm.set(key, computeTtmFromReports(ttmReports.get(key) || []));
  });
  const pbGapCovered = new Map();
  pbGapCodes.forEach(code => {
    pbGapCovered.set(code, pbGapFullyRegistered(pbGapRegistry, code, pbMissing.get(code) || []));
  });

  const ctx = {
    equity, profits, annualDividends: new Map(), dividends, industries, pbWindow, fx, ttm, asOfDate,
    dividendWindowStart, sourceGaps: loadFinancialSourceGaps(), pbGapCovered,
  };
  const passEntries = [];
  for (const entry of stage3Survivors) {
    const facts = buildRuleFacts(entry.row, ctx);
    const item = isV2 ? RULES_V2.evaluateInstrumentV2(facts, params) : RULES.evaluateInstrument(facts, params);
    evaluated[entry.index] = item;
    if (item.filterStatus === RULES.STATUS.PASS) {
      passEntries.push(entry);
    } else {
      deferredHydrationIds.add(Number(entry.row.instrument_id));
    }
  }

  // Stage 5：仅对通过全部硬过滤的 PASS 候选读取年度分红并判定年度异常（复用同一 buildRuleFacts 构造的 annual）。
  const anomalyById = {};
  const passCompanyIds = Array.from(new Set(passEntries
    .map(entry => entry.row.company_id)
    .filter(id => id !== null && id !== undefined)));
  if (passCompanyIds.length) {
    ctx.annualDividends = await repo.loadAnnualDividends({
      companyIds: passCompanyIds, asOfDate, availableBefore: knowledgeCutoff, market,
    }, tx);
    for (const entry of passEntries) {
      const facts = buildRuleFacts(entry.row, ctx);
      const item = isV2 ? RULES_V2.evaluateInstrumentV2(facts, params) : RULES.evaluateInstrument(facts, params);
      evaluated[entry.index] = item;
      anomalyById[Number(entry.row.instrument_id)] = RULES.evaluateAnnualAnomaly(
        Object.assign({ market }, (item.detail && item.detail.annual) || {}),
        params,
      );
    }
  }

  const funnelRanking = isV2 ? RULES_V2.rankCandidatesV2(evaluated) : RULES.rankCandidates(evaluated);
  const { ranked, profitCount, poolSize, peRankFallback } = funnelRanking;
  const portfolio = PORTFOLIO.buildPortfolio({
    ranked,
    anomalyById,
    positionRatio,
    slots: params.slotsPerMarket,
    industryLimitRatio: params.industryLimitRatio,
    params,
    excludedInstrumentIds: input.excludedInstrumentIds || null,
    excludedIndustryCodes: input.excludedIndustryCodes || null,
    excludedIndustryKeys: input.excludedIndustryKeys || null,
  });

  const pending = evaluated.filter(item => item.filterStatus === RULES.STATUS.PENDING);
  const rankBlocked = evaluated.filter(item => item.filterStatus === RULES.STATUS.PASS && item.rankReady === false);
  const anomalyPending = ranked.filter(item => (anomalyById[item.instrumentId] || {}).status === RULES.STATUS.PENDING);
  const pendingCount = pending.length + rankBlocked.length + anomalyPending.length;
  const riskHeld = evaluated.filter(item => item.filterStatus === RULES.STATUS.RISK);
  const notEvaluable = evaluated.filter(item => item.filterStatus === RULES.STATUS.NOT_APPLICABLE);
  const anomalyNotEvaluable = ranked.filter(item => (anomalyById[item.instrumentId] || {}).status === RULES.STATUS.NOT_APPLICABLE);
  const anomalyDividendSkipped = ranked.filter(item => {
    const anomaly = anomalyById[item.instrumentId];
    return anomaly && anomaly.dividendComparable === false;
  }).length;
  const industryMissing = ranked.filter(item => !item.industry).length;
  const stalePrice = evaluated.filter(item => item.rules.R01 && item.rules.R01.status === RULES.STATUS.PASS && !item.detail.priceDate).length;

  const reasons = [];
  if (!gate.eligible) reasons.push(gate.reason || 'market_not_eligible');
  if (!universe.length) reasons.push('universe_empty');
  if (shouldBlockUniverseDrift(universeLoad.evidence.drift, input.allowUniverseDrift)) reasons.push('universe_drift');
  if (pendingCount > 0) reasons.push('pending_objects_in_ranking_pool');
  const inputBlocked = !gate.eligible || pendingCount > 0;
  if (portfolio.members.length === 0 && inputBlocked) reasons.push('no_eligible_member');

  const quality = {
    publishable: reasons.length === 0,
    reason: reasons[0] || null,
    reasons,
    universeCount: universe.length,
    ...universeAvailabilityOf(universeLoad),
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
    failures: evaluated.filter(item => item.filterStatus === RULES.STATUS.FAIL).length,
    passed: evaluated.filter(item => item.filterStatus === RULES.STATUS.PASS).length,
  };

  const industryRequired = evaluated.filter(item => industryRequiredOf(item));
  const coverage = {
    universeCount: universe.length,
    withValuation: universe.filter(row => row.pb !== null && row.pb !== undefined).length,
    withPrice: universe.filter(row => row.price !== null && row.price !== undefined).length,
    withEquity: evaluated.filter(item => item.equityCny !== null).length,
    withIndustry: evaluated.filter(item => !!item.industry).length,
    industryRequiredCount: industryRequired.length,
    withIndustryRequired: industryRequired.filter(item => !!item.industry).length,
    withAnnualHistory: Array.from(profits.values()).filter(list => list.length >= params.requiredFiscalYears).length,
    companies: companyIds.length,
    pbWindow: { marketDays: pbWindow.marketDays, calendarDays: pbWindow.calendarDays, windowStart },
    funnel: {
      enabled: true,
      stage0Universe: universe.length,
      stage1Survivors: stage1Survivors.length,
      stage2Survivors: stage2Survivors.length,
      stage3Survivors: stage3Survivors.length,
      stage5Pass: passEntries.length,
    },
  };

  return {
    market, asOfDate, gate, valuation, params, positionRatio, strategyCode, isV2,
    universe, evaluated, ranked, anomalyById, portfolio, quality, coverage,
    universeEvidence: universeLoad.evidence,
    deferredHydrationIds,
  };
}

async function computeSelection(input, tx) {
  const market = normalizeMarket(input.market);
  const asOfDate = String(input.asOfDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) {
    const error = new Error('目标日参数不合法');
    error.status = 400;
    throw error;
  }
  // 策略分派（方案 27.2）：V1 与 V2 各自登记参数/公式，服务不能写死 V1 常量。
  // V2 的阈值与比较方式固化在公式版本里，不接受浏览器请求覆盖公共策略。
  // 抽成 resolveSelectionParams，供周度受控复用在跑全市场计算之前取得同一份参数。
  const { strategyCode, isV2, params } = resolveSelectionParams(input);
  const positionRatio = PORTFOLIO.clampRatio(input.positionRatio, 1);
  const valuation = await repo.loadMarketValuation({ market, asOfDate }, tx);
  // V2 取消市场指数 PB 配置门槛（方案 27.3）：指数估值只做可选展示，缺失/异常不阻断计算与发布。
  // 阶梯对照需要能单独切换这一步：只有显式 marketGate='v1' 才按 V1 合同执行（B03）。
  const gateMode = isV2 ? String(params.marketGate || 'off') : 'v1';
  const gate = (isV2 && gateMode !== 'v1')
    ? RULES_V2.evaluateMarketGateV2(valuation)
    : RULES.evaluateMarketGate(valuation, Object.assign({}, RULES.DEFAULT_PARAMS, params));

  // 信息可见截止先算出来：宇宙查询里的 PE/PB 回退也要用它，否则同一批计算里
  // PE/净资产会取到不同版本的报表（F09）。
  const knowledgeCutoff = knowledgeCutoffFor(market, asOfDate);
  const universeLoad = await loadUniverseWithArtifact({
    market, asOfDate, knowledgeCutoff,
    // 续批定点复核只重读本批代码；全市场审计/发布路径保持原行为。
    restrictCodes: Array.isArray(input.restrictCodes) && input.restrictCodes.length ? input.restrictCodes : null,
    // 只读审计（G0）传 false：不固化 artifact，也不写业务表。
    writeArtifact: input.writeUniverseArtifact !== false,
    queryConcurrency: input.queryConcurrency,
  }, tx);
  const universe = universeLoad.rows;
  if (!universe.length) {
    // 空候选池是合法状态（例如港股行情还没补齐）。返回契约必须与正常路径一致：
    // auditInputs 会遍历 evaluated，缺字段会直接抛错并把整批补数打成 failed（2026-11-05 生产实测）。
    const emptyReason = universeLoad.evidence.reason || 'universe_empty';
    return {
      market, asOfDate, gate, valuation, params, positionRatio,
      strategyCode, isV2,
      universe, evaluated: [], anomalyById: {},
      candidates: [], ranked: [], portfolio: PORTFOLIO.buildPortfolio({ ranked: [], positionRatio, params }),
      // 空池必须同时给出 reason 和 reasons（F10）：回测只读 reasons 判"可不可还原"，
      // 只填 reason 会让空池被当成"没有质量阻断"，进而把缺数据算成 0% 收益的策略空仓。
      quality: {
        publishable: false, reason: emptyReason, reasons: [emptyReason],
        universeCount: 0, pendingCount: 0, poolSize: 0,
        // 反馈 F-02：行情全部缺失时也必须保留真实原始股票数与暂不可评估口径，不能全报 0。
        ...universeAvailabilityOf(universeLoad),
      },
      coverage: {
        universeCount: 0,
        rosterCount: universeAvailabilityOf(universeLoad).rosterCount,
        evaluableCount: 0,
      },
      universeEvidence: universeLoad.evidence,
    };
  }
  if (strategyCode === GRAHAM_RULES.STRATEGY_CODE_GRAHAM) {
    return computeGrahamSelection(input, {
      market, asOfDate, strategyCode, positionRatio, valuation, knowledgeCutoff, universeLoad,
    }, tx);
  }
  const funnelMinUniverse = input.funnelMinUniverse !== undefined ? Number(input.funnelMinUniverse) : screenFunnelMinUniverse();
  if (input.funnelMode === 'realtime'
    && !(Array.isArray(input.restrictCodes) && input.restrictCodes.length)
    && universe.length > funnelMinUniverse) {
    return computeSelectionFunnel(input, {
      market, asOfDate, gate, valuation, params, positionRatio, strategyCode, isV2, knowledgeCutoff, universeLoad,
    }, tx);
  }

  const companyIds = Array.from(new Set(universe.map(row => row.company_id).filter(id => id !== null && id !== undefined)));
  const instrumentIds = universe.map(row => row.instrument_id);
  // 续批定点复核才把 PB 窗口收窄到本批证券；全市场计算保持原查询。
  const restrictedInstrumentIds = Array.isArray(input.restrictCodes) && input.restrictCodes.length ? instrumentIds : null;
  const windowStart = shiftYears(asOfDate, params.pbLookbackYears);
  const dividendWindowStart = shiftMonths(asOfDate, params.dividendWindowMonths);
  // 信息可见截止（knowledgeCutoff）已在宇宙查询前算好：同一批计算共用同一个截止时刻。
  const [pbWindow, equity, profits, dividends, annualDividends, industries, ttmReports] = await runBatched([
    () => repo.loadPbWindow({ market, windowStart, asOfDate, instrumentIds: restrictedInstrumentIds }, tx),
    () => repo.loadEquityFacts({ companyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx),
    () => repo.loadAnnualProfits({ companyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx),
    () => repo.loadDividendWindow({ instrumentIds, windowStart: dividendWindowStart, asOfDate, market }, tx),
    // R5-02：年度分红与利润、权益共用同一个信息截止（目标日收盘时刻），
    // 否则"目标日之后才可取到"的年报版本会把旧季度分红从待补变成通过。
    () => repo.loadAnnualDividends({ companyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx),
    () => repo.loadIndustries({ companyIds, market, asOfDate }, tx),
    // 自算 TTM 的三段报表：与权益/年度利润同一可见截止，不用今天的最新投影补历史。
    () => repo.loadTtmInputs({ companyIds, asOfDate, availableBefore: knowledgeCutoff, market }, tx),
  ], tx, { concurrency: input.queryConcurrency });
  // B4-1B：loadUniverse 只返回源站 PB，空值回退在这里复用刚加载的批量净资产事实完成，
  // 与原先逐股 COALESCE(v.pb, 总市值/归母权益) 同币种闭合口径一致；负净资产如实为负 PB。
  applyEquityPbFallback(universe, equity);
  // 逐公司先算一次 TTM，供 buildRuleFacts 直接取用（不在每只股票里重复算）。
  const ttm = new Map();
  companyIds.forEach(companyId => {
    const key = String(companyId);
    ttm.set(key, computeTtmFromReports(ttmReports.get(key) || []));
  });
  const fxPairs = Array.from(equity.values())
    .filter(item => item.currency && item.currency !== 'CNY' && item.periodEnd)
    .map(item => ({ currency: String(item.currency).toUpperCase(), date: item.periodEnd }));
  const fx = await repo.loadFxRatesForPairs({ pairs: fxPairs }, tx);

  // 估值缺口登记（2026-11-08，方案 27.36.7）：只有「窗口内缺失日**全部**被 governance 登记覆盖」
  // 才允许 R02 判不可评估。缺失日清单要对 688 只逐日保留集合，成本高，所以只对登记在案的证券查，
  // 通常是 0～1 只；没登记、只登记一部分、登记的日期对不上，一律维持待补（不静默放行）。
  const pbGapRegistry = loadPbGapDays();
  const pbGapCodes = universe
    .map(row => String(row.code || '').toUpperCase())
    .filter(code => pbGapRegistry.has(code));
  const pbGapCovered = new Map();
  if (pbGapCodes.length) {
    const pbMissing = await repo.loadPbMissingDaysForCodes({ market, codes: pbGapCodes, windowStart, asOfDate }, tx);
    pbGapCodes.forEach(code => {
      pbGapCovered.set(code, pbGapFullyRegistered(pbGapRegistry, code, pbMissing.get(code) || []));
    });
  }

  const ctx = { equity, profits, annualDividends, dividends, industries, pbWindow, fx, ttm, asOfDate,
    dividendWindowStart, sourceGaps: loadFinancialSourceGaps(), pbGapCovered };
  const evaluated = universe.map(row => buildRuleFacts(row, ctx))
    .map(facts => (isV2 ? RULES_V2.evaluateInstrumentV2(facts, params) : RULES.evaluateInstrument(facts, params)));

  // 年度异常独立判定，不参与三项名次。这里直接遍历 universe 原始行，而不是 evaluated：
  // evaluated 是规则输出（V1/V2 结构不同），从它身上取上市日期必然再出现「同一字段只生效一路」。
  const anomalyById = {};
  universe.forEach(row => {
    const companyKey = row.company_id === null || row.company_id === undefined ? null : String(row.company_id);
    const profitRows = companyKey ? profits.get(companyKey) || [] : [];
    const dividendRows = companyKey ? annualDividends.get(companyKey) || [] : [];
    // 与三项名次用同一个构造函数、同一份原始行字段（2026-11-08 两处各造一份导致登记只生效一路）。
    const annual = annualFactsOf(profitRows, dividendRows, row.code, ctx.sourceGaps, row.list_date, asOfDate);
    anomalyById[Number(row.instrument_id)] = RULES.evaluateAnnualAnomaly(Object.assign({ market }, annual), params);
  });

  const ranking = isV2 ? RULES_V2.rankCandidatesV2(evaluated) : RULES.rankCandidates(evaluated);
  const { ranked, profitCount, poolSize, peRankFallback } = ranking;
  const portfolio = PORTFOLIO.buildPortfolio({
    ranked,
    anomalyById,
    positionRatio,
    slots: params.slotsPerMarket,
    industryLimitRatio: params.industryLimitRatio,
    params,
    excludedInstrumentIds: input.excludedInstrumentIds || null,
    excludedIndustryCodes: input.excludedIndustryCodes || null,
    excludedIndustryKeys: input.excludedIndustryKeys || null,
  });

  // 质量裁决：PENDING 表示"未知"，FAIL 是"明确不符合"，RISK 是"当期风险暂缓"。
  // SSV-03：四项通过但排名输入未知（如静态 PE/利润口径未定）也必须算待补，
  // 否则它会从排名池静默消失、还能让别人把 publishable 撑成 true。
  const pending = evaluated.filter(item => item.filterStatus === RULES.STATUS.PENDING);
  const rankBlocked = evaluated.filter(item => item.filterStatus === RULES.STATUS.PASS && item.rankReady === false);
  const anomalyPending = ranked.filter(item => (anomalyById[item.instrumentId] || {}).status === RULES.STATUS.PENDING);
  const pendingCount = pending.length + rankBlocked.length + anomalyPending.length;
  const riskHeld = evaluated.filter(item => item.filterStatus === RULES.STATUS.RISK);
  // 不可评估（R02 估值窗口先天覆盖不全、年度历史不足）：不入选、不进缺口、不阻断发布，
  // 必须单独计数，否则"少了一批人"在页面上看不出来。
  const notEvaluable = evaluated.filter(item => item.filterStatus === RULES.STATUS.NOT_APPLICABLE);
  const anomalyNotEvaluable = ranked.filter(item => (anomalyById[item.instrumentId] || {}).status === RULES.STATUS.NOT_APPLICABLE);
  const anomalyDividendSkipped = ranked.filter(item => {
    const anomaly = anomalyById[item.instrumentId];
    return anomaly && anomaly.dividendComparable === false;
  }).length;
  const industryMissing = ranked.filter(item => !item.industry).length;
  const stalePrice = evaluated.filter(item => item.rules.R01.status === RULES.STATUS.PASS && !item.detail.priceDate).length;

  const reasons = [];
  if (!gate.eligible) reasons.push(gate.reason || 'market_not_eligible');
  if (!universe.length) reasons.push('universe_empty');
  // 固化股票池与新主档不一致：保留旧集合、差异留证，不静默换池（方案 27.11）。
  // 生产发布路径只留证据不阻断：名单漂移不是数据缺口，若当成永久阻断，同一目标日
  // 一旦名单变化就永远发不出结果，后台选股槽每天撞 24 小时止损告警（2026-11-10～11-14 线上实证）。
  // 回测与 G0 审计直接调 computeSelection，仍按原口径严格阻断。
  if (shouldBlockUniverseDrift(universeLoad.evidence.drift, input.allowUniverseDrift)) reasons.push('universe_drift');
  if (pendingCount > 0) reasons.push('pending_objects_in_ranking_pool');
  // 行业源本身不给（北交所新股、已合并主体）只让该股不可评估，不阻断整批：
  // buildPortfolio 已经把 industry 为空的证券 skip 掉（reason=industry_unverified），
  // 它们不会进组合，也就不影响组合内的行业集中度；把它当阻断项会让整批永远发不出去。
  // R3-04：输入完整时"没有合格股票"是有效业务结果（本季空仓），不是数据缺口。
  // 只有存在输入缺口或市场不可入时才把"无合格成员"记为附加阻断，
  // 否则零合格会永远被当成待补数据、季度反复续跑却永远补不齐。
  const inputBlocked = !gate.eligible || pendingCount > 0;
  if (portfolio.members.length === 0 && inputBlocked) reasons.push('no_eligible_member');

  const quality = {
    publishable: reasons.length === 0,
    reason: reasons[0] || null,
    reasons,
    universeCount: universe.length,
    ...universeAvailabilityOf(universeLoad),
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
    failures: evaluated.filter(item => item.filterStatus === RULES.STATUS.FAIL).length,
    passed: evaluated.filter(item => item.filterStatus === RULES.STATUS.PASS).length,
  };

  // B2-1：覆盖率同时给「全市场分母」与「必需候选分母」——后者只含未淘汰、可能进入排名池的标的，
  // 避免把已确定淘汰（A 类）与 RISK 的行业缺失算进必须补齐率。
  const industryRequired = evaluated.filter(item => industryRequiredOf(item));
  const coverage = {
    universeCount: universe.length,
    withValuation: universe.filter(row => row.pb !== null && row.pb !== undefined).length,
    withPrice: universe.filter(row => row.price !== null && row.price !== undefined).length,
    withEquity: evaluated.filter(item => item.equityCny !== null).length,
    withIndustry: evaluated.filter(item => !!item.industry).length,
    industryRequiredCount: industryRequired.length,
    withIndustryRequired: industryRequired.filter(item => !!item.industry).length,
    withAnnualHistory: Array.from(profits.values()).filter(list => list.length >= params.requiredFiscalYears).length,
    companies: companyIds.length,
    pbWindow: { marketDays: pbWindow.marketDays, calendarDays: pbWindow.calendarDays, windowStart },
  };

  return { market, asOfDate, gate, valuation, params, positionRatio, strategyCode, isV2, universe, evaluated, ranked, anomalyById, portfolio, quality, coverage, universeEvidence: universeLoad.evidence };
}

/**
 * 逐股输入摘要（SSV-05 / R2-02）：哈希必须覆盖实际参与判断的**全部值与证据**。
 * 反例一：同一集合里把某只 PB 从 1.2 改成 0.81，行数、指数、参数都不变，旧实现复用旧快照。
 * 反例二：把 2015 年利润从 10 亿改成 -200 亿，最新一年与其他指标不变——只哈希最新一年时
 * 年度异常已从 PASS 变 FAIL，哈希却不变，于是继续返回旧已发布批次。
 * 因此这里把每一年的利润/分红/完整性、事实版本、权益版本与年度异常结论一起排序后哈希。
 */
function inputsDigestOf(computed) {
  const anomalyById = computed.anomalyById || {};
  const rows = computed.evaluated.map(item => {
    const detail = item.detail || {};
    const equity = detail.equity || {};
    const dividend = detail.dividend || {};
    const annual = detail.annual || {};
    const pbWindow = detail.pbWindow || {};
    // 全部年度事实都要进指纹，不能只取最新一年。
    const years = (annual.years || []).map(row => [
      Number(row.year), row.profit === undefined ? null : row.profit,
      row.dividend === undefined ? null : row.dividend,
      row.dividendKnown === true, row.complete === true, row.sourceVersion || null,
      row.profitCurrency || null, row.dividendCurrencies || [], row.dividendCurrencyUnknown === true,
    ]);
    const anomaly = anomalyById[item.instrumentId] || null;
    const anomalyEvidence = anomaly ? [
      anomaly.status, anomaly.reason || null, anomaly.latestYear,
      anomaly.profitY === undefined ? null : anomaly.profitY,
      anomaly.profitSum === undefined ? null : anomaly.profitSum,
      anomaly.dividendY === undefined ? null : anomaly.dividendY,
      anomaly.dividendSum === undefined ? null : anomaly.dividendSum,
      anomaly.dividendComparable === undefined ? null : anomaly.dividendComparable,
      anomaly.dividendComparison || null,
      (anomaly.dividendUnknownYears || []).join(','),
      (anomaly.missingYears || []).join(','),
    ] : null;
    return [
      item.instrumentId, item.code,
      item.currentPb, item.currentPe, detail.price, item.dividendYield,
      item.historicalPbMax, pbWindow.expectedDays, pbWindow.gapDays, pbWindow.coveredDays,
      item.equityCny, item.equityCurrency, equity.reportId, equity.periodEnd, equity.announcedAt,
      equity.sourceVersion || null,
      dividend.ttmPerShare, dividend.count, dividend.currency || null, dividend.shareUnitUnverified === true,
      annual.latestYear, annual.currency || null, years,
      anomalyEvidence,
      item.industry ? `${item.industry.system}:${item.industry.code}:${item.industry.version}` : null,
      item.rules.G01 ? item.rules.G01.status : item.rules.R01.status,
      item.rules.R02 ? item.rules.R02.status : null,
      item.rules.R04 ? item.rules.R04.status : null,
      item.rules.R05 ? item.rules.R05.status : null,
      item.filterStatus, item.profitStatus,
    ];
  }).sort((a, b) => Number(a[0]) - Number(b[0]));
  return hashOf(rows);
}

function manifestOf(computed, extra) {
  return Object.assign({
    market: computed.market,
    asOfDate: computed.asOfDate,
    benchmarkCode: computed.valuation.benchmarkCode,
    valuationMethod: computed.valuation.valuationMethod,
    marketPb: computed.valuation.pb,
    marketPe: computed.valuation.pe,
    universeCount: computed.coverage.universeCount,
    withValuation: computed.coverage.withValuation,
    withPrice: computed.coverage.withPrice,
    withEquity: computed.coverage.withEquity,
    withIndustry: computed.coverage.withIndustry,
    pbWindow: computed.coverage.pbWindow,
    params: computed.params,
    // 证券集合与逐股关键值摘要：变值不变行数、变证券不变总数都会改变哈希。
    universeDigest: hashOf(computed.evaluated.map(item => item.code).sort()),
    // 不可变股票池 artifact 的内容哈希：同一目标日的重算必须能证明用的是同一份名单。
    // 只放稳定字段（哈希/数量/回放类型）；created/artifactId 属本次执行过程，进哈希会让同输入重跑建新批次。
    universeArtifact: computed.universeEvidence ? {
      contentHash: computed.universeEvidence.contentHash,
      memberCount: computed.universeEvidence.memberCount,
      replayType: computed.universeEvidence.replayType,
    } : null,
    inputsDigest: inputsDigestOf(computed),
  }, extra || {});
}

/**
 * 纯计算输入清单（B4-1A，严格沿用原方案 27.6）：
 * 只包含纯计算语义与全部冻结事实——市场、目标日、策略代码/版本、参数/公式版本、基础仓位/
 * 行业约束、证券集合、股票池 artifact、逐股输入指纹（PB/权益/年度利润/分红/行业/FX/覆盖证据）。
 * **明确排除** run_kind、period_type/period_key、owner/sourceRunId/settingsHash 等渠道与用途封装，
 * 因此同一目标日的 daily 与 weekly 在同一批事实下会得到相同的 computationInputHash。
 */
function computationInputManifestOf(computed, strategyVersion) {
  return {
    market: computed.market,
    asOfDate: computed.asOfDate,
    strategyCode: computed.strategyCode,
    strategyVersion: strategyVersion || null,
    params: computed.params,
    positionRatio: computed.positionRatio,
    benchmarkCode: computed.valuation.benchmarkCode,
    valuationMethod: computed.valuation.valuationMethod,
    marketPb: computed.valuation.pb,
    marketPe: computed.valuation.pe,
    universeDigest: hashOf(computed.evaluated.map(item => item.code).sort()),
    universeArtifact: computed.universeEvidence ? {
      contentHash: computed.universeEvidence.contentHash,
      memberCount: computed.universeEvidence.memberCount,
      replayType: computed.universeEvidence.replayType,
    } : null,
    inputsDigest: inputsDigestOf(computed),
  };
}

function computationInputHashOf(computed, strategyVersion) {
  return hashOf(computationInputManifestOf(computed, strategyVersion));
}

/**
 * 纯计算产物证据哈希（B4-1A）：候选逐股决策、排名、组合成员席位/权重与质量裁决。
 * 用于证明复用的 daily 输出与本次 weekly 重算结果一致；不含任何渠道元数据。
 */
function computationOutputHashOf(computed) {
  const evaluated = (computed.evaluated || []).map(item => [
    item.instrumentId, item.code, item.filterStatus, item.dataQualityStatus,
    item.currentPb, item.currentPe, item.dividendYield, item.equityCny, item.rankReady === true,
  ]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const ranked = (computed.ranked || []).map(item => [
    item.instrumentId, item.totalScore, item.pbRank, item.peRank, item.dividendRank, item.selectionOrder,
  ]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const members = (computed.portfolio.members || []).map(member => [
    member.instrumentId, member.slotNo, member.weightInMarketBudget,
    member.weightInEquityTarget, member.weightInInvestedEquity,
  ]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const quality = computed.quality || {};
  return hashOf({
    evaluated,
    ranked,
    members,
    quality: {
      publishable: quality.publishable === true,
      reasons: quality.reasons || [],
      universeCount: quality.universeCount,
      poolSize: quality.poolSize,
      pendingCount: quality.pendingCount,
      passed: quality.passed,
      failures: quality.failures,
      notEvaluableCount: quality.notEvaluableCount,
      riskHeldCount: quality.riskHeldCount,
    },
  });
}

function businessStatusOf(computed, quality) {
  if (!computed.gate.eligible) {
    return computed.gate.status === 'market_closed' ? 'market_closed' : 'market_data_missing';
  }
  if (quality.publishable) {
    // R3-04：可发布但没有成员 = 明确空仓。零候选池与"有候选池但全不合格"要分开，
    // 两者都不是"数据不足"，季度应当推进而不是续跑。
    if (!computed.portfolio.members.length) {
      return quality.poolSize > 0 ? 'no_eligible_member' : 'insufficient_candidates';
    }
    return 'eligible';
  }
  return 'insufficient_data';
}

function statusOf(computed, quality) {
  return {
    executionStatus: 'succeeded',
    qualityStatus: quality.publishable ? 'passed' : 'partial',
    businessStatus: businessStatusOf(computed, quality),
  };
}

/**
 * 在同一事务里发布质量分区（方案 27.7）：首次与"复用同一逻辑 run"都必须走这里，
 * 否则重试或幂等复用会留下"指针有了、分区没有"的中间态（B01）。
 * 分区写失败直接抛错，整笔回滚——不允许 catch 后当成已原子发布。
 */
async function publishPartitionInTransaction({ input, tx, runId, computed, qualityStatus, businessStatus, isShadow }) {
  if (!input.datasetPublication) return null;
  const { publishDatasetSnapshot } = require('./datasetPartitionRegistry');
  const descriptor = await input.datasetPublication({
    runId, asOfDate: computed.asOfDate, computed, qualityStatus, businessStatus, isShadow,
  });
  if (!descriptor || !descriptor.datasetCode) return null;
  const options = Object.assign({}, descriptor.options || {});
  const publication = await publishDatasetSnapshot(descriptor.datasetCode, Object.assign(options, {
    partitionKey: options.partitionKey || computed.asOfDate,
    dataAsOf: options.dataAsOf || computed.asOfDate,
    rowCount: options.rowCount === undefined ? computed.portfolio.members.length : options.rowCount,
  }), (sql, params) => tx.query(sql, params));
  if (!publication.published) {
    const error = new Error(`选股质量分区发布失败：${publication.reason || 'unknown'}`);
    error.status = 409;
    throw error;
  }
  return publication;
}

function sameNumberish(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left === null || left === undefined) && (right === null || right === undefined);
  }
  return Number(left) === Number(right);
}

/**
 * 周度受控复用判定（B4-1A / F-13）：**在调用 computeSelection 之前**执行，
 * 只有源 daily 与当前实时轻量水印 100% 相等、策略参数/版本/基础仓位一致、
 * 且源候选与成员完整存在时才命中，从而真正跳过十年 PB 窗口与全池四规则重算。
 * 返回 `{ matched, candidate, currentWatermark, strategyId }`；
 * 未命中时带 `reason` 供 computationReuse 证据使用。
 */
async function resolveWeeklyReuse({ market, asOfDate, strategyCode, params, positionRatio, strategyVersion }, tx) {
  const strategyId = await repo.findStrategyId({ market, strategyCode }, tx);
  if (!strategyId) return { matched: false, reason: 'no_qualified_daily', strategyId: null };
  const knowledgeCutoff = knowledgeCutoffFor(market, asOfDate);
  const candidates = await repo.listReusableDailyRuns(tx, { market, strategyId, asOfDate, knowledgeCutoff });
  if (!candidates.length) return { matched: false, reason: 'no_qualified_daily', strategyId };
  const currentWatermark = await repo.loadComputationInputWatermark({ market, asOfDate, knowledgeCutoff }, tx);
  const currentWatermarkHash = hashOf(currentWatermark);
  const paramsHash = stableHashOf(params || {});
  let sawWatermarkMatch = false;
  let mismatchReason = null;
  for (const candidate of candidates) {
    const manifest = candidate.inputManifest || {};
    // 用 daily 落库时的水印哈希与本次实时重算哈希比对：哈希在两次都由同一序列化函数生成，
    // 不受 JSONB 键顺序影响；缺失水印哈希的旧批次不参与复用。
    const dailyWatermarkHash = manifest.computationInputWatermarkHash || null;
    if (!dailyWatermarkHash || dailyWatermarkHash !== currentWatermarkHash) continue;
    sawWatermarkMatch = true;
    // 同策略代码/版本/参数/基础仓位：任一不符都不能拿源输出冒充本次输入。
    if (manifest.strategyCode && String(manifest.strategyCode) !== strategyCode) {
      mismatchReason = 'strategy_or_position_mismatch'; continue;
    }
    if (manifest.strategyVersion && String(manifest.strategyVersion) !== String(strategyVersion || '')) {
      mismatchReason = 'strategy_or_position_mismatch'; continue;
    }
    if (stableHashOf(manifest.params || {}) !== paramsHash) { mismatchReason = 'strategy_or_position_mismatch'; continue; }
    if (!sameNumberish(candidate.positionRatio, positionRatio)) { mismatchReason = 'strategy_or_position_mismatch'; continue; }
    if (!candidate.computationInputHash || !candidate.computationOutputHash) {
      mismatchReason = 'source_hash_missing'; continue;
    }
    // 源 daily 的候选与成员必须完整存在：候选为空或成员数与 selected_count 不符都不能复用。
    if (!candidate.candidateCount || candidate.candidateCount <= 0) {
      mismatchReason = 'source_daily_incomplete'; continue;
    }
    if (candidate.memberCount !== candidate.selectedCount) {
      mismatchReason = 'source_daily_incomplete'; continue;
    }
    return {
      matched: true, candidate, currentWatermark, strategyId,
      knowledgeCutoff,
    };
  }
  return {
    matched: false,
    reason: sawWatermarkMatch ? (mismatchReason || 'source_daily_incomplete') : 'input_watermark_mismatch',
    currentWatermark,
    strategyId,
  };
}

/** 命中共用时构造最小 computed 形状：只提供建 run/manifest/分区所需字段，不伪造候选或规则结论。 */
function hydrateReusedWeeklyComputed(candidate, { market, asOfDate, strategyCode, params, positionRatio }) {
  const manifest = candidate.inputManifest || {};
  const members = Array.from({ length: Math.max(0, Number(candidate.selectedCount) || 0) }, (_, index) => ({ slotNo: index + 1 }));
  const coverage = Object.assign({}, (manifest.coverage && typeof manifest.coverage === 'object') ? manifest.coverage : {}, {
    universeCount: candidate.universeCount === null || candidate.universeCount === undefined
      ? ((manifest.coverage && manifest.coverage.universeCount) || 0) : candidate.universeCount,
  });
  const quality = Object.assign({}, (manifest.quality && typeof manifest.quality === 'object') ? manifest.quality : {}, {
    pendingCount: candidate.pendingCount,
    universeCount: coverage.universeCount,
    selectedCount: candidate.selectedCount,
  });
  return {
    market,
    asOfDate,
    strategyCode: manifest.strategyCode || strategyCode,
    params: (manifest.params && typeof manifest.params === 'object') ? manifest.params : params,
    positionRatio: candidate.positionRatio === null || candidate.positionRatio === undefined ? positionRatio : candidate.positionRatio,
    valuation: {
      benchmarkCode: candidate.benchmarkCode || manifest.benchmarkCode || null,
      valuationMethod: candidate.valuationMethod || manifest.valuationMethod || null,
      pb: candidate.marketPb,
      pe: candidate.marketPe,
    },
    coverage,
    quality,
    portfolio: { members },
    evaluated: [],
    ranked: [],
    anomalyById: {},
    gate: { eligible: true, status: 'ok' },
    universeEvidence: null,
    reusedFromDailyRunId: candidate.runId,
  };
}

/**
 * 计算并落库（正式季度/每日/每周 / 预览 / 个人测算共用一条路径）。
 * 只有共享非影子且质量通过的 quarterly/daily/weekly 才移动对应渠道的正式发布指针；
 * 影子只保存影子批次（分区由 Runner 另行发布），个人与预览永不发布。
 */
async function computeAndPersist(input, options = {}) {
  const runKind = input.runKind || 'preview';
  if (!['quarterly', 'daily', 'weekly', 'preview', 'personal'].includes(runKind)) {
    const error = new Error('运行类型不合法');
    error.status = 400;
    throw error;
  }
  if (runKind === 'personal' && !input.ownerUsername) {
    const error = new Error('个人测算必须绑定登录用户');
    error.status = 400;
    throw error;
  }
  const isShadow = input.shadow === true || input.isShadow === true;
  if (isShadow && !['daily', 'weekly'].includes(runKind)) {
    const error = new Error('只有每日/每周模式支持影子批次');
    error.status = 400;
    throw error;
  }
  const guard = { guarded: !isShadow && ['quarterly', 'daily', 'weekly'].includes(runKind), market: normalizeMarket(input.market), asOfDate: String(input.asOfDate || ''), periodType: input.periodType || PERIOD_TYPE_OF_KIND[runKind] || 'day' };
  let inputGuardToken = null;
  const beforeCommit = guard.guarded ? (tx) => validateSelectionInputVersion({
    market: guard.market, asOfDate: guard.asOfDate, periodType: guard.periodType, expectedToken: inputGuardToken, tx,
  }) : undefined;
  return withTransaction(async tx => {
    const { market, asOfDate } = guard;
    if (guard.guarded) inputGuardToken = (await readSelectionInputVersion({ market }, tx)).token;
    await assertFormalIntegrity(guard);
    const resolved = resolveSelectionParams(input);
    const strategyVersion = input.strategyVersion || (resolved.isV2 ? 'v2' : STRATEGY_VERSION);
    const positionRatio = PORTFOLIO.clampRatio(input.positionRatio, 1);
    // B4-1A / F-13：非影子 weekly 在调用 computeSelection **之前**先做受控复用判定。
    // 只有同市场/同策略/同目标日/同信息截止/同参数与基础仓位，且实时轻量水印与源 daily 冻结水印
    // 100% 相等、源候选/成员完整时才跳过全市场纯计算；否则完整重算。
    let reusePlan = { matched: false, reason: null };
    if (runKind === 'weekly' && !isShadow) {
      reusePlan = await resolveWeeklyReuse({
        market, asOfDate, strategyCode: resolved.strategyCode, params: resolved.params,
        positionRatio, strategyVersion,
      }, tx);
    }
    // 生产/预览发布路径：名单漂移只留证、不永久阻断发布；回测与审计不经过这里，仍严格。
    const computed = reusePlan.matched
      ? hydrateReusedWeeklyComputed(reusePlan.candidate, {
        market, asOfDate, strategyCode: resolved.strategyCode, params: resolved.params, positionRatio,
      })
      : await computeSelection(Object.assign({}, input, { allowUniverseDrift: true }), tx);
    await assertFormalIntegrity(guard); // 计算完成后复核：期间并发撤回/删数不得带着旧结果落库或发布
    const isV2 = computed.strategyCode === RULES_V2.STRATEGY_CODE_V2;
    const isGraham = computed.strategyCode === GRAHAM_RULES.STRATEGY_CODE_GRAHAM;
    const strategyId = reusePlan.matched
      ? reusePlan.strategyId
      : await repo.upsertStrategy(tx, {
        strategyCode: computed.strategyCode,
        market: computed.market,
        version: strategyVersion,
        formulaVersion: computed.params.formulaVersion,
        adapterVersion: computed.params.adapterVersion,
        riskVersion: computed.params.riskVersion,
        industryVersion: computed.params.industryVersion,
        effectiveFrom: computed.asOfDate,
        parameters: computed.params,
        contentHash: hashOf({ strategy: computed.strategyCode, params: computed.params, version: strategyVersion }),
      });
    // 周期身份：日/周/季由 run_kind 决定；预览与个人不做正式周期发布，但同样记录归属周期便于筛选。
    const periodType = input.periodType || PERIOD_TYPE_OF_KIND[runKind] || 'day';
    const periodKey = input.periodKey || PERIODS.periodKeyOf(periodType, computed.asOfDate);
    const periodRange = periodKey ? PERIODS.periodRangeOf(periodType, periodKey) : null;
    let manifest;
    let inputHash;
    let computationInputHash;
    let computationOutputHash;
    let computationReuse = null;
    let computationInputWatermark = null;
    let computationInputWatermarkHash = null;
    let resolvedSourceDailyRunId = input.sourceDailyRunId || null;
    if (reusePlan.matched) {
      // 命中复用：冻结源 daily 的基础清单与双向哈希，只按本次渠道身份重建 weekly manifest。
      // 不重新计算 computationInputHash/OutputHash——命中前提就是水印 100% 相等且源输出完整。
      const sourceManifest = reusePlan.candidate.inputManifest || {};
      resolvedSourceDailyRunId = reusePlan.candidate.runId;
      computationInputHash = sourceManifest.computationInputHash || reusePlan.candidate.computationInputHash;
      computationOutputHash = sourceManifest.computationOutputHash || reusePlan.candidate.computationOutputHash;
      computationInputWatermark = sourceManifest.computationInputWatermark || reusePlan.currentWatermark;
      computationInputWatermarkHash = sourceManifest.computationInputWatermarkHash
        || (reusePlan.currentWatermark ? hashOf(reusePlan.currentWatermark) : null);
      computationReuse = {
        reused: true,
        skippedComputeSelection: true,
        sourceDailyRunId: reusePlan.candidate.runId,
        sourceComputationInputHash: computationInputHash,
        sourceComputationOutputHash: computationOutputHash,
        sourceKnowledgeCutoff: reusePlan.candidate.knowledgeCutoff,
        computationInputHash,
        computationOutputHash,
        computationInputWatermarkHash,
      };
      const base = Object.assign({}, sourceManifest);
      delete base.quality;
      delete base.coverage;
      delete base.computationInputHash;
      delete base.computationOutputHash;
      delete base.computationReuse;
      delete base.computationInputWatermark;
      delete base.computationInputWatermarkHash;
      // 渠道/用途封装不继承源 daily：V2/格雷厄姆按本次 weekly 身份重建，V1 保持与常规 manifest 一致。
      delete base.strategyCode;
      delete base.precisionPolicyVersion;
      delete base.pbExtremaPolicy;
      delete base.periodType;
      delete base.periodKey;
      delete base.isShadow;
      delete base.settingsHash;
      const manifestExtra = {
        positionRatio: computed.positionRatio,
        industryLimitRatio: computed.params.industryLimitRatio,
        owner: input.ownerUsername || null,
        sourceRunId: input.sourceRunId || null,
      };
      if (isV2 || isGraham) {
        manifestExtra.strategyCode = computed.strategyCode;
        manifestExtra.precisionPolicyVersion = computed.params.precisionPolicyVersion;
        manifestExtra.pbExtremaPolicy = computed.params.pbExtremaPolicy;
        manifestExtra.periodType = periodType;
        manifestExtra.periodKey = periodKey;
        manifestExtra.isShadow = false;
        if (input.settingsHash) manifestExtra.settingsHash = input.settingsHash;
      }
      manifest = Object.assign(base, manifestExtra);
      inputHash = hashOf(manifest);
    } else {
      const manifestExtra = {
        positionRatio: computed.positionRatio,
        industryLimitRatio: computed.params.industryLimitRatio,
        owner: input.ownerUsername || null,
        sourceRunId: input.sourceRunId || null,
      };
      // V1 的输入哈希保持原样（不因 V2 上线漂移）；V2 与格雷厄姆低估额外绑定策略/周期/精度/影子身份。
      if (isV2 || isGraham) {
        manifestExtra.strategyCode = computed.strategyCode;
        manifestExtra.precisionPolicyVersion = computed.params.precisionPolicyVersion;
        manifestExtra.pbExtremaPolicy = computed.params.pbExtremaPolicy;
        if (runKind === 'daily' || runKind === 'weekly') {
          manifestExtra.periodType = periodType;
          manifestExtra.periodKey = periodKey;
          manifestExtra.isShadow = isShadow;
        }
        if (input.settingsHash) manifestExtra.settingsHash = input.settingsHash;
      }
      manifest = manifestOf(computed, manifestExtra);
      inputHash = hashOf(manifest);
      // B4-1A：独立计算语义哈希（排除 run_kind/周期/渠道封装），并把纯计算产物证据哈希一并落库。
      computationInputHash = computationInputHashOf(computed, strategyVersion);
      computationOutputHash = computationOutputHashOf(computed);
      // 轻量水印：daily/weekly 非影子批次落库，供后续 weekly 受控复用严格比对（不跑十年 PB 窗口）。
      if (!isShadow && (runKind === 'daily' || runKind === 'weekly')) {
        computationInputWatermark = await repo.loadComputationInputWatermark({
          market: computed.market, asOfDate: computed.asOfDate,
          knowledgeCutoff: knowledgeCutoffFor(computed.market, computed.asOfDate),
        }, tx);
        computationInputWatermarkHash = hashOf(computationInputWatermark);
      }
      // 周度受控复用未命中（无合格 daily / 水印不符 / 源不完整）：保留可诊断证据，本批完整重算。
      if (runKind === 'weekly' && !isShadow) {
        computationReuse = {
          reused: false,
          skippedComputeSelection: false,
          reason: reusePlan.reason || 'no_qualified_daily',
          computationInputHash,
          computationOutputHash,
          currentWatermark: reusePlan.currentWatermark || null,
          currentWatermarkHash: reusePlan.currentWatermark ? hashOf(reusePlan.currentWatermark) : null,
        };
      }
    }
    // 轻量归档（方案 4.4）：正式季度/每日/每周（含影子）只落入选 ≤30 席候选；
    // 全市场行业计数摘要冻结在 manifest，读取端不再扫全市场候选表。
    const lightArchive = ['quarterly', 'daily', 'weekly'].includes(runKind);
    if (lightArchive) {
      manifest.archiveMode = 'light';
      if (!Array.isArray(manifest.industryIdentityCounts)) {
        manifest.industryIdentityCounts = Array.isArray((reusePlan.matched && reusePlan.candidate.inputManifest || {}).industryIdentityCounts)
          ? reusePlan.candidate.inputManifest.industryIdentityCounts
          : industryIdentityCountsOfEvaluated(computed.evaluated);
      }
    }
    const quarter = input.quarter || quarterOf(computed.asOfDate);
    const ownerSubjectId = input.ownerSubjectId || null;
    // 业务身份范围锁：并发/重试必须在锁内重查内容幂等键；锁外各算一次再让随机失败者退出，
    // 会把正常并发重试当成新 revision 或漏写半个组合（方案 27.7 创建/发布并发闭环）。
    const identityKey = ['stock_selection_run', computed.market, strategyId, runKind, periodType,
      periodKey || '', isShadow ? 'shadow' : 'formal', ownerSubjectId || input.ownerUsername || ''].join(':');
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [identityKey]);
    const existing = await repo.findRunByIdempotencyKey(tx, {
      strategyId, market: computed.market, asOfDate: computed.asOfDate,
      runKind, inputHash, ownerUsername: input.ownerUsername || null,
      ownerSubjectId, periodType, isShadow,
    });
    if (existing) {
      const run = await repo.findRun(existing, tx);
      // 幂等复用同一逻辑 run：仍要保证该渠道质量分区存在（上次可能写失败），
      // 分区发布幂等且不移动指针，这是"复用/重试"路径的完成合同（B01）。
      const reusedPublication = run && run.quality_status === 'passed'
        ? await publishPartitionInTransaction({
          input, tx, runId: existing, computed,
          qualityStatus: run.quality_status, businessStatus: run.business_status, isShadow,
        })
        : null;
      return { runId: existing, reused: true, run, computed, publish: null, datasetPublication: reusedPublication };
    }
    const isFormal = ['quarterly', 'daily', 'weekly'].includes(runKind) && !isShadow;
    const revision = isFormal
      ? await repo.nextRevision(tx, { market: computed.market, quarter, strategyId, periodType, periodKey, runKind })
      : 1;
    const status = reusePlan.matched
      ? {
        executionStatus: 'succeeded',
        qualityStatus: reusePlan.candidate.qualityStatus,
        businessStatus: reusePlan.candidate.businessStatus,
      }
      : statusOf(computed, computed.quality);
    const qualityPublishable = reusePlan.matched
      ? (computed.quality && computed.quality.publishable !== undefined
        ? computed.quality.publishable === true
        : status.qualityStatus === 'passed')
      : computed.quality.publishable;
    const publishable = isFormal && qualityPublishable;
    const computedAt = new Date();
    const runId = await repo.insertRun(tx, {
      strategyId, market: computed.market, runKind, ownerUsername: input.ownerUsername || null,
      quarter: runKind === 'quarterly' ? quarter : null,
      asOfDate: computed.asOfDate, knowledgeCutoff: knowledgeCutoffFor(computed.market, computed.asOfDate),
      executionStatus: status.executionStatus,
      qualityStatus: status.qualityStatus,
      businessStatus: status.businessStatus,
      inputHash, inputManifest: Object.assign(manifest, {
        quality: computed.quality,
        coverage: computed.coverage,
        computationInputHash,
        computationOutputHash,
        computationReuse,
        computationInputWatermark: computationInputWatermark || null,
        computationInputWatermarkHash: computationInputWatermarkHash || null,
      }),
      universeCount: computed.coverage.universeCount,
      pendingCount: computed.quality.pendingCount,
      selectedCount: computed.portfolio.members.length,
      marketPb: computed.valuation.pb, marketPe: computed.valuation.pe,
      benchmarkCode: computed.valuation.benchmarkCode,
      valuationMethod: computed.valuation.valuationMethod,
      positionRatio: computed.positionRatio,
      budgetRatio: input.budgetRatio === undefined ? null : PORTFOLIO.clampRatio(input.budgetRatio, null),
      revision,
      publishedAt: null,
      supersedesRunId: input.supersedesRunId || null,
      requestId: input.requestId || null,
      periodType, periodKey,
      periodStart: periodRange ? periodRange.periodStart : null,
      periodEnd: periodRange ? periodRange.periodEnd : null,
      sourceDailyRunId: resolvedSourceDailyRunId,
      settingsRevision: input.settingsRevision === undefined ? null : input.settingsRevision,
      settingsHash: input.settingsHash || null,
      ownerSubjectId: input.ownerSubjectId || null,
      revisionReason: input.revisionReason || null,
      computedAt,
      isShadow,
    });
    if (reusePlan.matched) {
      // 命中复用：成员与“入选成员候选”从源 daily 原样复制到新 weekly 批次，
      // 保证独立 run_id 且内容对账一致；不再复制全市场被淘汰行（轻量归档）。
      await repo.copyMemberCandidates({ sourceRunId: reusePlan.candidate.runId, targetRunId: runId }, tx);
      await repo.copyMembers({ sourceRunId: reusePlan.candidate.runId, targetRunId: runId }, tx);
    } else {
      const rankedById = new Map(computed.ranked.map(item => [item.instrumentId, item]));
      const rows = computed.evaluated.map(item => {
        const rankedRow = rankedById.get(item.instrumentId) || {};
        return Object.assign({}, item, {
          anomaly: computed.anomalyById[item.instrumentId] || null,
          totalScore: rankedRow.totalScore,
          pbRank: rankedRow.pbRank,
          peRank: rankedRow.peRank,
          dividendRank: rankedRow.dividendRank,
          selectionOrder: rankedRow.selectionOrder,
          rankReady: item.rankReady === true,
          rankBlockReasons: item.rankBlockReasons || [],
        });
      });
      // 轻量归档只保存入选 ≤30 席的候选；全市场被淘汰行由实时筛选引擎按需还原。
      const selectedIds = new Set((computed.portfolio.members || []).map(member => Number(member.instrumentId)));
      await repo.insertCandidates(tx, runId, lightArchive ? rows.filter(row => selectedIds.has(Number(row.instrumentId))) : rows);
      await repo.insertMembers(tx, runId, computed.portfolio.members);
    }
    let publish = null;
    if (publishable) {
      await assertFormalIntegrity(guard); // 移动发布指针前最后复核，写入期间数据变化就整批回滚
      // 指针 CAS：先读当前渠道指针并声明期望值；指针已被别的批次改写就拒绝，不能盲写（AC-04）。
      // 历史季度可能已发布但迁移前没有指针行，此时不声明期望值，仍由 revision 比较与唯一键保护。
      const pointer = await repo.findPublication({
        market: computed.market, strategyId, periodType, periodKey,
      }, tx);
      publish = await repo.publishRun(tx, runId, {
        market: computed.market,
        quarter,
        expectedRunId: pointer ? Number(pointer.run_id) : undefined,
        actor: input.actor || input.ownerUsername || null,
        subjectId: ownerSubjectId,
        slotId: input.slotId || null,
        executionToken: input.executionToken || null,
        reason: input.revisionReason || (isShadow ? 'shadow' : null),
      });
    }
    let datasetPublication = null;
    const shouldPublishDataset = input.datasetPublication
      && (isShadow ? computed.quality.publishable : (publishable && publish && publish.published));
    if (shouldPublishDataset) {
      datasetPublication = await publishPartitionInTransaction({
        input, tx, runId, computed,
        qualityStatus: status.qualityStatus, businessStatus: status.businessStatus, isShadow,
      });
    }
    const run = await repo.findRun(runId, tx);
    return { runId, reused: false, run, computed, publish, periodType, periodKey, isShadow, datasetPublication };
  }, Object.assign({}, options, beforeCommit ? { beforeCommit } : {})).then(async result => {
    // 提交成功后补"可见确认"时刻：事务内 now() 不能冒称对外可见时间（方案 27.7）。
    // 确认失败不能再被静默吞掉：events.visible_at IS NULL 即持久待补证据，调用方必须能看到。
    if (result.publish && result.publish.eventId) {
      try {
        const confirmed = await repo.markPublicationVisible({ runId: result.runId, eventId: result.publish.eventId });
        result.publish.visibleConfirmed = confirmed.ok === true;
        if (!confirmed.ok) {
          console.warn(`[stock-selection] 发布可见确认未落地，run=${result.runId} 留待补`);
        }
      } catch (error) {
        result.publish.visibleConfirmed = false;
        result.publish.visibleConfirmError = error.message;
        console.error(`[stock-selection] 发布可见确认失败，run=${result.runId} 留待补：`, error.message);
      }
    }
    return result;
  });
}

/**
 * 周期自动排队的到期目标（方案 27.6 / 27.8）：
 * - daily：本市场今天开市，且已过工程就绪检查时刻（默认 18:30 上海，DEV-00 需按真实发布时段校准）；
 * - weekly：今天是本周最后一个已确认开市日，且整周日历完整（缺档时不猜，等下一交易日复核）。
 * 这里只给确定性目标，是否已有批次由调用方按 hasPeriodRun 去重，不新建平行任务。
 */
/**
 * 上一个已结束周的周期目标（周一 + 最后开市日）。整周日历缺档时返回 null，不猜 T。
 * 晨间补算与「新策略首次上线回补」共用同一份推导，避免两处算法漂移。
 */
async function previousClosedWeekTarget({ market, today, strategyCode }, tx) {
  const thisMonday = PERIODS.weekMondayOf(today);
  const prevMonday = thisMonday ? PERIODS.shiftDays(thisMonday, -7) : null;
  const prevRange = prevMonday ? PERIODS.periodRangeOf('week', `W:${prevMonday}`) : null;
  if (!prevRange || prevRange.periodEnd >= today) return null;
  const weekRows = await loadPeriodCalendar({
    market, fromDate: prevRange.periodStart, toDate: prevRange.periodEnd,
  }, tx);
  const weekEvidence = PERIODS.calendarEvidenceOf(weekRows.rows, prevRange.periodStart, prevRange.periodEnd);
  const lastOpen = weekEvidence.openDays[weekEvidence.openDays.length - 1] || null;
  if (!weekEvidence.calendarComplete || !lastOpen) return null;
  return { periodType: 'week', periodKey: `W:${prevMonday}`, targetDate: lastOpen, catchup: true, strategyCode: strategyCode || null };
}

async function duePeriodicTargets({ market, now = new Date(), readyHour = 18, strategyCode } = {}, tx) {
  const normalized = normalizeMarket(market);
  const stamp = CoreDate.dateTimeInZone(now, 'Asia/Shanghai');
  if (!stamp) return [];
  const today = stamp.slice(0, 10);
  const readyNow = Number(stamp.slice(11, 13)) >= readyHour;
  const targets = [];
  if (!readyNow) {
    // 非就绪时段（晨间或提前执行）：补"上一个已结束的交易日 + 上一周"，覆盖迟到与跨日补算。
    // 已有批次由调用方 hasPeriodRun 去重，不会重复建槽；整周日历缺档时不猜 T。
    const lookbackStart = PERIODS.shiftDays(today, -20);
    const rows = await loadPeriodCalendar({ market: normalized, fromDate: lookbackStart, toDate: today }, tx);
    const evidence = PERIODS.calendarEvidenceOf(rows.rows, lookbackStart, today);
    const pastDays = evidence.openDays.filter(day => day < today);
    const prevDay = pastDays[pastDays.length - 1] || null;
    if (prevDay) {
      targets.push({ periodType: 'day', periodKey: `D:${prevDay}`, targetDate: prevDay, catchup: true, strategyCode: strategyCode || null });
    }
    const prevWeek = await previousClosedWeekTarget({ market: normalized, today, strategyCode }, tx);
    if (prevWeek) targets.push(prevWeek);
    return targets;
  }
  const dayRows = await loadPeriodCalendar({ market: normalized, fromDate: today, toDate: today }, tx);
  const dayEvidence = PERIODS.calendarEvidenceOf(dayRows.rows, today, today);
  if (dayEvidence.openDays.length === 1) {
    targets.push({ periodType: 'day', periodKey: `D:${today}`, targetDate: today, strategyCode: strategyCode || null });
  }
  const monday = PERIODS.weekMondayOf(today);
  const weekRange = monday ? PERIODS.periodRangeOf('week', `W:${monday}`) : null;
  if (weekRange) {
    const weekRows = await loadPeriodCalendar({
      market: normalized, fromDate: weekRange.periodStart, toDate: weekRange.periodEnd,
    }, tx);
    const weekEvidence = PERIODS.calendarEvidenceOf(weekRows.rows, weekRange.periodStart, weekRange.periodEnd);
    const lastOpen = weekEvidence.openDays[weekEvidence.openDays.length - 1] || null;
    if (weekEvidence.calendarComplete && lastOpen === today) {
      targets.push({ periodType: 'week', periodKey: `W:${monday}`, targetDate: today, strategyCode: strategyCode || null });
    }
  }
  // 新策略首次上线：该策略在该市场还没有任何正式批次时，额外补上一个已结束周。
  // 否则周批次只能等「本周最后一个开市日」，页面在策略上线后最长空白一周——
  // 2026-11-22 格雷厄姆低估上线后正是这样（11-22 是周日，等到 11-27 周五才有周批次）。
  if (strategyCode && await repo.hasNoPeriodRunAtAll({ market: normalized, strategyCode }, tx)) {
    const prevWeek = await previousClosedWeekTarget({ market: normalized, today, strategyCode }, tx);
    if (prevWeek && !targets.some(item => item.periodKey === prevWeek.periodKey)) targets.push(prevWeek);
  }
  return targets;
}

/** 该渠道是否已有正式批次（自动排队去重用）。 */
async function hasPeriodRun(query) {
  return repo.hasPeriodRun(query);
}

/** 季度自动执行：目标日与季度都由交易日历推导，不用执行当天替代。 */
async function runQuarterly({ market, quarter, requestId, strategyVersion, strategyCode, actor, slotId, executionToken }) {
  const normalized = normalizeMarket(market);
  // 缺省季度由最近一个已结束季度解析（管理员不带季度直接点计算也必须有确定目标日）。
  const resolvedQuarter = quarter || (await pendingQuarter({ market: normalized })).quarter;
  if (!resolvedQuarter) {
    return { ok: false, status: 'blocked', reason: 'selection_quarter_unresolved', market: normalized, quarter: null };
  }
  const target = await resolveQuarterTarget({ market: normalized, quarter: resolvedQuarter }, null);
  if (!target.asOfDate) {
    return { ok: false, status: 'blocked', reason: target.reason, market: normalized, quarter };
  }
  // 反馈 F-01：季度正式发布与日/周共用同一份数据完整性门控，数据不齐时不得生成正式组合。
  const readiness = await assessSelectionIntegrity({ market: normalized, asOfDate: target.asOfDate, periodType: 'quarter' });
  if (readiness.ready !== true) return quarterlyNotReadyResponse(readiness, { market: normalized, quarter: resolvedQuarter, asOfDate: target.asOfDate });
  let result;
  try {
    result = await computeAndPersist({
      market: normalized, asOfDate: target.asOfDate, quarter: resolvedQuarter, runKind: 'quarterly',
      requestId, strategyVersion, strategyCode, positionRatio: 1,
      actor, slotId, executionToken,
    });
  } catch (error) {
    if (error && error.code === 'SELECTION_DATA_NOT_READY') return quarterlyNotReadyFromError(error, { market: normalized, quarter: resolvedQuarter, asOfDate: target.asOfDate });
    throw error;
  }
  return {
    ok: true,
    market: normalized,
    quarter: resolvedQuarter,
    quarterDate: target.asOfDate,
    periodType: 'quarter',
    periodKey: result.periodKey || `Q:${resolvedQuarter}`,
    runId: result.runId,
    reused: result.reused,
    qualityStatus: result.run.quality_status,
    businessStatus: result.run.business_status,
    published: !!result.run.published_at,
    selectedCount: Number(result.run.selected_count || 0),
    // 阶段完成裁决需要区分"正式发布 / 市场正常关闭 / 只是预览"，这些证据必须一起返回。
    pendingCount: Number(result.run.pending_count || 0),
    qualityReasons: computedQualityReasons(result),
  };
}

/**
 * 周期目标日：先按周期键（或给定日期所在周期）算起止，再取该周期内最后一个开市日。
 * 整周期休市返回 no_session（运营证据），不改用别的日期凑一次计算（方案 27.6）。
 */
async function resolvePeriodTarget({ market, periodType, date, periodKey }, tx) {
  const normalized = normalizeMarket(market);
  const type = String(periodType || '').toLowerCase();
  if (!PERIODS.PERIOD_TYPES.includes(type)) {
    const error = new Error('周期类型不合法');
    error.status = 400;
    throw error;
  }
  let key = periodKey || null;
  if (!key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      const error = new Error('目标日期参数不合法');
      error.status = 400;
      throw error;
    }
    key = PERIODS.periodKeyOf(type, date);
  }
  const range = key ? PERIODS.periodRangeOf(type, key) : null;
  if (!range) {
    const error = new Error('周期键不合法');
    error.status = 400;
    throw error;
  }
  const calendar = await loadPeriodCalendar({ market: normalized, fromDate: range.periodStart, toDate: range.periodEnd }, tx);
  const evidence = PERIODS.calendarEvidenceOf(calendar.rows, range.periodStart, range.periodEnd);
  const calendarFields = {
    calendarComplete: evidence.calendarComplete,
    missingDates: evidence.missingDates,
    expectedCalendarDays: evidence.expectedCalendarDays,
  };
  // 日历缺档与整周期休市必须分开（方案 27.5 第 1 条 / 27.6）：
  // 只查到几条开市行就当成完整周，会把某一天直接定成周度 T（AC-07）。
  if (calendar.authoritative && !evidence.calendarComplete) {
    return { market: normalized, periodType: type, periodKey: key, ...range, ...calendarFields, asOfDate: null, reason: 'calendar_incomplete' };
  }
  if (!evidence.openDays.length) {
    if (!calendar.authoritative) {
      return { market: normalized, periodType: type, periodKey: key, ...range, ...calendarFields, asOfDate: null, reason: 'calendar_unavailable' };
    }
    // 整周期全休市是运营证据（no_session），不是故障。
    return { market: normalized, periodType: type, periodKey: key, ...range, ...calendarFields, asOfDate: null, reason: 'no_session' };
  }
  const asOfDate = evidence.openDays[evidence.openDays.length - 1];
  // 未结束周期不得提前形成正式结果：T 不能晚于今天（上海），跨T日完成由延迟/补算表达（方案 27.6）。
  const today = CoreDate.todayInZone('Asia/Shanghai');
  if (asOfDate > today) {
    return { market: normalized, periodType: type, periodKey: key, ...range, ...calendarFields, asOfDate: null, reason: 'period_not_finished', targetDate: asOfDate };
  }
  // 日周期必须正好落在交易日，不允许把"周内最后开市日"当成某一天的结果。
  if (type === 'day' && asOfDate !== date && date) {
    return { market: normalized, periodType: type, periodKey: key, ...range, ...calendarFields, asOfDate: null, reason: 'no_session', targetDate: date };
  }
  return { market: normalized, periodType: type, periodKey: key, ...range, ...calendarFields, asOfDate, reason: null };
}

/**
 * 周期日历行：优先取逐日证据（含休市），旧测试替身只提供 loadCalendar 时退回开市日语义，
 * 并标记 authoritative=false —— 非权威证据不得用来断言"日历完整"。
 */
async function loadPeriodCalendar({ market, fromDate, toDate }, tx) {
  if (typeof repo.loadCalendarEvidence === 'function') {
    const rows = await repo.loadCalendarEvidence({ market, fromDate, toDate }, tx);
    return { rows, authoritative: true };
  }
  const days = await repo.loadCalendar({ market, fromDate, toDate }, tx);
  return { rows: (days || []).map(day => ({ trade_date: day, is_open: true })), authoritative: false };
}

/**
 * 每日/每周执行（方案 27.8 的 selection_daily / selection_weekly）。
 * 影子批次（shadow=true）只保存影子结果，不移动正式指针、不写正式分区。
 */
async function runPeriodic(input) {
  const market = normalizeMarket(input.market);
  const periodType = String(input.periodType || '').toLowerCase();
  if (!['day', 'week'].includes(periodType)) {
    const error = new Error('周期类型不合法');
    error.status = 400;
    throw error;
  }
  const shadow = input.shadow === true;
  const strategyCode = normalizeStrategyCode(input.strategyCode);
  const target = await resolvePeriodTarget({ market, periodType, date: input.targetDate || input.date, periodKey: input.periodKey });
  if (!target.asOfDate) {
    return {
      ok: false, status: target.reason === 'no_session' ? 'no_session' : 'blocked',
      reason: target.reason, market, periodType, periodKey: target.periodKey,
      periodStart: target.periodStart, periodEnd: target.periodEnd, shadow, runId: null,
    };
  }
  const runKind = periodType === 'day' ? 'daily' : 'weekly';
  // 前置就绪检查（B1-2）：先按本市场目标日 T 的已发布上游证据判定能不能算。
  // 未就绪时立即返回，不调用 computeSelection、不写 runs/candidates 的 partial 试算批次。
  const readiness = await readinessService.assessPeriodReadiness({
    market, periodType, asOfDate: target.asOfDate, periodKey: target.periodKey,
    // 调用方显式给出的时钟必须透传（回测/回归固定"现在"）；未传时保持就绪模块默认的 new Date()。
    now: input.now,
  });
  if (readiness.ready !== true) {
    return {
      ok: true,
      status: 'not_ready',
      reason: 'selection_not_ready',
      readinessStatus: 'not_ready',
      waitReason: 'selection_not_ready',
      market,
      periodType,
      periodKey: target.periodKey,
      periodStart: target.periodStart,
      periodEnd: target.periodEnd,
      asOfDate: target.asOfDate,
      shadow,
      runId: null,
      reused: false,
      qualityStatus: null,
      businessStatus: null,
      published: false,
      selectedCount: 0,
      pendingCount: 0,
      qualityReasons: [],
      nextCheckAt: readiness.nextCheckAt,
      // 精确缺失分区/域清单：由就绪检查给出，不用"selection 数据集没写"这种结果倒推。
      missingDatasets: readiness.missingDatasets || [],
      missingDomains: readiness.missingDomains || [],
      readinessEvidence: readiness.evidence || {},
      strategyCode,
      datasetPublication: null,
    };
  }
  let result;
  try {
    result = await computeAndPersist({
      market, asOfDate: target.asOfDate, runKind, periodType, periodKey: target.periodKey, shadow, strategyCode,
      requestId: input.requestId, actor: input.actor || null, slotId: input.slotId || null,
      executionToken: input.executionToken || null, positionRatio: 1,
      sourceDailyRunId: input.sourceDailyRunId || null,
      // 质量分区回调必须原样下沉到 computeAndPersist（否则 Runner 传入的 datasetPublication 被丢弃，B01）。
      datasetPublication: input.datasetPublication || null,
      ownerSubjectId: input.ownerSubjectId || null,
    });
  } catch (error) {
    if (error && error.code === 'SELECTION_DATA_NOT_READY') return periodicNotReadyFromError(error, { market, periodType, target, shadow, strategyCode });
    throw error;
  }
  const quality = (result.run && result.run.input_manifest && result.run.input_manifest.quality) || {};
  const readinessStatus = result.run && result.run.quality_status === 'passed' ? 'ready' : 'not_ready';
  return {
    ok: true,
    status: result.run && result.run.quality_status === 'passed' ? 'succeeded' : 'partial',
    market,
    periodType,
    periodKey: target.periodKey,
    periodStart: target.periodStart,
    periodEnd: target.periodEnd,
    asOfDate: target.asOfDate,
    shadow,
    runId: result.runId,
    reused: result.reused,
    qualityStatus: result.run.quality_status,
    businessStatus: result.run.business_status,
    published: !!result.run.published_at,
    selectedCount: Number(result.run.selected_count || 0),
    pendingCount: Number(result.run.pending_count || 0),
    qualityReasons: computedQualityReasons(result),
    readinessStatus,
    quality,
    strategyCode,
    // B4-1A 周度受控复用证据：命中来源 daily 与双向哈希由 input_manifest 原样回传，便于任务与验收核对。
    sourceDailyRunId: result.run ? result.run.source_daily_run_id : null,
    computationReuse: (result.run && result.run.input_manifest && result.run.input_manifest.computationReuse) || null,
    computationInputHash: (result.run && result.run.input_manifest && result.run.input_manifest.computationInputHash) || null,
    computationOutputHash: (result.run && result.run.input_manifest && result.run.input_manifest.computationOutputHash) || null,
    // 分区发布结果必须回传：Runner 用它判定 stageComplete 与失败原因，不能只报 published。
    datasetPublication: result.datasetPublication || null,
  };
}

/** 当前周期就绪概览：供 /markets 说明"本周/今日是否已就绪"，不用 daily 冒充 weekly。 */
async function periodStatus({ market, periodType, strategyCode, date }) {
  const normalized = normalizeMarket(market);
  const type = String(periodType || 'week').toLowerCase();
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
    ? String(date)
    : CoreDate.todayInZone('Asia/Shanghai');
  const periodKey = PERIODS.periodKeyOf(type, today);
  const range = periodKey ? PERIODS.periodRangeOf(type, periodKey) : null;
  const code = normalizeStrategyCode(strategyCode);
  const strategyId = await repo.findStrategyId({ market: normalized, strategyCode: code });
  const latest = await repo.latestPublishedRun({ market: normalized, strategyId, periodType: type });
  const target = await resolvePeriodTarget({ market: normalized, periodType: type, date: today });
  return {
    market: normalized,
    periodType: type,
    periodKey,
    periodStart: range ? range.periodStart : null,
    periodEnd: range ? range.periodEnd : null,
    strategyCode: code,
    asOfDate: target.asOfDate,
    readinessStatus: target.asOfDate ? 'calendar_ready' : 'not_ready',
    readinessReason: target.reason || null,
    // "本周待就绪 + 最近一次历史正式结果日期"是页面必须能同时看到的两件事（方案 27.6）。
    latest: latest ? {
      runId: Number(latest.run_id),
      periodType: latest.period_type || 'quarter',
      periodKey: latest.period_key || (latest.quarter ? `Q:${latest.quarter}` : null),
      asOfDate: latest.as_of_date,
      revision: Number(latest.revision || 1),
      selectedCount: Number(latest.selected_count || 0),
      publishedAt: latest.published_at,
    } : null,
    samePeriodPublished: Boolean(latest && latest.period_key === periodKey),
  };
}

// 质量裁决的阻断原因随批次落库在 input_manifest.quality，这里只做安全读取。
function computedQualityReasons(result) {
  const manifest = result && result.run && result.run.input_manifest;
  const quality = manifest && manifest.quality;
  return (quality && Array.isArray(quality.reasons)) ? quality.reasons : [];
}

/** 该季度是否已有可核验的完成终态（R5-03）：走仓储存在性查询，不受列表分页影响。 */
async function hasCompletedQuarter({ market, quarter }) {
  if (!quarter) return false;
  return repo.hasCompletedQuarterRun({ market: normalizeMarket(market), quarter });
}

/** 该市场待生成的最近一个完整季度（用于自动排队）。 */
async function pendingQuarter({ market, now }) {
  const normalized = normalizeMarket(market);
  // 业务日按上海时区取，不用 UTC 截日（INC-0032 口径）。
  const today = typeof now === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(now)
    ? now
    : CoreDate.todayInZone('Asia/Shanghai', now instanceof Date ? now : new Date());
  const currentQuarter = quarterOf(today);
  const currentEnd = quarterEndDate(currentQuarter);
  const previousQuarter = today <= currentEnd ? previousQuarterOf(currentQuarter) : currentQuarter;
  return { quarter: previousQuarter, quarterEnd: quarterEndDate(previousQuarter) };
}

function previousQuarterOf(quarter) {
  const match = /^(\d{4})Q([1-4])$/.exec(quarter);
  const year = Number(match[1]);
  const q = Number(match[2]);
  if (q === 1) return `${year - 1}Q4`;
  return `${year}Q${q - 1}`;
}

/**
 * 市场概览：指数 PB/PE（仅展示）、准入结论与当前周期就绪情况。
 * V2 的 ready 只看"本周期是否有正式结果"，不再依赖指数 PB（方案 27.3）；
 * 同时单独给出每日/每周状态，"本周未就绪"不能拿 daily 结果顶替。
 */
async function getMarkets({ strategyCode, periodType } = {}) {
  const code = normalizeStrategyCode(strategyCode);
  const isV2 = code === RULES_V2.STRATEGY_CODE_V2;
  const params = isV2 ? RULES_V2.V2_PARAMS : RULES.DEFAULT_PARAMS;
  const requestedPeriodType = ['day', 'week', 'quarter'].includes(String(periodType || '').toLowerCase())
    ? String(periodType).toLowerCase() : null;
  const activePeriodType = requestedPeriodType || (isV2 ? 'week' : 'quarter');
  const markets = await Promise.all(['CN', 'HK'].map(async market => {
    const config = repo.MARKET_CONFIG[market];
    // 页面只读库：取该指数最近一条可用估值日期，不触发任何外部采集；CN/HK 及内部独立只读并发执行。
    const [latest, strategyId] = await Promise.all([
      repo.loadLatestMarketValuation({ market }),
      repo.findStrategyId({ market, strategyCode: code }),
    ]);
    const gate = isV2 ? RULES_V2.evaluateMarketGateV2(latest) : RULES.evaluateMarketGate(latest, params);
    const [published, weekly, daily] = await Promise.all([
      repo.latestPublishedRun({ market, strategyId, periodType: activePeriodType }),
      isV2 ? periodStatus({ market, periodType: 'week', strategyCode: code }).catch(() => null) : Promise.resolve(null),
      isV2 ? periodStatus({ market, periodType: 'day', strategyCode: code }).catch(() => null) : Promise.resolve(null),
    ]);
    // 就绪 = 已激活策略在本周期有正式结果；指数 PB 是否合格不再是条件。
    const ready = isV2 ? !!published : (gate.eligible && !!published);
    const selectedPeriodStatus = activePeriodType === 'day' ? daily : activePeriodType === 'week' ? weekly : null;
    return {
      market,
      label: MARKET_LABEL[market],
      benchmarkCode: config.benchmarkCode,
      benchmarkLabel: market === 'CN' ? '中证全指' : '恒生指数',
      valuationMethod: 'market_cap_weighted',
      valuationMethodLabel: '总市值加权',
      // 页面名称必须写清是"市场代理"，不能标成精确全市场整体 PB（方案 3.2）。
      proxyLabel: market === 'CN' ? '中证全指PB（A股市场代理）' : '恒生指数PB（港股市场代理）',
      asOfDate: latest.tradeDate,
      // 前端首次进入实时模式时优先使用最近可用估值日，避免盘中/周末把当天误算成 PB 缺口。
      latestAsOfDate: latest.tradeDate,
      latestValuationDate: latest.tradeDate,
      latestPublishedDate: published ? (published.as_of_date || null) : null,
      pb: latest.pb,
      pe: latest.pe,
      sourceCode: latest.sourceCode,
      gate,
      // V2 明确标注指数估值只作参考，不参与是否配置（用户可见文案见方案 27.15）。
      marketValuationRole: isV2 ? 'display_only' : 'gate',
      referencePosition: RULES.referencePositionForPb(latest.pb),
      latestRun: published,
      ready,
      activePeriodType,
      selectedPeriodStatus,
      weekly,
      daily,
    };
  }));
  return { markets, params, strategyCode: code, activePeriodType };
}

async function getRun(runId) {
  const run = await repo.findRun(runId);
  if (!run) return null;
  return run;
}

// 个人生成与旧结果解释复用同一份冻结候选投影，不重算基础资格/排名。
function personalPortfolioOf(rows, { positionRatio, params, exclusion, legacyIndustryCodes = [] }) {
  const anomalyById = {};
  const ranked = rows.filter(row => row.filter_status === RULES.STATUS.PASS).map(row => {
    const detail = row.detail || {};
    const anomaly = detailAnomalyOf(row);
    if (anomaly) anomalyById[Number(row.instrument_id)] = anomaly;
    return {
      instrumentId: Number(row.instrument_id), code: row.code, name: row.name,
      companyId: row.company_id === null ? null : Number(row.company_id),
      currentPb: row.current_pb === null ? null : Number(row.current_pb),
      currentPe: row.current_pe === null ? null : Number(row.current_pe),
      dividendYield: row.dividend_yield === null ? null : Number(row.dividend_yield),
      profitStatus: row.ttm_profit_status || row.profit_status,
      ttmProfitStatus: row.ttm_profit_status || row.profit_status,
      filterStatus: row.filter_status,
      rankReady: row.rank_ready === null || row.rank_ready === undefined ? detail.rankReady !== false : row.rank_ready === true,
      selectionOrder: row.selection_order,
      industry: row.industry_code ? { code: row.industry_code, name: row.industry_name, system: row.industry_system, version: row.industry_version } : null,
    };
  });
  return PORTFOLIO.buildPortfolio({ ranked, anomalyById, positionRatio, params,
    excludedInstrumentIds: exclusion.instrumentIds, excludedIndustryKeys: exclusion.industryKeys,
    excludedIndustryCodes: legacyIndustryCodes });
}

function personalSelectionOutcomes(portfolio) {
  return (portfolio.skipped || []).map(item => ({ instrumentId: Number(item.instrumentId), reason: item.reason }))
    .concat((portfolio.watchlist || []).map(item => ({ instrumentId: Number(item.instrumentId), reason: 'zero_position' })));
}

async function personalSelectionContext(run) {
  const manifest = run.input_manifest || {};
  const settings = manifest.settingsSnapshot || {};
  const exclusion = exclusionOf(settings, run.market);
  if (Array.isArray(manifest.excludedInstrumentIds)) exclusion.instrumentIds = manifest.excludedInstrumentIds.map(Number);
  if (Array.isArray(manifest.excludedIndustryKeys)) exclusion.industryKeys = manifest.excludedIndustryKeys;
  // 旧版按代码过滤的批次按其原冻结载荷解释，不把新完整身份语义套回旧结果。
  const legacyIndustryCodes = !Array.isArray(manifest.excludedIndustryKeys) && Array.isArray(manifest.excludedIndustryCodes)
    ? manifest.excludedIndustryCodes.map(String) : [];
  const selected = new Set((await repo.listMembers(run.run_id)).map(row => Number(row.instrument_id)));
  const frozen = run.input_manifest && run.input_manifest.portfolio;
  let outcomes = frozen && frozen.selectionOutcomes;
  if (!Array.isArray(outcomes) && run.position_ratio !== null && run.position_ratio !== undefined) {
    // 历史个人结果没有原因摘要：只读其已复制的冻结候选，复用原席位规则回放，不写回旧快照。
    const rows = await repo.listCandidatesForProjection({ runId: run.run_id });
    const replay = personalPortfolioOf(rows, {
      positionRatio: Number(run.position_ratio), params: run.parameters || {}, exclusion, legacyIndustryCodes,
    });
    // 历史算法不一致时不编造具体原因，实际成员始终以该快照落库结果为准。
    const sameMembers = replay.members.length === selected.size && replay.members.every(item => selected.has(Number(item.instrumentId)));
    outcomes = sameMembers ? personalSelectionOutcomes(replay) : [];
  }
  return { exclusion, selected, legacyIndustryCodes, outcomes: new Map((outcomes || []).map(item => [Number(item.instrumentId), item.reason])) };
}

function withPersonalSelection(row, context) {
  const { exclusion, selected, outcomes, legacyIndustryCodes } = context;
  const industry = row.industry_code ? {
    code: row.industry_code, system: row.industry_system, version: row.industry_version,
  } : null;
  const industryKey = industry ? PORTFOLIO.industryIdentityKey(industry) : null;
  const byStock = exclusion.instrumentIds.includes(Number(row.instrument_id));
  const byIndustry = !!industryKey && (exclusion.industryKeys.includes(industryKey) || legacyIndustryCodes.includes(String(row.industry_code)));
  const reasons = [];
  if (byStock) reasons.push('user_excluded_instrument');
  if (byIndustry) reasons.push('user_excluded_industry');
  const isSelected = selected.has(Number(row.instrument_id));
  const ruleReason = row.filter_status === RULES.STATUS.FAIL ? 'rule_not_passed'
    : row.filter_status === RULES.STATUS.NOT_APPLICABLE ? 'rule_not_evaluable'
      : row.filter_status === RULES.STATUS.RISK ? 'risk_held'
        : row.filter_status !== RULES.STATUS.PASS ? 'rule_or_data_pending' : 'not_selected';
  return Object.assign(row, {
    personalExcluded: reasons.length > 0,
    personalExclusionReasons: reasons,
    personalSelected: isSelected,
    personalStatus: isSelected ? 'selected' : (reasons.length ? 'excluded' : 'not_selected'),
    personalNonSelectionReasons: isSelected ? [] : reasons.length ? reasons : [outcomes.get(Number(row.instrument_id)) || ruleReason],
  });
}

function industryIdentityCountsOfEvaluated(evaluated) {
  const map = new Map();
  (evaluated || []).forEach(item => {
    const industry = item && item.industry;
    if (!industry || !industry.code) return;
    const key = [industry.system || '', industry.version || '', String(industry.code)].join('::');
    const entry = map.get(key) || {
      code: String(industry.code), name: industry.name || null,
      system: industry.system || null, version: industry.version || null, affectedCount: 0,
    };
    entry.affectedCount += 1;
    map.set(key, entry);
  });
  return Array.from(map.values());
}

function industryIdentityCountsOfProjectionRows(rows) {
  const map = new Map();
  (rows || []).forEach(row => {
    if (!row || !row.industry_code) return;
    const key = [row.industry_system || '', row.industry_version || '', String(row.industry_code)].join('::');
    const entry = map.get(key) || {
      code: String(row.industry_code), name: row.industry_name || null,
      system: row.industry_system || null, version: row.industry_version || null, affectedCount: 0,
    };
    entry.affectedCount += 1;
    map.set(key, entry);
  });
  return Array.from(map.values());
}

/**
 * 按需明细（方案 §3.1.2）：只保存 compactCandidateDetail 真正读取的字段，
 * 行本身首次需要 detail 时再生成。来源放在 WeakMap，不挂到行对象上，
 * 避免分页/序列化把内部引用带出去；行被浅拷贝时由 cloneRowWithDetailSource 显式继承。
 */
const rowDetailSources = new WeakMap();
// 实时漏斗提前剪枝/延迟年度分红的非 PASS 行水合元数据与单飞锁（均用 WeakMap，不污染行 JSON）。
const deferredRowHydrationMeta = new WeakMap();
const entryHydrationInflight = new WeakMap();

function screenLazyDetailEnabled() {
  return String(process.env.SCREEN_LAZY_DETAIL || '') === '1';
}

/**
 * 按需水合（仅针对漏斗剪枝/未读年度分红的非 PASS 行）：
 * - 当当前页或单股详情命中延迟水合行时，通过 computeSelection({ restrictCodes }) 只补算这批 ≤50 只标的，
 *   原地回填完整字段与 detail，并带按 entry + code 的并发单飞去重；
 * - 已水合或 PASS 行直接跳过（0 SQL）。
 */
async function hydrateProjectionRows(entry, targetRows) {
  if (!entry || !Array.isArray(targetRows) || !targetRows.length) return;
  let inflightMap = entryHydrationInflight.get(entry);
  if (!inflightMap) {
    inflightMap = new Map();
    entryHydrationInflight.set(entry, inflightMap);
  }
  const waitPromises = [];
  const toFetch = [];
  const seen = new Set();
  for (const row of targetRows) {
    if (!row || !deferredRowHydrationMeta.has(row)) continue;
    const code = String(row.code || '').toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const existing = inflightMap.get(code);
    if (existing) {
      waitPromises.push(existing);
    } else {
      toFetch.push({ row, code });
    }
  }
  if (toFetch.length) {
    const codes = toFetch.map(item => item.row.code);
    const batchPromise = (async () => {
      const readExecutor = createReadOnlyTimeoutExecutor(screenStatementTimeoutMs(), { workMem: screenLocalWorkMem() });
      const hydrated = await computeSelection({
        market: entry.market,
        asOfDate: entry.asOfDate,
        strategyCode: entry.strategyCode,
        positionRatio: 1,
        restrictCodes: codes,
        writeUniverseArtifact: false,
        allowUniverseDrift: true,
        queryConcurrency: screenQueryConcurrency(),
      }, readExecutor);
      const hydratedRows = projectionRowsOfComputed(hydrated, { lazyDetail: false });
      const byInstrumentId = new Map(hydratedRows.map(item => [Number(item.instrument_id), item]));
      for (const { row } of toFetch) {
        const fresh = byInstrumentId.get(Number(row.instrument_id));
        if (fresh) {
          const keepRank = {
            pb_rank: row.pb_rank,
            pe_rank: row.pe_rank,
            dividend_rank: row.dividend_rank,
            total_score: row.total_score,
            selection_order: row.selection_order,
          };
          Object.assign(row, fresh, keepRank);
          rowDetailSources.delete(row);
        }
        deferredRowHydrationMeta.delete(row);
      }
    })().finally(() => {
      toFetch.forEach(({ code }) => {
        if (inflightMap.get(code) === batchPromise) inflightMap.delete(code);
      });
    });
    toFetch.forEach(({ code }) => inflightMap.set(code, batchPromise));
    waitPromises.push(batchPromise);
  }
  if (waitPromises.length) await Promise.all(waitPromises);
}

function detailSourceOf(item, anomaly) {
  return {
    detail: item.detail || null,
    rules: item.rules || {},
    anomaly: anomaly || null,
    rankReady: item.rankReady !== false,
    rankBlockReasons: item.rankBlockReasons || [],
    riskStatus: item.riskStatus || null,
    valuationStatus: item.valuationStatus,
    valuationPassReason: item.valuationPassReason,
    ttmEvidenceRef: item.ttmEvidenceRef || null,
    ttmStatusBasis: item.ttmStatusBasis || null,
    filterStatus: item.filterStatus,
  };
}

/** 幂等生成单行 detail；已生成或来源不可用时直接返回。 */
function ensureRowDetail(row) {
  if (!row) return null;
  if (row.detail) return row.detail;
  const source = rowDetailSources.get(row);
  if (!source) return null;
  const detail = repo.compactCandidateDetail(source);
  row.detail = detail;
  rowDetailSources.delete(row);
  return detail;
}

/** 组合构建只需要年度异常结论，不能因为 detail 尚未生成而丢掉异常。 */
function detailAnomalyOf(row) {
  if (row && row.detail && row.detail.anomaly) return row.detail.anomaly;
  const source = row && rowDetailSources.get(row);
  return (source && source.anomaly) || null;
}

/** 把一次纯计算快照压成与仓储 listCandidates 同形的行，供实时分页/单股详情共用。 */
function projectionRowsOfComputed(computed, options = {}) {
  const rankedById = new Map((computed.ranked || []).map(item => [Number(item.instrumentId), item]));
  const anomalyById = computed.anomalyById || {};
  const lazyDetail = options.lazyDetail === undefined ? screenLazyDetailEnabled() : options.lazyDetail === true;
  const deferredIds = computed && computed.deferredHydrationIds instanceof Set ? computed.deferredHydrationIds : null;
  const rows = (computed.evaluated || []).map(item => {
    const instrumentId = Number(item.instrumentId);
    const rankedRow = rankedById.get(instrumentId) || {};
    const anomaly = anomalyById[instrumentId] || item.anomaly || null;
    const source = detailSourceOf(item, anomaly);
    const pbWindow = (item.detail && item.detail.pbWindow) || {};
    const industry = item.industry || null;
    const row = {
      instrument_id: instrumentId,
      company_id: item.companyId === null || item.companyId === undefined ? null : Number(item.companyId),
      code: item.code,
      name: item.name || null,
      industry_code: industry ? industry.code : null,
      industry_name: industry ? industry.name : null,
      industry_system: industry ? industry.system : null,
      industry_version: industry ? industry.version : null,
      current_pb: item.currentPb === undefined ? null : item.currentPb,
      historical_pb_max: item.historicalPbMax === undefined ? null : item.historicalPbMax,
      historical_pb_min: item.historicalPbMin === undefined ? null : item.historicalPbMin,
      current_pe: item.currentPe === undefined ? null : item.currentPe,
      profit_status: item.profitStatus || null,
      dividend_yield: item.dividendYield === undefined ? null : item.dividendYield,
      equity_amount: item.equityAmount === undefined ? null : item.equityAmount,
      equity_currency: item.equityCurrency || null,
      equity_cny: item.equityCny === undefined ? null : item.equityCny,
      fx_rate: item.fxRate === undefined ? null : item.fxRate,
      fx_date: item.fxDate || null,
      pb_rank: rankedRow.pbRank === undefined ? (item.pbRank === undefined ? null : item.pbRank) : rankedRow.pbRank,
      pe_rank: rankedRow.peRank === undefined ? (item.peRank === undefined ? null : item.peRank) : rankedRow.peRank,
      dividend_rank: rankedRow.dividendRank === undefined ? (item.dividendRank === undefined ? null : item.dividendRank) : rankedRow.dividendRank,
      total_score: rankedRow.totalScore === undefined ? (item.totalScore === undefined ? null : item.totalScore) : rankedRow.totalScore,
      selection_order: rankedRow.selectionOrder === undefined ? (item.selectionOrder === undefined ? null : item.selectionOrder) : rankedRow.selectionOrder,
      filter_status: item.filterStatus,
      data_quality_status: item.dataQualityStatus || 'partial',
      exclusion_reasons: item.exclusionReasons || [],
      pb_positive_extrema_ratio: item.pbPositiveExtremaRatio === undefined ? null : item.pbPositiveExtremaRatio,
      pb_pe_product: item.pbPeProduct === undefined ? null : item.pbPeProduct,
      valuation_status: item.valuationStatus === undefined ? null : item.valuationStatus,
      valuation_pass_reason: item.valuationPassReason === undefined ? null : item.valuationPassReason,
      ttm_profit_status: item.ttmProfitStatus || null,
      rank_ready: item.rankReady === undefined ? null : item.rankReady === true,
      rank_block_reasons: item.rankBlockReasons || [],
      pb_covered_days: pbWindow.coveredDays === undefined ? null : pbWindow.coveredDays,
      pb_expected_days: pbWindow.expectedDays === undefined ? null : pbWindow.expectedDays,
      pb_gap_days: pbWindow.gapDays === undefined ? null : pbWindow.gapDays,
      pb_history_years: pbWindow.historyYears === undefined ? null : pbWindow.historyYears,
      detail: null,
    };
    if (lazyDetail && !repo.candidateDetailNeedsAnnualTrim(source)) {
      rowDetailSources.set(row, source);
    } else {
      // 会被裁掉 annual.years 的淘汰/风险股必须立即复用现行裁剪与指纹，
      // 否则 lazy 会把完整年史留在缓存里（20 键反例 heap +50%）。
      row.detail = repo.compactCandidateDetail(source);
    }
    if (deferredIds && deferredIds.has(instrumentId)) {
      deferredRowHydrationMeta.set(row, { code: row.code, instrumentId });
    }
    return row;
  });
  return rows;
}

function rankedPortfolioItemOf(row) {
  return {
    instrumentId: Number(row.instrument_id),
    code: row.code,
    name: row.name || null,
    companyId: row.company_id === null || row.company_id === undefined ? null : Number(row.company_id),
    currentPb: row.current_pb === null || row.current_pb === undefined ? null : Number(row.current_pb),
    currentPe: row.current_pe === null || row.current_pe === undefined ? null : Number(row.current_pe),
    dividendYield: row.dividend_yield === null || row.dividend_yield === undefined ? null : Number(row.dividend_yield),
    profitStatus: row.profit_status,
    ttmProfitStatus: row.ttm_profit_status || row.profit_status,
    filterStatus: row.filter_status,
    rankReady: row.rank_ready === null || row.rank_ready === undefined
      ? !(row.detail && row.detail.rankReady === false) : row.rank_ready === true,
    selectionOrder: row.selection_order,
    industry: row.industry_code ? {
      code: row.industry_code, name: row.industry_name,
      system: row.industry_system, version: row.industry_version,
    } : null,
  };
}

function grahamPortfolioOfEntry(entry, exclusion, positionRatio) {
  const excludedIds = new Set((exclusion.instrumentIds || []).map(Number));
  const excludedCodes = new Set((exclusion.industryCodes || []).map(String));
  const excludedKeys = new Set((exclusion.industryKeys || []).map(String));
  const ranked = entry.rows
    .filter(row => row.filter_status === RULES.STATUS.PASS && row.total_score !== null && row.total_score !== undefined)
    .slice()
    .sort((a, b) => {
      const diff = Number(b.total_score) - Number(a.total_score);
      if (diff !== 0) return diff;
      return String(a.code || '').localeCompare(String(b.code || ''));
    });
  const selected = [];
  for (const row of ranked) {
    if (selected.length >= Number(entry.params.slotsPerMarket || 30)) break;
    if (excludedIds.has(Number(row.instrument_id))) continue;
    if (row.industry_code && (excludedCodes.has(String(row.industry_code))
      || excludedKeys.has(PORTFOLIO.industryIdentityKey({ code: row.industry_code, system: row.industry_system, version: row.industry_version })))) continue;
    selected.push(rankedPortfolioItemOf(row));
  }
  return PORTFOLIO.buildSelectedPortfolio({
    selected,
    positionRatio,
    slots: Number(entry.params.slotsPerMarket || 30),
    params: entry.params,
  });
}

function portfolioOfEntry(entry, exclusion = {}, positionRatio = 1) {
  if (entry.strategyCode === GRAHAM_RULES.STRATEGY_CODE_GRAHAM) {
    return grahamPortfolioOfEntry(entry, exclusion, positionRatio);
  }
  const ranked = entry.rows.filter(row => row.filter_status === RULES.STATUS.PASS).map(rankedPortfolioItemOf);
  const anomalyById = {};
  entry.rows.forEach(row => {
    const anomaly = detailAnomalyOf(row);
    if (anomaly) anomalyById[Number(row.instrument_id)] = anomaly;
  });
  return PORTFOLIO.buildPortfolio({
    ranked,
    anomalyById,
    positionRatio,
    slots: Number(entry.params.slotsPerMarket || 30),
    industryLimitRatio: entry.params.industryLimitRatio,
    params: entry.params,
    excludedInstrumentIds: exclusion.instrumentIds || null,
    excludedIndustryKeys: exclusion.industryKeys || null,
    excludedIndustryCodes: exclusion.industryCodes || null,
  });
}

function paginateScreenEntry(entry, { limit = 50, offset = 0, filterStatus = null, orderBy = 'rank' } = {}) {
  let rows = entry.rows;
  if (filterStatus) rows = rows.filter(row => row.filter_status === filterStatus);
  const sorted = rows.slice().sort((a, b) => {
    if (orderBy === 'code') return String(a.code || '').localeCompare(String(b.code || ''));
    const left = a.selection_order === null || a.selection_order === undefined ? 100000 : Number(a.selection_order);
    const right = b.selection_order === null || b.selection_order === undefined ? 100000 : Number(b.selection_order);
    if (left !== right) return left - right;
    return String(a.code || '').localeCompare(String(b.code || ''));
  });
  const safeLimit = Math.max(0, Number(limit) || 0);
  const safeOffset = Math.max(0, Number(offset) || 0);
  return { rows: sorted.slice(safeOffset, safeOffset + safeLimit), total: sorted.length };
}


function candidateExtraNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 给当前页候选补 4 列展示数据（线上反馈 #291）：当前股价（港股按港元）、
 * 最新完整年度 ROE/ROA、当前 PB 近十年百分位。只读已落库事实、只作用于返回页，
 * 不改选股规则、评分、发布判据或落库内容。
 */
const CANDIDATE_EXTRAS_CACHE = new Map();
const CANDIDATE_EXTRAS_CACHE_MAX = 4000;

function clearCandidateExtrasCache() {
  CANDIDATE_EXTRAS_CACHE.clear();
}

function extrasCacheKey(cacheKey, market, asOfDate, instrumentId, currentPb) {
  const pbKey = currentPb === null || currentPb === undefined ? '' : Number(currentPb).toFixed(6);
  return `${cacheKey}|${market}|${asOfDate}|${instrumentId}|${pbKey}`;
}

function setExtrasCacheEntry(key, value) {
  if (CANDIDATE_EXTRAS_CACHE.size >= CANDIDATE_EXTRAS_CACHE_MAX) {
    const oldest = CANDIDATE_EXTRAS_CACHE.keys().next().value;
    if (oldest !== undefined) CANDIDATE_EXTRAS_CACHE.delete(oldest);
  }
  CANDIDATE_EXTRAS_CACHE.set(key, value);
}

async function attachCandidateExtras(candidates, { market, asOfDate, cacheKey = null } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length || !market || !asOfDate) return list;
  const currency = market === 'HK' ? 'HKD' : 'CNY';
  const useCache = Boolean(cacheKey);
  const missingById = new Map();
  const cachedById = new Map();
  list.forEach(item => {
    const id = Number(item && item.instrumentId);
    if (!Number.isFinite(id)) return;
    const pb = candidateExtraNumber(item.currentPb);
    if (useCache) {
      const ck = extrasCacheKey(cacheKey, market, asOfDate, id, pb);
      if (CANDIDATE_EXTRAS_CACHE.has(ck)) {
        cachedById.set(String(id), CANDIDATE_EXTRAS_CACHE.get(ck));
        return;
      }
    }
    if (!missingById.has(id)) missingById.set(id, pb);
  });
  const instrumentIds = Array.from(missingById.keys());
  if (instrumentIds.length) {
    const pbPairs = [];
    missingById.forEach((pb, id) => {
      if (pb !== null && pb > 0) pbPairs.push({ id, pb });
    });
    const windowStart = shiftYears(asOfDate, 10);
    const [indicatorRows, percentileRows, closeRows, marketCapRows] = await requestTiming.measure('screen_extras_total', () => Promise.all([
      requestTiming.measure('screen_extras_indicators', () => repo.loadCandidateIndicatorAnnual({ instrumentIds, asOfDate })),
      pbPairs.length ? requestTiming.measure('screen_extras_pb_pct', () => repo.loadCandidatePbPercentiles({
        instrumentIds: pbPairs.map(pair => pair.id), currentPbPairs: pbPairs.map(pair => pair.pb), market, windowStart, asOfDate,
      })) : Promise.resolve([]),
      requestTiming.measure('screen_extras_closes', () => repo.loadCandidateLatestCloses({ instrumentIds, asOfDate })),
      typeof repo.loadCandidateLatestMarketCaps === 'function'
        ? requestTiming.measure('screen_extras_mc', () => repo.loadCandidateLatestMarketCaps({ instrumentIds, asOfDate }))
        : Promise.resolve([]),
    ]));
    const indicator = new Map();
    indicatorRows.forEach(row => indicator.set(String(row.instrument_id) + '|' + row.metric_code, row));
    const percentileById = new Map();
    percentileRows.forEach(row => percentileById.set(String(row.instrument_id), row));
    const closeById = new Map();
    closeRows.forEach(row => closeById.set(String(row.instrument_id), candidateExtraNumber(row.close)));
    const marketCapById = new Map();
    (marketCapRows || []).forEach(row => marketCapById.set(String(row.instrument_id), row));
    missingById.forEach((pb, numId) => {
      const id = String(numId);
      const mcRow = marketCapById.get(id);
      const pct = percentileById.get(id);
      const positive = pct ? Number(pct.positive_days || 0) : 0;
      const atOrBelow = pct ? Number(pct.at_or_below_days || 0) : 0;
      const computed = {
        latestClose: closeById.has(id) ? closeById.get(id) : null,
        repoMc: mcRow ? candidateExtraNumber(mcRow.total_market_cap) : null,
        mcCurrency: (mcRow && mcRow.currency_code ? String(mcRow.currency_code).trim().toUpperCase() : null) || currency,
        mcDate: mcRow && mcRow.trade_date ? String(mcRow.trade_date).slice(0, 10) : null,
        roe: candidateExtraNumber((indicator.get(id + '|roe') || {}).numeric_value),
        roa: candidateExtraNumber((indicator.get(id + '|roa') || {}).numeric_value),
        roePeriodEnd: (indicator.get(id + '|roe') || {}).period_end || null,
        pbPercentile: positive >= 2 ? Number(((atOrBelow / positive) * 100).toFixed(1)) : null,
      };
      cachedById.set(id, computed);
      if (useCache) setExtrasCacheEntry(extrasCacheKey(cacheKey, market, asOfDate, numId, pb), computed);
    });
  }
  list.forEach(item => {
    const id = String(Number(item.instrumentId));
    const extra = cachedById.get(id) || {};
    const detail = item.detail || {};
    const detailPrice = candidateExtraNumber(detail.price);
    const detailCurrency = String(detail.priceCurrency || '').trim().toUpperCase();
    item.currentPrice = detailPrice !== null ? detailPrice : (extra.latestClose !== undefined ? extra.latestClose : null);
    item.priceCurrency = detailCurrency || currency;
    const grahamMc = detail.graham ? candidateExtraNumber(detail.graham.totalMarketCap) : null;
    item.totalMarketCap = grahamMc !== null ? grahamMc : (extra.repoMc !== undefined ? extra.repoMc : null);
    item.totalMarketCapCurrency = extra.mcCurrency || currency;
    item.totalMarketCapDate = extra.mcDate || null;
    item.roe = extra.roe !== undefined ? extra.roe : null;
    item.roa = extra.roa !== undefined ? extra.roa : null;
    item.roePeriodEnd = extra.roePeriodEnd || null;
    item.pbPercentile = extra.pbPercentile !== undefined ? extra.pbPercentile : null;
  });
  return list;
}

function screenCandidateEnvelope(row) {
  return {
    instrumentId: Number(row.instrument_id),
    code: row.code,
    name: row.name,
    industry: row.industry_code ? {
      code: row.industry_code, name: row.industry_name,
      system: row.industry_system, version: row.industry_version,
    } : null,
    currentPb: row.current_pb === null || row.current_pb === undefined ? null : Number(row.current_pb),
    historicalPbMax: row.historical_pb_max === null || row.historical_pb_max === undefined ? null : Number(row.historical_pb_max),
    historicalPbMin: row.historical_pb_min === null || row.historical_pb_min === undefined ? null : Number(row.historical_pb_min),
    currentPe: row.current_pe === null || row.current_pe === undefined ? null : Number(row.current_pe),
    profitStatus: row.profit_status,
    dividendYield: row.dividend_yield === null || row.dividend_yield === undefined ? null : Number(row.dividend_yield),
    equityAmount: row.equity_amount === null || row.equity_amount === undefined ? null : Number(row.equity_amount),
    equityCurrency: row.equity_currency,
    equityCny: row.equity_cny === null || row.equity_cny === undefined ? null : Number(row.equity_cny),
    fxRate: row.fx_rate === null || row.fx_rate === undefined ? null : Number(row.fx_rate),
    fxDate: row.fx_date,
    pbRank: row.pb_rank,
    peRank: row.pe_rank,
    dividendRank: row.dividend_rank,
    totalScore: row.total_score === null || row.total_score === undefined ? null : Number(row.total_score),
    selectionOrder: row.selection_order,
    filterStatus: row.filter_status,
    dataQualityStatus: row.data_quality_status,
    exclusionReasons: row.exclusion_reasons || [],
    pbPositiveExtremaRatio: row.pb_positive_extrema_ratio === null || row.pb_positive_extrema_ratio === undefined
      ? null : Number(row.pb_positive_extrema_ratio),
    pbPeProduct: row.pb_pe_product === null || row.pb_pe_product === undefined ? null : Number(row.pb_pe_product),
    valuationStatus: row.valuation_status || null,
    valuationPassReason: row.valuation_pass_reason || null,
    ttmProfitStatus: row.ttm_profit_status || null,
    rankReady: row.rank_ready === null || row.rank_ready === undefined ? null : row.rank_ready === true,
    rankBlockReasons: row.rank_block_reasons || [],
    personalExcluded: row.personalExcluded === true,
    personalExclusionReasons: row.personalExclusionReasons || [],
    personalSelected: row.personalSelected === true,
    personalStatus: row.personalStatus || null,
    personalNonSelectionReasons: row.personalNonSelectionReasons || [],
    // 实时候选按页返回已裁剪的规则/年度证据，格雷厄姆表与单股详情复用同一 detail；
    // 不在此复制公式，detail 仍由 compactCandidateDetail 生成。
    detail: row.detail || null,
    pbCoverage: {
      coveredDays: row.pb_covered_days === undefined ? null : row.pb_covered_days,
      expectedDays: row.pb_expected_days === undefined ? null : row.pb_expected_days,
      gapDays: row.pb_gap_days === undefined ? null : row.pb_gap_days,
      historyYears: row.pb_history_years === undefined || row.pb_history_years === null ? null : Number(row.pb_history_years),
    },
  };
}

function isLightArchiveRun(run) {
  return !!(run && run.input_manifest && run.input_manifest.archiveMode === 'light');
}

function isRealtimeRoutedRun(run) {
  return isLightArchiveRun(run)
    && !(run.input_manifest && run.input_manifest.candidatesRefMode === 'source_run');
}

function exclusionFromRun(run) {
  const manifest = (run && run.input_manifest) || {};
  const settings = manifest.settingsSnapshot || {};
  const exclusion = exclusionOf(settings, run.market);
  if (Array.isArray(manifest.excludedInstrumentIds)) exclusion.instrumentIds = manifest.excludedInstrumentIds.map(Number);
  if (Array.isArray(manifest.excludedIndustryKeys)) exclusion.industryKeys = manifest.excludedIndustryKeys.map(String);
  const legacyIndustryCodes = !Array.isArray(manifest.excludedIndustryKeys) && Array.isArray(manifest.excludedIndustryCodes)
    ? manifest.excludedIndustryCodes.map(String) : [];
  return { exclusion, legacyIndustryCodes };
}

async function loadScreenDataset({ market, asOfDate, strategyCode, waitMs, maxConcurrent } = {}) {
  const normalizedMarket = normalizeMarket(market);
  const date = String(asOfDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const error = new Error('目标日参数不合法');
    error.status = 400;
    throw error;
  }
  const resolvedStrategy = normalizeStrategyCode(strategyCode);
  const inputVersion = await readSelectionInputVersion({ market: normalizedMarket });
  const watermark = await requestTiming.measure('screen_watermark', () => repo.loadSelectionPartitionWatermark({
    market: normalizedMarket, asOfDate: date, datasetCodes: SCREEN_PARTITION_DATASETS[normalizedMarket],
  }));
  // 反馈 F-01：实时筛选与已存在缓存都先过同一份数据完整性门控。
  // 数据缺失时既不返回正常组合、也不写正常缓存；已缓存的旧结果同样按当前数据重新校验。
  const integrity = await requestTiming.measure('screen_integrity', () => assessSelectionIntegrity({ market: normalizedMarket, asOfDate: date, periodType: 'day' }));
  if (integrity.ready !== true) return screenLoadBlocked({ readiness: integrity });
  // 反馈 F-01（第四轮）：缓存与单飞结果都绑定目标日输入版本，命中前按最新数据核对；失效即重算或判未就绪，不给旧条目续期。
  const dateToken = await readScreenDateToken({ market: normalizedMarket, asOfDate: date });
  const cacheKey = `${normalizedMarket}:${resolvedStrategy}:${date}:${watermark}`;
  const cached = readScreenCache(cacheKey, normalizedMarket);
  if (cached && cached.inputVersion === dateToken) return { entry: cached, cacheKey, cacheHit: true, singleFlight: false, cacheable: true, watermarkError: null, cacheWrite: null };
  if (screenInflight.has(cacheKey)) {
    const shared = await requestTiming.measure('screen_singleflight_wait', () => screenInflight.get(cacheKey));
    if (shared && shared.notReady) return screenLoadBlocked({ readiness: shared.readiness, singleFlight: true });
    const entry = shared && shared.entry ? shared.entry : shared;
    if (entry && entry.inputVersion !== (await readScreenDateToken({ market: normalizedMarket, asOfDate: date }))) return screenLoadBlocked({ readiness: inputChangedReadiness(integrity), singleFlight: true });
    const cacheWrite = shared && Object.prototype.hasOwnProperty.call(shared, 'cacheWrite') ? shared.cacheWrite : null;
    return {
      entry, cacheKey, cacheHit: false, singleFlight: true,
      cacheable: entry.cacheable !== false, watermarkError: entry.watermarkError || null,
      cacheWrite,
    };
  }
  const promise = (async () => {
    const release = await requestTiming.measure('screen_slot_wait', () => acquireScreenComputeSlot({ maxConcurrent, waitMs }));
    try {
      const timeoutMs = screenStatementTimeoutMs();
      // 请求级硬中止 + 受控并行只读：每条 SQL 独立套用 READ ONLY 与 statement_timeout，
      // 既不拖垮 Web 进程与连接池，又避免 7 段全市场查询在单连接上串行叠加到 70 秒。
      const readExecutor = createReadOnlyTimeoutExecutor(timeoutMs, { workMem: screenLocalWorkMem() });
      // 2026-12-29 F-06 + 2026-12-30 P0-02：默认关闭全表 COUNT/SUM 输入签名扫描（SCREEN_INCREMENTAL_ENABLED=0），
      // 仅在显式开启时查询输入签名并尝试受控增量重算，范围无法确定时自动回退完整 computeSelection。
      let computed = null;
      let usedIncremental = false;
      let incrementalChangedCount = 0;
      const incrementalEnabled = screenIncrementalEnabled();
      const prevBase = incrementalEnabled ? readSelectionBaseCache(normalizedMarket, resolvedStrategy, date) : null;
      let inputSignatureBefore = null;
      if (incrementalEnabled && typeof repo.loadSelectionInputSignature === 'function') {
        try {
          inputSignatureBefore = await requestTiming.measure(
            'screen_input_signature',
            () => repo.loadSelectionInputSignature({ market: normalizedMarket, asOfDate: date }, readExecutor),
          );
        } catch (_) {
          inputSignatureBefore = null;
        }
      }
      const hasCompleteSig = (sig) => Boolean(
        sig
        && sig.dbNow && sig.pgSnap && sig.pgXmin
        && sig.valSig && sig.barSig && sig.masterSig
        && sig.caSig && sig.indSig && sig.repSig && sig.factSig && sig.pbSig
        && sig.balSig && sig.suspSig && sig.globalSig,
      );
      const canAttemptIncremental = Boolean(
        prevBase
        && prevBase.computed
        && prevBase.watermark !== watermark
        && hasCompleteSig(prevBase.inputSignature)
        && hasCompleteSig(inputSignatureBefore)
        && typeof repo.loadChangedSecurityCodesSince === 'function',
      );
      if (canAttemptIncremental) {
        try {
          const diff = await requestTiming.measure('screen_changed_scope', () => repo.loadChangedSecurityCodesSince({
            market: normalizedMarket,
            asOfDate: date,
            sinceTimestamp: prevBase.inputSignature.dbNow,
            expectedInputSignature: prevBase.inputSignature,
            maxCodes: 50,
          }, readExecutor));
          if (diff && diff.eligible && Array.isArray(diff.codes) && diff.codes.length > 0) {
            const inc = await requestTiming.measure('screen_compute_incremental', () => computeIncrementalSelectionUpdate({
              market: normalizedMarket,
              asOfDate: date,
              strategyCode: resolvedStrategy,
              changedCodes: diff.codes,
              baseComputed: prevBase.computed,
              positionRatio: 1,
            }, readExecutor));
            if (inc && inc.incremental && inc.computed) {
              computed = inc.computed;
              usedIncremental = true;
              incrementalChangedCount = Number(inc.changedCount || diff.codes.length);
            }
          }
        } catch (incErr) {
          // 变动范围查询或增量计算异常时记录告警并安全回退完整计算
          console.warn('[stockSelection] incremental update failed, falling back to full compute:', incErr && incErr.message ? incErr.message : String(incErr));
        }
      }
      if (!computed) {
        computed = await requestTiming.measure('screen_compute', () => computeSelection({
          market: normalizedMarket,
          asOfDate: date,
          strategyCode: resolvedStrategy,
          positionRatio: 1,
          writeUniverseArtifact: false,
          allowUniverseDrift: true,
          queryConcurrency: screenQueryConcurrency(),
          funnelMode: screenFunnelEnabled() ? 'realtime' : 'off',
        }, readExecutor));
      }
      // 反馈 F-01（第二轮）：实时结果返回前按最新已提交数据复核输入有效性，不通过既不返回也不写缓存。
      const integrityAfter = await requestTiming.measure('screen_integrity_recheck', () => assessSelectionIntegrity({ market: normalizedMarket, asOfDate: date, periodType: 'day' }));
      if (integrityAfter.ready !== true) return { notReady: true, readiness: integrityAfter };
      const versionAfterCompute = await readSelectionInputVersion({ market: normalizedMarket });
      if (versionAfterCompute.token !== inputVersion.token) return { notReady: true, readiness: inputChangedReadiness(integrityAfter) };
      if ((await readScreenDateToken({ market: normalizedMarket, asOfDate: date })) !== dateToken) return { notReady: true, readiness: inputChangedReadiness(integrityAfter) };
      // 计算期间若发生分区发布/补数，结果可以返回但不能写入长缓存，避免锁进混合快照。
      // 复读走同一个受控只读执行器，保留 statement_timeout 与并发槽/连接释放。
      let watermarkAfter = null;
      let watermarkError = null;
      try {
        watermarkAfter = await requestTiming.measure('screen_watermark_recheck', () => repo.loadSelectionPartitionWatermark({
          market: normalizedMarket, asOfDate: date, datasetCodes: SCREEN_PARTITION_DATASETS[normalizedMarket],
        }, readExecutor));
      } catch (_) {
        watermarkError = 'SCREEN_WATERMARK_RECHECK_FAILED';
      }
      const versionFinal = await readSelectionInputVersion({ market: normalizedMarket });
      if (versionFinal.token !== inputVersion.token) return { notReady: true, readiness: inputChangedReadiness(integrityAfter) };
      if ((await readScreenDateToken({ market: normalizedMarket, asOfDate: date })) !== dateToken) return { notReady: true, readiness: inputChangedReadiness(integrityAfter) };
      const cacheable = !watermarkError && watermarkAfter === watermark;
      if (process.env.DEBUG_SCREEN_WATERMARK === '1') {
        console.error('DEBUG service watermark', JSON.stringify({ watermark, watermarkAfter, watermarkError, cacheable }));
      }
      const computedAtIso = new Date().toISOString();
      const entry = {
        market: normalizedMarket,
        asOfDate: date,
        strategyCode: computed.strategyCode || resolvedStrategy,
        params: computed.params || {},
        quality: computed.quality || {},
        coverage: computed.coverage || {},
        valuation: computed.valuation || null,
        gate: computed.gate || null,
        rows: projectionRowsOfComputed(computed),
        industryIdentityCounts: industryIdentityCountsOfEvaluated(computed.evaluated),
        computedAt: computedAtIso,
        cacheKey,
        cacheable,
        inputVersion: dateToken,
        watermarkError,
        incremental: usedIncremental,
        changedCount: incrementalChangedCount,
      };
      let cacheWrite = null;
      if (cacheable) {
        cacheWrite = await requestTiming.measure('screen_cache_write', () => writeScreenCache(cacheKey, entry, normalizedMarket));
        if (cacheWrite && !cacheWrite.stored) {
          const activeCtx = requestTiming.current();
          if (activeCtx) {
            activeCtx.cacheWrite = { stored: false, reason: cacheWrite.reason, bytes: cacheWrite.bytes };
          }
        }
        // 只有开启增量且取得完整 MVCC+回看窗口输入签名时才允许写入增量基座（fail-closed）
        if (incrementalEnabled && hasCompleteSig(inputSignatureBefore)) {
          await requestTiming.measure('screen_base_cache_write', () => writeSelectionBaseCache(normalizedMarket, resolvedStrategy, date, {
            watermark,
            computed,
            computedAt: computedAtIso,
            dbTimestamp: inputSignatureBefore.dbNow,
            inputSignature: inputSignatureBefore,
          }));
        }
      }
      return { entry, cacheWrite };
    } finally {
      release();
    }
  })().finally(() => { screenInflight.delete(cacheKey); });
  screenInflight.set(cacheKey, promise);
  const settled = await promise;
  if (settled && settled.notReady) return screenLoadBlocked({ readiness: settled.readiness });
  const { entry, cacheWrite } = settled;
  return {
    entry, cacheKey, cacheHit: false, singleFlight: false,
    cacheable: entry.cacheable !== false, watermarkError: entry.watermarkError || null,
    cacheWrite,
  };
}


/**
 * 实时组合席位补全（P1-1）：组合成员必须与旧版 getPortfolio 展示字段一致，
 * 但只查入选的 ≤30 家公司，不能依赖前端首屏 50 行候选反查。
 * 公式与判定全部复用已算好的行（row），这里只做字段映射与基本面读取。
 */
async function enrichRealtimePortfolioMembers(portfolio, entry, { market, asOfDate } = {}) {
  const members = (portfolio && portfolio.members) || [];
  if (!members.length) return portfolio;
  const rowById = new Map((entry.rows || []).map(row => [Number(row.instrument_id), row]));
  const companyIds = Array.from(new Set(members
    .map(member => Number(member.companyId))
    .filter(companyId => Number.isFinite(companyId) && companyId > 0)));
  let fundamentals = new Map();
  if (companyIds.length) {
    fundamentals = await repo.loadMemberFundamentals({
      companyIds,
      asOfDate,
      availableBefore: knowledgeCutoffFor(market, asOfDate),
      market,
    });
  }
  const num = value => (value === null || value === undefined || value === '' ? null : Number(value));
  for (const member of members) {
    const row = rowById.get(Number(member.instrumentId)) || {};
    const fundamental = fundamentals.get(String(member.companyId)) || {};
    Object.assign(member, {
      currentPb: num(row.current_pb),
      currentPe: num(row.current_pe),
      dividendYield: num(row.dividend_yield),
      totalScore: num(row.total_score),
      pbPositiveExtremaRatio: num(row.pb_positive_extrema_ratio),
      pbPeProduct: num(row.pb_pe_product),
      historicalPbMin: num(row.historical_pb_min),
      historicalPbMax: num(row.historical_pb_max),
      valuationStatus: row.valuation_status || null,
      valuationPassReason: row.valuation_pass_reason || null,
      ttmProfitStatus: row.ttm_profit_status || row.profit_status || null,
      rankReady: row.rank_ready === null || row.rank_ready === undefined
        ? !(row.detail && row.detail.rankReady === false) : row.rank_ready === true,
      debtToAssetRatio: num(fundamental.debtToAssetRatio),
      debtToAssetPeriodEnd: fundamental.debtToAssetPeriodEnd || null,
      latestProfitYoy: num(fundamental.latestProfitYoy),
      latestProfitPeriodEnd: fundamental.latestProfitPeriodEnd || null,
    });
  }
  return portfolio;
}

async function screenStocksRealtime(input = {}, options = {}) {
  if (!realtimeSelectionEnabled()) throw screenDisabledError();
  const market = normalizeMarket(input.market);
  const asOfDate = String(input.asOfDate || '');
  const strategyCode = normalizeStrategyCode(input.strategyCode);
  const positionRatio = PORTFOLIO.clampRatio(input.positionRatio, 1);
  const exclusion = input.exclusion || { instrumentIds: [], industryKeys: [], industryCodes: [] };
  const load = await loadScreenDataset({
    market, asOfDate, strategyCode, waitMs: options.waitMs, maxConcurrent: options.maxConcurrent,
  });
  if (load.notReady) {
    return screenNotReadyResponse({ market, asOfDate, strategyCode, positionRatio, input, readiness: load.readiness });
  }
  const entry = load.entry;
  const portfolio = portfolioOfEntry(entry, exclusion, positionRatio);
  const page = paginateScreenEntry(entry, {
    limit: input.limit === undefined ? 50 : input.limit,
    offset: input.offset === undefined ? 0 : input.offset,
    filterStatus: input.filterStatus || null,
    orderBy: input.orderBy || 'rank',
  });
  let rows = page.rows;
  // #310：并行完成组合基本面补齐与当前页明细注水，再合并成员与候选一次去重查询 attachCandidateExtras（消除重复 10 年 PB 百分位扫描）。
  await Promise.all([
    requestTiming.measure('screen_members', () => enrichRealtimePortfolioMembers(portfolio, entry, { market, asOfDate: entry.asOfDate || asOfDate })),
    requestTiming.measure('screen_hydrate', () => hydrateProjectionRows(entry, rows)),
  ]);
  // 按需明细：分页响应仍包含 detail，只对当前页（≤50 行）生成，不把全市场投影留在响应链路里。
  rows.forEach(ensureRowDetail);
  if (input.personalFlags === true) {
    const context = {
      exclusion,
      selected: new Set(portfolio.members.map(member => Number(member.instrumentId))),
      outcomes: new Map(),
      legacyIndustryCodes: input.legacyIndustryCodes || [],
    };
    rows = rows.map(row => withPersonalSelection(Object.assign({}, row), context));
  }
  const candidateEnvelopes = rows.map(screenCandidateEnvelope);
  const combinedExtrasTargets = (portfolio.members || []).concat(candidateEnvelopes);
  const extrasMissCount = (() => {
    const seen = new Set();
    let miss = 0;
    combinedExtrasTargets.forEach(item => {
      const id = Number(item && item.instrumentId);
      if (!Number.isFinite(id) || seen.has(id)) return;
      seen.add(id);
      if (load.cacheable === false) {
        miss++;
        return;
      }
      const ck = extrasCacheKey(load.cacheKey, entry.market, entry.asOfDate || asOfDate, id, candidateExtraNumber(item.currentPb));
      if (!CANDIDATE_EXTRAS_CACHE.has(ck)) miss++;
    });
    return miss;
  })();
  await attachCandidateExtras(combinedExtrasTargets, {
    market: entry.market,
    asOfDate: entry.asOfDate || asOfDate,
    cacheKey: load.cacheable !== false ? load.cacheKey : null,
  });
  const activeTiming = requestTiming.current();
  if (activeTiming) {
    activeTiming.screenMeta = {
      market: entry.market,
      asOfDate: entry.asOfDate,
      strategyCode: entry.strategyCode,
      cacheHit: Boolean(load.cacheHit),
      singleFlight: Boolean(load.singleFlight),
      cacheable: load.cacheable !== false,
      cacheStored: load.cacheWrite ? Boolean(load.cacheWrite.stored) : (load.cacheHit ? true : null),
      cacheWriteReason: load.cacheWrite && !load.cacheWrite.stored ? (load.cacheWrite.reason || null) : null,
      cacheWriteBytes: load.cacheWrite ? (load.cacheWrite.bytes || 0) : null,
      extrasMissCount,
      memberCount: Array.isArray(portfolio.members) ? portfolio.members.length : 0,
      candidateCount: candidateEnvelopes.length,
    };
  }
  const summaryUniverseCount = Number(
    entry.quality && entry.quality.universeCount != null
      ? entry.quality.universeCount
      : (entry.coverage && entry.coverage.universeCount != null ? entry.coverage.universeCount : (entry.rows ? entry.rows.length : 0))
  );
  const summaryPassedCount = Number(
    entry.quality && entry.quality.passed != null
      ? entry.quality.passed
      : (entry.quality && entry.quality.poolSize != null
        ? entry.quality.poolSize
        : (entry.rows ? entry.rows.filter(item => item.filter_status === RULES.STATUS.PASS).length : 0))
  );
  const summarySelectedCount = Array.isArray(portfolio.members) ? portfolio.members.length : 0;
  const summaryPendingCount = Number(
    entry.quality && entry.quality.pendingCount != null
      ? entry.quality.pendingCount
      : (entry.rows ? entry.rows.filter(item => item.filter_status === RULES.STATUS.PENDING).length : 0)
  );
  return {
    market: entry.market,
    asOfDate: entry.asOfDate,
    strategyCode: entry.strategyCode,
    positionRatio,
    quality: entry.quality,
    coverage: entry.coverage,
    valuation: entry.valuation,
    gate: entry.gate,
    summary: {
      universeCount: summaryUniverseCount,
      passedCount: summaryPassedCount,
      selectedCount: summarySelectedCount,
      pendingCount: summaryPendingCount,
      // 反馈 #342 第二步：原始股票（生命周期准入名单）/ 可评估（近 60 天有行情）/ 暂不可评估口径分列。
      rosterCount: entry.quality && entry.quality.rosterCount != null ? Number(entry.quality.rosterCount) : summaryUniverseCount,
      evaluableCount: summaryUniverseCount,
      unavailableCount: entry.quality && entry.quality.unavailableCount != null
        ? Number(entry.quality.unavailableCount)
        : Math.max(Number(entry.quality && entry.quality.rosterCount != null ? entry.quality.rosterCount : summaryUniverseCount) - summaryUniverseCount, 0),
      unavailableReasons: (entry.quality && entry.quality.unavailableReasons) || null,
      unavailableSample: (entry.quality && entry.quality.unavailableSample) || [],
    },
    industryIdentityCounts: entry.industryIdentityCounts,
    portfolio: portfolioSummaryOf(portfolio),
    total: page.total,
    limit: input.limit === undefined ? 50 : input.limit,
    offset: input.offset === undefined ? 0 : input.offset,
    candidates: candidateEnvelopes,
    cache: {
      key: load.cacheKey, hit: load.cacheHit, singleFlight: load.singleFlight,
      cacheable: load.cacheable !== false, watermarkError: load.watermarkError || null,
    },
    computedAt: entry.computedAt,
  };
}

function stockDetailEnvelope(run, candidate, historicalReplay = { required: false, verified: null, years: null, reason: 'realtime_recomputed' }, entry = null) {
  return {
    runId: run && run.run_id !== undefined ? Number(run.run_id) : null,
    market: run ? run.market : (entry ? entry.market : null),
    asOfDate: run ? run.as_of_date_text : (entry ? entry.asOfDate : null),
    strategyVersion: run ? run.strategy_version : (entry ? entry.strategyCode : null),
    knowledgeCutoff: run ? run.knowledge_cutoff_text : null,
    historicalReplay,
    historicalReplayVerified: historicalReplay.required ? historicalReplay.verified : null,
    candidate: {
      code: candidate.code,
      name: candidate.name,
      instrumentId: Number(candidate.instrument_id),
      companyId: candidate.company_id === null || candidate.company_id === undefined ? null : Number(candidate.company_id),
      industry: candidate.industry_code ? {
        code: candidate.industry_code, name: candidate.industry_name,
        system: candidate.industry_system, version: candidate.industry_version,
      } : null,
      currentPb: candidate.current_pb === null ? null : Number(candidate.current_pb),
      historicalPbMax: candidate.historical_pb_max === null ? null : Number(candidate.historical_pb_max),
      historicalPbMin: candidate.historical_pb_min === null || candidate.historical_pb_min === undefined
        ? null : Number(candidate.historical_pb_min),
      pbPositiveExtremaRatio: candidate.pb_positive_extrema_ratio === null || candidate.pb_positive_extrema_ratio === undefined
        ? null : Number(candidate.pb_positive_extrema_ratio),
      pbPeProduct: candidate.pb_pe_product === null || candidate.pb_pe_product === undefined
        ? null : Number(candidate.pb_pe_product),
      valuationStatus: candidate.valuation_status || null,
      valuationPassReason: candidate.valuation_pass_reason || null,
      ttmProfitStatus: candidate.ttm_profit_status || null,
      rankReady: candidate.rank_ready === null || candidate.rank_ready === undefined ? null : candidate.rank_ready === true,
      rankBlockReasons: candidate.rank_block_reasons || [],
      pbCoverage: {
        coveredDays: candidate.pb_covered_days === null || candidate.pb_covered_days === undefined ? null : Number(candidate.pb_covered_days),
        expectedDays: candidate.pb_expected_days === null || candidate.pb_expected_days === undefined ? null : Number(candidate.pb_expected_days),
        gapDays: candidate.pb_gap_days === null || candidate.pb_gap_days === undefined ? null : Number(candidate.pb_gap_days),
        historyYears: candidate.pb_history_years === null || candidate.pb_history_years === undefined ? null : Number(candidate.pb_history_years),
      },
      currentPe: candidate.current_pe === null ? null : Number(candidate.current_pe),
      profitStatus: candidate.profit_status,
      dividendYield: candidate.dividend_yield === null ? null : Number(candidate.dividend_yield),
      equityAmount: candidate.equity_amount === null ? null : Number(candidate.equity_amount),
      equityCurrency: candidate.equity_currency,
      equityCny: candidate.equity_cny === null ? null : Number(candidate.equity_cny),
      fxRate: candidate.fx_rate === null ? null : Number(candidate.fx_rate),
      fxDate: candidate.fx_date,
      pbRank: candidate.pb_rank,
      peRank: candidate.pe_rank,
      dividendRank: candidate.dividend_rank,
      totalScore: candidate.total_score,
      selectionOrder: candidate.selection_order,
      filterStatus: candidate.filter_status,
      dataQualityStatus: candidate.data_quality_status,
      exclusionReasons: candidate.exclusion_reasons,
      personalExcluded: candidate.personalExcluded === true,
      personalExclusionReasons: candidate.personalExclusionReasons || [],
      personalSelected: candidate.personalSelected === true,
      personalStatus: candidate.personalStatus || null,
      personalNonSelectionReasons: candidate.personalNonSelectionReasons || [],
      detail: candidate.detail,
      historicalReplay,
    },
  };
}

async function screenStockRealtime({ market, asOfDate, strategyCode, code, run = null, exclusion = null, legacyIndustryCodes = [] } = {}, options = {}) {
  if (!realtimeSelectionEnabled()) throw screenDisabledError();
  const resolvedStrategy = normalizeStrategyCode(strategyCode);
  const load = await loadScreenDataset({
    market, asOfDate, strategyCode: resolvedStrategy, waitMs: options.waitMs, maxConcurrent: options.maxConcurrent,
  });
  if (load.notReady) return null;
  const entry = load.entry;
  const targetCode = String(code || '').trim();
  let row = entry.rows.find(item => String(item.code || '').toUpperCase() === targetCode.toUpperCase());
  if (!row) return null;
  await hydrateProjectionRows(entry, [row]);
  // 先在缓存原行生成 detail，再克隆做个人标记；否则只回填副本，下次请求仍要重算。
  ensureRowDetail(row);
  if (run && run.run_kind === 'personal') {
    const context = await personalSelectionContext(run);
    row = withPersonalSelection(Object.assign({}, row), context);
  } else if (!run && exclusion) {
    const portfolio = portfolioOfEntry(entry, exclusion, 1);
    const context = {
      exclusion,
      selected: new Set(portfolio.members.map(member => Number(member.instrumentId))),
      outcomes: new Map(),
      legacyIndustryCodes,
    };
    row = withPersonalSelection(Object.assign({}, row), context);
  }
  return stockDetailEnvelope(run, row, { required: false, verified: null, years: null, reason: 'realtime_recomputed' }, entry);
}

async function getCandidates(query) {
  const run = await repo.findRun(query.runId);
  if (!run) return { rows: [], total: 0 };
  // 轻量归档批次不再保存全市场被淘汰行：候选页签按该批次冻结的
  // (market, strategyCode, asOfDate) 自动路由实时引擎还原；旧全量批次仍查表。
  if (realtimeSelectionEnabled() && isRealtimeRoutedRun(run)) {
    const load = await loadScreenDataset({
      market: run.market, strategyCode: run.strategy_code, asOfDate: run.as_of_date_text,
    });
    if (load.notReady) return { rows: [], total: 0 };
    const page = paginateScreenEntry(load.entry, query);
    let rows = page.rows;
    await hydrateProjectionRows(load.entry, rows);
    // 轻量归档候选回读保持与旧表同形（含 detail），只生成当前页 ≤50 行。
    rows.forEach(ensureRowDetail);
    if (run.run_kind === 'personal') {
      const context = await personalSelectionContext(run);
      rows = rows.map(row => withPersonalSelection(Object.assign({}, row), context));
    }
    return { rows, total: page.total };
  }
  const result = await repo.listCandidates(query);
  if (run.run_kind !== 'personal') return result;
  const context = await personalSelectionContext(run);
  result.rows = result.rows.map(row => withPersonalSelection(row, context));
  return result;
}

async function getPortfolio(runId, options = {}) {
  const run = await repo.findRun(runId);
  if (!run) return null;
  const members = await repo.listMembers(runId);
  // #39：按本批次冻结的目标日与可见截止补充两项基本面指标，只读历史批次，不改库表结构。
  const memberFundamentals = await repo.loadMemberFundamentals({
    companyIds: [...new Set(members.map(member => Number(member.company_id))
      .filter(companyId => Number.isFinite(companyId) && companyId > 0))],
    asOfDate: run.as_of_date_text,
    availableBefore: run.knowledge_cutoff_text,
    market: run.market,
  });
  const sourceRun = run.run_kind === 'personal' && run.supersedes_run_id
    ? await repo.findRun(run.supersedes_run_id) : null;
  // 轻量归档把全市场一级行业计数冻结在 runs.input_manifest；仓储优先读摘要，缺失才回退查表，
  // 因此这里按本批次读取即可（个人批次也冻结了自己的全市场计数）。
  const sourceIndustryIdentityCounts = await repo.listIndustryIdentityCounts(Number(runId));
  let baseline;
  if (options.baselineRunId) {
    const requested = await repo.findRun(options.baselineRunId);
    const sameOwner = requested && requested.run_kind === 'personal'
      && ((run.owner_subject_id && String(requested.owner_subject_id) === String(run.owner_subject_id))
        || (!run.owner_subject_id && !requested.owner_subject_id && requested.owner_username === run.owner_username));
    if (!sourceRun || !requested || (Number(requested.run_id) !== Number(sourceRun.run_id)
      && !(sameOwner && Number(requested.supersedes_run_id) === Number(sourceRun.run_id)))) {
      const error = new Error('比较基线与个人组合来源或主体不一致');
      error.status = 400;
      throw error;
    }
    baseline = { run: requested, rows: await repo.listMembers(requested.run_id) };
  } else if (sourceRun) {
    const personalBaseline = await repo.previousPersonalMembers({
      market: run.market,
      sourceRunId: Number(sourceRun.run_id),
      excludeRunId: Number(runId),
      ownerUsername: run.owner_username,
      ownerSubjectId: run.owner_subject_id,
    });
    baseline = personalBaseline.run ? personalBaseline : await repo.previousPublishedMembers({
      market: run.market,
      asOfDate: null,
      excludeRunId: Number(runId),
      periodType: sourceRun.period_type || 'quarter',
      sourceRunId: Number(sourceRun.run_id),
    });
  } else {
    baseline = await repo.previousPublishedMembers({
      market: run.market,
      asOfDate: run.as_of_date_text,
      excludeRunId: Number(runId),
      periodType: run.period_type || 'quarter',
      sourceRunId: null,
    });
  }
  const previous = baseline.rows;
  const currentIds = new Set(members.map(member => Number(member.instrument_id)));
  const previousIds = new Set(previous.map(row => Number(row.instrument_id)));
  const changes = {
    // 有效零成员批次也属于可比较基线，不能用 rows.length 判断是否存在历史。
    comparable: !!baseline.run,
    basis: run.run_kind === 'personal'
      ? (baseline.run && baseline.run.run_kind === 'personal' ? 'previous_personal_run' : 'source_public_run')
      : ((run.period_type || 'quarter') === 'quarter' ? 'previous_period' : 'previous_same_channel'),
    previousRunId: baseline.run ? Number(baseline.run.run_id) : null,
    previousPeriodKey: baseline.run ? baseline.run.period_key : null,
    previousQuarter: baseline.run ? baseline.run.quarter : null,
    previousAsOfDate: baseline.run ? baseline.run.as_of_date : null,
    added: members.filter(member => !previousIds.has(Number(member.instrument_id)))
      .map(member => ({ code: member.code, name: member.name, slotNo: member.slot_no })),
    removed: previous.filter(row => !currentIds.has(Number(row.instrument_id)))
      .map(row => ({ code: row.code, name: row.name })),
    kept: members.filter(member => previousIds.has(Number(member.instrument_id))).length,
  };
  const positionRatio = run.position_ratio === null || run.position_ratio === undefined ? null : Number(run.position_ratio);
  // FIX-18：组合解释按该次运行保存的 run.parameters 还原席位数与行业上限，缺省回退默认值
  const parsedRunParams = (() => {
    if (!run || !run.parameters) return {};
    if (typeof run.parameters === 'object') return run.parameters;
    try { return JSON.parse(run.parameters) || {}; } catch (_) { return {}; }
  })();
  const slots = Number.isFinite(Number(parsedRunParams.slotsPerMarket)) && Number(parsedRunParams.slotsPerMarket) > 0
    ? Number(parsedRunParams.slotsPerMarket)
    : RULES.DEFAULT_PARAMS.slotsPerMarket;
  const industryLimitRatio = Number.isFinite(Number(parsedRunParams.industryLimitRatio)) && Number(parsedRunParams.industryLimitRatio) > 0
    ? Number(parsedRunParams.industryLimitRatio)
    : RULES.DEFAULT_PARAMS.industryLimitRatio;
  const investedDenominator = members.length;
  const industryBreakdown = [];
  const industryCount = new Map();
  members.forEach(member => {
    const key = member.industry_code || 'unverified';
    const entry = industryCount.get(key) || {
      industryCode: key, industryName: member.industry_name || null, count: 0, weightInMarketBudget: 0,
    };
    entry.count += 1;
    const memberWeight = member.weight_in_market_budget === null || member.weight_in_market_budget === undefined
      ? null : Number(member.weight_in_market_budget);
    entry.weightInMarketBudget = entry.weightInMarketBudget === null || memberWeight === null
      ? null : entry.weightInMarketBudget + memberWeight;
    industryCount.set(key, entry);
  });
  industryCount.forEach(entry => {
    industryBreakdown.push(Object.assign(entry, {
      weightInMarketBudget: entry.weightInMarketBudget,
      // 实际股票子组合口径：不足 30 席时它和 1/30 不同；行业占预算 13.33% 不等于占股票 13.33%。
      weightInInvestedEquity: investedDenominator > 0 ? entry.count / investedDenominator : null,
      limitRatio: industryLimitRatio,
    }));
  });
  const weightsComplete = members.every(member => member.weight_in_market_budget !== null && member.weight_in_market_budget !== undefined);
  const equityWeight = weightsComplete
    ? members.reduce((sum, member) => sum + Number(member.weight_in_market_budget), 0)
    : null;
  return {
    runId: Number(runId),
    market: run.market,
    runKind: run.run_kind,
    periodType: run.period_type || null,
    periodKey: run.period_key || null,
    periodStart: run.period_start_text || null,
    periodEnd: run.period_end_text || null,
    sourceRunId: sourceRun ? Number(sourceRun.run_id) : (run.run_kind === 'personal' ? null : Number(run.run_id)),
    sourceRevision: sourceRun ? Number(sourceRun.revision || 1) : Number(run.revision || 1),
    settingsRevision: run.settings_revision === null || run.settings_revision === undefined ? null : Number(run.settings_revision),
    strategyCode: run.strategy_code || null,
    isShadow: run.is_shadow === true,
    computedAt: run.computed_at || null,
    asOfDate: run.as_of_date_text,
    positionRatio,
    budgetRatio: run.budget_ratio === null ? null : Number(run.budget_ratio),
    slots,
    selectedCount: members.length,
    unfilledSlots: slots - members.length,
    equityWeightInMarketBudget: equityWeight,
    cashWeightInMarketBudget: equityWeight === null ? null : 1 - equityWeight,
    // 三种权重分母分开给，页面不要用一个"权重"混着说（方案 27.9）。
    weightBasis: {
      weightInMarketBudget: positionRatio === null ? null : positionRatio / slots,
      weightInEquityTarget: 1 / slots,
      weightInInvestedEquity: investedDenominator > 0 ? 1 / investedDenominator : null,
      investedDenominator,
    },
    changes,
    sourceIndustryIdentityCounts: sourceIndustryIdentityCounts.map(row => ({
      code: row.code,
      name: row.name || null,
      system: row.system || null,
      version: row.version || null,
      affectedCount: Number(row.affected_count || 0),
    })),
    members: await attachCandidateExtras(members.map(member => {
      const fundamental = memberFundamentals.get(String(member.company_id)) || {};
      return {
        instrumentId: Number(member.instrument_id),
        slotNo: member.slot_no,
        code: member.code,
        name: member.name,
        companyId: member.company_id,
        industryCode: member.industry_code,
        industryName: member.industry_name,
        industrySystem: member.industry_system,
        industryVersion: member.industry_version,
        weightInMarketBudget: member.weight_in_market_budget === null || member.weight_in_market_budget === undefined
          ? null : Number(member.weight_in_market_budget),
        weightInEquityTarget: member.weight_in_equity_target === null || member.weight_in_equity_target === undefined
          ? null : Number(member.weight_in_equity_target),
        weightInInvestedEquity: member.weight_in_invested_equity === null || member.weight_in_invested_equity === undefined
          ? null : Number(member.weight_in_invested_equity),
        issuerDuplicate: member.issuer_duplicate,
        currentPb: member.current_pb === null ? null : Number(member.current_pb),
        currentPe: member.current_pe === null ? null : Number(member.current_pe),
        dividendYield: member.dividend_yield === null ? null : Number(member.dividend_yield),
        // 最近一期合并报表口径（缺失为 null，页面显示“—”）：不写入快照表。
        debtToAssetRatio: fundamental.debtToAssetRatio === null || fundamental.debtToAssetRatio === undefined
          ? null : Number(fundamental.debtToAssetRatio),
        debtToAssetPeriodEnd: fundamental.debtToAssetPeriodEnd || null,
        latestProfitYoy: fundamental.latestProfitYoy === null || fundamental.latestProfitYoy === undefined
          ? null : Number(fundamental.latestProfitYoy),
        latestProfitPeriodEnd: fundamental.latestProfitPeriodEnd || null,
        totalScore: member.total_score === null ? null : Number(member.total_score),
        // V2 解释字段：估值通过路径与历史极值，和"最终入选"分开说明。
        valuationStatus: member.valuation_status || null,
        valuationPassReason: member.valuation_pass_reason || null,
        pbPeProduct: member.pb_pe_product === null || member.pb_pe_product === undefined ? null : Number(member.pb_pe_product),
        historicalPbMin: member.historical_pb_min === null || member.historical_pb_min === undefined ? null : Number(member.historical_pb_min),
        historicalPbMax: member.historical_pb_max === null || member.historical_pb_max === undefined ? null : Number(member.historical_pb_max),
        pbPositiveExtremaRatio: member.pb_positive_extrema_ratio === null || member.pb_positive_extrema_ratio === undefined
          ? null : Number(member.pb_positive_extrema_ratio),
        ttmProfitStatus: member.ttm_profit_status || null,
      };
    }), { market: run.market, asOfDate: run.as_of_date_text }),
    industryBreakdown,
  };
}

/**
 * 淘汰详情历史回放（B3-2）：被裁剪的年度数组按该 run 的目标日与可见截止回查原表，
 * 重算年度指纹并与写入时冻结的 `annual.yearsDigest` 比对。
 * 只有指纹完全一致才把这些年份作为"当时事实"返回；不一致（被更正过/版本变化）时显式
 * `verified:false` 且不返回年份，绝不拿今日修订后的报表冒充历史快照。
 */
async function historicalAnnualReplayOf(run, candidate, tx) {
  const annual = candidate && candidate.detail ? candidate.detail.annual : null;
  if (!annual || annual.yearsTrimmed !== true) {
    return { required: false, verified: null, years: null, reason: 'frozen_detail_complete' };
  }
  const companyId = candidate.company_id === null || candidate.company_id === undefined
    ? null : Number(candidate.company_id);
  if (!Number.isFinite(companyId) || companyId <= 0) {
    return { required: true, verified: false, years: null, reason: 'company_identity_missing' };
  }
  try {
    const params = {
      companyIds: [companyId], asOfDate: run.as_of_date_text,
      availableBefore: run.knowledge_cutoff_text, market: run.market,
    };
    const [profits, dividends] = await Promise.all([
      repo.loadAnnualProfits(params, tx),
      repo.loadAnnualDividends(params, tx),
    ]);
    // 复用 annualFactsOf 这一唯一入口，保证回放与实时计算拿到的年度事实同源。
    const rebuilt = annualFactsOf(
      profits.get(String(companyId)) || [], dividends.get(String(companyId)) || [], candidate.code, null, null);
    const years = rebuilt.years;
    const matches = !!annual.yearsDigest && annual.yearsDigest === repo.annualYearsDigest(years);
    return {
      required: true, verified: matches,
      years: matches ? years : null,
      reason: matches ? 'frozen_digest_matched' : 'frozen_digest_mismatch',
    };
  } catch (error) {
    // 回放查询失败不能伪造成"已验证一致"，也不能拖垮整个详情读取。
    return { required: true, verified: false, years: null, reason: 'replay_query_failed' };
  }
}

async function getStockDetail({ runId, code }) {
  const run = await repo.findRun(runId);
  if (!run) return null;
  // 轻量归档批次未保存被淘汰行：单股原因按该批次冻结的 (market, strategyCode, asOfDate)
  // 自动路由实时引擎还原；旧全量批次仍读原表，历史回放语义不变。
  if (realtimeSelectionEnabled() && isRealtimeRoutedRun(run)) {
    return screenStockRealtime({
      market: run.market,
      strategyCode: run.strategy_code,
      asOfDate: run.as_of_date_text,
      code,
      run,
      legacyIndustryCodes: exclusionFromRun(run).legacyIndustryCodes,
    });
  }
  const candidate = await repo.findCandidate({ runId, code });
  if (!candidate) return null;
  if (run.run_kind === 'personal') withPersonalSelection(candidate, await personalSelectionContext(run));
  const historicalReplay = await historicalAnnualReplayOf(run, candidate);
  return stockDetailEnvelope(Object.assign({}, run, {
    run_id: run.run_id === undefined ? runId : run.run_id,
  }), candidate, historicalReplay);
}


const simAndSettings = createSimulationAndSettingsService({
  computeSelection,
  projectionRowsOfComputed,
  personalPortfolioOf,
  industryIdentityCountsOfProjectionRows,
  personalSelectionOutcomes,
  ensureRowDetail,
  isLightArchiveRun,
  isRealtimeRoutedRun,
  loadScreenDataset,
  portfolioOfEntry,
  grahamPortfolioOfEntry,
  hydrateProjectionRows,
  getBacktestService: () => require('./stockSelectionBacktest'),
});
const {
  SETTINGS_SCHEMA_VERSION, SETTINGS_LIMITS, sanitizePlainText, validateSettingsPayload, getSettings,
  saveSettings, exclusionOf, candidateInsertRowOfProjection, loadProjectionRowsForSource,
  insertPersonalSelectedCandidates, createSimulation, runBacktest, listRuns, getBacktest,
  getBacktestPeriods, backtestEnvelope, listBacktests,
} = simAndSettings;

const inputAudit = createInputAuditService({ computeSelection });
const {
  isDelistedSecurityName, collectionPlanOf, isDeterministicallyEliminated, industryRequiredOf,
  gapDomainsOf, gapsFromComputed, domainCountsOf, auditInputs, auditInputsForCodes, listIndustries,
} = inputAudit;

const { createIncrementalUpdateService } = require('../application/stockSelection/incrementalUpdate');
const computeIncrementalSelectionUpdate = createIncrementalUpdateService({
  computeSelection,
  normalizeStrategyCode,
  industryRequiredOf,
});

const screenPrewarmState = {
  initialTimer: null,
  intervalTimer: null,
  running: false,
  stopped: true,
};

/**
 * 低优先级实时筛选预热（#160）：
 * - 仅在 Web 进程后台串行预热当前默认激活策略的 A股/港股最新估值日缓存；
 * - 复用 loadScreenDataset（同一水位键、单飞去重与只读超时执行器），绝不绕过任何规则或并发保护；
 * - 水位未变命中缓存时仅续期 TTL，避免无意义重算；若已有线上用户在算，主动让路避免争抢连接池。
 */
async function prewarmRealtimeScreenOnce(options = {}) {
  if (!options.force && !screenPrewarmEnabled()) return { skipped: true, reason: 'disabled', results: [] };
  if (screenPrewarmState.running) return { skipped: true, reason: 'already_running', results: [] };
  screenPrewarmState.running = true;
  const results = [];
  try {
    const strategies = options.strategyCode
      ? [normalizeStrategyCode(options.strategyCode)]
      : Array.from(new Set([normalizeStrategyCode(DEFAULT_STRATEGY_CODE), GRAHAM_RULES.STRATEGY_CODE_GRAHAM]));
    for (const strategyCode of strategies) {
      if (screenPrewarmState.stopped && !options.force) break;
      const overview = await getMarkets({ strategyCode });
      const markets = Array.isArray(overview && overview.markets) ? overview.markets : [];
      for (const item of markets) {
        if (screenPrewarmState.stopped && !options.force) break;
        const market = item && item.market;
        const asOfDate = item && (item.latestValuationDate || item.asOfDate);
        if (!market || !/^\d{4}-\d{2}-\d{2}$/.test(String(asOfDate || ''))) continue;
        // 线上用户正在计算时主动让路，低优先级预热不抢占并发槽。
        if (screenComputeState.active > 0) {
          results.push({ market, asOfDate, strategyCode, status: 'yielded_busy' });
          continue;
        }
        const startedAt = Date.now();
        const maxAttempts = Math.max(1, Math.min(3, Number(options.maxAttempts) || 2));
        try {
          let load = null;
          let writeRes = null;
          let attempts = 0;
          let confirmedHit = false;
          let dataNotReady = false;
          while (attempts < maxAttempts) {
            attempts += 1;
            load = await loadScreenDataset({
              market,
              asOfDate,
              strategyCode,
              waitMs: 1000,
            });
            if (load && load.notReady) {
              // 数据完整性未通过：预热不计算、不写缓存。
              dataNotReady = true;
              load = null;
              break;
            }
            writeRes = load && load.cacheWrite ? load.cacheWrite : null;
            if (load && load.cacheHit && load.cacheKey && load.entry) {
              // 数据水位未变化时原地续期，防止冷过期后让下一位访问用户承担全量冷计算。
              writeRes = writeScreenCache(load.cacheKey, load.entry, market);
            }
            if (load && load.cacheable === false) {
              if (attempts < maxAttempts && !(screenPrewarmState.stopped && !options.force)) continue;
              break;
            }
            if (writeRes && !writeRes.stored) break;
            if (load && load.cacheKey) {
              confirmedHit = Boolean(readScreenCache(load.cacheKey, market));
            }
            break;
          }
          const watermarkChanged = Boolean(!dataNotReady && load && load.cacheable === false);
          const rejected = Boolean(!dataNotReady && writeRes && !writeRes.stored);
          let status = dataNotReady ? 'data_not_ready' : 'warmed';
          if (!dataNotReady) {
            if (watermarkChanged) status = 'watermark_changed';
            else if (rejected) status = 'cache_rejected';
            else if (!confirmedHit) status = 'cache_missing_after_write';
            else if (load && load.cacheHit) status = 'refreshed_ttl';
          }
          results.push({
            market,
            asOfDate,
            strategyCode,
            status,
            attempts,
            cacheHitConfirmed: !dataNotReady && confirmedHit && !rejected && !watermarkChanged,
            ...(!dataNotReady && rejected ? { cacheWriteReason: writeRes.reason || 'unknown', cacheWriteBytes: writeRes.bytes || 0 } : {}),
            ...(!dataNotReady && watermarkChanged && load && load.watermarkError ? { watermarkError: load.watermarkError } : {}),
            elapsedMs: Date.now() - startedAt,
          });
        } catch (error) {
          results.push({
            market,
            asOfDate,
            strategyCode,
            status: 'error',
            error: error && error.message ? String(error.message).slice(0, 160) : 'unknown',
            elapsedMs: Date.now() - startedAt,
          });
        }
      }
    }
    return { skipped: false, results };
  } catch (error) {
    console.warn('[stock-selection] 实时筛选预热失败:', error && error.message ? error.message : error);
    return { skipped: false, error: error && error.message ? error.message : String(error), results };
  } finally {
    screenPrewarmState.running = false;
  }
}

function startRealtimeScreenPrewarm(options = {}) {
  if (!screenPrewarmEnabled()) return false;
  stopRealtimeScreenPrewarm();
  screenPrewarmState.stopped = false;
  const initialDelayMs = Math.max(0, Number(options.initialDelayMs !== undefined ? options.initialDelayMs : 8000) || 0);
  const intervalMs = Math.max(60 * 1000, Number(options.intervalMs) || screenPrewarmIntervalMs());
  const runQuietly = () => {
    if (screenPrewarmState.stopped) return;
    prewarmRealtimeScreenOnce().then(summary => {
      if (!summary || summary.skipped || !Array.isArray(summary.results) || !summary.results.length) return;
      const notable = summary.results.filter(r => r.status !== 'refreshed_ttl' && r.status !== 'yielded_busy');
      if (notable.length) {
        console.log('[stock-selection] 实时筛选预热结果:', JSON.stringify(notable));
      }
    }).catch(() => {});
  };
  screenPrewarmState.initialTimer = setTimeout(runQuietly, initialDelayMs);
  if (screenPrewarmState.initialTimer.unref) screenPrewarmState.initialTimer.unref();
  screenPrewarmState.intervalTimer = setInterval(runQuietly, intervalMs);
  if (screenPrewarmState.intervalTimer.unref) screenPrewarmState.intervalTimer.unref();
  return true;
}

function stopRealtimeScreenPrewarm() {
  screenPrewarmState.stopped = true;
  if (screenPrewarmState.initialTimer) {
    clearTimeout(screenPrewarmState.initialTimer);
    screenPrewarmState.initialTimer = null;
  }
  if (screenPrewarmState.intervalTimer) {
    clearInterval(screenPrewarmState.intervalTimer);
    screenPrewarmState.intervalTimer = null;
  }
}

function resetScreenStateForTests() {
  stopRealtimeScreenPrewarm();
  clearUnifiedScreenCache();
  screenInflight.clear();
  screenComputeState.waiters.splice(0).forEach(waiter => {
    if (waiter.timer) clearTimeout(waiter.timer);
  });
  screenComputeState.active = 0;
}

module.exports = {
  // 内部工具（导出供回归断言「两处年度事实必须同源」，不是对外契约）。
  annualFactsOf,
  historicalAnnualReplayOf,
  STRATEGY_VERSION,
  DEFAULT_STRATEGY_CODE,
  STRATEGY_CODES,
  SETTINGS_SCHEMA_VERSION,
  PERIOD_TYPE_OF_KIND,
  MARKET_LABEL,
  RULES,
  RULES_V2,
  PORTFOLIO,
  PERIODS,
  quarterOf,
  quarterEndDate,
  previousQuarterOf,
  resolveQuarterTarget,
  resolvePeriodTarget,
  periodStatus,
  knowledgeCutoffFor,
  computeSelection,
  shouldBlockUniverseDrift,
  collectionPlanOf,
  buildAnnualYears,
  computeTtmFromReports,
  computeAndPersist,
  computationInputHashOf,
  computationOutputHashOf,
  applyEquityPbFallback,
  decimalRatio,
  runQuarterly,
  runPeriodic,
  auditInputsForCodes,
  gapsFromComputed,
  gapDomainsOf,
  isDeterministicallyEliminated,
  industryRequiredOf,
  assessPeriodReadiness: readinessService.assessPeriodReadiness,
  nextDailyRecheckAt: readinessService.nextDailyRecheckAt,
  duePeriodicTargets,
  hasPeriodRun,
  pendingQuarter,
  hasCompletedQuarter,
  getMarkets,
  listRuns,
  getRun,
  getCandidates,
  getPortfolio,
  getStockDetail,
  getBacktest,
  getBacktestPeriods,
  listBacktests,
  backtestEnvelope,
  auditInputs,
  isDelistedSecurityName,
  getSettings,
  saveSettings,
  createSimulation,
  validateSettingsPayload,
  exclusionOf,
  listIndustries,
  normalizeStrategyCode,
  runBacktest,
  // 实时筛选与轻量归档
  loadScreenDataset,
  screenStocksRealtime,
  screenStockRealtime,
  screenCandidateEnvelope,
  attachCandidateExtras,
  clearCandidateExtrasCache,
  projectionRowsOfComputed,
  ensureRowDetail,
  screenLazyDetailEnabled,
  industryIdentityCountsOfEvaluated,
  industryIdentityCountsOfProjectionRows,
  realtimeSelectionEnabled,
  legacySelectionSlotsEnabled,
  isLightArchiveRun,
  isRealtimeRoutedRun,
  screenStatementTimeoutMs,
  screenMaxConcurrent,
  screenQueryConcurrency,
  screenLocalWorkMem,
  screenFunnelEnabled,
  screenFunnelMinUniverse,
  screenIncrementalEnabled,
  screenPrewarmEnabled,
  prewarmRealtimeScreenOnce,
  startRealtimeScreenPrewarm,
  stopRealtimeScreenPrewarm,
  hydrateProjectionRows,
  resetScreenStateForTests,
  computeIncrementalSelectionUpdate,
  runWithWatermarkFence,
};

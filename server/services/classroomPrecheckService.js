'use strict';

const repo = require('../repositories/classroomRepository');
const { marketMultiple } = require('../domain/stockFacts');
const rules = require('../domain/classroomPrecheckRules');
const { createPrecheckBackfillService } = require('../application/classroom/precheckBackfillService');
const {
  PRECHECK_RULE_VERSION,
  SURVIVOR_BIAS_NOTICE,
  BOND_CODE_PRIORITY,
  MIN_SSE_OPEN_DAYS_PER_YEAR,
  MAX_CALENDAR_GAP_DAYS,
  MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS,
  PRE_WINDOW_CALENDAR_BUFFER_YEARS,
  SHORT_SUSPENSION_MAX_DAYS,
  DEFAULT_POOL_BATCH_SIZE,
  getShanghaiCurrentYear,
  validateWindowBounds,
  validateYearTradeCalendar,
  resolveClassroomLookbackWindow,
  collectWindowBoundaryDates,
  collectWindowAnchorDates,
  createRng,
  sampleUniformWithoutReplacement,
  resolveSw2021Level1Map,
  groupCandidatesByLevel1Industry,
  hasValidClose,
  hasValidAdjFactor,
  hasValidValuation,
  resolveYearStockCoverage,
  buildAdoptedFactsSnapshot,
  computeAdoptedFactsDigest,
  evaluateBondAndCbPublicGate,
  evaluateCandidateCoverageAcrossYears,
  summarizeCandidateRejection,
  aggregateRejectionSummary,
  emptyVerification,
  pickThreeStocksPreferClean,
  buildRandomUniverseSelection,
} = rules;

// 按 (startYear, totalRounds, taxonomy, ruleVersion, poolVersion) 缓存已核验的行业与个股覆盖状态（仅用于候选池缓存，不用于建场确认）
const windowPoolCache = new Map();

function clearWindowPoolCache() {
  windowPoolCache.clear();
}

async function runRealPrecheck({ industries, startYear = 2011, totalRounds = 15, client = null }) {
  const startYearNum = Number(startYear);
  const windowCheck = validateWindowBounds(startYearNum, totalRounds);
  const endYear = startYearNum + totalRounds - 1;
  const calendarFetchStart = `${startYearNum - PRE_WINDOW_CALENDAR_BUFFER_YEARS}-12-01`;
  const endDate = `${endYear}-12-31`;

  const industryList = Array.isArray(industries) ? industries : [];
  const universeErrors = [];
  if (!windowCheck.valid) {
    universeErrors.push(windowCheck.reason);
  }
  if (industryList.length !== 4) {
    universeErrors.push(`须选择恰好 4 个行业（当前 ${industryList.length} 个）`);
  }
  const seenIndustries = new Set();
  const seenCodes = new Set();
  const allCodes = [];
  industryList.forEach((ind, idx) => {
    const indName = String(ind && ind.industryName ? ind.industryName : '').trim();
    if (!indName) {
      universeErrors.push(`第 ${idx + 1} 个行业名称不能为空`);
    } else if (seenIndustries.has(indName)) {
      universeErrors.push(`行业名称「${indName}」重复，须为 4 个不同行业`);
    } else {
      seenIndustries.add(indName);
    }
    const codes = Array.isArray(ind && ind.codes) ? ind.codes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean) : [];
    if (codes.length !== 3) {
      universeErrors.push(`行业「${indName || (idx + 1)}」须配置恰好 3 只股票（当前 ${codes.length} 只）`);
    }
    for (const code of codes) {
      if (seenCodes.has(code)) {
        universeErrors.push(`股票代码 ${code} 重复，12 只股票须跨行业互不重复`);
      } else {
        seenCodes.add(code);
      }
      allCodes.push(code);
    }
  });

  const readSnapshot = async (snapClient) => {
    const snapTradeDates = await repo.fetchCnOpenTradeDates(calendarFetchStart, endDate, snapClient);
    const lookback = resolveClassroomLookbackWindow({
      startYear: startYearNum,
      totalRounds,
      sseOpenDates: snapTradeDates,
    });
    const snapCalSummaryRows = await repo.fetchCnCalendarSummaryByYear(startYearNum, endYear, snapClient);
    const snapInstruments = await repo.fetchInstrumentsByCodes(allCodes, snapClient);
    const snapBondWealthSeries = await repo.fetchBondWealthIndexSeries(`${startYearNum}-01-01`, endDate, snapClient);
    const snapSovYield = await repo.fetchSovereignYieldCount(`${startYearNum}-01-01`, endDate, snapClient);
    const snapCbStats = await repo.fetchCbCalibrationSampleStats(snapClient);
    const snapCbBucketRows = await repo.fetchCbCalibrationBuckets(snapClient);

    const snapInstByCode = new Map();
    for (const row of snapInstruments) {
      const prev = snapInstByCode.get(row.canonical_code);
      if (!prev || (row.taxonomy_code === 'SW2021' && prev.taxonomy_code !== 'SW2021')) {
        snapInstByCode.set(row.canonical_code, row);
      }
    }
    const instIds = [...new Set(Array.from(snapInstByCode.values()).map((i) => i.instrument_id))];

    const snapBars = await repo.fetchDailyBarsWithAdj(instIds, lookback.lookbackStartDate, endDate, snapClient);
    const snapValuations = await repo.fetchDailyValuations(instIds, lookback.lookbackStartDate, endDate, snapClient);
    const snapSuspensions = await repo.fetchSuspensions(instIds, lookback.lookbackStartDate, endDate, snapClient);
    const snapSwNodes = await repo.fetchSw2021IndustryTree(snapClient);
    const snapSwMemberships = await repo.fetchSw2021MembershipsByInstrumentIds(instIds, snapClient);

    return {
      lookback,
      calSummaryRows: snapCalSummaryRows,
      instruments: snapInstruments,
      bondWealthSeries: snapBondWealthSeries,
      sovYield: snapSovYield,
      cbStats: snapCbStats,
      cbBucketRows: snapCbBucketRows,
      instByCode: snapInstByCode,
      bars: snapBars,
      valuations: snapValuations,
      suspensions: snapSuspensions,
      swNodes: snapSwNodes,
      swMemberships: snapSwMemberships,
    };
  };

  const {
    lookback,
    calSummaryRows,
    instruments,
    bondWealthSeries,
    sovYield,
    cbStats,
    cbBucketRows,
    instByCode,
    bars,
    valuations,
    suspensions,
    swNodes,
    swMemberships,
  } = client ? await readSnapshot(client) : await repo.withReadOnlySnapshot(readSnapshot);

  const calSummaryMap = new Map((calSummaryRows || []).map((r) => [Number(r.year), r]));
  const { tradeDatesByYear, allOpenDates } = lookback;

  const level1Map = resolveSw2021Level1Map(swNodes);
  const instLevel1Map = new Map();
  for (const m of swMemberships) {
    const key = String(m.instrument_id);
    if (!instLevel1Map.has(key)) instLevel1Map.set(key, new Map());
    const l1 = level1Map.get(String(m.industry_node_id));
    if (l1) instLevel1Map.get(key).set(l1.level1NodeId, l1);
  }

  const barMap = new Map();
  for (const b of bars) {
    const key = String(b.instrument_id);
    if (!barMap.has(key)) barMap.set(key, new Map());
    barMap.get(key).set(b.trade_date, b);
  }
  const valMap = new Map();
  for (const v of valuations) {
    const key = String(v.instrument_id);
    if (!valMap.has(key)) valMap.set(key, new Map());
    valMap.get(key).set(v.trade_date, v);
  }
  const suspMap = new Map();
  for (const s of suspensions) {
    const st = String(s.suspend_type || 'S').trim().toUpperCase();
    if (st !== 'S') continue;
    const key = String(s.instrument_id);
    if (!suspMap.has(key)) suspMap.set(key, new Set());
    suspMap.get(key).add(s.trade_date);
  }

  const stockReports = [];
  let redCount = 0;
  let yellowCount = 0;
  let longSuspensionCount = 0;
  const usedLevel1Ids = new Set();

  for (let groupIdx = 0; groupIdx < industryList.length; groupIdx++) {
    const ind = industryList[groupIdx];
    const groupName = String(ind && ind.industryName ? ind.industryName : '').trim();
    const expectedLevel1Id = ind && ind.industryNodeId ? String(ind.industryNodeId) : null;
    const groupLevel1Ids = new Set();

    for (const rawCode of (ind.codes || [])) {
      const code = String(rawCode).trim().toUpperCase();
      const inst = instByCode.get(code);
      if (!inst) {
        redCount++;
        stockReports.push({
          industryName: groupName,
          canonicalCode: code,
          stockName: null,
          status: 'red',
          reasonCode: 'instrument_missing',
          reason: '证券主档中未找到该 A 股代码',
          years: [],
        });
        continue;
      }

      const l1Nodes = instLevel1Map.get(String(inst.instrument_id));
      if (!l1Nodes || l1Nodes.size === 0) {
        redCount++;
        stockReports.push({
          industryName: groupName,
          canonicalCode: code,
          stockName: inst.name,
          instrumentId: inst.instrument_id,
          swIndustryName: inst.sw_industry_name || null,
          status: 'red',
          reasonCode: 'industry_missing',
          reason: `${code} 在 SW2021 行业分类体系中缺少有效一级行业归属`,
          years: [],
        });
        continue;
      }
      if (l1Nodes.size > 1) {
        redCount++;
        stockReports.push({
          industryName: groupName,
          canonicalCode: code,
          stockName: inst.name,
          instrumentId: inst.instrument_id,
          swIndustryName: inst.sw_industry_name || null,
          status: 'red',
          reasonCode: 'industry_conflict',
          reason: `${code} 存在多个冲突的 SW2021 一级行业归属`,
          years: [],
        });
        continue;
      }

      const [l1] = Array.from(l1Nodes.values());
      groupLevel1Ids.add(l1.level1NodeId);

      const idKey = String(inst.instrument_id);
      const bMap = barMap.get(idKey) || new Map();
      const vMap = valMap.get(idKey) || new Map();
      const sSet = suspMap.get(idKey) || new Set();

      const years = [];
      let stockStatus = 'green';
      for (let yr = startYearNum; yr <= endYear; yr++) {
        const yDates = tradeDatesByYear.get(yr) || [];
        const priorDates = yDates.length
          ? allOpenDates.filter((d) => d < yDates[0]).slice(-MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS)
          : [];
        const cov = resolveYearStockCoverage({
          year: yr,
          yearTradeDates: yDates,
          prevYearTailTradeDates: priorDates.slice(-SHORT_SUSPENSION_MAX_DAYS),
          preYearOpenTradeDates: priorDates,
          isFirstRound: yr === startYearNum,
          listDate: inst.list_date || null,
          barByDate: bMap,
          valByDate: vMap,
          suspendDates: sSet,
        });
        years.push(cov);
        if (cov.status === 'red') {
          stockStatus = 'red';
        } else if (cov.status === 'yellow_long_suspension' && stockStatus !== 'red') {
          stockStatus = 'yellow_long_suspension';
        } else if (cov.status === 'yellow' && stockStatus === 'green') {
          stockStatus = 'yellow';
        }
      }
      if (stockStatus === 'red') redCount++;
      if (stockStatus === 'yellow' || stockStatus === 'yellow_long_suspension') yellowCount++;
      if (stockStatus === 'yellow_long_suspension') longSuspensionCount++;

      stockReports.push({
        industryName: groupName,
        canonicalCode: code,
        stockName: inst.name,
        instrumentId: inst.instrument_id,
        industryNodeId: l1.level1NodeId,
        swIndustryName: l1.level1Name,
        status: stockStatus,
        years,
      });
    }

    if (expectedLevel1Id && Array.from(groupLevel1Ids).some((id) => id !== expectedLevel1Id)) {
      const detail = stockReports
        .slice(-(ind.codes || []).length)
        .map((s) => `${s.stockName || s.canonicalCode}(${s.swIndustryName || '未分类'})`)
        .join('、');
      universeErrors.push(`第 ${groupIdx + 1} 组「${groupName || expectedLevel1Id}」存在不属于该一级行业的股票：${detail}`);
    }
    if (groupLevel1Ids.size > 1) {
      const detail = stockReports
        .slice(-(ind.codes || []).length)
        .map((s) => `${s.stockName || s.canonicalCode}(${s.swIndustryName || '未分类'})`)
        .join('、');
      universeErrors.push(`第 ${groupIdx + 1} 组「${groupName || (groupIdx + 1)}」内股票所属 SW2021 一级行业不一致，每组须同属单一一级行业：${detail}`);
    } else if (groupLevel1Ids.size === 1) {
      const [onlyId] = Array.from(groupLevel1Ids);
      if (usedLevel1Ids.has(onlyId)) {
        universeErrors.push('4 个行业分组须对应 4 个不同的 SW2021 一级行业');
      } else {
        usedLevel1Ids.add(onlyId);
      }
    }
  }

  for (let yr = startYearNum; yr <= endYear; yr++) {
    const calCheck = validateYearTradeCalendar(yr, tradeDatesByYear.get(yr) || [], calSummaryMap.get(yr) || null);
    if (!calCheck.ok) {
      universeErrors.push(calCheck.reason);
    }
  }

  // 按优先级逐年核验十年期国债财富净值首尾覆盖并计算年度总回报
  const bondMapByCode = new Map();
  for (const row of bondWealthSeries) {
    if (!bondMapByCode.has(row.index_code)) bondMapByCode.set(row.index_code, new Map());
    bondMapByCode.get(row.index_code).set(row.trade_date, Number(row.close));
  }

  let selectedBondCode = null;
  let bondReturnsByYear = {};
  let bondYearDetails = [];
  for (const code of BOND_CODE_PRIORITY) {
    const seriesMap = bondMapByCode.get(code);
    if (!seriesMap) continue;
    const returns = {};
    const details = [];
    let allYearsOk = true;
    for (let yr = startYearNum; yr <= endYear; yr++) {
      const yDates = tradeDatesByYear.get(yr) || [];
      if (yDates.length < 2) {
        allYearsOk = false;
        details.push({ year: yr, status: 'red', reason: `${yr} 年交易日历缺失` });
        continue;
      }
      const startTarget = yDates[0];
      const endTarget = yDates[yDates.length - 1];
      const startClose = seriesMap.get(startTarget);
      const endClose = seriesMap.get(endTarget);
      if (!(startClose > 0) || !(endClose > 0)) {
        allYearsOk = false;
        details.push({ year: yr, status: 'red', startTarget, endTarget, reason: `${yr} 年国债财富净值首尾缺失` });
      } else {
        const ret = Number(((endClose / startClose) - 1).toFixed(8));
        returns[yr] = ret;
        details.push({ year: yr, status: 'green', startTarget, endTarget, startClose, endClose, returnRate: ret });
      }
    }
    if (!selectedBondCode || allYearsOk) {
      selectedBondCode = code;
      bondReturnsByYear = returns;
      bondYearDetails = details;
    }
    if (allYearsOk) break;
  }

  const bondWealthCovered = Boolean(selectedBondCode)
    && bondYearDetails.length === totalRounds
    && bondYearDetails.every((d) => d.status === 'green');

  // 真实可转债样本按「剩余期限 × 转股价值位置」9 格分桶校准
  const REQUIRED_TENORS = ['short', 'mid', 'long'];
  const REQUIRED_MONEYNESS = ['otm', 'atm', 'itm'];
  const bucketMap = new Map();
  for (const row of (cbBucketRows || [])) {
    bucketMap.set(`${row.tenor_bucket}|${row.moneyness_bucket}`, row);
  }

  const buckets = {};
  const missingBuckets = [];
  for (const t of REQUIRED_TENORS) {
    for (const m of REQUIRED_MONEYNESS) {
      const key = `${t}|${m}`;
      const row = bucketMap.get(key);
      const premCnt = row ? Number(row.premium_cnt || 0) : 0;
      const bondPremCnt = row ? Number(row.bond_premium_cnt || 0) : 0;
      if (!row || premCnt < 1 || bondPremCnt < 1 || row.median_premium_pct == null || row.median_bond_premium_pct == null) {
        missingBuckets.push(`${key}(转股溢价样本=${premCnt},纯债溢价样本=${bondPremCnt})`);
      } else {
        const medPrem = Number(row.median_premium_pct);
        const medBondPrem = Number(row.median_bond_premium_pct);
        buckets[key] = {
          sampleCount: Number(row.cnt),
          premiumSampleCount: premCnt,
          bondPremiumSampleCount: bondPremCnt,
          cbCount: Number(row.cb_count || 0),
          medianPremiumPct: Number(medPrem.toFixed(2)),
          medianBondPremiumPct: Number(medBondPrem.toFixed(2)),
          volatility: Number(Math.min(0.45, Math.max(0.18, 0.22 + (medPrem / 100) * 0.25)).toFixed(4)),
          discountRate: Number(Math.min(0.055, Math.max(0.022, 0.036 - (medBondPrem / 100) * 0.02)).toFixed(4)),
        };
      }
    }
  }

  const cbCalibrated = missingBuckets.length === 0;
  const cbCalibration = {
    modelVersion: cbCalibrated ? 'cb_model_v2_bucket_calibrated' : 'cb_model_uncalibrated',
    calibratedFromSample: cbCalibrated,
    sampleCount: Number(cbStats.cnt || 0),
    cbCount: Number(cbStats.cb_count || 0),
    coveredBuckets: 9 - missingBuckets.length,
    totalBuckets: 9,
    missingBuckets,
    couponRate: 0.015,
    discountRate: 0.032,
    volatility: 0.28,
    buckets,
  };

  // #171：按已归并的 canonical_code -> instrument 映射校验唯一证券身份，避免 company_instruments 多条关系行误报重复。
  const resolvedInstruments = Array.from(instByCode.values());
  const resolvedInstrumentIds = new Set(resolvedInstruments.map((i) => String(i.instrument_id)));
  if (resolvedInstruments.length > 0 && resolvedInstrumentIds.size !== resolvedInstruments.length) {
    universeErrors.push('解析到重复的证券身份，请检查 12 只股票代码是否互不重复');
  }

  const blockers = [...universeErrors];
  if (redCount > 0) blockers.push(`有 ${redCount} 只股票未通过 15 年数据覆盖预检`);
  if (!bondWealthCovered) {
    blockers.push('十年期国债财富净值序列（如中债 7-10 年期国债财富指数）未覆盖 15 个完整年度，真实场次禁止启用（可改用演示场次）');
  }
  if (!cbCalibrated) {
    blockers.push(`真实可转债样本未覆盖全部剩余期限×转股价值分桶（缺 ${missingBuckets.join(', ')}），无法冻结校准参数，真实场次禁止启用`);
  }

  const report = {
    pass: blockers.length === 0,
    startYear: startYearNum,
    endYear,
    totalRounds,
    lookbackStartDate: lookback.lookbackStartDate,
    taxonomy: 'SW2021',
    ruleVersion: PRECHECK_RULE_VERSION,
    survivorBiasNotice: SURVIVOR_BIAS_NOTICE,
    redCount,
    yellowCount,
    longSuspensionCount,
    blockers,
    bondIndexCode: selectedBondCode,
    bondReturnsByYear,
    bondYearDetails,
    bondCheck: {
      wealthCovered: bondWealthCovered,
      indexCode: selectedBondCode,
      yearDetails: bondYearDetails,
      sovereignYieldBackground: sovYield,
    },
    cbCalibrationCheck: cbStats,
    cbCalibration,
    stockReports,
  };
  const adoptedFactsDigest = computeAdoptedFactsDigest(report);
  report.adoptedFactsDigest = adoptedFactsDigest;
  report.dataVersion = adoptedFactsDigest;
  return report;
}


/**
 * 两阶段只读核验候选批次（共享统一择优 SQL）：
 * 1) 首轮按 ~185 个年度边界交易日快扫；
 * 2) 仅对在目标日命中 'S' 停牌且超出 5 日窗口的极少数候选股，按统一 lookbackStartDate 二次读取完整区间验证长停牌证据。
 */
async function verifyCandidateBatch({ candidates, startYear, totalRounds, lookback }) {
  if (!candidates || candidates.length === 0) return [];
  const endYear = startYear + totalRounds - 1;
  const { lookbackStartDate, endDate, tradeDatesByYear, preWindowTradeDates, allOpenDates } = lookback;
  const boundaryDates = collectWindowBoundaryDates(tradeDatesByYear, preWindowTradeDates, startYear, totalRounds);
  const instIds = candidates.map((c) => Number(c.instrumentId));

  const [bars, valuations, suspensions] = await Promise.all([
    repo.fetchDailyBarsWithAdj(instIds, lookbackStartDate, endDate, null, { tradeDates: boundaryDates }),
    repo.fetchDailyValuations(instIds, lookbackStartDate, endDate, null, { tradeDates: boundaryDates }),
    repo.fetchSuspensions(instIds, lookbackStartDate, endDate, null, { tradeDates: boundaryDates }),
  ]);

  const barMap = new Map();
  for (const b of bars) {
    const key = String(b.instrument_id);
    if (!barMap.has(key)) barMap.set(key, new Map());
    barMap.get(key).set(b.trade_date, b);
  }
  const valMap = new Map();
  for (const v of valuations) {
    const key = String(v.instrument_id);
    if (!valMap.has(key)) valMap.set(key, new Map());
    valMap.get(key).set(v.trade_date, v);
  }
  const suspMap = new Map();
  for (const s of suspensions) {
    const st = String(s.suspend_type || 'S').trim().toUpperCase();
    if (st !== 'S') continue;
    const key = String(s.instrument_id);
    if (!suspMap.has(key)) suspMap.set(key, new Set());
    suspMap.get(key).add(s.trade_date);
  }

  const firstPass = candidates.map((cand) => evaluateCandidateCoverageAcrossYears(cand, {
    startYear,
    endYear,
    tradeDatesByYear,
    allOpenDates,
    bMap: barMap.get(cand.instrumentId) || new Map(),
    vMap: valMap.get(cand.instrumentId) || new Map(),
    sSet: suspMap.get(cand.instrumentId) || new Set(),
  }));

  const fullCheckCandidates = firstPass.filter((r) => r.status === 'red' && r._needsFullRangeCheck);
  if (!fullCheckCandidates.length) {
    return firstPass.map(({ _needsFullRangeCheck, ...rest }) => rest);
  }

  const fullIds = fullCheckCandidates.map((c) => Number(c.instrumentId));
  const [fullBars, fullVals, fullSusps] = await Promise.all([
    repo.fetchDailyBarsWithAdj(fullIds, lookbackStartDate, endDate),
    repo.fetchDailyValuations(fullIds, lookbackStartDate, endDate),
    repo.fetchSuspensions(fullIds, lookbackStartDate, endDate),
  ]);

  const fBarMap = new Map();
  for (const b of fullBars) {
    const key = String(b.instrument_id);
    if (!fBarMap.has(key)) fBarMap.set(key, new Map());
    fBarMap.get(key).set(b.trade_date, b);
  }
  const fValMap = new Map();
  for (const v of fullVals) {
    const key = String(v.instrument_id);
    if (!fValMap.has(key)) fValMap.set(key, new Map());
    fValMap.get(key).set(v.trade_date, v);
  }
  const fSuspMap = new Map();
  for (const s of fullSusps) {
    const st = String(s.suspend_type || 'S').trim().toUpperCase();
    if (st !== 'S') continue;
    const key = String(s.instrument_id);
    if (!fSuspMap.has(key)) fSuspMap.set(key, new Set());
    fSuspMap.get(key).add(s.trade_date);
  }

  const fullResultById = new Map();
  for (const cand of fullCheckCandidates) {
    const res = evaluateCandidateCoverageAcrossYears(cand, {
      startYear,
      endYear,
      tradeDatesByYear,
      allOpenDates,
      bMap: fBarMap.get(cand.instrumentId) || new Map(),
      vMap: fValMap.get(cand.instrumentId) || new Map(),
      sSet: fSuspMap.get(cand.instrumentId) || new Set(),
    });
    const { _needsFullRangeCheck, ...clean } = res;
    fullResultById.set(cand.instrumentId, clean);
  }

  return firstPass.map((r) => {
    if (fullResultById.has(r.instrumentId)) return fullResultById.get(r.instrumentId);
    const { _needsFullRangeCheck, ...clean } = r;
    return clean;
  });
}

/**

/**
 * 核验指定历史窗口的 SW2021 一级行业与股票覆盖状态（严格只读、两阶段边界快扫、仅 ready 行业启用）。
 */
async function verifyIndustryPool({
  startYear,
  totalRounds = 15,
  targetIndustryNodeId = null,
  initialBatchSize = DEFAULT_POOL_BATCH_SIZE,
  requireFullIndustry = false,
  qualifiedStocksPerIndustry = null,
  timeoutMs = 15000,
  now = new Date(),
  sharedBase = null,
  stopAfterQualifiedIndustries = 0,
  skipIndustriesWhenWindowBlocked = false,
} = {}) {
  const startYearNum = Number(startYear);
  const windowCheck = validateWindowBounds(startYearNum, totalRounds, now);
  if (!windowCheck.valid) {
    return {
      windowStatus: { pass: false, blockers: [windowCheck.reason], calendarOk: false, bondWealthCovered: false, cbCalibrated: false },
      dataVersion: '',
      verification: emptyVerification(),
      industries: [],
      excluded: [],
      timedOut: false,
    };
  }

  const endYear = windowCheck.endYear;
  const calendarFetchStart = `${startYearNum - PRE_WINDOW_CALENDAR_BUFFER_YEARS}-12-01`;
  const endDate = `${endYear}-12-31`;

  const {
    dataVersion,
    lookback,
    windowStatus,
    startDates,
    endDates,
    cached: initialCached,
  } = await repo.withReadOnlySnapshot(async (client) => {
    const tradeDates = await repo.fetchCnOpenTradeDates(calendarFetchStart, endDate, client);
    const snapLookback = resolveClassroomLookbackWindow({
      startYear: startYearNum,
      totalRounds,
      sseOpenDates: tradeDates,
    });
    const anchorDates = collectWindowAnchorDates(snapLookback.tradeDatesByYear, startYearNum, totalRounds);
    const calSummaryRows = await repo.fetchCnCalendarSummaryByYear(startYearNum, endYear, client);
    const bondWealthSeries = await repo.fetchBondWealthIndexSeries(`${startYearNum}-01-01`, endDate, client);
    const cbStats = sharedBase ? sharedBase.cbStats : await repo.fetchCbCalibrationSampleStats(client);
    const cbBucketRows = sharedBase ? sharedBase.cbBuckets : await repo.fetchCbCalibrationBuckets(client);

    const calSummaryMap = new Map((calSummaryRows || []).map((r) => [Number(r.year), r]));
    const snapWindowStatus = evaluateBondAndCbPublicGate({
      startYear: startYearNum,
      totalRounds,
      tradeDatesByYear: snapLookback.tradeDatesByYear,
      calSummaryMap,
      bondWealthSeries,
      cbStats,
      cbBucketRows,
    });

    const snapStartDates = snapLookback.tradeDatesByYear.get(startYearNum) || [];
    const snapEndDates = snapLookback.tradeDatesByYear.get(endYear) || [];
    if (skipIndustriesWhenWindowBlocked && !snapWindowStatus.pass) {
      return {
        dataVersion: sharedBase && typeof sharedBase.dataVersion === 'string' ? sharedBase.dataVersion : '',
        lookback: snapLookback,
        windowStatus: snapWindowStatus,
        startDates: snapStartDates,
        endDates: snapEndDates,
        cached: null,
      };
    }
    if (snapStartDates.length < 2 || snapEndDates.length < 2) {
      return {
        dataVersion: sharedBase && typeof sharedBase.dataVersion === 'string' ? sharedBase.dataVersion : '',
        lookback: snapLookback,
        windowStatus: snapWindowStatus,
        startDates: snapStartDates,
        endDates: snapEndDates,
        cached: null,
      };
    }

    // 若单测显式 monkey-patch 了 fetchFactsDataVersion 则兼容调用之；正常路径走轻量 fetchWindowPoolVersion。
    // 反馈 #119：始终按当前窗口计算 dataVersion，保证 getCreationOptions 与 sampleRealClassroomSelection 命中同一 windowPoolCache。
    const factsVersionPatched = repo._origFetchFactsDataVersion && repo.fetchFactsDataVersion !== repo._origFetchFactsDataVersion;
    const snapDataVersion = factsVersionPatched
      ? await repo.fetchFactsDataVersion({ startDate: snapLookback.lookbackStartDate, endDate }, client)
      : (sharedBase && typeof sharedBase.dataVersion === 'string' && (!client || typeof client.query !== 'function')
        ? sharedBase.dataVersion
        : await repo.fetchWindowPoolVersion({
          lookbackStartDate: snapLookback.lookbackStartDate,
          startDate: `${startYearNum}-01-01`,
          endDate,
          anchorDates,
        }, client));

    const cacheKey = `${startYearNum}|${totalRounds}|SW2021|${PRECHECK_RULE_VERSION}|${snapDataVersion}`;
    let snapCached = windowPoolCache.get(cacheKey);
    if (!snapCached) {
      const nodes = await repo.fetchSw2021IndustryTree(client);
      const candidateRows = await repo.fetchCnStockCandidatesForWindow({
        firstTradeDate: snapStartDates[0],
        lastTradeDate: snapEndDates[snapEndDates.length - 1],
        excludeRiskWarning: true,
      }, client);
      snapCached = windowPoolCache.get(cacheKey);
      if (!snapCached) {
        const level1Map = resolveSw2021Level1Map(nodes);
        const grouped = groupCandidatesByLevel1Industry(candidateRows, level1Map);
        snapCached = {
          lock: Promise.resolve(),
          excluded: grouped.excluded,
          industries: grouped.industries.map((ind) => ({
            industryNodeId: ind.industryNodeId,
            industryCode: ind.industryCode,
            industryName: ind.industryName,
            candidates: ind.candidates,
            nextCursor: 0,
            qualifiedIds: new Set(),
            rejectedIds: new Set(),
            clean: [],
            longSuspension: [],
            qualified: [],
            rejected: [],
          })),
        };
        windowPoolCache.set(cacheKey, snapCached);
      }
    }

    return {
      dataVersion: snapDataVersion,
      lookback: snapLookback,
      windowStatus: snapWindowStatus,
      startDates: snapStartDates,
      endDates: snapEndDates,
      cached: snapCached,
    };
  });

  if (skipIndustriesWhenWindowBlocked && !windowStatus.pass) {
    return {
      windowStatus,
      dataVersion,
      verification: emptyVerification(),
      industries: [],
      excluded: [],
      timedOut: false,
    };
  }

  if (startDates.length < 2 || endDates.length < 2) {
    return {
      windowStatus,
      dataVersion,
      verification: emptyVerification(),
      industries: [],
      excluded: [],
      timedOut: false,
    };
  }
  const cached = initialCached;

  const deadline = Date.now() + Math.max(0, Number(timeoutMs));
  const qualifiedTarget = Math.max(0, Number(stopAfterQualifiedIndustries) || 0);
  const batchSize = Math.max(10, Number(initialBatchSize) || DEFAULT_POOL_BATCH_SIZE);
  const countEnabledIndustries = () => cached.industries.reduce(
    (total, item) => total + (item.qualified.length >= 3 ? 1 : 0), 0
  );

  const runBatchVerify = async () => {
    let timedOut = false;
    const targetList = targetIndustryNodeId
      ? cached.industries.filter((ind) => ind.industryNodeId === String(targetIndustryNodeId))
      : cached.industries;
    const wantFull = requireFullIndustry || Boolean(targetIndustryNodeId);
    const enough = (industry) => qualifiedStocksPerIndustry == null
      ? industry.qualified.length >= 3
      : industry.clean.length >= qualifiedStocksPerIndustry;

    for (const ind of targetList) {
      while (ind.nextCursor < ind.candidates.length) {
        if (!wantFull && enough(ind) && ind.nextCursor >= Math.min(batchSize, ind.candidates.length)) {
          break;
        }
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        const batch = ind.candidates.slice(ind.nextCursor, ind.nextCursor + batchSize);
        const results = await verifyCandidateBatch({
          candidates: batch,
          startYear: startYearNum,
          totalRounds,
          lookback,
        });
        // 必须在查询成功后再推进游标，确保单批瞬时异常重试时不跳过该批候选股
        ind.nextCursor += batch.length;
        for (const r of results) {
          if (r.status === 'green' || r.status === 'yellow' || r.status === 'yellow_long_suspension') {
            if (!ind.qualifiedIds.has(r.instrumentId)) {
              ind.qualifiedIds.add(r.instrumentId);
              if (r.status === 'yellow_long_suspension') ind.longSuspension.push(r);
              else ind.clean.push(r);
              ind.qualified = [...ind.clean, ...ind.longSuspension];
            }
          } else if (!ind.rejectedIds.has(r.instrumentId)) {
            ind.rejectedIds.add(r.instrumentId);
            ind.rejected.push(r);
          }
        }
        if (!wantFull && enough(ind)) {
          break;
        }
      }
      if (timedOut) break;
      if (qualifiedTarget > 0 && countEnabledIndustries() >= qualifiedTarget) break;
    }
    return timedOut;
  };

  const lockStep = cached.lock.then(runBatchVerify, runBatchVerify);
  cached.lock = lockStep.catch(() => {});
  const timedOut = await lockStep;

  const industries = cached.industries.map((ind) => {
    const exhausted = ind.nextCursor >= ind.candidates.length;
    const enabled = ind.qualified.length >= 3;
    // 行业四态：ready（已就绪可用）| verifying（校验中）| pending_backfill（主档充足待补齐）| insufficient（主档候选不足）
    let status = 'insufficient';
    if (enabled) status = 'ready';
    else if (!exhausted) status = 'verifying';
    else if (ind.candidates.length >= 3) status = 'pending_backfill';

    return {
      industryNodeId: ind.industryNodeId,
      industryCode: ind.industryCode,
      industryName: ind.industryName,
      coarseCount: ind.candidates.length,
      verifiedCount: ind.nextCursor,
      cleanCount: ind.clean.length,
      longSuspensionCount: ind.longSuspension.length,
      qualifiedCount: ind.qualified.length,
      rejectedCount: ind.rejected.length,
      rejectionSummary: aggregateRejectionSummary(ind.rejected, 3),
      enabled,
      completed: exhausted,
      status,
      qualifiedStocks: ind.qualified,
      cleanStocks: ind.clean,
      longSuspensionStocks: ind.longSuspension,
    };
  });

  const qualifiedIndustriesCount = industries.filter((i) => i.enabled).length;
  const pendingBackfillIndustryCount = industries.filter((i) => i.status === 'pending_backfill').length;
  const verification = {
    timedOut,
    candidateCount: industries.reduce((total, item) => total + Number(item.coarseCount || 0), 0),
    verifiedCount: industries.reduce((total, item) => total + Number(item.verifiedCount || 0), 0),
    rejectedCount: industries.reduce((total, item) => total + Number(item.rejectedCount || 0), 0),
    remainingIndustryCount: industries.filter((item) => item.status === 'verifying').length,
    qualifiedIndustryCount: qualifiedIndustriesCount,
    pendingBackfillIndustryCount,
    rejectionSummary: aggregateRejectionSummary(cached.industries.flatMap((item) => item.rejected)),
  };
  const fullBlockers = [...windowStatus.blockers];
  if (qualifiedIndustriesCount < 4) {
    fullBlockers.push(`当前仅有 ${qualifiedIndustriesCount} 个合格一级行业（需至少 4 个且每行业至少 3 只合格股）`);
  }
  if (!verification.candidateCount) {
    fullBlockers.push('当前窗口没有可核验的候选股票（上市/退市日期或行业归属过滤后为空）');
  }
  if (timedOut && qualifiedIndustriesCount < 4) {
    fullBlockers.push(`行业核验未在本次时限内完成（已核验 ${verification.verifiedCount}/${verification.candidateCount} 只候选），可再次加载继续核验`);
  }

  return {
    windowStatus: {
      ...windowStatus,
      pass: fullBlockers.length === 0,
      blockers: fullBlockers,
      qualifiedIndustriesCount,
      pendingBackfillIndustryCount,
    },
    dataVersion,
    lookbackStartDate: lookback.lookbackStartDate,
    taxonomy: 'SW2021',
    survivorBiasNotice: SURVIVOR_BIAS_NOTICE,
    verification,
    industries,
    excluded: cached.excluded,
    timedOut,
  };
}

const CANDIDATE_TAXONOMY = 'SW2021';

function candidatePoolScope(totalRounds, startYear = null) {
  return { totalRounds, startYear, taxonomy: CANDIDATE_TAXONOMY, ruleVersion: PRECHECK_RULE_VERSION };
}

async function readPublishedCreationOptions({ startYear = null, totalRounds = 15 } = {}) {
  const rows = await repo.listPublishedCandidatePools(candidatePoolScope(totalRounds));
  const availableWindows = rows.filter((r) => r.payload.windowStatus.pass).map((r) => ({
    startYear: r.start_year,
    endYear: r.start_year + totalRounds - 1,
    qualifiedIndustriesCount: r.payload.windowStatus.qualifiedIndustriesCount,
    dataVersion: r.data_version,
  }));
  const selectedStartYear = startYear == null
    ? (availableWindows.at(-1)?.startYear || 2011)
    : Number(startYear);
  const row = rows.find((r) => r.start_year === selectedStartYear);
  return {
    availableWindows,
    selectedStartYear,
    onlyOneWindowNote: null,
    windowDiagnostics: rows.filter((r) => !r.payload.windowStatus.pass).map((r) => ({
      startYear: r.start_year,
      endYear: r.start_year + totalRounds - 1,
      blockers: r.payload.windowStatus.blockers,
    })),
    windowStatus: row ? row.payload.windowStatus : {
      pass: false,
      blockers: ['此历史窗口尚未生成候选池。请选择已就绪窗口，或请运维在 A10 生成候选池。'],
    },
    dataVersion: row ? row.data_version : '',
    verification: row ? row.payload.verification : emptyVerification(),
    industries: row ? row.payload.industries.map(({ qualifiedStocks, cleanStocks, longSuspensionStocks, ...industry }) => industry) : [],
  };
}

// 既有 A10 是唯一发布入口。失败或超时不覆盖上一次完整结果。
async function refreshPublishedCandidatePool({ startYear = 2011, totalRounds = 15, perIndustryTarget = 6 } = {}) {
  const buildStartedAt = new Date();
  const pool = await verifyIndustryPool({
    startYear,
    totalRounds,
    qualifiedStocksPerIndustry: perIndustryTarget,
    timeoutMs: 180000,
    skipIndustriesWhenWindowBlocked: true,
  });
  if (pool.timedOut || !pool.dataVersion) {
    return { published: false, reason: pool.timedOut ? 'verification_timeout' : 'window_unavailable', blockers: pool.windowStatus.blockers };
  }

  const currentVersion = await repo.withReadOnlySnapshot(async (client) => {
    const endYear = Number(startYear) + totalRounds - 1;
    const endDate = `${endYear}-12-31`;
    const tradeDates = await repo.fetchCnOpenTradeDates(`${Number(startYear) - PRE_WINDOW_CALENDAR_BUFFER_YEARS}-12-01`, endDate, client);
    const lookback = resolveClassroomLookbackWindow({ startYear: Number(startYear), totalRounds, sseOpenDates: tradeDates });
    return repo.fetchWindowPoolVersion({
      lookbackStartDate: lookback.lookbackStartDate,
      startDate: `${startYear}-01-01`,
      endDate,
      anchorDates: collectWindowAnchorDates(lookback.tradeDatesByYear, Number(startYear), totalRounds),
    }, client);
  });
  if (currentVersion !== pool.dataVersion) {
    return { published: false, reason: 'data_changed_during_verification' };
  }

  const stockRef = ({ canonicalCode, instrumentId, status }) => ({ canonicalCode, instrumentId, status });
  const industries = pool.industries.map((industry) => {
    const cleanStocks = industry.cleanStocks.slice(0, perIndustryTarget).map(stockRef);
    const longSuspensionStocks = industry.longSuspensionStocks.slice(0, Math.max(0, perIndustryTarget - cleanStocks.length)).map(stockRef);
    const qualifiedStocks = [...cleanStocks, ...longSuspensionStocks];
    return {
      industryNodeId: industry.industryNodeId,
      industryCode: industry.industryCode,
      industryName: industry.industryName,
      status: industry.status,
      enabled: industry.enabled,
      coarseCount: industry.coarseCount,
      verifiedCount: industry.verifiedCount,
      rejectionSummary: industry.rejectionSummary,
      cleanCount: cleanStocks.length,
      longSuspensionCount: longSuspensionStocks.length,
      qualifiedCount: qualifiedStocks.length,
      cleanStocks,
      longSuspensionStocks,
      qualifiedStocks,
    };
  });
  const published = await repo.publishCandidatePool({
    ...candidatePoolScope(totalRounds, Number(startYear)),
    dataVersion: pool.dataVersion,
    buildStartedAt,
    payload: { windowStatus: pool.windowStatus, verification: pool.verification, industries },
  });
  return {
    published,
    ready: pool.windowStatus.pass,
    dataVersion: pool.dataVersion,
    qualifiedIndustriesCount: pool.windowStatus.qualifiedIndustriesCount,
    blockers: pool.windowStatus.blockers,
  };
}

/**
 * 列出可建场的 15 年历史窗口及当前窗口的一级行业选项（严格只读，外采 0 次）。
 */
async function getCreationOptions({ startYear = null, totalRounds = 15, timeoutMs = 4000, currentWindowTimeoutMs = null, now = new Date() } = {}) {
  const sseYears = await repo.fetchAvailableSseYears();
  const sseYearMap = new Map(sseYears.map((r) => [Number(r.year), r]));
  const maxCompletedYear = getShanghaiCurrentYear(now) - 1;
  const minYear = sseYears.length > 0 ? Number(sseYears[0].year) : 2005;

  const candidateStartYears = [];
  for (let sy = minYear; sy + totalRounds - 1 <= maxCompletedYear; sy++) {
    let calOk = true;
    for (let y = sy; y <= sy + totalRounds - 1; y++) {
      const row = sseYearMap.get(y);
      if (!row || Number(row.cnt) < MIN_SSE_OPEN_DAYS_PER_YEAR || String(row.first_date).slice(5) > '01-15' || String(row.last_date).slice(5) < '12-20') {
        calOk = false;
        break;
      }
    }
    if (calOk) candidateStartYears.push(sy);
  }

  const availableWindows = [];
  const windowDiagnostics = [];
  const sharedBase = candidateStartYears.length
    ? await repo.withReadOnlySnapshot((client) => repo.fetchCreationWindowBase({
      lookbackStartDate: `${candidateStartYears[0] - PRE_WINDOW_CALENDAR_BUFFER_YEARS}-12-01`,
      startDate: `${candidateStartYears[0]}-01-01`,
      endDate: `${candidateStartYears[candidateStartYears.length - 1] + totalRounds - 1}-12-31`,
    }, client))
    : null;

  for (const sy of candidateStartYears) {
    const poolRes = await verifyIndustryPool({
      startYear: sy,
      totalRounds,
      initialBatchSize: DEFAULT_POOL_BATCH_SIZE,
      requireFullIndustry: false,
      timeoutMs: Math.min(timeoutMs, 4000),
      now,
      sharedBase,
      stopAfterQualifiedIndustries: 4,
      skipIndustriesWhenWindowBlocked: true,
    });
    if (poolRes.windowStatus.pass) {
      availableWindows.push({
        startYear: sy,
        endYear: sy + totalRounds - 1,
        qualifiedIndustriesCount: poolRes.windowStatus.qualifiedIndustriesCount,
        dataVersion: poolRes.dataVersion,
      });
    } else {
      windowDiagnostics.push({
        startYear: sy,
        endYear: sy + totalRounds - 1,
        timedOut: Boolean(poolRes.timedOut),
        verification: poolRes.verification || emptyVerification(),
        blockers: poolRes.windowStatus.blockers,
      });
    }
  }

  const targetYear = startYear != null
    ? Number(startYear)
    : (availableWindows.length > 0 ? availableWindows[availableWindows.length - 1].startYear : (candidateStartYears[0] || 2011));

  const currentPool = await verifyIndustryPool({
    startYear: targetYear,
    totalRounds,
    initialBatchSize: DEFAULT_POOL_BATCH_SIZE,
    requireFullIndustry: true,
    timeoutMs: currentWindowTimeoutMs != null ? currentWindowTimeoutMs : timeoutMs,
    now,
    sharedBase,
    skipIndustriesWhenWindowBlocked: true,
  });

  let onlyOneWindowNote = null;
  if (availableWindows.length === 1) {
    const w = availableWindows[0];
    onlyOneWindowNote = `当前仅 ${w.startYear}–${w.endYear} 窗口同时满足交易日历、国债财富净值、转债校准及至少 4 个合格一级行业门槛。`;
  }

  return {
    availableWindows,
    onlyOneWindowNote,
    windowDiagnostics,
    selectedStartYear: targetYear,
    ...currentPool,
  };
}


/**
 * 教师随机抽样（严格只读、外采 0 次、仅从已核验 ready 行业抽取）。
 */
async function sampleRealClassroomSelection({
  startYear,
  totalRounds = 15,
  lockedGroups = [],
  targetGroupIndex = null,
  excludeComboKey = null,
  seed = null,
  timeoutMs = 60000,
  now = new Date(),
  publishedOnly = false,
  expectedDataVersion = null,
}) {
  const targetIndId = (targetGroupIndex != null && lockedGroups[targetGroupIndex])
    ? lockedGroups[targetGroupIndex].industryNodeId
    : null;
  let publishedPool;
  if (publishedOnly) {
    const bounds = validateWindowBounds(Number(startYear), totalRounds, now);
    if (!bounds.valid) {
      const err = new Error(bounds.reason);
      err.status = 400;
      throw err;
    }
    const [row] = await repo.listPublishedCandidatePools(candidatePoolScope(totalRounds, Number(startYear)));
    if (!row) {
      const err = new Error('此历史窗口尚未生成候选池。请选择已就绪窗口，或请运维在 A10 生成候选池。');
      err.status = 409;
      err.extra = { code: 'CANDIDATE_POOL_NOT_READY' };
      throw err;
    }
    if (targetIndId && expectedDataVersion && expectedDataVersion !== row.data_version) {
      const err = new Error('候选池已更新，请换一批后再重抽单组。');
      err.status = 409;
      err.extra = { code: 'CANDIDATE_POOL_CHANGED' };
      throw err;
    }
    publishedPool = { ...row.payload, dataVersion: row.data_version };
  }
  const poolRes = publishedPool || await verifyIndustryPool({
    startYear,
    totalRounds,
    targetIndustryNodeId: targetIndId,
    initialBatchSize: DEFAULT_POOL_BATCH_SIZE,
    requireFullIndustry: !targetIndId,
    timeoutMs,
    now,
    skipIndustriesWhenWindowBlocked: true,
  });

  if (poolRes.timedOut) {
    const err = new Error('候选股票池核验超时，尚未形成完整合格池，请重试后再抽样');
    err.status = 409;
    err.extra = { code: 'POOL_VERIFICATION_INCOMPLETE', timedOut: true, windowStatus: poolRes.windowStatus };
    throw err;
  }

  if (targetIndId && !publishedOnly) {
    const targetInd = poolRes.industries.find((i) => i.industryNodeId === String(targetIndId));
    if (targetInd && !targetInd.completed && !targetInd.enabled) {
      const err = new Error(`行业「${targetInd.industryName}」候选尚未核验完成，请重试后再抽样`);
      err.status = 409;
      err.extra = { code: 'POOL_VERIFICATION_INCOMPLETE', timedOut: true };
      throw err;
    }
  }

  const enabledIndustries = poolRes.industries.filter((i) => i.enabled);
  const pendingBackfillIndustries = poolRes.industries
    .filter((i) => i.status === 'pending_backfill')
    .map((i) => ({
      industryNodeId: i.industryNodeId,
      industryCode: i.industryCode,
      industryName: i.industryName,
      qualifiedCount: i.qualifiedCount,
      coarseCount: i.coarseCount,
      rejectionSummary: i.rejectionSummary,
    }));

  if (!poolRes.windowStatus.pass || enabledIndustries.length < 4) {
    const msg = poolRes.windowStatus.blockers.length
      ? `${poolRes.windowStatus.blockers.join('；')}（可切换已就绪窗口或联系运维执行沙盘历史窗口补齐）`
      : `当前仅有 ${enabledIndustries.length} 个已就绪一级行业（需至少 4 个，请联系运维执行沙盘历史窗口补齐）`;
    const err = new Error(msg);
    err.status = 400;
    err.extra = {
      windowStatus: poolRes.windowStatus,
      pendingBackfillIndustries,
      verification: poolRes.verification,
    };
    throw err;
  }

  const sampled = buildRandomUniverseSelection({
    enabledIndustries,
    lockedGroups,
    targetGroupIndex,
    excludeComboKey,
    seed,
  });

  return {
    startYear: Number(startYear),
    dataVersion: poolRes.dataVersion,
    taxonomy: 'SW2021',
    survivorBiasNotice: SURVIVOR_BIAS_NOTICE,
    windowStatus: poolRes.windowStatus,
    industries: poolRes.industries.map((ind) => ({
      industryNodeId: ind.industryNodeId,
      industryCode: ind.industryCode,
      industryName: ind.industryName,
      coarseCount: ind.coarseCount,
      verifiedCount: ind.verifiedCount,
      cleanCount: ind.cleanCount,
      longSuspensionCount: ind.longSuspensionCount,
      qualifiedCount: ind.qualifiedCount,
      enabled: ind.enabled,
      status: ind.status,
    })),
    groups: sampled.groups,
    notes: sampled.notes,
  };
}


const {
  ensureRealClassroomDataAndPrecheck,
  planClassroomPrewarm,
  runClassroomWindowBackfill,
} = createPrecheckBackfillService({
  runRealPrecheck,
  verifyCandidateBatch,
  verifyIndustryPool,
  clearWindowPoolCache,
  refreshPublishedCandidatePool,
});

module.exports = {
  PRECHECK_RULE_VERSION,
  SURVIVOR_BIAS_NOTICE,
  MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS,
  getShanghaiCurrentYear,
  validateWindowBounds,
  validateYearTradeCalendar,
  resolveClassroomLookbackWindow,
  collectWindowBoundaryDates,
  collectWindowAnchorDates,
  resolveSw2021Level1Map,
  groupCandidatesByLevel1Industry,
  sampleUniformWithoutReplacement,
  buildRandomUniverseSelection,
  resolveYearStockCoverage,
  buildAdoptedFactsSnapshot,
  computeAdoptedFactsDigest,
  clearWindowPoolCache,
  runRealPrecheck,
  ensureRealClassroomDataAndPrecheck,
  verifyIndustryPool,
  getCreationOptions,
  sampleRealClassroomSelection,
  readPublishedCreationOptions,
  refreshPublishedCandidatePool,
  planClassroomPrewarm,
  runClassroomWindowBackfill,
};

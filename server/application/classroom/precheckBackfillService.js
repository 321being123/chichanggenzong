'use strict';

// 模拟课堂历史窗口回填与预热规划编排（2026-12-28 Item 11 拆分自 classroomPrecheckService.js）
const repo = require('../../repositories/classroomRepository');
const stockProjection = require('../../repositories/stockProjectionRepository');
const suspensionRepo = require('../../repositories/convertibleBondSuspensionSyncRepository');
const tradeCalendarRepo = require('../../repositories/tradeCalendarRepository');
const marketDatasets = require('../../dataAccess/marketDatasets');
const referenceDatasets = require('../../dataAccess/referenceDatasets');
const pbProjectionSync = require('../../services/pbProjectionSync');
const { marketMultiple } = require('../../domain/stockFacts');
const { parseStrictFiniteNumber, parseStrictPositiveNumber, strictYmd } = require('../../services/tushareFormat');
const rules = require('../../domain/classroomPrecheckRules');
const {
  PRE_WINDOW_CALENDAR_BUFFER_YEARS,
  DEFAULT_POOL_BATCH_SIZE,
  validateWindowBounds,
  validateYearTradeCalendar,
  resolveClassroomLookbackWindow,
  resolveSw2021Level1Map,
  groupCandidatesByLevel1Industry,
  evaluateCandidateCoverageAcrossYears,
  summarizeCandidateRejection,
} = rules;

function createPrecheckBackfillService({ runRealPrecheck, verifyCandidateBatch, verifyIndustryPool, clearWindowPoolCache, refreshPublishedCandidatePool }) {
function formatIsoTradeDate(raw) {
  const s = String(raw || '').replace(/-/g, '').trim();
  if (!/^\d{8}$/.test(s)) return null;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

function monthsOfDates(dates) {
  const set = new Set();
  for (const d of dates || []) {
    if (typeof d === 'string' && d.length >= 7) set.add(d.slice(0, 7));
  }
  return Array.from(set).sort();
}

/**
 * 补齐前置 250 交易日与窗口内的 SSE 交易日历（A10 补数与预热共用）。
 */
async function ensureSseCalendarForWindow({ startYear, totalRounds = 15, deps = {} }) {
  const startYearNum = Number(startYear);
  const endYear = startYearNum + totalRounds - 1;
  const calStart = `${startYearNum - PRE_WINDOW_CALENDAR_BUFFER_YEARS}-12-01`;
  const calEnd = `${endYear}-12-31`;
  const refDs = deps.referenceDatasets || referenceDatasets;
  const calRepo = deps.tradeCalendarRepo || tradeCalendarRepo;
  const crRepo = deps.repo || repo;

  const existingOpen = await crRepo.fetchCnOpenTradeDates(calStart, calEnd);
  const lookback = resolveClassroomLookbackWindow({ startYear: startYearNum, totalRounds, sseOpenDates: existingOpen });
  const missingWindowYears = [];
  for (let yr = startYearNum; yr <= endYear; yr++) {
    const check = validateYearTradeCalendar(yr, lookback.tradeDatesByYear.get(yr) || []);
    if (!check.ok) missingWindowYears.push(yr);
  }
  const missingYears = [...missingWindowYears];
  if (!lookback.hasFullLookbackCalendar) {
    missingYears.unshift(startYearNum - 2, startYearNum - 1);
  }
  if (!missingYears.length || typeof refDs.readTradingCalendar !== 'function') {
    return { backfilledDays: 0, lookback };
  }

  const fetchStart = `${Math.min(...missingYears)}-01-01`;
  const fetchEnd = `${Math.max(...missingYears)}-12-31`;
  let rawRows = [];
  try {
    rawRows = await refDs.readTradingCalendar({ exchange: 'SSE', startDate: fetchStart, endDate: fetchEnd });
  } catch (err) {
    if (missingWindowYears.length > 0) throw err;
    return { backfilledDays: 0, lookback, calendarWarning: err && err.message ? err.message : String(err) };
  }
  const toUpsert = [];
  for (const r of rawRows || []) {
    const td = formatIsoTradeDate(r.cal_date || r.trade_date);
    if (!td) continue;
    toUpsert.push({
      exchange: 'SSE',
      trade_date: td,
      is_open: String(r.is_open) === '1' || r.is_open === true,
      raw_payload: r,
    });
  }
  if (toUpsert.length && typeof calRepo.upsertCalendarRows === 'function') {
    await calRepo.upsertCalendarRows(toUpsert, 'tushare');
  }
  const refreshedOpen = await crRepo.fetchCnOpenTradeDates(calStart, calEnd);
  const nextLookback = resolveClassroomLookbackWindow({ startYear: startYearNum, totalRounds, sseOpenDates: refreshedOpen });
  return { backfilledDays: toUpsert.length, lookback: nextLookback };
}

/**
 * 单只证券批量补齐（使用 jsonb_to_recordset 4 条批量 SQL + 统一 lookbackStartDate + A 股金融五端点分流）。
 */
async function backfillSingleStock({ inst, startDate, endDate, fsTableType = null, deps = {} }) {
  const ds = deps.marketDatasets || marketDatasets;
  const refDs = deps.referenceDatasets || referenceDatasets;
  const proj = deps.stockProjection || stockProjection;
  const suspRepository = deps.suspensionRepo || suspensionRepo;
  const crRepo = deps.repo || repo;
  const pbSync = deps.pbProjectionSync !== undefined ? deps.pbProjectionSync : pbProjectionSync;

  const startYr = Number(String(startDate).slice(0, 4));
  const endYr = Number(String(endDate).slice(0, 4));

  async function fetchSuspensionsInChunks(tsCode) {
    const all = [];
    for (let y = startYr; y <= endYr; y += 5) {
      const segStart = `${y}-01-01`;
      const segEnd = `${Math.min(endYr, y + 4)}-12-31`;
      const rows = await refDs.readSuspensions({ tsCode, startDate: segStart, endDate: segEnd });
      if (Array.isArray(rows) && rows.length) all.push(...rows);
    }
    return all;
  }

  const code = inst.canonical_code || inst.canonicalCode;
  const instrumentId = Number(inst.instrument_id || inst.instrumentId);
  const errors = [];

  const [dailyRows, factorRows, valRows, suspRows] = await Promise.all([
    ds.readStockDailySeries({ tsCode: code, startDate, endDate, market: 'cn' }),
    ds.readAdjustmentFactorSeries({ tsCode: code, startDate, endDate }),
    ds.readStockValuationHistory({ tsCode: code, startDate, endDate, fsTableType }),
    fetchSuspensionsInChunks(code).catch((err) => {
      errors.push({ code, message: `停牌日历补全失败：${err && err.message ? err.message : String(err)}` });
      return [];
    }),
  ]);

  let filledBars = 0;
  let filledFactors = 0;
  let filledValuations = 0;
  let filledSuspensions = 0;
  const valuationDates = [];
  const suspensionDates = [];

  await crRepo.withTransaction(async (client) => {
    const sources = await proj.sourceIds(client);
    const expectedCode = String(code || '').trim().toUpperCase();
    const startYmd = strictYmd(startDate);
    const endYmd = strictYmd(endDate);
    const inScopeRow = (r) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
      if (r.ts_code !== undefined && r.ts_code !== null && String(r.ts_code).trim().toUpperCase() !== expectedCode) return null;
      const ymd = strictYmd(r.trade_date);
      if (!ymd || (startYmd && ymd < startYmd) || (endYmd && ymd > endYmd)) return null;
      return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    };
    const dedupeByDateRejectConflict = (items, compareFields) => {
      const kept = new Map();
      const sigs = new Map();
      const conflicted = new Set();
      for (const item of items) {
        const key = item.tradeDate;
        if (!key || conflicted.has(key)) continue;
        const sig = JSON.stringify(compareFields.map(f => item[f] == null ? null : item[f]));
        if (!kept.has(key)) { kept.set(key, item); sigs.set(key, sig); }
        else if (sigs.get(key) !== sig) { kept.delete(key); sigs.delete(key); conflicted.add(key); }
      }
      return [...kept.values()];
    };
    const rawBars = [];
    for (const r of dailyRows || []) {
      const td = inScopeRow(r);
      const close = parseStrictPositiveNumber(r && r.close);
      if (!td || close === null) continue;
      const sid = sources[r.source_code] || sources.tushare;
      if (!sid) continue;
      rawBars.push({ instrumentId, tradeDate: td, sourceId: sid, close });
    }
    const barBatch = dedupeByDateRejectConflict(rawBars, ['close']);
    const rawFactors = [];
    for (const r of factorRows || []) {
      const td = inScopeRow(r);
      const adjFactor = parseStrictPositiveNumber(r && r.adj_factor);
      if (!td || adjFactor === null) continue;
      const sid = sources[r.source_code] || sources.tushare;
      if (!sid) continue;
      rawFactors.push({ instrumentId, tradeDate: td, sourceId: sid, adjFactor });
    }
    const factorBatch = dedupeByDateRejectConflict(rawFactors, ['adjFactor']);
    const isMalformedNum = v => v !== null && v !== undefined && parseStrictFiniteNumber(v) === null;
    const rawVals = [];
    for (const r of valRows || []) {
      const td = inScopeRow(r);
      if (!td) continue;
      if (isMalformedNum(r.pb) || isMalformedNum(r.total_mv)) continue;
      const sid = sources[r.source_code] || sources.tushare;
      if (!sid) continue;
      const dv = parseStrictFiniteNumber(r.dv_ttm);
      const mv = parseStrictFiniteNumber(r.total_mv);
      const circMv = parseStrictFiniteNumber(r.circ_mv);
      if (mv !== null && mv <= 0) continue;
      const item = {
        instrumentId,
        tradeDate: td,
        sourceId: sid,
        peStatic: marketMultiple(r.pe),
        peTtm: marketMultiple(r.pe_ttm),
        pb: marketMultiple(r.pb),
        dividendYieldTtm: dv === null ? null : dv / 100,
        totalMarketCap: mv === null ? null : mv * 10000,
        circulatingMarketCap: circMv === null ? null : circMv * 10000,
        freeFloatMarketCap: null,
        currencyCode: 'CNY',
      };
      if ([item.peStatic, item.peTtm, item.pb, item.dividendYieldTtm, item.totalMarketCap, item.circulatingMarketCap].every(v => v === null)) continue;
      rawVals.push(item);
    }
    const valBatch = dedupeByDateRejectConflict(rawVals, ['peStatic', 'peTtm', 'pb', 'dividendYieldTtm', 'totalMarketCap', 'circulatingMarketCap']);
    for (const item of valBatch) valuationDates.push(item.tradeDate);
    const suspMapByDate = new Map();
    for (const r of suspRows || []) {
      const td = formatIsoTradeDate(r.trade_date);
      if (!td) continue;
      const prev = suspMapByDate.get(td);
      const nextType = String(r.suspend_type || 'S').trim().toUpperCase();
      if (!prev || nextType === 'S') {
        suspMapByDate.set(td, {
          instrument_id: instrumentId,
          trade_date: td,
          suspend_type: nextType,
          suspend_reason: r.suspend_reason || '',
          raw_payload: r,
        });
      }
    }
    const suspBatch = Array.from(suspMapByDate.values());

    if (barBatch.length) {
      if (typeof proj.upsertDailyBarsBatch === 'function') {
        filledBars = await proj.upsertDailyBarsBatch(barBatch, client);
      } else {
        for (const item of barBatch) {
          await proj.upsertDailyBar(item, client);
          filledBars++;
        }
      }
    }
    if (factorBatch.length) {
      if (typeof proj.upsertAdjustmentFactorsBatch === 'function') {
        filledFactors = await proj.upsertAdjustmentFactorsBatch(factorBatch, client);
      } else {
        for (const item of factorBatch) {
          await proj.upsertAdjustmentFactor(item, client);
          filledFactors++;
        }
      }
    }
    if (valBatch.length) {
      if (typeof proj.upsertDailyValuationsBatch === 'function') {
        filledValuations = await proj.upsertDailyValuationsBatch(valBatch, client);
      } else {
        for (const item of valBatch) {
          await proj.upsertDailyValuation(item, client);
          filledValuations++;
        }
      }
    }
    if (suspBatch.length && sources.tushare) {
      await suspRepository.insert_market_stock_suspend_calendar([JSON.stringify(suspBatch), sources.tushare], client);
      filledSuspensions = suspBatch.length;
      for (const item of suspBatch) suspensionDates.push(item.trade_date);
    }
  });

  // 同步结果必须检查：应执行的同步被跳过或失败时不能静默当作补录成功。
  // 保留失败证券、涉及月份与待续补标记，供上层任务判断失败与续跑范围。
  const recordSyncFailure = (label, res, months = []) => {
    if (!res) return;
    if (res.ok === false || (res.skipped && res.skipped !== 'test_env')) {
      errors.push({
        code,
        months,
        pendingRetry: true,
        message: `${label}未生效${months.length ? `（${months.join('、')}）` : ''}：${res.skipped || res.error || '未知原因'}`,
      });
    }
  };
  if (valuationDates.length && pbSync && typeof pbSync.safeSyncValuations === 'function') {
    // 参数名必须是 dates（服务按实际日期推导受影响月份）；此前误传 months 会被静默跳过。
    const res = await pbSync.safeSyncValuations({
      market: 'CN', dates: Array.from(new Set(valuationDates)).sort(),
    }).catch((err) => ({ ok: false, error: err && err.message ? err.message : String(err) }));
    recordSyncFailure('估值同步到 PB 月汇总', res, monthsOfDates(valuationDates));
  }
  if (suspensionDates.length && pbSync && typeof pbSync.safeSyncSuspendChange === 'function') {
    // 服务要求 { year, month } 对象数组；传字符串月份会被静默当成「无月份」跳过。
    const months = monthsOfDates(suspensionDates)
      .map((key) => ({ year: Number(String(key).slice(0, 4)), month: Number(String(key).slice(5, 7)) }))
      .filter((item) => Number.isInteger(item.year) && Number.isInteger(item.month));
    const res = await pbSync.safeSyncSuspendChange({ market: 'CN', months })
      .catch((err) => ({ ok: false, error: err && err.message ? err.message : String(err) }));
    recordSyncFailure('停牌同步到 PB 月汇总', res,
      months.map((item) => `${item.year}-${String(item.month).padStart(2, '0')}`));
  }

  return { filledBars, filledFactors, filledValuations, filledSuspensions, errors };
}

/**
 * 真实场次建场预检兼容入口：
 * - autoBackfill=false（教师端所有路径强制）仅执行只读 runRealPrecheck，外部调用恒为 0；
 * - autoBackfill=true（仅受 jobs.backfill 保护的后台 A10 任务）转发至统一的 runClassroomWindowBackfill。
 */
async function ensureRealClassroomDataAndPrecheck({
  industries = [],
  startYear = 2011,
  totalRounds = 15,
  autoBackfill = false,
  perIndustryTarget = 6,
  targetIndustryCodes = [],
  targetCodes = [],
  limitCodes = null,
  deps = {},
} = {}) {
  const hasIndustries = Array.isArray(industries) && industries.length > 0;
  const hasTargetCodes = Array.isArray(targetCodes) && targetCodes.length > 0;
  if (!autoBackfill) {
    return (deps.runRealPrecheck || runRealPrecheck)({ industries, startYear, totalRounds });
  }
  if (!hasIndustries && !hasTargetCodes) {
    return runClassroomWindowBackfill({
      startYear,
      totalRounds,
      perIndustryTarget,
      targetIndustryCodes,
      limitCodes,
      deps,
    });
  }
  const initial = hasIndustries
    ? await (deps.runRealPrecheck || runRealPrecheck)({ industries, startYear, totalRounds })
    : null;
  if (initial && initial.pass) {
    return initial;
  }
  const redCodes = hasTargetCodes
    ? [...new Set(targetCodes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean))]
    : [...new Set((initial.stockReports || []).filter((r) => r && r.status === 'red' && r.canonicalCode).map((r) => r.canonicalCode))];
  if (!redCodes.length) {
    return initial;
  }
  const bf = await runClassroomWindowBackfill({
    startYear,
    totalRounds,
    targetCodes: redCodes,
    deps,
  });
  if (!hasIndustries) return bf;
  if (bf.filledBars === 0 && bf.filledFactors === 0 && bf.filledValuations === 0 && bf.filledSuspensions === 0) {
    return { ...initial, autoBackfill: bf };
  }
  const rechecked = await (deps.runRealPrecheck || runRealPrecheck)({ industries, startYear, totalRounds });
  return { ...rechecked, autoBackfill: bf };
}

/**
 * 纯只读预热预演（0 写库、0 外采）：供预演 CLI 与 A10 补数任务共用，输出各行业现状、龙头候补顺序与调用估算。
 */
async function planClassroomPrewarm({
  startYear = 2011,
  totalRounds = 15,
  perIndustryTarget = 6,
  targetIndustryCodes = [],
  limitCodes = null,
  now = new Date(),
} = {}) {
  const startYearNum = Number(startYear);
  const targetPerInd = Math.max(3, Math.min(10, Number(perIndustryTarget || 6)));
  const poolRes = await verifyIndustryPool({
    startYear: startYearNum,
    totalRounds,
    initialBatchSize: DEFAULT_POOL_BATCH_SIZE,
    requireFullIndustry: true,
    timeoutMs: 60000,
    now,
    skipIndustriesWhenWindowBlocked: false,
  });

  const filterSet = new Set(
    (Array.isArray(targetIndustryCodes) ? targetIndustryCodes : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
  );

  // 读取窗口所有非 ST 候选股及其最新总市值（用于龙头优先排序）
  const endYear = startYearNum + totalRounds - 1;
  const openDates = await repo.fetchCnOpenTradeDates(`${startYearNum - PRE_WINDOW_CALENDAR_BUFFER_YEARS}-12-01`, `${endYear}-12-31`);
  const lookback = resolveClassroomLookbackWindow({ startYear: startYearNum, totalRounds, sseOpenDates: openDates });
  const startDates = lookback.tradeDatesByYear.get(startYearNum) || [];
  const endDates = lookback.tradeDatesByYear.get(endYear) || [];
  const nodes = await repo.fetchSw2021IndustryTree();
  const rawCandidates = (startDates.length && endDates.length)
    ? await repo.fetchCnStockCandidatesForWindow({
      firstTradeDate: startDates[0],
      lastTradeDate: endDates[endDates.length - 1],
      excludeRiskWarning: true,
    })
    : [];
  const grouped = groupCandidatesByLevel1Industry(rawCandidates, resolveSw2021Level1Map(nodes));
  const candidatesByIndId = new Map(grouped.industries.map((ind) => [ind.industryNodeId, ind.candidates]));

  const allUnreadyIds = [];
  const poolByIndId = new Map(poolRes.industries.map((i) => [i.industryNodeId, i]));
  for (const ind of grouped.industries) {
    if (filterSet.size > 0 && !filterSet.has(ind.industryCode) && !filterSet.has(ind.industryName) && !filterSet.has(ind.industryNodeId)) {
      continue;
    }
    const statusRow = poolByIndId.get(ind.industryNodeId);
    const cleanIds = new Set((statusRow && statusRow.cleanStocks ? statusRow.cleanStocks : []).map((s) => s.instrumentId));
    for (const c of ind.candidates) {
      if (!cleanIds.has(c.instrumentId)) allUnreadyIds.push(Number(c.instrumentId));
    }
  }

  const mcapRows = await repo.fetchLatestMarketCapsByInstrumentIds(allUnreadyIds);
  const mcapById = new Map(mcapRows.map((r) => [String(r.instrument_id), Number(r.total_market_cap || 0)]));

  const planIndustries = [];
  let totalPlannedCodes = 0;
  let totalBackupCodes = 0;
  let rawAttemptableCodes = 0;
  const maxCodes = limitCodes != null && Number(limitCodes) > 0 ? Number(limitCodes) : null;
  const plannedCodeSet = new Set();
  const backupCodeSet = new Set();

  for (const ind of poolRes.industries) {
    if (filterSet.size > 0 && !filterSet.has(ind.industryCode) && !filterSet.has(ind.industryName) && !filterSet.has(ind.industryNodeId)) {
      continue;
    }
    const cleanIds = new Set((ind.cleanStocks || []).map((s) => s.instrumentId));
    const need = Math.max(0, targetPerInd - ind.cleanCount);
    const allCands = candidatesByIndId.get(ind.industryNodeId) || [];
    const unreadySorted = allCands
      .filter((c) => !cleanIds.has(c.instrumentId))
      .map((c) => ({ ...c, latestMarketCap: mcapById.get(c.instrumentId) || 0 }))
      .sort((a, b) => (b.latestMarketCap - a.latestMarketCap) || (Number(a.instrumentId) - Number(b.instrumentId)));

    const eligible = need > 0 && ind.coarseCount >= 3;
    let plannedForInd = eligible ? unreadySorted.slice(0, need) : [];
    const backupQueue = eligible ? unreadySorted.slice(need, need + 6) : [];
    if (maxCodes != null) {
      const remainingPlanned = Math.max(0, maxCodes - totalPlannedCodes);
      plannedForInd = plannedForInd.slice(0, remainingPlanned);
    }
    totalPlannedCodes += plannedForInd.length;
    totalBackupCodes += backupQueue.length;
    rawAttemptableCodes += plannedForInd.length + backupQueue.length;
    for (const c of plannedForInd) {
      if (c && c.canonicalCode) plannedCodeSet.add(c.canonicalCode);
    }
    for (const c of backupQueue) {
      if (c && c.canonicalCode && !plannedCodeSet.has(c.canonicalCode)) backupCodeSet.add(c.canonicalCode);
    }

    planIndustries.push({
      industryNodeId: ind.industryNodeId,
      industryCode: ind.industryCode,
      industryName: ind.industryName,
      status: ind.status,
      coarseCount: ind.coarseCount,
      cleanCount: ind.cleanCount,
      qualifiedCount: ind.qualifiedCount,
      needCount: need,
      plannedCandidates: plannedForInd,
      backupCandidates: backupQueue,
    });
  }

  const maxAttemptableCodes = maxCodes != null ? Math.min(rawAttemptableCodes, maxCodes) : rawAttemptableCodes;
  const totalUniqueProfileCandidates = plannedCodeSet.size + backupCodeSet.size;
  const profilePrefetchCodes = maxCodes != null
    ? Math.min(totalUniqueProfileCandidates, maxCodes)
    : totalUniqueProfileCandidates;
  const estimatedProfileCalls = Math.ceil(profilePrefetchCodes / 100);
  const estimatedLixingerCallsPreferred = totalPlannedCodes * 6 + Math.ceil(totalPlannedCodes / 100);
  const estimatedTushareCallsPreferred = totalPlannedCodes * 7 + (lookback.hasFullLookbackCalendar ? 0 : 1);

  return {
    startYear: startYearNum,
    endYear,
    totalRounds,
    lookbackStartDate: lookback.lookbackStartDate,
    hasFullLookbackCalendar: lookback.hasFullLookbackCalendar,
    perIndustryTarget: targetPerInd,
    limitCodes: maxCodes,
    totalIndustries: planIndustries.length,
    readyIndustriesCount: planIndustries.filter((i) => i.status === 'ready').length,
    pendingBackfillIndustriesCount: planIndustries.filter((i) => i.status === 'pending_backfill').length,
    totalPlannedCodes,
    totalBackupCodes,
    maxAttemptableCodes,
    profilePrefetchCodes,
    estimatedProfileCalls,
    // 严格上界：按「首选 + 备选」最坏尝试上限（受 limitCodes 封顶）与前置资料批次合并计算
    estimatedLixingerCalls: maxAttemptableCodes * 6 + estimatedProfileCalls,
    estimatedTushareCalls: maxAttemptableCodes * 7 + (lookback.hasFullLookbackCalendar ? 0 : 1),
    estimatedLixingerCallsPreferred,
    estimatedTushareCallsPreferred,
    industries: planIndustries,
  };
}

/**
 * A10 后台任务 `classroom_window_backfill` 唯一执行服务（预热与定向补齐共用）：
 * - 先补齐前置 250 交易日与窗口内 SSE 日历；
 * - 支持指定 targetCodes 定向补齐，以及默认每行业龙头预热（默认 6 只，达标即停）。
 */
async function runClassroomWindowBackfill({
  startYear = 2011,
  totalRounds = 15,
  industries = [],
  targetCodes = [],
  perIndustryTarget = 6,
  targetIndustryCodes = [],
  limitCodes = null,
  deps = {},
} = {}) {
  const startYearNum = Number(startYear);
  const endYear = startYearNum + totalRounds - 1;
  const ds = deps.marketDatasets || marketDatasets;
  const crRepo = deps.repo || repo;

  // Step 0: 前置补齐 SSE 交易日历并算出统一 250 交易日回溯起点
  const { backfilledDays: calendarBackfilledDays, lookback } = await ensureSseCalendarForWindow({
    startYear: startYearNum,
    totalRounds,
    deps,
  });
  const startDate = lookback.lookbackStartDate;
  const endDate = lookback.endDate;

  const explicitCodes = [
    ...(Array.isArray(targetCodes) ? targetCodes : []),
    ...(Array.isArray(industries) ? industries.flatMap((g) => (Array.isArray(g && g.codes) ? g.codes : [])) : []),
  ].map((c) => String(c || '').trim().toUpperCase()).filter(Boolean);

  const attemptedCodes = [];
  const qualifiedCleanCodes = [];
  const qualifiedLongSuspensionCodes = [];
  const rejectedCodes = [];
  const skippedNotListed = [];
  const errors = [];
  let filledBars = 0;
  let filledFactors = 0;
  let filledValuations = 0;
  let filledSuspensions = 0;

  async function prefetchFsTypes(codes) {
    const map = new Map();
    if (!codes.length || typeof ds.readCnCompanyProfiles !== 'function') return map;
    for (let i = 0; i < codes.length; i += 100) {
      try {
        const profiles = await ds.readCnCompanyProfiles({ codes: codes.slice(i, i + 100) });
        for (const p of profiles || []) {
          if (p && p.code && p.fsTableType) map.set(String(p.code).toUpperCase(), p.fsTableType);
        }
      } catch (_) { /* 档案预取失败时由 readStockValuationHistory 兜底 */ }
    }
    return map;
  }

  async function verifySingleStockAfterBackfill(inst) {
    const instId = Number(inst.instrument_id || inst.instrumentId);
    const [bars, vals, susps] = await Promise.all([
      crRepo.fetchDailyBarsWithAdj([instId], startDate, endDate),
      crRepo.fetchDailyValuations([instId], startDate, endDate),
      crRepo.fetchSuspensions([instId], startDate, endDate),
    ]);
    const bMap = new Map(bars.map((b) => [b.trade_date, b]));
    const vMap = new Map(vals.map((v) => [v.trade_date, v]));
    const sSet = new Set(susps.filter((s) => String(s.suspend_type || 'S').trim().toUpperCase() === 'S').map((s) => s.trade_date));
    return evaluateCandidateCoverageAcrossYears(
      {
        instrumentId: String(instId),
        canonicalCode: inst.canonical_code || inst.canonicalCode,
        stockName: inst.name || inst.stockName,
        listDate: inst.list_date || inst.listDate || null,
      },
      {
        startYear: startYearNum,
        endYear,
        tradeDatesByYear: lookback.tradeDatesByYear,
        allOpenDates: lookback.allOpenDates,
        bMap,
        vMap,
        sSet,
      }
    );
  }

  // 模式 A：定向代码补齐
  if (explicitCodes.length > 0) {
    const uniqCodes = [...new Set(explicitCodes)].slice(0, 24);
    const instRows = await crRepo.fetchInstrumentsByCodes(uniqCodes);
    const instByCode = new Map();
    for (const row of instRows) {
      if (!instByCode.has(row.canonical_code)) instByCode.set(row.canonical_code, row);
    }
    const fsTypeMap = await prefetchFsTypes(uniqCodes);

    for (const code of uniqCodes) {
      const inst = instByCode.get(code);
      if (!inst) {
        errors.push({ code, message: '证券主档中未找到该 A 股代码' });
        continue;
      }
      if (inst.list_date && inst.list_date > lookback.round1StartTarget) {
        skippedNotListed.push({ code, listDate: inst.list_date });
        continue;
      }
      attemptedCodes.push(code);
      try {
        const res = await backfillSingleStock({
          inst,
          startDate,
          endDate,
          fsTableType: fsTypeMap.get(code) || null,
          deps,
        });
        filledBars += res.filledBars;
        filledFactors += res.filledFactors;
        filledValuations += res.filledValuations;
        filledSuspensions += res.filledSuspensions;
        errors.push(...res.errors);
        const check = await verifySingleStockAfterBackfill(inst);
        if (check.status === 'green' || check.status === 'yellow') qualifiedCleanCodes.push(code);
        else if (check.status === 'yellow_long_suspension') qualifiedLongSuspensionCodes.push(code);
        else rejectedCodes.push({ code, reasonCode: check.reasonCode, reason: check.reason });
      } catch (err) {
        errors.push({ code, message: err && err.message ? err.message : String(err) });
      }
    }

    clearWindowPoolCache();
    return {
      mode: 'targeted',
      startYear: startYearNum,
      endYear,
      lookbackStartDate: startDate,
      calendarBackfilledDays,
      attemptedCodes,
      qualifiedCleanCodes,
      qualifiedLongSuspensionCodes,
      rejectedCodes,
      skippedNotListed,
      filledBars,
      filledFactors,
      filledValuations,
      filledSuspensions,
      errors,
    };
  }

  // 模式 B：行业池预热（默认每行业 6 只干净老股，达标即停，已就绪 0 重复外采）
  const plan = await planClassroomPrewarm({
    startYear: startYearNum,
    totalRounds,
    perIndustryTarget,
    targetIndustryCodes,
    limitCodes,
  });
  const maxAttemptsGlobal = limitCodes != null && Number(limitCodes) > 0 ? Number(limitCodes) : null;
  // 先收首选股、再补备选股，并严格受 maxAttemptsGlobal（limitCodes）封顶，避免前置资料查询超出本次尝试上限
  const candidateCodesForProfiles = [];
  const seenProfileCodes = new Set();
  const pushProfileCode = (c) => {
    if (maxAttemptsGlobal != null && candidateCodesForProfiles.length >= maxAttemptsGlobal) return false;
    if (!c || !c.canonicalCode || seenProfileCodes.has(c.canonicalCode)) return true;
    seenProfileCodes.add(c.canonicalCode);
    candidateCodesForProfiles.push(c.canonicalCode);
    return true;
  };
  for (const ind of plan.industries) {
    if (ind.needCount <= 0) continue;
    for (const c of ind.plannedCandidates) {
      if (!pushProfileCode(c)) break;
    }
    if (maxAttemptsGlobal != null && candidateCodesForProfiles.length >= maxAttemptsGlobal) break;
  }
  for (const ind of plan.industries) {
    if (ind.needCount <= 0) continue;
    if (maxAttemptsGlobal != null && candidateCodesForProfiles.length >= maxAttemptsGlobal) break;
    for (const c of ind.backupCandidates) {
      if (!pushProfileCode(c)) break;
    }
  }
  const fsTypeMap = await prefetchFsTypes(candidateCodesForProfiles);
  const industriesSummary = [];

  for (const ind of plan.industries) {
    let cleanNow = ind.cleanCount;
    const queue = [...ind.plannedCandidates, ...ind.backupCandidates];
    let triedInInd = 0;
    const maxInInd = ind.needCount + 6;

    for (const cand of queue) {
      if (cleanNow >= plan.perIndustryTarget) break;
      if (triedInInd >= maxInInd) break;
      if (maxAttemptsGlobal != null && attemptedCodes.length >= maxAttemptsGlobal) break;

      triedInInd++;
      attemptedCodes.push(cand.canonicalCode);
      try {
        const res = await backfillSingleStock({
          inst: cand,
          startDate,
          endDate,
          fsTableType: fsTypeMap.get(cand.canonicalCode) || null,
          deps,
        });
        filledBars += res.filledBars;
        filledFactors += res.filledFactors;
        filledValuations += res.filledValuations;
        filledSuspensions += res.filledSuspensions;
        errors.push(...res.errors);

        const check = await verifySingleStockAfterBackfill(cand);
        if (check.status === 'green' || check.status === 'yellow') {
          cleanNow++;
          qualifiedCleanCodes.push(cand.canonicalCode);
        } else if (check.status === 'yellow_long_suspension') {
          qualifiedLongSuspensionCodes.push(cand.canonicalCode);
        } else {
          rejectedCodes.push({ code: cand.canonicalCode, reasonCode: check.reasonCode, reason: check.reason });
        }
      } catch (err) {
        errors.push({ code: cand.canonicalCode, message: err && err.message ? err.message : String(err) });
      }
    }

    industriesSummary.push({
      industryCode: ind.industryCode,
      industryName: ind.industryName,
      beforeClean: ind.cleanCount,
      afterClean: cleanNow,
      target: plan.perIndustryTarget,
      attempted: triedInInd,
    });
  }

  clearWindowPoolCache();
  return {
    mode: 'prewarm',
    startYear: startYearNum,
    endYear,
    lookbackStartDate: startDate,
    perIndustryTarget: plan.perIndustryTarget,
    calendarBackfilledDays,
    attemptedCodes,
    qualifiedCleanCodes,
    qualifiedLongSuspensionCodes,
    rejectedCodes,
    skippedNotListed,
    filledBars,
    filledFactors,
    filledValuations,
    filledSuspensions,
    industriesSummary,
    errors,
  };
}

  return {
    ensureSseCalendarForWindow,
    backfillSingleStock,
    ensureRealClassroomDataAndPrecheck,
    planClassroomPrewarm,
    runClassroomWindowBackfill,
  };
}

module.exports = { createPrecheckBackfillService };

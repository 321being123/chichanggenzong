'use strict';

const crypto = require('crypto');
const repo = require('../repositories/classroomRepository');
const stockProjection = require('../repositories/stockProjectionRepository');
const suspensionRepo = require('../repositories/convertibleBondSuspensionSyncRepository');
const tradeCalendarRepo = require('../repositories/tradeCalendarRepository');
const marketDatasets = require('../dataAccess/marketDatasets');
const referenceDatasets = require('../dataAccess/referenceDatasets');
const pbProjectionSync = require('./pbProjectionSync');
const { marketMultiple } = require('../domain/stockFacts');

const PRECHECK_RULE_VERSION = 'v3_sw2021_evidence_suspension';
const SURVIVOR_BIAS_NOTICE = '按建场时 SW2021 一级行业归属筛选并要求覆盖完整 15 个历史年度，存在幸存者偏差，仅作教学样本使用。';
const BOND_CODE_PRIORITY = ['CBA00601', 'CN10Y_WEALTH', 'CHINABOND_7_10Y_WEALTH'];
const MIN_SSE_OPEN_DAYS_PER_YEAR = 200;
const MAX_CALENDAR_GAP_DAYS = 20;
const MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS = 250;
const PRE_WINDOW_CALENDAR_BUFFER_YEARS = 2;
const SHORT_SUSPENSION_MAX_DAYS = 5;
const DEFAULT_POOL_BATCH_SIZE = 250;

// 按 (startYear, totalRounds, taxonomy, ruleVersion, poolVersion) 缓存已核验的行业与个股覆盖状态（仅用于候选池缓存，不用于建场确认）
const windowPoolCache = new Map();

function clearWindowPoolCache() {
  windowPoolCache.clear();
}

function getShanghaiCurrentYear(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
  }).formatToParts(now);
  const yearPart = parts.find((p) => p.type === 'year');
  return Number(yearPart ? yearPart.value : now.getUTCFullYear());
}

function validateWindowBounds(startYear, totalRounds = 15, now = new Date()) {
  if (!Number.isInteger(startYear) || startYear < 1990) {
    return { valid: false, reason: '起始年份须为合法整数（不早于 1990 年）' };
  }
  const endYear = startYear + totalRounds - 1;
  const maxCompletedYear = getShanghaiCurrentYear(now) - 1;
  if (endYear > maxCompletedYear) {
    return {
      valid: false,
      reason: `历史窗口 ${startYear}–${endYear} 包含尚未结束的上海业务自然年（当前仅支持截至 ${maxCompletedYear} 年）`,
    };
  }
  return { valid: true, startYear, endYear };
}

function validateYearTradeCalendar(year, yearTradeDates, calSummaryRow = null) {
  if (!Array.isArray(yearTradeDates) || yearTradeDates.length < MIN_SSE_OPEN_DAYS_PER_YEAR) {
    return {
      ok: false,
      reason: `${year} 年交易日历不完整（仅 ${yearTradeDates ? yearTradeDates.length : 0} 个开放日，须不少于 ${MIN_SSE_OPEN_DAYS_PER_YEAR} 个）`,
    };
  }
  if (calSummaryRow) {
    if (Number(calSummaryRow.missing_head_weekdays || 0) > 0) {
      return {
        ok: false,
        reason: `${year} 年交易日历缺少年初开市日前的工作日记录（首日 ${yearTradeDates[0]}）`,
      };
    }
    if (Number(calSummaryRow.missing_tail_weekdays || 0) > 0) {
      return {
        ok: false,
        reason: `${year} 年交易日历缺少年末收市日后的工作日记录（末日 ${yearTradeDates[yearTradeDates.length - 1]}）`,
      };
    }
    if (Number(calSummaryRow.closed_rows || 0) > 0 && Number(calSummaryRow.total_rows || 0) < 365) {
      return {
        ok: false,
        reason: `${year} 年交易日历存在缺失自然日（仅 ${calSummaryRow.total_rows} 条）`,
      };
    }
  }
  const first = yearTradeDates[0];
  const last = yearTradeDates[yearTradeDates.length - 1];
  const firstMonthDay = first.slice(5);
  const lastMonthDay = last.slice(5);
  if (firstMonthDay > '01-15') {
    return { ok: false, reason: `${year} 年交易日历缺少年初开市日（首日 ${first}）` };
  }
  if (lastMonthDay < '12-20') {
    return { ok: false, reason: `${year} 年交易日历缺少年末收市日（末日 ${last}）` };
  }
  for (let i = 1; i < yearTradeDates.length; i++) {
    const prevMs = Date.parse(`${yearTradeDates[i - 1]}T00:00:00Z`);
    const curMs = Date.parse(`${yearTradeDates[i]}T00:00:00Z`);
    const gapDays = Math.round((curMs - prevMs) / 86400000);
    if (gapDays > MAX_CALENDAR_GAP_DAYS) {
      return {
        ok: false,
        reason: `${year} 年交易日历存在异常断档（${yearTradeDates[i - 1]} 至 ${yearTradeDates[i]} 间隔 ${gapDays} 天）`,
      };
    }
  }
  return { ok: true };
}

/**
 * 统一按交易日计算首轮前置回溯起点（预检、抽样核验与 A10 补数/预热共用同一函数）：
 * - 首轮首个交易日 round1StartTarget 之前最多回溯 MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS (250) 个开放交易日。
 */
function resolveClassroomLookbackWindow({ startYear, totalRounds = 15, sseOpenDates = [] }) {
  const startYearNum = Number(startYear);
  const endYear = startYearNum + totalRounds - 1;
  const sortedDates = Array.from(new Set((sseOpenDates || []).filter(Boolean))).sort();
  const tradeDatesByYear = new Map();
  for (const d of sortedDates) {
    const yr = Number(d.slice(0, 4));
    if (!tradeDatesByYear.has(yr)) tradeDatesByYear.set(yr, []);
    tradeDatesByYear.get(yr).push(d);
  }
  const round1Dates = tradeDatesByYear.get(startYearNum) || [];
  const round1StartTarget = round1Dates.length ? round1Dates[0] : `${startYearNum}-01-01`;
  const preAll = sortedDates.filter((d) => d < round1StartTarget);
  const preWindowTradeDates = preAll.slice(-MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS);
  const lookbackStartDate = preWindowTradeDates.length > 0
    ? preWindowTradeDates[0]
    : `${startYearNum - 1}-12-01`;
  const hasFullLookbackCalendar = preWindowTradeDates.length >= MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS;

  return {
    startYear: startYearNum,
    endYear,
    round1StartTarget,
    lookbackStartDate,
    endDate: `${endYear}-12-31`,
    allOpenDates: sortedDates,
    preWindowTradeDates,
    tradeDatesByYear,
    hasFullLookbackCalendar,
  };
}

/**
 * 提取 15 年窗口的年度首尾边界交易日（每年初前 windowDays+1 天 + 每年末后 windowDays+1 天 + 首轮前 windowDays 天）。
 */
function collectWindowBoundaryDates(tradeDatesByYear, preWindowTradeDates, startYear, totalRounds = 15, windowDays = SHORT_SUSPENSION_MAX_DAYS) {
  const dates = new Set();
  const endYear = Number(startYear) + Number(totalRounds) - 1;
  for (const d of (preWindowTradeDates || []).slice(-windowDays)) {
    dates.add(d);
  }
  for (let yr = Number(startYear); yr <= endYear; yr++) {
    const yDates = tradeDatesByYear.get(yr) || [];
    for (const d of yDates.slice(0, windowDays + 1)) dates.add(d);
    for (const d of yDates.slice(-(windowDays + 1))) dates.add(d);
  }
  return Array.from(dates).sort();
}

/**
 * 提取 15 年窗口的 30 个年度首尾锚点日（用于候选缓存轻量水位，避免被其他年份盘后写入击穿）。
 */
function collectWindowAnchorDates(tradeDatesByYear, startYear, totalRounds = 15) {
  const dates = new Set();
  const endYear = Number(startYear) + Number(totalRounds) - 1;
  for (let yr = Number(startYear); yr <= endYear; yr++) {
    const yDates = tradeDatesByYear.get(yr) || [];
    if (yDates.length >= 1) dates.add(yDates[0]);
    if (yDates.length >= 2) dates.add(yDates[yDates.length - 1]);
  }
  return Array.from(dates).sort();
}

function createRng(seed = null) {
  if (seed == null || String(seed).trim() === '') {
    return () => crypto.randomInt(0, 0x100000000) / 0x100000000;
  }
  const hash = crypto.createHash('sha256').update(String(seed)).digest();
  let state = hash.readUInt32LE(0) || 1;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleUniformWithoutReplacement(items, count, rng = createRng()) {
  const copy = items.slice();
  const n = Math.min(count, copy.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rng() * (copy.length - i));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy.slice(0, n);
}

/**
 * 将 SW2021 行业节点沿 parent_id 归并到一级行业节点。
 */
function resolveSw2021Level1Map(nodes) {
  const byId = new Map();
  for (const n of (nodes || [])) {
    byId.set(String(n.industry_node_id), n);
  }
  const level1ById = new Map();
  for (const [nodeId] of byId.entries()) {
    let cur = byId.get(nodeId);
    const visited = new Set();
    let valid = true;
    while (cur && cur.parent_id != null && Number(cur.level) !== 1) {
      const curId = String(cur.industry_node_id);
      if (visited.has(curId)) {
        valid = false;
        break;
      }
      visited.add(curId);
      const parent = byId.get(String(cur.parent_id));
      if (!parent) {
        valid = false;
        break;
      }
      cur = parent;
    }
    // 仅承认真正的 SW2021 一级行业节点（level=1），过滤旧来源残留的孤立非一级节点（#119）
    if (valid && cur && Number(cur.level) === 1) {
      level1ById.set(nodeId, {
        level1NodeId: String(cur.industry_node_id),
        level1Code: cur.industry_code || '',
        level1Name: cur.industry_name || '',
      });
    }
  }
  return level1ById;
}

/**
 * 按 SW2021 一级行业节点 ID 分组、证券 ID 去重；缺失或冲突记录排除并留存原因。
 */
function groupCandidatesByLevel1Industry(candidateRows, level1Map) {
  const byInstrument = new Map();
  for (const row of (candidateRows || [])) {
    const instId = String(row.instrument_id);
    if (!byInstrument.has(instId)) {
      byInstrument.set(instId, {
        instrumentId: instId,
        canonicalCode: row.canonical_code,
        stockName: row.name,
        listDate: row.list_date,
        delistDate: row.delist_date,
        rawNodeIds: new Set(),
        level1Nodes: new Map(),
      });
    }
    const entry = byInstrument.get(instId);
    if (row.industry_node_id != null) {
      const nid = String(row.industry_node_id);
      entry.rawNodeIds.add(nid);
      const l1 = level1Map.get(nid);
      if (l1) {
        entry.level1Nodes.set(l1.level1NodeId, l1);
      }
    }
  }

  const industryMap = new Map();
  const excluded = [];

  for (const entry of byInstrument.values()) {
    if (entry.level1Nodes.size === 0) {
      excluded.push({
        instrumentId: entry.instrumentId,
        canonicalCode: entry.canonicalCode,
        stockName: entry.stockName,
        reason: entry.rawNodeIds.size > 0
          ? 'SW2021 行业节点父链断链或存在环路，无法归并到一级行业'
          : '缺少 SW2021 当前行业归属',
      });
      continue;
    }
    if (entry.level1Nodes.size > 1) {
      const names = Array.from(entry.level1Nodes.values()).map((x) => x.level1Name).join(' / ');
      excluded.push({
        instrumentId: entry.instrumentId,
        canonicalCode: entry.canonicalCode,
        stockName: entry.stockName,
        reason: `存在多个冲突的 SW2021 一级行业归属（${names}），已排除`,
      });
      continue;
    }
    const [l1] = Array.from(entry.level1Nodes.values());
    if (!industryMap.has(l1.level1NodeId)) {
      industryMap.set(l1.level1NodeId, {
        industryNodeId: l1.level1NodeId,
        industryCode: l1.level1Code,
        industryName: l1.level1Name,
        candidates: [],
      });
    }
    industryMap.get(l1.level1NodeId).candidates.push({
      instrumentId: entry.instrumentId,
      canonicalCode: entry.canonicalCode,
      stockName: entry.stockName,
      listDate: entry.listDate,
      delistDate: entry.delistDate,
      industryNodeId: l1.level1NodeId,
      industryName: l1.level1Name,
    });
  }

  return {
    industries: Array.from(industryMap.values()).sort((a, b) => a.industryName.localeCompare(b.industryName, 'zh-CN')),
    excluded,
  };
}

function hasValidClose(bar) {
  return Boolean(bar && bar.close != null && Number(bar.close) > 0);
}

function hasValidAdjFactor(bar) {
  return Boolean(bar && bar.adj_factor != null && Number(bar.adj_factor) > 0);
}

function hasValidValuation(val) {
  return Boolean(val && val.total_market_cap != null && Number(val.total_market_cap) > 0);
}

/**
 * 纯函数：有连续停牌证据支撑的年度股票覆盖三级判定。
 * - 严格证据红线：任何取价日或估值日偏离目标日，其间每一个无成交的 SSE 开放交易日都必须存在 suspend_type='S' 记录；
 *   不得凭「年内有成交」或「前后有行情」推断停牌。
 * - 四类细分拒因：missing_bar_gap（行情断档）、missing_adj_factor（复权缺失）、
 *   insufficient_suspension_evidence（停牌证据不足）、missing_valuation（期初估值缺失），外加 full_year_suspended。
 */
function resolveYearStockCoverage({
  year,
  yearTradeDates,
  prevYearTailTradeDates = [],
  preYearOpenTradeDates = null,
  isFirstRound = false,
  listDate = null,
  barByDate,
  valByDate,
  suspendDates,
}) {
  if (!yearTradeDates || yearTradeDates.length < 2) {
    return { status: 'red', reasonCode: 'calendar_missing', reason: `${year} 年交易日历缺失` };
  }
  const startTarget = yearTradeDates[0];
  const endTarget = yearTradeDates[yearTradeDates.length - 1];
  const priorDates = Array.isArray(preYearOpenTradeDates) && preYearOpenTradeDates.length > 0
    ? preYearOpenTradeDates
    : (Array.isArray(prevYearTailTradeDates) ? prevYearTailTradeDates : []);

  // 1. 解析年末取价日（先确认该年存在真实有效成交且年末停牌区间有连续 'S' 证据）
  let endAdopted = null;
  let endOffset = 0;
  let endStatus = 'green';
  let endNote = '';

  const endBar = barByDate.get(endTarget);
  if (hasValidClose(endBar)) {
    if (!hasValidAdjFactor(endBar)) {
      return { status: 'red', reasonCode: 'missing_adj_factor', reason: `${year} 年末目标日 ${endTarget} 复权缺失` };
    }
    endAdopted = endTarget;
  } else if (suspendDates.has(endTarget)) {
    let sawGapWithoutEvidence = null;
    for (let offset = 1; offset < yearTradeDates.length; offset++) {
      const cand = yearTradeDates[yearTradeDates.length - 1 - offset];
      const b = barByDate.get(cand);
      if (hasValidClose(b)) {
        if (!hasValidAdjFactor(b)) {
          return { status: 'red', reasonCode: 'missing_adj_factor', reason: `${year} 年末停牌采用日 ${cand} 复权缺失` };
        }
        endAdopted = cand;
        endOffset = offset;
        if (offset <= SHORT_SUSPENSION_MAX_DAYS) {
          endStatus = 'yellow';
          endNote = `年末目标日 ${endTarget} 停牌，前移 ${offset} 个交易日至 ${cand}`;
        } else {
          endStatus = 'yellow_long_suspension';
          endNote = `年末跨年长停牌衔接：目标日 ${endTarget} 前移 ${offset} 个交易日采用锁仓价 ${cand}`;
        }
        break;
      }
      if (!suspendDates.has(cand)) {
        sawGapWithoutEvidence = cand;
        break;
      }
    }
    if (!endAdopted) {
      if (sawGapWithoutEvidence) {
        return {
          status: 'red',
          reasonCode: 'insufficient_suspension_evidence',
          reason: `${year} 年末停牌证据不足（${sawGapWithoutEvidence} 无成交且无停牌记录）`,
        };
      }
      return { status: 'red', reasonCode: 'full_year_suspended', reason: `${year} 年全年停牌无有效成交` };
    }
  } else {
    return { status: 'red', reasonCode: 'missing_bar_gap', reason: `${year} 年末目标日 ${endTarget} 行情断档（无停牌证据）` };
  }

  // 2. 解析年初取价日与期初估值日
  let startAdopted = null;
  let startOffset = 0;
  let startStatus = 'green';
  let startNote = '';
  let returnBasis = 'standard';
  let returnIntervalLabel = '完整年度';

  let valAdopted = null;
  let valLagDays = 0;
  let valStatus = 'green';
  let valNote = '';

  const startBar = barByDate.get(startTarget);
  if (hasValidClose(startBar)) {
    if (!hasValidAdjFactor(startBar)) {
      return { status: 'red', reasonCode: 'missing_adj_factor', reason: `${year} 年初目标日 ${startTarget} 复权缺失` };
    }
    startAdopted = startTarget;
    const exactVal = valByDate.get(startTarget);
    if (!hasValidValuation(exactVal)) {
      return { status: 'red', reasonCode: 'missing_valuation', reason: `${year} 年初目标日 ${startTarget} 期初估值缺失` };
    }
    valAdopted = startTarget;
  } else if (suspendDates.has(startTarget)) {
    // 2a. 先检查年内向后连续停牌后的首个有效成交日（用于区分短停牌 ≤5 日 vs 长停牌 >5 日，并确保缺口内全程连续 'S'）
    let firstResumeDate = null;
    let firstResumeOffset = 0;
    let gapDayForward = null;
    for (let offset = 1; offset < yearTradeDates.length; offset++) {
      const cand = yearTradeDates[offset];
      const b = barByDate.get(cand);
      if (hasValidClose(b)) {
        if (!hasValidAdjFactor(b)) {
          return { status: 'red', reasonCode: 'missing_adj_factor', reason: `${year} 年初停牌复牌日 ${cand} 复权缺失` };
        }
        firstResumeDate = cand;
        firstResumeOffset = offset;
        break;
      }
      if (!suspendDates.has(cand)) {
        gapDayForward = cand;
        break;
      }
    }
    if (!firstResumeDate) {
      if (gapDayForward) {
        return {
          status: 'red',
          reasonCode: 'insufficient_suspension_evidence',
          reason: `${year} 年初停牌证据不足（${gapDayForward} 无成交且无停牌记录）`,
        };
      }
      return { status: 'red', reasonCode: 'full_year_suspended', reason: `${year} 年全年停牌无有效成交` };
    }

    if (firstResumeOffset <= SHORT_SUSPENSION_MAX_DAYS) {
      // 短停牌黄灯（≤5 个交易日）
      startAdopted = firstResumeDate;
      startOffset = firstResumeOffset;
      startStatus = 'yellow';
      returnBasis = 'standard';
      returnIntervalLabel = '停牌顺延';
      startNote = `年初目标日 ${startTarget} 停牌，顺延 ${firstResumeOffset} 个交易日至 ${firstResumeDate}`;

      const exactVal = valByDate.get(startTarget);
      if (hasValidValuation(exactVal)) {
        valAdopted = startTarget;
      } else {
        const maxLookback = Math.min(MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS, priorDates.length);
        let sawValGap = null;
        for (let lag = 1; lag <= maxLookback; lag++) {
          const cand = priorDates[priorDates.length - lag];
          const v = valByDate.get(cand);
          if (hasValidValuation(v)) {
            valAdopted = cand;
            valLagDays = lag;
            valStatus = lag <= SHORT_SUSPENSION_MAX_DAYS ? 'yellow' : 'yellow_long_suspension';
            valNote = `年初停牌采用前 ${lag} 个交易日 ${cand} 估值快照`;
            break;
          }
          // 若前一日无估值快照，仅当该日亦证实停牌才允许继续前溯
          if (!suspendDates.has(cand)) {
            sawValGap = cand;
            break;
          }
        }
        if (!valAdopted) {
          if (sawValGap) {
            return { status: 'red', reasonCode: 'missing_valuation', reason: `${year} 年初停牌且前序交易日 ${sawValGap} 缺少估值/市值快照` };
          }
          return { status: 'red', reasonCode: 'missing_valuation', reason: `${year} 年初停牌且前置回溯期内无可靠估值/市值快照` };
        }
      }
    } else {
      // 长停牌黄灯（>5 个交易日，已确认 startTarget .. firstResumeDate-1 全程连续 'S'）
      // 优先向前追溯统一 250 个开放交易日内的停牌前锁仓成交日（要求中间每一天均连续 'S'）
      let lockInDate = null;
      let lockInLag = 0;
      let preGapDate = null;
      let hitPreListingBoundary = false;

      const maxLookback = Math.min(MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS, priorDates.length);
      for (let lag = 1; lag <= maxLookback; lag++) {
        const cand = priorDates[priorDates.length - lag];
        if (isFirstRound && listDate && cand < listDate) {
          hitPreListingBoundary = true;
          break;
        }
        const b = barByDate.get(cand);
        if (hasValidClose(b)) {
          if (!hasValidAdjFactor(b)) {
            return { status: 'red', reasonCode: 'missing_adj_factor', reason: `${year} 年初长停牌锁仓日 ${cand} 复权缺失` };
          }
          lockInDate = cand;
          lockInLag = lag;
          break;
        }
        if (!suspendDates.has(cand)) {
          preGapDate = cand;
          break;
        }
      }

      if (lockInDate) {
        startAdopted = lockInDate;
        startOffset = -lockInLag;
        startStatus = 'yellow_long_suspension';
        returnBasis = 'lock_in_price';
        returnIntervalLabel = '锁仓价衔接';

        // 锁仓日估值：优先取锁仓日同日，其次在锁仓日前 ≤5 个连续停牌日内回溯
        const lockVal = valByDate.get(lockInDate);
        if (hasValidValuation(lockVal)) {
          valAdopted = lockInDate;
          valLagDays = lockInLag;
          valStatus = 'yellow_long_suspension';
        } else {
          const lockIdx = priorDates.length - lockInLag;
          for (let extra = 1; extra <= SHORT_SUSPENSION_MAX_DAYS && (lockIdx - extra) >= 0; extra++) {
            const dVal = priorDates[lockIdx - extra];
            if (hasValidValuation(valByDate.get(dVal))) {
              valAdopted = dVal;
              valLagDays = lockInLag + extra;
              valStatus = 'yellow_long_suspension';
              break;
            }
            if (!suspendDates.has(dVal)) break;
          }
        }
        if (!valAdopted) {
          return { status: 'red', reasonCode: 'missing_valuation', reason: `${year} 年初长停牌锁仓日 ${lockInDate} 期初估值缺失` };
        }
        startNote = `跨年长停牌衔接：目标日 ${startTarget} 向前追溯 ${lockInLag} 个交易日采用锁仓价 ${lockInDate}（估值日 ${valAdopted}）`;
      } else if (preGapDate) {
        return {
          status: 'red',
          reasonCode: 'insufficient_suspension_evidence',
          reason: `${year} 年初长停牌证据不足（回溯日 ${preGapDate} 无成交且无停牌记录）`,
        };
      } else if (isFirstRound && (hitPreListingBoundary || (listDate && listDate >= startTarget) || priorDates.length === 0)) {
        // 首轮特例：上市即处于连续停牌（停牌前无已上市成交），采用首轮复牌首日取价与同日估值，显式标「从复牌日起算」
        const resumeVal = valByDate.get(firstResumeDate);
        if (!hasValidValuation(resumeVal)) {
          return { status: 'red', reasonCode: 'missing_valuation', reason: `${year} 首轮复牌首日 ${firstResumeDate} 期初估值缺失` };
        }
        startAdopted = firstResumeDate;
        startOffset = firstResumeOffset;
        startStatus = 'yellow_long_suspension';
        valAdopted = firstResumeDate;
        valLagDays = 0;
        valStatus = 'yellow_long_suspension';
        returnBasis = 'from_resumption_date';
        returnIntervalLabel = '从复牌日起算';
        startNote = `首轮停牌从复牌日起算（取价日 ${firstResumeDate}，估值日 ${firstResumeDate}）`;
      } else {
        return {
          status: 'red',
          reasonCode: 'insufficient_suspension_evidence',
          reason: `${year} 年初长停牌超出 ${MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS} 个交易日回溯上限或缺少前置交易日历`,
        };
      }
    }
  } else {
    return { status: 'red', reasonCode: 'missing_bar_gap', reason: `${year} 年初目标日 ${startTarget} 行情断档（无停牌证据）` };
  }

  const invalidOrder = returnBasis === 'from_resumption_date'
    ? (startAdopted > endAdopted)
    : (startAdopted >= endAdopted);
  if (invalidOrder) {
    return { status: 'red', reasonCode: 'order_invalid', reason: `${year} 年首尾取价日顺序异常 (${startAdopted} >= ${endAdopted})` };
  }

  const sBar = barByDate.get(startAdopted);
  const eBar = barByDate.get(endAdopted);
  const valRow = valByDate.get(valAdopted);
  const startClose = Number(sBar.close);
  const endClose = Number(eBar.close);
  const startAdjFactor = Number(sBar.adj_factor);
  const endAdjFactor = Number(eBar.adj_factor);
  const adjStartClose = startClose * startAdjFactor;
  const adjEndClose = endClose * endAdjFactor;
  if (!(adjStartClose > 0) || !(adjEndClose > 0)) {
    return { status: 'red', reasonCode: 'missing_adj_factor', reason: `${year} 年复权收盘价非正` };
  }

  const returnRate = Number(((adjEndClose / adjStartClose) - 1).toFixed(8));
  let status = 'green';
  if (startStatus === 'yellow_long_suspension' || endStatus === 'yellow_long_suspension' || valStatus === 'yellow_long_suspension') {
    status = 'yellow_long_suspension';
  } else if (startStatus === 'yellow' || endStatus === 'yellow' || valStatus === 'yellow') {
    status = 'yellow';
  }

  return {
    status,
    year,
    startTarget,
    startAdopted,
    startOffset,
    endTarget,
    endAdopted,
    endOffset,
    valAdopted,
    valLagDays,
    returnBasis,
    returnIntervalLabel,
    startClose,
    endClose,
    startAdjFactor,
    endAdjFactor,
    notes: [startNote, endNote, valNote].filter(Boolean),
    returnRate,
    peTtm: valRow.pe_ttm == null ? null : Number(valRow.pe_ttm),
    pb: valRow.pb == null ? null : Number(valRow.pb),
    marketCap: Number(valRow.total_market_cap),
  };
}

/**
 * 构建建场确认对比用的规范「实际采用事实」快照与摘要（P0-3）：
 * 仅依赖本场次实际采用的 12 股取价与估值、15 轮国债年度取值、转债 9 格校准结果、行业归属与规则版本。
 */
function buildAdoptedFactsSnapshot(precheck) {
  const cbCal = (precheck && precheck.cbCalibration) || {};
  const sortedBucketKeys = Object.keys(cbCal.buckets || {}).sort();
  return {
    ruleVersion: precheck.ruleVersion || PRECHECK_RULE_VERSION,
    taxonomy: precheck.taxonomy || 'SW2021',
    startYear: Number(precheck.startYear),
    totalRounds: Number(precheck.totalRounds || 15),
    bondIndexCode: precheck.bondIndexCode || null,
    bondYears: (precheck.bondYearDetails || []).map((d) => ({
      year: d.year,
      status: d.status,
      startTarget: d.startTarget || null,
      endTarget: d.endTarget || null,
      startClose: d.startClose == null ? null : Number(d.startClose),
      endClose: d.endClose == null ? null : Number(d.endClose),
      returnRate: d.returnRate == null ? null : Number(d.returnRate),
    })),
    cbCalibration: {
      modelVersion: cbCal.modelVersion || null,
      calibratedFromSample: Boolean(cbCal.calibratedFromSample),
      couponRate: cbCal.couponRate == null ? null : Number(cbCal.couponRate),
      discountRate: cbCal.discountRate == null ? null : Number(cbCal.discountRate),
      volatility: cbCal.volatility == null ? null : Number(cbCal.volatility),
      buckets: sortedBucketKeys.map((key) => {
        const b = cbCal.buckets[key] || {};
        return {
          key,
          sampleCount: Number(b.sampleCount || 0),
          medianPremiumPct: b.medianPremiumPct == null ? null : Number(b.medianPremiumPct),
          medianBondPremiumPct: b.medianBondPremiumPct == null ? null : Number(b.medianBondPremiumPct),
          volatility: b.volatility == null ? null : Number(b.volatility),
          discountRate: b.discountRate == null ? null : Number(b.discountRate),
        };
      }),
    },
    stocks: (precheck.stockReports || []).map((s) => ({
      instrumentId: s.instrumentId == null ? null : String(s.instrumentId),
      canonicalCode: s.canonicalCode || null,
      industryNodeId: s.industryNodeId == null ? null : String(s.industryNodeId),
      swIndustryName: s.swIndustryName || null,
      status: s.status,
      years: (s.years || []).map((y) => ({
        year: y.year,
        status: y.status,
        returnBasis: y.returnBasis || 'standard',
        returnIntervalLabel: y.returnIntervalLabel || '',
        startAdopted: y.startAdopted || null,
        endAdopted: y.endAdopted || null,
        startClose: y.startClose == null ? null : Number(y.startClose),
        endClose: y.endClose == null ? null : Number(y.endClose),
        startAdjFactor: y.startAdjFactor == null ? null : Number(y.startAdjFactor),
        endAdjFactor: y.endAdjFactor == null ? null : Number(y.endAdjFactor),
        returnRate: y.returnRate == null ? null : Number(y.returnRate),
        valAdopted: y.valAdopted || null,
        peTtm: y.peTtm == null ? null : Number(y.peTtm),
        pb: y.pb == null ? null : Number(y.pb),
        marketCap: y.marketCap == null ? null : Number(y.marketCap),
      })),
    })),
  };
}

function computeAdoptedFactsDigest(precheck) {
  const snapshot = buildAdoptedFactsSnapshot(precheck);
  return 'adopted_v1:' + crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

/**
 * 真实场次建场只读预检：检查 4×3 股票池、15 年交易日历、行情复权、连续停牌证据、估值、国债财富净值与转债样本。
 * 支持传入外部事务 client（供 confirmCreationPreview 在同一 REPEATABLE READ 一致快照内复算采用事实）。
 */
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

  await crRepo.withTransaction(async (client) => {
    const sources = await proj.sourceIds(client);
    const barBatch = [];
    for (const r of dailyRows || []) {
      const td = formatIsoTradeDate(r.trade_date);
      if (!td || r.close == null || !(Number(r.close) > 0)) continue;
      const sid = sources[r.source_code] || sources.tushare;
      if (!sid) continue;
      barBatch.push({ instrumentId, tradeDate: td, sourceId: sid, close: Number(r.close) });
    }
    const factorBatch = [];
    for (const r of factorRows || []) {
      const td = formatIsoTradeDate(r.trade_date);
      if (!td || r.adj_factor == null || !(Number(r.adj_factor) > 0)) continue;
      const sid = sources[r.source_code] || sources.tushare;
      if (!sid) continue;
      factorBatch.push({ instrumentId, tradeDate: td, sourceId: sid, adjFactor: Number(r.adj_factor) });
    }
    const valBatch = [];
    for (const r of valRows || []) {
      const td = formatIsoTradeDate(r.trade_date);
      if (!td) continue;
      const sid = sources[r.source_code] || sources.tushare;
      if (!sid) continue;
      valuationDates.push(td);
      valBatch.push({
        instrumentId,
        tradeDate: td,
        sourceId: sid,
        peStatic: marketMultiple(r.pe),
        peTtm: marketMultiple(r.pe_ttm),
        pb: marketMultiple(r.pb),
        dividendYieldTtm: r.dv_ttm == null ? null : Number(r.dv_ttm) / 100,
        totalMarketCap: r.total_mv == null ? null : Number(r.total_mv) * 10000,
        circulatingMarketCap: r.circ_mv == null ? null : Number(r.circ_mv) * 10000,
        freeFloatMarketCap: null,
        currencyCode: 'CNY',
      });
    }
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
    }
  });

  if (valuationDates.length && pbSync && typeof pbSync.safeSyncValuations === 'function') {
    await pbSync.safeSyncValuations({ market: 'CN', months: monthsOfDates(valuationDates) }).catch(() => {});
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

function evaluateBondAndCbPublicGate({ startYear, totalRounds, tradeDatesByYear, calSummaryMap = null, bondWealthSeries, cbStats, cbBucketRows }) {
  const endYear = startYear + totalRounds - 1;
  const calendarMissingYears = [];
  const calendarGapReasons = [];
  for (let yr = startYear; yr <= endYear; yr++) {
    const yDates = tradeDatesByYear.get(yr) || [];
    const calCheck = validateYearTradeCalendar(yr, yDates, calSummaryMap ? calSummaryMap.get(yr) : null);
    if (!calCheck.ok) {
      calendarMissingYears.push(yr);
      calendarGapReasons.push(calCheck.reason);
    }
  }

  const bondMapByCode = new Map();
  for (const row of (bondWealthSeries || [])) {
    if (!bondMapByCode.has(row.index_code)) bondMapByCode.set(row.index_code, new Map());
    bondMapByCode.get(row.index_code).set(row.trade_date, Number(row.close));
  }

  let selectedBondCode = null;
  let bondYearDetails = [];
  for (const code of BOND_CODE_PRIORITY) {
    const seriesMap = bondMapByCode.get(code);
    if (!seriesMap) continue;
    const details = [];
    let allYearsOk = true;
    for (let yr = startYear; yr <= endYear; yr++) {
      const yDates = tradeDatesByYear.get(yr) || [];
      if (yDates.length < 2) {
        allYearsOk = false;
        details.push({ year: yr, status: 'red', reason: `${yr} 年交易日历缺失` });
        continue;
      }
      const startClose = seriesMap.get(yDates[0]);
      const endClose = seriesMap.get(yDates[yDates.length - 1]);
      if (!(startClose > 0) || !(endClose > 0)) {
        allYearsOk = false;
        details.push({ year: yr, status: 'red', reason: `${yr} 年国债财富净值首尾缺失` });
      } else {
        details.push({ year: yr, status: 'green', returnRate: Number(((endClose / startClose) - 1).toFixed(8)) });
      }
    }
    if (!selectedBondCode || allYearsOk) {
      selectedBondCode = code;
      bondYearDetails = details;
    }
    if (allYearsOk) break;
  }
  const bondWealthCovered = Boolean(selectedBondCode)
    && bondYearDetails.length === totalRounds
    && bondYearDetails.every((d) => d.status === 'green');

  const REQUIRED_TENORS = ['short', 'mid', 'long'];
  const REQUIRED_MONEYNESS = ['otm', 'atm', 'itm'];
  const bucketMap = new Map();
  for (const row of (cbBucketRows || [])) {
    bucketMap.set(`${row.tenor_bucket}|${row.moneyness_bucket}`, row);
  }
  const missingBuckets = [];
  for (const t of REQUIRED_TENORS) {
    for (const m of REQUIRED_MONEYNESS) {
      const key = `${t}|${m}`;
      const row = bucketMap.get(key);
      const premCnt = row ? Number(row.premium_cnt || 0) : 0;
      const bondPremCnt = row ? Number(row.bond_premium_cnt || 0) : 0;
      if (!row || premCnt < 1 || bondPremCnt < 1 || row.median_premium_pct == null || row.median_bond_premium_pct == null) {
        missingBuckets.push(key);
      }
    }
  }
  const cbCalibrated = missingBuckets.length === 0;
  const blockers = [];
  if (calendarMissingYears.length > 0) {
    blockers.push(`交易日历覆盖不完整：${calendarGapReasons.join('；')}`);
  }
  if (!bondWealthCovered) {
    blockers.push('十年期国债财富净值未覆盖完整 15 个年度');
  }
  if (!cbCalibrated) {
    blockers.push(`真实可转债样本未覆盖全部分桶（缺 ${missingBuckets.join(', ')}）`);
  }

  return {
    pass: blockers.length === 0,
    calendarOk: calendarMissingYears.length === 0,
    calendarMissingYears,
    bondWealthCovered,
    bondIndexCode: selectedBondCode,
    cbCalibrated,
    cbSampleCount: Number((cbStats && cbStats.cnt) || 0),
    missingBuckets,
    blockers,
  };
}

function evaluateCandidateCoverageAcrossYears(cand, { startYear, endYear, tradeDatesByYear, allOpenDates, bMap, vMap, sSet }) {
  let status = 'green';
  let firstFailReason = '';
  let firstFailCode = '';
  let yellowCount = 0;
  let longSuspensionCount = 0;
  let hasBoundarySuspensionNeedFullRange = false;

  for (let yr = startYear; yr <= endYear; yr++) {
    const yDates = tradeDatesByYear.get(yr) || [];
    const priorDates = yDates.length
      ? allOpenDates.filter((d) => d < yDates[0]).slice(-MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS)
      : [];
    const cov = resolveYearStockCoverage({
      year: yr,
      yearTradeDates: yDates,
      prevYearTailTradeDates: priorDates.slice(-SHORT_SUSPENSION_MAX_DAYS),
      preYearOpenTradeDates: priorDates,
      isFirstRound: yr === startYear,
      listDate: cand.listDate || null,
      barByDate: bMap,
      valByDate: vMap,
      suspendDates: sSet,
    });
    if (cov.status === 'red') {
      // 在仅读取 185 边界日的首轮快扫中，若目标日存在 'S' 停牌记录，则可能是长停牌需二次全区间确认
      if (yDates.length >= 2 && (sSet.has(yDates[0]) || sSet.has(yDates[yDates.length - 1]))) {
        hasBoundarySuspensionNeedFullRange = true;
      }
      status = 'red';
      firstFailReason = cov.reason;
      firstFailCode = cov.reasonCode || '';
      break;
    }
    if (cov.status === 'yellow_long_suspension') {
      status = 'yellow_long_suspension';
      yellowCount++;
      longSuspensionCount++;
    } else if (cov.status === 'yellow') {
      if (status === 'green') status = 'yellow';
      yellowCount++;
    }
  }
  return {
    ...cand,
    status,
    yellowCount,
    longSuspensionCount,
    reasonCode: firstFailCode || null,
    reason: firstFailReason || (longSuspensionCount ? `含 ${longSuspensionCount} 年跨年长停牌衔接` : (yellowCount ? `含 ${yellowCount} 年停牌顺延取价` : '15 年完整覆盖')),
    _needsFullRangeCheck: hasBoundarySuspensionNeedFullRange,
  };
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
 * 把逐只股票的核验失败原因按四类细分口径归并：
 * 行情断档、复权缺失、停牌证据不足、缺少期初估值/市值快照（外加全年停牌/日历缺失）。
 */
function summarizeCandidateRejection(reason, reasonCode = null) {
  if (reasonCode === 'missing_bar_gap') return '行情断档（无停牌证据）';
  if (reasonCode === 'missing_adj_factor') return '复权缺失';
  if (reasonCode === 'insufficient_suspension_evidence') return '停牌证据不足';
  if (reasonCode === 'missing_valuation') return '缺少期初估值/市值快照';
  if (reasonCode === 'full_year_suspended') return '全年停牌无成交';
  if (reasonCode === 'calendar_missing') return '交易日历缺失';
  if (reasonCode === 'order_invalid') return '首尾取价日顺序异常';
  const text = String(reason || '');
  if (/交易日历/.test(text)) return '交易日历缺失';
  if (/估值|市值快照|市值/.test(text)) return '缺少期初估值/市值快照';
  if (/复权/.test(text)) return '复权缺失';
  if (/顺序异常/.test(text)) return '首尾取价日顺序异常';
  if (/全年停牌/.test(text)) return '全年停牌无成交';
  if (/行情断档|缺行情|缺少.*收盘|无.*行情|收盘价非正/.test(text)) return '行情断档（无停牌证据）';
  if (/停牌/.test(text)) return '停牌证据不足';
  return '历史行情数据不完整';
}

function aggregateRejectionSummary(items, limit = 4) {
  const counts = new Map();
  for (const item of (items || [])) {
    const key = summarizeCandidateRejection(item && item.reason, item && item.reasonCode);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, limit)
    .map(([reason, count]) => ({ reason, count }));
}

function emptyVerification() {
  return {
    timedOut: false, candidateCount: 0, verifiedCount: 0, rejectedCount: 0,
    remainingIndustryCount: 0, qualifiedIndustryCount: 0, pendingBackfillIndustryCount: 0, rejectionSummary: [],
  };
}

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
 * 行业内选 3 只股：优先干净池（绿灯 / ≤5 日短停牌），不足 3 只时用已核验长停牌黄灯补足。
 */
function pickThreeStocksPreferClean(ind, rng, notes) {
  const all = Array.isArray(ind.qualifiedStocks) ? ind.qualifiedStocks : [];
  const clean = Array.isArray(ind.cleanStocks)
    ? ind.cleanStocks
    : all.filter((s) => s.status !== 'yellow_long_suspension');
  const longSusp = Array.isArray(ind.longSuspensionStocks)
    ? ind.longSuspensionStocks
    : all.filter((s) => s.status === 'yellow_long_suspension');

  if (clean.length >= 3) {
    return sampleUniformWithoutReplacement(clean, 3, rng);
  }
  const pickedClean = clean.slice();
  const need = 3 - pickedClean.length;
  const pickedLong = sampleUniformWithoutReplacement(longSusp, need, rng);
  if (pickedLong.length > 0 && Array.isArray(notes)) {
    notes.push(`行业「${ind.industryName}」干净股不足 3 只，已由 ${pickedLong.length} 只跨年长停牌衔接股补足`);
  }
  return [...pickedClean, ...pickedLong];
}

/**
 * 纯函数：从已核验的 ready 行业与合格股池中无放回抽取 4×3 组合或单组重抽。
 * - 优先从「干净股 ≥ 3」的行业抽取；不足 4 个时再纳入含长停牌兜底的 ready 行业。
 * - 保留「恰好 3 只时的换一批沿用提示」及「单组重抽保留其余 3 组」。
 */
function buildRandomUniverseSelection({
  enabledIndustries,
  lockedGroups = [],
  targetGroupIndex = null,
  excludeComboKey = null,
  seed = null,
}) {
  const rng = createRng(seed);
  const byNodeId = new Map(enabledIndustries.map((ind) => [String(ind.industryNodeId), ind]));
  const notes = [];

  if (targetGroupIndex != null && lockedGroups.length === 4) {
    const idx = Number(targetGroupIndex);
    const targetGroup = lockedGroups[idx];
    const usedNodeIds = new Set(
      lockedGroups.filter((_, i) => i !== idx).map((g) => String(g.industryNodeId))
    );
    let ind = targetGroup && targetGroup.industryNodeId ? byNodeId.get(String(targetGroup.industryNodeId)) : null;
    if (!ind || usedNodeIds.has(String(ind.industryNodeId))) {
      const availInds = enabledIndustries.filter((x) => !usedNodeIds.has(String(x.industryNodeId)));
      if (availInds.length === 0) {
        throw new Error('没有可用的替代一级行业');
      }
      const cleanAvail = availInds.filter((x) => (Array.isArray(x.cleanStocks) ? x.cleanStocks.length : x.qualifiedStocks.length) >= 3);
      ind = sampleUniformWithoutReplacement(cleanAvail.length ? cleanAvail : availInds, 1, rng)[0];
    }

    const prevCodes = Array.isArray(targetGroup && targetGroup.codes)
      ? targetGroup.codes.map((c) => String(c).toUpperCase()).sort().join(',')
      : '';
    let chosenStocks = pickThreeStocksPreferClean(ind, rng, notes);
    const effectivePoolSize = (Array.isArray(ind.cleanStocks) && ind.cleanStocks.length >= 3)
      ? ind.cleanStocks.length
      : ind.qualifiedStocks.length;

    if (ind.qualifiedStocks.length === 3) {
      notes.push(`行业「${ind.industryName}」仅有 3 只合格股，沿用该组标的`);
    } else if (prevCodes && effectivePoolSize > 3) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const key = chosenStocks.map((s) => s.canonicalCode).sort().join(',');
        if (key !== prevCodes) break;
        chosenStocks = pickThreeStocksPreferClean(ind, rng, null);
      }
    }

    const nextGroups = lockedGroups.map((g, i) => (i === idx ? {
      industryNodeId: ind.industryNodeId,
      industryName: ind.industryName,
      codes: chosenStocks.map((s) => s.canonicalCode),
      instrumentIds: chosenStocks.map((s) => s.instrumentId),
      stocks: chosenStocks,
    } : g));

    return { groups: nextGroups, notes };
  }

  if (enabledIndustries.length < 4) {
    throw new Error(`合格一级行业不足 4 个（当前 ${enabledIndustries.length} 个）`);
  }

  const cleanIndustries = enabledIndustries.filter(
    (ind) => (Array.isArray(ind.cleanStocks) ? ind.cleanStocks.length : ind.qualifiedStocks.length) >= 3
  );
  const industryPool = cleanIndustries.length >= 4 ? cleanIndustries : enabledIndustries;

  const pickFourGroups = (collectNotes) => {
    const selectedInds = sampleUniformWithoutReplacement(industryPool, 4, rng);
    const groups = selectedInds.map((ind) => {
      const picked = pickThreeStocksPreferClean(ind, rng, collectNotes ? notes : null);
      if (collectNotes && ind.qualifiedStocks.length === 3) {
        notes.push(`行业「${ind.industryName}」仅有 3 只合格股`);
      }
      return {
        industryNodeId: ind.industryNodeId,
        industryName: ind.industryName,
        codes: picked.map((s) => s.canonicalCode),
        instrumentIds: picked.map((s) => s.instrumentId),
        stocks: picked,
      };
    });
    return { selectedInds, groups };
  };

  let { selectedInds, groups } = pickFourGroups(true);

  if (excludeComboKey) {
    const comboKeyOf = (gs) => gs.map((g) => `${g.industryNodeId}:${g.codes.slice().sort().join(',')}`).sort().join('|');
    const canChange = industryPool.length > 4 || selectedInds.some((ind) => {
      const poolLen = (Array.isArray(ind.cleanStocks) && ind.cleanStocks.length >= 3)
        ? ind.cleanStocks.length
        : ind.qualifiedStocks.length;
      return poolLen > 3;
    });
    if (canChange) {
      for (let attempt = 0; attempt < 8 && comboKeyOf(groups) === excludeComboKey; attempt++) {
        ({ selectedInds, groups } = pickFourGroups(false));
      }
    } else {
      notes.push('当前仅存在唯一一组合格 4×3 标的组合，已保留该组合');
    }
  }

  return { groups, notes };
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

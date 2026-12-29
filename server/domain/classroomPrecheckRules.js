'use strict';

// 模拟课堂行业池资格、日历窗口、覆盖率与随机抽样纯规则（2026-12-28 Item 11 拆分自 classroomPrecheckService.js）
// 0 SQL / 0 网络 / 0 DOM，供预检、抽样与回填编排共用唯一资格口径。
const crypto = require('crypto');
const { marketMultiple } = require('./stockFacts');

const PRECHECK_RULE_VERSION = 'v3_sw2021_evidence_suspension';
const SURVIVOR_BIAS_NOTICE = '按建场时 SW2021 一级行业归属筛选并要求覆盖完整 15 个历史年度，存在幸存者偏差，仅作教学样本使用。';
const BOND_CODE_PRIORITY = ['CBA00601', 'CN10Y_WEALTH', 'CHINABOND_7_10Y_WEALTH'];
const MIN_SSE_OPEN_DAYS_PER_YEAR = 200;
const MAX_CALENDAR_GAP_DAYS = 20;
const MAX_PRE_WINDOW_LOOKBACK_TRADE_DAYS = 250;
const PRE_WINDOW_CALENDAR_BUFFER_YEARS = 2;
const SHORT_SUSPENSION_MAX_DAYS = 5;
const DEFAULT_POOL_BATCH_SIZE = 250;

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


module.exports = {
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
};

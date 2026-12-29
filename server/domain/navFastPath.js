'use strict';

// 当日净值确定性前检、当日快路径计算与夜间只读对账比对纯规则（2026-12-28 Items 01, 06, 09）
// 原则：0 SQL / 0 网络 / 0 DOM，与原权威算法（buildNavPerformance + NavMath.chainNav）逐日等价；
// 任何不确定边界一律退回原权威完整算法，禁止牺牲金融口径换耗时。

const crypto = require('crypto');
const NavMath = require('../../public/shared/nav-math.js');
const CoreDate = require('../../public/shared/core-date.js');

function dateText(value) {
  if (!value) return null;
  if (value instanceof Date) return CoreDate.dateInZone(value, 'Asia/Shanghai');
  const s = String(value).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function roundTo(val, digits) {
  if (val == null || !Number.isFinite(Number(val))) return null;
  const p = 10 ** digits;
  return Math.round(Number(val) * p) / p;
}

function isAuthoritativeSnapshot(row) {
  return Boolean(
    row && (
      row.snapshotSource === 'imported'
      || row.source === 'imported'
      || ((row.isLocked === true || row.isLocked === 't') && Number(row.sourcePriority || 0) >= 100)
    )
  );
}

function parseTimestampMs(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  let text = String(value).trim();
  if (!text) return null;
  // 与 NavMath.eventTime 对齐：无时区偏移的上海墙上时间统一按 +08:00 解析，避免 Linux/UTC 服务器偏移 8 小时
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?$/.test(text)) {
    text = text.replace(' ', 'T') + '+08:00';
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeTsKey(value) {
  if (!value) return '';
  const ms = parseTimestampMs(value);
  return ms != null ? String(ms) : String(value);
}

function eventInInterval(flow, flowDate, prevDate, curDate, prevTs, curTs) {
  if (!flowDate) return false;
  if (flowDate > prevDate && flowDate < curDate) return true;
  if (flowDate === curDate) {
    const fTs = parseTimestampMs(flow.executed_at || flow.created_at || flow.event_time);
    if (fTs == null || curTs == null) return true;
    return fTs <= curTs;
  }
  if (flowDate === prevDate) {
    const fTs = parseTimestampMs(flow.executed_at || flow.created_at || flow.event_time);
    if (fTs == null || prevTs == null) return false;
    return fTs > prevTs;
  }
  return false;
}

// Item 01：仅在原权威算法（buildNavPerformance）必然拒绝时提前返回相同业务码 NAV_BASIS_INCOMPLETE。
// 首条净值、手工覆盖、导入锚点、无需港币账户、合法停牌参考价均不误拒；不确定即放行给完整路径。
function evaluateDeterministicReject({ rec, input, today }) {
  if (!rec || rec.calculationMode !== 'system') return { reject: false };
  const isImportWrite = rec.snapshotSource === 'imported' || rec.source === 'imported';
  if (isImportWrite) return { reject: false };
  const targetDate = dateText(rec.date);
  if (!targetDate || targetDate !== today) return { reject: false };
  if (!input) return { reject: false };

  // 与 buildNavPerformance L617-624 完全同源：当日非导入行若 valuation.complete === false，
  // 原算法无条件置 nav = null、reason = 'valuation_incomplete'，必然抛出 409 NAV_BASIS_INCOMPLETE。
  if (input.valuation && input.valuation.complete === false) {
    const reasons = Array.isArray(input.valuation.reasonCodes) && input.valuation.reasonCodes.length
      ? input.valuation.reasonCodes
      : ['valuation_incomplete'];
    return {
      reject: true,
      code: 'NAV_BASIS_INCOMPLETE',
      reason: 'valuation_incomplete',
      detailReasons: reasons,
    };
  }
  if (input.totalAsset == null || !Number.isFinite(Number(input.totalAsset))) {
    return {
      reject: true,
      code: 'NAV_BASIS_INCOMPLETE',
      reason: 'missing_total_asset',
      detailReasons: ['missing_total_asset'],
    };
  }
  return { reject: false };
}

// 2026-12-29 F-01：计算目标日前全部历史输入（nav_history / daily_prices / trades / cash_flows /
// nav_position_snapshots / fx_rates / cashBase）的确定性加密指纹（v2）。
// 严格对齐 NavMath.cashAt / investedAt / buildNavPerformance 实际读取的全部字段（同时哈希原币与人民币折算额、
// 汇率、费用、时间、来源与状态，统一 6 位小数精度），任一历史字段变更都会改变指纹并强制退回权威完整算法。
function computeHistoryBasisFingerprint({
  input = {},
  dailyPrices = [],
  fxRates = [],
  beforeDate,
} = {}) {
  const cutoff = dateText(beforeDate);
  if (!cutoff) return null;

  const navRows = (Array.isArray(input.navHistory) ? input.navHistory : [])
    .map((n) => {
      const hb = n && n.diagnostics && n.diagnostics.homepageBasis;
      return {
        d: dateText(n && (n.date || n.nav_date)),
        nav: roundTo(n && n.nav, 6),
        ta: roundTo(n && (n.totalAsset ?? n.total_asset), 2),
        inv: roundTo(n && n.invested, 2),
        fx: roundTo(n && (n.hkRate ?? n.hk_rate), 6),
        cash: roundTo(n && (n.cashCny ?? n.cash_cny), 6),
        mv: roundTo(n && (n.marketValueCny ?? n.market_value_cny), 6),
        sysMv: roundTo(n && (n.systemMarketValueAtSnapshot ?? n.system_market_value_at_snapshot), 6),
        src: String((n && (n.snapshotSource || n.snapshot_source || n.source)) || ''),
        lk: Boolean(n && (n.isLocked === true || n.isLocked === 't' || n.is_locked === true || n.is_locked === 't')),
        pri: Number((n && (n.sourcePriority ?? n.source_priority)) || 0),
        sat: normalizeTsKey(n && n.snapshot_at),
        cs: String((n && (n.calcStatus || n.calc_status)) || ''),
        man: Boolean(n && n.diagnostics && n.diagnostics.manualNavOverride),
        hv: String((n && n.diagnostics && n.diagnostics.historicalValuation) || ''),
        hbr: hb ? roundTo(hb.hkRate, 6) : null,
        hbn: hb ? roundTo(hb.previousNav, 6) : null,
        hbt: hb ? roundTo(hb.totalAsset, 2) : null,
        hbpt: hb ? roundTo(hb.previousTotalAsset, 2) : null,
        hbpd: hb ? dateText(hb.previousDate) : null,
        hbex: hb ? roundTo(hb.externalTransfer, 6) : null,
      };
    })
    .filter((r) => r.d && r.d < cutoff)
    .sort((a, b) => a.d.localeCompare(b.d));

  const dpRows = (Array.isArray(dailyPrices) ? dailyPrices : [])
    .map((p) => ({
      d: dateText(p && (p.date || p.price_date)),
      c: String((p && p.code) || ''),
      m: String((p && p.market) || ''),
      pr: roundTo(p && p.price, 6),
      q: String((p && p.quality) || ''),
      src: String((p && p.source) || ''),
      fin: Boolean(p && (p.is_final === true || p.isFinal === true || p.is_final === 't')),
      rev: p && p.revision != null ? Number(p.revision) : null,
    }))
    .filter((r) => r.d && r.d < cutoff)
    .sort((a, b) => a.d.localeCompare(b.d) || a.c.localeCompare(b.c) || a.m.localeCompare(b.m) || a.src.localeCompare(b.src));

  const tradeRows = (Array.isArray(input.trades) ? input.trades : [])
    .map((t) => ({
      id: String((t && t.id) || ''),
      d: dateText(t && (t.date || t.trade_date || t.trade_date_d)),
      c: String((t && t.code) || ''),
      dir: String((t && t.direction) || ''),
      qty: roundTo(t && t.quantity, 6),
      pr: roundTo(t && t.price, 6),
      amt: roundTo(t && t.amount, 6),
      amtCny: roundTo(t && (t.amountCny ?? t.amount_cny), 6),
      cur: String((t && (t.quote_currency || t.quoteCurrency)) || '').toUpperCase(),
      cs: String((t && (t.currency_status || t.currencyStatus)) || ''),
      mkt: String((t && (t.market || t.subtype)) || ''),
      fx: roundTo(t && (t.fx_rate_to_cny ?? t.fxRateToCny ?? t.exchange_rate ?? t.fx_rate ?? t.hk_rate), 6),
      com: roundTo(t && t.commission, 6),
      tax: roundTo(t && t.stamp_tax, 6),
      trf: roundTo(t && t.transfer_fee, 6),
      oth: roundTo(t && t.other_fee, 6),
      st: normalizeTsKey(t && (t.settled_at || t.settledAt)),
      ts: normalizeTsKey(t && (t.executed_at || t.created_at || t.event_time)),
    }))
    .filter((r) => r.d && r.d < cutoff)
    .sort((a, b) => a.d.localeCompare(b.d) || a.id.localeCompare(b.id));

  const cfRows = (Array.isArray(input.cashFlows) ? input.cashFlows : [])
    .map((cf) => ({
      id: String((cf && cf.id) || ''),
      d: dateText(cf && cf.date),
      amt: roundTo(cf && cf.amount, 6),
      origAmt: roundTo(cf && (cf.original_amount ?? cf.originalAmount), 6),
      amtCny: roundTo(cf && (cf.amountCny ?? cf.amount_cny), 6),
      cur: String((cf && (cf.currency || cf.quote_currency || cf.quoteCurrency)) || '').toUpperCase(),
      orig: String((cf && cf.origin) || ''),
      tp: String((cf && (cf.flow_type || cf.flowType || cf.type)) || ''),
      st: String((cf && cf.status) || ''),
      qs: String((cf && (cf.quality_status || cf.qualityStatus)) || ''),
      cv: String((cf && (cf.calculation_version || cf.calculationVersion)) || ''),
      rev: cf && cf.revision != null ? Number(cf.revision) : null,
      ap: String((cf && cf.evidence && cf.evidence.authorizedPolicy) || ''),
      stl: normalizeTsKey(cf && (cf.settled_at || cf.settledAt)),
      ts: normalizeTsKey(cf && (cf.executed_at || cf.created_at || cf.event_time)),
    }))
    .filter((r) => r.d && r.d < cutoff)
    .sort((a, b) => a.d.localeCompare(b.d) || a.id.localeCompare(b.id));

  const snapRows = (Array.isArray(input.positionSnapshots) ? input.positionSnapshots : [])
    .map((s) => ({
      d: dateText(s && (s.snapshot_date || s.snapshotDate || s.date)),
      c: String((s && (s.instrument_code || s.code)) || ''),
      qty: roundTo(s && s.quantity, 6),
      pr: roundTo(s && s.price, 6),
      cur: String((s && (s.quote_currency || s.quoteCurrency)) || '').toUpperCase(),
      fx: roundTo(s && (s.fx_rate_to_cny ?? s.fxRateToCny), 6),
      mv: roundTo(s && (s.market_value_cny ?? s.marketValueCny), 6),
      src: String((s && s.source) || ''),
    }))
    .filter((r) => r.d && r.d < cutoff)
    .sort((a, b) => a.d.localeCompare(b.d) || a.c.localeCompare(b.c) || a.src.localeCompare(b.src));

  const fxList = (Array.isArray(fxRates) ? fxRates : [])
    .map((f) => ({
      d: dateText(f && (f.rate_date || f.date)),
      p: String((f && f.pair) || 'HKDCNY'),
      r: roundTo(f && f.rate, 6),
      src: String((f && f.source_id) || ''),
      fin: Boolean(f && (f.is_final === true || f.isFinal === true || f.is_final === 't')),
    }))
    .filter((r) => r.d && r.d < cutoff)
    .sort((a, b) => a.d.localeCompare(b.d) || a.p.localeCompare(b.p) || a.src.localeCompare(b.src));

  const payload = JSON.stringify({
    v: 2,
    cutoff,
    cashBase: roundTo(input.cashBase ?? input.cash_base ?? 0, 6),
    navRows,
    dpRows,
    tradeRows,
    cfRows,
    snapRows,
    fxList,
  });
  return crypto.createHash('sha1').update(payload).digest('hex');
}

// Item 06 + F-01：判断是否满足当日系统净值快路径的全部前置证明条件；
// 任一条件不可证（含历史基准指纹缺失或不匹配）即返回 eligible=false，安全回退原权威完整算法。
function canUseTodayFastPath({
  rec,
  fromDate = null,
  input,
  today,
  hasPendingDirty = false,
  isQuarantined = false,
  currentHistoryFingerprint = null,
}) {
  if (!rec || rec.calculationMode !== 'system') return { eligible: false, reason: 'not_system_mode' };
  const isImportWrite = rec.snapshotSource === 'imported' || rec.source === 'imported';
  if (isImportWrite) return { eligible: false, reason: 'import_write' };
  if (fromDate && fromDate !== rec.date) return { eligible: false, reason: 'date_move' };
  if (dateText(rec.date) !== today) return { eligible: false, reason: 'historical_date' };
  if (hasPendingDirty) return { eligible: false, reason: 'pending_dirty_history' };
  if (isQuarantined) return { eligible: false, reason: 'account_quarantined' };
  if (!input) return { eligible: false, reason: 'missing_input' };
  if (!input.valuation || input.valuation.complete !== true) return { eligible: false, reason: 'valuation_incomplete' };
  if (input.totalAssetComplete !== true) return { eligible: false, reason: 'total_asset_incomplete' };
  const currentTotal = Number(input.totalAsset);
  if (!Number.isFinite(currentTotal) || currentTotal <= 0) return { eligible: false, reason: 'non_positive_total_asset' };

  // 存在停牌/换股/特殊参考价或现金流边界复杂场景时，回退完整算法以保留完整证据链
  const positions = Array.isArray(input.positions) ? input.positions : [];
  for (const p of positions) {
    if (p && (p.priceKind === 'suspension' || p.priceKind === 'swap' || p.priceMissingReason)) {
      return { eligible: false, reason: 'special_price_evidence_required' };
    }
  }

  const navHistory = Array.isArray(input.navHistory) ? input.navHistory : [];
  const priorRows = navHistory
    .map((row) => ({ ...row, _date: dateText(row.date) }))
    .filter((row) => row._date && row._date < today)
    .sort((a, b) => a._date.localeCompare(b._date));

  if (priorRows.length === 0) {
    // 初次建账无历史行，走原权威算法确保首条净值锚点一致
    return { eligible: false, reason: 'initial_account_no_prior_nav' };
  }

  // 若存在当日券商导入锁定行，应交由锁定保护或权威算法处理
  const todayExisting = navHistory.find((row) => dateText(row.date) === today);
  if (todayExisting && isAuthoritativeSnapshot(todayExisting)) {
    return { eligible: false, reason: 'today_authoritative_exists' };
  }

  // F-01 硬性历史基准验证：
  // 必须提供 currentHistoryFingerprint，且当日已有权威运行留痕（verifiedPrev + historyBasisFingerprint）
  // 与当前数据库历史事实完全一致；任何历史收盘价/汇率/交易/现金流/锚点/历史净值行变更都会触发指纹失配并回退全量算法。
  if (!currentHistoryFingerprint || typeof currentHistoryFingerprint !== 'string') {
    return { eligible: false, reason: 'history_basis_fingerprint_unavailable' };
  }
  const todayDiag = todayExisting && todayExisting.diagnostics && typeof todayExisting.diagnostics === 'object'
    ? todayExisting.diagnostics
    : null;
  const storedFp = todayDiag && typeof todayDiag.historyBasisFingerprint === 'string'
    ? todayDiag.historyBasisFingerprint
    : null;
  const verifiedPrev = todayDiag && todayDiag.verifiedPrev && typeof todayDiag.verifiedPrev === 'object'
    ? todayDiag.verifiedPrev
    : null;
  if (!storedFp || storedFp !== currentHistoryFingerprint) {
    return { eligible: false, reason: 'history_basis_fingerprint_mismatch' };
  }
  const prevDate = dateText(verifiedPrev && verifiedPrev.date);
  const prevNav = Number(verifiedPrev && verifiedPrev.nav);
  const prevTotal = Number(verifiedPrev && verifiedPrev.totalAsset);
  if (!prevDate || prevDate >= today || !(prevNav > 0) || !(prevTotal > 0)) {
    return { eligible: false, reason: 'verified_prev_basis_invalid' };
  }

  // F-01 第二轮防篡改：cached verifiedPrev 必须与真实历史权威行严格一致且必须是最近前一日；
  // 任何 diagnostics.verifiedPrev 损坏/篡改（如 nav 2.1→9.9）或过期都必须立即回退权威全量算法。
  const latestPrior = priorRows[priorRows.length - 1];
  if (!latestPrior || latestPrior._date !== prevDate) {
    return { eligible: false, reason: 'verified_prev_date_stale' };
  }
  const actualPrevNav = Number(latestPrior.nav);
  const actualPrevTotal = Number(latestPrior.totalAsset ?? latestPrior.total_asset);
  const prevHb = latestPrior.diagnostics && latestPrior.diagnostics.homepageBasis;
  const authoritativePrevNav = actualPrevNav;
  const authoritativePrevTotal = (isAuthoritativeSnapshot(latestPrior) || !(prevHb && Number(prevHb.totalAsset) > 0))
    ? actualPrevTotal
    : Number(prevHb.totalAsset);
  if (
    !Number.isFinite(authoritativePrevNav)
    || !(authoritativePrevNav > 0)
    || roundTo(prevNav, 6) !== roundTo(authoritativePrevNav, 6)
  ) {
    return { eligible: false, reason: 'verified_prev_nav_mismatch' };
  }
  if (
    !Number.isFinite(authoritativePrevTotal)
    || !(authoritativePrevTotal > 0)
    || roundTo(prevTotal, 2) !== roundTo(authoritativePrevTotal, 2)
  ) {
    return { eligible: false, reason: 'verified_prev_total_mismatch' };
  }
  if (
    (verifiedPrev.snapshot_at || null) !== (latestPrior.snapshot_at || null)
    && parseTimestampMs(verifiedPrev.snapshot_at) !== parseTimestampMs(latestPrior.snapshot_at)
  ) {
    return { eligible: false, reason: 'verified_prev_snapshot_at_mismatch' };
  }

  // 若存在落于 prevDate 同日但缺少明确时间戳的外部转账，无法证明在 prev 快照前后，退回权威算法
  const prevTs = parseTimestampMs(verifiedPrev.snapshot_at);
  const cashFlows = Array.isArray(input.cashFlows) ? input.cashFlows : [];
  for (const cf of cashFlows) {
    if (!NavMath.isExternalTransfer(cf)) continue;
    const cfDate = dateText(cf.date);
    if (cfDate === prevDate && (prevTs == null || parseTimestampMs(cf.executed_at || cf.created_at || cf.event_time) == null)) {
      return { eligible: false, reason: 'same_day_transfer_boundary_unproven' };
    }
  }

  return {
    eligible: true,
    previous: {
      date: prevDate,
      nav: prevNav,
      totalAsset: prevTotal,
      snapshot_at: verifiedPrev.snapshot_at || null,
    },
    currentTotal,
  };
}

// 在确认 intervalHasGap === false 后，按与 buildNavPerformance 完全一致的公式计算当日净值
function computeTodayFastPathNav({
  previous,
  currentTotal,
  input,
  today,
  serverSnapshotAt,
  intervalHasGapResult = false,
  nowMs = Date.now(),
}) {
  if (intervalHasGapResult) {
    return { ok: false, reason: 'missing_intermediate_snapshot' };
  }
  const prevTs = parseTimestampMs(previous.snapshot_at);
  const curTs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const cashFlows = Array.isArray(input.cashFlows) ? input.cashFlows : [];
  const transfers = cashFlows
    .filter((f) => NavMath.isExternalTransfer(f) && eventInInterval(f, dateText(f.date), previous.date, today, prevTs, curTs))
    .reduce((sum, f) => sum + Number(f.amount || 0), 0);

  if (!(previous.totalAsset + transfers > 0)) {
    return { ok: false, reason: 'non_positive_chain_base' };
  }

  const nav = NavMath.chainNav(previous.nav, previous.totalAsset, currentTotal, transfers);
  if (!(nav > 0)) {
    return { ok: false, reason: 'invalid_chained_nav' };
  }

  const dayChange = (currentTotal - previous.totalAsset) / previous.totalAsset;
  const candidateHistory = (input.navHistory || [])
    .filter((n) => dateText(n.date) !== today)
    .concat([{ date: today, nav, totalAsset: currentTotal, snapshot_at: serverSnapshotAt }]);
  const invested = NavMath.investedAt(candidateHistory, cashFlows, input.cashBase, today);

  const basis = {
    version: 'homepage-v1',
    previousDate: previous.date,
    previousTotalAsset: previous.totalAsset,
    previousNav: previous.nav,
    externalTransfer: transfers,
    totalAsset: currentTotal,
  };

  return {
    ok: true,
    row: {
      date: today,
      nav,
      totalAsset: currentTotal,
      invested,
      dayChange,
      basis,
      basisStatus: 'complete',
      snapshot_at: serverSnapshotAt,
      hkRate: input.hkRate,
    },
  };
}

// Item 09 + F-01：夜间只读对账逐日零差异比对（按存储精度及舍入规则，含来源/质量/前日归因证明）
function compareNavDayRecords(fullRow, incRow) {
  const diffs = [];
  if (!fullRow && !incRow) return diffs;
  if (!fullRow || !incRow) {
    diffs.push({ field: 'presence', full: Boolean(fullRow), incremental: Boolean(incRow) });
    return diffs;
  }
  const check = (field, a, b, digits = null) => {
    const va = digits != null ? roundTo(a, digits) : (a ?? null);
    const vb = digits != null ? roundTo(b, digits) : (b ?? null);
    if (va !== vb) {
      diffs.push({ field, full: va, incremental: vb });
    }
  };
  check('date', dateText(fullRow.date), dateText(incRow.date));
  check('nav', fullRow.nav, incRow.nav, 6);
  check('totalAsset', fullRow.totalAsset, incRow.totalAsset, 2);
  check('invested', fullRow.invested, incRow.invested, 2);
  check('hkRate', fullRow.hkRate, incRow.hkRate, 6);
  check('basisStatus', fullRow.basisStatus || 'complete', incRow.basisStatus || 'complete');
  if (fullRow.calcStatus != null && incRow.calcStatus != null) {
    check('calcStatus', fullRow.calcStatus, incRow.calcStatus);
  }
  if (fullRow.snapshotSource != null && incRow.snapshotSource != null) {
    check('snapshotSource', fullRow.snapshotSource, incRow.snapshotSource);
  }
  const fullBasis = fullRow.basis || (fullRow.diagnostics && fullRow.diagnostics.homepageBasis) || null;
  const incBasis = incRow.basis || (incRow.diagnostics && incRow.diagnostics.homepageBasis) || null;
  if (fullBasis || incBasis) {
    check('externalTransfer', fullBasis?.externalTransfer ?? 0, incBasis?.externalTransfer ?? 0, 2);
    check('previousDate', fullBasis?.previousDate || null, incBasis?.previousDate || null);
    if (fullBasis?.previousTotalAsset != null || incBasis?.previousTotalAsset != null) {
      check('previousTotalAsset', fullBasis?.previousTotalAsset ?? null, incBasis?.previousTotalAsset ?? null, 2);
    }
    if (fullBasis?.previousNav != null || incBasis?.previousNav != null) {
      check('previousNav', fullBasis?.previousNav ?? null, incBasis?.previousNav ?? null, 6);
    }
    if (fullBasis?.version != null && incBasis?.version != null) {
      check('basisVersion', fullBasis.version, incBasis.version);
    }
  }
  return diffs;
}

module.exports = {
  evaluateDeterministicReject,
  computeHistoryBasisFingerprint,
  canUseTodayFastPath,
  computeTodayFastPathNav,
  compareNavDayRecords,
  isAuthoritativeSnapshot,
  dateText,
  parseTimestampMs,
};

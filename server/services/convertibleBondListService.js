// 上市可转债列表：批量读取统一数据层，计算并发布 Excel 对应的每日派生指标。
// 页面行情刷新只通过本服务复用统一腾讯行情缓存，依赖指标在服务端重算。
const crypto = require('crypto');
const { pool } = require('../db');
// 实时报价属于「行情数据集」：经数据层中立需求接口取，服务不直接依赖供应商适配层。
const { readBondQuoteSnapshot, selectBondMarketQuote, stockMarketCode, getBondQuoteAutoRefreshState } = require('./convertibleBondQuotes');
const { todayChangeOf } = require('../domain/quoteFreshness');
const { getLatestReadablePartition } = require('./datasetPartitions');
const { getLatestCallStateMap } = require('./convertibleBondRedemptionService');
const txControl = require('../repositories/transactionControl');
const { fetchCoupons, fetchStockHistory, fetchUniverseRows } = require('../repositories/convertibleBondListServiceRepository.js');
const repository = require('../repositories/convertibleBondListServiceRepository.js');
const datasetRevisionRepository = require('../repositories/datasetRevisionRepository');
const requestTiming = require('./requestTiming');
const { publicReadCache, publishDatasetInvalidation } = require('../db/publicReadCache');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');
const { recordQualityIssue } = require('./datasetCursors');
const { normalizeBondRating } = require('../domain/bondRating');
const {
  finite, isoDate, normalizeBondCode, remainingYears, annualizedVolatility,
  parseTriggerRatio, earliestPutDate, estimatePutTimeline, futureTradeCalendar,
  cashflowsToDate, yieldToMaturity, accruedPutPrice, annualizedRedemptionYield, parseMoney,
  blackScholesConvertible,
} = require('./convertibleBondAnalysis');

const FORMULA_VERSION = '2';
const BOND_QUOTE_MAX_AGE_MS = 5 * 60 * 1000;
// 2026-12-28 (#314)：仅当 5 分钟内新鲜报价覆盖绝大多数可转债时，才视为已有新鲜全市场批次；
// 避免持仓页按需刷新少数几只转债后，用全局最大 quote_time 遮蔽其余数百只滞后报价。
const BOND_QUOTE_FRESH_COVERAGE_MIN_RATIO = 0.8;
const LIST_IGNORED_MISSING_FIELDS = new Set([
  'expected_put_payment_date', 'put_yield_pre_tax', 'put_yield_after_tax',
]);
const BOND_LIST_DAILY_NS = 'bond_list:daily';
const BOND_LIST_TABLE_NS = 'bond_list:table';

publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.BOND_LIST_DAILY, [BOND_LIST_DAILY_NS, BOND_LIST_TABLE_NS]);
publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.BOND_LIST_QUOTES, [BOND_LIST_TABLE_NS]);

// F-08：逐只判断可转债行情时效：
//   - 拒绝未来报价（quoteMs > nowMs + 60s）
//   - 明确区分 realtime / lunch_last / close / delayed / daily / missing
//   - 盘后不得把 10:00 / 13:59 等盘中滞后报价标为 close 或计入 realtime
function classifyBondQuoteFreshness(bondQuote, { now = new Date(), marketState = null, hasDailyPrice = false } = {}) {
  if (!bondQuote || !bondQuote.quote_time) {
    return { freshness: hasDailyPrice ? 'daily' : 'missing', ageSeconds: null };
  }
  const quoteMs = Date.parse(bondQuote.quote_time);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(quoteMs) || !Number.isFinite(nowMs)) {
    return { freshness: hasDailyPrice ? 'daily' : 'missing', ageSeconds: null };
  }
  if (quoteMs > nowMs + 60 * 1000) {
    return { freshness: hasDailyPrice ? 'daily' : 'missing', ageSeconds: null };
  }
  const ageSeconds = Math.max(0, Math.round((nowMs - quoteMs) / 1000));
  const quoteClock = new Date(quoteMs).toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false }).slice(0, 5);
  const quoteDay = new Date(quoteMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  const nowDay = new Date(nowMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  const state = marketState || null;
  if (state && state.status === 'open') {
    if (quoteDay !== nowDay) {
      return { freshness: 'delayed', ageSeconds };
    }
    if (state.isAfterMarketClose === true) {
      return { freshness: quoteClock >= '14:55' ? 'close' : 'delayed', ageSeconds };
    }
    if (state.isTradingNow === true) {
      return { freshness: (nowMs - quoteMs) <= BOND_QUOTE_MAX_AGE_MS ? 'realtime' : 'delayed', ageSeconds };
    }
    // 午间休市期间：上午最后成交（>= 11:25 且 <= 11:35）标为 lunch_last，更早报价仍标为 delayed
    return { freshness: (quoteClock >= '11:25' && quoteClock <= '11:35') ? 'lunch_last' : 'delayed', ageSeconds };
  }
  return { freshness: quoteClock >= '14:55' ? 'close' : 'delayed', ageSeconds };
}

function dateText(value) {
  const text = isoDate(value);
  return text || null;
}

function hashInput(value) {
  return crypto.createHash('md5').update(JSON.stringify(value || {})).digest('hex');
}

function numberOrNull(value) {
  const number = finite(value);
  return number == null ? null : number;
}

function withIntradayQuotes(row, quotes, now = new Date()) {
  const bondQuote = selectBondMarketQuote(quotes, normalizeBondCode(row.canonical_code), row.trade_date, { now });
  const stockQuote = selectBondMarketQuote(quotes, stockMarketCode(row.stock_code), row.stock_trade_date || row.trade_date, { now });
  const bondPrice = bondQuote ? numberOrNull(bondQuote.price) : numberOrNull(row.close);
  const stockPrice = stockQuote ? numberOrNull(stockQuote.price) : numberOrNull(row.stock_close);
  const convPrice = numberOrNull(row.current_conv_price);
  const conversionValue = stockPrice > 0 && convPrice > 0
    ? stockPrice / convPrice * 100 : numberOrNull(row.conversion_value);
  const rawPayload = { ...(row.raw_payload || {}) };
  if (bondQuote && numberOrNull(todayChangeOf(bondQuote)) != null) rawPayload.pct_chg = numberOrNull(todayChangeOf(bondQuote));
  return {
    row: {
      ...row,
      close: bondPrice,
      stock_close: stockPrice,
      conversion_value: conversionValue,
      conversion_premium_pct: conversionValue > 0 && bondPrice != null
        ? (bondPrice / conversionValue - 1) * 100 : row.conversion_premium_pct,
      raw_payload: rawPayload,
    },
    bondQuote,
    stockQuote,
    live: Boolean(bondQuote || stockQuote),
  };
}

// 2026-12-24 方案 A / 2026-12-28 #314：判断是否应在本次打开页面时自动触发一次共享实时行情刷新。
// 仅在 A 股交易时段（含 11:30–11:35 午休初段与 15:00–15:05 收盘初段）、不在 5 分钟冷却内，
// 且当前共享缓存尚无覆盖绝大多数标的（>= 80%）的 5 分钟内新鲜批次时返回 true；其余时段一律返回 false。
function shouldAutoRefreshBondQuotes({
  marketState, now = new Date(), totalCount = 0,
  realtimeCount = 0, lunchLastCount = 0, closeCount = 0,
  delayedCount = 0, missingOrDailyCount = 0, latestQuoteMs = null,
  autoRefreshState = null,
} = {}) {
  if (!totalCount || !marketState || marketState.status !== 'open') return false;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) return false;
  const hhmm = new Date(nowMs).toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false }).slice(0, 5);
  const inTrading = marketState.isTradingNow === true;
  const inLunchEdge = hhmm >= '11:30' && hhmm <= '11:35';
  const inCloseEdge = hhmm >= '15:00' && hhmm <= '15:05';
  if (!inTrading && !inLunchEdge && !inCloseEdge) return false;
  const state = autoRefreshState || getBondQuoteAutoRefreshState(nowMs);
  if (state && (state.coolingDown || state.inFlight)) return false;
  const freshCount = inTrading ? realtimeCount : (inLunchEdge ? lunchLastCount : closeCount);
  const hasRecentFreshBatch = Number.isFinite(latestQuoteMs)
    && (nowMs - latestQuoteMs) <= BOND_QUOTE_MAX_AGE_MS
    && freshCount > 0
    && (freshCount / totalCount) >= BOND_QUOTE_FRESH_COVERAGE_MIN_RATIO;
  if (inTrading && hasRecentFreshBatch) return false;
  if (inLunchEdge && hasRecentFreshBatch) return false;
  if (inCloseEdge && hasRecentFreshBatch) return false;
  return Boolean(
    (inTrading && (realtimeCount === 0 || delayedCount > 0 || missingOrDailyCount > 0))
    || (inLunchEdge && (lunchLastCount === 0 || delayedCount > 0 || missingOrDailyCount > 0))
    || (inCloseEdge && (closeCount === 0 || delayedCount > 0 || missingOrDailyCount > 0))
  );
}

async function loadIntradayContext(universe, force = false, now = new Date(), autoRefresh = false) {
  const codes = universe.flatMap(row => [row.canonical_code, row.stock_code]).filter(Boolean);
  const quotes = await readBondQuoteSnapshot(codes, { refresh: force, auto: autoRefresh, now });
  const { error } = quotes;
  const liveRows = universe.map(row => withIntradayQuotes(row, quotes, now));
  const pricedRows = liveRows.filter(item => item.live).map(item => item.row);
  const liveCount = pricedRows.length;
  if (!liveCount) return { rows: liveRows, liveCount, error, stockHistory: new Map(), couponMap: new Map() };
  const stockIds = [...new Set(pricedRows.map(row => row.stock_instrument_id).filter(Boolean))];
  const [stockHistory, couponMap] = await Promise.all([
    fetchStockHistory(stockIds, universe[0].trade_date),
    fetchCoupons(pricedRows.map(row => row.instrument_id)),
  ]);
  return { rows: liveRows, liveCount, error, stockHistory, couponMap };
}

function safeDate(value) {
  return isoDate(value);
}

function buildWeekdayCalendar(startDate, days = 800) {
  const startText = isoDate(startDate);
  if (!startText) return [];
  const [year, month, day] = startText.split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1, day));
  const rows = [];
  for (let i = 1; i <= days; i += 1) {
    const d = new Date(start.getTime());
    d.setUTCDate(d.getUTCDate() + i);
    const weekday = d.getUTCDay();
    if (weekday !== 0 && weekday !== 6) rows.push({ cal_date: d.toISOString().slice(0, 10), is_open: '1' });
  }
  return rows;
}

async function latestTradeDate() {
  const { rows } = await repository.select_market_convertible_bond_daily_metrics();
  return rows[0] && rows[0].trade_date ? safeDate(rows[0].trade_date) : null;
}

async function latestPublishedTradeDate() {
  const { rows } = await repository.select_analytics_convertible_bond_list_metrics_daily([FORMULA_VERSION]);
  return rows[0] && rows[0].trade_date ? safeDate(rows[0].trade_date) : null;
}

async function latestReadableTradeDate() {
  const partition = await getLatestReadablePartition('bond_daily', 'CN');
  return partition && (safeDate(partition.partition_key) || safeDate(partition.data_as_of));
}

async function latestSafetyRatings() {
  try {
    const { rows } = await repository.select_bond_safety_snapshots();
    const snapshot = rows[0] && Array.isArray(rows[0].data) ? rows[0].data : [];
    const ratings = new Map();
    snapshot.forEach(row => {
      const normalized = normalizeBondCode(row && row.bond_code) || String(row && row.bond_code || '').trim();
      if (!normalized) return;
      const safety = row && row.safety ? row.safety : '未评级';
      ratings.set(normalized, safety);
      ratings.set(normalized.split('.')[0], safety);
    });
    return ratings;
  } catch (error) {
    // 安全性是列表补充展示字段，读取失败不阻断行情和指标列表。
    return new Map();
  }
}

/* fetchUniverseRows 已迁入 server/repositories/convertibleBondListServiceRepository.js */

async function attachCallStates(rows) {
  const states = await getLatestCallStateMap((rows || []).map(row => row.instrument_id));
  return (rows || []).map(row => {
    const state = states.get(Number(row.instrument_id));
    return Object.assign({}, row, {
      call_trigger_price: state ? numberOrNull(state.trigger_price) : null,
      call_matched_days: state ? numberOrNull(state.matched_days) : null,
      call_required_days: state ? numberOrNull(state.required_days) : null,
      call_observation_days: state ? numberOrNull(state.observation_days) : null,
      call_remaining_days: state ? numberOrNull(state.remaining_days) : null,
      call_business_status: state ? state.business_status : 'incomplete',
      call_official_status: state ? (state.official_status || null) : null,
      call_last_trade_date: state && state.last_trade_date ? dateText(state.last_trade_date) : null,
      call_last_conversion_date: state && state.last_conversion_date ? dateText(state.last_conversion_date) : null,
      call_data_status: state ? state.data_status : 'incomplete',
      call_announcement_title: state ? state.announcement_title : null,
    });
  });
}

/* fetchStockHistory 已迁入 server/repositories/convertibleBondListServiceRepository.js */

/* fetchCoupons 已迁入 server/repositories/convertibleBondListServiceRepository.js */

function profileClause(row, key) {
  return String((row.profile_payload && row.profile_payload[key]) || '');
}

function buildFutureDatesCache(rows) {
  const cache = new Map();
  for (const row of rows || []) {
    const td = dateText(row && row.trade_date);
    if (!td || cache.has(td)) continue;
    cache.set(td, futureTradeCalendar(buildWeekdayCalendar(td), td, 800));
  }
  return cache;
}

function calculateRow(row, stockRows, coupons, precomputedFutureDates = null) {
  const tradeDate = dateText(row.trade_date);
  const bondPrice = numberOrNull(row.close);
  const conversionValue = numberOrNull(row.conversion_value);
  const bondValue = numberOrNull(row.bond_value);
  const conversionPremium = conversionValue > 0 && bondPrice != null
    ? bondPrice / conversionValue - 1 : numberOrNull(row.conversion_premium_pct) == null
      ? null : numberOrNull(row.conversion_premium_pct) / 100;
  const bondFloorPremium = bondValue > 0 && bondPrice != null ? bondPrice / bondValue - 1 : null;
  const maturityDate = dateText(row.maturity_date);
  const asOfDate = tradeDate ? new Date(`${tradeDate}T00:00:00+08:00`) : new Date();
  const years = maturityDate && tradeDate ? remainingYears(maturityDate, asOfDate) : null;
  const stockHistory = stockRows.get(String(row.stock_instrument_id)) || [];
  const volatility = annualizedVolatility(stockHistory);
  const stockPrice = numberOrNull(row.stock_close);
  const stockDividendRaw = numberOrNull(row.stock_dividend_yield);
  // market.daily_valuations.dividend_yield_ttm 入库时已归一为小数（如 0.05 表示 5%），禁止再次 / 100
  const stockDividend = stockDividendRaw == null ? null : stockDividendRaw;
  const riskFreeRate = finite(process.env.CB_RISK_FREE_RATE) == null ? 0.015 : finite(process.env.CB_RISK_FREE_RATE);
  const optionValue = blackScholesConvertible(stockPrice, numberOrNull(row.current_conv_price), years, volatility, riskFreeRate, stockDividend);
  const theoreticalValue = bondValue != null && optionValue != null ? bondValue + optionValue : null;
  // 强赎触发价由统一强赎状态视图提供；列表计算只复制，不重新解析条款或相乘。
  const callTrigger = numberOrNull(row.call_trigger_price);
  const marketCap = numberOrNull(row.stock_market_cap);
  const remainSize = numberOrNull(row.remain_size);
  const financial = row.financial_data || {};
  const assets = numberOrNull(financial.total_assets);
  const liabilities = numberOrNull(financial.total_liability);
  const financialRatio = assets > 0 && liabilities != null ? liabilities / assets : null;
  const fundRatio = numberOrNull(row.fund_ratio) != null ? numberOrNull(row.fund_ratio)
    : remainSize > 0 && numberOrNull(row.fund_quantity) != null ? numberOrNull(row.fund_quantity) * 1000000 / remainSize : null;
  const rawAmount = row.raw_payload && numberOrNull(row.raw_payload.amount);
  const turnover = rawAmount != null && remainSize > 0 && bondPrice > 0 ? rawAmount * 10000 * 100 / bondPrice / remainSize : null;

  const putClause = row.put_term_clause || profileClause(row, 'put_clause');
  const putStartDate = earliestPutDate(maturityDate, putClause);
  const putRatio = numberOrNull(row.put_trigger_ratio) == null ? parseTriggerRatio(putClause) : numberOrNull(row.put_trigger_ratio);
  const putTerm = putRatio == null ? null : {
    ratio: putRatio,
    observation_days: Number(row.put_observation_days) || 30,
    required_days: Number(row.put_required_days) || Number(row.put_observation_days) || 30,
    comparison: 'lt',
  };
  const baseFutureDates = Array.isArray(precomputedFutureDates)
    ? precomputedFutureDates
    : futureTradeCalendar(buildWeekdayCalendar(tradeDate), tradeDate, 800);
  const futureDates = baseFutureDates.filter(value => !maturityDate || value <= maturityDate);
  const putTimeline = putTerm && putStartDate
    ? estimatePutTimeline(stockHistory, putTerm, numberOrNull(row.current_conv_price), putStartDate, futureDates, stockPrice, tradeDate)
    : null;
  const putTriggerDate = putTimeline && putTimeline.trigger_date ? safeDate(putTimeline.trigger_date) : null;
  const putPaymentDate = putTimeline && putTimeline.payment_date ? safeDate(putTimeline.payment_date) : null;
  const couponRows = coupons || [];
  const profile = {
    value_date: dateText(row.value_date), maturity_date: maturityDate,
    rate_clause: String(row.rate_clause || ''), coupon_rate: numberOrNull(row.coupon_rate),
    put_clause: putClause, maturity_call_price: row.maturity_call_price,
  };
  const maturityFinal = parseMoney(row.maturity_call_price, 100 + (numberOrNull(row.coupon_rate) || 0));
  const maturityFlows = cashflowsToDate(profile, couponRows, maturityDate, false, maturityFinal, tradeDate);
  const maturityYield = yieldToMaturity(bondPrice, maturityFlows);
  const putFinal = putTriggerDate ? accruedPutPrice(profile, couponRows, putTriggerDate) : null;
  const putYears = putPaymentDate ? remainingYears(putPaymentDate, asOfDate) : null;
  const putYieldPreTax = putFinal != null && putYears > 0 ? annualizedRedemptionYield(bondPrice, putFinal, putYears) : null;
  const putYieldAfterTax = putFinal != null && putYears > 0 ? annualizedRedemptionYield(bondPrice, putFinal, putYears, 0.2) : null;
  const bondMarketCapRatio = remainSize != null && marketCap > 0 ? remainSize / marketCap : null;
  const stockQuoteDate = safeDate(row.stock_trade_date);
  const missing = [];
  const addMissing = (name, value, applicable = true) => { if (applicable && value == null) missing.push(name); };
  addMissing('bond_price', bondPrice);
  addMissing('conversion_value', conversionValue);
  addMissing('bond_value', bondValue);
  addMissing('stock_price', stockPrice);
  if (stockQuoteDate && tradeDate && stockQuoteDate < tradeDate) missing.push('stock_price_stale');
  addMissing('stock_volatility', volatility, stockHistory.length >= 30);
  addMissing('theoretical_option_value', optionValue, stockPrice > 0 && numberOrNull(row.current_conv_price) > 0 && years > 0 && volatility != null);
  addMissing('theoretical_value', theoreticalValue, bondValue != null && optionValue != null);
  addMissing('call_trigger_price', callTrigger, row.call_required_days != null);
  addMissing('bond_market_cap_ratio', bondMarketCapRatio, remainSize != null && marketCap > 0);
  addMissing('asset_liability_ratio', financialRatio);
  addMissing('fund_holding_ratio', fundRatio);
  addMissing('turnover_rate', turnover);
  addMissing('maturity_yield_pre_tax', maturityYield, maturityDate != null && profile.value_date != null && bondPrice > 0);
  // 回售触发日、回售到账日及回售收益已不在列表展示，不参与当前列表完整性判定。
  const diagnostics = {
    missing,
    stock_history_count: stockHistory.length,
    stock_quote_date: stockQuoteDate,
    formula: 'Black-Scholes + existing convertible-bond cashflow helpers',
  };
  const input = {
    trade_date: tradeDate, instrument_id: row.instrument_id, bondPrice, conversionValue, bondValue,
    stockPrice, currentConvPrice: numberOrNull(row.current_conv_price), volatility, marketCap,
    stockQuoteDate, financialPeriod: row.financial_period_end,
    fundReportDate: row.fund_report_date,
  };
  return {
    trade_date: tradeDate, instrument_id: row.instrument_id, formula_version: FORMULA_VERSION,
    theoretical_option_value: optionValue,
    theoretical_value: theoreticalValue,
    theoretical_deviation_pct: bondPrice > 0 && theoreticalValue > 0 ? (bondPrice - theoreticalValue) / bondPrice : null,
    stock_volatility: volatility,
    call_trigger_price: callTrigger,
    bond_market_cap_ratio: bondMarketCapRatio,
    asset_liability_ratio: financialRatio,
    fund_holding_ratio: fundRatio,
    turnover_rate: turnover,
    maturity_yield_pre_tax: maturityYield,
    earliest_put_trigger_date: putStartDate,
    earliest_put_remaining_years: putStartDate ? remainingYears(putStartDate, asOfDate) : null,
    expected_put_payment_date: putPaymentDate,
    put_yield_pre_tax: putYieldPreTax,
    put_yield_after_tax: putYieldAfterTax,
    double_low: bondPrice != null && conversionPremium != null ? bondPrice + conversionPremium * 100 : null,
    financial_period_end: safeDate(row.financial_period_end),
    fund_report_date: safeDate(row.fund_report_date),
    input_hash: hashInput(input),
    data_status: missing.length ? 'partial' : 'complete',
    diagnostics,
  };
}

// 生命周期（到期日/转股截止日/退市日）全空、被列表排除的债券，登记为可追溯的数据质量问题。
// 反馈 #17：页面按名称隐藏不算修复，必须留下原因和证据，主档补齐后自动回到列表。
async function recordLifecycleIssues(tradeDate) {
  try {
    const rows = await repository.fetchLifecycleUndetermined(tradeDate);
    for (const row of rows) {
      await recordQualityIssue({
        instrumentId: row.instrument_id,
        datasetCode: 'cb_basic',
        fieldCode: 'lifecycle',
        issueType: 'lifecycle_missing',
        severity: 'warning',
        details: {
          tradeDate,
          bondCode: row.bond_code,
          bondName: row.bond_name,
          close: numberOrNull(row.close),
          volume: numberOrNull(row.vol),
          amount: numberOrNull(row.amount),
          reason: '到期日、转股截止日、退市日均为空，无法判定目标日是否仍在市，已从上市可转债列表排除',
        },
      });
    }
  } catch (_) {
    // 质量登记失败不得影响列表主流程
  }
}

async function buildDailyMetrics({ tradeDate = null, reason = 'scheduled' } = {}) {
  const date = tradeDate || await latestTradeDate();
  if (!date) throw new Error('暂无可转债行情分区，无法生成列表指标');
  const universe = await attachCallStates(await fetchUniverseRows(date));
  if (!universe.length) throw new Error(`交易日 ${date} 没有可转债列表样本`);
  const [stocks, couponMap, histMinMap] = await Promise.all([
    fetchStockHistory([...new Set(universe.map(row => row.stock_instrument_id).filter(Boolean))], date),
    fetchCoupons(universe.map(row => row.instrument_id)),
    repository.fetchBondHistoricalMinClose(universe.map(row => row.instrument_id), date),
  ]);
  const futureDatesByTradeDate = buildFutureDatesCache(universe);
  const metrics = universe.map(row => {
    const precomputed = futureDatesByTradeDate.get(dateText(row.trade_date)) || null;
    const m = calculateRow(row, stocks, couponMap.get(String(row.instrument_id)) || [], precomputed);
    const hist = histMinMap.get(String(row.instrument_id));
    m.diagnostics = {
      ...(m.diagnostics || {}),
      prev_min_close: hist && hist.prev_min_close != null ? Number(hist.prev_min_close) : null,
      history_days: hist ? Number(hist.history_days || 0) : 0,
    };
    return m;
  });
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    for (const metric of metrics) {
      await repository.insert_analytics_convertible_bond_list_metrics_daily([metric.trade_date, metric.instrument_id, metric.formula_version, metric.theoretical_option_value,
        metric.theoretical_value, metric.theoretical_deviation_pct, metric.stock_volatility, metric.call_trigger_price,
        metric.bond_market_cap_ratio, metric.asset_liability_ratio, metric.fund_holding_ratio, metric.turnover_rate,
        metric.maturity_yield_pre_tax, metric.earliest_put_trigger_date, metric.earliest_put_remaining_years,
        metric.expected_put_payment_date, metric.put_yield_pre_tax, metric.put_yield_after_tax, metric.double_low,
        metric.financial_period_end, metric.fund_report_date, metric.input_hash, metric.data_status, JSON.stringify(metric.diagnostics)], client);
    }
    await datasetRevisionRepository.bumpRevision(DATASET_REVISION_KEYS.BOND_LIST_DAILY, { dataAsOf: date }, client).catch(() => {});
    await txControl.commit(client);
  } catch (error) {
    await txControl.rollback(client);
    throw error;
  } finally {
    client.release();
  }
  await publishDatasetInvalidation([DATASET_REVISION_KEYS.BOND_LIST_DAILY], { dataAsOf: date }).catch(() => {});
  await recordLifecycleIssues(date);
  return { trade_date: date, count: metrics.length, reason, complete: metrics.filter(row => row.data_status === 'complete').length };
}

async function resolveHistoricalMinMap(universe, metrics, date) {
  const histMinMap = new Map();
  const missingHistIds = [];
  for (const row of universe) {
    const key = String(row.instrument_id);
    const m = metrics.get(key);
    const d = m && m.diagnostics && typeof m.diagnostics === 'object' ? m.diagnostics : null;
    // F-10: 当日已发布快照直接提供前低；无派生快照时实时走覆盖索引回查，不用进程缓存遮蔽历史补数。
    if (d && d.prev_min_close !== undefined && d.history_days !== undefined) {
      histMinMap.set(key, { prev_min_close: d.prev_min_close, history_days: d.history_days });
    } else {
      missingHistIds.push(row.instrument_id);
    }
  }
  if (missingHistIds.length) {
    const fetched = await repository.fetchBondHistoricalMinClose(missingHistIds, date);
    for (const id of missingHistIds) {
      const key = String(id);
      histMinMap.set(key, fetched.get(key) || { prev_min_close: null, history_days: 0 });
    }
  }
  return histMinMap;
}

async function readBondListDailyVersion(date) {
  try {
    const vector = await datasetRevisionRepository.readVersionVector({
      revisionKeys: [DATASET_REVISION_KEYS.BOND_LIST_DAILY],
      partitionSpecs: [
        { datasetCode: 'bond_daily', scopeKey: 'CN' },
        { datasetCode: 'bond_safety_snapshot', scopeKey: 'CN' },
        { datasetCode: 'bond_redemption_events', scopeKey: 'CN' },
        { datasetCode: 'bond_valuation', scopeKey: 'CN' },
      ],
    });
    const rev = vector.revisions[DATASET_REVISION_KEYS.BOND_LIST_DAILY]?.revision || 0;
    const parts = Object.entries(vector.partitions)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v.revision}:${v.status}:${v.dataAsOf}:${v.isStale ? 1 : 0}`)
      .join(';');
    const rfr = String(process.env.CB_RISK_FREE_RATE || '');
    return `d:${date}|f:${FORMULA_VERSION}|rf:${rfr}|r:${rev}|p:${parts}`;
  } catch (_) {
    // PG 无法证明修订版本时禁用缓存，禁止返回虚假复用或假 304
    return null;
  }
}

function buildQuoteSnapshotFingerprint(intradayRows) {
  const hash = crypto.createHash('sha1');
  let liveCount = 0;
  for (const item of intradayRows) {
    if (!item.live) continue;
    liveCount += 1;
    hash.update([
      item.row.instrument_id,
      item.row.close ?? '',
      item.row.stock_close ?? '',
      item.bondQuote ? `${item.bondQuote.quote_time || ''}:${item.bondQuote.change ?? ''}` : '',
      item.stockQuote ? `${item.stockQuote.quote_time || ''}:${item.stockQuote.change ?? ''}` : '',
    ].join('|'));
    hash.update('\n');
  }
  return `${liveCount}:${hash.digest('hex')}`;
}

function buildPublicTableRows({ universe, metrics, safetyRatings, histMinMap, intradayRows, stockHistory, couponMap, futureDatesByTradeDate, date }) {
  const intradayById = new Map(intradayRows.map(item => [String(item.row.instrument_id), item]));
  return universe.map(row => {
    const live = intradayById.get(String(row.instrument_id));
    const sourceRow = live && live.live ? live.row : row;
    const calculated = live && live.live
      ? calculateRow(
        sourceRow,
        stockHistory,
        couponMap.get(String(row.instrument_id)) || [],
        futureDatesByTradeDate.get(dateText(sourceRow.trade_date)) || null
      )
      : null;
    const metric = calculated || metrics.get(String(row.instrument_id)) || {};
    const rawDiagnostics = metric.diagnostics && typeof metric.diagnostics === 'object' ? metric.diagnostics : {};
    const maturityYieldFallback = metric.maturity_yield_pre_tax == null && sourceRow.close != null && row.value_date && row.maturity_date
      ? yieldToMaturity(sourceRow.close, cashflowsToDate({
        value_date: dateText(row.value_date), maturity_date: dateText(row.maturity_date),
        rate_clause: String(row.rate_clause || ''), coupon_rate: numberOrNull(row.coupon_rate),
      }, [], dateText(row.maturity_date), false,
      parseMoney(row.maturity_call_price, 100 + (numberOrNull(row.coupon_rate) || 0)), date))
      : null;
    const maturityYield = metric.maturity_yield_pre_tax == null ? maturityYieldFallback : Number(metric.maturity_yield_pre_tax);
    const missing = Array.isArray(rawDiagnostics.missing)
      ? rawDiagnostics.missing.filter(name => !LIST_IGNORED_MISSING_FIELDS.has(name) &&
        !(name === 'maturity_yield_pre_tax' && maturityYield != null)) : [];
    const dataStatus = metric.data_status === 'not_calculated' ? 'not_calculated' : missing.length ? 'partial' : 'complete';
    const diagnostics = { ...rawDiagnostics, missing };
    const bondCode = normalizeBondCode(row.canonical_code) || row.canonical_code;
    const liveStockChange = live && live.stockQuote ? numberOrNull(todayChangeOf(live.stockQuote)) : null;
    const liveBondChange = live && live.bondQuote ? numberOrNull(todayChangeOf(live.bondQuote)) : null;
    const stockChange = liveStockChange != null
      ? liveStockChange / 100
      : numberOrNull(sourceRow.stock_close) != null && numberOrNull(sourceRow.stock_prev_close) > 0
        ? numberOrNull(sourceRow.stock_close) / numberOrNull(sourceRow.stock_prev_close) - 1 : null;
    const rawPct = sourceRow.raw_payload && numberOrNull(sourceRow.raw_payload.pct_chg);
    const conversionPremium = numberOrNull(sourceRow.conversion_value) > 0 && numberOrNull(sourceRow.close) != null
      ? numberOrNull(sourceRow.close) / numberOrNull(sourceRow.conversion_value) - 1
      : numberOrNull(sourceRow.conversion_premium_pct) == null ? null : numberOrNull(sourceRow.conversion_premium_pct) / 100;
    const bondPrice = numberOrNull(sourceRow.close);
    const hist = histMinMap.get(String(row.instrument_id));
    const prevMinClose = hist && hist.prev_min_close != null ? Number(hist.prev_min_close) : null;
    const historyDays = hist ? Number(hist.history_days || 0) : 0;
    const hasSufficientHistory = historyDays >= 20 && prevMinClose != null && prevMinClose > 0;
    const isHistoricalLow = Boolean(hasSufficientHistory && bondPrice != null && bondPrice > 0 && bondPrice < prevMinClose);
    const historicalLowStatus = hasSufficientHistory ? (isHistoricalLow ? 'hit' : 'not_hit') : 'insufficient_history';
    const searchText = [row.canonical_code, row.bond_short_name, row.instrument_name, row.stock_name, row.stock_code]
      .map(value => String(value || '').toLowerCase())
      .join('\u0001');
    return {
      _searchText: searchText,
      _hasDailyPrice: numberOrNull(row.close) != null,
      row: {
        market_quote: live?.bondQuote || null,
        stock_market_quote: live?.stockQuote || null,
        instrument_id: row.instrument_id, bond_code: bondCode && bondCode.split('.')[0], ts_code: bondCode,
        bond_name: row.bond_short_name || row.instrument_name || bondCode,
        price: numberOrNull(sourceRow.close), change_pct: liveBondChange != null
          ? liveBondChange / 100 : rawPct == null ? null : rawPct / 100,
        stock_name: row.stock_name || row.stk_short_name || '', stock_code: row.stock_code || '',
        stock_price: numberOrNull(sourceRow.stock_close), stock_change_pct: stockChange, stock_pb: numberOrNull(row.stock_pb),
        convert_price: numberOrNull(row.current_conv_price), conversion_value: numberOrNull(sourceRow.conversion_value),
        conversion_premium: conversionPremium, bond_value: numberOrNull(row.bond_value),
        bond_floor_premium: numberOrNull(row.bond_value) > 0 && numberOrNull(sourceRow.close) != null ? numberOrNull(sourceRow.close) / numberOrNull(row.bond_value) - 1 : null,
        rating: normalizeBondRating(row.newest_rating || row.issue_rating) || null,
        safety: safetyRatings.get(bondCode) || safetyRatings.get(bondCode && bondCode.split('.')[0]) || '未评级',
        option_value: metric.theoretical_option_value == null ? null : Number(metric.theoretical_option_value),
        theoretical_value: metric.theoretical_value == null ? null : Number(metric.theoretical_value),
        theoretical_deviation: metric.theoretical_deviation_pct == null ? null : Number(metric.theoretical_deviation_pct),
        stock_volatility: metric.stock_volatility == null ? null : Number(metric.stock_volatility),
        call_trigger_price: row.call_trigger_price == null ? null : Number(row.call_trigger_price),
        call_status: row.call_business_status || 'incomplete',
        call_official_status: row.call_official_status || null,
        call_last_trade_date: row.call_last_trade_date || null,
        call_last_conversion_date: row.call_last_conversion_date || null,
        call_matched_days: row.call_matched_days == null ? null : Number(row.call_matched_days),
        call_required_days: row.call_required_days == null ? null : Number(row.call_required_days),
        call_remaining_days: row.call_remaining_days == null ? null : Number(row.call_remaining_days),
        call_data_status: row.call_data_status || 'incomplete',
        call_announcement_title: row.call_announcement_title || null,
        bond_market_cap_ratio: metric.bond_market_cap_ratio == null ? null : Number(metric.bond_market_cap_ratio),
        asset_liability_ratio: metric.asset_liability_ratio == null ? null : Number(metric.asset_liability_ratio),
        fund_holding_ratio: metric.fund_holding_ratio == null ? null : Number(metric.fund_holding_ratio),
        maturity_date: dateText(row.maturity_date), remaining_years: row.maturity_date ? remainingYears(row.maturity_date, new Date(`${date}T00:00:00+08:00`)) : null,
        remain_size: row.remain_size == null ? null : Number(row.remain_size) / 100000000,
        amount: row.raw_payload && numberOrNull(row.raw_payload.amount),
        turnover_rate: metric.turnover_rate == null ? null : Number(metric.turnover_rate),
        maturity_yield_pre_tax: maturityYield,
        earliest_put_trigger_date: dateText(metric.earliest_put_trigger_date),
        earliest_put_remaining_years: metric.earliest_put_remaining_years == null ? null : Number(metric.earliest_put_remaining_years),
        expected_put_payment_date: dateText(metric.expected_put_payment_date),
        put_yield_pre_tax: metric.put_yield_pre_tax == null ? null : Number(metric.put_yield_pre_tax),
        put_yield_after_tax: metric.put_yield_after_tax == null ? null : Number(metric.put_yield_after_tax),
        double_low: metric.double_low == null ? null : Number(metric.double_low),
        financial_period_end: dateText(metric.financial_period_end), fund_report_date: dateText(metric.fund_report_date),
        prev_min_close: prevMinClose,
        history_days: historyDays,
        is_historical_low: isHistoricalLow,
        historical_low_status: historicalLowStatus,
        data_status: dataStatus, diagnostics,
      },
    };
  });
}

async function loadDailyBase(date, includeIntradayDeps, versionTag) {
  const buildBase = async () => {
    const [{ rows: metricRows }, safetyRatings, universe] = await Promise.all([
      repository.select_analytics_convertible_bond_list_metrics_daily_1([date, FORMULA_VERSION]),
      latestSafetyRatings(),
      fetchUniverseRows(date).then(attachCallStates),
    ]);
    if (!universe.length) {
      return {
        universe: [],
        metrics: new Map(),
        safetyRatings,
        histMinMap: new Map(),
        stockHistory: new Map(),
        couponMap: new Map(),
        futureDatesByTradeDate: new Map(),
        latestCalculatedAt: null,
      };
    }
    const metrics = new Map(metricRows.map(row => [String(row.instrument_id), row]));
    const histMinMap = await resolveHistoricalMinMap(universe, metrics, date);
    let stockHistory = new Map();
    let couponMap = new Map();
    let futureDatesByTradeDate = new Map();
    if (includeIntradayDeps) {
      const stockIds = [...new Set(universe.map(row => row.stock_instrument_id).filter(Boolean))];
      const bondIds = universe.map(row => row.instrument_id);
      [stockHistory, couponMap] = await Promise.all([
        fetchStockHistory(stockIds, universe[0].trade_date),
        fetchCoupons(bondIds),
      ]);
      futureDatesByTradeDate = buildFutureDatesCache(universe);
    }
    const latestCalculatedAt = metricRows.reduce(
      (maxDate, row) => row.calculated_at && (!maxDate || row.calculated_at > maxDate) ? row.calculated_at : maxDate,
      null,
    );
    return {
      universe,
      metrics,
      safetyRatings,
      histMinMap,
      stockHistory,
      couponMap,
      futureDatesByTradeDate,
      latestCalculatedAt,
    };
  };

  if (!versionTag) {
    return { value: await buildBase(), versionTag: null, cacheHit: false, versionDrifted: true };
  }
  return publicReadCache.getOrBuild({
    namespace: BOND_LIST_DAILY_NS,
    key: `${date}|${includeIntradayDeps ? 'intraday' : 'hist'}`,
    versionTag,
    // F-05：读后版本不可读时直接返回 null 触发 versionUnverified，绝不沿用旧 versionTag 伪装一致
    readVersion: () => readBondListDailyVersion(date),
    build: buildBase,
  });
}

function resetBondListCacheForTest() {
  publicReadCache.invalidateNamespace(BOND_LIST_DAILY_NS);
  publicReadCache.invalidateNamespace(BOND_LIST_TABLE_NS);
}

async function getBondList({ tradeDate = null, query = '', limit = 500, refreshQuotes = false, autoRefresh = false, now: nowInput = null } = {}) {
  const [readablePartition, publishedDate] = await requestTiming.measure('bondListVersion', () => Promise.all([
    tradeDate ? null : getLatestReadablePartition('bond_daily', 'CN'),
    tradeDate ? null : latestPublishedTradeDate(),
  ]));
  const requestedDate = tradeDate || (readablePartition && safeDate(readablePartition.partition_key)) || await latestTradeDate();
  const stale = !tradeDate && (!publishedDate || (requestedDate && publishedDate < requestedDate));
  // 页面允许读取 partial_published；完整计算快照是否滞后单独由 stale 标记表达。
  const date = requestedDate;
  if (!date) return { trade_date: null, updated_at: null, count: 0, data: [] };

  const dailyVersion = await requestTiming.measure('bondListVersion', () => readBondListDailyVersion(date));
  const dailyRes = await requestTiming.measure(
    'bondListDailyBase',
    () => loadDailyBase(date, !tradeDate, dailyVersion),
  );
  const dailyBase = dailyRes.value;
  const verifiedDailyVersion = (!dailyRes.versionDrifted && dailyRes.versionTag) ? dailyRes.versionTag : null;
  const { universe, metrics, safetyRatings, histMinMap, stockHistory, couponMap, futureDatesByTradeDate, latestCalculatedAt } = dailyBase;
  if (!universe.length) {
    return { trade_date: date, partition_status: readablePartition && readablePartition.status || null, updated_at: null, count: 0, data: [] };
  }

  const now = nowInput ? new Date(nowInput) : new Date();
  const shouldRefreshQuotes = refreshQuotes && !tradeDate;
  const intraday = await requestTiming.measure('bondListQuotes', async () => {
    if (tradeDate) return { rows: [], liveCount: 0, error: null };
    const codes = universe.flatMap(row => [row.canonical_code, row.stock_code]).filter(Boolean);
    const quotes = await readBondQuoteSnapshot(codes, { refresh: shouldRefreshQuotes, auto: autoRefresh, now });
    const liveRows = universe.map(row => withIntradayQuotes(row, quotes, now));
    const liveCount = liveRows.filter(item => item.live).length;
    return { rows: liveRows, liveCount, error: quotes.error || null };
  });

  // 同一日频版本 + 同一实时报价内容指纹共享全量公共行集（单飞合并，热命中 0 重复计算）
  const quoteFingerprint = tradeDate ? 'hist' : buildQuoteSnapshotFingerprint(intraday.rows);
  const { value: fullTableRows } = await requestTiming.measure('bondListTableBuild', async () => {
    const buildRows = () => buildPublicTableRows({
      universe, metrics, safetyRatings, histMinMap,
      intradayRows: intraday.rows,
      stockHistory, couponMap, futureDatesByTradeDate, date,
    });
    if (!verifiedDailyVersion) {
      return { value: buildRows() };
    }
    return publicReadCache.getOrBuild({
      namespace: BOND_LIST_TABLE_NS,
      key: `${date}|${verifiedDailyVersion}|${quoteFingerprint}`,
      versionTag: `${verifiedDailyVersion}|${quoteFingerprint}`,
      bypassCache: false,
      build: async () => buildRows(),
    });
  });

  let cnMarketState = null;
  if (!tradeDate) {
    try {
      const { getMarketState, shanghaiDateTime } = require('./marketState');
      const { businessDate, time } = shanghaiDateTime(now);
      cnMarketState = await getMarketState({ market: 'CN', businessDate, time });
    } catch (_) { cnMarketState = null; }
  }

  const q = String(query || '').trim().toLowerCase();
  const max = Math.max(1, Math.min(1000, Number(limit) || 500));

  const { data, freshnessCounts, bondQuoteCount, quoteTimes, latestQuoteMs } = await requestTiming.measure('bondListFreshness', async () => {
    const counts = { realtime: 0, lunch_last: 0, close: 0, delayed: 0, daily: 0, missing: 0 };
    let bqCount = 0;
    const qMsList = [];
    const matched = [];
    for (let i = 0; i < fullTableRows.length; i += 1) {
      const entry = fullTableRows[i];
      const bondQuote = entry.row.market_quote;
      if (bondQuote) {
        bqCount += 1;
        const ms = Date.parse(bondQuote.quote_time);
        if (Number.isFinite(ms) && ms <= now.getTime() + 60 * 1000) qMsList.push(ms);
      }
      const freshnessInfo = classifyBondQuoteFreshness(bondQuote || null, {
        now,
        marketState: cnMarketState,
        hasDailyPrice: entry._hasDailyPrice,
      });
      if (!tradeDate) {
        counts[freshnessInfo.freshness] = (counts[freshnessInfo.freshness] || 0) + 1;
      }
      if (matched.length < max && (!q || entry._searchText.includes(q))) {
        matched.push({
          ...entry.row,
          quote_freshness: freshnessInfo.freshness,
          quote_age_seconds: freshnessInfo.ageSeconds,
        });
      }
    }
    qMsList.sort((a, b) => a - b);
    return {
      data: matched,
      freshnessCounts: counts,
      bondQuoteCount: bqCount,
      quoteTimes: qMsList.map(ms => new Date(ms).toISOString()),
      latestQuoteMs: qMsList.length ? qMsList[qMsList.length - 1] : null,
    };
  });

  const totalCount = universe.length;
  const realtimeCount = freshnessCounts.realtime;
  const lunchLastCount = freshnessCounts.lunch_last;
  const closeCount = freshnessCounts.close;
  const delayedCount = freshnessCounts.delayed;
  const missingOrDailyCount = freshnessCounts.daily + freshnessCounts.missing;
  const validNowCount = realtimeCount + lunchLastCount + closeCount;
  const latest = bondQuoteCount ? now.toISOString() : latestCalculatedAt;
  const shouldAutoRefresh = !tradeDate && !shouldRefreshQuotes && shouldAutoRefreshBondQuotes({
    marketState: cnMarketState,
    now,
    totalCount,
    realtimeCount,
    lunchLastCount,
    closeCount,
    delayedCount,
    missingOrDailyCount,
    latestQuoteMs,
  });
  let quoteStatus = 'daily';
  if (intraday.error) quoteStatus = 'partial';
  else if (bondQuoteCount > 0) {
    if (delayedCount > 0 && validNowCount === 0 && missingOrDailyCount === 0) quoteStatus = 'delayed';
    else if (delayedCount > 0 || missingOrDailyCount > 0) quoteStatus = 'partial';
    else if (closeCount === totalCount || lunchLastCount === totalCount) quoteStatus = 'close';
    else quoteStatus = 'fresh';
  }
  return {
    trade_date: date, requested_trade_date: requestedDate, stale,
    partition_status: readablePartition && readablePartition.status || null,
    partition_diagnostics: readablePartition && readablePartition.diagnostics || {},
    updated_at: latest,
    count: data.length, total: totalCount, data, formula_version: FORMULA_VERSION,
    quote_source: bondQuoteCount ? 'tencent' : null,
    quote_status: quoteStatus,
    quote_count: bondQuoteCount,
    bond_quote_count: bondQuoteCount,
    quote_realtime_count: realtimeCount,
    quote_lunch_last_count: lunchLastCount,
    quote_close_count: closeCount,
    quote_delayed_count: delayedCount,
    quote_daily_count: freshnessCounts.daily,
    quote_missing_count: freshnessCounts.missing,
    quote_time: quoteTimes.length ? quoteTimes[quoteTimes.length - 1] : null,
    quote_min_time: quoteTimes.length ? quoteTimes[0] : null,
    should_auto_refresh: shouldAutoRefresh,
  };
}

module.exports = { FORMULA_VERSION, BOND_QUOTE_MAX_AGE_MS, BOND_QUOTE_FRESH_COVERAGE_MIN_RATIO, classifyBondQuoteFreshness, shouldAutoRefreshBondQuotes, latestTradeDate, latestPublishedTradeDate, latestReadableTradeDate, fetchUniverseRows, calculateRow, buildDailyMetrics, getBondList, resetBondListCacheForTest };

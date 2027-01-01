// ========== 每日净值/总资产快照（收盘后自动生成 nav_history） ==========
// 背景：收盘任务只把各持仓收盘价写进 daily_prices，没有再往前一步把
//   「收盘价 → 总资产/净值」算出来写进 nav_history，导致没打开网页那天
//   总资产与投资收益都断档。本任务补上这一步。
// 原则（与 replayNav 一致）：
//   - 只「填补缺失」的交易日，已有的 nav 记录一律不覆盖（用作续链锚点）。
//   - 不在用户首条净值记录之前凭空捏造历史（无净值时才从首个可估值日以 1.0 起链）。
//   - 某交易日有持仓却缺收盘价 → 跳过那天，不近似。
const { pool, loadAccountData, upsertNav, tryClaimJob, releaseJob, startJobRun, finishJobRun } = require('../db');
const { getMarketState, isCnTradingDate, prefetchMarketFacts } = require('../services/marketState');
const { investedAt, chainNav, cashAt, isExternalTransfer } = require('../../public/shared/nav-math.js');
const CoreDate = require('../../public/shared/core-date.js');
const classifyCode = require('../../public/js/code-classify');
const repository = require('../repositories/navSnapshotRepository.js');
const { selectHistoricalClosePrice, expectedCloseDateFor, resolveSuspendedReference, loadSwapReferenceCandidates, resolveSwapReference } = require('../services/effectivePrice');

// 逆回购利率只有这些失败原因属于"上游尚未发布/缺行"，可以进就绪等待；
// 超时、5xx、限流、权限等必须走失败计数与退避，不能被当成"还没发布"。
const RATE_PUBLICATION_WAIT_CODES = new Set([
  'EMPTY_DATA', 'DATASET_INCOMPLETE', 'NOT_PUBLISHED', 'PENDING_PUBLICATION',
]);

// 净值任务自己负责发布的数据集。`repo_daily_rates` 由 repoDailyRates 在采集或补发时
// 一次性写入，不能出现在这里——否则每次运行都会重写同一天分区。
const NAV_PUBLISH_DATASETS = Object.freeze(['nav_snapshot']);

// 只有"上游尚未发布/缺行"才是就绪等待；返回 true 表示可以进 waiting_readiness。
// 抽成纯函数便于离线回归：一次 TIMEOUT 不能被当成"还没发布"。
// 落库/发布异常会带 errorCode 返回（如分区写入失败），同样不算未发布；
// 没有任何失败证据时，必须明确"缺目标日数据"（remainingCount>0）才成立。
function isRatePublicationWait(repoRates, failedAccounts) {
  if (!repoRates || repoRates.ok !== false) return false;
  if (Array.isArray(failedAccounts) && failedAccounts.length) return false;
  const errorCode = repoRates.errorCode ? String(repoRates.errorCode).toUpperCase() : null;
  if (errorCode && !RATE_PUBLICATION_WAIT_CODES.has(errorCode)) return false;
  const failures = Array.isArray(repoRates.failures) ? repoRates.failures : [];
  if (!failures.length) return Number(repoRates.remainingCount || 0) > 0;
  return failures.every(item => RATE_PUBLICATION_WAIT_CODES.has(String((item && item.code) || 'DATASET_INCOMPLETE').toUpperCase()));
}

// 东八区日期 YYYY-MM-DD
function cnDate(d) {
  const businessDate = CoreDate.normalizeBusinessDate(d);
  if (businessDate) return businessDate;
  const date = CoreDate.dateInZone(d, 'Asia/Shanghai');
  if (!date) throw new TypeError('净值日期必须是有效业务日期或明确时区的时刻');
  return date;
}

function buildFxByDate(rows) {
  return new Map((rows || []).map(row => {
    const date = CoreDate.normalizeBusinessDate(row.rate_date);
    if (!date) throw new TypeError('汇率 rate_date 必须是 YYYY-MM-DD 文本');
    return [date, Number(row.rate)];
  }));
}

function dateText(value) {
  return value instanceof Date ? cnDate(value) : String(value || '').slice(0, 10);
}

// 持仓身份键（FIX-02）：桶键必须是「市场 + 代码」，统一实现见 domain/holdingsTimeline。
const HoldingsTimeline = require('../domain/holdingsTimeline');
const { holdingMarket } = HoldingsTimeline;

// 退市债没有后续行情，价格固定为持仓/快照/成交里保留的最后退市价（与净值归因同一口径）。
// 只认明确标记为退市债的证券；普通证券缺行情仍按缺口处理。不抓行情、不猜价格。
function fixedDelistedPrice(data, code, fallbackRow) {
  const { manualDelistedPrice } = require('../services/navAttribution');
  const currentPosition = (data.positions || []).find(position =>
    String(position.code || '') === String(code)
    || classifyCode.normalizeCode(position.code, position.name) === code);
  return manualDelistedPrice(data, code, currentPosition || fallbackRow || { code });
}

// 为单个账户填补缺失交易日的净值快照（幂等：已有记录跳过、只新增缺失日）
async function recordNavSnapshots(username, accountName, hkRateOverride = null, targetDateInput = cnDate(new Date()), fromDate = null) {
  if (fromDate && (CoreDate.normalizeBusinessDate(fromDate) !== fromDate || fromDate > cnDate(targetDateInput))) throw new TypeError('净值补算起始日无效');
  const cashIncome = await require('../services/cashIncome').settleCashIncome(username, accountName, {targetDate:cnDate(targetDateInput)});
  if(cashIncome.status==='partial'&&cashIncome.progress?.processedThrough<cnDate(targetDateInput)) return {
    ok:false,status:'partial',days:0,missingDates:[cnDate(targetDateInput)],missingCodes:['204001.SH'],cashIncome,
    diagnostics:[{date:cnDate(targetDateInput),reason:'cash_income_recalculation_incomplete',pending:cashIncome.pending}],failedDatasets:['nav_snapshot'],error:'现金收益区间尚未完成，保留原净值快照',errorType:'data_quality'};
  const data = await loadAccountData(username, accountName);
  const positionNames = new Map((data.positions || []).map(position => [position.code, position.name || '']));
  const navs = (data.navHistory || []).slice().sort(function (a, b) { return dateText(a.date).localeCompare(dateText(b.date)); });
  const cashBase = Number(data.cashBase) || 0;
  const trades = (data.trades || []).slice().sort(function (a, b) {
    return (a.date + (a.created_at || '')).localeCompare(b.date + (b.created_at || ''));
  });
  const cfs = (data.cashFlows || []).slice().sort(function (a, b) { return a.date.localeCompare(b.date); });

  // 空账户必须由结构化事实和账户现金共同证明，不以零处理天数冒充恢复。
  if (['positions', 'navHistory', 'trades', 'cashFlows', 'positionSnapshots']
    .every(key => Array.isArray(data[key]) && data[key].length === 0) && data.cashBase === 0) {
    const { rows: cashRows } = await repository.select_accounts([username, accountName]);
    if (cashRows.length === 1 && cashRows[0].cash_base === 0) {
      return { ok: true, days: 0, verifiedNoChange: true, usedPriceDates: {}, reason: 'verified_empty_account' };
    }
  }

  // daily_prices → map "code|date" → price；同时收集「有收盘价的交易日」
  const { rows: dpRows } = await repository.select_daily_prices([username, accountName]);
  const dpMap = new Map();
  const priceDates = new Set();
  const pricesByCode = new Map();
  dpRows.forEach(function (r) {
    const d = dateText(r.date);
    const code = classifyCode.normalizeCode(r.code, positionNames.get(r.code)) || r.code;
    const qualified = String(r.quality || 'legacy_unverified') === 'confirmed' || r.is_final === true;
    // 按「市场 + 代码」建索引：港股 00001 与 A 股 000001 同形，只按代码会互相顶替。
    // market 为 UNKNOWN（身份不明）时不能再按代码形状兜底：六位代码也可能是补零后的港股，
    // 猜成 A 股会把另一只证券的价格算进资产；身份键保留 UNKNOWN 即永不等于持仓市场，价格成为缺口。
    const market = require('../services/effectivePrice').priceRowMarket(r);
    const key = market + '|' + code;
    const candidate = { date: d, price: Number(r.price), qualified,
      quality: String(r.quality || 'legacy_unverified'), isFinal: r.is_final === true,
      source: r.source || null, evidence: r.evidence || {} };
    dpMap.set(key + '|' + d, candidate);
    priceDates.add(d);
    if (!pricesByCode.has(key)) pricesByCode.set(key, []);
    pricesByCode.get(key).push(candidate);
  });
  for (const rows of pricesByCode.values()) rows.sort((a, b) => a.date.localeCompare(b.date));
  const targetDate = dateText(targetDateInput);
  const targetCnState = isCnTradingDate(targetDate) ? 'open' : 'closed';
  const targetHkState = (await getMarketState({ market: 'HK', businessDate: targetDate, time: '00:00' })).status;
  const dateSet = new Set(priceDates);
  if (targetCnState === 'open' || targetHkState === 'open') dateSet.add(targetDate);
  if (dateSet.size === 0) return { ok: true, days: 0, verifiedNoChange: true, usedPriceDates: {} };
  const allDates = Array.from(dateSet).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= targetDate).sort();
  await prefetchMarketFacts('HK', [...priceDates, ...allDates]);
  const navByDate = new Map();
  navs.forEach(function (n) { navByDate.set(dateText(n.date), n); });

  // 投入本金 investedAt() 已收口到 public/shared/nav-math.js（前后端共用）
  // 锚点判定与交易重放统一由 domain/holdingsTimeline 承担（与 replayNav、navAttribution 同一份规则）：
  // 券商导入快照作全量底座、人工校准快照按证券覆盖；都没有时，仅在账本自洽时以首笔交易前空仓为起点完整重放。
  function tradeDay(t) { return HoldingsTimeline.tradeDay(t); }
  function latestPositionAnchor(date) { return HoldingsTimeline.resolvePositionAnchor(data, date); }
  function heldQty(date, anchorOverride = undefined) {
    const anchor = anchorOverride === undefined ? latestPositionAnchor(date) : anchorOverride;
    return HoldingsTimeline.holdingsAsOf(data, date, anchor, { positionNames });
  }
  // 现金-as-of 某日（open/adjust 不产生现金）
  function cashAsOf(date) { return cashAt(data, date); }

  const today = targetDate;
  const { rows: fxRows } = await repository.select_market_fx_rates([today]);
  const fxByDate = buildFxByDate(fxRows);
  const sortedFx = [...fxByDate.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const fxRateForDate = (date, hkOpen) => {
    if (hkOpen) return fxByDate.get(date) || null;
    for (let index = sortedFx.length - 1; index >= 0; index--) {
      if (sortedFx[index][0] <= date) return sortedFx[index][1];
    }
    return null;
  };
  let datesToProcess = allDates.filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today; });
  // 不在首条净值记录之前捏造历史：有净值时只填 >= 首条净值日的空档
  if (navs.length > 0) datesToProcess = datesToProcess.filter(function (d) { return d >= dateText(navs[0].date); });
  if (fromDate) datesToProcess = datesToProcess.filter(d => d >= fromDate);
  if (datesToProcess.length === 0) return { ok: true, days: 0, verifiedNoChange: true, usedPriceDates: {} };

  // 锚点：allDates[0] 之前最近的一条 nav（续链基准）
  let prev = null;
  for (const n of navs) {
    if (dateText(n.date) < datesToProcess[0]) prev = { date: dateText(n.date), nav: n.nav, totalAsset: (n.totalAsset != null ? n.totalAsset : 0) };
  }

  let affected = 0;
  const incompleteDates = [];
  const fixedDelistedCodes = new Set();
  let currentPerformance = data.performanceHistory;
  // 精确追踪目标业务日的处置结论：仅当零未闭合缺口且目标日命中可核验的无变更条件
  // （无活跃持仓 / 所持市场全休市 / 目标日无需处理）时返回 verifiedNoChange=true，
  // 防止空仓留旧净值或纯港股休市账户把全站 nav_snapshot 分区误判为 incomplete。
  let targetDateStatus = datesToProcess.includes(targetDate) ? null : 'verified_not_applicable';
  async function saveCanonical(rec) {
    try {
      const saved = await upsertNav(username, accountName, { ...rec, calculationMode: 'system' });
      if (saved?.performanceHistory) currentPerformance = saved.performanceHistory;
      return true;
    }
    catch (error) {
      if (error.code !== 'NAV_BASIS_INCOMPLETE') throw error;
      incompleteDates.push({ date: rec.date, missingCodes: ['首页净值基准'], reason: error.message });
      return false;
    }
  }
  const usedPriceDates = {};
  const usedSuspensionReferences = {};
  const usedSwapReferences = {};
  const swapCandidates = (data.trades || []).some(t => t.direction === 'adjust')
    ? await loadSwapReferenceCandidates(username, accountName, pool.query.bind(pool)) : [];
  const stateCache = new Map();
  const historyCalendarCache = new Map();
  const suspensionCache = new Map();
  async function stateFor(market, date) {
    const key = market + '|' + date;
    if (!stateCache.has(key)) {
      stateCache.set(key, await getMarketState({ market, businessDate: date, time: '00:00' }));
    }
    return stateCache.get(key);
  }
  async function effectivePrice(code, market, date, marketStatus, quantity) {
    // 只有已确认终盘价可用；候选/遗留价不进入历史资产重建，保留为缺口。
    const key = market + '|' + code;
    const exactRow = dpMap.get(key + '|' + date);
    const exact = exactRow && exactRow.qualified ? exactRow.price : null;
    const candidates = (pricesByCode.get(key) || []).filter(row => row.qualified);
    const statusByDate = new Map();
    for (const candidate of candidates) {
      if (statusByDate.has(candidate.date)) continue;
      statusByDate.set(candidate.date, (await stateFor(market, candidate.date)).status);
    }
    // 历史重算与实时估值共用同一支选价算法（services/effectivePrice），不再各写一套。
    const selected = selectHistoricalClosePrice({
      exactPrice: exact, candidates, targetDate: date, marketStatus,
      tradingStatusOf: candidateDate => statusByDate.get(candidateDate) || 'unknown',
    });
    if (market !== 'CN') return selected;
    const expected = await expectedCloseDateFor('CN', date, pool.query.bind(pool), historyCalendarCache, 'historical');
    if (selected && selected.date === expected) return selected;
    if (!expected) return null;
    const swap=resolveSwapReference({code,market,quantity,valuationDate:date,expectedCloseDate:expected,candidates:swapCandidates});
    if(swap) return {price:swap.price,date:swap.tradeDate,priceKind:swap.priceKind,swapEvidence:swap};
    const lastConfirmed = candidates.slice().reverse().find(row => row.date < expected &&
      row.quality === 'confirmed' && row.isFinal === true);
    const reference = await resolveSuspendedReference({ code, market, candidate: lastConfirmed,
      targetDate: expected, query: pool.query.bind(pool), cache: suspensionCache });
    return reference ? { price: reference.price, date: reference.tradeDate,
      priceKind: reference.priceKind, suspensionEvidence: reference } : null;
  }
  for (const d of datesToProcess) {
    const isTarget = d === targetDate;
    const anchor = latestPositionAnchor(d);
    const hasActivity = (data.positions || []).length > 0 || trades.some(t => tradeDay(t) <= d);
    const held = heldQty(d, anchor);
    const relevantMarkets = new Set([...held.entries()]
      .filter(([, info]) => info.qty > 0)
      .map(([, info]) => info.market || (info.subtype === '港股' ? 'HK' : 'CN')));
    if (relevantMarkets.size === 0 && hasActivity) {
      (data.positions || []).filter(position => Number(position.quantity) > 0).forEach(position => {
        relevantMarkets.add(holdingMarket(position.subtype, position.quoteCurrency, position.market));
      });
    }
    let cashOnly = false;
    if (relevantMarkets.size === 0) {
      // 走到这里说明：按锚点/完整账本重放后当日无持仓，且当前持仓表也为空，持仓事实可以确认是零。
      const cashOnDate = cashAsOf(d);
      if (cashOnDate.incomplete) {
        incompleteDates.push({ date: d, missingCodes: ['HKD交易人民币结算额'] });
        if (isTarget) targetDateStatus = 'incomplete';
        continue;
      }
      if (!(Number(cashOnDate.value) > 0)) {
        // 持仓与现金均为零：无资产、无需记录，可核验无变化。
        if (isTarget) targetDateStatus = 'verified_no_holdings';
        continue;
      }
      // 只持有现金：按内地交易日记录净值，总资产 = 现金；有现金的账户不能冒充无资产跳过。
      cashOnly = true;
      relevantMarkets.add('CN');
    }
    const marketStates = {};
    for (const market of relevantMarkets) marketStates[market] = await stateFor(market, d);
    if (![...relevantMarkets].some(market => marketStates[market].status === 'open')) {
      if (isTarget) targetDateStatus = 'verified_markets_closed';
      continue;
    }

    const existing = navByDate.get(d);
    if (existing) {
      const projected = currentPerformance?.find(n => n.date === d);
      if (projected && projected.nav == null) {
        incompleteDates.push({ date: d, missingCodes: ['首页净值基准'], reason: projected.basisStatus });
        if (isTarget) targetDateStatus = 'incomplete';
      } else if (isTarget) {
        targetDateStatus = 'recorded';
      }
      // 已有记录：保留不动，仅作续链锚点
      prev = { date: d, nav: existing.nav, totalAsset: (existing.totalAsset != null ? existing.totalAsset : (prev ? prev.totalAsset : 0)) };
      continue;
    }
    // 缺失日 → 用当日收盘价估值
    // 有持仓时必须先有可信锚点（券商导入、人工校准，或账本自洽起点）；账本对不上时仍禁止从第一笔交易倒推。
    // 纯现金日持仓已确认为零，不依赖持仓锚点。
    if (!anchor && hasActivity && !cashOnly) {
      incompleteDates.push({ date: d, missingCodes: ['持仓基准快照'] });
      if (isTarget) targetDateStatus = 'incomplete';
      continue;
    }
    const hkOpen = marketStates.HK && marketStates.HK.status === 'open';
    const hkRate = fxRateForDate(d, hkOpen);
    let incomplete = false;
    const missingCodes = [];
    const mvs = [];
    const usedDateByCode = {};
    for (const [, info] of held) {
      if (info.qty === 0) continue;
      const code = info.code;
      const market = info.market || (info.subtype === '港股' ? 'HK' : 'CN');
      const state = marketStates[market] || await stateFor(market, d);
      let price = await effectivePrice(code, market, d, state.status, info.qty);
      if (!price) {
        // 退市债不抓行情：用持仓里已固定的最后退市价，并留痕（与净值归因同一口径）。
        const fixed = fixedDelistedPrice(data, code, { code, name: info.name });
        if (fixed != null) {
          price = { price: fixed, date: null };
          fixedDelistedCodes.add(code);
        }
      }
      if (!price) { incomplete = true; missingCodes.push(state.status === 'unknown' ? `${code}:交易日历未知` : code); continue; }
      usedDateByCode[code] = price.date;
      if (price.suspensionEvidence) {
        if (!usedSuspensionReferences[d]) usedSuspensionReferences[d] = {};
        usedSuspensionReferences[d][code] = price.suspensionEvidence;
      }
      if (price.swapEvidence) {
        if (!usedSwapReferences[d]) usedSwapReferences[d] = {};
        usedSwapReferences[d][code] = price.swapEvidence;
      }
      if (market === 'HK' && !(hkRate > 0)) { incomplete = true; missingCodes.push(code + ':HKD汇率'); continue; }
      mvs.push(price.price * info.qty * (market === 'HK' ? hkRate : 1));
    }
    if (incomplete) {
      incompleteDates.push({ date: d, missingCodes: missingCodes.slice(0, 50) });
      if (isTarget) targetDateStatus = 'incomplete';
      continue; // 缺任一基准持仓数据时不近似，交由统一任务重试/告警
    }

    const cash = cashAsOf(d);
    if (cash.incomplete) {
      incompleteDates.push({ date: d, missingCodes: ['HKD交易人民币结算额'] });
      if (isTarget) targetDateStatus = 'incomplete';
      continue;
    }
    const totalAsset = cash.value + mvs.reduce(function (s, v) { return s + v; }, 0);
    const invested = investedAt(navs, cfs, cashBase, d);
    usedPriceDates[d] = usedDateByCode;

    if (!prev) {
      if (!await saveCanonical({ date: d, nav: 1.0, totalAsset: totalAsset, invested: invested, hkRate: hkRate })) {
        if (isTarget) targetDateStatus = 'incomplete';
        continue;
      }
      if (isTarget) targetDateStatus = 'recorded';
      prev = { date: d, nav: 1.0, totalAsset: totalAsset }; affected++; continue;
    }
    let pcf = 0;
    cfs.forEach(function (f) { if (isExternalTransfer(f) && f.date > prev.date && f.date <= d) pcf += (f.amount || 0); });
    const baseAsset = prev.totalAsset + pcf;
    if (baseAsset <= 0) {
      incompleteDates.push({ date: d, missingCodes: ['有效续链资产基准'] });
      if (isTarget) targetDateStatus = 'incomplete';
      continue;
    }
    const nav = chainNav(prev.nav, prev.totalAsset, totalAsset, pcf);
    if (!await saveCanonical({ date: d, nav: nav, totalAsset: totalAsset, invested: invested, hkRate: hkRate })) {
      if (isTarget) targetDateStatus = 'incomplete';
      continue;
    }
    if (isTarget) targetDateStatus = 'recorded';
    prev = { date: d, nav: nav, totalAsset: totalAsset }; affected++;
  }
  const verifiedNoChange = incompleteDates.length === 0
    && ['verified_no_holdings', 'verified_markets_closed', 'verified_not_applicable'].includes(targetDateStatus);
  return {
    cashIncome,
    ok: incompleteDates.length === 0,
    status: incompleteDates.length ? 'partial' : 'succeeded',
    days: affected,
    ...(verifiedNoChange ? { verifiedNoChange: true, verifiedNoChangeReason: targetDateStatus } : {}),
    missingDates: incompleteDates.map(item => item.date),
    missingCodes: [...new Set(incompleteDates.flatMap(item => item.missingCodes))],
    diagnostics: incompleteDates,
    usedPriceDates,
    ...(Object.keys(usedSuspensionReferences).length ? { usedSuspensionReferences } : {}),
    ...(Object.keys(usedSwapReferences).length ? { usedSwapReferences } : {}),
    ...(fixedDelistedCodes.size ? { fixedDelistedPriceCodes: [...fixedDelistedCodes] } : {}),
    ...(incompleteDates.length ? {
      error: '账户净值快照存在缺失行情或汇率：' + incompleteDates.map(item => item.date + '（' + item.missingCodes.join('、') + '）').join('；'),
      errorType: 'data_quality',
      failedDatasets: ['nav_snapshot'],
    } : {}),
  };
}

// 为所有账户填补缺失快照（带幂等锁与执行留痕，供告警/多实例单跑）
async function runNavSnapshotJob({ targetDate = cnDate(new Date()), fromDate = null } = {}) {
  if (fromDate && (CoreDate.normalizeBusinessDate(fromDate) !== fromDate || fromDate > targetDate)) throw new TypeError('净值补算起始日无效');
  if (!(await tryClaimJob('nav_snapshot'))) return { ok: false, skipped: true, reason: 'already_running' }; // 其他实例已在跑
  const runId = await startJobRun('nav_snapshot');
  let total = 0, accountCount = 0;
  const failedAccounts = [];
  const currentAccounts = [];
  let repoRates=null;
  try {
    // 2026-12-29 F-03：正式调度入口在记录当日收盘快照前，先消费 ops.nav_replay_queue 中持久化待重算账户
    let replayQueueSummary = null;
    try {
      replayQueueSummary = await processPendingReplayQueue({ maxAccounts: 20, timeBudgetMs: 90000 });
    } catch (rqErr) {
      const tableMissing = rqErr && (rqErr.code === '42P01' || /nav_replay_queue.*does not exist/i.test(String(rqErr.message || '')));
      replayQueueSummary = {
        ok: Boolean(tableMissing),
        skippedTableMissing: Boolean(tableMissing),
        error: rqErr && rqErr.message ? rqErr.message : String(rqErr),
      };
    }
    const replayQueueFailed = Boolean(replayQueueSummary && replayQueueSummary.ok === false && !replayQueueSummary.skippedTableMissing);
    // 08:00共享采集补历史；收盘净值只通过同一服务补目标日缺口，不另起采集器。
    repoRates=await require('../services/repoDailyRates').ensureNavRepoRate(targetDate);
    const { rows: accountRows } = await repository.select_accounts_1();
    for (const account of accountRows) {
      const accountName = account.account_name;
      const accountId = account.id ? String(account.id) : null;
      try {
        const r = await recordNavSnapshots(account.username, accountName, null, targetDate, fromDate);
        if (r && r.days > 0) { total += r.days; accountCount++; }
        const failedBefore = failedAccounts.length;
        if (r && r.ok === false) {
          failedAccounts.push({
            ...(accountId ? { accountId } : {}),
            accountName,
            missingDates: r.missingDates || [],
            missingCodes: r.missingCodes || [],
            diagnostics: r.diagnostics || [],
          });
        }
        const { rows: currentRows } = await repository.select_nav_history([account.username, accountName, targetDate]);
        const accountStatus = currentRows.length && !(r?.missingDates || []).includes(targetDate)
          ? 'complete' : r?.verifiedNoChange && r?.ok === true ? 'verified_no_change' : 'incomplete';
        if (accountStatus === 'incomplete' && failedAccounts.length === failedBefore) {
          failedAccounts.push({
            ...(accountId ? { accountId } : {}),
            accountName,
            missingDates: [targetDate],
            missingCodes: ['当日净值未生成'],
            diagnostics: [{ date: targetDate, reason: 'target_date_not_recorded' }],
          });
        }
        currentAccounts.push({
          ...(accountId ? { accountId } : {}),
          accountName,
          status: accountStatus,
          ...(r?.verifiedNoChangeReason ? { reason: r.verifiedNoChangeReason } : {}),
        });
      } catch (e) {
        console.warn('[nav_snapshot] ' + account.username + '/' + accountName + ' 失败:', e.message);
        failedAccounts.push({ ...(accountId ? { accountId } : {}), accountName, error: e.message || String(e) });
        currentAccounts.push({ ...(accountId ? { accountId } : {}), accountName, status: 'incomplete' });
      }
    }
    // 单账户缺口与共享缺口分开判定（ADR-0003 2026-12-08）：只影响某个账户、可由该账户自身证据恢复的目标日缺口，
    // 由账户级分区 nav_snapshot_account 与账户级告警承载，不再拖垮全站 nav_snapshot 分区与任务；
    // 行情/汇率/利率等共享依赖缺口、补算区间内的历史缺口，以及「所有需要计算的账户都失败」的系统性问题，仍然阻断。
    const plan = planAccountGaps(failedAccounts, currentAccounts, targetDate);
    const blockingFailed = plan.blocking;
    const accountGaps = plan.accountGaps;
    const accountGapKeys = new Set(accountGaps.map(accountGapKey));
    for (const account of currentAccounts) {
      if (account.status === 'incomplete') account.scope = accountGapKeys.has(accountGapKey(account)) ? 'account' : 'blocking';
    }
    const currentComplete = repoRates?.ok !== false && currentAccounts.length > 0 && currentAccounts.every(account =>
      ['complete', 'verified_no_change'].includes(account.status) || account.scope === 'account');
    const allAccountsComplete = currentAccounts.every(account => ['complete', 'verified_no_change'].includes(account.status));
    const currentDiagnostics={query_status:'success',quality_status:currentComplete?'passed':'failed',current_accounts_complete:currentComplete,
      coverage_status:currentComplete
        ?(accountGaps.length?'partial_accounts':(currentAccounts.some(account=>account.status==='complete')?'complete':'verified_no_change'))
        :'incomplete',
      checked_accounts:currentAccounts.length,historical_missing_dates:[...new Set(blockingFailed.flatMap(account=>account.missingDates||[]))],
      ...(accountGaps.length?{account_gap_count:accountGaps.length,account_gaps:accountGaps.map(account=>({accountId:account.accountId||null,missingCodes:account.missingCodes||[],error:account.error?'account_runner_error':undefined}))}:{})};
    // 共享事实已完整时单独发布当日分区；单账户缺口在诊断中如实标注 partial_accounts，历史缺口仍返回 partial。
    const currentPublication = currentComplete ? await require('../services/datasetPartitionRegistry').publishDatasetSnapshot('nav_snapshot', {
      partitionKey: targetDate, dataAsOf: targetDate, reason: 'nav_snapshot:current_date',
      diagnostics: currentDiagnostics,
    }) : null;
    const accountEvidence = await publishAccountPartitions(currentAccounts, failedAccounts, targetDate);
    if (!plan.systemic) await notifyAccountGaps(accountGaps, targetDate);
    const result = {
      ok: blockingFailed.length === 0 && repoRates?.ok !== false && !replayQueueFailed,
      status: blockingFailed.length || repoRates?.ok === false || replayQueueFailed ? 'partial' : 'succeeded',
      days: total,
      accountCount,
      ...(fromDate ? { requestedRange: { fromDate, throughDate: targetDate } } : {}),
      failedAccounts: blockingFailed,
      ...(accountGaps.length ? { accountGaps } : {}),
      accountPartitions: accountEvidence,
      currentDate: { date: targetDate, complete: currentComplete, allAccountsComplete, accounts: currentAccounts },
      dataAsOf: currentComplete ? targetDate : null,
      repoRates,
      replayQueue: replayQueueSummary,
      // 回购利率分区由利率服务（sync / 补发）负责写入，净值任务不能再交给通用发布器：
      // 重复发布会刷新 published_at、把既有 source_id 覆盖成 NULL，看起来像"新数据到达"。
      publishDatasetCodes:[...NAV_PUBLISH_DATASETS],
      datasetDiagnostics:{nav_snapshot:currentDiagnostics},
      datasets: currentPublication?.published ? [currentPublication] : [],
      missingDates: [...new Set(blockingFailed.flatMap(item => item.missingDates || []))],
      failedDatasets: [...(blockingFailed.length ? ['nav_snapshot'] : []),...(repoRates?.ok===false?['repo_daily_rates']:[]),...(replayQueueFailed?['nav_replay_queue']:[])],
      ...(repoRates?.ok===false?{error:'目标日回购利率未通过质量核验',errorType:'data_quality',pendingStages:['repoDailyRates']}:{}),
      ...(blockingFailed.length ? { error: '部分账户净值快照未完成', errorType: 'data_quality' } : (replayQueueFailed ? { error: '净值历史重算队列存在未完成或失败项', errorType: 'internal' } : {})),
    };
    // 只是"目标日还没就绪"时不再每 60 分钟自行续跑：逆回购利率当日未发布（无账户失败），
    // 或账户现金收益等待的依赖未就绪（含 missing_repo_daily_rate），都交给编排器转
    // waiting_readiness，由 18:30 检查点后的统一重验按 repo_daily_rates 分区证据唤醒。
    // 但只有"上游尚未发布/缺行"才算未就绪：超时、5xx、限流、权限等真实失败必须走
    // 失败计数与退避，不能被这里吞成就绪等待（否则一次 TIMEOUT 也能永久挂在等待队列）。
    const ratePublicationPending = isRatePublicationWait(repoRates, blockingFailed);
    if (result.ok === false && (ratePublicationPending || isCashIncomeDependencyWait(blockingFailed, repoRates))) {
      result.readinessWait = { waitKind: 'dependency', target: `repo_daily_rates/204001.SH/${targetDate}` };
      if (!Array.isArray(result.pendingStages) || !result.pendingStages.length) result.pendingStages = ['repoDailyRates'];
      result.waitReason = 'target_dataset_not_ready';
    }
    await finishJobRun(runId, result.ok, result.ok ? ('补' + total + '条 / ' + accountCount + '账户') : JSON.stringify(result));
    return result;
  } catch (e) {
    await finishJobRun(runId, false, e.message || String(e));
    console.error('[nav_snapshot] 失败:', e.message || e);
    return { ok: false, status: 'failed', error: e.message || String(e), errorType: 'internal' };
  } finally {
    await releaseJob('nav_snapshot');
  }
}

// ===== 账户级缺口（ADR-0003 2026-12-08）=====
// 只影响单个账户、且可由该账户自身证据（锚点、首页基准、本账户港股结算额）恢复的缺口代码。
// 行情代码、`:HKD汇率`、`:交易日历未知`、现金收益依赖等属于共享事实，仍阻断全站分区与任务。
const ACCOUNT_LOCAL_GAP_CODES = new Set(['持仓基准快照', '首页净值基准', '有效续链资产基准', 'HKD交易人民币结算额', '当日净值未生成']);

function accountGapKey(account) {
  return String(account.accountId || '') + '|' + String(account.accountName || '');
}

function isAccountLocalGap(account, targetDate) {
  if (account.error) return true; // 单账户运行异常不影响其他账户的事实
  const dates = account.missingDates || [];
  if (!dates.length || dates.some(date => date !== targetDate)) return false; // 补算区间内的历史缺口仍阻断
  if ((account.diagnostics || []).some(item => item && item.reason === 'cash_income_recalculation_incomplete')) return false;
  const codes = account.missingCodes || [];
  return codes.length > 0 && codes.every(code => ACCOUNT_LOCAL_GAP_CODES.has(code));
}

// 返回 { blocking, accountGaps, systemic }：所有需要计算的账户都失败时视为系统性问题，全部阻断。
function planAccountGaps(failedAccounts, currentAccounts, targetDate) {
  const local = [];
  const blocking = [];
  for (const account of failedAccounts) (isAccountLocalGap(account, targetDate) ? local : blocking).push(account);
  const activeCount = currentAccounts.filter(account => account.status !== 'verified_no_change').length;
  const systemic = local.length > 0 && blocking.length === 0 && local.length >= activeCount;
  if (systemic) return { blocking: failedAccounts.slice(), accountGaps: [], systemic: true };
  return { blocking, accountGaps: local, systemic: false };
}

// 每个账户的目标日结论单独落分区（scope=account:<accountId>），作为账户级告警唯一的恢复证据。
// 写分区失败不影响任务结论，但会在结果里如实列出，不静默吞掉。
async function publishAccountPartitions(currentAccounts, failedAccounts, targetDate) {
  const { publishDatasetPartition } = require('../services/datasetPartitions');
  const { resolveDatasetScope } = require('../services/datasetPartitionRegistry');
  const failedByKey = new Map(failedAccounts.map(account => [accountGapKey(account), account]));
  const summary = { published: 0, rejected: 0, errors: 0 };
  for (const account of currentAccounts) {
    const scopeKey = resolveDatasetScope('nav_snapshot_account', { accountId: account.accountId });
    if (!scopeKey) continue;
    const passed = ['complete', 'verified_no_change'].includes(account.status);
    const failure = failedByKey.get(accountGapKey(account)) || null;
    try {
      await publishDatasetPartition('nav_snapshot_account', scopeKey, {
        partitionKey: targetDate,
        dataAsOf: targetDate,
        status: passed ? 'published' : 'rejected',
        rowCount: account.status === 'complete' ? 1 : 0,
        diagnostics: {
          query_status: 'success',
          quality_status: passed ? 'passed' : 'failed',
          coverage_status: passed ? account.status : 'incomplete',
          account_status: account.status,
          ...(account.reason ? { verified_no_change_reason: account.reason } : {}),
          ...(failure ? { missing_codes: failure.missingCodes || [], error: failure.error ? 'account_runner_error' : undefined } : {}),
        },
      });
      summary[passed ? 'published' : 'rejected'] += 1;
    } catch (error) {
      summary.errors += 1;
      console.warn('[nav_snapshot] 账户分区写入失败:', account.accountId, error && error.message);
    }
  }
  return summary;
}

// 单账户缺口只发账户级告警：作用域 dataset:nav_snapshot_account:account:<id>:<date>，
// 只能由同账户、同日分区 published/passed 证据关闭，不被全站任务成功代替。
async function notifyAccountGaps(accountGaps, targetDate) {
  if (!accountGaps.length) return;
  const { notifyJobFailure } = require('../services/jobAlertMailer');
  for (const account of accountGaps) {
    if (!account.accountId) continue;
    const scopeKey = `nav_snapshot_account:account:${account.accountId}:${targetDate}`;
    const reason = account.error ? '账户计算异常' : (account.missingCodes || []).join('、') || '当日净值未生成';
    try {
      await notifyJobFailure({
        jobCode: 'nav_snapshot',
        scopeType: 'dataset',
        scopeKey,
        alertKey: `dataset:${scopeKey}:incomplete`,
        alertType: 'data_quality',
        severity: 'warning',
        subject: `单个账户净值未完成：${account.accountName}（${String(account.accountId).slice(0, 8)}）`,
        summary: `账户 ${account.accountName}（${String(account.accountId).slice(0, 8)}）${targetDate} 净值未完成：${reason}。其他账户与全站净值分区不受影响；该账户补齐后由账户分区证据自动关闭。`,
      });
    } catch (error) {
      console.warn('[nav_snapshot] 账户级告警写入失败:', account.accountId, error && error.message);
    }
  }
}

function isCashIncomeDependencyWait(failedAccounts,repoRates){
  const waits=failedAccounts.flatMap(account=>(account.diagnostics||[]).flatMap(d=>d.pending||[]));
  return failedAccounts.length>0&&waits.length>0&&failedAccounts.every(account=>!account.error&&(account.diagnostics||[]).length>0)
    &&failedAccounts.every(account=>account.diagnostics.every(d=>d.reason==='cash_income_recalculation_incomplete'&&d.pending?.length))
    &&waits.every(p=>['missing_repo_daily_rate','bond_interest_window_not_verified','dividend_window_not_verified','missing_hk_dividend_facts'].includes(p.reason))
    &&(repoRates?.ok!==false||repoRates?.failures?.length>0&&repoRates.failures.every(f=>f.code==='EMPTY_DATA'));
}
const navReplayRepository = require('../repositories/navReplayRepository');
const { computeNavShadowComparison, processPendingReplayQueue } = require('./replayNav');

// 2026-12-28 Item 09 + 2026-12-29 F-02：原净值 Runner 体系内的夜间只读核对模式（0 写入净值历史 / 0 联网外采）。
// 对变更/受影响账户使用同一输入快照运行原完整算法与实际落库/增量算法逐日比对：
// - 解除隔离必须同时满足：① 目标日 nav_snapshot 分区严格为 published + 非过期 + quality_status === 'passed'；
//   ② 零差异且实际核对天数 > 0、无未覆盖日期且覆盖受影响隔离区间；③ 解除写入成功并回读确认；
// - 任一正式字段存在差异或状态写库失败时立即阻断并保持/置入隔离，绝不吞掉状态写入异常；
// - 超时持久保存进度检查点，重启接续。
async function runNavReconcileJob({
  targetDate = cnDate(new Date()),
  fromDate = null,
  timeBudgetMs = 240000,
  compareFn = computeNavShadowComparison,
  listAccountsFn = null,
} = {}) {
  const startedAt = Date.now();
  const prevState = await navReplayRepository.readReconcileState(targetDate).catch(() => null);
  const prevDiag = (prevState && prevState.diagnostics && typeof prevState.diagnostics === 'object') ? prevState.diagnostics : {};
  const prevTimedOut = Boolean(prevState && prevState.status === 'partial' && prevDiag.timedOut === true);
  const prevIncompleteIds = new Set(
    prevState && prevState.status === 'partial' && Array.isArray(prevDiag.incompleteAccounts)
      ? prevDiag.incompleteAccounts.map((item) => String((item && item.accountId) || '')).filter(Boolean)
      : [],
  );
  const resumeAfterId = prevTimedOut ? prevState.last_account_id : null;
  const accountRows = typeof listAccountsFn === 'function'
    ? await listAccountsFn()
    : ((await repository.select_accounts_1()).rows || []);
  const sortedAccounts = accountRows
    .slice()
    .sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));

  let checkedCount = prevTimedOut ? Number(prevState.checked_count || 0) : 0;
  let lastAccountId = resumeAfterId || null;
  const mismatchAccounts = prevTimedOut && Array.isArray(prevState.mismatch_accounts)
    ? [...prevState.mismatch_accounts]
    : [];
  const clearedAccounts = [];
  const incompleteAccounts = [];
  const writeErrors = [];
  let timedOut = false;
  // 汇总全部账户（含成功账户）的诊断：被导入历史覆盖的旧记录数、仅有历史快照的账户数。
  let allSupersededCount = 0;
  let snapshotOnlyAccountCount = 0;

  // F-02 / F-09：必须使用 nav_snapshot 登记作用域（GLOBAL）精确核验 targetDate 当日分区（禁止空作用域误读、早日分区顶替或缺失 quality_status 放行）
  const readTargetPartitionStatus = async (executor = null) => {
    try {
      const dp = require('../services/datasetPartitions');
      const { DATASET_PARTITION_REGISTRY } = require('../services/datasetPartitionRegistry');
      const scopeKey = (DATASET_PARTITION_REGISTRY && DATASET_PARTITION_REGISTRY.nav_snapshot && DATASET_PARTITION_REGISTRY.nav_snapshot.scopeKey) || 'GLOBAL';
      const queryFn = typeof executor === 'function'
        ? executor
        : (executor && typeof executor.query === 'function' ? executor.query.bind(executor) : undefined);
      const part = typeof dp.getPartition === 'function'
        ? await dp.getPartition('nav_snapshot', scopeKey, targetDate, queryFn)
        : await dp.getLatestPublishedPartition('nav_snapshot', scopeKey);
      const partKey = part && dp.dateText ? dp.dateText(part.partition_key) : (part && String(part.partition_key || '').slice(0, 10));
      const partStatus = part && (part.status || 'published');
      const qualityStatus = part && part.diagnostics && part.diagnostics.quality_status;
      return Boolean(
        part
        && partKey === targetDate
        && partStatus === 'published'
        && !part.is_stale
        && qualityStatus === 'passed'
      );
    } catch (_) {
      return false;
    }
  };
  let partitionPassed = await readTargetPartitionStatus();

  // F-02 第二轮：计算区间内全部应核对 A 股交易日（仅对区间 [from, to] 做真实日期集合核对，防止只传端点或删中间日误解禁）
  const requiredTradingDatesBetween = (startDay, endDay) => {
    if (!startDay || !endDay || startDay > endDay) return [];
    const { isCnTradingDate } = require('../services/marketState');
    const out = [];
    const cur = new Date(`${startDay}T00:00:00Z`);
    const endMs = Date.parse(`${endDay}T00:00:00Z`);
    let guard = 0;
    while (cur.getTime() <= endMs && guard < 400) {
      const d = cur.toISOString().slice(0, 10);
      if (isCnTradingDate(d)) out.push(d);
      cur.setUTCDate(cur.getUTCDate() + 1);
      guard += 1;
    }
    return out;
  };

  for (const account of sortedAccounts) {
    const accountId = String(account.id || '');
    // 2026-12-29 F-02 第三轮：只有上次确实超时才跳过已处理游标，且上次未完成的账户必须重新核对
    if (resumeAfterId && accountId <= resumeAfterId && !prevIncompleteIds.has(accountId)) continue;
    if (Date.now() - startedAt >= timeBudgetMs) {
      timedOut = true;
      break;
    }
    try {
      const qRec = await navReplayRepository.readQuarantineRecord(accountId).catch(() => null);
      const wasQuarantined = Boolean(qRec && qRec.quarantined === true);
      const effectiveFromDate = (wasQuarantined && qRec.from_date && (!fromDate || qRec.from_date < fromDate))
        ? qRec.from_date
        : fromDate;

      // F-02 第三轮：摘要读取失败必须置为 null 并严格 fail-closed，绝不得把无法证实的摘要当成未变化
      const hasDigestFn = typeof navReplayRepository.readAccountNavDigest === 'function';
      const preDigest = hasDigestFn
        ? await navReplayRepository.readAccountNavDigest(account.username, account.account_name, targetDate).catch(() => null)
        : null;

      const cmp = await compareFn(account.username, account.account_name, { fromDate: effectiveFromDate, toDate: targetDate });
      checkedCount += 1;
      lastAccountId = accountId;
      allSupersededCount += cmp && Array.isArray(cmp.supersededDates) ? cmp.supersededDates.length : 0;
      const cmpDiagnosis = (cmp && cmp.diagnosis) || null;
      if (cmpDiagnosis === 'snapshot_only_history') snapshotOnlyAccountCount += 1;
      if (!cmp || !cmp.ok || (Array.isArray(cmp.mismatches) && cmp.mismatches.length > 0)) {
        const alertScope = `nav_reconcile:${accountId}`;
        const mismatches = (cmp && Array.isArray(cmp.mismatches)) ? cmp.mismatches : [];
        try {
          await navReplayRepository.setAccountQuarantine({
            accountId,
            username: account.username,
            accountName: account.account_name,
            fromDate: (cmp && cmp.fromDate) || effectiveFromDate || targetDate,
            toDate: (cmp && cmp.toDate) || targetDate,
            mismatchCount: Math.max(1, mismatches.length),
            sampleDiffs: mismatches.slice(0, 10),
            alertScope,
            diagnostics: { checkedDays: cmp ? cmp.checkedDays : 0, targetDate },
          });
        } catch (writeErr) {
          writeErrors.push({ accountId, op: 'setAccountQuarantine', error: writeErr && writeErr.message ? writeErr.message : String(writeErr) });
        }
        mismatchAccounts.push({
          accountId,
          alertScope,
          mismatchCount: Math.max(1, mismatches.length),
          fromDate: (cmp && cmp.fromDate) || null,
          toDate: (cmp && cmp.toDate) || null,
          diagnosis: cmpDiagnosis,
          supersededCount: cmp && Array.isArray(cmp.supersededDates) ? cmp.supersededDates.length : 0,
        });
        // 同一账户可能同时存在金额差异与临时缺口（如某日缺行情）：缺口也必须单独记下并保留可续跑信息。
        if (cmp && Array.isArray(cmp.uncoveredDates) && cmp.uncoveredDates.length > 0) {
          const uncoveredReasons = Array.isArray(cmp.uncoveredReasons) ? cmp.uncoveredReasons : [];
          const retryableGapDates = uncoveredReasons
            .filter((item) => item && item.reason === 'missing_market_price')
            .map((item) => item.date);
          incompleteAccounts.push({
            accountId,
            reason: 'uncovered_dates_present',
            checkedDays: Number(cmp.checkedDays || 0),
            uncoveredCount: cmp.uncoveredDates.length,
            supersededCount: Array.isArray(cmp.supersededDates) ? cmp.supersededDates.length : 0,
            diagnosis: cmpDiagnosis,
            retryableGap: retryableGapDates.length > 0,
            retryableGapDates,
          });
        }
      } else if (wasQuarantined) {
        // F-02 第三轮：严禁零覆盖/部分覆盖/只传端点/旧分区/缺质量/摘要不可读/并发输入变更/旧隔离代次解除隔离
        const checkedDays = Number(cmp.checkedDays || 0);
        const uncoveredCount = Array.isArray(cmp.uncoveredDates) ? cmp.uncoveredDates.length : 0;
        const coveredDates = Array.isArray(cmp.coveredDates) ? cmp.coveredDates : [];
        const coveredSet = new Set(coveredDates);
        // 被导入历史覆盖的旧记录已按审计口径处理完，同样算作「这段日期已处理」；
        // 但 checkedDays 只统计真正核对过的日期。
        const handledSet = new Set([...coveredSet, ...(Array.isArray(cmp.supersededDates) ? cmp.supersededDates : [])]);
        const expectedDates = Array.isArray(cmp.expectedDates) ? cmp.expectedDates : null;
        const expectedAllCovered = !expectedDates || expectedDates.every((d) => coveredSet.has(d));
        const requiredFrom = qRec.from_date || null;
        const requiredTo = qRec.to_date || targetDate;
        const requiredTradingDates = (requiredFrom && requiredTo && requiredFrom <= requiredTo)
          ? requiredTradingDatesBetween(requiredFrom, requiredTo)
          : [];
        const tradingDaysCovered = requiredTradingDates.every((d) => handledSet.has(d));
        const fromCovered = !requiredFrom || (Boolean(cmp.fromDate) && cmp.fromDate <= requiredFrom && handledSet.size > 0 && handledSet.has(requiredFrom));
        const toCovered = !requiredTo || (Boolean(cmp.toDate) && cmp.toDate >= requiredTo && handledSet.size > 0 && handledSet.has(requiredTo));
        const rangeCovered = Boolean(
          checkedDays > 0
          && uncoveredCount === 0
          && expectedAllCovered
          && tradingDaysCovered
          && fromCovered
          && toCovered
        );
        const postDigest = hasDigestFn
          ? await navReplayRepository.readAccountNavDigest(account.username, account.account_name, targetDate).catch(() => null)
          : null;
        // 严格 fail-closed：一旦提供了 readAccountNavDigest，前后摘要必须都非空且完全一致
        const digestUnchanged = !hasDigestFn || Boolean(preDigest && postDigest && preDigest === postDigest);
        const partitionStillPassed = partitionPassed && await readTargetPartitionStatus();
        partitionPassed = partitionStillPassed;
        if (!partitionStillPassed || !rangeCovered || !digestUnchanged) {
          incompleteAccounts.push({
            accountId,
            reason: !partitionStillPassed
              ? 'partition_not_passed'
              : (!digestUnchanged ? (preDigest && postDigest ? 'input_changed_during_reconcile' : 'input_digest_unavailable') : 'coverage_incomplete'),
            checkedDays,
            uncoveredCount,
            ...(requiredTradingDates.length && !tradingDaysCovered ? { missingTradingDates: requiredTradingDates.filter((d) => !coveredSet.has(d)).slice(0, 20) } : {}),
          });
        } else {
          try {
            if (typeof navReplayRepository.clearAccountQuarantineIfUnchanged === 'function' && hasDigestFn) {
              const atomicRes = await navReplayRepository.clearAccountQuarantineIfUnchanged({
                accountId,
                username: account.username,
                accountName: account.account_name,
                targetDate,
                expectedDigest: preDigest,
                expectedUpdatedAtToken: qRec.updated_at_token || null,
                expectedQuarantinedAtToken: qRec.quarantined_at_token || null,
                diagnostics: {
                  clearedOnDate: targetDate,
                  checkedDays,
                  coveredFromDate: cmp.fromDate || null,
                  coveredToDate: cmp.toDate || null,
                },
                checkPartitionFn: (runner) => readTargetPartitionStatus(runner),
              });
              if (!atomicRes || !atomicRes.cleared) {
                if (atomicRes && atomicRes.writeError) {
                  writeErrors.push({ accountId, op: 'clearAccountQuarantine_readback', error: atomicRes.writeError });
                } else {
                  incompleteAccounts.push({
                    accountId,
                    reason: (atomicRes && atomicRes.reason) || 'quarantine_cas_conflict',
                    checkedDays,
                  });
                }
              } else {
                clearedAccounts.push(accountId);
              }
            } else {
              const clearedRow = await navReplayRepository.clearAccountQuarantine(accountId, {
                clearedOnDate: targetDate,
                checkedDays,
                coveredFromDate: cmp.fromDate || null,
                coveredToDate: cmp.toDate || null,
                expectedUpdatedAtToken: qRec.updated_at_token || null,
                expectedQuarantinedAtToken: qRec.quarantined_at_token || null,
              });
              if (!clearedRow) {
                incompleteAccounts.push({
                  accountId,
                  reason: 'quarantine_cas_conflict',
                  checkedDays,
                });
              } else {
                const stillQuarantined = await navReplayRepository.isAccountQuarantined(accountId);
                if (stillQuarantined !== false) {
                  writeErrors.push({ accountId, op: 'clearAccountQuarantine_readback', error: '解除隔离回读未生效' });
                } else {
                  clearedAccounts.push(accountId);
                }
              }
            }
          } catch (writeErr) {
            writeErrors.push({ accountId, op: 'clearAccountQuarantine', error: writeErr && writeErr.message ? writeErr.message : String(writeErr) });
          }
        }
      } else if (
        (Array.isArray(cmp.uncoveredDates) && cmp.uncoveredDates.length > 0)
        || (Number(cmp.checkedDays || 0) === 0 && Array.isArray(cmp.expectedDates) && cmp.expectedDates.length > 0)
      ) {
        const uncoveredReasons = Array.isArray(cmp.uncoveredReasons) ? cmp.uncoveredReasons : [];
        const retryableGapDates = uncoveredReasons
          .filter((item) => item && item.reason === 'missing_market_price')
          .map((item) => item.date);
        incompleteAccounts.push({
          accountId,
          reason: Array.isArray(cmp.uncoveredDates) && cmp.uncoveredDates.length > 0 ? 'uncovered_dates_present' : 'zero_days_checked_with_expected_dates',
          checkedDays: Number(cmp.checkedDays || 0),
          uncoveredCount: Array.isArray(cmp.uncoveredDates) ? cmp.uncoveredDates.length : 0,
          // 被导入历史覆盖的旧系统记录只作审计，不计入缺口；单独计数便于邮件说明。
          supersededCount: Array.isArray(cmp.supersededDates) ? cmp.supersededDates.length : 0,
          diagnosis: cmp.diagnosis || null,
          // 同一账户里缺的若是当日行情（有持仓缺收盘价/汇率），补数据即可续跑；
          // 缺的是账本/持仓依据才是确定性问题，不能因为「仅有历史快照」就一并判不可重试。
          retryableGap: retryableGapDates.length > 0,
          retryableGapDates,
        });
      }
    } catch (err) {
      lastAccountId = accountId;
      mismatchAccounts.push({
        accountId,
        alertScope: `nav_reconcile:${accountId}`,
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  const hasFailure = mismatchAccounts.length > 0 || writeErrors.length > 0;
  const hasIncomplete = incompleteAccounts.length > 0;
  const finalStatus = (timedOut || hasIncomplete) && !hasFailure ? 'partial' : (hasFailure ? 'failed' : 'completed');
  try {
    await navReplayRepository.upsertReconcileState({
      runDate: targetDate,
      status: finalStatus,
      lastAccountId,
      checkedCount,
      mismatchCount: mismatchAccounts.length,
      mismatchAccounts,
      diagnostics: { clearedAccounts, incompleteAccounts, writeErrors, timedOut, partitionPassed },
    });
  } catch (stateErr) {
    writeErrors.push({ op: 'upsertReconcileState', error: stateErr && stateErr.message ? stateErr.message : String(stateErr) });
  }

  const finalFailed = mismatchAccounts.length > 0 || writeErrors.length > 0;
  const stageComplete = !timedOut && !finalFailed && !hasIncomplete;
  // 告警可读化：把数据库里已有的诊断翻成一句话，不再只显示"任务执行失败"。
  const uncoveredTotal = incompleteAccounts.reduce((sum, item) => sum + Number((item && item.uncoveredCount) || 0), 0);
  const snapshotOnlyIncomplete = incompleteAccounts.filter((item) => item && item.diagnosis === 'snapshot_only_history').length;
  const snapshotOnlyMismatch = mismatchAccounts.filter((item) => item && item.diagnosis === 'snapshot_only_history').length;
  // 重试策略：只有「全部失败都是确定性数据问题」才禁止自动重试；
  // 只要还存在缺行情等可恢复缺口（混合场景），整体仍可重试，不能因已有确定性实差取消临时缺口的重试机会。
  // 同一账户既有实差又有可补行情缺口时，也按缺口原因保留续跑。
  const retryableGap = incompleteAccounts.some((item) => item
    && (item.retryableGap === true || item.diagnosis !== 'snapshot_only_history'));
  const deterministicMismatch = finalFailed && writeErrors.length === 0 && mismatchAccounts.length > 0
    && !retryableGap
    && mismatchAccounts.every((item) => item && item.diagnosis === 'snapshot_only_history');
  const deterministicIncomplete = hasIncomplete && !timedOut && !finalFailed && writeErrors.length === 0
    && !retryableGap
    && incompleteAccounts.every((item) => item && item.diagnosis === 'snapshot_only_history');
  const deterministicFailure = deterministicMismatch || deterministicIncomplete;
  const incompleteParts = () => {
    const parts = [
      `共检查 ${checkedCount} 个账户`,
      `计算差异 ${mismatchAccounts.length} 个`,
      `覆盖不完整 ${incompleteAccounts.length} 个`,
      `共涉及 ${uncoveredTotal} 条历史记录`,
    ];
    if (allSupersededCount) parts.push(`另有 ${allSupersededCount} 条被导入历史覆盖的旧记录已标注为审计不参与核对`);
    if (snapshotOnlyIncomplete) parts.push(`其中 ${snapshotOnlyIncomplete} 个账户仅有历史快照、缺少后续账本，需单独核查`);
    if (timedOut) parts.push('本次执行超时已保存进度，等待续跑');
    return parts.join('，');
  };
  const readableFailure = (() => {
    if (!finalFailed && !hasIncomplete) return null;
    if (finalFailed) {
      const mismatchIds = mismatchAccounts.map((item) => String(item && item.accountId || '')).filter(Boolean).slice(0, 5);
      const writeErrCount = writeErrors.length;
      return `净值夜间对账失败：计算差异账户 ${mismatchAccounts.length} 个`
        + (mismatchIds.length ? `（${mismatchIds.join('、')}）` : '')
        + (snapshotOnlyMismatch ? `，其中 ${snapshotOnlyMismatch} 个仅有历史快照、缺少后续账本` : '')
        + (writeErrCount ? `，状态写入错误 ${writeErrCount} 次` : '')
        // 同一轮里同时存在的临时缺口也要写出来，便于判断能否续跑。
        + (hasIncomplete ? `；另有覆盖缺口待续跑：${incompleteParts()}。` : '');
    }
    return `净值夜间对账未完成：${incompleteParts()}。`;
  })();
  return {
    ok: stageComplete,
    mode: 'reconcile',
    status: finalFailed ? 'failed' : ((timedOut || hasIncomplete) ? 'partial' : 'succeeded'),
    error: readableFailure,
    errorType: deterministicFailure ? 'non_retryable' : undefined,
    errorCode: deterministicFailure ? (deterministicMismatch ? 'NAV_RECONCILE_MISMATCH' : 'NAV_RECONCILE_INCOMPLETE') : undefined,
    supersededCount: allSupersededCount,
    snapshotOnlyAccountCount,
    // F-09：严格匹配 jobDefinitions.js nav_snapshot.reconcile 契约（publish: [], requireStageComplete: true）
    publishDatasetCodes: [],
    stageComplete,
    stageCompletedKind: stageComplete ? 'complete' : 'partial',
    targetDate,
    checkedCount,
    lastAccountId,
    mismatchCount: mismatchAccounts.length,
    mismatchAccounts,
    clearedAccounts,
    incompleteAccounts,
    writeErrors,
    partitionPassed,
    timedOut,
    externalCalls: 0,
  };
}

module.exports = {
  recordNavSnapshots,
  runNavSnapshotJob,
  runNavReconcileJob,
  cnDate,
  buildFxByDate,
  isCashIncomeDependencyWait,
  isRatePublicationWait,
  NAV_PUBLISH_DATASETS,
  fixedDelistedPrice,
  planAccountGaps,
  publishAccountPartitions,
  ACCOUNT_LOCAL_GAP_CODES,
};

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

// 持仓身份键（FIX-02）：桶键必须是「市场 + 代码」，避免同形 A/H 代码覆盖。
function holdingMarket(subtype, quoteCurrency, explicitMarket) {
  return explicitMarket === '港股' || String(explicitMarket || '').toUpperCase() === 'HK'
    || subtype === '港股' || String(quoteCurrency || '').toUpperCase() === 'HKD' ? 'HK' : 'CN';
}

function holdingBucketKey(market, code) {
  return String(market) + '|' + String(code || '');
}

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
  // 统一证券代码，兼容历史导入把港股 00152 写成 000152 的旧数据。
  // 正式数据修正仍需回写数据库；这里保留受控兜底，避免一条历史脏交易阻断整户补链。
  function holdingCode(code, name) {
    return classifyCode.normalizeCode(code, name) || String(code || '');
  }
  function tradeDay(t) { return String(t.trade_date || (t.date || '')).slice(0, 10); }

  function snapshotHolding(s) {
    const code = holdingCode(s.code || s.instrumentCode, s.name);
    const info = classifyCode(code, s.name) || {};
    const subtype = String(s.quoteCurrency || '').toUpperCase() === 'HKD' ? '港股' : info.subtype || '';
    const market = holdingMarket(subtype, s.quoteCurrency);
    return { code, market, subtype, key: holdingBucketKey(market, code) };
  }

  // 券商导入/人工校准快照是指定时点的持仓事实，优先于旧交易历史；
  // 人工快照可能只校准部分证券：以最近券商导入快照作全量底座，再按证券覆盖人工校准行，
  // 各证券只重放其对应锚点之后的交易，避免把快照前的交易再次累加。
  function latestPositionAnchor(date) {
    const snapshots = (data.positionSnapshots || []).filter(s => {
      const d = dateText(s.snapshotDate || s.date);
      return d && d <= date;
    });
    const imports = (data.navHistory || []).filter(n => n.snapshotSource === 'imported' && n.isLocked !== false &&
      dateText(n.date) <= date)
      .sort((a, b) => dateText(a.date).localeCompare(dateText(b.date)) ||
        String(a.snapshot_at || '').localeCompare(String(b.snapshot_at || '')));
    const imported = imports.length ? imports[imports.length - 1] : null;
    const importedRows = imported && imported.importBatchId
      ? snapshots.filter(s => String(s.snapshotId || '') === String(imported.importBatchId))
      : [];
    let rows = importedRows.slice();
    if (imported && !rows.length) {
      const importedDate = dateText(imported.date);
      rows = snapshots.filter(s => dateText(s.snapshotDate || s.date) === importedDate);
    }
    const manualDates = snapshots
      .filter(s => String(s.source || '') === 'manual_reconciliation')
      .map(s => dateText(s.snapshotDate || s.date));
    const manualDate = manualDates.length ? manualDates.reduce((max, d) => d > max ? d : max, '') : '';
    const manualRows = manualDate
      ? snapshots.filter(s => String(s.source || '') === 'manual_reconciliation' &&
        dateText(s.snapshotDate || s.date) === manualDate)
      : [];
    const holdingCutoffs = new Map();
    for (const s of rows) {
      const { code, key } = snapshotHolding(s);
      if (code) holdingCutoffs.set(key, imported ? dateText(imported.date) : dateText(s.snapshotDate || s.date));
    }
    for (const s of manualRows) {
      const { code, key } = snapshotHolding(s);
      if (!code) continue;
      rows = rows.filter(existing => snapshotHolding(existing).key !== key);
      rows.push(s);
      holdingCutoffs.set(key, manualDate);
    }
    if (!rows.length) return null;
    return {
      anchorDate: [imported ? dateText(imported.date) : '', manualDate].filter(Boolean).sort().pop() || '',
      rows,
      holdingCutoffs
    };
  }

  // 持仓-as-of 某日（与券商/人工快照锚定规则一致；adjust = 目标数量绝对设置）
  function heldQty(date, anchorOverride = undefined) {
    const m = new Map();
    const marketByCode = new Map();
    const anchor = anchorOverride === undefined ? latestPositionAnchor(date) : anchorOverride;
    if (anchor) {
      for (const s of anchor.rows) {
        const { code, market, subtype, key } = snapshotHolding(s);
        if (!code) continue;
        if (!marketByCode.has(code)) marketByCode.set(code, market);
        else if (marketByCode.get(code) !== market) marketByCode.set(code, null);
        const cur = m.get(key) || { code, market, qty: 0, subtype, name: positionNames.get(code) || s.name || '' };
        cur.qty += Number(s.quantity) || 0;
        cur.subtype = subtype || cur.subtype;
        cur.name = positionNames.get(code) || s.name || cur.name;
        m.set(key, cur);
      }
    }
    trades.forEach(function (t) {
      const code = holdingCode(t.code, t.name);
      const info = classifyCode(code, t.name) || {};
      const currency = t.quote_currency || t.quoteCurrency;
      const market = (!t.subtype && !currency && marketByCode.get(code)) ||
        holdingMarket(t.subtype || info.subtype, currency);
      const key = holdingBucketKey(market, code);
      const cutoff = anchor && (anchor.holdingCutoffs.get(key) || anchor.anchorDate);
      if (tradeDay(t) > date || (cutoff && tradeDay(t) <= cutoff)) return;
      const cur = m.get(key) || { code, market, qty: 0, subtype: t.subtype || info.subtype, name: positionNames.get(code) || t.name || '' };
      const q = Number(t.quantity) || 0;
      if (t.direction === 'sell') cur.qty -= q;
      else if (t.direction === 'adjust') cur.qty = Math.max(0, q); // 目标数量绝对设置（0=清仓）
      else cur.qty += q; // buy / open 均累加
      cur.subtype = t.subtype || info.subtype || cur.subtype;
      cur.name = positionNames.get(code) || t.name || cur.name;
      m.set(key, cur);
    });
    return m;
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
    if (relevantMarkets.size === 0) {
      if (isTarget) {
        const cashOnTarget = cashAsOf(d);
        // 只有持仓与现金（含账户期初现金）均明确归零时，才属于可核验的无资产无变更；
        // 有现金的账户绝不能冒充无资产跳过（遵守 nav-current-history-evidence 不变量）。
        if (!cashOnTarget.incomplete && Number(cashOnTarget.value) === 0 && cashBase === 0) {
          targetDateStatus = 'verified_no_holdings';
        }
      }
      continue;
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
    // 有持仓/交易数据时，必须先找到券商导入或人工校准快照；禁止退回到“从第一笔交易重算”的旧逻辑。
    if (!anchor && hasActivity) {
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
    const currentComplete = repoRates?.ok !== false && currentAccounts.length > 0 && currentAccounts.every(account => ['complete', 'verified_no_change'].includes(account.status));
    const currentDiagnostics={query_status:'success',quality_status:currentComplete?'passed':'failed',current_accounts_complete:currentComplete,
      coverage_status:currentComplete?(currentAccounts.some(account=>account.status==='complete')?'complete':'verified_no_change'):'incomplete',
      checked_accounts:currentAccounts.length,historical_missing_dates:[...new Set(failedAccounts.flatMap(account=>account.missingDates||[]))]};
    // 全部账户已完成当日事实时单独发布当日分区；历史缺口仍返回partial并保留原日期告警。
    const currentPublication = currentComplete ? await require('../services/datasetPartitionRegistry').publishDatasetSnapshot('nav_snapshot', {
      partitionKey: targetDate, dataAsOf: targetDate, reason: 'nav_snapshot:current_date',
      diagnostics: currentDiagnostics,
    }) : null;
    const result = {
      ok: failedAccounts.length === 0 && repoRates?.ok !== false,
      status: failedAccounts.length || repoRates?.ok === false ? 'partial' : 'succeeded',
      days: total,
      accountCount,
      ...(fromDate ? { requestedRange: { fromDate, throughDate: targetDate } } : {}),
      failedAccounts,
      currentDate: { date: targetDate, complete: currentComplete, accounts: currentAccounts },
      dataAsOf: currentComplete ? targetDate : null,
      repoRates,
      // 回购利率分区由利率服务（sync / 补发）负责写入，净值任务不能再交给通用发布器：
      // 重复发布会刷新 published_at、把既有 source_id 覆盖成 NULL，看起来像"新数据到达"。
      publishDatasetCodes:[...NAV_PUBLISH_DATASETS],
      datasetDiagnostics:{nav_snapshot:currentDiagnostics},
      datasets: currentPublication?.published ? [currentPublication] : [],
      missingDates: [...new Set(failedAccounts.flatMap(item => item.missingDates || []))],
      failedDatasets: [...(failedAccounts.length ? ['nav_snapshot'] : []),...(repoRates?.ok===false?['repo_daily_rates']:[])],
      ...(repoRates?.ok===false?{error:'目标日回购利率未通过质量核验',errorType:'data_quality',pendingStages:['repoDailyRates']}:{}),
      ...(failedAccounts.length ? { error: '部分账户净值快照未完成', errorType: 'data_quality' } : {}),
    };
    // 只是"目标日还没就绪"时不再每 60 分钟自行续跑：逆回购利率当日未发布（无账户失败），
    // 或账户现金收益等待的依赖未就绪（含 missing_repo_daily_rate），都交给编排器转
    // waiting_readiness，由 18:30 检查点后的统一重验按 repo_daily_rates 分区证据唤醒。
    // 但只有"上游尚未发布/缺行"才算未就绪：超时、5xx、限流、权限等真实失败必须走
    // 失败计数与退避，不能被这里吞成就绪等待（否则一次 TIMEOUT 也能永久挂在等待队列）。
    const ratePublicationPending = isRatePublicationWait(repoRates, failedAccounts);
    if (result.ok === false && (ratePublicationPending || isCashIncomeDependencyWait(failedAccounts, repoRates))) {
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

function isCashIncomeDependencyWait(failedAccounts,repoRates){
  const waits=failedAccounts.flatMap(account=>(account.diagnostics||[]).flatMap(d=>d.pending||[]));
  return failedAccounts.length>0&&waits.length>0&&failedAccounts.every(account=>!account.error&&(account.diagnostics||[]).length>0)
    &&failedAccounts.every(account=>account.diagnostics.every(d=>d.reason==='cash_income_recalculation_incomplete'&&d.pending?.length))
    &&waits.every(p=>['missing_repo_daily_rate','bond_interest_window_not_verified','dividend_window_not_verified','missing_hk_dividend_facts'].includes(p.reason))
    &&(repoRates?.ok!==false||repoRates?.failures?.length>0&&repoRates.failures.every(f=>f.code==='EMPTY_DATA'));
}
module.exports = { recordNavSnapshots, runNavSnapshotJob, cnDate, buildFxByDate, isCashIncomeDependencyWait, isRatePublicationWait, NAV_PUBLISH_DATASETS, fixedDelistedPrice };

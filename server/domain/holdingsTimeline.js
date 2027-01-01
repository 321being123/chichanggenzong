// 持仓时间线（领域纯函数，0 SQL / 0 联网 / 0 DOM）：回答「某账户在某业务日收盘时持有哪些证券、各多少」。
//
// 为什么集中到这里（2026-12-08 净值告警根治）：
//   收盘净值任务（jobs/navSnapshot）、删交易后的净值重算（jobs/replayNav）与首页收益归因
//   （services/navAttribution）原先各写一套「找锚点 → 重放交易」，规则互不一致：replayNav 完全不看锚点，
//   navSnapshot 只认券商导入/人工校准快照，导致智能导入建仓的新账户在次日净值任务里永远缺「持仓基准快照」。
//   现在三处统一调用本模块的锚点判定（resolvePositionAnchor）与账本自洽起点（ledgerGenesisAnchor）；
//   navSnapshot 与 replayNav 进一步共用同一个重放函数（holdingsAsOf）。
//
// 锚点优先级：
//   1) 券商导入快照（navHistory.snapshotSource='imported' 且锁定）作全量底座；
//   2) manual_reconciliation 人工校准快照按证券覆盖底座对应行；
//   3) 以上都没有时，若账本自洽（见 ledgerGenesisAnchor），以「首笔交易前一日空仓」为起点完整重放全部交易。
//   都不满足时返回 null，由调用方报告「持仓基准快照」缺口——仍然禁止在账本对不上时从第一笔交易倒推历史持仓。
const classifyCode = require('../../public/js/code-classify');

const businessDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
const QTY_TOLERANCE = 0.0001;

function dateText(value) {
  if (!value) return '';
  if (value instanceof Date) return businessDateFormatter.format(value);
  return String(value).slice(0, 10);
}

function isBusinessDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

// 持仓身份键：必须是「市场 + 代码」，避免港股 00001 与 A 股 000001 同形互相覆盖。
function holdingMarket(subtype, quoteCurrency, explicitMarket) {
  const market = String(explicitMarket || '').trim();
  return market === '港股' || market.toUpperCase() === 'HK'
    || subtype === '港股' || String(quoteCurrency || '').toUpperCase() === 'HKD' ? 'HK' : 'CN';
}

// 显式市场/币种都缺失时，按代码形态兜底：1–5 位纯数字是港股（classifyCode.isHK），
// 避免旧交易只写了“股票”细类、没写币种时把港股 00001 误归 A 股。
function instrumentMarket(code, subtype, quoteCurrency, explicitMarket, name) {
  if (holdingMarket(subtype, quoteCurrency, explicitMarket) === 'HK') return 'HK';
  const hasExplicit = String(explicitMarket || '').trim() || String(quoteCurrency || '').trim();
  if (!hasExplicit) {
    const info = classifyCode(code, name);
    if (info && info.isHK) return 'HK';
  }
  return 'CN';
}

function holdingBucketKey(market, code) {
  return String(market) + '|' + String(code || '');
}

// 统一证券代码，兼容历史导入把港股 00152 写成 000152 的旧数据。
function holdingCode(code, name) {
  return classifyCode.normalizeCode(code, name) || String(code || '');
}

function tradeDay(trade) {
  return String((trade && (trade.trade_date || trade.date)) || '').slice(0, 10);
}

function tradeCurrency(trade) {
  return trade && (trade.quote_currency || trade.quoteCurrency);
}

// 同日内顺序决定 adjust（绝对设置）与 open/buy（累加）的结果，必须按成交时刻稳定排序。
function sortTrades(trades) {
  return (trades || []).slice().sort((a, b) => {
    const day = tradeDay(a).localeCompare(tradeDay(b));
    if (day) return day;
    const at = String(a.executed_at || a.date || '').localeCompare(String(b.executed_at || b.date || ''));
    if (at) return at;
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
}

function snapshotHolding(snapshot) {
  const code = holdingCode(snapshot.code || snapshot.instrumentCode, snapshot.name);
  const info = classifyCode(code, snapshot.name) || {};
  const subtype = String(snapshot.quoteCurrency || '').toUpperCase() === 'HKD' ? '港股' : info.subtype || '';
  const market = instrumentMarket(code, subtype, snapshot.quoteCurrency, snapshot.market, snapshot.name);
  return { code, market, subtype, key: holdingBucketKey(market, code) };
}

function tradeHoldingKey(trade, marketByCode) {
  const code = holdingCode(trade.code, trade.name);
  const info = classifyCode(code, trade.name) || {};
  const currency = tradeCurrency(trade);
  const explicitMarket = trade.market;
  const borrowed = !trade.subtype && !currency && !explicitMarket && marketByCode && marketByCode.get(code);
  const market = borrowed || instrumentMarket(code, trade.subtype || info.subtype, currency, explicitMarket, trade.name);
  return { code, market, info, key: holdingBucketKey(market, code) };
}

function applyTradeQuantity(current, trade) {
  const quantity = Number(trade.quantity) || 0;
  if (trade.direction === 'sell') return current - quantity;
  if (trade.direction === 'adjust') return Math.max(0, quantity); // 目标数量绝对设置（0=清仓）
  return current + quantity; // buy / open 均累加
}

function hasAuthoritativeSnapshotSource(data) {
  return (data.positionSnapshots || []).length > 0
    || (data.navHistory || []).some(nav => nav && nav.snapshotSource === 'imported');
}

// 当前持仓按身份键聚合（同一证券可能因导入拆分出多行）。
function aggregateCurrentHoldings(positions) {
  const map = new Map();
  for (const position of positions || []) {
    const code = holdingCode(position.code, position.name);
    if (!code) continue;
    const market = instrumentMarket(code, position.subtype, position.quoteCurrency || position.quote_currency, position.market, position.name);
    const key = holdingBucketKey(market, code);
    map.set(key, (map.get(key) || 0) + (Number(position.quantity) || 0));
  }
  return map;
}

/**
 * 账本自洽起点：账户没有任何券商导入或人工校准快照时，若同时满足
 *   ① 全部交易都有合法交易日；② 最早一条净值不早于首笔交易日（首笔交易之前没有未入账的历史持仓）；
 *   ③ 从空仓按顺序重放全部交易，结果与当前持仓逐只一致（容差 0.0001）；
 * 则把「首笔交易前一日空仓」作为合法锚点，所有日期都从头完整重放交易。
 * 没有任何交易且当前无持仓（纯现金账户）同样成立。任一条件不满足返回 null。
 */
function ledgerGenesisAnchor(data) {
  if (!data || hasAuthoritativeSnapshotSource(data)) return null;
  const trades = sortTrades(data.trades);
  const days = trades.map(tradeDay);
  if (days.some(day => !isBusinessDate(day))) return null;
  const firstTradeDay = days.length ? days[0] : null;
  if (firstTradeDay && (data.navHistory || []).some(nav => {
    const navDate = dateText(nav && nav.date);
    return isBusinessDate(navDate) && navDate < firstTradeDay;
  })) return null;
  const replayed = new Map();
  for (const trade of trades) {
    const { key } = tradeHoldingKey(trade, null);
    replayed.set(key, applyTradeQuantity(replayed.get(key) || 0, trade));
  }
  const current = aggregateCurrentHoldings(data.positions);
  const keys = new Set([...replayed.keys(), ...current.keys()]);
  for (const key of keys) {
    const replayQty = Math.max(0, replayed.get(key) || 0);
    const currentQty = Math.max(0, current.get(key) || 0);
    if (Math.abs(replayQty - currentQty) > QTY_TOLERANCE) return null;
  }
  return {
    anchorDate: '',
    rows: [],
    holdingCutoffs: new Map(),
    source: 'ledger_genesis',
    genesisDate: firstTradeDay,
  };
}

/**
 * 某业务日的持仓锚点。券商导入快照是全量底座，人工校准快照按证券覆盖；
 * 都没有时回退到账本自洽起点。返回 null 表示没有可信锚点，调用方必须报告缺口。
 */
function resolvePositionAnchor(data, date, options = {}) {
  const snapshots = (data.positionSnapshots || []).filter(snapshot => {
    const snapshotDate = dateText(snapshot.snapshotDate || snapshot.date);
    return snapshotDate && snapshotDate <= date;
  });
  const imports = (data.navHistory || []).filter(nav => nav.snapshotSource === 'imported' && nav.isLocked !== false &&
    dateText(nav.date) <= date)
    .sort((a, b) => dateText(a.date).localeCompare(dateText(b.date)) ||
      String(a.snapshot_at || '').localeCompare(String(b.snapshot_at || '')));
  const imported = imports.length ? imports[imports.length - 1] : null;
  const importedRows = imported && imported.importBatchId
    ? snapshots.filter(snapshot => String(snapshot.snapshotId || '') === String(imported.importBatchId))
    : [];
  let rows = importedRows.slice();
  if (imported && !rows.length) {
    const importedDate = dateText(imported.date);
    rows = snapshots.filter(snapshot => dateText(snapshot.snapshotDate || snapshot.date) === importedDate);
  }
  const manualDates = snapshots
    .filter(snapshot => String(snapshot.source || '') === 'manual_reconciliation')
    .map(snapshot => dateText(snapshot.snapshotDate || snapshot.date));
  const manualDate = manualDates.length ? manualDates.reduce((max, d) => d > max ? d : max, '') : '';
  const manualRows = manualDate
    ? snapshots.filter(snapshot => String(snapshot.source || '') === 'manual_reconciliation' &&
      dateText(snapshot.snapshotDate || snapshot.date) === manualDate)
    : [];
  const holdingCutoffs = new Map();
  for (const snapshot of rows) {
    const { code, key } = snapshotHolding(snapshot);
    if (code) holdingCutoffs.set(key, imported ? dateText(imported.date) : dateText(snapshot.snapshotDate || snapshot.date));
  }
  for (const snapshot of manualRows) {
    const { code, key } = snapshotHolding(snapshot);
    if (!code) continue;
    rows = rows.filter(existing => snapshotHolding(existing).key !== key);
    rows.push(snapshot);
    holdingCutoffs.set(key, manualDate);
  }
  if (rows.length) {
    return {
      anchorDate: [imported ? dateText(imported.date) : '', manualDate].filter(Boolean).sort().pop() || '',
      rows,
      holdingCutoffs,
      source: manualRows.length ? 'manual_reconciliation' : 'imported',
    };
  }
  if (options.ledgerGenesis === false) return null;
  const genesis = ledgerGenesisAnchor(data);
  // 账户没有任何账本记录（无交易/无现金流、当前空仓）但首页净值快照保存过历史持仓时，
  // 空仓起点不能反向抹掉历史持仓事实：以当日或之前最近一条首页快照作为锚点；
  // 该快照若是明确空仓就如实返回空仓，不再往前穿透取旧持仓。
  if (genesis && (genesis.rows || []).length === 0 && isEmptyLedgerWithHistorySnapshot(data)) {
    const fromSnapshot = systemSnapshotHoldingsAnchor(data, date);
    if (fromSnapshot) return fromSnapshot;
  }
  return genesis;
}

// 账本全空：没有交易、没有现金流、当前也没有任何持仓。
function isEmptyLedgerWithHistorySnapshot(data) {
  if ((data.trades || []).length) return false;
  if ((data.cashFlows || []).length) return false;
  return !(data.positions || []).some(p => Number(p && p.quantity) > 0);
}

// 首页净值快照（homepage-v1）保存的持仓：只采用目标日当时（含）最近的一条快照，
// 未来快照与未知版本一律不采纳；明确的空仓快照返回空持仓锚点，禁止向前穿透取旧持仓。
function systemSnapshotHoldingsAnchor(data, date) {
  const targetDate = dateText(date);
  if (!targetDate) return null;
  const snapshots = (data.navHistory || []).filter(nav => {
    if (!nav || !nav.diagnostics || !nav.diagnostics.homepageBasis) return false;
    const basis = nav.diagnostics.homepageBasis;
    if (basis.version !== 'homepage-v1') return false;
    if (!Array.isArray(basis.positions)) return false;
    const navDate = dateText(nav.date);
    return Boolean(navDate) && navDate <= targetDate;
  });
  if (!snapshots.length) return null;
  const latest = snapshots.reduce((best, nav) => {
    if (!best) return nav;
    const day = dateText(nav.date);
    const bestDay = dateText(best.date);
    if (day !== bestDay) return day > bestDay ? nav : best;
    return String(nav.snapshot_at || '') >= String(best.snapshot_at || '') ? nav : best;
  }, null);
  const anchorDate = dateText(latest.date);
  const rows = latest.diagnostics.homepageBasis.positions.map(position => {
    const code = holdingCode(position.code || position.instrumentCode, position.name);
    const info = classifyCode(code, position.name) || {};
    const isHk = String(position.quoteCurrency || position.quote_currency || '').toUpperCase() === 'HKD'
      || position.market === 'HK' || position.subtype === '港股' || Boolean(info.isHK);
    return {
      ...position,
      code,
      snapshotDate: anchorDate,
      snapshotId: 'nav:' + anchorDate,
      source: 'system_nav',
      quoteCurrency: isHk ? 'HKD' : (position.quoteCurrency || 'CNY'),
    };
  });
  const holdingCutoffs = new Map();
  for (const row of rows) {
    const { key } = snapshotHolding(row);
    if (key) holdingCutoffs.set(key, anchorDate);
  }
  if (!rows.length) {
    // 明确空仓的快照同样返回锚点：rows 为空表示「从这天起已知空仓」；
    // 没有快照（null）才是「当时没有持仓依据」，两者必须区分。
    return { anchorDate, rows: [], holdingCutoffs, source: 'system_nav' };
  }
  return { anchorDate, rows, holdingCutoffs, source: 'system_nav' };
}

/**
 * 业务日收盘持仓：锚点行作底座，各证券只重放其锚点之后、且不晚于该日的交易。
 * anchor 为 null 时完整重放全部交易（仅供历史兼容调用方使用；净值任务必须先确认锚点存在）。
 * options.positionNames：代码 → 名称；options.includeTrade(trade, tradeDay)：额外的时刻过滤（如快照时刻）。
 */
function holdingsAsOf(data, date, anchor, options = {}) {
  const positionNames = options.positionNames || new Map();
  const holdings = new Map();
  const marketByCode = new Map();
  if (anchor) {
    for (const snapshot of anchor.rows || []) {
      const { code, market, subtype, key } = snapshotHolding(snapshot);
      if (!code) continue;
      if (!marketByCode.has(code)) marketByCode.set(code, market);
      else if (marketByCode.get(code) !== market) marketByCode.set(code, null);
      const current = holdings.get(key) || { code, market, qty: 0, subtype, name: positionNames.get(code) || snapshot.name || '' };
      current.qty += Number(snapshot.quantity) || 0;
      current.subtype = subtype || current.subtype;
      current.name = positionNames.get(code) || snapshot.name || current.name;
      holdings.set(key, current);
    }
  }
  for (const trade of sortTrades(data.trades)) {
    const day = tradeDay(trade);
    const { code, market, info, key } = tradeHoldingKey(trade, marketByCode);
    const cutoff = anchor && ((anchor.holdingCutoffs && anchor.holdingCutoffs.get(key)) || anchor.anchorDate);
    if (day > date || (cutoff && day <= cutoff)) continue;
    if (typeof options.includeTrade === 'function' && !options.includeTrade(trade, day)) continue;
    const current = holdings.get(key) || { code, market, qty: 0, subtype: trade.subtype || info.subtype, name: positionNames.get(code) || trade.name || '' };
    current.qty = applyTradeQuantity(current.qty, trade);
    current.subtype = trade.subtype || info.subtype || current.subtype;
    current.name = positionNames.get(code) || trade.name || current.name;
    holdings.set(key, current);
  }
  return holdings;
}

module.exports = {
  holdingMarket,
  instrumentMarket,
  holdingBucketKey,
  holdingCode,
  tradeDay,
  sortTrades,
  snapshotHolding,
  ledgerGenesisAnchor,
  resolvePositionAnchor,
  holdingsAsOf,
  aggregateCurrentHoldings,
};

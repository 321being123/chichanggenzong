// ========== 账户与数据 API 路由 ==========
const express = require('express');
const router = express.Router();
const { respondRouteError } = require('./lib/routeError');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const asyncHandler = require('../middleware/async');
const { requireLogin, assertOwnership, requirePermission } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const { validateAccountData, isValidAccountName } = require('../middleware/validate');
const { loadUser, updateUserAccounts, loadAccountData, loadAccountSummary, saveAccountData, migrateToStructured, syncUserAccounts, loadBrokers, isValidBroker, getAccountBrokers, updateAccountBroker, backupNavHistory, restoreNavHistory, clearNavHistory, deleteAccountData, renameAccountData, upsertNav, readNavSaveReceipt } = require('../db');
const { round } = require('../db/util');
const { buildPositionExport } = require('../services/positionExport');
const { withTransaction } = require('../db/transaction');
const accountsRepository = require('../repositories/accountsRepository');
const navImportRepository = require('../repositories/navImportRepository');
const { fetchQuotesByCodes, todayCN, toTsCode, positionChangeMarketsForToday, holdingMarketOf, quoteDateCN } = require('../services/market');
const { recomputeNav, ensureTradeClosePrice } = require('../jobs/replayNav');
const { getValuationByCodes } = require('../services/convertibleBondValuationService');
const { applyPrivateCache } = require('../middleware/publicCache');
const tradeLedger = require('../services/tradeLedger');
const { recordServerEvent } = require('../services/siteAnalytics');

function navImportCountBucket(count) {
  const n = Number(count) || 0;
  if (n <= 0) return '0';
  if (n <= 10) return '1_10';
  if (n <= 50) return '11_50';
  if (n <= 200) return '51_200';
  return '200_plus';
}

function recordNavImportEvent(req, username, batchId, count, extra = {}) {
  const status = extra.result === 'failure' ? 'failure' : 'success';
  const accountName = extra.accountName || '';
  return recordServerEvent('import_result', {
    pageKey: 'holdings.nav',
    featureKey: 'holdings',
    actionKey: 'nav_import_save',
    resultStatus: status,
    failureCategory: extra.failureCategory || (status === 'failure' ? 'validation_error' : ''),
    flowType: 'nav_import',
    flowId: accountName || batchId,
    attemptId: String(batchId || '').slice(0, 60),
    module: 'holdings',
    properties: { import_type: 'nav', result: status, count_bucket: navImportCountBucket(count) }
  }, { req, username, dedupeKey: `nav-import:${batchId}:${status}` }).catch(() => {});
}

// 乐观锁版本必填中间件（2026-08-04 第二轮修复）：核心业务写接口必须携带 ?version=，
// 缺失/非法 → 400，防止并发保护被"不带版本号"绕过。一致性校验在事务内 checkVersionInTxn 完成。
function requireVersion(req, res, next) {
  const v = req.query.version;
  if (v === undefined || v === null || v === '') {
    return res.status(400).json({ error: '缺少版本号（version），请刷新页面后重试' });
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1e9) {
    return res.status(400).json({ error: '版本号非法，请刷新页面后重试' });
  }
  next();
}

// 交易已提交后单独补对应成交日的收盘价；与行情刷新、净值重算各自报告。
// 任何补价异常都不能回滚已保存交易，只返回 pending 供前端明确提示。
async function ensureLedgerClosePrice(username, accountName, trade, result) {
  try {
    return await ensureTradeClosePrice(username, accountName, {
      code: (result && result.code) || trade.code,
      name: trade.name || '',
      type: trade.type || '',
      subtype: trade.subtype || '',
      market: trade.market,
      quoteCurrency: trade.quote_currency || trade.quoteCurrency,
      tradeDate: (result && result.tradeDate) || trade.date,
    });
  } catch (error) {
    console.warn('[ledger] 交易已保存，收盘价补取异常:', error && error.message);
    return { status: 'pending', reason: 'close_price_check_failed' };
  }
}

// 根据当前持仓反向回放导入日之后的交易，得到导入日的系统持仓数量。
// 导入历史收益时不能直接拿当前数量估值，否则导入日之后的买卖会被重复计入。
function buildAnchorPositions(positionRows, tradeRows, anchorDate) {
  const rowsByCode = new Map((positionRows || []).map((p) => [String(p.code), { ...p, quantity: Number(p.quantity) || 0 }]));
  for (const t of (tradeRows || [])) {
    const code = String(t.code || '');
    if (code && !rowsByCode.has(code)) {
      rowsByCode.set(code, { code, name: t.name || '', price: 0, quantity: 0, market: t.market || '', subtype: t.subtype || '', type: t.type || '' });
    }
  }
  const eventsByCode = new Map();
  for (const t of (tradeRows || [])) {
    const code = String(t.code || '');
    const d = String(t.trade_date || t.date || '').slice(0, 10);
    if (!code || d <= anchorDate) continue;
    if (!eventsByCode.has(code)) eventsByCode.set(code, []);
    eventsByCode.get(code).push(t);
  }
  const unsupported = [];
  for (const [code, events] of eventsByCode) {
    const row = rowsByCode.get(code);
    let quantity = Number(row.quantity) || 0;
    events.sort((a, b) => String(b.executed_at || b.created_at || b.date || '').localeCompare(String(a.executed_at || a.created_at || a.date || '')));
    for (const t of events) {
      const q = Number(t.quantity) || 0;
      if (t.direction === 'adjust') {
        unsupported.push(code);
        break;
      }
      // 反向撤销导入日之后的数量变化；open 与 buy 都是增加持仓。
      quantity += t.direction === 'sell' ? q : -q;
    }
    row.quantity = quantity;
  }
  if (unsupported.length) {
    const e = new Error('历史导入日期之后存在无法反向重建的持仓调整：' + [...new Set(unsupported)].join(', '));
    e.status = 422;
    throw e;
  }
  return [...rowsByCode.values()];
}

// 历史导入日可能是周末，或当日收盘任务尚未补齐。
// 取导入日前最近一个“所有锚点持仓都有有效收盘价”的日期，避免把整批数据误判为缺价。
async function loadAnchorPrices(username, accountName, anchorDate, anchorPositions) {
  const codes = [...new Set((anchorPositions || [])
    .filter((p) => Number(p.quantity) !== 0)
    .map((p) => String(p.code || ''))
    .filter(Boolean))];
  if (!codes.length) return { prices: new Map(), priceDate: null };
  const exactRows = await accountsRepository.readExactAnchorPrices({
    username, accountName, anchorDate, codes,
  });
  const exactPrices = new Map(exactRows.map((p) => [String(p.code), Number(p.price)]));
  if (exactRows.length === codes.length) {
    return { prices: exactPrices, priceDate: anchorDate };
  }
  // 当天已有部分行情但并不完整时，也必须整批回退到前一个完整收盘日，
  // 不能把当天部分价格和前一完整日价格混用成一个锚点。
  const rows = await accountsRepository.readPreviousCompleteAnchorPrices({
    username, accountName, anchorDate, codes,
  });
  const priceDate = rows[0] ? String(rows[0].priceDate).slice(0, 10) : null;
  return {
    prices: rows.length ? new Map(rows.map((p) => [String(p.code), Number(p.price)])) : exactPrices,
    priceDate
  };
}

// ========== 账户账本局部接口（方案阶段三：交易增删改走服务端统一事务） ==========
// 前端交易录入不再自行计算持仓/现金，服务端事务完成后返回最新账户结果供刷新。
// 路由统一前缀 /api/accounts/:name/ledger/*（:name=账户名，保持与既有 /data/:name 一致的编码方式）

// 新增/修改交易：POST body={ trade: {...}, fromDate? }
router.post('/accounts/:name/ledger/trades', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req, res) => {
  const name = req.params.name;
  const trade = req.body && req.body.trade;
  if (!trade) return res.status(400).json({ error: '缺少 trade' });
  try {
    const r = await tradeLedger.applyTrade(req.session.user, name, trade, null, req.query.version);
    if (r.skipped === 'duplicate') {
      // P1-4 服务端幂等：重复导入直接返回已存在，不重复写入。
      // 2026-08-04 第三轮修复：必须返回最新数据+版本——若第一次保存成功但响应丢失，
      // 重试命中后前端需要靠这里的 data 恢复最新状态，否则页面停留在旧数据/旧版本。
      const quoteRefresh = await tradeLedger.refreshPositionPrices(req.session.user, name, [r.code || trade.code]);
      const closePrice = await ensureLedgerClosePrice(req.session.user, name, trade, r);
      const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
      return res.json({ ok: true, skipped: 'duplicate', id: r.id, quoteRefresh, closePrice, data: fresh });
    }
    // 返回服务端最新账户结果（前端直接刷新内存，方案阶段二第 8 条）
    // 交易提交成功后立即刷新受影响证券，覆盖周末/收盘后新建持仓仍显示成交价的问题。
    const quoteRefresh = await tradeLedger.refreshPositionPrices(req.session.user, name, [r.code || trade.code]);
    // 历史及已终盘成交日的正式收盘价单独补齐：已有共享确认价直接复用，真缺才定点取价；
    // 未终盘和未来日期交给现有收盘任务，不在这里写盘中候选价。
    const closePrice = await ensureLedgerClosePrice(req.session.user, name, trade, r);
    const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
    res.json({ ok: true, id: r.id, cash: r.cash, tradeDate: r.tradeDate, quoteRefresh, closePrice, data: fresh });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 删除交易：DELETE body={ tradeId, fromDate? }
router.delete('/accounts/:name/ledger/trades/:tradeId', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req, res) => {
  const name = req.params.name;
  const tradeId = req.params.tradeId;
  if (!tradeId) return res.status(400).json({ error: '缺少 tradeId' });
  try {
    const r = await tradeLedger.deleteTrade(req.session.user, name, tradeId, req.query.version);
    // P1-3：服务端自动触发历史净值重算闭环（删除交易影响该日之后净值，不依赖前端）
    try { await recomputeNav(req.session.user, name, r.fromDate || todayCN()); } catch (e) { console.warn('[ledger] 净值重算跳过:', e.message); }
    const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
    res.json({ ok: true, cash: r.cash, data: fresh });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 清空交易：DELETE /ledger/trades
router.delete('/accounts/:name/ledger/trades', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const name = req.params.name;
  try {
    const r = await tradeLedger.clearTrades(req.session.user, name);
    const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
    res.json({ ok: true, cash: r.cash, data: fresh });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 删除现金流：DELETE /ledger/cash-flows/:flowId（删除后服务端重算现金并返回最新结果）
router.delete('/accounts/:name/ledger/cash-flows/:flowId', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req, res) => {
  const name = req.params.name;
  const flowId = req.params.flowId;
  if (!flowId) return res.status(400).json({ error: '缺少 flowId' });
  try {
    const r = await tradeLedger.deleteCashFlow(req.session.user, name, flowId, req.query.version);
    // P1-3：现金流变动影响全部历史净值，触发重算闭环
    try { await recomputeNav(req.session.user, name, r.fromDate || todayCN()); } catch (e) { console.warn('[ledger] 净值重算跳过:', e.message); }
    const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
    res.json({ ok: true, cash: r.cash, data: fresh });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 期初持仓/持仓调整事件（P0-2 验收修复）：POST /ledger/position-events
// body={ event: { code, name, direction: 'open'|'adjust', price?, quantity(+/-), date } }
// open=期初建仓（等效买入，记成本，不计现金）；adjust=持仓调整（数量可正可负，仅校正数量/成本）
router.post('/accounts/:name/ledger/position-events', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req, res) => {
  const name = req.params.name;
  const event = req.body && req.body.event;
  if (!event) return res.status(400).json({ error: '缺少 event' });
  if (event.direction !== 'open' && event.direction !== 'adjust') {
    return res.status(400).json({ error: '方向必须为 open（期初建仓）或 adjust（持仓调整）' });
  }
  try {
    const r = await tradeLedger.applyTrade(req.session.user, name, event, null, req.query.version);
    const quoteRefresh = await tradeLedger.refreshPositionPrices(req.session.user, name, [r.code || event.code]);
    const closePrice = r.tradeDate === todayCN()
      ? await ensureLedgerClosePrice(req.session.user, name, event, r) : null;
    const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
    res.json({ ok: true, id: r.id, quoteRefresh, closePrice, data: fresh });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 批量期初建仓（粘贴导入）：POST /ledger/position-events/batch
// body={ events: [{ code, name, direction:'open', price, quantity, type, subtype, date, note }, ...] }
// 2026-08-04 阻断修复：整体走单事务，任一条失败 → 全部回滚（不再出现"提示失败但导入了一部分"）
router.post('/accounts/:name/ledger/position-events/batch', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req, res) => {
  const name = req.params.name;
  const events = req.body && req.body.events;
  if (!Array.isArray(events) || events.length === 0) return res.status(400).json({ error: '缺少 events 数组' });
  for (const event of events) {
    if (event.direction !== 'open' && event.direction !== 'adjust') {
      return res.status(400).json({ error: '方向必须为 open 或 adjust' });
    }
  }
  try {
    const r = await tradeLedger.applyTradesBatch(req.session.user, name, events, req.query.version);
    const quoteRefresh = await tradeLedger.refreshPositionPrices(req.session.user, name, r.codes || events.map(event => event.code));
    // 批量建仓只补当日错过收盘任务的标的。串行复用单笔路径，避免历史导入触发整段外采。
    const today = todayCN();
    const current = new Map();
    for (const event of events) {
      if (String(event.date || '').slice(0, 10) !== today) continue;
      current.set(JSON.stringify([event.market, event.code, event.quote_currency]), event);
    }
    const closePrices = [];
    for (const event of current.values()) {
      closePrices.push(await ensureLedgerClosePrice(req.session.user, name, event));
    }
    const fresh = await tradeLedger.loadLedgerResult(req.session.user, name);
    recordServerEvent('feature_result', {
      pageKey: 'holdings.positions', featureKey: 'holdings', actionKey: 'position_add',
      resultStatus: 'success', targetType: 'account', module: 'holdings',
    }, { req, username: req.session.user, dedupeKey: `pos-event:${req.session.user}:${r.ids && r.ids[0] || Date.now()}` }).catch(() => {});
    res.json({ ok: true, ids: r.ids, added: r.added, quoteRefresh, closePrices, data: fresh });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

router.get('/accounts', requireLogin, asyncHandler(async (req, res) => {
  // 2026-08-03 整改（报告 8.3）：账户列表唯一权威来源 = accounts 表。
  // users.accounts JSON 仅作"从未同步过的新用户"首登兜底（syncUserAccounts 后自动转为表来源）。
  const names = await accountsRepository.listAccountNames({ username: req.session.user });
  if (names.length > 0) return res.json(names);
  const u = await loadUser(req.session.user);
  const legacy = (u && u.accounts) || ['默认账户'];
  // 同步进 accounts 表，此后列表只读表
  try { await syncUserAccounts(req.session.user, legacy); } catch (e) { console.warn('[accounts] 首登同步失败:', e.message); }
  res.json(legacy);
}));

router.put('/accounts', requireLogin, asyncHandler(async (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: '账户列表格式错误' });
  if (req.body.length > 50) return res.status(400).json({ error: '账户数量超限' });
  for (const name of req.body) {
    if (!isValidAccountName(name)) return res.status(400).json({ error: '账户名含非法字符或长度不合法' });
  }
  // 单用户原子更新账户列表，杜绝全表快照并发覆盖
  const beforeNames = await accountsRepository.listAccountNames({ username: req.session.user }).catch(() => []);
  await updateUserAccounts(req.session.user, req.body);
  // P2-3：同步结构化 accounts 表（新增补行、移除删除行），作为列表权威来源
  await syncUserAccounts(req.session.user, req.body);
  if (req.body.length > beforeNames.length) {
    recordServerEvent('feature_result', {
      pageKey: 'holdings.dashboard', featureKey: 'holdings', actionKey: 'account_create',
      resultStatus: 'success', targetType: 'account', module: 'holdings',
    }, { req, username: req.session.user, dedupeKey: `acct-create:${req.session.user}:${req.body.length}:${Math.floor(Date.now() / 60000)}` }).catch(() => {});
  }
  res.json({ ok: true });
}));

// 券商字典：返回券商清单供前端下拉（?market=A/HK/US 可选，默认全部）
router.get('/brokers', requireLogin, asyncHandler(async (req, res) => {
  const market = req.query.market || null;
  res.json(await loadBrokers(market));
}));

// 当前用户各账户的券商映射 { 账户名: broker code }（供账户管理弹窗回填下拉）
router.get('/accounts/broker', requireLogin, asyncHandler(async (req, res) => {
  res.json(await getAccountBrokers(req.session.user));
}));

// 更新单个账户的券商（用户在账户管理里显式选择）。UPDATE 限定本人 username，天然隔离越权。
router.put('/accounts/broker', requireLogin, asyncHandler(async (req, res) => {
  const { account_name, broker } = req.body || {};
  if (!account_name || !broker) return res.status(400).json({ error: '缺少 account_name 或 broker' });
  if (!(await isValidBroker(broker))) return res.status(400).json({ error: '券商代码不合法' });
  const n = await updateAccountBroker(req.session.user, account_name, broker);
  if (n === 0) return res.status(404).json({ error: '账户不存在' });
  res.json({ ok: true });
}));

router.get('/accounts/:name/cash-income/coverage', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const { auditCashIncomeCoverage } = require('../services/cashIncomeCoverage');
  const report = await auditCashIncomeCoverage(req.session.user, req.params.name);
  res.json(report);
}));

router.post('/accounts/:name/cash-income/recalculate', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req,res) => {
  if(req.body?.async===true) {
    const queued=await require('../services/cashIncomeQueue').enqueue(req.session.user,req.params.name,{targetDate:req.body?.targetDate||todayCN(),enabled:req.body?.enabled,version:Number(req.query.version)});
    return res.status(202).json(queued);
  }
  const result = await require('../services/cashIncome').settleCashIncome(req.session.user,req.params.name,
    {targetDate:req.body?.targetDate,enable:req.body?.enabled === true,expectedVersion:Number(req.query.version)});
  res.json(result);
}));

router.get('/accounts/:name/cash-income', requireLogin, asyncHandler(assertOwnership), asyncHandler(async(req,res)=>{
  const name=req.params.name;
  const state = await accountsRepository.readCashIncomeState({ username: req.session.user, accountName: name });
  const rows = await accountsRepository.listCashFlows({ username: req.session.user, accountName: name });
  const pending = await accountsRepository.listCashIncomePending({ username: req.session.user, accountName: name });
  res.json({...state,rows,pending});
}));

router.post('/accounts/:name/cash-income/actual',requireLogin,asyncHandler(assertOwnership),requireVersion,asyncHandler(async(req,res)=>{
  const name=req.params.name;
  const result=await require('../services/cashIncomeActual').importActual(req.session.user,name,req.body?.records,Number(req.query.version));
  const state=await require('../services/cashIncome').settleCashIncome(req.session.user,name);
  res.json({...result,state});
}));
router.post('/accounts/:name/cash-income/pending/:key',requireLogin,asyncHandler(assertOwnership),requireVersion,asyncHandler(async(req,res)=>{
  const result=await require('../services/cashIncomePending').changePending(req.session.user,req.params.name,req.params.key,{exclude:req.body?.exclude,reason:req.body?.reason,version:Number(req.query.version)});
  res.json({ok:true,result});
}));

// #302/#306 & F-05：盘中首访若存在「昨收·行情更新中」持仓（市场缓存尚未落今日报价），
// 先有界批量预热行情并重算一次统一估值；options.cacheOnly=true 时严格只读本地缓存、零外部请求。
async function readCachedQuotesAsMap(codes, changeToday) {
  const extra = {};
  if (!codes || !codes.length) return extra;
  try {
    const { readCachedRealtimeQuotes } = require('../dataAccess/marketDatasets');
    const { todayChangeOf } = require('../domain/quoteFreshness');
    const lookup = codes.flatMap(c => {
      const ts = toTsCode(c);
      return ts && ts !== c ? [c, ts] : [c];
    });
    const cachedMap = await readCachedRealtimeQuotes(lookup);
    codes.forEach(c => {
      const q = cachedMap.get(c) || cachedMap.get(toTsCode(c));
      if (q) {
        const src = q.source_code || q.source || 'cache';
        const change = todayChangeOf(q, changeToday);
        extra[c] = {
          price: q.price,
          change,
          quote_time: q.quote_time,
          source: src,
          changeSource: change != null ? src : null,
          market: q.market || (String(toTsCode(c) || '').endsWith('.HK') ? 'hk' : 'cn'),
          symbol: q.symbol || toTsCode(c),
        };
      }
    });
  } catch (_) {}
  return extra;
}

async function loadAccountWithIntradayQuotes(req, name, loader, options = {}) {
  let result = await loader(req.session.user, name);
  const positions = result && Array.isArray(result.positions) ? result.positions : [];
  if (!positions.length) return { result, preloadedQuotes: null };
  const changeToday = todayCN();
  const changeMarkets = await positionChangeMarketsForToday(changeToday);
  // F-05：cacheOnly 补读模式绝不触发外部行情请求，仅从本地缓存读取涨跌。
  if (options.cacheOnly === true) {
    const codes = positions.map(p => p && p.code).filter(Boolean);
    const cachedQuotes = await readCachedQuotesAsMap(codes, changeToday);
    return { result, preloadedQuotes: { changeMarkets, changeToday, quotes: cachedQuotes, cacheOnly: true } };
  }
  const pendingCodes = positions.filter(p => {
    if (!p || !p.code) return false;
    const market = holdingMarketOf(p);
    if (!changeMarkets[market]) return false;
    // F-05：所有缺少有效当日行情的持仓（含新持仓 missing、position_cache、无价/零价及 stale_close）均纳入首次预热。
    const hasTodayValidQuote = (p.priceKind === 'realtime' || p.priceKind === 'intraday_last' || p.priceKind === 'after_close_pending' || p.priceKind === 'close')
      && p.priceTradeDate && quoteDateCN(p.priceTradeDate) === changeToday;
    return p.closeConfirmationStatus === 'intraday_quote_pending'
      || p.priceKind === 'missing'
      || p.priceKind === 'position_cache'
      || (p.priceKind === 'stale_close' && !hasTodayValidQuote)
      || !(Number(p.price) > 0);
  }).map(p => p.code);
  if (!pendingCodes.length) return { result, preloadedQuotes: null };
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 2500;
  let timer = null;
  let quotes = null;
  try {
    // #302：首次加载仅对缺失或失效的 pendingCodes 进行批量补取，避免无谓重拉已热缓存证券。
    const fetchPromise = fetchQuotesByCodes(pendingCodes, { caller: 'route:/api/accounts/prewarm' });
    quotes = await Promise.race([
      fetchPromise,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    // 超时时仍挂上 catch，避免后台未竟 Promise 报 unhandledRejection。
    if (!quotes) fetchPromise.catch(() => {});
  } catch (e) {
    console.warn('[accounts] intraday quote prewarm failed:', e && e.message ? e.message : e);
  } finally {
    if (timer) clearTimeout(timer);
  }
  // 超时或异常时仍标记 preloadedQuotes（空 quotes + timedOut/failed），防止 attachHoldingViewExtras 重复二次请求上游。
  if (!quotes) {
    result.quotePrewarmTimedOut = true;
    return { result, preloadedQuotes: { changeMarkets, changeToday, quotes: {}, timedOut: true } };
  }
  const pendingSet = new Set(pendingCodes);
  const refreshedAny = [...pendingSet].some(code => {
    const q = quotes[code];
    return q && Number(q.price) > 0 && q.quote_time && quoteDateCN(q.quote_time) === changeToday;
  });
  if (refreshedAny) {
    result = await loader(req.session.user, name);
  }
  return { result, preloadedQuotes: { changeMarkets, changeToday, quotes, partialPrewarm: pendingCodes.length < positions.length } };
}

const TRUSTED_REALTIME_QUOTE_SOURCES = new Set(['tencent', 'sina', 'xueqiu']);

function normalizeQuoteSourceTag(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('market_quote_cache:')) return s.slice('market_quote_cache:'.length).trim();
  if (s.startsWith('tencent')) return 'tencent';
  if (s.startsWith('sina')) return 'sina';
  if (s.startsWith('xueqiu')) return 'xueqiu';
  if (s.startsWith('tushare')) return 'tushare_daily';
  if (s.startsWith('market_close_task:')) return 'market_close_task';
  return s;
}

function quoteMarketFamily(raw) {
  const m = String(raw || '').trim().toLowerCase();
  if (!m) return '';
  if (m === 'hk') return 'HK';
  if (m === 'sh' || m === 'sz' || m === 'bj' || m === 'cn' || m === 'kcb') return 'CN';
  return m.toUpperCase();
}

function shanghaiMinuteOfDay(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const h = Number((parts.find(p => p.type === 'hour') || {}).value);
    const m = Number((parts.find(p => p.type === 'minute') || {}).value);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return (h === 24 ? 0 : h) * 60 + m;
  } catch (_) {
    return null;
  }
}

function isCompatibleChangeSource(priceSourceRaw, changeSourceTag, isConfirmedFinalClose) {
  if (!changeSourceTag || changeSourceTag === 'cache') return false;
  const priceTag = normalizeQuoteSourceTag(priceSourceRaw);
  if (changeSourceTag === 'tushare_daily') {
    return priceTag === 'tushare_daily';
  }
  if (!TRUSTED_REALTIME_QUOTE_SOURCES.has(changeSourceTag)) {
    return Boolean(priceTag && priceTag === changeSourceTag);
  }
  if (isConfirmedFinalClose) {
    // 正式收盘价来源为 market_close_task:*（现役统一采集源为腾讯，亦兼容历史已核验的同源实时缓存）
    if (priceTag === 'market_close_task') return changeSourceTag === 'tencent';
    if (!priceTag) return false;
    return priceTag === changeSourceTag;
  }
  if (!priceTag) return false;
  return priceTag === changeSourceTag;
}

function parseTimestampMs(value) {
  if (value == null || value === '') return NaN;
  if (value instanceof Date) return value.getTime();
  return Date.parse(value);
}

function exchangePrefixOf(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  if (s === 'SH' || s === 'SSE' || s === '沪市' || s === '上交所' || s === 'KCB') return 'SH';
  if (s === 'SZ' || s === 'SZSE' || s === '深市' || s === '深交所') return 'SZ';
  if (s === 'BJ' || s === 'BSE' || s === '京市' || s === '北交所') return 'BJ';
  if (s === 'HK' || s === 'HKEX' || s === 'SEHK' || s === '港股' || s === '港交所') return 'HK';
  const m = /^(SH|SZ|BJ|HK)\d/.exec(s) || /\.(SH|SZ|BJ|HK)$/.exec(s);
  return m ? m[1] : '';
}

function expectedExchangePrefixOf(p) {
  if (!p) return '';
  const fromCanonical = exchangePrefixOf(p.priceCanonicalCode) || exchangePrefixOf(p.priceExchange);
  if (fromCanonical) return fromCanonical;
  const fromCode = exchangePrefixOf(p.code);
  if (fromCode) return fromCode;
  // #306 兼容：仅当统一估值未将该持仓标为 labelCorrected 纠偏时，才采用原始持仓市场/细类标签判定交易所。
  if (p.priceLabelCorrected) return '';
  return exchangePrefixOf(p.market) || exchangePrefixOf(p.subtype);
}

// 严格判定单条持仓是否可以挂载某笔报价的今日涨跌幅（#302/#320）。
function canBindPositionChange(p, q, { market, changeToday, nowMs }) {
  if (!p || !q || !market || !changeToday) return false;
  if (q.change == null || !Number.isFinite(Number(q.change))) return false;
  const pPrice = Number(p.price);
  const qPrice = Number(q.price);
  // 缺失价格或非正价一律不放行，严禁跳过同价校验。
  if (p.price == null || !Number.isFinite(pPrice) || pPrice <= 0) return false;
  if (q.price == null || !Number.isFinite(qPrice) || qPrice <= 0) return false;
  // 缺失报价时刻或持仓价格日期一律不放行，严禁跳过日期/时间校验。
  if (!q.quote_time || !p.priceTradeDate) return false;
  const qt = parseTimestampMs(q.quote_time);
  if (!Number.isFinite(qt) || qt > nowMs + 60000) return false;
  const priceDate = quoteDateCN(p.priceTradeDate) || '';
  const quoteDate = quoteDateCN(q.quote_time) || '';
  if (!priceDate || !quoteDate || priceDate !== changeToday || quoteDate !== priceDate) return false;
  // 同码不同证券/市场/交易所防护（含裸代码 SH vs SZ vs BJ，F-01）
  const qMarket = quoteMarketFamily(q.market);
  if (qMarket && qMarket !== market) return false;
  const expectedExchange = expectedExchangePrefixOf(p);
  const qExchange = exchangePrefixOf(q.symbol) || exchangePrefixOf(q.market);
  if (expectedExchange && qExchange && expectedExchange !== qExchange) return false;
  if (q.symbol) {
    const sym = String(q.symbol).trim().toUpperCase();
    const expectedCode = String(p.code || '').trim().toUpperCase().replace(/\.(SH|SZ|BJ|HK)$/i, '').replace(/^(SH|SZ|BJ|HK)/i, '');
    const actualCode = sym.replace(/\.(SH|SZ|BJ|HK)$/i, '').replace(/^(SH|SZ|BJ|HK)/i, '');
    if (expectedCode && actualCode && expectedCode.replace(/^0+/, '') !== actualCode.replace(/^0+/, '')) return false;
    const symMarketMatch = /^(SH|SZ|BJ|HK)/i.exec(sym) || /\.(SH|SZ|BJ|HK)$/i.exec(sym);
    if (symMarketMatch && quoteMarketFamily(symMarketMatch[1]) !== market) return false;
    const posCodeMatch = /^(SH|SZ|BJ|HK)/i.exec(String(p.code || '').trim()) || /\.(SH|SZ|BJ|HK)$/i.exec(String(p.code || '').trim());
    if (symMarketMatch && posCodeMatch && symMarketMatch[1].toUpperCase() !== posCodeMatch[1].toUpperCase()) return false;
  }
  // 必须同价
  if (Math.abs(qPrice - pPrice) > 1e-4) return false;
  // 必须具有可核实且与价格口径一致的涨跌来源（拒绝实时缺失涨跌时悄悄混入 tushare_daily）
  const changeSourceTag = normalizeQuoteSourceTag(q.changeSource || q.source);
  const isConfirmedFinalClose = p.priceKind === 'close' && p.priceQuality === 'confirmed' && p.priceIsFinal === true;
  const isIntradayOrPending = p.priceKind === 'realtime' || p.priceKind === 'intraday_last' || p.priceKind === 'after_close_pending';
  if (!isConfirmedFinalClose && !isIntradayOrPending) return false;
  if (!isCompatibleChangeSource(p.priceSource, changeSourceTag, isConfirmedFinalClose)) return false;

  const pt = parseTimestampMs(p.priceQuoteAt);
  if (isConfirmedFinalClose) {
    // 正式已确认收盘价：允许腾讯盘后时间戳后移（如 15:02 -> 16:14），但必须是同日收盘后的有效报价。
    if (Number.isFinite(pt)) {
      return qt >= pt - 1000;
    }
    const minuteOfDay = shanghaiMinuteOfDay(qt);
    // F-05：港交所全日市收市竞价（CAS）下限为 16:08。
    const minCloseMinute = market === 'HK' ? (16 * 60 + 8) : (15 * 60);
    return minuteOfDay !== null && minuteOfDay >= minCloseMinute;
  }
  // 盘中实时价 / 午休最后价 / 收盘待确认价：严格绑定同一笔报价（≤1 秒），缺 priceQuoteAt 一律拒绝。
  if (!Number.isFinite(pt)) return false;
  return Math.abs(qt - pt) <= 1000;
}

// 12.3 B：持仓展示附加信息（券商单位、当前涨跌、转债估值对照、昨收价），完整读取与持仓精简投影共用。
async function attachHoldingViewExtras(req, name, result, preloadedQuotes = null) {
  if (!result || !Array.isArray(result.positions)) return result;
  // 附加券商信息（供前端判断交易数量单位转换：华泰等券商上交所债券以「手」录入需×10）
  const brokerRow = await accountsRepository.readAccountBroker({ username: req.session.user, accountName: name });
  if (brokerRow) {
    result._broker = brokerRow.broker || 'other';
    result._brokerImportUnit = brokerRow.import_unit || 'sheet';
  }
  // 附加当前行情涨跌幅（异步，不阻塞返回）
  if (result.positions.length > 0) {
    result.changes = {};
    const codes = result.positions.map(p => p.code).filter(Boolean);
    // 按各市场自身交易日历分别取涨跌：内地休市、香港开市时仍取港股行情；
    // #302：价格与涨跌必须同口径——只有当 unified valuation 已采用当日行情/当日收盘时才附加当日涨跌，
    // 禁止把实时涨跌混搭到退回的昨收价（stale_close / derived_close / position_cache / missing）上。
    // 日期比较统一走 quoteDateCN，兼容 PG Date 对象、UTC/ISO 时间戳并固定上海时区（避免 String(Date).slice 变 'Fri Sep 25'）。
    const changeMarkets = preloadedQuotes ? preloadedQuotes.changeMarkets : await positionChangeMarketsForToday(todayCN());
    if (changeMarkets.CN || changeMarkets.HK) {
      const changeToday = preloadedQuotes ? preloadedQuotes.changeToday : todayCN();
      // 所有持仓一次批量取行情，避免按证券逐只访问上游；若外层刚为盘中缺缓存预热过（含超时/失败），直接复用不再重复发请求。
      // 若仅对 pendingCodes 做了部分预热，则补读其余已缓存代码并合并，不重复打上游。
      try {
        let quotes = null;
        if (preloadedQuotes) {
          if (preloadedQuotes.timedOut) {
            quotes = null;
          } else if (preloadedQuotes.partialPrewarm) {
            const missingForChange = codes.filter(c => !Object.prototype.hasOwnProperty.call(preloadedQuotes.quotes || {}, c));
            const extra = await readCachedQuotesAsMap(missingForChange, changeToday);
            quotes = { ...extra, ...(preloadedQuotes.quotes || {}) };
          } else {
            quotes = preloadedQuotes.quotes;
          }
        } else {
          quotes = await fetchQuotesByCodes(codes, { caller: 'route:/api/accounts/holdings' });
        }
        if (quotes) {
          const nowMs = Date.now();
          result.positions.forEach(p => {
            if (!p || !p.code) return;
            const market = holdingMarketOf(p);
            if (!changeMarkets[market]) return;
            const q = quotes[p.code];
            if (!canBindPositionChange(p, q, { market, changeToday, nowMs })) return;
            result.changes[p.code] = Number(q.change);
          });
        }
      } catch (e) {
        console.warn('[accounts] attach intraday changes failed:', e && e.message ? e.message : e);
      }
    }
    // 附加可转债估值对照表（仅取可转债 6 位代码，一次批量查询；失败不影响持仓加载）
    try {
      const bondCodes = codes
        .map(c => String(c || '').trim().replace(/\.(SH|SZ|BJ|HK|US)$/i, ''))
        .filter(c => /^\d{6}$/.test(c));
      result.valuation_map = bondCodes.length ? await getValuationByCodes(bondCodes) : {};
    } catch (e) {
      result.valuation_map = {};
    }
    // 附加真实昨收价（取自 daily_prices 上一交易日），供前端拆分「股价影响」时消除行情涨跌幅精度误差
    try {
      const today = todayCN();
      const navs = Array.isArray(result.navHistory) ? result.navHistory : [];
      let previousDate = navs.length >= 2 ? String(navs[navs.length - 2].date).slice(0, 10) : null;
      if (navs.length < 2) {
        try {
          const recent = await accountsRepository.listRecentNavDates({ username: req.session.user, accountName: name, limit: 2 });
          if (recent[1]) previousDate = recent[1].date;
        } catch (_) {}
      }
      const prevRows = await accountsRepository.listDailyPricesAt({
        username: req.session.user, accountName: name, date: previousDate || today, codes,
      });
      const previousPrices = {};
      prevRows.forEach(r => { previousPrices[r.code] = Number(r.price); });
      result.previousPrices = previousPrices;
      result.previousPricesDate = previousDate || today;
      result.previousPricesComplete = codes.every(code => Number.isFinite(previousPrices[code]));
    } catch (e) {
      result.previousPrices = {};
    }
  }
  return result;
}

router.get('/data/:name', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const name = req.params.name;
  const scope = String(req.query.scope || '').toLowerCase();
  if (scope === 'summary') {
    const summary = await loadAccountSummary(req.session.user, name);
    // 12.3 B：摘要响应还包含行情/汇率/业务日决定的统一估值结果，账户分版本不能覆盖这些变化。
    // 直接以完整响应内容生成私有 ETag：任何字段（报价、汇率、日期、估值、现金、版本）变化都会失效，内容不变仍可 304。
    const versionBasis = 'summary|' + JSON.stringify(summary);
    if (applyPrivateCache(req, res, versionBasis)) return;
    return res.json(summary);
  }
    // 12.3 B 持仓精简投影：只返回持仓、统一估值、现金、参考价、涨跌、版本与来源证据，
  // 不读取交易明细、完整净值历史、指数历史，也不计算归因与历史业绩；历史图与归因由完整读取按需补齐。
  if (scope === 'holdings') {
    const cacheOnly = String(req.query.cacheOnly || '') === '1';
    const { result: summary, preloadedQuotes } = await loadAccountWithIntradayQuotes(req, name, loadAccountSummary, { cacheOnly });
    const holdings = await attachHoldingViewExtras(req, name, summary, preloadedQuotes);
    delete holdings.summary;
    delete holdings.trades;
    delete holdings.navHistory;
    delete holdings.cashFlows;
    delete holdings.positionSnapshots;
    delete holdings.indexHistory;
    holdings.scope = 'holdings';
    holdings.accountId = holdings.accountId || (req.accountMeta && req.accountMeta.id) || null;
    res.set('Cache-Control', 'private, no-cache');
    return res.json(holdings);
  }
  // 2026-12-28 Item 05：收益曲线按时间范围按需读取（不返回全量交易与持仓快照）
  if (scope === 'returns') {
    const full = await loadAccountData(req.session.user, name);
    const range = String(req.query.range || 'all').toLowerCase();
    const fromParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : null;
    const toParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : null;
    const daysMap = { '1m': 31, '3m': 93, '6m': 186, '1y': 366, '3y': 1096 };
    let cutoff = fromParam;
    if (!cutoff && daysMap[range]) {
      const d = new Date();
      d.setDate(d.getDate() - daysMap[range]);
      cutoff = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(d);
    }
    const filterByRange = (arr) => (Array.isArray(arr) ? arr : []).filter((row) => {
      const day = String(row && row.date || '').slice(0, 10);
      if (cutoff && day && day < cutoff) return false;
      if (toParam && day && day > toParam) return false;
      return true;
    });
    res.set('Cache-Control', 'private, no-cache');
    return res.json({
      scope: 'returns',
      accountId: full.accountId || (req.accountMeta && req.accountMeta.id) || null,
      version: full.version,
      posVersion: full.posVersion,
      tradeVersion: full.tradeVersion,
      navVersion: full.navVersion,
      cashflowVersion: full.cashflowVersion,
      range,
      navHistory: filterByRange(full.navHistory),
      performanceHistory: filterByRange(full.performanceHistory),
      navReturnTotals: full.navReturnTotals || {},
      indexHistory: filterByRange(full.indexHistory),
      navAttribution: full.navAttribution || null,
    });
  }
  // 2026-12-28 Item 05：交易与现金流按页按需读取
  if (scope === 'trades') {
    const full = await loadAccountData(req.session.user, name);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.max(1, Math.min(200, parseInt(req.query.pageSize, 10) || 50));
    const allTrades = Array.isArray(full.trades) ? full.trades : [];
    const total = allTrades.length;
    const start = (page - 1) * pageSize;
    res.set('Cache-Control', 'private, no-cache');
    return res.json({
      scope: 'trades',
      accountId: full.accountId || (req.accountMeta && req.accountMeta.id) || null,
      version: full.version,
      posVersion: full.posVersion,
      tradeVersion: full.tradeVersion,
      navVersion: full.navVersion,
      cashflowVersion: full.cashflowVersion,
      page,
      pageSize,
      total,
      hasMore: start + pageSize < total,
      trades: allTrades.slice(start, start + pageSize),
      cashFlows: Array.isArray(full.cashFlows) ? full.cashFlows : [],
    });
  }
  const cacheOnly = String(req.query.cacheOnly || '') === '1';
  const { result, preloadedQuotes } = await loadAccountWithIntradayQuotes(req, name, loadAccountData, { cacheOnly });
  await attachHoldingViewExtras(req, name, result, preloadedQuotes);
  res.json(result);
}));

// 只读归因接口：页面或审计工具可单独读取后端统一归因结果。
router.get('/nav/attribution/:name', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const name = req.params.name;
  const result = await loadAccountData(req.session.user, name);
  res.set('Cache-Control', 'private, no-cache');
  res.json({
    ok: true,
    accountId: result.accountId || (req.accountMeta && req.accountMeta.id) || null,
    versions: {
      version: result.version,
      posVersion: result.posVersion,
      tradeVersion: result.tradeVersion,
      navVersion: result.navVersion,
      cashflowVersion: result.cashflowVersion,
    },
    attribution: result.navAttribution || { complete: false, reason: 'not_available' },
  });
}));

// ========== DATA-01 阶段二：快照导入专用接口（替代 PUT /api/data/:name?restore=true 整包写） ==========
// 逻辑集中在此 helper，前端导入与历史兼容调用统一走这里：强制全量覆盖全部数据集、跳过版本校验。
async function doImportSnapshot(username, accountName, body) {
  const v = validateAccountData(body);
  if (!v.ok) return { status: 400, error: '数据校验失败：' + v.msg };
  const currentVersion = await accountsRepository.readAccountVersion({ username, accountName });
  try {
    const r = await saveAccountData(username, accountName, body, currentVersion, null, null);
    // 导入后补齐「持仓基准快照 + 缺失行情」：入队受管任务，由统一 Runner 执行与续批。
    // 2026-10-30 复查修复两处：①以前直接在请求里同步补基准，SQL 报错被 catch 吞成一行日志，
    // 功能等于没生效；②补价 fire-and-forget，超过批次上限的证券被静默丢弃，没有剩余记录
    // 也没有下次执行时间。改走任务后，剩余、失败阶段和下次时间都持久化在槽位里，
    // 导入响应仍然不受影响（入队失败只记日志，不阻塞保存结果）。
    let queued = null;
    try {
      const slot = await require('../services/jobScheduleSlots').enqueueManualJob('account_price_backfill', {
        username,
        accountName,
        targetDate: require('../services/accountPriceBackfill').todayShanghai(),
      });
      queued = slot ? { slotId: slot.slot_id, jobCode: 'account_price_backfill' } : null;
      if (!queued) console.warn('[accounts] 导入后补齐任务未入队（job 定义不可用）');
    } catch (error) {
      console.error('[accounts] 导入后补齐任务入队失败:', error && error.message);
    }
    return {
      status: 200,
      body: {
        ok: true,
        version: r.version,
        posVersion: r.posVersion,
        tradeVersion: r.tradeVersion,
        navVersion: r.navVersion,
        cashflowVersion: r.cashflowVersion,
        skipped: r.skipped || [],
        backfillQueued: queued
      }
    };
  } catch (e) {
    if (e && e.conflict) return { status: 409, error: e.message };
    throw e;
  }
}

router.put('/data/:name', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  // 阶段三下线 saveData：日常与恢复整包写入统一走 POST /api/accounts/:name/import-snapshot
  return res.status(410).json({ error: '全量保存已下线，请刷新页面使用新版局部接口或快照导入功能' });
}));

// 快照导入：全量覆盖账户全部数据集（持仓/交易/现金流/净值/设置），跳过版本校验，按当前库版本强制覆盖。
// 鉴权：本人账户归属校验 + 限频；数据校验失败 400；导入后返回最新版本号供前端同步。
router.post('/accounts/:name/import-snapshot', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '导入过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const accountName = req.params.name;
  const r = await doImportSnapshot(req.session.user, accountName, req.body);
  if (r.status !== 200) return res.status(r.status).json({ error: r.error });
  res.json(r.body);
}));

// 晚录入交易 → 历史净值精确回填：从 fromDate 起重算该账户 nav_history（幂等 upsert）。
// 鉴权：本人账户归属校验；限频：每分钟最多 10 次，防误刷。
router.post('/data/:name/recompute-nav', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'recompute', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '回填过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const name = req.params.name;
  const fromDate = req.body && req.body.fromDate;
  if (!fromDate || !/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
    return res.status(400).json({ error: 'fromDate 格式应为 YYYY-MM-DD' });
  }
  let r;
  try {
    r = await recomputeNav(req.session.user, name, fromDate);
  } catch (error) {
    // 保留原异常语义：权限/授权失败不能被改写成普通 400；未知异常给通用提示。
    const status = Number(error && error.status) || 500;
    const message = status >= 500 ? '净值重算未完成，请稍后重试' : (error.message || '净值重算未完成');
    console.warn('[ledger] 净值重算未完成:', status);
    return res.status(status).json({ ok: false, status: 'failed', error: message, warnings: [] });
  }
  const body = {
    ok: !!(r && r.ok),
    status: r && r.status,
    reason: r && r.reason,
    days: (r && r.days) || 0,
    missingDates: (r && r.missingDates) || [],
    note: r && r.note,
    cashSettlement: r && r.cashSettlement,
    warnings: (r && r.warnings) || [],
  };
  if (r && r.error) body.error = r.error;
  if (!body.ok) {
    // 已知版本竞争/现金结算 partial：保留 409 语义并给出结构化提示；
    // 历史净值日期未闭合仍按原有非成功语义返回 400。
    const cashPending = body.status === 'pending' && /^cash_settlement_/.test(String(body.reason || ''));
    const settlementStatus = Number(body.cashSettlement && body.cashSettlement.httpStatus) || 409;
    let error = '净值重算仍有日期未闭合';
    if (cashPending) {
      if (body.reason === 'cash_settlement_failed') {
        error = '净值重算待完成：现金收益结算失败，请稍后重试';
      } else if (body.reason === 'cash_settlement_partial') {
        error = '净值重算待完成：现金收益结算仍有未闭合项，请稍后重试';
      } else {
        error = '净值重算待完成：现金收益结算遇版本竞争，请稍后重试';
      }
    }
    const statusCode = cashPending
      ? (body.reason === 'cash_settlement_failed' ? Math.max(400, settlementStatus) : 409)
      : 400;
    return res.status(statusCode).json({ ...body, error });
  }
  res.json(body);
}));

// 2026-11-30 权限二期 A10：账户 JSON 迁移属补录/覆盖类数据运维动作，按 jobs.backfill 判定（不再走 ops.manage 旧口径）；
// 并校验账号状态与会话版本），不再在此重复实现第二套逻辑（AUTH-03）。

// 一次性手动触发：把 account_data JSON 里残留的净值/持仓/交易/现金流合并进结构化表（幂等，不覆盖已有）。
// 2026-08-03 架构整改（报告 3.4）：迁移只能执行一次——已归档账户（data_source_version=2）不再回灌，
// 防止"用户删除的数据被 /migrate-json 再次导入"。全局数据运维任务，仅管理员可调，记录操作人。
router.post('/migrate-json', requireLogin, requirePermission('jobs.backfill'), asyncHandler(async (req, res) => {
  console.log('[migrate-json] 操作人:', req.session.user, '时间:', new Date().toISOString());
  const r = await migrateToStructured();
  res.json({ ok: true, ...r });
}));

// ========== 账户生命周期（2026-08-03 架构整改，报告 3.6/3.7/阶段四） ==========
// 删除/重命名均走 db 层 deleteAccountData / renameAccountData（单事务覆盖业务表 + 兼容 JSON +
// users.accounts 列表同步），路由仅做参数校验与鉴权，事务逻辑与测试共用同一真实实现。

// 删除账户：单事务删除该账户全部允许删除的业务数据 + 账户元数据 + users.accounts 列表项
router.delete('/accounts/:name', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const name = req.params.name;
  try {
    await deleteAccountData(req.session.user, name);
    res.json({ ok: true });
  } catch (e) {
    if (e && (e.status === 409 || e.conflict)) {
      return res.status(409).json({ error: e.conflict || e.message, requestId: req.requestId || null });
    }
    res.status(500).json({ error: e.message, requestId: req.requestId || null });
  }
}));

// 重命名账户：单事务内把所有业务表（含换股结算）+ 账户元数据 + users.accounts 列表改为新名
router.post('/accounts/:name/rename', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const oldName = req.params.name;
  const newName = (req.body && req.body.newName) || '';
  if (!isValidAccountName(newName)) return res.status(400).json({ error: '新账户名含非法字符或长度不合法' });
  if (newName === oldName) return res.json({ ok: true });
  try {
    const r = await renameAccountData(req.session.user, oldName, newName);
    if (r.conflict) return res.status(r.status || 409).json({ error: r.conflict, requestId: req.requestId || null });
    res.json({ ok: true, accountId: r.accountId || null });
  } catch (e) {
    res.status(500).json({ error: e.message, requestId: req.requestId || null });
  }
}));

// 导出持仓为 Excel
router.get('/export/:name', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  try {
    const name = req.params.name;
    const result = await loadAccountData(req.session.user, name);

    // 导出与页面同源：行装配交给纯函数，缺价、部分金额与比例口径都在里面统一处理。
    const exported = buildPositionExport(result);
    const rows = exported.rows;
    const complete = exported.complete;
    const missingCodes = exported.missingCodes;

    var wb = new ExcelJS.Workbook();
    var ws = wb.addWorksheet('Sheet1');
    ws.columns = [{ width: 10 }, { width: 14 }, { width: 20 }, { width: 12 }, { width: 12 }, { width: 14 }, { width: 10 }, { width: 8 }, { width: 10 }];
    ws.addRows(rows);

    var buf = await wb.xlsx.writeBuffer();
    // 让调用方也能从响应头判断完整性，而不是只看表格里的数字。
    res.setHeader('X-Valuation-Complete', complete ? 'true' : 'false');
    res.setHeader('X-Valuation-Missing-Codes', missingCodes.join(','));
    res.setHeader('X-Valuation-Fx-Missing-Codes', exported.fxMissingCodes.join(','));
    res.setHeader('X-Hk-Rate-Confirmed', result.hkRateConfirmed === true ? 'true' : 'false');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="export.xlsx"');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

// ========== 每日收盘价记录 ==========
// 2026-11-15 统一估值合同（方案第 8 节）：收盘事实只能由服务端收盘任务产出，
// 浏览器自报价格不再成为权威。旧客户端仍会调用本接口，返回明确 409 和升级提示，
// 不写入任何候选或正式日价（鉴权与账户归属检查在此之前已执行）。
router.post('/daily-prices/:name', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  return res.status(409).json({
    error: '收盘价已改由服务端收盘任务统一写入，浏览器写入通道已关闭；请刷新页面使用最新版本',
    code: 'DAILY_PRICE_WRITE_RETIRED',
    upgradeRequired: true,
    replacement: 'market_close_task',
  });
}));

// ========== 历史净值备份/还原/清理（导入前自动拍快照，误导入可一键还原） ==========
// ⚠️ 2026-08-03 修复：必须操作真实数据源 nav_history 表（页面读取来源），而非 account_data.data JSONB
//    （旧实现导致"接口成功但刷新无变化"）。逻辑集中在 db 层 backupNavHistory/restoreNavHistory/clearNavHistory。

// 备份当前 nav_history 到 nav_history_backup（导入前调用）
router.post('/accounts/:name/backup-nav-history', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '备份过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const name = req.params.name;
    const r = await backupNavHistory(req.session.user, name);
    res.json(r);
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 清理历史数据（按模式）：invested-only 清空投入本金字段让公式回算；before-date 删除某日期前（含）
router.post('/accounts/:name/clear-nav-history', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '清理过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const name = req.params.name;
    const { mode, beforeDate } = req.body || {};
    const r = await clearNavHistory(req.session.user, name, mode, beforeDate);
    res.json(r);
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 一键还原：校验备份存在，将 nav_history_backup 写回 nav_history 表，并提升 version
router.post('/accounts/:name/restore-nav-history', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '还原请求过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const name = req.params.name;
    const r = await restoreNavHistory(req.session.user, name);
    res.json(r);
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 查看备份信息（前端按钮显示"备份时间"；无备份时 hasBackup=false）
router.get('/accounts/:name/nav-history-backup-info', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  try {
    const name = req.params.name;
    const row = await accountsRepository.readNavBackupInfo({ username: req.session.user, accountName: name });
    if (!row || !row.at) return res.json({ hasBackup: false });
    res.json({ hasBackup: true, at: row.at, rows: row.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

// ========== 阶段二局部接口：替换 saveData 全量保存 ==========

// 2-5 行情价格批量更新：PATCH /api/positions/prices
// body={ prices: [{ code, price }], account }
// 2026-11-15 统一估值合同：本接口只维护“兼容持仓价”缓存，不再是正常证券的估值权威；
// 当前资产与涨跌一律由服务端 effectivePrice 解析，客户端价格不写入 daily_prices。
router.patch('/positions/prices', requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const prices = req.body && req.body.prices;
  if (!Array.isArray(prices) || prices.length === 0) return res.status(400).json({ error: '缺少 prices 数组' });
  // 取当前账户（前端通过 currentAccount 全局变量传入 account 字段）
  const accountName = req.body.account;
  if (!accountName) return res.status(400).json({ error: '缺少 account' });
  const username = req.session.user;
  try {
    // 乐观锁（2026-08-04）：版本不一致 → 409
    const version = await withTransaction(async tx => {
      await tradeLedger.checkVersionInTxn(tx, username, accountName, req.query.version);
      for (const p of prices) {
        if (!p.code || p.price == null) continue;
        await accountsRepository.updatePositionPrice({ price: round(p.price, 4), username, accountName, code: p.code }, tx);
      }
      // 提升 pos_version + 总版本（RETURNING 返回新版本号供前端同步，2026-08-04 第二轮修复）
      const upV = await accountsRepository.bumpPositionVersion({ username, accountName }, tx);
      return upV.rows[0] ? Number(upV.rows[0].version) : null;
    });
    // compatCacheOnly：明确告知调用方这里写的是兼容缓存，不是收盘事实。
    res.json({ ok: true, version, compatCacheOnly: true });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 2-4 持仓资料修改：PATCH /api/positions/:id/meta
// body={ name?, type?, subtype?, note? }
router.patch('/positions/:id/meta', function validatePositionId(req, res, next) {
  if (!/^\d{1,18}$/.test(String(req.params.id || ''))) return res.status(400).json({ error: '持仓编号无效' });
  next();
}, requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const posId = req.params.id;
  if (!posId) return res.status(400).json({ error: '缺少 position id' });
  const accountName = req.body.account;
  if (!accountName) return res.status(400).json({ error: '缺少 account' });
  const username = req.session.user;
  const patch = {};
  for (const f of ['name', 'type', 'market', 'subtype', 'note']) {
    if (req.body[f] !== undefined) patch[f] = req.body[f];
  }
  if (patch.subtype !== undefined) {
    const classifyCode = require('../../public/js/code-classify');
    if (patch.market === undefined && ['沪市', '深市', '京市', '港股', '美股'].includes(String(patch.subtype).trim())) {
      patch.market = String(patch.subtype).trim();
    }
    patch.subtype = classifyCode.normalizeSubtype(patch.subtype);
  }
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: '没有要修改的字段' });
  try {
    // 乐观锁（2026-08-04）：版本不一致 → 409
    const version = await withTransaction(async tx => {
      await tradeLedger.checkVersionInTxn(tx, username, accountName, req.query.version);
      await accountsRepository.updatePositionFields({ username, accountName, posId, patch }, tx);
      const upV = await accountsRepository.bumpPositionVersion({ username, accountName }, tx);
      return upV.rows[0] ? Number(upV.rows[0].version) : null;
    });
    res.json({ ok: true, version });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 2-1 账户设置/税费/汇率：PATCH /api/accounts/:name/settings
// body={ cashBase?, hkRate?, feeSettings?, cashType?, cashSubtype? }
router.patch('/accounts/:name/settings', requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const name = req.params.name;
  const username = req.session.user;
  // 只收集本次要改的字段，列名白名单在数据层
  const patch = {};
  if (req.body.cashBase !== undefined) patch.cash_base = round(req.body.cashBase, 2);
  if (req.body.hkRate !== undefined) patch.hk_rate = round(req.body.hkRate, 6);
  if (req.body.feeSettings !== undefined) {
    patch.fee_settings = typeof req.body.feeSettings === 'object' ? JSON.stringify(req.body.feeSettings) : req.body.feeSettings;
  }
  if (req.body.cashType !== undefined) patch.cash_type = req.body.cashType;
  if (req.body.cashSubtype !== undefined) patch.cash_subtype = req.body.cashSubtype;
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: '没有要修改的设置' });
  try {
    // 乐观锁（2026-08-04）：版本不一致 → 409
    const version = await withTransaction(async tx => {
      await tradeLedger.checkVersionInTxn(tx, username, name, req.query.version);
      await navImportRepository.updateAccountSettings({ username, accountName: name, patch }, tx);
      // 同步提升 account_data 总版本（并发乐观锁基准），RETURNING 返回新版本号供前端同步
      const upV = await navImportRepository.bumpAccountDataVersion({ username, accountName: name }, tx);
      return upV.rows[0] ? Number(upV.rows[0].version) : null;
    });
    if (req.body.hkRate !== undefined) {
      const globalRate = round(req.body.hkRate, 6);
      try {
        await withTransaction(async fxTx => {
          await navImportRepository.upsertHkdCnyRate({ rate: globalRate }, fxTx);
          await navImportRepository.syncLegacyAccountHkRate({ rate: globalRate }, fxTx);
        });
      } catch (fxErr) {
        console.warn('[accounts] 全局港币汇率同步失败（单账户设置已提交）:', fxErr.message);
      }
    }
    res.json({ ok: true, version });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 2-2 现金流新增：POST /api/accounts/:name/ledger/cash-flows
// cashFlow.id 由前端生成（幂等键）：重复提交同一 id 不新增第二条
router.post('/accounts/:name/ledger/cash-flows', requireLogin, asyncHandler(assertOwnership), requireVersion, asyncHandler(async (req, res) => {
  const name = req.params.name;
  const cf = req.body && req.body.cashFlow;
  if (!cf) return res.status(400).json({ error: '缺少 cashFlow' });
  try {
    const r = await tradeLedger.addCashFlow(req.session.user, name, cf, req.query.version);
    res.json({ ok: true, id: r.id, cash: r.cash, data: r.data });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 2-3 单日净值 UPSERT：PUT /api/nav/:date
// body={ nav, totalAsset?, invested?, account, fromDate? }
router.put('/nav/:date', requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const date = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '日期格式错误' });
  const accountName = req.body.account;
  if (!accountName) return res.status(400).json({ error: '缺少 account' });
  const username = req.session.user;
  const systemCalculated = req.body.calculationMode === 'system';
  if (systemCalculated && date !== todayCN()) return res.status(400).json({ error: '自动记录只能使用上海当日，历史日期由原后台Runner处理' });
  if (!systemCalculated && (!req.body.nav || isNaN(parseFloat(req.body.nav)))) return res.status(400).json({ error: '缺少有效净值' });
  const receiptDelta = Boolean(
    req.body.receiptDelta === true
    || (req.body.receiptCapabilities && req.body.receiptCapabilities.delta === true)
  );
  const rec = {
    calculationMode: systemCalculated ? 'system' : 'manual',
    date: date,
    nav: parseFloat(req.body.nav),
    totalAsset: req.body.totalAsset != null ? parseFloat(req.body.totalAsset) : null,
    invested: req.body.invested != null ? parseFloat(req.body.invested) : null,
    hkRate: req.body.hkRate != null ? parseFloat(req.body.hkRate) : null,
    snapshot_at: null,
    receiptToken: typeof req.body.receiptToken === 'string' ? req.body.receiptToken : null,
    receiptDelta,
  };
  try {
    // fromDate：编辑改日期时传旧日期，服务端事务内先删旧再写新（2026-08-04 阻断修复）
    // bumpVersion=true：前端主动保存净值，提升总版本（后台任务的 upsertNav 不提升）
    const saved = await upsertNav(username, accountName, rec, req.body.fromDate || null, req.query.version, true);
    // 12.3 C / 12.9 Item 06 精简回执：双方支持差量能力标识时仅返回目标日差量、受影响日期、版本与归因；
    // 旧客户端不传 receiptDelta 时仍按原 compact / full 合同返回，零破坏兼容。
    if (req.body.receipt === 'compact') {
      const receipt = (saved && saved.receipt) || await readNavSaveReceipt(username, accountName, date);
      const info = saved && saved.savedNavInfo ? saved.savedNavInfo : null;
      const baseReceipt = {
        mode: receiptDelta ? 'delta' : 'compact',
        calcPath: saved && saved.calcPath ? saved.calcPath : null,
        affectedDates: [receipt.date || date],
        status: receipt.status || (saved && saved.skipped ? 'skipped_protected' : 'saved'),
        date: receipt.date || date,
        versions: receipt.versions,
        row: receipt.row,
        valuationComplete: info ? info.valuationComplete : null,
        totalAssetComplete: info ? info.totalAssetComplete : null,
        hkRate: info ? info.hkRate : null,
        valuationAsOf: info ? info.valuationAsOf : null,
        navAttribution: saved && saved.navAttribution ? saved.navAttribution : null,
      };
      if (!receiptDelta) {
        baseReceipt.performanceHistory = saved && saved.performanceHistory ? saved.performanceHistory : null;
        baseReceipt.navReturnTotals = saved && saved.navReturnTotals ? saved.navReturnTotals : null;
      }
      return res.json({ ok: true, receipt: baseReceipt });
    }
    // 旧客户端：同步版本号 → 返回完整加载结果（含版本号）
    const result = await loadAccountData(username, accountName);
    res.json({ ok: true, data: result });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 12.3 C：单日净值回执查询（网络中断后核对服务端版本与当日记录，不触发完整账户读取，不重放写请求）。
router.get('/accounts/:name/nav/:date', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const date = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '日期格式错误' });
  const accountName = req.params.name;
  try {
    const receipt = await readNavSaveReceipt(req.session.user, accountName, date);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      receipt: {
        status: receipt.row ? 'present' : 'absent',
        date: date,
        versions: receipt.versions,
        row: receipt.row,
      },
    });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 2-3 单日净值删除：DELETE /api/nav/:date
// body={ account }
router.delete('/nav/:date', requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const date = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '日期格式错误' });
  const accountName = req.body.account;
  if (!accountName) return res.status(400).json({ error: '缺少 account' });
  const username = req.session.user;
  try {
    await withTransaction(async tx => {
      await tradeLedger.checkVersionInTxn(tx, username, accountName, req.query.version);
      const { rows: locked } = await navImportRepository.lockNavRow({ username, accountName, date }, tx);
      if (locked[0] && locked[0].isLocked === true && Number(locked[0].sourcePriority || 0) >= 100) {
        const e = new Error('券商导入快照已锁定，不能删除');
        e.status = 409;
        throw e;
      }
      await navImportRepository.deleteNavByDate({ username, accountName, date }, tx);
      await navImportRepository.bumpNavVersion({ username, accountName }, tx);
    });
    const result = await loadAccountData(username, accountName);
    res.json({ ok: true, data: result });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 2-7 历史净值批量导入：POST /api/nav/import
// body={ account, records: [{ date, nav, totalAsset, invested, cash }], mode?: 'replace'|'merge' }
router.post('/nav/import', requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '导入过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const accountName = req.body.account;
  if (!accountName) return res.status(400).json({ error: '缺少 account' });
  const username = req.session.user;
  const records = req.body.records;
  if (!Array.isArray(records) || records.length === 0) return res.status(400).json({ error: '缺少有效净值记录' });
  const requiredNumber = (value) => value == null || value === '' ? NaN : Number(value);
  const normalized = records.map((r) => ({
    date: String(r.date || '').slice(0, 10),
    nav: requiredNumber(r.nav),
    totalAsset: requiredNumber(r.totalAsset),
    invested: requiredNumber(r.invested),
    cash: r.cash == null || r.cash === '' ? null : Number(r.cash),
    hkRate: r.hkRate == null || r.hkRate === '' ? null : Number(r.hkRate)
  }));
  const bad = normalized.find((r) => !/^\d{4}-\d{2}-\d{2}$/.test(r.date) ||
    !Number.isFinite(r.nav) || r.nav < 0 || !Number.isFinite(r.totalAsset) || r.totalAsset < 0 ||
    !Number.isFinite(r.invested) || (r.cash != null && (!Number.isFinite(r.cash) || r.cash < 0 || r.cash > r.totalAsset)) ||
    (r.hkRate != null && (!Number.isFinite(r.hkRate) || r.hkRate <= 0)));
  if (bad) return res.status(400).json({ error: '权威导入必须包含合法的日期、净值、总资产和累计投入资金；现金可留空，但不能为负数或大于总资产' });
  // 券商导出可能同一天出现多条修订记录；按已有后写覆盖语义保留最后一行，避免整批导入失败。
  const byDate = new Map();
  normalized.forEach((r) => byDate.set(r.date, r));
  const normalizedRecords = [...byDate.values()];
  const duplicateCount = normalized.length - normalizedRecords.length;
  const minImportDate = normalizedRecords.reduce((m, r) => !m || r.date < m ? r.date : m, '');
  const maxImportDate = normalizedRecords.reduce((m, r) => r.date > m ? r.date : m, '');
  const importBatchId = String(req.body.importBatchId || crypto.randomUUID());
  const inputHash = crypto.createHash('sha256').update(JSON.stringify({ mode: req.body.mode || 'merge', records: normalizedRecords })).digest('hex');
  const accountIdRow = await accountsRepository.readAccountId({ username, accountName });
  const accountId = accountIdRow ? accountIdRow.id : null;
  let idempotentOutcome = null;
  let outcome = null;
  try {
    outcome = await withTransaction(async client => {
    // F01：批次号是全局主键。先确认它归谁所有，再谈任何业务写入。
    // 只按本账户查重会漏掉"这个 ID 已经属于别的账户"：插入被 ON CONFLICT DO NOTHING 静默跳过，
    // 代码继续写本账户净值，并在锚点分支按同一 ID 删掉别人的快照。
    const { rows: ownerRows } = await navImportRepository.findImportBatchOwner({ batchId: importBatchId }, client);
    const owner = ownerRows[0] || null;
    if (owner && (owner.username !== username || owner.accountName !== accountName)) {
      const e = new Error('importBatchId 已被其他账户占用，请重新发起导入');
      e.status = 409;
      throw e;
    }
    if (owner && owner.status === 'rolled_back') {
      // 已回滚批次不能复活：保留审计记录，本次必须用新批次号重新导入。
      const e = new Error('该导入批次已回滚，不能复用同一批次号，请重新导入以生成新批次');
      e.status = 409;
      throw e;
    }
    // F03：幂等只认仍然有效（status <> 'rolled_back'）的已提交结果。
    const { rows: oldBatch } = await navImportRepository.findImportBatch({ username, accountName, batchId: importBatchId, inputHash }, client);
    if (oldBatch[0]) {
      if (oldBatch[0].inputHash !== inputHash) {
        const e = new Error('importBatchId 已存在但内容不同，拒绝覆盖');
        e.status = 409;
        throw e;
      }
      // 幂等重试：内容一致则不再写入，事务按本次已读结果正常结束（等价于原 COMMIT 后返回）
      idempotentOutcome = {
        batchId: oldBatch[0].id,
        count: Number(oldBatch[0].rowCount || records.length),
      };
      return { deletedLegacyRows: null };
    }
    // 乐观锁（2026-08-04）：版本不一致 → 409；幂等重试已在上面无写入返回，不受旧版本影响。
    await tradeLedger.checkVersionInTxn(client, username, accountName, req.query.version);
    const { rows: currentNav } = await navImportRepository.listNavHistory({ username, accountName }, client);
    const hasStoredNumber = (value) => value != null && value !== '' && Number.isFinite(Number(value));
    const existingCashByDate = new Map(currentNav.filter((n) => hasStoredNumber(n.cashCny))
      .map((n) => [String(n.date || '').slice(0, 10), Number(n.cashCny)]));
    normalizedRecords.forEach((r) => {
      if (r.cash == null) r.cash = existingCashByDate.has(r.date) ? existingCashByDate.get(r.date) : 0;
    });
    // merge 仅补导更早历史时，保留库中较新的完整券商锚点。
    // 旧批次只补历史总资产/净值，不应为了一个不会生效的旧锚点强制要求整套历史持仓行情。
    const latestExistingAnchor = currentNav.filter((n) =>
      n.snapshotSource === 'imported' && n.isLocked !== false &&
      hasStoredNumber(n.cashCny) && hasStoredNumber(n.marketValueCny) &&
      hasStoredNumber(n.systemMarketValueAtSnapshot)
    ).reduce((latest, n) => {
      const date = String(n.date || '').slice(0, 10);
      return !latest || date > latest ? date : latest;
    }, '');
    const preserveExistingAnchor = req.body.mode !== 'replace' && latestExistingAnchor > maxImportDate;
    const { rows: posRows } = await navImportRepository.listPositionsForImport({ username, accountName }, client);
    const { rows: tradeRows } = await navImportRepository.listTradesForImport({ username, accountName }, client);
    const anchorPositions = preserveExistingAnchor ? [] : buildAnchorPositions(posRows, tradeRows, maxImportDate);
    const { rows: acctRows } = await navImportRepository.readAccountHkRate({ username, accountName }, client);
    const requestedAnchorDate = maxImportDate;
    const { rows: fxRows } = await navImportRepository.listFxRatesUntil({ date: requestedAnchorDate }, client);
    const fxAtDate = (date) => {
      let rate = 0;
      for (const row of fxRows) {
        const rowDate = row.rate_date instanceof Date
          ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(row.rate_date)
          : String(row.rate_date).slice(0, 10);
        if (rowDate <= date && Number(row.rate) > 0) rate = Number(row.rate);
      }
      return rate;
    };
    const anchorRecord = normalizedRecords.find((r) => r.date === requestedAnchorDate);
    const systemRate = anchorRecord && anchorRecord.hkRate > 0 ? anchorRecord.hkRate :
      (fxAtDate(requestedAnchorDate) || (acctRows[0] && Number(acctRows[0].hk_rate) > 0 ? Number(acctRows[0].hk_rate) : 0));
    const anchorPriceData = preserveExistingAnchor
      ? { prices: new Map(), priceDate: null }
      : await loadAnchorPrices(username, accountName, requestedAnchorDate, anchorPositions);
    const dayPrices = anchorPriceData.prices;
    const anchorPriceDate = anchorPriceData.priceDate;
    const missingCodes = [];
    if (!preserveExistingAnchor && requestedAnchorDate !== todayCN() && (!anchorPriceDate || anchorPositions.some((p) => Number(p.quantity) !== 0 && !(dayPrices.get(String(p.code)) > 0)))) {
      anchorPositions.forEach((p) => { if (Number(p.quantity) !== 0 && !(dayPrices.get(String(p.code)) > 0)) missingCodes.push(String(p.code)); });
      const e = new Error('历史导入日期缺少持仓收盘价，无法建立精确锚点：' + [...new Set(missingCodes)].join(', '));
      e.status = 422;
      throw e;
    }
    const isHkPos = (p) => require('../../public/js/code-classify').isHkMarketOrSubtype(p);
    if (!preserveExistingAnchor && anchorPositions.some((p) => Number(p.quantity) !== 0 && isHkPos(p)) && !(systemRate > 0)) {
      const e = new Error('历史导入日期缺少港币兑人民币汇率，无法建立精确锚点');
      e.status = 422;
      throw e;
    }
    const systemMarketValue = preserveExistingAnchor ? null : anchorPositions.reduce((sum, p) => {
      const quantity = Number(p.quantity) || 0;
      if (quantity === 0) return sum;
      const price = requestedAnchorDate === todayCN() ? (Number(p.price) || 0) : dayPrices.get(String(p.code));
      const mv = price * quantity;
      return sum + (isHkPos(p) ? mv * systemRate : mv);
    }, 0);
    const priorLatestCash = currentNav.length && currentNav[currentNav.length - 1].cashCny != null
      ? Number(currentNav[currentNav.length - 1].cashCny) : null;
    // 导入会把这批日期上的 nav 行改指向新批次，上一批次随之失去引用。
    // 但必须留着它：回滚按 backup_payload 恢复 nav 行（含旧 import_batch_id），那时还要用这套锚点。
    // 所以这里只记下「本次导入之前就已经没人引用」的批次，写完后清这批（方案 A2）。
    const staleSnapshotBatches = await navImportRepository.selectUnreferencedSnapshotBatches({ username, accountName }, client);
    // F01：必须回读实际写入的归属。DO NOTHING 在 ID 冲突时不报错但也不写，
    // 把「没抛异常」当「插入成功」会让后续写入建立在错误前提上。
    const insertedBatch = await navImportRepository.insertImportBatch(
      [importBatchId, username, accountName, minImportDate, maxImportDate, normalizedRecords.length, inputHash,
        JSON.stringify(currentNav), JSON.stringify({ systemRate, systemMarketValue, preservedAnchorDate: preserveExistingAnchor ? latestExistingAnchor : null })],
      client,
    );
    const insertedRow = insertedBatch.rows && insertedBatch.rows[0];
    if (!insertedRow || insertedRow.username !== username || insertedRow.accountName !== accountName) {
      const e = new Error('导入批次写入未取得归属，已取消本次导入（未写入任何业务数据）');
      e.status = 409;
      throw e;
    }
    // 全量替换模式：先清空再导入
    if (req.body.mode === 'replace') {
      await navImportRepository.deleteAllNav({ username, accountName }, client);
    }
    for (const r of normalizedRecords) {
      const brokerPositionValue = round(r.totalAsset - r.cash, 2);
      const isAnchor = !preserveExistingAnchor && r.date === maxImportDate;
      await navImportRepository.upsertImportedNav(
        [username, accountName, accountId, r.date, round(r.nav, 6), round(r.totalAsset, 2), round(r.invested, 2),
           `${r.date} 23:59:59`, round(r.hkRate != null && r.hkRate > 0 ? r.hkRate : (fxAtDate(r.date) || systemRate), 6),
          round(r.cash, 2), brokerPositionValue, isAnchor ? round(systemMarketValue, 2) : null,
          r.hkRate != null && r.hkRate > 0 ? round(r.hkRate, 6) : null, importBatchId,
          isAnchor ? (anchorPriceDate && anchorPriceDate !== requestedAnchorDate ? 'broker_previous_close' : 'broker_exact') : 'total_authoritative',
          JSON.stringify({
            source: 'broker_import',
            position_source_gap_cny: isAnchor ? round(brokerPositionValue - systemMarketValue, 2) : null,
            cash_replacement_delta_cny: isAnchor && priorLatestCash != null ? round(r.cash - priorLatestCash, 2) : null,
            position_price_date: isAnchor ? anchorPriceDate : null,
            position_price_fallback: isAnchor && anchorPriceDate && anchorPriceDate !== requestedAnchorDate ? 'previous_complete_close' : null
          }), inputHash],
        client, // 必须沿用事务连接：走池连接会与本事务已持有的 nav_history 行锁互相等待
      );
      if (isAnchor) {
        // 前一完整收盘日用于周末/行情未落库日时，把同一组价格固化到导入日，
        // 让后续归因查询仍能按导入日读取，并可被之后的真实收盘价覆盖。
        if (anchorPriceDate && anchorPriceDate !== requestedAnchorDate) {
          for (const p of anchorPositions) {
            const price = dayPrices.get(String(p.code));
            if (!(price > 0)) continue;
            await navImportRepository.upsertAnchorDailyPrice(
              [username, accountName, accountId, requestedAnchorDate, p.code, p.name || '', price,
                // 只对明确港股给 HK；其余交给仓储按代码长度兜底（5 位港股、6 位 A 股）。
                isHkPos(p) ? 'HK' : null], client,
            );
          }
        }
        // F01：删除也带账户范围，绝不按快照号裸删。
        await navImportRepository.deletePositionSnapshotsByBatch({ username, accountName, snapshotId: importBatchId }, client);
        for (const p of anchorPositions) {
          const price = maxImportDate === todayCN()
            ? (Number(p.price) || 0)
            : (dayPrices.get(String(p.code)) > 0 ? dayPrices.get(String(p.code)) : (Number(p.quantity) === 0 ? 0 : null));
          const fx = isHkPos(p) ? systemRate : 1;
          await navImportRepository.insertPositionSnapshot(
            [importBatchId, username, accountName, maxImportDate, p.code, Number(p.quantity) || 0,
              price, isHkPos(p) ? 'HKD' : 'CNY', fx,
              round(price * (Number(p.quantity) || 0) * fx, 2),
              anchorPriceDate && anchorPriceDate !== requestedAnchorDate ? 'system_previous_close' : 'system_daily_price'],
            client,
          );
        }
      }
    }
    // 清理历史孤儿批次：同一份文件反复导入时，以前每一轮都会留下整套没人引用的快照。
    // 判定与删除都排除基准行（source='manual_reconciliation'），它们的编号是 basis-…，
    // 天生不会被 import_batch_id 引用，按引用一刀切会删掉净值锚点。
    let deletedStaleSnapshots = 0;
    if (staleSnapshotBatches.length) {
      const removedStale = await navImportRepository.deletePositionSnapshotsByIds({ snapshotIds: staleSnapshotBatches }, client);
      deletedStaleSnapshots = removedStale.rowCount || 0;
      if (deletedStaleSnapshots > 0) {
        console.log('[accounts] 导入清理历史孤儿快照批次', staleSnapshotBatches.length, '个 /', deletedStaleSnapshots, '行');
      }
    }
    // 导入成功后，导入批次的最新日期之前只保留导入数据；清理旧的系统/手工快照，
    // 避免它们继续混入历史曲线或在后续刷新时被误当成有效历史。
    const { rowCount: deletedLegacyRows } = await navImportRepository.deleteLegacyNavRows({ username, accountName }, client);
    await navImportRepository.bumpNavVersion({ username, accountName }, client);
    return { deletedLegacyRows, deletedStaleSnapshots };
    });
  } catch (e) {
    const failureCategory = e && e.status === 409 ? 'conflict' : e && e.status === 403 ? 'permission_denied' : e && e.status >= 500 ? 'timeout' : 'validation_error';
    recordNavImportEvent(req, username, importBatchId || `fail-${Date.now()}`, 0, {
      result: 'failure', failureCategory, accountName,
    });
    return res.status(e.status || 500).json({ error: e.message });
  }
  if (idempotentOutcome) {
    const result = await loadAccountData(username, accountName);
    recordNavImportEvent(req, username, idempotentOutcome.batchId, idempotentOutcome.count, { accountName });
    return res.json({ ok: true, idempotent: true, batchId: idempotentOutcome.batchId, count: idempotentOutcome.count, data: result });
  }
  const result = await loadAccountData(username, accountName);
  recordNavImportEvent(req, username, importBatchId, normalizedRecords.length, { accountName });
  res.json({ ok: true, batchId: importBatchId, count: normalizedRecords.length, duplicates: duplicateCount, deletedLegacyRows: outcome.deletedLegacyRows, data: result });
}));

// 导入批次回滚：只允许回滚本账户已提交批次，恢复导入前的 nav_history 备份。
router.post('/nav/import/:batchId/rollback', requireLogin, asyncHandler(assertOwnership), requireVersion, rateLimit({ prefix: 'save', windowMs: 60000, max: 10, getKey: (r) => r.session.user || r.ip, message: '回滚过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  const accountName = req.body && req.body.account;
  const batchId = String(req.params.batchId || '');
  if (!accountName || !batchId) return res.status(400).json({ error: '缺少 account 或 batchId' });
  const username = req.session.user;
  try {
    const outcome = await withTransaction(async client => {
      await tradeLedger.checkVersionInTxn(client, username, accountName, req.query.version);
      const { rows: batches } = await navImportRepository.lockImportBatch({ batchId, username, accountName }, client);
      if (!batches[0]) {
        const e = new Error('导入批次不存在');
        e.status = 404;
        throw e;
      }
      if (batches[0].status === 'rolled_back') return { idempotent: true, rows: 0 };
    const backup = Array.isArray(batches[0].backup_payload) ? batches[0].backup_payload : [];
    const accountIdRow = await accountsRepository.readAccountId({ username, accountName }, client);
    const accountId = accountIdRow ? accountIdRow.id : null;
    await navImportRepository.deleteAllNav({ username, accountName }, client);
    await navImportRepository.deletePositionSnapshotsByAccountBatch({ username, accountName, batchId }, client);
    for (const n of backup) {
      await navImportRepository.restoreNavRow(
        [username, accountName, accountId, n.date, round(n.nav, 6), round(n.totalAsset, 2), n.invested == null ? null : round(n.invested, 2),
          n.snapshot_at || null, n.hkRate || null, n.cashCny == null ? null : round(n.cashCny, 2),
          n.marketValueCny == null ? null : round(n.marketValueCny, 2), n.systemMarketValueAtSnapshot == null ? null : round(n.systemMarketValueAtSnapshot, 2),
          n.brokerFxRate || null, n.snapshotSource || 'legacy', Number(n.sourcePriority || 10), n.importBatchId || null,
          n.calcStatus || 'complete', JSON.stringify(n.diagnostics || {}), n.isLocked === true, n.inputHash || null],
        client,
      );
    }
    await navImportRepository.markImportBatchRolledBack({ batchId }, client);
    await navImportRepository.bumpNavVersion({ username, accountName, initialNavVersion: 1 }, client);
    return { idempotent: false, rows: backup.length };
    });
    if (outcome.idempotent) {
      return res.json({ ok: true, idempotent: true, data: await loadAccountData(username, accountName) });
    }
    res.json({ ok: true, batchId, rows: outcome.rows, data: await loadAccountData(username, accountName) });
  } catch (e) {
    respondRouteError(res, e);
  }
}));

// 导入预览：只校验字段和历史锚点输入，不写入任何业务表。
router.post('/nav/import/preview', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  const accountName = req.body && req.body.account;
  const records = req.body && req.body.records;
  if (!accountName || !Array.isArray(records) || records.length === 0) return res.status(400).json({ error: '缺少 account 或 records' });
  const toNum = v => v == null || v === '' ? NaN : Number(v);
  const normalized = records.map(r => ({ date: String(r.date || '').slice(0, 10), nav: toNum(r.nav), totalAsset: toNum(r.totalAsset), invested: toNum(r.invested), cash: toNum(r.cash) }));
  const bad = normalized.find(r => !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !Number.isFinite(r.nav) || !Number.isFinite(r.totalAsset) || !Number.isFinite(r.invested) || !Number.isFinite(r.cash) || r.cash < 0 || r.cash > r.totalAsset);
  if (bad) return res.status(400).json({ error: '必须包含合法的日期、净值、总资产、累计投入资金和现金；现金不能大于总资产' });
  const maxDate = normalized.reduce((m, r) => !m || r.date > m ? r.date : m, '');
  const positions = await accountsRepository.listPositionsForNavPreview({ username: req.session.user, accountName });
  const previewTrades = await accountsRepository.listTradesForNavPreview({ username: req.session.user, accountName });
  const unresolvedTradeIds = previewTrades.filter((t) => String(t.quote_currency || '').toUpperCase() === 'HKD' && t.amount_cny == null).map((t) => t.code).slice(0, 20);
  const anchorPositions = buildAnchorPositions(positions, previewTrades, maxDate);
  const fx = await accountsRepository.listHkdCnyRatesUntil({ date: maxDate });
  const fxAtDate = (date) => {
    let rate = 0;
    for (const row of fx) {
      const rowDate = row.rate_date instanceof Date ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(row.rate_date) : String(row.rate_date).slice(0, 10);
      if (rowDate <= date && Number(row.rate) > 0) rate = Number(row.rate);
    }
    return rate;
  };
  const systemRate = fxAtDate(maxDate);
  const anchorPriceData = await loadAnchorPrices(req.session.user, accountName, maxDate, anchorPositions);
  const priceMap = anchorPriceData.prices;
  const anchorPriceDate = anchorPriceData.priceDate;
  const missingCodes = anchorPositions.filter(p => Number(p.quantity) !== 0 && maxDate !== todayCN() && (!anchorPriceDate || !(priceMap.get(String(p.code)) > 0))).map(p => String(p.code));
  const isHkPosPreview = (p) => require('../../public/js/code-classify').isHkMarketOrSubtype(p);
  const missingFx = anchorPositions.some(p => Number(p.quantity) !== 0 && isHkPosPreview(p)) && !(systemRate > 0);
  const systemMarketValue = missingCodes.length || missingFx ? null : anchorPositions.reduce((s, p) => {
    const quantity = Number(p.quantity) || 0;
    if (quantity === 0) return s;
    const price = maxDate === todayCN() ? Number(p.price) || 0 : priceMap.get(String(p.code));
    return s + price * quantity * (isHkPosPreview(p) ? systemRate : 1);
  }, 0);
  const inputHash = crypto.createHash('sha256').update(JSON.stringify({ mode: req.body.mode || 'merge', records: normalized.map(r => ({ ...r, hkRate: null })) })).digest('hex');
  res.json({ ok: true, rowCount: normalized.length, rangeStart: normalized.reduce((m, r) => !m || r.date < m ? r.date : m, ''), rangeEnd: maxDate, inputHash, systemMarketValueAtSnapshot: systemMarketValue, calcStatus: systemMarketValue == null || unresolvedTradeIds.length ? 'data_incomplete' : 'ready', missingCodes: [...new Set(missingCodes)], missingFx, unresolvedTradeIds, positionPriceDate: anchorPriceDate, positionPriceFallback: anchorPriceDate && anchorPriceDate !== maxDate ? 'previous_complete_close' : null });
}));

// 管理员判定已统一收敛到 server/middleware/auth.js（AUTH-03），accounts 路由不再保留第二套逻辑。

router.loadAccountWithIntradayQuotes = loadAccountWithIntradayQuotes;
router.attachHoldingViewExtras = attachHoldingViewExtras;
router.canBindPositionChange = canBindPositionChange;
module.exports = router;

// @test-tier: pure
// 线上反馈 #300、#302、#304、#305 专项回归（走真实视图渲染、服务注入与 Express 路由接缝）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const express = require('express');
const { withExpressBridge } = require('./helpers/regression-harness');

const ROOT = path.join(__dirname, '..', '..');

function loadStockSelectionDom(htmlBody) {
  const view = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stock-selection.js'), 'utf8');
  const dom = new JSDOM(`<!doctype html><html><body>${htmlBody}</body></html>`, { pretendToBeVisual: true });
  const context = {
    window: dom.window,
    document: dom.window.document,
    fmtMoney: (n, ccy) => (ccy === 'HKD' ? 'HK$' : '¥') + Number(n).toFixed(2),
    escapeHtml: s => String(s),
  };
  vm.createContext(context);
  vm.runInContext(view, context);
  return { dom, context };
}

test('#300 选股候选与组合列表展示总市值（原币种标注、缺失显示—）且操作列使用带无障碍标签的紧凑图标按钮', () => {
  const { dom, context } = loadStockSelectionDom('<div id="ss-candidates"></div><div id="ss-portfolio"></div>');
  const hkCandidate = {
    instrumentId: 101,
    code: '00819.HK',
    name: '天能动力',
    selectionOrder: 1,
    industry: { code: 'I', name: '工业', system: 'SW', version: '2021' },
    currentPrice: 2.87,
    priceCurrency: 'HKD',
    totalMarketCap: 3250000000,
    totalMarketCapCurrency: 'HKD',
    roe: 8.48,
    roa: 3.01,
    currentPb: 0.162,
    historicalPbMin: 0.1,
    historicalPbMax: 0.9,
    pbPositiveExtremaRatio: 9,
    pbPercentile: 12.3,
    currentPe: 3.14,
    pbPeProduct: null,
    dividendYield: 0.125,
    equityCny: 16000000000,
    pbRank: 1,
    peRank: 2,
    dividendRank: 3,
    totalScore: 6,
    filterStatus: 'PASS',
    personalExclusionReasons: ['user_excluded_instrument'],
    exclusionReasons: [],
  };
  const cnMissingCap = {
    ...hkCandidate,
    instrumentId: 102,
    code: '600000.SH',
    name: '浦发银行',
    selectionOrder: 2,
    priceCurrency: 'CNY',
    totalMarketCap: null,
    totalMarketCapCurrency: 'CNY',
    personalExclusionReasons: [],
  };
  context.ssRenderCandidates({
    viewMode: 'realtime',
    strategyCode: 'investment_essentials_adapted_v2',
    candidates: [hkCandidate, cnMissingCap],
    candidateTotal: 2,
  });

  const candRoot = dom.window.document.getElementById('ss-candidates');
  assert.ok(candRoot.querySelector('thead').textContent.includes('总市值'), '候选列表表头必须含总市值列');
  const rows = candRoot.querySelectorAll('tbody tr');
  assert.equal(rows.length, 2);
  assert.ok(rows[0].textContent.includes('32.50 亿港元'), '港股总市值按亿港元标注');
  assert.ok(rows[1].textContent.includes('—'), '缺失总市值显示破折号');

  const hkActions = rows[0].querySelectorAll('.ss-row-action-icon');
  assert.equal(hkActions.length, 2, '每行应有 2 个紧凑图标操作按钮');
  assert.equal(hkActions[0].getAttribute('data-ss-action'), 'restore-instrument');
  assert.ok(hkActions[0].classList.contains('ss-row-action-on'), '已排除股票恢复按钮须高亮');
  assert.ok(/恢复股票/.test(hkActions[0].getAttribute('aria-label') || ''), '须保留无障碍标签');
  assert.equal(hkActions[1].getAttribute('data-ss-action'), 'exclude-industry');
  assert.ok(/排除行业/.test(hkActions[1].getAttribute('aria-label') || ''), '行业操作须保留无障碍标签');
  assert.ok(rows[0].querySelector('td.ss-col-actions'), '操作单元格须标记 ss-col-actions');

  context.ssRenderPortfolio({
    portfolio: {
      members: [{
        instrumentId: 103,
        slotNo: 1,
        code: '601919.SH',
        name: '中远海控',
        industryName: '交通运输',
        industryCode: 'JT',
        industrySystem: 'SW',
        industryVersion: '2021',
        currentPrice: 14.5,
        priceCurrency: 'CNY',
        totalMarketCap: 230000000000,
        totalMarketCapCurrency: 'CNY',
        roe: 12.5,
        roa: 6.2,
        currentPb: 0.98,
        pbPercentile: 25.4,
        currentPe: 6.1,
        dividendYield: 0.08,
        debtToAssetRatio: 0.45,
        latestProfitYoy: 0.12,
        latestProfitPeriodEnd: '2026-09-30',
        issuerDuplicate: false,
      }],
      positionRatio: 1,
      selectedCount: 1,
      slots: 30,
      unfilledSlots: 29,
      equityWeightInMarketBudget: 1,
      cashWeightInMarketBudget: 0,
      industryBreakdown: [],
      changes: null,
    },
  });
  const pfRoot = dom.window.document.getElementById('ss-portfolio');
  assert.ok(pfRoot.querySelector('thead').textContent.includes('总市值'), '组合表头必须含总市值列');
  assert.ok(pfRoot.querySelector('tbody tr').textContent.includes('2300.00 亿元'), 'A 股总市值按亿元人民币标注');
});

test('#300 attachCandidateExtras 透传 totalMarketCap 与币种且不破坏 Graham 已有市值', async () => {
  const repo = require('../repositories/stockSelectionRepository');
  const service = require('../services/stockSelectionService');
  const originals = {
    loadCandidateIndicatorAnnual: repo.loadCandidateIndicatorAnnual,
    loadCandidatePbPercentiles: repo.loadCandidatePbPercentiles,
    loadCandidateLatestCloses: repo.loadCandidateLatestCloses,
    loadCandidateLatestMarketCaps: repo.loadCandidateLatestMarketCaps,
  };
  try {
    repo.loadCandidateIndicatorAnnual = async () => [];
    repo.loadCandidatePbPercentiles = async () => [];
    repo.loadCandidateLatestCloses = async () => [];
    repo.loadCandidateLatestMarketCaps = async () => [
      { instrument_id: 201, total_market_cap: '3250000000.0000', currency_code: 'HKD', trade_date: '2026-12-18' },
      { instrument_id: 202, total_market_cap: '9990000000.0000', currency_code: 'HKD', trade_date: '2026-12-18' },
    ];
    const items = [
      { instrumentId: 201, currentPb: 0.2, detail: {} },
      { instrumentId: 202, currentPb: 0.3, detail: { graham: { totalMarketCap: 8880000000 } } },
      { instrumentId: 203, currentPb: 0.4, detail: {} },
    ];
    await service.attachCandidateExtras(items, { market: 'HK', asOfDate: '2026-12-18' });
    assert.equal(items[0].totalMarketCap, 3250000000);
    assert.equal(items[0].totalMarketCapCurrency, 'HKD');
    assert.equal(items[0].totalMarketCapDate, '2026-12-18');
    assert.equal(items[1].totalMarketCap, 8880000000, '已有 Graham 市值应优先保留');
    assert.equal(items[2].totalMarketCap, null, '缺失市值保持 null');
  } finally {
    Object.assign(repo, originals);
  }
});

test('#302 accounts 路由拒绝把当日实时涨跌混搭到退回昨收的持仓价上', async () => {
  const db = require('../db');
  const pool = db.pool;
  const accountsRepo = require('../repositories/accountsRepository');
  const marketSvc = require('../services/market');
  const today = marketSvc.todayCN();
  // 同日且不晚于当前时刻（避免上午运行测试时 13:00 报价被未来时刻防护拦截）
  const quoteAt = new Date(Math.max(Date.parse(`${today}T00:00:00+08:00`), Math.min(Date.now() - 2000, Date.parse(`${today}T13:00:00+08:00`))));

  const origPoolQuery = pool.query;
  const origLoadSummary = db.loadAccountSummary;
  const origFetchQuotes = marketSvc.fetchQuotesByCodes;
  const origChangeMarkets = marketSvc.positionChangeMarketsForToday;
  const origBroker = accountsRepo.readAccountBroker;
  const origPrev = accountsRepo.listDailyPricesAt;
  const origNavs = accountsRepo.listRecentNavDates;
  const accessControl = require('../services/accessControl');
  const origAttachAccess = accessControl.attachAccess;

  try {
    accessControl.attachAccess = async (user) => { user.effectivePermissions = []; user.roles = []; };
    pool.query = async (sql) => {
      if (/FROM accounts WHERE username=/i.test(String(sql))) return { rowCount: 1, rows: [{ '?column?': 1 }] };
      if (/FROM users WHERE username=/i.test(String(sql))) {
        return { rowCount: 1, rows: [{ username: 'tester', role: 'user', status: 'active', auth_version: 1, subject_identity: 'sub-tester' }] };
      }
      return { rowCount: 0, rows: [] };
    };
    marketSvc.positionChangeMarketsForToday = async () => ({ CN: true, HK: true });
    accountsRepo.readAccountBroker = async () => null;
    accountsRepo.listRecentNavDates = async () => [];
    accountsRepo.listDailyPricesAt = async () => [];
    marketSvc.fetchQuotesByCodes = async () => ({
      '510900': { price: 0.940, change: 1.29, quote_time: quoteAt, source: 'tencent' },
      '01919': { price: 14.50, change: 2.15, quote_time: quoteAt, source: 'tencent' },
      '600519': { price: 1500.0, change: -0.5, quote_time: new Date('2026-12-18T15:00:00+08:00'), source: 'tencent' },
    });
    db.loadAccountSummary = async () => ({
      positions: [
        // 退回昨收：价格日期 != today → 禁止附带今日涨跌
        { code: '510900', name: 'H股ETF', subtype: 'etf', price: 0.928, priceKind: 'stale_close', priceTradeDate: '2026-12-18', quantity: 100 },
        // 当日盘中价：允许附带同日实时涨跌（#320 起需同一笔报价时间戳与可信来源）
        { code: '01919', name: '中远海控', market: 'HK', subtype: 'stock', quoteCurrency: 'HKD', price: 14.50, priceKind: 'realtime', priceTradeDate: today, priceQuoteAt: quoteAt, priceSource: 'tencent', quantity: 500 },
        // 当日价但行情时间戳是旧日：禁止附带旧日涨跌
        { code: '600519', name: '贵州茅台', market: 'CN', subtype: 'stock', price: 1500.0, priceKind: 'realtime', priceTradeDate: today, quantity: 10 },
      ],
      navHistory: [],
    });

    // 重新加载路由模块确保引用最新的 stub
    const routesPath = require.resolve('../routes/accounts');
    const savedRouteCache = require.cache[routesPath];
    delete require.cache[routesPath];
    const accountsRouter = require('../routes/accounts');
    require.cache[routesPath] = savedRouteCache;

    const app = express();
    app.use((req, _res, next) => { req.session = { user: 'tester', authVersion: 1, subjectId: 'sub-tester' }; next(); });
    app.use('/api', accountsRouter);

    await withExpressBridge(app, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/data/default?scope=holdings`);
      assert.equal(res.status, 200, 'mock 会话下 holdings 路由必须返回 200');
      const body = await res.json();
      assert.equal(body.changes['510900'], undefined, '昨收价持仓绝不能混搭今日实时涨跌');
      assert.equal(body.changes['01919'], 2.15, '同日实时价持仓保留同日涨跌');
      assert.equal(body.changes['600519'], undefined, '行情时间戳与持仓价日期不一致时不得附带涨跌');
    });
  } finally {
    accessControl.attachAccess = origAttachAccess;
    pool.query = origPoolQuery;
    db.loadAccountSummary = origLoadSummary;
    marketSvc.fetchQuotesByCodes = origFetchQuotes;
    marketSvc.positionChangeMarketsForToday = origChangeMarkets;
    accountsRepo.readAccountBroker = origBroker;
    accountsRepo.listDailyPricesAt = origPrev;
    accountsRepo.listRecentNavDates = origNavs;
  }
});

test('#304 首页与走势分位周期条取消无条件 margin-left:auto 并提供手机端单行横滑与 44px 触控区', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'market-volatility.css'), 'utf8');
  assert.ok(!/\.mvi-refresh-group\{[^}]*margin-left\s*:\s*auto/.test(css), '换行后不得用 margin-left:auto 把刷新组推到最右留白');
  assert.ok(/\.mvi-period-bar\{[^}]*justify-content\s*:\s*space-between/.test(css), '宽屏单行须继续靠 space-between 左右对齐');
  assert.ok(/\.mvi-period-group\{[^}]*flex-wrap\s*:\s*nowrap[^}]*overflow-x\s*:\s*auto/.test(css), '手机端周期按钮组须容器内单行横滑');
  assert.ok(/\.mvi-period-group button,\.mvi-refresh-group button\{min-height:44px\}/.test(css), '手机端按钮高度须至少 44px');
});

test('#305 港股要约收购终态识别：繁体要約收購不再错归 a_cash_offer，且截止/结果/结算正确收口', () => {
  const { detectUpdate, classifyTitle } = require('../services/arbitrageAnnouncementSync');

  assert.deepEqual(
    detectUpdate('聯合公告 - 無條件強制性現金要約截止、要約結果及要約結算', 'hkex'),
    { status: 'completed', strategyType: 'hk_privatisation' },
    '港股无条件强制性现金要约截止/结果/结算必须归为 hk_privatisation completed'
  );
  assert.deepEqual(
    detectUpdate('聯合公告 - 無條件強制性現金要約截止、要約結果及要約結算'),
    { status: 'completed', strategyType: 'hk_privatisation' },
    '即使未显式传入 scope，含港股繁体特征的要约终态公告也应识别为 hk_privatisation'
  );
  assert.deepEqual(
    detectUpdate('聯合公告 - 建議私有化失效', 'hkex'),
    { status: 'terminated', strategyType: 'hk_privatisation' }
  );
  assert.deepEqual(
    detectUpdate('聯合公告 - 私有化計劃之建議未獲通過', 'hkex'),
    { status: 'terminated', strategyType: 'hk_privatisation' }
  );
  assert.equal(
    detectUpdate('聯合公告 - 預期要約截止日期及建議撤銷上市地位', 'hkex'),
    null,
    '预期截止/建议撤销等前瞻表述不得误关进行中事件'
  );
  assert.deepEqual(
    detectUpdate('關於撤銷上市地位及私有化計劃已生效之聯合公告', 'hkex'),
    { status: 'completed', strategyType: 'hk_privatisation' }
  );
  assert.deepEqual(
    detectUpdate('关于要约收购完成过户的公告'),
    { status: 'completed', strategyType: 'a_cash_offer' },
    'A 股简体要约收购不得受港股分支影响'
  );
  assert.equal(
    classifyTitle('关于主动终止公司股票上市并实施现金选择权的提示性公告', 'cninfo'),
    'a_cash_offer',
    'A 股主动退市现金选择权过程公告仍正常建案'
  );
});

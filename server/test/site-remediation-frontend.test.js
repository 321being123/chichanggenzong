// @test-tier: pure
// Items 02, 03, 06, 07, 09, 10, 11, 17, 21 真实前后端接缝与 DOM 行为回归
// 遵循 site-regression-test 规范：真实 public/js/api/client.js ↔ 真实 Express 路由（withExpressBridge），
// 真实 JSDOM 挂载页面脚本，零假 siteApi，覆盖隐私隔离、双符号消除、畸形 JSON、独立首屏、单卡重试与 18 控件可访问性。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM } = require('jsdom');
const { withExpressBridge } = require('./helpers/regression-harness');

const ROOT = path.join(__dirname, '..', '..');
const readPublic = rel => fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8');

function createMainDom() {
  const html = readPublic('index.html');
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:3000/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.api = p => p;
  w.username = '';
  w.accountIdentity = '';
  w.data = { positions: [], trades: [], navHistory: [], cashFlows: [], cash: 0, hkRate: 0.9 };
  w.eval(readPublic('js/code-classify.js'));
  w.eval(readPublic('js/utils.js'));
  w.eval(readPublic('js/api/client.js'));
  w.eval(readPublic('js/access-policy.js'));
  w.eval(readPublic('js/navigation.js'));
  w.eval(readPublic('js/home-dashboard.js'));
  w.eval(readPublic('js/presenters/home-dashboard-presenter.js'));
  return dom;
}

async function testItems02And07PrivacyAndCurrency() {
  const dom = createMainDom();
  const w = dom.window;
  try {
    // 1) Item 07：币种、零值、负数与缺失值严格区分，禁止双货币符号
    assert.strictEqual(w.fmt(1000), '¥1,000.00');
    assert.strictEqual(w.fmt(0), '¥0.00');
    assert.strictEqual(w.fmt(null), '—');
    assert.strictEqual(w.fmt(undefined), '—');
    assert.strictEqual(w.fmtCurrency(-250.5, 'HK$'), '-HK$250.50');
    assert.strictEqual(w.fmtMoney(88.1, 'USD'), 'US$88.10');
    assert.strictEqual(w.fmtMoney(null, 'HKD'), '—');

    // 验证仓位对比脚本真实渲染测算结果与完整标杆摘要均无 ¥¥ 双符号
    w.eval(readPublic('js/presenters/position-comparison-presenter.js'));
    w.eval(readPublic('js/position-comparison.js'));
    const replicateContainer = w.document.createElement('div');
    replicateContainer.id = 'pc-replicate-result';
    w.document.body.appendChild(replicateContainer);
    w.positionComparisonView.renderReplicate({
      items: [],
      summary: { usedCash: 1234.56, remainingCash: 765.44, errorBefore: 0.1, errorAfter: 0.02, improvement: 0.08 },
      meta: { hkRate: 0.92 },
    });
    assert.ok(replicateContainer.textContent.includes('¥1,234.56'), '应正确渲染单个 ¥ 符号：' + replicateContainer.textContent);
    assert.ok(!replicateContainer.textContent.includes('¥¥'), '仓位对比渲染结果不得包含 ¥¥ 双符号：' + replicateContainer.textContent);

    // 2) Item 02：按登录主体隔离隐私偏好 + 环形图 tooltip 实时隐藏原金额但保留比例
    w.accountIdentity = 'user-A-sub';
    w.SitePrivacy.setPrivacy('user-A-sub', true);
    assert.strictEqual(w.SitePrivacy.readPrivacy('user-A-sub'), true);
    assert.strictEqual(w.SitePrivacy.formatPersonalValue(7500, { currency: 'CNY' }), '****');
    assert.strictEqual(w.SitePrivacy.formatPersonalValue(7500, { currency: 'CNY', personal: false }), '¥7,500.00');

    // 切换模拟用户 B：不得继承用户 A 的隐私隐藏设置
    w.accountIdentity = 'user-B-sub';
    assert.strictEqual(w.SitePrivacy.readPrivacy('user-B-sub'), false);
    assert.strictEqual(w.SitePrivacy.formatPersonalValue(7500, { currency: 'CNY' }), '¥7,500.00');

    // 挂载 core-tables.js 验证两张环形图 tooltip 回调实时读 statsHidden()
    const capturedCharts = [];
    w.Chart = function MockChart(_ctx, cfg) {
      capturedCharts.push(cfg);
      this.destroy = () => {};
      this.update = () => {};
      this.tooltip = { setActiveElements: () => {} };
    };
    w.calcSummary = () => ({
      total: 10000, equity: 7500, debt: 0, cash: 2500,
      equityPct: 0.75, debtPct: 0, cashPct: 0.25,
      subtypes: { '股票': 7500, '现金': 2500 },
    });
    w.eval(readPublic('shared/core-date.js'));
    w.eval(readPublic('shared/core-tables.js'));
    const c1 = w.document.getElementById('chart-category');
    const c2 = w.document.getElementById('chart-subtype');
    c1.getContext = () => ({});
    c2.getContext = () => ({});
    w.renderCharts();
    assert.strictEqual(capturedCharts.length, 2, '应初始化资产类别与细分资产两张环形图');

    // 切回用户 A（已开启隐藏）：两张环形图 tooltip 均不得包含 7,500，但保留 75.0%
    w.accountIdentity = 'user-A-sub';
    for (const cfg of capturedCharts) {
      const tip = cfg.options.plugins.tooltip.callbacks.label({ label: '股权', raw: 7500 });
      assert.ok(!tip.includes('7,500') && !tip.includes('7500'), '隐藏后环形图 tooltip 泄露了真实金额：' + tip);
      assert.ok(tip.includes('****') && tip.includes('75.0%'), '隐藏后应展示 **** 并保留占比：' + tip);
    }

    // 解除隐藏后立即恢复原精度
    w.SitePrivacy.setPrivacy('user-A-sub', false);
    const tipVisible = capturedCharts[0].options.plugins.tooltip.callbacks.label({ label: '股权', raw: 7500 });
    assert.ok(tipVisible.includes('¥7,500.00') && tipVisible.includes('75.0%'), '解除隐藏后应恢复原金额：' + tipVisible);

    // #317：首页工作台卡片已移除；将原隐私/资产脱敏断言迁至持仓总览（renderStats / applyStatsPrivacy）
    assert.strictEqual(w.document.getElementById('home-workbench-strip'), null, '#317 首页工作台条必须已移除');
    w.username = 'alice';
    w.accountIdentity = 'user-A-sub';
    w.data = { positions: [{ code: '600519', quantity: 100 }], totalAsset: 10000, valuation: { complete: true }, cash: 2500 };
    w.SitePrivacy.setPrivacy('user-A-sub', true);
    w.renderStats();
    assert.strictEqual(w.document.getElementById('stat-total').textContent, '****', '开启隐私后持仓总览总资产应脱敏为 ****');
    assert.strictEqual(w.document.getElementById('stat-cash').textContent, '****', '开启隐私后持仓总览现金应脱敏为 ****');
    w.SitePrivacy.setPrivacy('user-A-sub', false);
    w.renderStats();
    assert.ok(w.document.getElementById('stat-total').textContent.includes('10,000'), '解除隐私后持仓总览总资产应恢复真实金额');
  } finally {
    dom.window.close();
  }
}

async function testItems03_06_17_21RealExpressBridge() {
  const dom = createMainDom();
  const w = dom.window;

  const hits = { articles: 0, ipo: 0, bondRisk: 0, bondCycle: 0, marketCycle: 0, privateCalled: 0 };
  let mode = 'corrupt';
  let releaseSlowBondCycle = null;

  const app = express();
  app.get('/api/knowledge/latest', (_req, res) => {
    hits.articles += 1;
    res.json([{ id: 1, title: '价值投资复盘', summary: '公开研究样例', published_at: '2026-12-10T08:00:00Z', view_count: 12 }]);
  });
  app.get('/api/ipo/calendar', (_req, res) => {
    hits.ipo += 1;
    if (mode === 'corrupt') {
      res.status(200).type('application/json').send('{"calendar": [BROKEN_JSON');
      return;
    }
    res.json({
      days: 90, market: 'CN', as_of_date: '2026-12-10',
      calendar: [{ date: '2026-12-15', apply_stocks: [{ code: '301999', name: '测试新股' }], apply_bonds: [], list_stocks: [], list_bonds: [] }],
    });
  });
  app.get('/api/bond-safety/bonds', (_req, res) => {
    hits.bondRisk += 1;
    if (mode === 'corrupt') {
      // 模拟无快照返回（Item 06/03：绝不可显示五类全零）
      res.json({ configured: true, snapshot_available: false, updated_at: null, count: 0, total: 0, data: [] });
      return;
    }
    res.json({
      configured: true, snapshot_available: true, updated_at: '2026-12-10T09:00:00Z', data_as_of: '2026-12-10',
      count: 3, total: 3, data: [],
      safety_counts: { '安全': 1, '低风险': 1, '中风险': 1, '高风险': 0, '未评级': 0 },
    });
  });
  app.get('/api/bond-cycle', (_req, res) => {
    hits.bondCycle += 1;
    if (mode === 'slow-cycle') {
      new Promise(resolve => { releaseSlowBondCycle = resolve; }).then(() => {
        res.json({
          source_trade_date: '2026-12-10',
          latest: { date: '2026-12-10', composite_value: 112.5, rolling_percentile: 35.2 },
          history: [{ date: '2026-12-09', composite_value: 112.0, rolling_percentile: 34.0 }, { date: '2026-12-10', composite_value: 112.5, rolling_percentile: 35.2 }],
        });
      });
      return;
    }
    res.json({
      source_trade_date: '2026-12-10',
      latest: { date: '2026-12-10', composite_value: 112.5, rolling_percentile: 35.2 },
      history: [{ date: '2026-12-09', composite_value: 112.0, rolling_percentile: 34.0 }, { date: '2026-12-10', composite_value: 112.5, rolling_percentile: 35.2 }],
    });
  });
  app.get('/api/market-volatility/home-cycle', (_req, res) => {
    hits.marketCycle += 1;
    res.json({
      metric: 'pe',
      overview: { current: { date: '2026-12-10', value: 14.5 }, stats: { percentile: 42.1 }, recommendedPosition: 65, setting: { ladder: [{ value: 12, position: 80 }, { value: 18, position: 40 }] } },
      history: [{ date: '2026-12-09', value: 14.2, close: 3800 }, { date: '2026-12-10', value: 14.5, close: 3850 }],
    });
  });
  app.get('/api/notifications/unread-count', (_req, res) => { hits.privateCalled += 1; res.json({ total: 2 }); });
  app.get('/api/research/entries', (_req, res) => { hits.privateCalled += 1; res.json({ items: [] }); });
  app.get('/api/courses/my-homeworks', (_req, res) => { hits.privateCalled += 1; res.json([]); });

  try {
    await withExpressBridge(app, async ({ fetch: bridgeFetch }) => {
      w.fetch = bridgeFetch;

      // 1) 游客模式 + 损坏 JSON / 无快照：先直测 siteApi expectJson 返回 INVALID_JSON，再测首页卡片绝不误显“暂无排期”或五类全零
      const badJsonRes = await w.siteApi.get('/api/ipo/calendar', { expectJson: true });
      assert.strictEqual(badJsonRes.ok, false, '200 截断 JSON 时 siteApi.get(expectJson) 必须返回 ok=false');
      assert.strictEqual(badJsonRes.errorCode, 'INVALID_JSON', '200 截断 JSON 必须归类为 INVALID_JSON');
      assert.strictEqual(badJsonRes.retryable, true, 'INVALID_JSON 必须标记 retryable=true');

      await w.loadHomeDashboard({ force: true });
      const ipoText1 = w.document.getElementById('home-ipo-list').textContent;
      assert.ok(!ipoText1.includes('暂无已排期'), '损坏 JSON 不得显示有效空排期：' + ipoText1);
      assert.ok(ipoText1.includes('暂不可用') || ipoText1.includes('格式异常'), '损坏 JSON 应提示数据异常并可重试：' + ipoText1);

      const bondText1 = w.document.getElementById('home-bond-distribution').textContent;
      assert.ok(bondText1.includes('暂无可用快照'), '无快照时应提示“暂无可用快照”而非全零：' + bondText1);
      assert.ok(!w.document.querySelector('#home-bond-distribution .home-risk-row'), '无快照时不得画出全零五分类柱条');
      assert.strictEqual(hits.privateCalled, 0, '游客首页绝不能请求私人接口');
      assert.strictEqual(w.document.getElementById('home-workbench-strip'), null, '#317 首页工作台条必须已移除');

      // 2) 单卡重试：仅请求 ipo，其他卡片请求数不增加
      mode = 'ok';
      const beforeRetry = Object.assign({}, hits);
      await w.retryHomeCard('ipo');
      assert.strictEqual(hits.ipo, beforeRetry.ipo + 1, '单卡重试必须仅刷新 ipo');
      assert.strictEqual(hits.bondRisk, beforeRetry.bondRisk, '单卡重试不得重刷 bondRisk');
      assert.strictEqual(hits.bondCycle, beforeRetry.bondCycle, '单卡重试不得重刷 bondCycle');
      assert.strictEqual(hits.marketCycle, beforeRetry.marketCycle, '单卡重试不得重刷 marketCycle');
      assert.ok(w.document.getElementById('home-ipo-list').textContent.includes('测试新股'), '单卡重试成功后应展示新股');

      // 3) 独立先到先画：bondCycle 阻塞期间，marketCycle 必须先完成绘制
      mode = 'slow-cycle';
      w.document.getElementById('home-market-chart').innerHTML = '';
      w.document.getElementById('home-bond-cycle-chart').innerHTML = '<div class="home-loading">loading</div>';
      const loadPromise = w.loadHomeMarketCycles({ force: true });
      await new Promise(r => setTimeout(r, 80));
      assert.ok(w.document.getElementById('home-market-chart').querySelector('svg'), '慢卡未返回时，已就绪的股市周期卡必须立刻绘制');
      assert.ok(!w.document.getElementById('home-bond-cycle-chart').querySelector('svg'), '慢卡尚未返回');
      releaseSlowBondCycle();
      await loadPromise;
      assert.ok(w.document.getElementById('home-bond-cycle-chart').querySelector('svg'), '慢卡返回后独立补绘');
    });
  } finally {
    dom.window.close();
  }
}

function testItems09_10_11NavA11yAndStatus() {
  const dom = createMainDom();
  const w = dom.window;
  try {
    // 1) Item 09：6 个导航显示分组唯一配置
    assert.strictEqual(w.NAV_DISPLAY_GROUPS.length, 6);
    const groups = w.getVisibleNavGroups();
    assert.ok(groups.some(g => g.id === 'research' && g.pages.includes('stock-analysis')));
    assert.ok(groups.some(g => g.id === 'personal' && g.pages.includes('feedback')));

    // 2) Item 10：#page-trades 全部 18 个输入/选择/文件控件均有可访问名称
    const tradesPage = w.document.getElementById('page-trades');
    const controls = Array.from(tradesPage.querySelectorAll('input, select, textarea'));
    assert.strictEqual(controls.length, 18, `交易区控件总数应为 18，实际 ${controls.length}`);
    for (const ctrl of controls) {
      const id = ctrl.getAttribute('id');
      const hasLabel = Boolean(id && tradesPage.querySelector(`label[for="${id}"]`));
      const hasAria = Boolean((ctrl.getAttribute('aria-label') || '').trim() || (ctrl.getAttribute('aria-labelledby') || '').trim());
      assert.ok(hasLabel || hasAria, `控件 #${id || ctrl.name} 缺少 label[for] 或 aria-label`);
    }

    // 核对 classroom.html 表单控件可访问名称
    const crDom = new JSDOM(readPublic('classroom.html'));
    const crDoc = crDom.window.document;
    for (const id of ['join-code-input', 'join-nickname-input', 'teacher-new-title', 'teacher-new-mode', 'teacher-demo-variant', 'teacher-demo-seed', 'sheet-amount-input']) {
      const el = crDoc.getElementById(id);
      assert.ok(el, `classroom.html 缺少 #${id}`);
      assert.ok(Boolean((el.getAttribute('aria-label') || '').trim() || crDoc.querySelector(`label[for="${id}"]`)),
        `classroom.html 控件 #${id} 缺少可访问名称`);
    }
    crDom.window.close();

    // 3) Item 11：统一数据状态组件区分业务日与更新时间，隐私模式下不泄露明细
    const htmlBar = w.SiteDataStatus.renderBar({
      state: 'partial', asOfDate: '2026-12-10', updatedAt: '2026-12-11T09:00:00+08:00',
      source: 'effective_price', missing: ['00700.HK'],
    });
    assert.ok(htmlBar.includes('业务日 2026-12-10') && htmlBar.includes('缺 1 项'));
  } finally {
    dom.window.close();
  }
}

(async () => {
  await testItems02And07PrivacyAndCurrency();
  await testItems03_06_17_21RealExpressBridge();
  testItems09_10_11NavA11yAndStatus();
  console.log('✅ Items 02/03/06/07/09/10/11/17/21 前端真实接缝与行为回归全部通过');
})().catch(e => {
  console.error('❌ 前端回归失败:', e);
  process.exit(1);
});

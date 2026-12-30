// @test-tier: pure
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
} = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractFn(source, name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(source);
  assert.ok(m, `未找到函数 ${name}`);
  let i = source.indexOf('{', m.index);
  assert.ok(i >= 0, `函数 ${name} 缺少函数体`);
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(m.index, i + 1);
    }
  }
  throw new Error(`函数 ${name} 括号未闭合`);
}

function bootRealHtmlInBrowserOrder(htmlRelPath, { url, fetchImpl, suppressDomContentLoaded = false } = {}) {
  const html = read(htmlRelPath);
  const dom = new JSDOM(html, { url: url || 'http://127.0.0.1/', runScripts: 'outside-only' });
  const w = dom.window;
  const ctx = dom.getInternalVMContext();
  if (suppressDomContentLoaded) {
    const origDocAdd = w.document.addEventListener.bind(w.document);
    w.document.addEventListener = (type, listener, opts) => {
      if (type === 'DOMContentLoaded') return;
      return origDocAdd(type, listener, opts);
    };
  }
  w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.requestAnimationFrame = () => 0;
  w.cancelAnimationFrame = () => {};
  w.scrollTo = () => {};
  if (w.HTMLElement && !w.HTMLElement.prototype.scrollIntoView) w.HTMLElement.prototype.scrollIntoView = function () {};
  w.fetch = fetchImpl || (async () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  }));
  const syncItems = [];
  const deferItems = [];
  for (const sc of w.document.querySelectorAll('script')) {
    const src = sc.getAttribute('src');
    if (src) {
      const clean = src.split('?')[0].replace(/^\/+/, '');
      if (/^https?:/.test(clean) || clean.startsWith('vendor/')) continue;
      if (sc.hasAttribute('defer')) deferItems.push({ kind: 'src', clean });
      else syncItems.push({ kind: 'src', clean });
    } else if (sc.textContent.trim()) {
      syncItems.push({ kind: 'inline', code: sc.textContent });
    }
  }
  for (const item of [...syncItems, ...deferItems]) {
    if (item.kind === 'src') {
      vm.runInContext(read('public/' + item.clean), ctx, { filename: item.clean });
    } else {
      vm.runInContext(item.code, ctx, { filename: htmlRelPath + '#inline' });
    }
  }
  return { dom, w, ctx };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  const coreTablesSrc = read('public/shared/core-tables.js');
  const coreReturnsSrc = read('public/shared/core-returns.js');
  const indexHtmlSrc = read('public/index.html');
  const stockCss = read('public/css/stock-analysis.css');
  const arbitrageJsSrc = read('public/js/arbitrage.js');

  console.log('feedback-online-317-327.test.js');

  // ---------- #325 (真实 index.html + 真实 loadHoldingsData + 全部同类入口 + scope 保护) ----------
  await test('#325 真实 index.html：refreshDataFromServer / applyLedgerData 后执行真实 loadHoldingsData 不清空 trades', async () => {
    const holdingsResp = {
      scope: 'holdings', version: 5, posVersion: 5, tradeVersion: 5, navVersion: 5, cashflowVersion: 5,
      positions: [{ code: '110081', name: '闻泰转债', price: 66.0, quantity: 300 }],
      hkRate: 0.8526,
    };
    const { dom, w, ctx } = bootRealHtmlInBrowserOrder('public/index.html', {
      url: 'http://127.0.0.1/?main=holdings&sub=trades',
      fetchImpl: async (url) => {
        if (String(url).includes('scope=holdings')) {
          return {
            ok: true, status: 200,
            headers: { get: () => 'application/json' },
            json: async () => holdingsResp,
            text: async () => JSON.stringify(holdingsResp),
          };
        }
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ ok: true }), text: async () => '{}' };
      },
    });
    try {
      vm.runInContext('username = "tester"; accountIdentity = ' + JSON.stringify(TOXIC_FIXTURES.HEX64_SUBJECT_ID) + '; currentAccount = "本人账户";', ctx);
      w._fullPayload = {
        accountId: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        version: 5, posVersion: 5, tradeVersion: 5, navVersion: 5, cashflowVersion: 5,
        positions: [{ code: '110081', name: '闻泰转债', price: 65.1, quantity: 300 }],
        trades: [{ id: 'tr-1', code: '110081', name: '闻泰转债', direction: 'buy', price: 65.1, quantity: 300, date: '2026-12-25', created_at: '2026-12-27 14:52:31' }],
        navHistory: [{ date: '2026-12-25', nav: 1.0, totalAsset: 100000, invested: 100000 }],
        cashFlows: [],
        hkRate: 0.8526,
      };
      // 1) refreshDataFromServer（覆盖净值编辑/导入、快速添加、粘贴导入、现金流记录等 7 处入口）
      vm.runInContext('refreshDataFromServer(window._fullPayload);', ctx);
      assert.strictEqual(vm.runInContext('data._fullDataLoaded', ctx), true, 'refreshDataFromServer 必须保留 _fullDataLoaded=true');
      await vm.runInContext('loadHoldingsData("本人账户")', ctx);
      assert.strictEqual(vm.runInContext('data.trades.length', ctx), 1, 'refreshDataFromServer 后执行真实 loadHoldingsData 不得清空 trades');
      assert.strictEqual(vm.runInContext('data.positions[0].price', ctx), 66.0, '持仓新报价应正常合并');

      // 2) applyLedgerData（覆盖手工交易、智能导入、删交易、删现金流、持仓调整/建仓/清仓）
      vm.runInContext('applyLedgerData(window._fullPayload, { account: "本人账户", user: "tester", identity: accountIdentity });', ctx);
      assert.strictEqual(vm.runInContext('data._fullDataLoaded', ctx), true);
      await vm.runInContext('loadHoldingsData("本人账户")', ctx);
      assert.strictEqual(vm.runInContext('data.trades.length', ctx), 1, 'applyLedgerData 后执行真实 loadHoldingsData 不得清空 trades');

      // 3) deleteTrade 保存中切账户不得把旧账户响应写进新账户
      let resolveDel;
      w.tradeLedgerApi = {
        deleteTrade: () => new Promise((res) => { resolveDel = res; }),
      };
      vm.runInContext('window._delPromise = deleteTrade("tr-1");', ctx);
      vm.runInContext('currentAccount = "第二账户"; data = { positions: [], trades: [{ id: "other-tr" }], cashFlows: [], _fullDataLoaded: true };', ctx);
      resolveDel({ ok: true, payload: { data: Object.assign({}, w._fullPayload, { trades: [] }) } });
      await w._delPromise;
      assert.strictEqual(vm.runInContext('data.trades[0].id', ctx), 'other-tr', '切账户后迟到的 deleteTrade 回包不得覆盖新账户');
    } finally {
      dom.window.close();
    }
  });

  await test('#325 renderTrades 区分加载/失败/空账本，且失败态包含真实可点击重试按钮并触发重读', async () => {
    let reloadHits = 0;
    const { dom, w, ctx } = bootRealHtmlInBrowserOrder('public/index.html', {
      url: 'http://127.0.0.1/?main=holdings&sub=trades',
    });
    try {
      vm.runInContext('currentAccount = "本人账户";', ctx);
      w.loadData = async (acct, opts) => {
        reloadHits += 1;
        assert.strictEqual(acct, '本人账户');
        assert.strictEqual(opts && opts.strict, true, '重试必须走 strict: true');
        assert.strictEqual(opts && opts.keepExistingOnError, true);
        return {
          version: 2, posVersion: 2, tradeVersion: 2, navVersion: 2, cashflowVersion: 2,
          positions: [{ code: '110081', name: '闻泰转债' }],
          trades: [{ id: 'tr-2', code: '110081', name: '闻泰转债', direction: 'buy', price: 65.1, quantity: 300, created_at: TOXIC_FIXTURES.PG_TIMESTAMPTZ_TRADING() }],
          navHistory: [{ date: '2026-12-25', nav: 1, totalAsset: 100000, invested: 100000 }],
          cashFlows: [],
        };
      };
      w.renderAll = () => { vm.runInContext('renderTrades();', ctx); };

      vm.runInContext('data = { positions: [], trades: [], cashFlows: [], _fullDataLoaded: false }; renderTrades();', ctx);
      assert.ok(w.document.getElementById('trades-table').textContent.includes('正在加载交易记录'));

      vm.runInContext('data = { positions: [], trades: [], cashFlows: [], _fullDataLoaded: false, _tradesLoadFailed: true }; renderTrades();', ctx);
      const retryBtn = w.document.querySelector('#trades-table button[data-act="retryLoadTrades"]');
      assert.ok(retryBtn, '失败态必须渲染真实可点击的 retryLoadTrades 按钮');
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(reloadHits, 1, '点击重试必须真实调用 loadData');
      assert.ok(w.document.getElementById('trades-table').textContent.includes('闻泰转债'), '重试成功后应渲染真实交易（含 PG Date 实例 created_at）');

      vm.runInContext('data = { positions: [], trades: [], cashFlows: [], _fullDataLoaded: true }; renderTrades();', ctx);
      assert.ok(w.document.getElementById('trades-table').textContent.includes('暂无交易记录'));
    } finally {
      dom.window.close();
    }
  });

  // ---------- #327 & #326 ----------
  await test('#327/#326 真实 recordNav 精简回执主分支（携带归因 / 空初始态兜底补读 / 失败点击重试）', async () => {
    const today = '2026-12-28';
    const attrHits = [];
    let attrMode = 'fail';
    let receiptAttr = { complete: true, currentDate: today, previousDate: '2026-12-25', previousTotalAsset: 100000, totalChange: 320.5, previousRate: 0.8527, currentRate: 0.853382 };

    const { dom, w, ctx } = bootRealHtmlInBrowserOrder('public/index.html', {
      url: 'http://127.0.0.1/?main=holdings',
      suppressDomContentLoaded: true,
    });
    let mockVer = 5;
    let mockNavVer = 5;
    try {
      await withExpressBridge((app) => {
        app.put('/api/nav/:date', (req, res) => {
          const opTok = (req.body && req.body.receiptToken) || null;
          mockVer += 1;
          mockNavVer += 1;
          res.json({
            ok: true,
            compact: true,
            receipt: {
              status: 'saved',
              date: today,
              versions: { version: mockVer, posVersion: 5, tradeVersion: 5, navVersion: mockNavVer, cashflowVersion: 5 },
              row: { date: today, nav: 1.0032, totalAsset: 100320.5, invested: 100000, hkRate: 0.853382, snapshotAt: today + 'T07:00:00Z', diagnostics: { receiptToken: opTok } },
              valuationComplete: true,
              totalAssetComplete: true,
              navAttribution: receiptAttr,
            },
          });
        });
        app.get('/api/nav/attribution/:name', (req, res) => {
          attrHits.push(req.params.name);
          if (attrMode === 'fail') return res.status(502).json({ ok: false, error: 'upstream_down' });
          res.json({ ok: true, attribution: { complete: true, currentDate: today, previousDate: '2026-12-25', totalChange: 256.5, previousTotalAsset: 100000 } });
        });
      }, async ({ fetch: bridgeFetch }) => {
        w.fetch = bridgeFetch;
        // 等待 JSDOM 初始 DOMContentLoaded 的游客 init() 完成，避免异步覆盖后面注入的登录态账户数据
        await new Promise((r) => setTimeout(r, 30));
        w.todayCN = () => today;
        w.rerenderAfterNavReceipt = () => { vm.runInContext('renderPnlOverview();', ctx); };
        vm.runInContext('currentAccount = "本人账户"; username = "tester"; dataVersion = 5; dataNavVersion = 5;', ctx);
        vm.runInContext('data = { positions: [{ code: "110081", price: 100, quantity: 1000 }], trades: [], cashFlows: [], navHistory: [{ date: "2026-12-25", nav: 1, totalAsset: 100000, invested: 100000 }], version: 5, navVersion: 5, totalAsset: 100320.5, valuation: { complete: true }, navAttribution: { complete: true, currentDate: ' + JSON.stringify(today) + ', totalChange: 100, previousTotalAsset: 100000 } };', ctx);
        w.calcSummary = () => ({ total: 100320.5, equity: 100320.5, debt: 0, cash: 0, invested: 100000 });
        w.buildAccountSaveLock = () => ({ version: 5 });

        // 1) 回执自带 navAttribution：直接更新，不额外调用 /api/nav/attribution/:name
        await vm.runInContext('recordNav(false, "tok-12345678")', ctx);
        assert.strictEqual(attrHits.length, 0, '回执自带归因时不应发额外补读请求');
        assert.strictEqual(vm.runInContext('data.navAttribution.totalChange', ctx), 320.5);

        // 2) 回执缺 navAttribution 且保存前 data.navAttribution 为 null：仍触发补读；失败态渲染真实重试按钮
        receiptAttr = null;
        vm.runInContext('data.navAttribution = null; data.version = 6; data.navVersion = 6;', ctx);
        w.buildAccountSaveLock = () => ({ version: 6 });
        await vm.runInContext('recordNav(false, "tok-87654321")', ctx);
        await new Promise((r) => setTimeout(r, 80));
        assert.deepStrictEqual(attrHits, ['本人账户'], '即使保存前 navAttribution 为 null 也必须补调真实 /api/nav/attribution/:name');
        assert.strictEqual(vm.runInContext('data.navAttribution.reason', ctx), 'attribution_refresh_failed');
        const retryBtn = w.document.querySelector('#pnl-today-sub button[data-act="retryNavAttribution"]');
        assert.ok(retryBtn, '归因失败态必须在 #pnl-today-sub 渲染真实可点击重试按钮');

        // 3) 点击重试按钮后恢复正常
        attrMode = 'ok';
        retryBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(attrHits.length, 2);
        assert.strictEqual(vm.runInContext('data.navAttribution.totalChange', ctx), 256.5);
      });
    } finally {
      dom.window.close();
    }
  });

  await test('#327/#326 退市固定价冲突区分与浮框 FX 依据/阻塞标的展示', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
    const w = dom.window;
    w.todayCN = () => '2026-12-28';
    w.fmt = (n) => '¥' + Number(n).toFixed(2);
    w.escapeHtml = (s) => String(s || '');
    w.valuationEsc = (s) => String(s || '');
    w.valuationOnlyCloseUpdates = () => false;
    w.canUseCloseUpdateAttribution = () => false;
    w.valuationIncompleteText = () => '估值不完整';
    w.getAmountGroupSize = () => 3;
    w.eval(
      'var ATTRIBUTION_REASON_TEXT = ' + coreTablesSrc.match(/var ATTRIBUTION_REASON_TEXT = (\{[\s\S]*?\});/)[1] + ';\n' +
      extractFn(coreTablesSrc, 'attributionReasonText') + '\n' +
      extractFn(coreTablesSrc, 'computeTodayPnl') + '\n' +
      extractFn(coreTablesSrc, 'buildChangeTipHtml')
    );

    const tipOk = w.buildChangeTipHtml(508.14, 0.02, 0, 508.14, 0, null, 0, null, false, [], null, { complete: true }, {
      previousRate: 0.8527, currentRate: 0.853382, previousDate: '2026-12-25',
    });
    assert.ok(tipOk.includes('0.852700') && tipOk.includes('0.853382') && tipOk.includes('2026-12-25'));

    const tipInc = w.buildChangeTipHtml(0, 0, null, null, null, null, null, null, true, ['00700'], 'basis_price_not_confirmed', { complete: true }, {
      unqualifiedBasisCodes: ['404002'],
    });
    assert.ok(tipInc.includes('00700') && tipInc.includes('404002') && tipInc.includes('基准待核对标的'));
    dom.window.close();
  });

  // ---------- #324 ----------
  await test('#324 resolveSnapshotFxRate 兼容 snake_case 且受保护快照绝不穿透 homepageBasis', () => {
    const { resolveSnapshotFxRate } = require('../services/navAttribution');
    assert.strictEqual(
      resolveSnapshotFxRate({ snapshotSource: 'imported', hkRate: 0.851, diagnostics: { homepageBasis: { hkRate: 0.859 } } }, 0.86),
      0.851
    );
    assert.strictEqual(
      resolveSnapshotFxRate({ snapshot_source: 'imported', hk_rate: 0.8527, diagnostics: { homepageBasis: { hkRate: 0.859 } } }, 0.86),
      0.8527,
      '必须兼容 snake_case 数据库行'
    );
    assert.strictEqual(
      resolveSnapshotFxRate({ snapshotSource: 'imported', hkRate: null, diagnostics: { homepageBasis: { hkRate: 0.859 } } }, 0.86),
      0.86,
      '受保护快照缺自身汇率时只能回退历史市场汇率，绝不穿透 homepageBasis'
    );
    assert.strictEqual(
      resolveSnapshotFxRate({ is_locked: true, hk_rate: null, diagnostics: { homepageBasis: { hkRate: 0.859 } } }, null),
      null
    );
    assert.strictEqual(
      resolveSnapshotFxRate({ snapshotSource: 'legacy', hk_rate: 0.8527, diagnostics: { homepageBasis: { hkRate: 0.853382 } } }, 0.86),
      0.853382,
      '系统快照优先采用 homepageBasis.hkRate'
    );
    assert.strictEqual(resolveSnapshotFxRate({ snapshotSource: 'legacy', hkRate: null }, null), null);
  });

  // ---------- #317 ----------
  await test('#317 首页完全移除 #home-workbench-strip，且 loadHomeWorkbench 不再发请求', async () => {
    const dom = new JSDOM(indexHtmlSrc, { url: 'http://127.0.0.1/' });
    assert.strictEqual(dom.window.document.getElementById('home-workbench-strip'), null);
    assert.strictEqual(dom.window.document.getElementById('home-total-asset'), null);
    assert.strictEqual(dom.window.document.getElementById('home-courses-due'), null);
    dom.window.close();

    const presenterSrc = read('public/js/presenters/home-dashboard-presenter.js');
    assert.ok(!presenterSrc.includes('function ensureWorkbenchState'), '残留死函数 ensureWorkbenchState 应已移除');
    const ctx = vm.createContext({ fetchHomeJson: () => { throw new Error('不应发起任何工作台请求'); }, Promise });
    vm.runInContext(extractFn(presenterSrc, 'loadHomeWorkbench'), ctx);
    await ctx.loadHomeWorkbench();
  });

  // ---------- #322 / #331（2026-12-30 用户确认保留 0.9.7.6 现行排版） ----------
  await test('#322/#331 个股基本信息区按条目数 2/3/4 列自适应、两端对齐及 760px 下 dt 解除最小宽度', () => {
    assert.ok(stockCss.includes('.stock-analysis-info-list[data-count="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}'));
    assert.ok(stockCss.includes('.stock-analysis-info-list[data-count="3"],.stock-analysis-info-list[data-count="6"]{grid-template-columns:repeat(3,minmax(0,1fr))}'));
    assert.ok(stockCss.includes('.stock-analysis-info-list[data-count="4"]{grid-template-columns:repeat(4,minmax(0,1fr))}'));
    assert.ok(stockCss.includes('.stock-analysis-info-item{display:flex;align-items:baseline;justify-content:space-between'));
    assert.ok(stockCss.includes('.stock-analysis-info-item dd{margin:0;display:flex;align-items:baseline;justify-content:flex-end;gap:6px;flex-wrap:wrap;text-align:right'));
    const mobileBlock = stockCss.slice(stockCss.indexOf('@media (max-width:760px)'));
    assert.ok(mobileBlock.includes('min-width:0') && mobileBlock.includes('white-space:normal'), '手机端 dt 必须解除 min-width:96px 与 nowrap');
  });

  // ---------- #323 (真实 admin.html sync-before-defer 浏览器加载顺序!) ----------
  await test('#323 真实 admin.html 浏览器加载顺序下 58 个数据集全部大白话显示，零英文码泄露', () => {
    const jobsSrc = read('server/services/jobDefinitions.js');
    const regSrc = read('server/services/datasetPartitionRegistry.js');
    const datasetCodes = new Set();
    for (const m of jobsSrc.matchAll(/(?:producesDatasets|consumesDatasets|optionalPublish|publish)\s*:\s*\[([^\]]*)\]/g)) {
      for (const c of m[1].matchAll(/'([a-z0-9_]+)'/g)) datasetCodes.add(c[1]);
    }
    for (const m of regSrc.matchAll(/^\s*([a-z][a-z0-9_]+)\s*:\s*(?:\{|selectionPeriodDataset)/gm)) {
      if (m[1] !== 'diagnostics') datasetCodes.add(m[1]);
    }
    assert.ok(datasetCodes.size >= 55, `预期至少 55 个数据集，实际 ${datasetCodes.size}`);

    const { dom, w, ctx } = bootRealHtmlInBrowserOrder('public/admin.html', {
      url: 'http://127.0.0.1/admin.html',
    });
    try {
      const rendered = vm.runInContext(
        'formatJobObject({ publish_dataset_codes: ["stock_analysis_snapshot", "stock_selection_shadow_cn", "stock_selection_shadow_hk", "nav_snapshot_account", "pb_projection"] })',
        ctx
      );
      assert.ok(rendered.includes('本次更新的数据：'), rendered);
      assert.ok(rendered.includes('个股分析结果') && rendered.includes('单账户净值快照') && rendered.includes('市净率月度预测汇总'), rendered);
      assert.ok(!/stock_analysis_snapshot|stock_selection_shadow_cn|stock_selection_shadow_hk|nav_snapshot_account|pb_projection/.test(rendered),
        '真实 admin.html 加载顺序下仍泄露英文码：' + rendered);

      const analyticsLabel = vm.runInContext('ANALYTICS_DATASET_LABELS && ANALYTICS_DATASET_LABELS.nav_snapshot_account', ctx);
      assert.strictEqual(analyticsLabel, '单账户净值快照', 'admin-analytics.js 必须在执行时已取得 SiteAnalyticsCatalog');

      const leaked = [...datasetCodes].filter((c) => vm.runInContext(`jobValueLabel(${JSON.stringify(c)}, 'publish_dataset_codes')`, ctx).includes(c));
      assert.deepStrictEqual(leaked, [], `真实 admin.html 中 jobValueLabel 仍有未翻译数据集码：${leaked.join(', ')}`);
      void w;
    } finally {
      dom.window.close();
    }
  });

  // ---------- #321 ----------
  await test('#321 港股套利港股通状态严格区分 是/否/— 且校验名单新鲜度', () => {
    const { resolveHkConnectStatus } = require('../services/arbitrageService');
    const today = '2026-12-28';
    const completeSnap = { asOfDate: '2026-12-26', complete: true, codes: ['00700.HK', '01788.HK', '03319.HK'] };
    assert.strictEqual(resolveHkConnectStatus('00700.HK', completeSnap, null, { today }), true);
    assert.strictEqual(resolveHkConnectStatus('700', completeSnap, null, { today }), true);
    assert.strictEqual(resolveHkConnectStatus('00848.HK', completeSnap, null, { today }), false);
    assert.strictEqual(resolveHkConnectStatus('00700.HK', null, null, { today }), null);
    assert.strictEqual(resolveHkConnectStatus('00700.HK', { asOfDate: '2020-01-01', complete: true, codes: ['00700.HK'] }, null, { today }), null, '过期名单不得判是/否');
    assert.strictEqual(resolveHkConnectStatus('00848.HK', { asOfDate: '2020-01-01', complete: true, codes: ['00700.HK'] }, null, { today }), null, '过期名单不得判否');
    assert.strictEqual(resolveHkConnectStatus('00700.HK', { asOfDate: '2026-12-26', complete: false, codes: ['00700.HK'] }, null, { today }), null);
    assert.strictEqual(resolveHkConnectStatus('00700.HK', { asOfDate: '2026-12-26', complete: true, codes: [] }, null, { today }), null);

    const dom = new JSDOM('<!doctype html><html><body><div id="arb-meta"></div><div id="arb-table"></div></body></html>', {
      url: 'http://127.0.0.1/?main=arbitrage&arb_type=hk_stock',
      runScripts: 'outside-only',
    });
    const w = dom.window;
    w.arbState = { type: 'hk_stock', markingSeen: {} };
    w.esc = (s) => String(s == null ? '' : s);
    w.num = (v) => (v == null ? '—' : Number(v).toFixed(2));
    w.arbPct = (v) => (v == null ? '—' : Number(v).toFixed(2) + '%');
    w.arbTrendClass = () => '';
    w.arbDetailLink = (_id, text) => `<td>${text}</td>`;
    w.arbCompactSummary = () => '';
    w.arbAnnouncementLink = () => '—';
    w.arbHkSubtypeLabel = () => '私有化';
    w.eval(extractFn(arbitrageJsSrc, 'formatArbitrageStatus') + '\n' + extractFn(arbitrageJsSrc, 'renderArbTable'));
    w.renderArbTable({
      total: 3,
      rows: [
        { case_id: 1, canonical_code: '01788.HK', name: '国泰君安国际', strategy_type: 'hk_privatisation', is_hk_connect: true },
        { case_id: 2, canonical_code: '00848.HK', name: '茂业国际', strategy_type: 'hk_privatisation', is_hk_connect: false },
        { case_id: 3, canonical_code: '08481.HK', name: '盛龙锦秀国际', strategy_type: 'hk_privatisation', is_hk_connect: null },
      ],
    });
    const html = w.document.getElementById('arb-table').innerHTML;
    assert.ok(html.includes('<th>港股通</th>'));
    assert.ok(html.includes('>是</span>') && html.includes('<td class="text-center">否</td>') && html.includes('港股通名单暂未同步'));
    dom.window.close();
  });

  console.log(`\n全部 ${passed} 项回归测试通过！`);
}

main().catch((err) => {
  console.error('回归失败:', err);
  process.exit(1);
});

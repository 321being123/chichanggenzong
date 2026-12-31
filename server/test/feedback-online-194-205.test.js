'use strict';
// 线上反馈 #194–#205 专项回归测试（2026-12-04）
// 覆盖：
//   #194 管理后台内容区放开 max-width 限制与 min-width: 0
//   #195 股市周期常见指数加载成功后清空状态栏（行为实测）
//   #196 知识库阅读视图吸顶头部独立浅底色区分与三断点同步
//   #197 ui-actions.js 控件事件类型分流（<select> click 不误触发、change 传值）与 setFilter 行为实测
//   #198/#201 持仓分析文案去除「申请」及新免责声明
//   #199 删除筛选栏重复「持仓对比」按钮 + 桌面端全站工具栏统一紧凑 28px（手机端维持 ≥44px）
//   #200 siteApi.patch JSON 序列化修复停用批次报错 + 全站窄版左侧 .fb-fab 与管理后台接入（侧栏文案右移 + view 路径保留）
//   #202/#203/#204 持仓分析真实持仓（不含成本/浮盈亏）、单股备注说明、计价正常文案
//   #205 标杆持仓 64 位字符串 accountId 前后端全链路不再误用 Number()（行为实测）
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}: ${e.message}`);
  }
}

(async () => {
  console.log('=== 线上反馈 #194–#205 专项回归 ===');

  await test('#194 管理后台主内容区取消 1100px 限制并设置 .admin-main min-width:0', () => {
    const css = read('public/shared/style.css') + '\n' + read('public/css/admin-shell.css') + '\n' + read('public/css/position-compare.css');
    assert.ok(/\.admin-main\s*\{[^}]*min-width:\s*0/.test(css), '.admin-main 须含 min-width: 0');
    assert.ok(/\.admin-content\s*\{[^}]*max-width:\s*none/.test(css), '.admin-content 须取消 max-width: 1100px');
    assert.ok(!/\.admin-content\s*\{[^}]*max-width:\s*1100px/.test(css), '不得残留 max-width: 1100px');
  });

  await test('#195 股市周期常见指数加载完成后自动清空状态栏', async () => {
    const viewCode = read('public/js/market-cycle-indices.js');
    const presenterCode = read('public/js/presenters/market-cycle-indices-presenter.js');
    const statusEl = { textContent: '', hidden: false };
    const cardsEl = { innerHTML: '', querySelectorAll: () => [] };
    const updatedEl = { textContent: '' };
    const lastTimeEl = { textContent: '' };
    const chartBox = { innerHTML: '' };
    const ctx = {
      console,
      document: {
        getElementById: (id) => ({
          'mvi-status': statusEl,
          'mvi-cards': cardsEl,
          'mv-updated': updatedEl,
          'mvi-last-time': lastTimeEl,
          'mvi-chart-box': chartBox,
        }[id] || null),
        querySelectorAll: () => [],
      },
      escapeHtml: (s) => String(s),
      encodeURIComponent,
      window: null,
    };
    ctx.window = ctx;
    ctx.siteApi = {
      get: async (url) => {
        if (url.includes('/overview')) {
          return {
            ok: true,
            status: 200,
            payload: {
              asOfDate: '2026-12-03',
              indices: [{ indexCode: '000300.SH', name: '沪深300', latestClose: 4059.93, latestDate: '2026-12-03', periods: { '1d': { pct: -0.4, sparkline: [4070, 4060] } } }],
            },
          };
        }
        return { ok: true, status: 200, payload: { index: { indexCode: '000300.SH', name: '沪深300' }, history: [] } };
      },
      post: async () => ({ ok: true, status: 200, payload: { overview: { asOfDate: '2026-12-03', indices: [] } } }),
    };
    vm.createContext(ctx);
    vm.runInContext(presenterCode, ctx);
    vm.runInContext(viewCode, ctx);

    await ctx.loadMarketCycleIndices(true);
    assert.strictEqual(statusEl.textContent, '', '加载成功后状态文案必须清空');
    assert.strictEqual(statusEl.hidden, true, '空状态文案时应隐藏状态栏');
    const mvCss = read('public/css/market-volatility.css');
    assert.ok(mvCss.includes('#mvi-status:empty'), '空状态栏须隐藏不占位');
  });

  await test('#196 知识库阅读视图标题吸顶区使用独立浅底色与三断点适配', () => {
    const css = read('public/css/knowledge.css') + '\n' + read('public/css/knowledge-editor.css');
    const m = css.match(/\.ks-page\[data-view="read"\]\s+\.ks-article-header\s*\{([^}]+)\}/);
    assert.ok(m, '应存在阅读视图吸顶标题样式');
    assert.ok(m[1].includes('var(--bg-subtle'), '阅读视图吸顶标题须使用独立浅底色而非正文同色');
    assert.ok(m[1].includes('border-bottom:'), '须包含清晰下边框');
    assert.ok(m[1].includes('box-shadow:'), '须包含吸顶分层微阴影');
    assert.ok(css.includes('margin: -28px -20px 22px;'), '平板断点须同步调整负外边距');
    assert.ok(/margin:\s*-20px\s+-16px\s+(16|18)px;/.test(css), '手机断点须同步调整负外边距');
  });

  await test('#197 ui-actions 禁止 click 触发 <select>，仅 change 触发且 setFilter 接收选中值', () => {
    const uiCode = read('public/shared/ui-actions.js');
    const listeners = {};
    const calls = [];
    const ctx = {
      console,
      window: null,
      document: {
        documentElement: null,
        addEventListener: (ev, fn) => {
          listeners[ev] = listeners[ev] || [];
          listeners[ev].push(fn);
        },
      },
      setFilter: function (type, val) {
        calls.push({ type, val, thisVal: this && this.value });
      },
      doClickBtn: function () {
        calls.push({ btn: true });
      },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(uiCode, ctx);

    const selectEl = {
      tagName: 'SELECT',
      value: '港股',
      closest: (sel) => (sel === '[data-act]' ? selectEl : null),
      getAttribute: (k) => ({ 'data-act': 'setFilter', 'data-arg1': 'market' }[k] ?? null),
      hasAttribute: () => false,
    };
    const btnEl = {
      tagName: 'BUTTON',
      closest: (sel) => (sel === '[data-act]' ? btnEl : null),
      getAttribute: (k) => ({ 'data-act': 'doClickBtn' }[k] ?? null),
      hasAttribute: () => false,
    };

    // click 触发在 <select> 上时绝对不得触发 setFilter
    (listeners.click || []).forEach((fn) => fn({ type: 'click', target: selectEl }));
    assert.strictEqual(calls.length, 0, '点击 <select> 不得触发 data-act');

    // change 触发在 <select> 上时应调用 setFilter('market') 且 this.value 为 '港股'
    (listeners.change || []).forEach((fn) => fn({ type: 'change', target: selectEl }));
    assert.strictEqual(calls.length, 1, 'change 应触发一次 setFilter');
    assert.strictEqual(calls[0].type, 'market');
    assert.strictEqual(calls[0].thisVal, '港股');

    // 普通按钮仍响应 click
    (listeners.click || []).forEach((fn) => fn({ type: 'click', target: btnEl }));
    assert.strictEqual(calls.length, 2, '按钮点击仍正常触发');

    // 核对 core-tables.js 中 setFilter 在 val===undefined 时从 this.value 取值
    const tablesSrc = read('public/shared/core-tables.js');
    assert.ok(/function setFilter\(type,\s*val\)\s*\{\s*if\s*\(val === undefined && this && typeof this\.value === 'string'\)/.test(tablesSrc),
      'setFilter 须支持从 this.value 读取选中值');
  });

  await test('#199 删除筛选栏重复「持仓对比」并统一桌面工具栏按钮为紧凑 28px（手机端 ≥44px）', () => {
    const tablesSrc = read('public/shared/core-tables.js');
    assert.ok(!tablesSrc.includes('PositionComparison.openBenchmarkPicker'), '筛选栏不得保留重复的持仓对比按钮');
    assert.ok(tablesSrc.includes('filter-bar-btn u-ml-auto" data-act="exportToExcel"'), '导出 Excel 按钮应保留并靠右');

    const css = read('public/shared/style.css') + '\n' + read('public/css/admin-shell.css') + '\n' + read('public/css/position-compare.css');
    assert.ok(/\.filter-bar\s+\.btn\s*\{[^}]*min-height:\s*var\(--btn-h-sm\)/.test(css), '.filter-bar .btn 桌面端应统一为 --btn-h-sm (28px)');
    assert.ok(/\.pc-holdings-tab\s*\{[^}]*min-height:\s*var\(--btn-h-sm\)/.test(css), '.pc-holdings-tab 桌面端应统一为 --btn-h-sm (28px)');
    assert.ok(/\.filter-bar\s+\.btn,\s*\.filter-bar\s+\.filter-bar-btn\s*\{\s*min-height:\s*44px;\s*\}/.test(css), '手机端仍须保持 44px 触控区');
  });

  await test('#200 siteApi.patch 自动序列化 JSON + 后台接入左侧窄版反馈入口与侧栏右移', async () => {
    const clientCode = read('public/js/api/client.js');
    let captured = null;
    const ctx = {
      console,
      fetch: async (url, opts) => {
        captured = { url, opts };
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      window: null,
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(clientCode, ctx);
    assert.strictEqual(typeof ctx.siteApi.patch, 'function', 'siteApi.patch 必须存在');
    await ctx.siteApi.patch('/api/admin/access/membership/batches/1', { isActive: false, expectedVersion: '3' });
    assert.strictEqual(captured.opts.method, 'PATCH');
    assert.strictEqual(captured.opts.headers['Content-Type'], 'application/json');
    assert.strictEqual(captured.opts.body, JSON.stringify({ isActive: false, expectedVersion: '3' }));

    const memberAdminJs = read('public/js/admin-membership.js');
    assert.ok(memberAdminJs.includes("window.siteApi.patch('/api/admin/access/membership/batches/'"), '社群会员停用须改用 siteApi.patch');

    const adminHtml = read('public/admin.html');
    assert.ok(adminHtml.includes('js/feedback-fab.js') && adminHtml.includes('js/feedback.js') && adminHtml.includes('js/presenters/feedback-presenter.js'),
      'admin.html 须加载全局反馈组件');
    const sharedCss = read('public/shared/style.css');
    assert.ok(/\.fb-fab\s*\{[^}]*padding:\s*10px\s+4px/.test(sharedCss), '全站左侧 .fb-fab 须在全局共享样式中常驻并收窄为 10px 4px');
    const styleCss = read('public/shared/style.css') + '\n' + read('public/css/admin-shell.css') + '\n' + read('public/css/position-compare.css');
    assert.ok(/\.admin-brand\s*\{[^}]*padding:\s*18px\s+18px\s+18px\s+34px/.test(styleCss), '后台侧栏标题须右移留白');
    assert.ok(/\.admin-menu\s*\{[^}]*padding:\s*10px\s+10px\s+10px\s+28px/.test(styleCss), '后台侧栏菜单须右移留白');

    const fbSvc = read('server/services/feedbackService.js');
    assert.ok(fbSvc.includes("'view'"), 'feedbackService 页面白名单须保留 view 参数');
  });

  await test('#198/#201/#202/#203/#204 持仓分析文案、免责声明、真实持仓、单股备注与计价状态', () => {
    const svcSrc = read('server/services/holdingsReviewService.js');
    assert.ok(svcSrc.includes('分析是群主的个人专业建议，仅用于参考，不构成个性化证券投资建议或买卖承诺。'), '免责声明须按 #198 更新');
    assert.ok(svcSrc.includes("CONSENT_VERSION_CURRENT = 'holdings_review_consent_v2'"), '同意书版本须升为 v2');

    const memberJs = read('public/js/holdings-review.js');
    assert.ok(memberJs.includes('>发起持仓分析</button>'), '#198 按钮文案须为「发起持仓分析」');
    assert.ok(memberJs.includes('>确认提交（占用当前期 1 次额度）</button>'), '#201 按钮文案须去掉「申请」');
    assert.ok(!memberJs.includes('发起持仓分析申请'), '不得残留「发起持仓分析申请」');
    assert.ok(!memberJs.includes('确认提交申请'), '不得残留「确认提交申请」');
    assert.ok(!memberJs.includes('已估值'), '#204 会员端不得残留晦涩「已估值」文案');
    assert.ok(memberJs.includes('计价正常'), '#204 须改为直白「计价正常」');
    // #207 用户确认持仓分析不提供单股备注功能，改为每只股票行末直接填写/展示分析说明
    assert.ok(!memberJs.includes('<th>备注说明（选填）</th>'), '#207 会员预览表不再展示单股备注输入框');

    const adminHrJs = read('public/js/admin-holdings-review.js');
    assert.ok(!adminHrJs.includes('已估值'), '#204 后台工作台不得残留晦涩「已估值」文案');
    assert.ok(adminHrJs.includes('计价正常'), '#204 后台工作台须改为「计价正常」');
    assert.ok(adminHrJs.includes('<th>分析说明</th>'), '#207 后台工作台持仓表最右侧须为行内「分析说明」列');
    assert.ok(!adminHrJs.includes('<th>备注说明</th>'), '#207 后台工作台不再展示冗余「备注说明」列');
  });

  await test('#205 标杆持仓使用 64 位字符串 accountId 切换成功（行为实测 + 后端路由校验）', async () => {
    const presenterCode = read('public/js/presenters/position-comparison-presenter.js');
    const hexId = '6a5e39340c3b7afee1a28e43649bbbf4d64155991b838d1914dffccfb3809890';
    let requestedUrl = '';
    let renderedCount = 0;
    const ctx = {
      console,
      encodeURIComponent,
      username: 'tester',
      accountIdentity: 'id-1',
      currentAccount: '默认账户',
      showToast: () => {},
      SiteAuth: { hasAction: (p) => p === 'benchmark.view' },
      positionComparisonView: {
        compareButtonReady: () => true,
        applyCompareButton: () => {},
        renderHoldingsTabView: () => { renderedCount++; },
      },
      siteApi: {
        get: async (url) => {
          requestedUrl = url;
          if (url === '/api/position-comparisons/benchmarks') {
            return { ok: true, status: 200, payload: [{ accountId: hexId, displayName: '存在 · 本人账户', visibility: 'semi_public' }] };
          }
          return { ok: true, status: 200, payload: { accountId: hexId, displayName: '存在 · 本人账户', visibility: 'semi_public', positions: [] } };
        },
      },
      window: null,
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(presenterCode, ctx);

    await ctx.positionComparisonPresenter.refreshBenchmarkButton();
    await ctx.positionComparisonPresenter.switchHoldingsTab('benchmark');
    assert.strictEqual(ctx.positionComparisonPresenter.state.holdingsTab, 'benchmark', '点击标杆持仓后必须切换至 benchmark Tab');
    assert.strictEqual(ctx.positionComparisonPresenter.state.selectedHoldingsBenchmark, hexId, 'selectedHoldingsBenchmark 须保留 64 位字符串 ID');
    assert.strictEqual(requestedUrl, '/api/position-comparisons/benchmarks/' + hexId + '/positions', '必须请求正确的字符串 accountId 接口');
    assert.ok(renderedCount >= 2, '加载前后应触发视图重绘');

    const routeSrc = read('server/routes/positionComparison.js');
    assert.ok(!routeSrc.includes('Number.isInteger(benchmarkAccountId)'), '后端标杆持仓接口不得强行要求整数 accountId');
    const repoSrc = read('server/repositories/positionComparisonDataRepository.js');
    assert.ok(/SELECT[\s\S]*market[\s\S]*FROM positions/.test(repoSrc), 'loadEffectivePositions 须包含 market 列');
  });

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();

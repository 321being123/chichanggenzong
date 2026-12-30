// @test-tier: pure
'use strict';

/**
 * T07 前端并发、切换与异常恢复测试（8 个真实前端脚本场景）
 *
 * 严禁手写假并发控制器充数：
 * 直接通过 bootFrontendEnv 真实加载 public/js/api/client.js、
 * public/js/api/stock-selection-api.js、public/js/stock-selection.js、
 * public/js/security-hub.js 与 public/js/presenters/security-hub-presenter.js，
 * 若真实脚本加载报错或契约破坏，本测试直接失败！
 */

const assert = require('assert');
const { createSuiteTracker } = require('./lib/businessCoverage');
const {
  bootFrontendEnv,
  createDeferred,
  assertSettledUI,
} = require('./helpers/regression-harness');

function bootStockSelectionEnv(fetchImpl) {
  return bootFrontendEnv({
    html: `<!doctype html><html><body>
      <div id="stock-selection-root">
        <div id="ss-status" hidden></div>
        <div id="ss-screen-status" hidden></div>
        <div id="ss-candidates"></div>
        <div id="ss-table-wrap"></div>
        <select id="ss-market"><option value="CN">A股</option><option value="HK">港股</option></select>
        <select id="ss-strategy"><option value="investment_essentials_adapted_v2">投资要义</option><option value="graham_net_net_v1">格雷厄姆</option></select>
        <button id="ss-refresh" type="button">刷新</button>
      </div>
    </body></html>`,
    scripts: [
      'public/js/api/client.js',
      'public/js/api/stock-selection-api.js',
      'public/js/stock-selection.js',
    ],
    fetch: fetchImpl,
  });
}

function bootSecurityHubEnv(fetchImpl) {
  return bootFrontendEnv({
    html: `<!doctype html><html><body>
      <div id="security-hub-bar" hidden></div>
      <button id="security-watchlist-toggle" hidden></button>
      <button id="security-write-article-btn" hidden></button>
      <div id="stock-hub-bonds" hidden></div>
      <div id="stock-hub-arbitrage" hidden></div>
      <div id="stock-hub-articles"></div>
      <div id="bond-hub-arbitrage" hidden></div>
      <div id="bond-hub-articles"></div>
    </body></html>`,
    globals: {
      escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
      showToast: () => {},
    },
    scripts: [
      'public/js/api/client.js',
      'public/js/presenters/security-hub-presenter.js',
      'public/js/security-hub.js',
    ],
    fetch: fetchImpl,
  });
}

async function main() {
  const tracker = createSuiteTracker('T07', '前端并发、切换与异常恢复');

  // 1. 真实 stock-selection.js + stock-selection-api.js + client.js 完整装配 + 真实请求路径与候选渲染行为校验
  await tracker.runScenario('real_stock_selection_scripts_boot_cleanly', async () => {
    const calls = [];
    const env = bootStockSelectionEnv(async (url, init) => {
      calls.push({ url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
      const payload = {
        total: 1,
        items: [
          {
            code: '600519.SH',
            name: '贵州茅台',
            industry: '白酒',
            pb: 7.2,
            pe_ttm: 20.5,
            dividend_yield: 0.0325,
            market_cap: 1900000000000,
            selected: true,
          },
        ],
      };
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        clone() { return this; },
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    });
    try {
      assert.deepStrictEqual(env.errors, [], `真实 stock-selection 脚本加载不得报错: ${env.errors.join(' | ')}`);
      assert.ok(env.window.siteApi && typeof env.window.siteApi.get === 'function', '必须挂载真实 siteApi');
      // 严禁回退到测试预创建的 DOM 节点充当模块初始化成功！必须验证两个真实脚本的导出符号
      assert.ok(
        env.window.StockSelectionApi
        && typeof env.window.StockSelectionApi.listRuns === 'function'
        && typeof env.window.StockSelectionApi.screen === 'function',
        '真实 stock-selection-api.js 必须导出 StockSelectionApi（listRuns/screen）'
      );
      assert.ok(
        env.window.StockSelectionView
        && typeof env.window.StockSelectionView.renderMarkets === 'function'
        && typeof env.window.StockSelectionView.renderCandidates === 'function'
        && typeof env.window.StockSelectionView.renderPortfolio === 'function',
        '真实 stock-selection.js 必须导出 StockSelectionView（renderMarkets/renderCandidates/renderPortfolio）'
      );
      // F-03：真实调用 StockSelectionApi.screen()，核对请求路径必须精确为 /api/stock-selection/screen（防 /screen_wrong 漏检）
      const screenRes = await env.window.StockSelectionApi.screen({ market: 'CN', strategyCode: 'investment_essentials_adapted_v2' });
      assert.strictEqual(calls.length, 1, 'screen() 必须实际发起 1 次 HTTP 请求');
      assert.strictEqual(calls[0].url, '/api/stock-selection/screen', `screen() 请求路径错误：${calls[0].url}`);
      assert.strictEqual(String(calls[0].method).toUpperCase(), 'POST', 'screen() 必须使用 POST 方法');
      const sentBody = JSON.parse(calls[0].body);
      assert.strictEqual(sentBody.market, 'CN', 'screen() 必须序列化 market=CN');
      assert.strictEqual(sentBody.strategyCode, 'investment_essentials_adapted_v2', `screen() 必须传递策略参数 strategyCode，实得: ${calls[0].body}`);
      assert.strictEqual(screenRes.items[0].code, '600519.SH');

      // F-03：真实调用 StockSelectionView.renderCandidates()，核对 DOM 真实渲染证券代码与名称（防空转函数漏检）
      env.window.StockSelectionView.renderCandidates({
        market: 'CN',
        candidates: screenRes.items,
        totalCandidates: 1,
        candidatePage: 1,
        candidatePageSize: 20,
      });
      const candHtml = env.document.getElementById('ss-candidates').innerHTML || '';
      const candText = env.document.getElementById('ss-candidates').textContent || '';
      assert.ok(candHtml.length > 0 && candText.includes('600519') && candText.includes('贵州茅台'),
        `renderCandidates() 必须真实渲染候选证券代码与名称，实得: ${candText.slice(0, 120)}`);
      assertSettledUI(env, { statusSelectors: ['#ss-status', '#ss-screen-status'] });
    } finally {
      env.close();
    }
  });

  // 2. 真实 client.js AbortSignal 支持：返回受控 { ok:false, aborted:true } 且无未捕获 Promise 拒绝
  await tracker.runScenario('real_site_api_supports_abort_without_unhandled_rejection', async () => {
    const env = bootStockSelectionEnv((_url, init) => new Promise((_resolve, reject) => {
      if (init && init.signal) {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      }
    }));
    try {
      const ac = new env.window.AbortController();
      const pending = env.window.siteApi.get('/api/stock-selection/screen?market=HK', { signal: ac.signal });
      ac.abort();
      const res = await pending;
      assert.strictEqual(res.ok, false, '主动取消必须返回 ok=false');
      assert.strictEqual(res.aborted, true, '主动取消必须标记 aborted=true');
      assert.deepStrictEqual(env.errors, [], '主动取消不得产生未捕获 Promise 拒绝');
    } finally {
      env.close();
    }
  });

  // 3. 真实 security-hub-presenter.js + security-hub.js 完整装配与错误收口
  await tracker.runScenario('real_security_hub_scripts_boot_and_error_settled', async () => {
    const env = bootSecurityHubEnv(async () => ({
      ok: false,
      status: 500,
      headers: { get: () => 'application/json' },
      clone() { return this; },
      json: async () => ({ error: '全景服务异常' }),
      text: async () => '{"error":"全景服务异常"}',
    }));
    try {
      assert.deepStrictEqual(env.errors, []);
      assert.strictEqual(
        typeof env.window.securityHubShowHubError,
        'function',
        '真实 security-hub.js 必须导出 securityHubShowHubError（禁止函数缺失时静默跳过断言）'
      );
      env.window.securityHubShowHubError('测试异常收口');
      const bar = env.document.getElementById('security-hub-bar');
      assert.strictEqual(bar.hidden, false);
      assert.ok(bar.textContent.includes('测试异常收口'));
      assert.ok(bar.textContent.includes('重试'), '错误态必须保留可点击重试按钮');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  // 4. 真实 security-hub 并发切换：实际触发两次 loadSecurityHubContext，校验请求次数=2 且旧响应晚到不覆盖新 DOM
  await tracker.runScenario('real_security_hub_stale_response_ignored', async () => {
    const dOld = createDeferred();
    const dNew = createDeferred();
    const requestedUrls = [];
    const env = bootSecurityHubEnv(async (url) => {
      requestedUrls.push(String(url));
      const d = String(url).includes('00700.HK') ? dOld : dNew;
      const payload = await d.promise;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        clone() { return this; },
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    });
    try {
      const api = env.window.securityHubPresenter;
      assert.strictEqual(typeof api.loadSecurityHubContext, 'function', 'security-hub-presenter.js 必须导出真实 loadSecurityHubContext');
      const pOld = api.loadSecurityHubContext('00700.HK');
      const pNew = api.loadSecurityHubContext('600519.SH');
      assert.strictEqual(requestedUrls.length, 2, `应实际发起 2 次并发请求，实得 ${requestedUrls.length}`);

      dNew.resolve({
        found: true,
        security: { canonical_code: '600519.SH', name: '贵州茅台', asset_class: 'stock', market: 'CN' },
        companySecurities: [
          { canonical_code: '600519.SH', name: '贵州茅台', asset_class: 'stock', market: 'CN', is_current: true, status: 'listed' },
          { canonical_code: '110001.SH', name: '茅台关联债', asset_class: 'convertible_bond', market: 'CN', is_current: false, status: 'listed' },
        ],
        relatedBonds: [],
        relatedArbitrageCases: [],
        stockSelectionStatus: [],
        relatedArticles: [],
      });
      await pNew;

      dOld.resolve({
        found: true,
        security: { canonical_code: '00700.HK', name: '腾讯控股', asset_class: 'stock', market: 'HK' },
        companySecurities: [
          { canonical_code: '00700.HK', name: '腾讯控股', asset_class: 'stock', market: 'HK', is_current: true, status: 'listed' },
          { canonical_code: '80700.HK', name: '腾讯关联柜台', asset_class: 'stock', market: 'HK', is_current: false, status: 'listed' },
        ],
        relatedBonds: [],
        relatedArbitrageCases: [],
        stockSelectionStatus: [],
        relatedArticles: [],
      });
      await pOld;

      const barText = env.document.getElementById('security-hub-bar').textContent || '';
      assert.strictEqual(api.state.code, '600519.SH', '状态必须锁定最新证券 600519.SH');
      assert.ok(barText.includes('贵州茅台'), `最终 DOM 必须展示最新证券 贵州茅台，实得: ${barText}`);
      assert.ok(!barText.includes('腾讯控股'), `旧请求 00700.HK 晚到严禁覆盖新证券，实得: ${barText}`);
      assert.deepStrictEqual(env.errors, []);
      assertSettledUI(env, { statusSelectors: ['#security-hub-bar'] });
    } finally {
      env.close();
    }
  });

  // 5. 真实 client.js POST 请求体 JSON 序列化契约（防 [object Object]）
  await tracker.runScenario('real_site_api_serializes_json_body_and_handles_http_500', async () => {
    let seenInit = null;
    const env = bootStockSelectionEnv(async (_url, init) => {
      seenInit = init;
      return {
        ok: false,
        status: 500,
        headers: { get: () => 'application/json' },
        clone() { return this; },
        json: async () => ({ error: 'server_error' }),
        text: async () => '{"error":"server_error"}',
      };
    });
    try {
      const res = await env.window.siteApi.post('/api/test-echo', { market: 'CN', strategy: 'v2' });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.status, 500);
      assert.strictEqual(typeof seenInit.body, 'string', 'siteApi.post 必须序列化请求体为字符串');
      assert.deepStrictEqual(JSON.parse(seenInit.body), { market: 'CN', strategy: 'v2' });
    } finally {
      env.close();
    }
  });

  // 6. 真实 client.js 面对网络中断返回受控失败且 requestScope 自动隔离过期响应
  await tracker.runScenario('real_site_api_network_failure_and_request_scope_isolation', async () => {
    const env = bootStockSelectionEnv(async () => {
      throw new TypeError('Failed to fetch');
    });
    try {
      const res = await env.window.siteApi.get('/api/stock-selection/screen');
      assert.strictEqual(res.ok, false, '网络中断必须返回受控 ok=false');
      assert.strictEqual(typeof env.window.siteApi.createRequestScope, 'function', 'client.js 必须提供真实 createRequestScope');
      const scope = env.window.siteApi.createRequestScope();
      const d1 = createDeferred();
      const d2 = createDeferred();
      const seen = [];
      const p1 = scope.run(async ({ signal }) => {
        const v = await d1.promise;
        return { v, aborted: signal ? signal.aborted : false };
      }).then((r) => seen.push({ id: 1, r }));
      const p2 = scope.run(async ({ signal }) => {
        const v = await d2.promise;
        return { v, aborted: signal ? signal.aborted : false };
      }).then((r) => seen.push({ id: 2, r }));
      d2.resolve('NEW');
      await p2;
      d1.resolve('OLD');
      await p1;
      assert.strictEqual(seen.find((x) => x.id === 1).r.aborted, true, '旧请求 signal 必须被真实 RequestScope 取消');
      assert.strictEqual(seen.find((x) => x.id === 2).r.aborted, false, '最新请求不得被取消');
      assert.deepStrictEqual(env.errors, []);
    } finally {
      env.close();
    }
  });

  // 7. 真实 security-hub.js 负向收口（无 [object Object] / 无残留 loading / [hidden] 计算样式 none）
  await tracker.runScenario('real_security_hub_negative_ui_invariants', async () => {
    const env = bootSecurityHubEnv(async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, clone() { return this; }, json: async () => ({}), text: async () => '{}' }));
    try {
      assertSettledUI(env, { statusSelectors: ['#security-hub-bar'] });
    } finally {
      env.close();
    }
  });

  // 8. 真实 stock-selection.js 页面加载后无未捕获异常与非法对象文本
  await tracker.runScenario('real_stock_selection_negative_ui_invariants', async () => {
    const env = bootStockSelectionEnv(async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, clone() { return this; }, json: async () => ({}), text: async () => '{}' }));
    try {
      assertSettledUI(env, { statusSelectors: ['#ss-status', '#ss-screen-status'] });
    } finally {
      env.close();
    }
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// @test-tier: pure
// 第三轮组合回归：真实首页账户读取函数 + 真实行情刷新流程，验证
// 1) 持仓精简读取触发版本回退且完整读取 503 时，刷新立即失败、不调用净值保存、不重绘成功结果；
// 2) 自身保存同步版本后连续刷新继续走精简合并，不额外读取完整账户。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '../..');
const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const codeStart = index.indexOf('// 首页轻量账户摘要');
const codeEnd = index.indexOf('// 阶段二局部接口公用：从 API 返回的 data 对象刷新内存数据');
assert.ok(codeStart > 0 && codeEnd > codeStart, 'index.html 账户函数区必须存在');
const accountCode = index.slice(codeStart, codeEnd);
const quoteCode = fs.readFileSync(path.join(root, 'public/shared/core-quote.js'), 'utf8');

const TODAY = '2026-12-21';

function fullPayload(version) {
  return {
    positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }],
    trades: [{ id: 't-old' }],
    navHistory: [], cashFlows: [], version: version || 7, posVersion: 1, tradeVersion: 1,
    navVersion: 4, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
  };
}

async function boot() {
  const state = { mode: 'initial', fullRequests: 0, holdingsRequests: 0 };
  const toasts = [];
  const toastEl = { textContent: '', classList: { add() { toasts.push(toastEl.textContent); }, remove() {} } };
  let navCalls = 0;
  let renderCalls = 0;
  let renderStatsCalls = 0;
  const ctx = {
    console, Promise, Set, Map, Date,
    setTimeout: (fn, ms) => (Number(ms) >= 3000 ? 0 : setTimeout(fn, ms)),
    clearTimeout: (handle) => clearTimeout(handle),
    window: {},
    currentAccount: 'A', username: 'u', accountIdentity: 'i',
    data: { positions: [], trades: [], navHistory: [], cashFlows: [], hkRate: 0.91, _fullDataLoaded: false },
    TOTAL_ASSET: 0, priceChangeMap: {}, previousPriceMap: {},
    dataVersion: 0, dataPosVersion: 0, dataTradeVersion: 0, dataNavVersion: 0, dataCashVersion: 0,
    api: (p) => p, classifyCode: () => null, restorePriceChangeMap: () => {},
    fetchUnifiedHKRate: async () => null,
    localStorage: { getItem: () => null, setItem: () => {} },
    showToast: (m) => toasts.push(String(m)),
    todayCN: () => TODAY,
    marketForPosition: (p) => (p && p.subtype === '港股' ? 'HK' : 'CN'),
    isHkRealtimeRefreshAllowed: () => true,
    marketStateSnapshot: { markets: { CN: { businessDate: TODAY, status: 'open' }, HK: { businessDate: TODAY, status: 'open' } } },
    quoteDateCN: () => TODAY,
    refreshMarketStateSnapshot: async () => {},
    recognizeCode: () => null,
    getSystemPositionValue: () => 0,
    applyAuthoritativeMarketDelta: () => {},
    calcSummary: () => ({ total: 10 }),
    renderAll: () => { renderCalls++; },
    renderStats: () => { renderStatsCalls++; },
    renderReturnsChart: () => {},
    recordNav: async () => { navCalls++; },
    navCalls: () => navCalls,
    renderCalls: () => renderCalls,
    renderStatsCalls: () => renderStatsCalls,
    requests: [],
    document: { getElementById: (id) => (id === 'toast' ? toastEl : { classList: { add() {}, remove() {} } }) },
    generation: 0,
  };
  ctx.captureSmartImportScope = () => ({ g: ctx.generation });
  ctx.isSmartImportScopeCurrent = (scope) => scope.g === ctx.generation;
  ctx.window.holdingsQuoteApi = {
    quotes: async () => ({ ok: true, payload: { '600000': { price: 12, name: '测试股', change: 0.2, quote_time: TODAY + 'T15:00:00+08:00' } } }),
    hkRate: async () => ({ ok: true, payload: { rate: 0.91, rateDate: TODAY, confirmed: true, stale: false } }),
  };
  ctx.window.siteApi = {
    fetchResponse: async (url) => {
      ctx.requests.push(url);
      if (url.indexOf('scope=holdings') >= 0) {
        state.holdingsRequests++;
        if (state.mode === 'holdings503') return { ok: false, status: 503, json: async () => ({ error: '服务不可用' }) };
        return { ok: true, status: 200, json: async () => ({
          positions: [{ code: '600000', price: 12, quantity: 100, subtype: '沪市' }],
          version: state.holdingsVersion || 7, posVersion: 1, tradeVersion: 1, navVersion: state.holdingsNavVersion || 4,
          cashflowVersion: 1, totalAsset: 1200, valuation: { complete: true },
        }) };
      }
      if (url.indexOf('/api/data/A') === 0) {
        state.fullRequests++;
        if (state.mode === 'fallback503') return { ok: false, status: 503, json: async () => ({ error: '服务不可用' }) };
        return { ok: true, status: 200, json: async () => fullPayload(7) };
      }
      if (url.indexOf('scope=summary') >= 0) {
        return { ok: true, status: 200, json: async () => ({ positions: [], trades: [], navHistory: [], cashFlows: [], version: 7 }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(accountCode, ctx);
  vm.runInContext(quoteCode, ctx);
  return { ctx, state, toasts };
}

(async () => {
  // 1. 版本变化回退完整读取返回 503：刷新必须失败，不得调用净值保存或重绘成功结果
  {
    const { ctx, state, toasts } = await boot();
    await ctx.loadData('A');
    assert.strictEqual(ctx.data._fullDataLoaded, true);
    state.mode = 'fallback503';
    state.holdingsVersion = 8;
    state.holdingsNavVersion = 5;
    const beforeFull = state.fullRequests;
    const result = await ctx.refreshAllPrices();
    assert.ok(result && result.ok === false, '回退读取失败时刷新必须返回失败');
    assert.ok(state.fullRequests > beforeFull, '版本变化必须尝试回退完整读取');
    assert.strictEqual(ctx.navCalls(), 0, '任何必要读取失败时净值保存 PUT 次数必须为 0');
    assert.strictEqual(ctx.renderCalls(), 0, '读取失败不得重绘成功估值');
    assert.strictEqual(ctx.data.version, 7, '失败不得把旧账户数据替换成新版本');
    assert.ok(toasts.some((t) => t.indexOf('持仓数据读取失败') >= 0), '必须明确提示持仓读取失败');
    assert.ok(!toasts.some((t) => t.indexOf('行情刷新完成') >= 0), '不得提示刷新成功');
  }

  // 2. 自身保存同步版本后连续刷新仍走精简合并，不额外读取完整账户，并正常保存一次净值
  {
    const { ctx, state, toasts } = await boot();
    await ctx.loadData('A');
    const beforeFull = state.fullRequests;
    // 模拟精简回执应用：版本号同步到全局与账户对象
    ctx.syncDataVersions({ version: 8, posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1 }, { syncData: true });
    state.mode = 'ok';
    state.holdingsVersion = 8;
    state.holdingsNavVersion = 5;
    await ctx.refreshAllPrices();
    assert.strictEqual(state.fullRequests, beforeFull, '版本一致时刷新不得额外读取完整账户');
    assert.strictEqual(state.holdingsRequests, 1, '刷新只应请求一次持仓精简接口');
    assert.strictEqual(ctx.navCalls(), 1, '估值成功后应保存一次净值');
    assert.strictEqual(ctx.data.positions[0].price, 12, '持仓价格必须更新');
    assert.strictEqual(ctx.data.trades[0].id, 't-old', '交易明细保留');
    assert.strictEqual(ctx.data._fullDataLoaded, true, '完整数据标记保持');
    assert.ok(toasts.some((t) => t.indexOf('行情刷新完成') >= 0));
  }

  console.log('performance-round3-combined: 回退失败中止保存与自身保存后精简刷新合并通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });

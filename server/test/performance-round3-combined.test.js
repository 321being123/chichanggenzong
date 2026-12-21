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

async function boot(options) {
  const opt = options || {};
  const state = { mode: opt.mode || 'initial', fullRequests: 0, holdingsRequests: 0, holdingsCalls: 0 };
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
    currentAccount: opt.account || 'A', username: 'u', accountIdentity: 'i',
    data: opt.data || { positions: [], trades: [], navHistory: [], cashFlows: [], hkRate: 0.91, _fullDataLoaded: false },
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
    quotes: opt.quotes || (async () => ({ ok: true, payload: { '600000': { price: 12, name: '测试股', change: 0.2, quote_time: TODAY + 'T15:00:00+08:00' } } })),
    hkRate: opt.hkRate || (async () => ({ ok: true, payload: { rate: 0.91, rateDate: TODAY, confirmed: true, stale: false } })),
  };
  ctx.window.siteApi = {
    fetchResponse: async (url) => {
      ctx.requests.push(url);
      if (opt.fetchResponse) {
        const custom = await opt.fetchResponse(url, state, ctx);
        if (custom) return custom;
      }
      if (url.indexOf('scope=holdings') >= 0) {
        state.holdingsRequests++;
        if (url.indexOf('scope=holdings') >= 0) state.holdingsCalls++;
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

  // 3. 第四轮：汇率迟到触发第二次持仓读取，两次都失败（或重叠失败）时禁止保存净值、禁止提示成功
  for (const scenario of ['主请求先失败', '补读触发后失败']) {
    const state = { mode: 'ok' };
    let rateResolve = null;
    let holdingsAttempts = 0;
    const { ctx, toasts } = await boot({
      data: { positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }], trades: [], navHistory: [], cashFlows: [], hkRate: 0.9, _fullDataLoaded: true, _fullAccount: 'A', _fullOwner: 'u|i' },
      hkRate: () => new Promise((resolve) => {
        const delay = scenario === '主请求先失败' ? 1750 : 1650;
        setTimeout(() => resolve({ ok: true, payload: { rate: 0.92, rateDate: TODAY, fetchedAt: TODAY + 'T03:00:00Z', confirmed: true, stale: false } }), delay);
      }),
      quotes: async () => ({ ok: true, payload: { '00700': { price: 22, name: '港股', change: 0.1, quote_time: TODAY + 'T15:00:00+08:00' } } }),
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          holdingsAttempts++;
          const failAfter = scenario === '主请求先失败' ? 20 : 300;
          return await new Promise((resolve) => setTimeout(() => resolve({ ok: false, status: 503, json: async () => ({ error: '服务不可用' }) }), failAfter));
        }
        return null;
      },
    });
    // 预置：完整数据已加载（版本一致），避免触发回退完整读取，专注验证“两读都失败”
    ctx.data.version = 7; ctx.data.navVersion = 4;
    const result = await ctx.refreshAllPrices();
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(result && result.ok === false, scenario + '：持仓读取失败时刷新必须返回失败，实际 ' + JSON.stringify(result));
    assert.strictEqual(ctx.navCalls(), 0, scenario + '：读取失败时净值保存 PUT 次数必须为 0');
    assert.strictEqual(ctx.renderCalls(), 0, scenario + '：失败时不得绘制成功结果');
    assert.ok(toasts.some((t) => t.indexOf('持仓数据读取失败') >= 0), scenario + '：必须提示持仓读取失败');
    assert.ok(!toasts.some((t) => t.indexOf('行情刷新完成') >= 0), scenario + '：不得提示行情刷新完成');
    assert.ok(holdingsAttempts >= 1, scenario + '：必须实际尝试持仓读取');
  }

  // 4. 第四轮：完整账户加载必须整体采纳服务端汇率快照，不能被旧的统一缓存覆盖，也不能出现日期/数值错配
  {
    let fullPayloadData = {
      positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }],
      trades: [], navHistory: [], cashFlows: [], version: 3, posVersion: 1, tradeVersion: 1, navVersion: 2, cashflowVersion: 1,
      totalAsset: 211.6, hkRate: 0.93, hkRateDate: TODAY, hkRateFetchedAt: TODAY + 'T03:00:00Z',
      hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
    };
    let fullCalls = 0;
    const { ctx } = await boot({
      fetchResponse: async (url) => {
        if (url.indexOf('/api/data/A') === 0) {
          fullCalls++;
          if (fullCalls === 1) {
            return { ok: true, status: 200, json: async () => Object.assign({}, fullPayloadData, {
              hkRate: 0.91, hkRateDate: '2026-12-17', hkRateFetchedAt: '2026-12-17T02:00:00Z', totalAsset: 207,
            }) };
          }
          return { ok: true, status: 200, json: async () => Object.assign({}, fullPayloadData) };
        }
        return null;
      },
    });
    await ctx.loadData('A');
    assert.strictEqual(ctx.data.hkRate, 0.91, '首次加载应采用服务端汇率');
    // 第二次完整加载：服务端已改为 0.93（新日期/新抓取时间），页面缓存仍为 0.91，必须采纳服务端新值
    await ctx.loadData('A');
    assert.strictEqual(ctx.data.hkRate, 0.93, '完整加载不得被旧汇率缓存覆盖');
    assert.strictEqual(ctx.data.hkRateDate, TODAY);
    assert.strictEqual(ctx.unifiedHkRate, 0.93, '统一汇率缓存必须与采纳后的服务端快照一致');
    assert.strictEqual(ctx.unifiedHkSnapshot.rateDate, TODAY);
    // 同日抓取时间更新的汇率也必须整体采纳
    fullPayloadData = Object.assign({}, fullPayloadData, { hkRate: 0.94, hkRateFetchedAt: TODAY + 'T04:00:00Z' });
    await ctx.loadData('A');
    assert.strictEqual(ctx.data.hkRate, 0.94, '同日期但抓取时间更新的汇率应更新');
    assert.strictEqual(ctx.data.hkRateDate, TODAY);
    assert.strictEqual(ctx.unifiedHkRate, 0.94);
  }

  // 5. 第四轮：跨账户/摘要/精简读取的汇率快照同样整体更新，不得残留旧账户汇率或旧日期配新数值
  {
    let phase = 'A';
    const { ctx } = await boot({
      account: 'A',
      fetchResponse: async (url) => {
        if (url.indexOf('/api/data/B') === 0 && url.indexOf('scope=summary') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }], trades: [], navHistory: [], cashFlows: [],
            version: 2, totalAsset: 213.4, hkRate: 0.92, hkRateDate: '2026-12-19', hkRateFetchedAt: '2026-12-19T02:00:00Z',
            hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
          }) };
        }
        if (url.indexOf('scope=summary') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }], trades: [], navHistory: [], cashFlows: [],
            version: 2, totalAsset: 209.2, hkRate: 0.91, hkRateDate: '2026-12-17', hkRateFetchedAt: '2026-12-17T02:00:00Z',
            hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
          }) };
        }
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }],
            version: 2, posVersion: 1, tradeVersion: 1, navVersion: 2, cashflowVersion: 1, totalAsset: 211.6,
            hkRate: 0.93, hkRateDate: '2026-12-18', hkRateFetchedAt: '2026-12-18T02:00:00Z',
            hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/B') === 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }], trades: [], navHistory: [], cashFlows: [],
            version: 2, totalAsset: 213.4, hkRate: 0.92, hkRateDate: '2026-12-19', hkRateFetchedAt: '2026-12-19T02:00:00Z',
            hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
          }) };
        }
        return null;
      },
    });
    await ctx.loadAccountSummary('A');
    assert.strictEqual(ctx.data.hkRate, 0.91);
    assert.strictEqual(ctx.data.hkRateDate, '2026-12-17');
    assert.strictEqual(ctx.unifiedHkRate, 0.91);
    // 新账户 B 返回较新日期汇率：数值与日期必须一起切换，不得出现“新日期配旧汇率 0.89”
    ctx.currentAccount = 'B';
    ctx.accountLoadSequence++;
    await ctx.loadAccountSummary('B');
    assert.strictEqual(ctx.data.hkRate, 0.92, '新账户应采用服务端返回的较新汇率');
    assert.strictEqual(ctx.data.hkRateDate, '2026-12-19', '新账户日期必须同步');
    assert.strictEqual(ctx.unifiedHkRate, 0.92, '统一缓存数值必须同步');
    assert.strictEqual(ctx.unifiedHkSnapshot.rateDate, '2026-12-19', '统一缓存日期必须与数值一致');
    // 持仓精简读取返回的日期比缓存旧（12-18 < 12-19）时不得覆盖新汇率，data 必须整套保持 12-19 的 0.92
    await ctx.loadHoldingsData('B');
    assert.strictEqual(ctx.data.hkRate, 0.92, '旧日期汇率不得覆盖已确认的新汇率');
    assert.strictEqual(ctx.data.hkRateDate, '2026-12-19');
    assert.strictEqual(ctx.unifiedHkRate, 0.92);
    assert.strictEqual(ctx.unifiedHkSnapshot.rateDate, '2026-12-19');
  }

  console.log('performance-round3-combined: 回退失败中止保存、双读取失败禁止保存、自身保存后精简刷新与汇率快照整体采纳通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });

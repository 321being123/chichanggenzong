// @test-tier: pure
// 第三轮组合回归：真实首页账户读取函数 + 真实行情刷新流程，验证
// 1) 持仓精简读取触发版本回退且完整读取 503 时，刷新立即失败、不调用净值保存、不重绘成功结果；
// 2) 自身保存同步版本后连续刷新继续走精简合并，不额外读取完整账户。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '../..');
const bootstrap = fs.readFileSync(path.join(root, 'public/js/views/account-bootstrap.js'), 'utf8');
const codeStart = bootstrap.indexOf('// 首页轻量账户摘要');
const codeEnd = bootstrap.indexOf('// 阶段二局部接口公用：从 API 返回的 data 对象刷新内存数据');
assert.ok(codeStart > 0 && codeEnd > codeStart, 'account-bootstrap.js 账户函数区必须存在');
const accountCode = bootstrap.slice(codeStart, codeEnd);
const quoteCode = fs.readFileSync(path.join(root, 'public/shared/core-quote.js'), 'utf8');
const returnsSource = fs.readFileSync(path.join(root, 'public/shared/core-returns.js'), 'utf8');
const returnsCode = returnsSource.slice(returnsSource.indexOf('function applyNavReceiptRow'), returnsSource.indexOf('function renderReturnsStats()'));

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
  let returnsChartCalls = 0;
  const renderTotals = [];
  const renderStatsSpy = () => { renderStatsCalls++; };
  const renderReturnsSpy = () => { returnsChartCalls++; };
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
    renderAll: () => {
      renderCalls++; renderTotals.push(Number(ctx.TOTAL_ASSET));
      renderStatsSpy();
      renderReturnsSpy();
    },
    renderStats: renderStatsSpy,
    renderReturnsChart: renderReturnsSpy,
    recordNav: async () => { navCalls++; },
    _isFiniteNumber: (v) => typeof v === 'number' && Number.isFinite(v),
    navCalls: () => navCalls,
    renderCalls: () => renderCalls,
    renderStatsCalls: () => renderStatsCalls,
    returnsChartCalls: () => returnsChartCalls,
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
    requestRaw: opt.requestRaw || (async () => ({ error: 'not configured', status: 0 })),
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
  if (opt.withReturns) vm.runInContext(returnsCode, ctx);
  return { ctx, state, toasts, renderTotals };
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

  // 6. 第五轮：其他窗口补录历史净值后，精简回执不能把历史净值版本错误标成已同步；下一次刷新必须补读完整历史
  for (const delivery of ['normal', 'offline']) {
    let fullCalls = 0;
    const initialFull = {
      positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], trades: [{ id: 't-old' }],
      navHistory: [{ date: '2026-12-20', nav: 100, totalAsset: 1000 }], cashFlows: [], version: 8,
      posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
    };
    const updatedFull = Object.assign({}, initialFull, {
      version: 9, navVersion: 7, totalAsset: 1010,
      navHistory: [
        { date: '2026-12-19', nav: 99, totalAsset: 990 },
        { date: '2026-12-20', nav: 100, totalAsset: 1000 },
        { date: '2026-12-21', nav: 101, totalAsset: 1010 },
      ],
    });
    let issuedToken = '';
    const { ctx, toasts } = await boot({
      withReturns: true,
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: initialFull.positions, version: 9, posVersion: 1, tradeVersion: 1,
            navVersion: 7, cashflowVersion: 1, totalAsset: 1010, valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/A') === 0) {
          fullCalls++;
          return { ok: true, status: 200, json: async () => (fullCalls === 1 ? initialFull : updatedFull) };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        if (String(url).indexOf('/api/nav/attribution/') === 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 5, previousTotalAsset: 1000 } }) } };
        }
        if (url.indexOf('/api/nav/') >= 0) {
          issuedToken = JSON.parse(opts.body).receiptToken;
          if (delivery === 'offline') return { error: '网络异常', status: 0 };
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
            status: 'saved', date: TODAY,
            versions: { version: 9, navVersion: 7, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
            row: { date: TODAY, nav: 101, totalAsset: 1010, diagnostics: { receiptToken: issuedToken } },
            totalAssetComplete: true, performanceHistory: [{ date: TODAY, nav: 101 }],
          } }) } };
        }
        if (url.indexOf('/api/accounts/') >= 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
            status: 'present', versions: { version: 9, navVersion: 7 },
            row: { date: TODAY, nav: 101, totalAsset: 1010, diagnostics: { receiptToken: issuedToken } },
          } }) } };
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await ctx.loadData('A');
    assert.strictEqual(ctx.data.navHistory.length, 1);
    await ctx.recordNav();
    if (delivery === 'offline') {
      // 断网确认后已立即重读完整账户：历史净值与业绩数据必须当场完整，不再只靠下一次刷新
      assert.strictEqual(fullCalls, 2, '断网确认保存后应立即补读完整账户同步历史净值与业绩');
      assert.strictEqual(ctx.data.navHistory.length, 3, '断网确认后页面必须立即拿到其他窗口补录的历史净值');
      assert.ok(ctx.data.navHistory.some((n) => n.date === '2026-12-19'));
    } else {
      assert.strictEqual(ctx.data._navHistoryNeedsReload, true, delivery + '：历史净值版本一次跳超过 1 必须标记需要补读');
      const merged = await ctx.loadHoldingsData('A');
      assert.strictEqual(fullCalls, 2, delivery + '：检测到历史净值需补读必须回退完整账户读取');
      assert.strictEqual(merged.navHistory.length, 3, delivery + '：补读后页面必须拿到其他窗口补录的历史净值');
      assert.ok(merged.navHistory.some((n) => n.date === '2026-12-19'));
      assert.ok(!merged._navHistoryNeedsReload, delivery + '：补读成功后清除待补读标记');
    }
  }

  // 6b. 单窗口正常保存（navVersion 只增 1）不得触发历史补读，保留正常刷新的精简合并优化
  {
    let fullCalls = 0;
    const initialFull = {
      positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], trades: [{ id: 't-old' }],
      navHistory: [{ date: '2026-12-20', nav: 100, totalAsset: 1000 }], cashFlows: [], version: 8,
      posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
    };
    const { ctx } = await boot({
      withReturns: true,
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: initialFull.positions, version: 9, posVersion: 1, tradeVersion: 1,
            navVersion: 6, cashflowVersion: 1, totalAsset: 1010, valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/A') === 0) {
          fullCalls++;
          return { ok: true, status: 200, json: async () => initialFull };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        const token = JSON.parse(opts.body).receiptToken;
        return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
          status: 'saved', date: TODAY, versions: { version: 9, navVersion: 6, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          row: { date: TODAY, nav: 101, totalAsset: 1010, diagnostics: { receiptToken: token } }, totalAssetComplete: true,
        } }) } };
      },
    });
    await ctx.loadData('A');
    await ctx.recordNav();
    assert.strictEqual(ctx.data._navHistoryNeedsReload, undefined, '单窗口正常保存不得标记历史需要补读');
    const merged = await ctx.loadHoldingsData('A');
    assert.strictEqual(fullCalls, 1, '单窗口正常保存后刷新仍应走持仓精简合并，不额外完整读取');
    assert.strictEqual(merged.navHistory.length, 2);
  }

  // 7. 第五轮：汇率迟到时补读必须等旧在途结束再重新读取，并在净值保存后重绘总资产卡片
  {
    let holdingsCalls = 0;
    let rateResolve;
    const { ctx, renderTotals } = await boot({
      withReturns: true,
      data: { positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }],
        trades: [], navHistory: [], cashFlows: [], hkRate: 0.98, hkRateDate: TODAY,
        hkRateFetchedAt: TODAY + 'T01:00:00Z', hkRateConfirmed: true, version: 7, posVersion: 1,
        tradeVersion: 1, navVersion: 4, cashflowVersion: 1, totalAsset: 217.6, _fullDataLoaded: false },
      hkRate: () => new Promise((resolve) => {
        rateResolve = () => resolve({ ok: true, payload: { rate: 0.99, rateDate: TODAY, fetchedAt: TODAY + 'T02:00:00Z', confirmed: true, stale: false } });
        setTimeout(() => { if (rateResolve) rateResolve(); }, 1650);
      }),
      quotes: async () => ({ ok: true, payload: { '00700': { price: 22, name: '港股', change: 0.1, quote_time: TODAY + 'T15:00:00+08:00' } } }),
      fetchResponse: async (url, state, c) => {
        if (url.indexOf('scope=holdings') >= 0) {
          holdingsCalls++;
          const attempt = holdingsCalls;
          if (attempt === 1) {
            return await new Promise((resolve) => setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({
              positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }],
              version: c.data.version || 7, posVersion: 1, tradeVersion: 1, navVersion: c.data.navVersion || 4, cashflowVersion: 1,
              totalAsset: 217.6, hkRate: 0.98, hkRateDate: TODAY, hkRateFetchedAt: TODAY + 'T01:00:00Z',
              hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
            }) }), 350));
          }
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }],
            version: c.data.version || 8, posVersion: 1, tradeVersion: 1, navVersion: c.data.navVersion || 5, cashflowVersion: 1,
            totalAsset: 218.8, hkRate: 0.99, hkRateDate: TODAY, hkRateFetchedAt: TODAY + 'T02:00:00Z',
            hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/A') === 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }],
            trades: [], navHistory: [], cashFlows: [], version: 8, posVersion: 1, tradeVersion: 1, navVersion: 5,
            cashflowVersion: 1, totalAsset: 218.8, hkRate: 0.99, hkRateDate: TODAY, hkRateFetchedAt: TODAY + 'T02:00:00Z',
            hkRateConfirmed: true, hkRateSource: 'market_fx', valuation: { complete: true },
          }) };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        const token = JSON.parse(opts.body).receiptToken;
        return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
          status: 'saved', date: TODAY, versions: { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          row: { date: TODAY, nav: 109.4, totalAsset: 218.8, diagnostics: { receiptToken: token } }, totalAssetComplete: true,
        } }) } };
      },
    });
    // 初始化数据为完整对象（按真实启动路径绑定已加载账户）
    ctx.data._fullDataLoaded = true;
    ctx.data._fullAccount = 'A';
    ctx.data._fullOwner = 'u|i';
    ctx.dataVersion = 7; ctx.dataNavVersion = 4;
    await ctx.refreshAllPrices();
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(holdingsCalls >= 2, '汇率迟到后必须重新发起一次持仓读取，不能复用旧估值（实际 ' + holdingsCalls + ' 次）');
    assert.strictEqual(ctx.data.totalAsset, 218.8, '页面内存总资产必须更新为服务端确认的新估值');
    assert.strictEqual(ctx.TOTAL_ASSET, 218.8, '页面总资产卡片取值必须与服务端确认结果一致');
    assert.strictEqual(renderTotals[renderTotals.length - 1], 218.8, '最终一次绘制必须是新总资产，不能停留在旧金额');
  }

  // 6c. 第五轮补充：受保护券商快照跳过保存时，若净值版本增量不是预期的 0（其他窗口改了历史净值），同样必须标记补读
  {
    let fullCalls = 0;
    const initialFull = {
      positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], trades: [{ id: 't-old' }],
      navHistory: [{ date: '2026-12-20', nav: 100, totalAsset: 1000 }], cashFlows: [], version: 8,
      posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
    };
    const updatedFull = Object.assign({}, initialFull, {
      version: 9, navVersion: 7,
      navHistory: [
        { date: '2026-12-19', nav: 99, totalAsset: 990 },
        { date: '2026-12-20', nav: 100, totalAsset: 1000 },
        { date: '2026-12-21', nav: 101, totalAsset: 1010 },
      ],
    });
    let navVersionInReceipt = 7;
    const cloneFull = (obj) => JSON.parse(JSON.stringify(obj));
    const { ctx, toasts } = await boot({
      withReturns: true,
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: initialFull.positions, version: 9, posVersion: 1, tradeVersion: 1,
            navVersion: 7, cashflowVersion: 1, totalAsset: 1010, valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/A') === 0) {
          fullCalls++;
          return { ok: true, status: 200, json: async () => cloneFull(fullCalls === 1 ? initialFull : updatedFull) };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        if (String(url).indexOf('/api/nav/attribution/') === 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 5, previousTotalAsset: 1000 } }) } };
        }
        if (url.indexOf('/api/nav/') >= 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
            status: 'skipped_protected', date: TODAY,
            versions: { version: 9, navVersion: navVersionInReceipt, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
            row: { date: TODAY, nav: 109, totalAsset: 1090, isLocked: true },
            totalAssetComplete: true,
          } }) } };
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await ctx.loadData('A');
    await ctx.recordNav();
    assert.strictEqual(ctx.data._navHistoryNeedsReload, true, '受保护跳过时净值版本增量不为 0 必须标记历史补读');
    assert.ok(toasts.some((t) => t.indexOf('券商导入快照已锁定') >= 0));
    const merged = await ctx.loadHoldingsData('A');
    assert.strictEqual(fullCalls, 2, '受保护跳过后检测到历史变化必须回退完整读取');
    assert.strictEqual(merged.navHistory.length, 3);
    assert.ok(merged.navHistory.some((n) => n.date === '2026-12-19'));

    // 无其他窗口修改（受保护跳过增量 0）：不得触发完整补读
    const clean = await boot({
      withReturns: true,
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: initialFull.positions, version: 8, posVersion: 1, tradeVersion: 1,
            navVersion: 5, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/A') === 0) {
          clean.fullCalls = (clean.fullCalls || 0) + 1;
          return { ok: true, status: 200, json: async () => cloneFull(initialFull) };
        }
        return null;
      },
      requestRaw: async (url) => {
        if (url.indexOf('/api/nav/') >= 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
            status: 'skipped_protected', date: TODAY, versions: { version: 8, navVersion: 5 },
            row: { date: TODAY, nav: 100, totalAsset: 1000, isLocked: true }, totalAssetComplete: true,
          } }) } };
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await clean.ctx.loadData('A');
    await clean.ctx.recordNav();
    assert.strictEqual(clean.ctx.data._navHistoryNeedsReload, undefined, '受保护跳过且无并发改动时不得标记补读');
    const mergedClean = await clean.ctx.loadHoldingsData('A');
    assert.strictEqual(clean.fullCalls, 1, '受保护跳过且无并发改动仍走精简合并');
    assert.strictEqual(mergedClean.navHistory.length, 2, '受保护跳过且无并发改动时仅合并精简回执，不触发完整补读');
  }

  // 8. 第六轮：汇率补读先完成并替换 data 对象后，正在进行的净值保存必须继续处理回执/重试/失败提示，不能被当成过期请求丢弃
  for (const scenario of ['normal', 'conflict', 'fail503', 'offline']) {
    let releasePut = null;
    let putCalls = 0;
    let summaryCalls = 0;
    let fullCalls = 0;
    let issuedToken = '';
    const initialFull = {
      positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], trades: [{ id: 't-old' }],
      navHistory: [{ date: '2026-12-20', nav: 100, totalAsset: 1000 }], cashFlows: [], version: 8,
      posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
      performanceHistory: [{ date: '2026-12-20', nav: 100, totalAsset: 1000 }],
    };
    const afterSaveFull = Object.assign({}, initialFull, {
      version: 9, navVersion: 6, totalAsset: 1005,
      navHistory: [
        { date: '2026-12-20', nav: 100, totalAsset: 1000 },
        { date: TODAY, nav: 101, totalAsset: 1005 },
      ],
      performanceHistory: [
        { date: '2026-12-20', nav: 100, totalAsset: 1000 },
        { date: TODAY, nav: 101, totalAsset: 1005 },
      ],
    });
    const receiptPayload = () => ({ ok: true, receipt: {
      status: 'saved', date: TODAY, versions: { version: 9, navVersion: 6, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
      row: { date: TODAY, nav: 101, totalAsset: 1005, diagnostics: { receiptToken: issuedToken } },
      totalAssetComplete: true, performanceHistory: [{ date: TODAY, nav: 101, totalAsset: 1005 }],
    } });
    const { ctx, toasts } = await boot({
      withReturns: true,
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: initialFull.positions, version: 8, posVersion: 1, tradeVersion: 1,
            navVersion: 5, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
          }) };
        }
        if (url.indexOf('/api/data/A') === 0 && url.indexOf('scope=') < 0) {
          fullCalls++;
          return { ok: true, status: 200, json: async () => (fullCalls === 1 ? initialFull : afterSaveFull) };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        if (String(url).indexOf('/api/nav/attribution/') === 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 5, previousTotalAsset: 1000 } }) } };
        }
        if (url.indexOf('/api/nav/') >= 0) {
          putCalls++;
          issuedToken = JSON.parse(opts.body).receiptToken;
          if (putCalls === 1) {
            if (scenario === 'normal') return await new Promise((resolve) => { releasePut = () => resolve({ response: { ok: true, status: 200, json: async () => receiptPayload() } }); });
            if (scenario === 'conflict') return await new Promise((resolve) => { releasePut = () => resolve({ response: { ok: false, status: 409, json: async () => ({ error: '数据已在其他窗口被修改，请刷新页面后重试', code: 'VERSION_CONFLICT' }) } }); });
            if (scenario === 'fail503') return await new Promise((resolve) => { releasePut = () => resolve({ response: { ok: false, status: 503, json: async () => ({ error: '甲服务暂时不可用' }) } }); });
            return await new Promise((resolve) => { releasePut = () => resolve({ error: '网络异常', status: 0 }); });
          }
          return { response: { ok: true, status: 200, json: async () => receiptPayload() } };
        }
        if (url.indexOf('/api/data/A') === 0 && url.indexOf('scope=summary') >= 0) {
          summaryCalls++;
          return { response: { ok: true, status: 200, json: async () => ({ version: 9, navVersion: 6 }) } };
        }
        if (url.indexOf('/api/accounts/') >= 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
            status: 'present', versions: { version: 9, navVersion: 6 },
            row: { date: TODAY, nav: 101, totalAsset: 1005, diagnostics: { receiptToken: issuedToken } },
          } }) } };
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await ctx.loadData('A');
    const oldDataRef = ctx.data;
    const saving = ctx.recordNav();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(releasePut, scenario + '：保存请求应已发出');
    // 模拟汇率迟到补读先完成：持仓精简合并替换整个 data 对象
    await ctx.loadHoldingsData('A');
    assert.notStrictEqual(ctx.data, oldDataRef, scenario + '：补读后 data 对象已替换');
    releasePut();
    await saving;
    if (scenario === 'normal') {
      assert.strictEqual(putCalls, 1);
      assert.strictEqual(ctx.data.totalAsset, 1005, '补读先完成时正常保存回执仍必须落到新数据对象');
      assert.strictEqual(ctx.data.navHistory.length, 2, '补读先完成时正常保存回执必须补充当天净值');
    } else if (scenario === 'conflict') {
      assert.strictEqual(summaryCalls, 1, '补读先完成时 409 仍必须同步版本');
      assert.strictEqual(putCalls, 2, '补读先完成时 409 仍必须重试一次');
      assert.strictEqual(ctx.data.navHistory.length, 2, '重试成功回执必须落到新数据对象');
    } else if (scenario === 'fail503') {
      assert.strictEqual(putCalls, 1);
      assert.ok(toasts.some((t) => t.indexOf('甲服务暂时不可用') >= 0), '补读先完成时保存失败仍必须提示用户');
      assert.strictEqual(ctx.data.navHistory.length, 1, '保存失败不得追加当天净值');
    } else {
      assert.strictEqual(putCalls, 1);
      assert.ok(toasts.some((t) => t.indexOf('已核对本次今日净值已保存') >= 0), '补读先完成时断网核对仍必须执行并提示');
      assert.strictEqual(ctx.data.navHistory.length, 2, '断网核对确认成功后数据必须含当天净值');
      assert.ok(Array.isArray(ctx.data.performanceHistory) && ctx.data.performanceHistory.length >= 1, '断网核对确认后业绩历史必须同步');
    }
  }

  // 9. 第六轮：首次保存后断网核对确认，收益区依赖的业绩历史必须同步（不能只补 navHistory 导致收益区显示无记录）
  {
    let fullCalls = 0;
    let issuedToken = '';
    const emptyFull = {
      positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], trades: [],
      navHistory: [], cashFlows: [], performanceHistory: [], version: 1, posVersion: 1, tradeVersion: 1,
      navVersion: 0, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true },
    };
    const savedFull = Object.assign({}, emptyFull, {
      version: 2, navVersion: 1,
      navHistory: [{ date: TODAY, nav: 1, totalAsset: 1000 }],
      performanceHistory: [{ date: TODAY, nav: 1, totalAsset: 1000, dayChange: null, basisStatus: 'complete' }],
    });
    const { ctx, toasts } = await boot({
      withReturns: true,
      fetchResponse: async (url) => {
        if (url.indexOf('/api/data/A') === 0 && url.indexOf('scope=') < 0) {
          fullCalls++;
          return { ok: true, status: 200, json: async () => (fullCalls === 1 ? emptyFull : savedFull) };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        if (String(url).indexOf('/api/nav/attribution/') === 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 5, previousTotalAsset: 1000 } }) } };
        }
        if (url.indexOf('/api/nav/') >= 0) {
          issuedToken = JSON.parse(opts.body).receiptToken;
          return { error: '网络异常', status: 0 };
        }
        if (url.indexOf('/api/accounts/') >= 0) {
          return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
            status: 'present', versions: { version: 2, navVersion: 1 },
            row: { date: TODAY, nav: 1, totalAsset: 1000, diagnostics: { receiptToken: issuedToken } },
          } }) } };
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await ctx.loadData('A');
    assert.strictEqual(ctx.data.performanceHistory.length, 0);
    await ctx.recordNav();
    assert.ok(toasts.some((t) => t.indexOf('已核对本次今日净值已保存') >= 0));
    assert.strictEqual(ctx.data.navHistory.length, 1, '断网确认后净值历史必须含当天记录');
    assert.strictEqual(ctx.data.performanceHistory.length, 1, '断网确认后业绩历史必须同步，不得为 0 条');
    assert.strictEqual(ctx.data.performanceHistory[0].date, TODAY);
  }

  // 10. 第六轮：一次普通行情刷新只通过 renderAll 统一绘制，renderStats/renderReturnsChart 不得被重复额外调用
  {
    const { ctx, toasts } = await boot({
      withReturns: true,
      data: { positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], trades: [], navHistory: [], cashFlows: [],
        hkRate: 0.9, version: 7, posVersion: 1, tradeVersion: 1, navVersion: 4, cashflowVersion: 1, totalAsset: 1000, valuation: { complete: true } },
      quotes: async () => ({ ok: true, payload: { '600000': { price: 12, name: '测试股', change: 0.2, quote_time: TODAY + 'T15:00:00+08:00' } } }),
      fetchResponse: async (url) => {
        if (url.indexOf('scope=holdings') >= 0) {
          return { ok: true, status: 200, json: async () => ({
            positions: [{ code: '600000', price: 12, quantity: 100, subtype: '沪市' }], version: 7, posVersion: 1,
            tradeVersion: 1, navVersion: 4, cashflowVersion: 1, totalAsset: 1200, valuation: { complete: true },
          }) };
        }
        return null;
      },
      requestRaw: async (url, opts) => {
        const token = JSON.parse(opts.body).receiptToken;
        return { response: { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
          status: 'saved', date: TODAY, versions: { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          row: { date: TODAY, nav: 1.2, totalAsset: 1200, diagnostics: { receiptToken: token } }, totalAssetComplete: true,
          navAttribution: { complete: true, currentDate: TODAY, totalChange: 200, previousTotalAsset: 1000 },
        } }) } };
      },
    });
    ctx.data._fullDataLoaded = true;
    ctx.data._fullAccount = 'A';
    ctx.data._fullOwner = 'u|i';
    ctx.dataVersion = 7; ctx.dataNavVersion = 4;
    await ctx.refreshAllPrices();
    assert.ok(ctx.renderStatsCalls() >= 1, '刷新必须绘制统计');
    assert.ok(ctx.renderStatsCalls() <= 2, '一次刷新加保存回执最多绘制两次统计，不得重复外部调用（实际 ' + ctx.renderStatsCalls() + ' 次）');
    assert.ok(ctx.returnsChartCalls() <= 2, '一次刷新加保存回执最多绘制两次收益曲线（实际 ' + ctx.returnsChartCalls() + ' 次）');
  }

  console.log('performance-round3-combined: 回退失败中止保存、双读取失败禁止保存、历史净值补读、汇率迟到补读与卡片重绘、保存不被补读丢弃、断网业绩同步与去重绘制通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });

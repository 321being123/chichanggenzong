// @test-tier: pure
// 第八轮（第七轮验收）组合回归：真实刷新/回执/持仓读取函数 + 延迟汇率/延迟回执交错，
// 1) 已提交的旧保存回执晚到时不得覆盖更新后的资产、版本与业绩；
// 2) 反向顺序（回执先到、汇率后到）必须重读权威业绩；
// 3) 断网核对确认且完整读取失败时，收益区必须更新当天已确认净值并标记待同步；下一次刷新恢复权威结果。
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
const YESTERDAY = '2026-12-20';
const T1 = TODAY + 'T01:00:00Z';
const T2 = TODAY + 'T02:00:00Z';

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function navRow(day, nav, totalAsset) {
  return { date: day, nav: nav, totalAsset: totalAsset, invested: 200 };
}

function perfRow(day, nav, totalAsset) {
  return { date: day, nav: nav, totalAsset: totalAsset, invested: 200, dayChange: null, basis: null, basisStatus: 'complete' };
}

function initialFull() {
  return {
    positions: [{ code: '00700', name: '腾讯控股', price: 12, quantity: 10, subtype: '港股', type: '港股' }],
    trades: [], cash: 100, cashFlows: [],
    navHistory: [navRow(YESTERDAY, 1, 200)],
    performanceHistory: [perfRow(YESTERDAY, 1, 200)],
    version: 7, posVersion: 1, tradeVersion: 1, navVersion: 4, cashflowVersion: 1,
    totalAsset: 217.6, totalAssetComplete: true,
    hkRate: 0.98, hkRateDate: TODAY, hkRateFetchedAt: T1, hkRateConfirmed: true, hkRateSource: 'market_fx',
    valuation: { complete: true },
  };
}

// 服务端在 0.98 汇率保存 217.60 后的真实状态（净值 1.0880）；之后汇率改为 0.99 -> 当前估值/业绩 218.80（净值 1.0940）。
function savedFullAtOldRate() {
  return {
    positions: [{ code: '00700', name: '腾讯控股', price: 12, quantity: 10, subtype: '港股', type: '港股' }],
    trades: [], cash: 100, cashFlows: [],
    navHistory: [navRow(YESTERDAY, 1, 200), navRow(TODAY, 1.088, 217.6)],
    performanceHistory: [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.088, 217.6)],
    version: 8, posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1,
    totalAsset: 217.6, totalAssetComplete: true,
    hkRate: 0.98, hkRateDate: TODAY, hkRateFetchedAt: T1, hkRateConfirmed: true, hkRateSource: 'market_fx',
    valuation: { complete: true },
  };
}

function canonicalFullAtNewRate() {
  return {
    positions: [{ code: '00700', name: '腾讯控股', price: 12, quantity: 10, subtype: '港股', type: '港股' }],
    trades: [], cash: 100, cashFlows: [],
    navHistory: [navRow(YESTERDAY, 1, 200), navRow(TODAY, 1.088, 217.6)],
    performanceHistory: [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.094, 218.8)],
    version: 8, posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1,
    totalAsset: 218.8, totalAssetComplete: true,
    hkRate: 0.99, hkRateDate: TODAY, hkRateFetchedAt: T2, hkRateConfirmed: true, hkRateSource: 'market_fx',
    valuation: { complete: true },
  };
}

function holdingsPayload(source) {
  var s = source || {};
  return {
    positions: clone(s.positions), version: s.version, posVersion: s.posVersion, tradeVersion: s.tradeVersion,
    navVersion: s.navVersion, cashflowVersion: s.cashflowVersion, totalAsset: s.totalAsset,
    totalAssetComplete: true, valuation: clone(s.valuation),
    hkRate: s.hkRate, hkRateDate: s.hkRateDate, hkRateFetchedAt: s.hkRateFetchedAt,
    hkRateConfirmed: s.hkRateConfirmed, hkRateSource: s.hkRateSource,
  };
}

function receiptBody(token, row, versions, perf) {
  return {
    ok: true,
    receipt: {
      status: 'saved', date: TODAY, versions: versions,
      row: Object.assign({ date: TODAY, diagnostics: { receiptToken: token } }, row),
      totalAssetComplete: true,
      performanceHistory: perf,
    },
  };
}

function jsonResponse(status, body) {
  return { response: { ok: status >= 200 && status < 300, status, json: async () => body } };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(check, timeoutMs) {
  var deadline = Date.now() + (timeoutMs || 2500);
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(10);
  }
  return false;
}
function near(actual, expected) {
  assert.ok(Number.isFinite(Number(actual)) && Math.abs(Number(actual) - expected) < 1e-6,
    'expected ' + expected + ', got ' + actual);
}

function boot(options) {
  const opt = options || {};
  const state = {
    full: clone(opt.initialFull || initialFull()),
    fullMode: 'ok',
    fullCalls: 0,
    holdingsCalls: 0,
    holdSource: null,
    putCalls: 0,
    requests: [],
    toasts: [],
    navMethods: [],
  };
  const renderTotals = [];
  let renderCalls = 0;
  const toastEl = { textContent: '', classList: { add() { state.toasts.push(toastEl.textContent); }, remove() {} } };
  const ctx = {
    console, Promise, Set, Map, Date,
    setTimeout: (fn, ms) => (Number(ms) >= 3000 ? 0 : setTimeout(fn, ms)),
    clearTimeout: (handle) => clearTimeout(handle),
    window: {},
    currentAccount: 'A', username: 'u', accountIdentity: 'i',
    data: { positions: [], trades: [], navHistory: [], cashFlows: [], hkRate: 0.868, _fullDataLoaded: false },
    TOTAL_ASSET: 0, priceChangeMap: {}, previousPriceMap: {},
    dataVersion: 0, dataPosVersion: 0, dataTradeVersion: 0, dataNavVersion: 0, dataCashVersion: 0,
    api: (p) => p, classifyCode: () => null, restorePriceChangeMap: () => {},
    _isFiniteNumber: (v) => typeof v === 'number' && Number.isFinite(v),
    fetchUnifiedHKRate: async () => null,
    localStorage: { getItem: () => null, setItem: () => {} },
    showToast: (m) => state.toasts.push(String(m)),
    todayCN: () => TODAY,
    marketForPosition: (p) => (p && p.subtype === '港股' ? 'HK' : 'CN'),
    isHkRealtimeRefreshAllowed: () => true,
    isHkMarketTradingNow: () => true,
    marketStateSnapshot: { markets: { CN: { businessDate: TODAY, status: 'open' }, HK: { businessDate: TODAY, status: 'open' } } },
    quoteDateCN: () => TODAY,
    refreshMarketStateSnapshot: async () => {},
    recognizeCode: () => null,
    getSystemPositionValue: () => 0,
    applyAuthoritativeMarketDelta: () => {},
    calcSummary: () => ({ total: 10 }),
    renderAll: () => {
      renderCalls++;
      renderTotals.push(Number(ctx.TOTAL_ASSET));
    },
    renderStats: () => {},
    renderReturnsChart: () => {},
    document: { getElementById: (id) => (id === 'toast' ? toastEl : { classList: { add() {}, remove() {} } }) },
    generation: 0,
  };
  ctx.captureSmartImportScope = () => ({ g: ctx.generation });
  ctx.isSmartImportScopeCurrent = (scope) => scope.g === ctx.generation;
  ctx.window.holdingsQuoteApi = {
    quotes: opt.quotes || (async () => ({ ok: true, payload: { '00700': { price: 12, name: '腾讯控股', change: 0.1, quote_time: TODAY + 'T15:00:00+08:00' } } })),
    hkRate: opt.hkRate || (async () => ({ ok: true, payload: { rate: 0.98, rateDate: TODAY, fetchedAt: T1, confirmed: true, stale: false } })),
  };
  ctx.window.siteApi = {
    requestRaw: async (url, opts) => {
      if (String(url).indexOf('/api/nav/attribution/') === 0) {
        return jsonResponse(200, { ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 17.6, previousTotalAsset: 200 } });
      }
      state.requests.push({ url, opts });
      if (url.indexOf('/api/nav/') >= 0) {
        state.putCalls++;
        const body = JSON.parse(opts.body || '{}');
        if (opt.onNavPut) return await opt.onNavPut({ url, opts, body, token: body.receiptToken, state, ctx });
        return jsonResponse(200, receiptBody(body.receiptToken, { nav: 1.094, totalAsset: 218.8 },
          { version: 8, navVersion: 6, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.094, 218.8)]));
      }
      if (opt.onRequestRaw) return await opt.onRequestRaw(url, opts, state, ctx);
      return { error: 'unexpected', status: 0 };
    },
    fetchResponse: async (url) => {
      state.requests.push({ url });
      if (url.indexOf('scope=holdings') >= 0) {
        state.holdingsCalls++;
        const src = state.holdSource || state.full;
        return { ok: true, status: 200, json: async () => holdingsPayload(src) };
      }
      if (url.indexOf('/api/data/A') === 0) {
        state.fullCalls++;
        if (state.fullMode === '503') return { ok: false, status: 503, json: async () => ({ error: '服务暂时不可用' }) };
        if (state.fullMode === 'offline') throw new Error('网络已断开');
        return { ok: true, status: 200, json: async () => clone(state.full) };
      }
      if (url.indexOf('scope=summary') >= 0) {
        return { ok: true, status: 200, json: async () => ({ version: state.full.version, navVersion: state.full.navVersion }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(accountCode, ctx);
  vm.runInContext(quoteCode, ctx);
  vm.runInContext(returnsCode, ctx);
  state.renderCalls = () => renderCalls;
  return { ctx, state, renderTotals };
}

(async () => {
  // 1. 同版本：保存请求在途时迟到的新汇率补读已完成，旧回执到达不得把资产/版本/业绩改回保存时快照。
  {
    let resolveRate = null;
    let releasePut = null;
    const { ctx, state, renderTotals } = boot({
      hkRate: () => new Promise((resolve) => { resolveRate = resolve; }),
      onNavPut: ({ token, state: st }) => new Promise((resolve) => {
        // 服务端按 0.98 提交保存：版本 8/5，当日净值 1.0880 / 217.60
        st.full = savedFullAtOldRate();
        st.holdSource = null; // 先按旧汇率响应
        st.putCallsAtCommit = st.putCalls;
        st.committedToken = token;
        releasePut = () => resolve(jsonResponse(200, receiptBody(token, { nav: 1.088, totalAsset: 217.6 },
          { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.088, 217.6)])));
      }),
    });
    await ctx.loadData('A');
    near(ctx.data.totalAsset, 217.6);
    const refresh = ctx.refreshAllPrices();
    assert.ok(await waitFor(() => typeof releasePut === 'function'), '延迟汇率超过预算后应按旧确认汇率提交保存请求');
    // 保存已提交；服务端汇率更新到 0.99，释放真实汇率响应进行补读
    state.full = canonicalFullAtNewRate();
    resolveRate({ ok: true, payload: { rate: 0.99, rateDate: TODAY, fetchedAt: T2, confirmed: true, stale: false } });
    assert.ok(await waitFor(() => state.fullCalls >= 2 && ctx.data && ctx.data.totalAsset === 218.8), '汇率迟到补读必须取得最新估值 218.80');
    near(ctx.data.totalAsset, 218.8);
    // 释放早先已提交的旧保存回执
    releasePut();
    await refresh;
    near(ctx.data.version, 8, '版本不得回退到更旧值');
    near(ctx.data.navVersion, 5);
    assert.strictEqual(state.putCalls, 1, '不得重复提交保存');
    near(ctx.data.totalAsset, 218.8, '旧保存回执不得把当前总资产改回 217.60');
    near(ctx.TOTAL_ASSET, 218.8, '页面总资产卡片取值必须保持最新估值');
    near(renderTotals[renderTotals.length - 1], 218.8, '最终绘制金额必须是最新估值');
    const todayNav = ctx.data.navHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
    assert.ok(todayNav, '已保存的当日净值行必须保留');
    near(todayNav.nav, 1.088, '已保存净值保留保存时历史快照 1.0880');
    near(todayNav.totalAsset, 217.6, '已保存行金额保留保存时历史快照 217.60');
    const todayPerf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
    assert.ok(todayPerf, '收益区业绩历史必须包含当日');
    near(todayPerf.nav, 1.094, '当前业绩净值必须是重读后的权威值 1.0940，不得停留旧回执 1.0880');
    near(todayPerf.totalAsset, 218.8);
  }

  // 2. 跨刷新：迟到回执版本落后于页面已完成的更新保存，必须整体忽略，不得降版本或回退金额/业绩。
  {
    let releasePut = null;
    const { ctx, state, renderTotals } = boot({
      onNavPut: ({ token }) => new Promise((resolve) => {
        releasePut = () => resolve(jsonResponse(200, receiptBody(token, { nav: 1.088, totalAsset: 217.6 },
          { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.088, 217.6)])));
      }),
    });
    await ctx.loadData('A');
    const saving = ctx.recordNav();
    assert.ok(await waitFor(() => typeof releasePut === 'function'), '首个保存请求应已发出并暂扣回执');
    // 第二次刷新完成：另一轮保存写入版本 9/6、总资产 218.80、净值 1.0940
    state.full = canonicalFullAtNewRate();
    state.full.version = 9; state.full.navVersion = 6;
    state.full.navHistory = [navRow(YESTERDAY, 1, 200), navRow(TODAY, 1.094, 218.8)];
    state.full.navHistory[1].date = TODAY;
    await ctx.loadData('A');
    ctx.renderAll();
    near(ctx.data.totalAsset, 218.8);
    near(ctx.data.version, 9);
    const fullCallsBeforeRelease = state.fullCalls;
    releasePut();
    await saving;
    near(ctx.data.version, 9, '旧版本回执不得把版本降到 8');
    near(ctx.data.navVersion, 6, '旧版本回执不得把净值版本降回 5');
    near(ctx.data.totalAsset, 218.8);
    near(ctx.TOTAL_ASSET, 218.8);
    near(renderTotals[renderTotals.length - 1], 218.8);
    assert.strictEqual(state.fullCalls, fullCallsBeforeRelease, '已被更新版本取代的旧回执不得额外触发降级读取');
    const todayNav = ctx.data.navHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
    near(todayNav.nav, 1.094, '当日净值必须保持更新后的 1.0940');
    near(todayNav.totalAsset, 218.8);
    const todayPerf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
    near(todayPerf.nav, 1.094, '收益区业绩必须保持更新后的 1.0940');
    // 版本同步工具本身也只增不减
    ctx.syncDataVersions({ version: 8, navVersion: 5 }, { syncData: true, scope: 'nav' });
    near(ctx.data.version, 9, '同步旧版本响应时页面版本不得回退');
    near(ctx.data.navVersion, 6);
  }

  // 3. 反向顺序：保存回执先到（0.98 / 217.60 / 1.0880），随后迟到汇率 0.99 到达，收益区必须重读为 1.0940 且资产 218.80。
  {
    let resolveRate = null;
    let committed = false;
    const { ctx, state, renderTotals } = boot({
      hkRate: () => new Promise((resolve) => { resolveRate = resolve; }),
      onNavPut: ({ token }) => {
        if (!committed) {
          committed = true;
          state.full = savedFullAtOldRate();
          return jsonResponse(200, receiptBody(token, { nav: 1.088, totalAsset: 217.6 },
            { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
            [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.088, 217.6)]));
        }
        return jsonResponse(200, receiptBody(token, { nav: 1.094, totalAsset: 218.8 },
          { version: 9, navVersion: 6, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.094, 218.8)]));
      },
    });
    await ctx.loadData('A');
    await ctx.refreshAllPrices();
    assert.strictEqual(state.putCalls, 1, '刷新应保存一次净值');
    near(ctx.data.totalAsset, 217.6);
    near(ctx.data.version, 8);
    let todayPerf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
    assert.ok(todayPerf, '保存回执应用后收益区有当日业绩');
    near(todayPerf.nav, 1.088, '保存回执当下为保存时净值 1.0880');
    // 汇率迟到：服务端估值与派生业绩已按 0.99 更新（保存行仍为 217.60 / 1.0880）
    state.full = canonicalFullAtNewRate();
    const fullBeforeLate = state.fullCalls;
    resolveRate({ ok: true, payload: { rate: 0.99, rateDate: TODAY, fetchedAt: T2, confirmed: true, stale: false } });
    assert.ok(await waitFor(() => state.fullCalls > fullBeforeLate && ctx.data && ctx.data.totalAsset === 218.8), '迟到汇率后必须回退完整读取同步权威业绩');
    await sleep(30);
    near(ctx.data.totalAsset, 218.8, '资产卡应更新为 218.80');
    near(ctx.TOTAL_ASSET, 218.8);
    near(renderTotals[renderTotals.length - 1], 218.8, '最终一次绘制必须是新估值');
    assert.strictEqual(state.putCalls, 1, '迟到汇率重读不得重复提交保存');
    todayPerf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
    assert.ok(todayPerf, '重读后收益区必须有当日业绩');
    near(todayPerf.nav, 1.094, '收益区必须显示服务端权威业绩净值 1.0940，不能保留旧回执 1.0880');
    const todayNav = ctx.data.navHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
    near(todayNav.nav, 1.088, '已保存净值历史行仍为保存时 1.0880');
    near(todayNav.totalAsset, 217.6);
  }

  // 4. 断网核对成功但完整读取失败：当天已有业绩行时，必须用本次回执确认字段更新并按待同步显示；恢复后补读权威业绩。
  for (const failure of ['503', 'offline']) {
    for (const historyVariant of ['same_day_history', 'same_day_derived_only']) {
      let issuedToken = '';
      const initial = savedFullAtOldRate();
      initial.version = 7; initial.navVersion = 4;
      if (historyVariant === 'same_day_derived_only') {
        // 只有昨日净值历史，但当日已有派生业绩行（旧净值 1.0880）
        initial.navHistory = [navRow(YESTERDAY, 1, 200)];
      }
      const canonical = canonicalFullAtNewRate();
      const { ctx, state, renderTotals } = boot({
        initialFull: initial,
        onRequestRaw: async (url, opts) => {
          if (url.indexOf('/api/accounts/') >= 0) {
            return jsonResponse(200, { ok: true, receipt: {
              status: 'present', versions: { version: 8, navVersion: 5 },
              row: { date: TODAY, nav: 1.094, totalAsset: 218.8, invested: 200, diagnostics: { receiptToken: issuedToken } },
            } });
          }
          return { error: 'unexpected', status: 0 };
        },
        onNavPut: ({ token }) => {
          issuedToken = token;
          return { error: '网络异常', status: 0 };
        },
      });
      await ctx.loadData('A');
      near(ctx.data.totalAsset, 217.6);
      state.full = canonical;
      state.fullMode = failure;
      const fullBefore = state.fullCalls;
      await ctx.recordNav();
      assert.strictEqual(state.putCalls, 1, failure + '/' + historyVariant + '：断网不得重放写请求');
      assert.ok(state.fullCalls > fullBefore, failure + '/' + historyVariant + '：核对成功后应尝试完整重读');
      near(ctx.data.totalAsset, 218.8, failure + '/' + historyVariant + '：总资产应更新为确认的 218.80');
      near(ctx.TOTAL_ASSET, 218.8);
      near(renderTotals[renderTotals.length - 1], 218.8);
      const todayNav = ctx.data.navHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
      assert.ok(todayNav, failure + '/' + historyVariant + '：净值历史必须包含当天已确认行');
      near(todayNav.nav, 1.094, '净值历史必须更新为确认的 1.0940');
      near(todayNav.totalAsset, 218.8);
      const todayPerf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
      assert.ok(todayPerf, failure + '/' + historyVariant + '：收益区业绩历史不得缺失当天确认行');
      near(todayPerf.nav, 1.094, '收益区必须把旧业绩 1.0880 更新为确认的 1.0940');
      near(todayPerf.totalAsset, 218.8, '收益区当日总资产必须更新为确认的 218.80');
      assert.strictEqual(todayPerf.basisStatus, 'nav_saved_refresh_pending', '完整读取失败后派生字段应明确标记待同步');
      assert.ok(ctx.data._performanceHistoryStale === true, '完整读取失败后必须记录业绩待补读');
      assert.ok(state.toasts.some((t) => t.indexOf('已核对本次今日净值已保存') >= 0), '核对成功应提示已保存');
      assert.ok(!state.toasts.some((t) => t.indexOf('失败') >= 0 && t.indexOf('持仓') >= 0));

      // 下一次刷新恢复：完整读取成功后由服务端权威业绩覆盖待同步行，且不再触发额外读取
      state.fullMode = 'ok';
      const fullBeforeRecover = state.fullCalls;
      await ctx.loadHoldingsData('A');
      assert.ok(state.fullCalls > fullBeforeRecover, failure + '/' + historyVariant + '：待同步业绩必须在下一次持仓读取时回退完整读取');
      const recovered = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
      near(recovered.nav, 1.094);
      assert.strictEqual(recovered.basisStatus, 'complete', '权威补读后应恢复完整业绩状态');
      assert.ok(!ctx.data._performanceHistoryStale, '权威补读成功后清除待同步标记');
    }
  }

  console.log('performance-round4-combined: 迟到回执不回退/旧版本忽略/迟到汇率重读业绩/断网核对更新同日业绩与恢复通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });

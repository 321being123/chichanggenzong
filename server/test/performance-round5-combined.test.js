// @test-tier: pure
// 第九轮（第八轮验收）组合回归：真实账户读取/持仓读取/保存回执/断网核对函数，
// 1) 汇率更新与断网核对同时发生时，过期核对回执不得用保存时历史净值覆盖当前收益区业绩；
// 2) 保存期间完成的读取发生在写入之前时，回执版本更新于页面，必须采纳回执携带的有效业绩（后续完整读取失败也不丢）；
// 3) 同版本完整读取已落页时复用其结果，汇率迟到刷新不再重复第二次完整账户读取。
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
const T_SAVE = TODAY + 'T01:30:00Z';
const T2 = TODAY + 'T02:00:00Z';

function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
function navRow(day, nav, totalAsset) { return { date: day, nav: nav, totalAsset: totalAsset, invested: 200 }; }
function perfRow(day, nav, totalAsset, status) {
  return { date: day, nav: nav, totalAsset: totalAsset, invested: 200, dayChange: null, basis: null, basisStatus: status || 'complete' };
}
function basePositions() {
  return [{ code: '00700', name: '腾讯控股', price: 12, quantity: 10, subtype: '港股', type: '港股' }];
}
function initialFull() {
  return {
    positions: basePositions(), trades: [], cash: 100, cashFlows: [],
    navHistory: [navRow(YESTERDAY, 1, 200)],
    performanceHistory: [perfRow(YESTERDAY, 1, 200)],
    version: 7, posVersion: 1, tradeVersion: 1, navVersion: 4, cashflowVersion: 1,
    totalAsset: 217.6, totalAssetComplete: true,
    hkRate: 0.98, hkRateDate: TODAY, hkRateFetchedAt: T1, hkRateConfirmed: true, hkRateSource: 'market_fx',
    valuation: { complete: true },
  };
}
function emptyHistoryFull() {
  var f = initialFull();
  f.navHistory = []; f.performanceHistory = [];
  return f;
}
// 服务端保存 217.60/1.0880 后的状态；页面随后已按新汇率读到当前估值与业绩 218.80/1.0940（版本仍是 8/5）。
function canonicalAtNewRate() {
  return {
    positions: basePositions(), trades: [], cash: 100, cashFlows: [],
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
function savedReceipt(token, perf) {
  return {
    ok: true,
    receipt: {
      status: 'saved', date: TODAY,
      versions: { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
      row: { date: TODAY, nav: 1.088, totalAsset: 217.6, invested: 200, snapshot_at: T_SAVE, diagnostics: { receiptToken: token } },
      totalAssetComplete: true,
      performanceHistory: perf || [perfRow(YESTERDAY, 1, 200), perfRow(TODAY, 1.088, 217.6)],
    },
  };
}
function jsonResponse(status, body) {
  return { response: { ok: status >= 200 && status < 300, status, json: async () => body } };
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(check, timeoutMs) {
  var deadline = Date.now() + (timeoutMs || 2500);
  while (Date.now() < deadline) { if (check()) return true; await sleep(10); }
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
    putCalls: 0,
    requests: [],
    toasts: [],
  };
  const renderTotals = [];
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
    renderAll: () => { renderTotals.push(Number(ctx.TOTAL_ASSET)); },
    renderStats: () => {}, renderReturnsChart: () => {},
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
      if (url.indexOf('/api/nav/') >= 0 && url.indexOf('/api/accounts/') < 0) {
        state.putCalls++;
        const body = JSON.parse(opts.body || '{}');
        if (opt.onNavPut) return await opt.onNavPut({ url, opts, body, token: body.receiptToken, state, ctx });
        return jsonResponse(200, savedReceipt(body.receiptToken));
      }
      if (opt.onRequestRaw) return await opt.onRequestRaw(url, opts, state, ctx);
      return { error: 'unexpected', status: 0 };
    },
    fetchResponse: async (url) => {
      state.requests.push({ url });
      if (url.indexOf('scope=holdings') >= 0) {
        state.holdingsCalls++;
        return { ok: true, status: 200, json: async () => holdingsPayload(state.full) };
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
  return { ctx, state, renderTotals };
}

(async () => {
  // 1. 汇率更新与断网核对同时发生：保存请求在途时汇率补读把页面更新为 218.80/1.0940，随后保存响应丢失，
  //    单日核对确认本次保存但完整读取 503/断网：过期核对回执只能保留已保存历史行，不得用 1.0880 覆盖收益区 1.0940。
  for (const failure of ['503', 'offline']) {
    let releasePut = null;
    let issuedToken = '';
    const { ctx, state, renderTotals } = boot({
      onNavPut: ({ token }) => {
        issuedToken = token;
        return new Promise((resolve) => { releasePut = () => resolve({ error: '网络异常', status: 0 }); });
      },
      onRequestRaw: async (url) => {
        if (url.indexOf('/api/accounts/A/nav/') >= 0) {
          return jsonResponse(200, { ok: true, receipt: {
            // 单日回执读取时版本已是保存后的 8/5；当日保存行仍是 1.0880/217.60
            status: 'present', versions: { version: 8, navVersion: 5 },
            row: { date: TODAY, nav: 1.088, totalAsset: 217.6, invested: 200, snapshot_at: T_SAVE, diagnostics: { receiptToken: issuedToken } },
          } });
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await ctx.loadData('A');
    const saving = ctx.recordNav();
    assert.ok(await waitFor(() => typeof releasePut === 'function'), '保存请求应已发出并等待结果');
    // 保存已提交到 8/5（217.60/1.0880）；保存期间新汇率 0.99 的补读完成，页面更新为 218.80/1.0940
    state.full = canonicalAtNewRate();
    await ctx.loadData('A');
    near(ctx.data.totalAsset, 218.8);
    const todayPerfBefore = ctx.data.performanceHistory.find((n) => n.date === TODAY);
    near(todayPerfBefore.nav, 1.094);
    state.fullMode = failure;
    releasePut();
    await saving;
    assert.strictEqual(state.putCalls, 1, failure + '：核对失效不得重放写请求');
    near(ctx.data.totalAsset, 218.8, failure + '：当前总资产保持最新估值 218.80');
    near(ctx.TOTAL_ASSET, 218.8);
    near(renderTotals[renderTotals.length - 1], 218.8, failure + '：最终绘制金额不得回退');
    const todayNav = ctx.data.navHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
    assert.ok(todayNav, failure + '：已保存历史净值行必须存在');
    near(todayNav.nav, 1.088, failure + '：历史保存净值保持 1.0880');
    near(todayNav.totalAsset, 217.6);
    const todayPerf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
    assert.ok(todayPerf, failure + '：收益区当日业绩不得丢失');
    near(todayPerf.nav, 1.094, failure + '：过期核对回执不得把收益区净值改回 1.0880');
    near(todayPerf.totalAsset, 218.8);
    assert.strictEqual(ctx.data._performanceHistoryStale, true, failure + '：保持待补读标记供下次刷新恢复');
    assert.ok(state.toasts.some((t) => t.indexOf('已核对本次今日净值已保存') >= 0));
  }

  // 2. 首次记录净值：保存期间完成的账户读取发生在写入之前（页面仍是旧版本、业绩为空），回执版本更新于页面，
  //    必须采纳回执携带的业绩 1 条；随后完整读取 503/断网失败也不得丢失。
  for (const failure of ['503', 'offline']) {
    for (const readKind of ['loadData', 'loadHoldingsData']) {
      let releasePut = null;
      let issuedToken = '';
      const { ctx, state } = boot({
        initialFull: emptyHistoryFull(),
        onNavPut: ({ token }) => {
          issuedToken = token;
          return new Promise((resolve) => {
            releasePut = () => resolve(jsonResponse(200, savedReceipt(token, [perfRow(TODAY, 1.088, 217.6)])));
          });
        },
      });
      await ctx.loadData('A');
      assert.strictEqual(ctx.data.version, 7);
      near(ctx.data.totalAsset, 217.6);
      const saving = ctx.recordNav();
      assert.ok(await waitFor(() => typeof releasePut === 'function'), '保存请求应已发出');
      // 写入之前的账户读取先完成：页面版本仍是 7/4、业绩为空（代次已前进）
      if (readKind === 'loadData') await ctx.loadData('A');
      else await ctx.loadHoldingsData('A');
      assert.strictEqual(ctx.data.version, 7, readKind + '/' + failure + '：读取发生在写入之前，版本仍为 7');
      assert.strictEqual((ctx.data.performanceHistory || []).length, 0);
      // 保存成功后服务端规范状态为 8/5（1 条业绩），但随后的完整账户读取 503/断网失败
      state.full = canonicalAtNewRate();
      state.full.navHistory = [navRow(TODAY, 1.088, 217.6)];
      state.full.performanceHistory = [perfRow(TODAY, 1.088, 217.6)];
      state.full.totalAsset = 217.6;
      state.full.hkRate = 0.98;
      state.fullMode = failure;
      releasePut();
      await saving;
      assert.strictEqual(state.putCalls, 1);
      near(ctx.data.version, 8, readKind + '/' + failure + '：回执版本 8 必须被采纳');
      near(ctx.data.navVersion, 5);
      near(ctx.data.totalAsset, 217.6);
      assert.strictEqual(ctx.data.navHistory.length, 1, readKind + '/' + failure + '：页面净值历史必须有首次记录');
      const todayPerf = (ctx.data.performanceHistory || []).find((n) => n.date === TODAY);
      assert.ok(todayPerf, readKind + '/' + failure + '：回执携带的有效业绩必须被采纳，收益区不得显示无记录');
      near(todayPerf.nav, 1.088);
      near(todayPerf.totalAsset, 217.6);
      assert.ok(!ctx.data._performanceHistoryStale, readKind + '/' + failure + '：有效回执应用后无需强制补读');
      // 随后的完整账户读取失败不得清空或覆盖已采纳的回执结果
      state.fullMode = failure;
      try { await ctx.loadData('A', { strict: true }); } catch (_) {}
      assert.strictEqual(ctx.data.performanceHistory.length, 1, readKind + '/' + failure + '：后续完整读取失败后业绩仍为 1 条');
      near(ctx.data.performanceHistory[0].nav, 1.088);
    }
  }

  // 3. 汇率迟到刷新（回执晚到且同版本完整读取已在保存期间落页）：复用该完整读取结果，只多一次完整读取，不再重复第二次。
  {
    let resolveRate = null;
    let releasePut = null;
    const { ctx, state } = boot({
      hkRate: () => new Promise((resolve) => { resolveRate = resolve; }),
      onNavPut: ({ token }) => new Promise((resolve) => {
        releasePut = () => resolve(jsonResponse(200, savedReceipt(token)));
      }),
    });
    await ctx.loadData('A');
    const fullAfterInit = state.fullCalls;
    assert.strictEqual(fullAfterInit, 1);
    const refresh = ctx.refreshAllPrices();
    assert.ok(await waitFor(() => typeof releasePut === 'function'), '延迟汇率超时后应按旧确认汇率保存');
    // 新汇率补读：版本变化回退一次完整读取，页面拿到 218.80/1.0940
    state.full = canonicalAtNewRate();
    resolveRate({ ok: true, payload: { rate: 0.99, rateDate: TODAY, fetchedAt: T2, confirmed: true, stale: false } });
    assert.ok(await waitFor(() => ctx.data && ctx.data.totalAsset === 218.8 && state.fullCalls >= 2), '迟到汇率补读应取得新估值');
    releasePut();
    await refresh;
    near(ctx.data.totalAsset, 218.8);
    near(ctx.data.version, 8);
    const todayPerf = ctx.data.performanceHistory.find((n) => n.date === TODAY);
    near(todayPerf.nav, 1.094);
    assert.strictEqual(state.fullCalls - fullAfterInit, 1,
      '一次汇率迟到刷新最多新增一次完整账户读取（当次同版本完整读取已落页时不得重复第二次），实际 ' + (state.fullCalls - fullAfterInit));
    assert.strictEqual(state.putCalls, 1, '不得重复保存');
  }

  console.log('performance-round5-combined: 断网核对不回退收益业绩/写入前读取采纳新回执业绩/迟到刷新复用完整读取通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });

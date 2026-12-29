// @test-tier: pure
// 第十轮（第九轮验收）组合回归：
// 1) 仅汇率抓取时间更新或汇率数值更新、但配套持仓/完整读取全部失败时，有效保存回执/断网核对必须仍显示已保存的业绩（1 天），
//    不得因只有汇率时间前进就忽略回执；并保留待补读标记供后续恢复。
// 2) 券商导入快照锁定（skipped_protected）后，即使汇率抓取时间每次前进，也不得每次刷新重复读取完整账户。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '../..');
const bootstrap = fs.readFileSync(path.join(root, 'public/js/views/account-bootstrap.js'), 'utf8');
const codeStart = bootstrap.indexOf('// 首页轻量账户摘要');
const codeEnd = bootstrap.indexOf('// 阶段二局部接口公用：从 API 返回的 data 对象刷新内存数据');
assert.ok(codeStart > 0 && codeEnd > codeStart);
const accountCode = bootstrap.slice(codeStart, codeEnd);
const quoteCode = fs.readFileSync(path.join(root, 'public/shared/core-quote.js'), 'utf8');
const returnsSource = fs.readFileSync(path.join(root, 'public/shared/core-returns.js'), 'utf8');
const returnsCode = returnsSource.slice(returnsSource.indexOf('function applyNavReceiptRow'), returnsSource.indexOf('function renderReturnsStats()'));

const TODAY = '2026-12-21';
const YESTERDAY = '2026-12-20';
const T1 = TODAY + 'T01:00:00Z';
const T_SAVE = TODAY + 'T01:30:00Z';
const T3 = TODAY + 'T03:00:00Z';
const T_IMPORT = '2026-12-01T00:00:00Z';

function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
function navRow(day, nav, totalAsset) { return { date: day, nav: nav, totalAsset: totalAsset, invested: 200 }; }
function perfRow(day, nav, totalAsset, status) {
  return { date: day, nav: nav, totalAsset: totalAsset, invested: 200, dayChange: null, basis: null, basisStatus: status || 'complete' };
}
function positions() { return [{ code: '00700', name: '腾讯控股', price: 12, quantity: 10, subtype: '港股', type: '港股' }]; }
function emptyHistoryFull() {
  return {
    positions: positions(), trades: [], cash: 100, cashFlows: [],
    navHistory: [], performanceHistory: [],
    version: 7, posVersion: 1, tradeVersion: 1, navVersion: 4, cashflowVersion: 1,
    totalAsset: 217.6, totalAssetComplete: true,
    hkRate: 0.98, hkRateDate: TODAY, hkRateFetchedAt: T1, hkRateConfirmed: true, hkRateSource: 'market_fx',
    valuation: { complete: true },
  };
}
function holdingsPayload(s) {
  return {
    positions: clone(s.positions), version: s.version, posVersion: s.posVersion, tradeVersion: s.tradeVersion,
    navVersion: s.navVersion, cashflowVersion: s.cashflowVersion, totalAsset: s.totalAsset,
    totalAssetComplete: true, valuation: clone(s.valuation),
    hkRate: s.hkRate, hkRateDate: s.hkRateDate, hkRateFetchedAt: s.hkRateFetchedAt,
    hkRateConfirmed: s.hkRateConfirmed, hkRateSource: s.hkRateSource,
  };
}
function jsonResponse(status, body) { return { response: { ok: status >= 200 && status < 300, status, json: async () => body } }; }
function near(actual, expected) {
  assert.ok(Number.isFinite(Number(actual)) && Math.abs(Number(actual) - expected) < 1e-6,
    'expected ' + expected + ', got ' + actual);
}
async function waitFor(check, timeoutMs) {
  var end = Date.now() + (timeoutMs || 2000);
  while (Date.now() < end) { if (check()) return true; await new Promise((r) => setTimeout(r, 10)); }
  return false;
}

function boot(options) {
  const opt = options || {};
  const state = { full: clone(opt.initialFull || emptyHistoryFull()), fullMode: 'ok', fullCalls: 0, holdingsCalls: 0, putCalls: 0, toasts: [], requests: [] };
  const toastEl = { textContent: '', classList: { add() { state.toasts.push(toastEl.textContent); }, remove() {} } };
  const ctx = {
    console, Promise, Set, Map, Date, setTimeout, clearTimeout,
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
    isHkMarketTradingNow: () => false,
    marketStateSnapshot: { markets: { CN: { businessDate: TODAY, status: 'open' }, HK: { businessDate: TODAY, status: 'open' } } },
    quoteDateCN: () => TODAY,
    refreshMarketStateSnapshot: async () => {},
    recognizeCode: () => null,
    getSystemPositionValue: () => 0,
    applyAuthoritativeMarketDelta: () => {},
    calcSummary: () => ({ total: 10 }),
    renderAll: () => {}, renderStats: () => {}, renderReturnsChart: () => {},
    document: { getElementById: (id) => (id === 'toast' ? toastEl : { classList: { add() {}, remove() {} } }) },
    generation: 0,
  };
  ctx.captureSmartImportScope = () => ({ g: ctx.generation });
  ctx.isSmartImportScopeCurrent = (scope) => scope.g === ctx.generation;
  ctx.window.holdingsQuoteApi = {
    quotes: async () => ({ ok: true, payload: { '00700': { price: 12, name: '腾讯控股', change: 0, quote_time: TODAY + 'T15:00:00+08:00' } } }),
    hkRate: async () => ({ ok: true, payload: { rate: opt.hkRate || 0.98, rateDate: TODAY, fetchedAt: opt.hkFetchedAt || T1, confirmed: true, stale: false } }),
  };
  ctx.window.siteApi = {
    requestRaw: async (url, opts) => {
      if (String(url).indexOf('/api/nav/attribution/') === 0) {
        return jsonResponse(200, { ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 17.6, previousTotalAsset: 200 } });
      }
      state.requests.push({ url });
      if (url.indexOf('/api/nav/') >= 0 && url.indexOf('/api/accounts/') < 0) {
        state.putCalls++;
        const body = JSON.parse(opts.body || '{}');
        return await opt.onNavPut({ token: body.receiptToken, state, ctx });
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
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(accountCode, ctx);
  vm.runInContext(quoteCode, ctx);
  vm.runInContext(returnsCode, ctx);
  return { ctx, state };
}

(async () => {
  // 1. 只有汇率抓取时间前进（数值不变）或汇率数值更新，但配套持仓/完整读取全部失败：
  //    正常回执与断网核对都必须采纳已保存记录，收益区显示 1 天。
  for (const rateCase of [{ label: '仅汇率抓取时间更新', rate: 0.98 }, { label: '汇率更新为0.99', rate: 0.99 }]) {
    for (const delivery of ['normal', 'offline503', 'offlineDisconnect']) {
      let issuedToken = '';
      const { ctx, state } = boot({
        initialFull: emptyHistoryFull(),
        onNavPut: async ({ token }) => {
          issuedToken = token;
          if (delivery === 'normal') {
            return jsonResponse(200, {
              ok: true,
              receipt: {
                status: 'saved', date: TODAY,
                versions: { version: 8, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
                row: { date: TODAY, nav: 1.088, totalAsset: 217.6, invested: 200, snapshot_at: T_SAVE, diagnostics: { receiptToken: token } },
                totalAssetComplete: true,
                performanceHistory: [perfRow(TODAY, 1.088, 217.6)],
              },
            });
          }
          return { error: '网络异常', status: 0 };
        },
        onRequestRaw: async (url) => {
          if (url.indexOf('/api/accounts/A/nav/') >= 0) {
            return jsonResponse(200, { ok: true, receipt: {
              status: 'present', versions: { version: 8, navVersion: 5 },
              row: { date: TODAY, nav: 1.088, totalAsset: 217.6, invested: 200, snapshot_at: T_SAVE, diagnostics: { receiptToken: issuedToken } },
            } });
          }
          return { error: 'unexpected', status: 0 };
        },
      });
      await ctx.loadData('A');
      assert.strictEqual(ctx.data.version, 7);
      assert.strictEqual((ctx.data.performanceHistory || []).length, 0);
      // 汇率接口取得新时间/新数值：只更新汇率字段（模拟配套持仓与完整读取随后全部失败，未真正取得新估值/新业绩）
      ctx.applyConfirmedHkRate({ rate: rateCase.rate, rateDate: TODAY, fetchedAt: T3, source: 'market_fx', confirmed: true, stale: false });
      near(ctx.data.hkRate, rateCase.rate);
      // 保存成功并返回/核对确认；后续完整读取失败
      state.full = Object.assign({}, emptyHistoryFull(), {
        version: 8, navVersion: 5,
        navHistory: [navRow(TODAY, 1.088, 217.6)],
        performanceHistory: [perfRow(TODAY, 1.088, 217.6)],
      });
      state.fullMode = delivery === 'offline503' ? '503' : (delivery === 'offlineDisconnect' ? 'offline' : 'ok');
      await ctx.recordNav();
      const tag = rateCase.label + '/' + delivery;
      assert.strictEqual(state.putCalls, 1, tag + '：只允许一次保存写入');
      assert.strictEqual(ctx.data.navHistory.length, 1, tag + '：净值历史必须有首次记录');
      const perf = (ctx.data.performanceHistory || []).find((n) => String(n.date).slice(0, 10) === TODAY);
      assert.ok(perf, tag + '：只有汇率更新/时间前进、配套读取失败时，收益区必须采纳已确认保存的业绩，不得显示 0 天');
      near(perf.nav, 1.088);
      near(ctx.data.totalAsset, 217.6, tag + '：当前资产应为已确认保存金额');
      assert.strictEqual(ctx.data.version, 8);
    }
  }

  // 2. 对照：保存后真正取得新汇率对应估值与完整业绩（完整读取成功落页）时，核对回执仍不得覆盖较新的 1.0940。
  {
    let issuedToken = '';
    const { ctx, state } = boot({
      initialFull: emptyHistoryFull(),
      onNavPut: async ({ token }) => {
        issuedToken = token;
        return new Promise((resolve) => { state.releasePut = () => resolve({ error: '网络异常', status: 0 }); });
      },
      onRequestRaw: async (url) => {
        if (url.indexOf('/api/accounts/A/nav/') >= 0) {
          return jsonResponse(200, { ok: true, receipt: {
            status: 'present', versions: { version: 8, navVersion: 5 },
            row: { date: TODAY, nav: 1.088, totalAsset: 217.6, invested: 200, snapshot_at: T_SAVE, diagnostics: { receiptToken: issuedToken } },
          } });
        }
        return { error: 'unexpected', status: 0 };
      },
    });
    await ctx.loadData('A');
    const saving = ctx.recordNav();
    assert.ok(await waitFor(() => typeof state.releasePut === 'function'), '保存请求应已发出');
    // 保存已提交（8/5, 217.60/1.0880）；新汇率 0.99 对应的完整读取成功落页（218.80/1.0940）
    state.full = Object.assign({}, emptyHistoryFull(), {
      version: 8, navVersion: 5,
      navHistory: [navRow(TODAY, 1.088, 217.6)],
      performanceHistory: [perfRow(TODAY, 1.094, 218.8)],
      totalAsset: 218.8, hkRate: 0.99, hkRateFetchedAt: TODAY + 'T02:00:00Z',
    });
    await ctx.loadData('A');
    near(ctx.data.totalAsset, 218.8);
    state.fullMode = '503';
    state.releasePut();
    await saving;
    near(ctx.data.totalAsset, 218.8, '已取得配套新估值时必须保留 218.80');
    const perf = ctx.data.performanceHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
    near(perf.nav, 1.094, '已取得配套新业绩时必须保留 1.0940');
    const nav = ctx.data.navHistory.find((n) => String(n.date).slice(0, 10) === TODAY);
    near(nav.nav, 1.088, '已保存历史净值仍为 1.0880');
  }

  // 3. 券商导入快照锁定（skipped_protected）：汇率抓取时间每次前进，每次刷新也不得重复完整账户读取。
  {
    let fetchedAtIncrement = 0;
    const nextFetchedAt = () => TODAY + 'T0' + (4 + fetchedAtIncrement++) + ':00:00Z';
    const lockedFull = () => {
      const f = emptyHistoryFull();
      f.navHistory = [navRow(TODAY, 1, 217.6)];
      f.navHistory[0].isLocked = true;
      f.navHistory[0].snapshot_at = T_IMPORT;
      f.performanceHistory = [perfRow(TODAY, 1, 217.6)];
      f.version = 7; f.navVersion = 4;
      f.hkRate = 0.98;
      return f;
    };
    let currentFetchedAt = TODAY + 'T04:00:00Z';
    const { ctx, state } = boot({
      initialFull: lockedFull(),
      onNavPut: async () => jsonResponse(200, {
        ok: true,
        receipt: {
          status: 'skipped_protected', date: TODAY,
          versions: { version: 7, navVersion: 4, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 },
          row: { date: TODAY, nav: 1, totalAsset: 217.6, invested: 200, snapshot_at: T_IMPORT, isLocked: true, diagnostics: {} },
          totalAssetComplete: true,
        },
      }),
    });
    ctx.window.holdingsQuoteApi.hkRate = async () => ({ ok: true, payload: { rate: 0.98, rateDate: TODAY, fetchedAt: currentFetchedAt, confirmed: true, stale: false } });
    state.full.hkRateFetchedAt = currentFetchedAt;
    await ctx.loadData('A');
    const initialFullCalls = state.fullCalls;
    assert.strictEqual(initialFullCalls, 1);
    for (let round = 1; round <= 3; round++) {
      fetchedAtIncrement = round;
      currentFetchedAt = TODAY + 'T0' + (4 + round) + ':00:00Z';
      state.full.hkRateFetchedAt = currentFetchedAt;
      state.full.totalAsset = 217.6;
      await ctx.refreshAllPrices();
      assert.strictEqual(state.putCalls, round, '第 ' + round + ' 轮应尝试保存一次（服务端返回锁定跳过）');
      assert.ok(state.toasts.some((t) => t.indexOf('券商导入快照已锁定') >= 0), '必须提示快照锁定未覆盖');
      near(ctx.data.totalAsset, 217.6, '锁定期间资产不变');
      near(ctx.data.version, 7, '锁定跳过不改变版本');
      assert.strictEqual(state.fullCalls, initialFullCalls,
        '第 ' + round + ' 轮锁定跳过不得额外读取完整账户（实际新增 ' + (state.fullCalls - initialFullCalls) + ' 次）');
      assert.strictEqual(ctx.data._performanceHistoryStale, undefined, '锁定跳过不得标记业绩待补读导致反复整读');
      assert.strictEqual(ctx.data._navHistoryNeedsReload, undefined, '锁定跳过不得标记历史净值待补读');
    }
    assert.strictEqual(state.holdingsCalls, 3, '每轮刷新只应走一次精简持仓读取');
  }

  console.log('performance-round6-combined: 仅汇率时间更新仍采纳保存回执业绩/配套新业绩不被覆盖/锁定快照不再重复完整读取通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });

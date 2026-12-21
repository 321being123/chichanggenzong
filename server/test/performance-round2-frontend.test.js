// @test-tier: pure
// F-09/F-10/F-13 真实执行回归：从 index.html 抽取真实账户初始化/摘要/完整/持仓读取函数，在 VM 中执行并发进入持仓、
// 失败不误标完成、换账户旧摘要失效、版本不一致回退完整读取；并验证未读数轮询合并。
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const index = fs.readFileSync('public/index.html', 'utf8');
const presenter = fs.readFileSync('public/js/presenters/session-presenter.js', 'utf8');
const codeStart = index.indexOf('// 首页轻量账户摘要');
const codeEnd = index.indexOf('var dataVersion = 0; // 乐观锁');
assert.ok(codeStart > 0 && codeEnd > codeStart, 'index.html 账户读取函数区必须存在');
const accountCode = index.slice(codeStart, codeEnd);
// 目标性结构断言：摘要初始化块内不得回头调用 ensureFullAccountData（否则会与等待摘要就绪形成循环等待）。
const summaryBlock = index.slice(index.indexOf('accountDataReady = (async function () {'), index.indexOf('window.accountDataReady = accountDataReady;'));
assert.ok(!/(?:await|return)\s+ensureFullAccountData\s*\(/.test(summaryBlock), '摘要初始化不得等待完整账户数据，禁止循环等待');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function okResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function bootAccount(handler) {
  const requests = [];
  const toasts = [];
  const ctx = {
    console, Promise, Set, Map, Date, setTimeout, clearTimeout,
    window: { siteApi: { fetchResponse: async (url) => { requests.push(url); return handler(url, requests.length); } } },
    currentAccount: 'A', username: 'u', accountIdentity: 'i',
    data: { positions: [], trades: [], navHistory: [], cashFlows: [], hkRate: 0.9, _fullDataLoaded: false },
    dataVersion: 0, dataPosVersion: 0, dataTradeVersion: 0, dataNavVersion: 0, dataCashVersion: 0,
    TOTAL_ASSET: 0, priceChangeMap: {}, previousPriceMap: {},
    api: (p) => p, encodeURIComponent, classifyCode: () => null,
    restorePriceChangeMap: () => {}, fetchUnifiedHKRate: async () => null,
    localStorage: { getItem: () => null, setItem: () => {} },
    showToast: (m) => toasts.push(String(m)),
  };
  vm.createContext(ctx);
  vm.runInContext(accountCode, ctx);
  return { ctx, requests, toasts };
}

const FULL_A = { positions: [{ code: '600000', price: 10, quantity: 100 }], trades: [{ id: 'old-trade' }], navHistory: [], cashFlows: [], version: 1, posVersion: 1, tradeVersion: 1, navVersion: 1, cashflowVersion: 1 };

(async () => {
  // 1. F-09：摘要尚未返回时立即进入持仓，两个流程并发完成后仍能发起并完成完整账户读取
  {
    const summaryGate = deferred();
    const fullGate = deferred();
    const { ctx, requests } = bootAccount(async (url) => {
      if (url.indexOf('scope=summary') >= 0) return summaryGate.promise;
      if (url.indexOf('/api/data/A') === 0) return fullGate.promise;
      throw new Error('unexpected ' + url);
    });
    ctx.window.accountSummaryReady = ctx.loadAccountSummary('A');
    const fullPromise = ctx.ensureFullAccountData('A');
    summaryGate.resolve(okResponse({ positions: [{ code: '600000', price: 10, quantity: 100 }], trades: [], navHistory: [], cashFlows: [] }));
    await ctx.window.accountSummaryReady;
    await new Promise(r => setImmediate(r));
    assert.ok(requests.some(u => u === '/api/data/A'), '摘要返回后必须继续发起完整账户请求，不能卡死');
    fullGate.resolve(okResponse(FULL_A));
    const full = await fullPromise;
    assert.strictEqual(full._fullDataLoaded, true);
    assert.strictEqual(ctx.data.positions.length, 1);
  }

  // 2. F-10：完整账户读取失败不得标记已加载，网络恢复后重新进入必须重新请求
  {
    let failFull = true;
    let fullCalls = 0;
    const { ctx } = bootAccount(async (url) => {
      if (url.indexOf('scope=summary') >= 0) return okResponse({ positions: [], trades: [], navHistory: [], cashFlows: [], version: 0 });
      fullCalls++;
      if (failFull) return okResponse({ error: '服务不可用' }, 503);
      return okResponse(FULL_A);
    });
    ctx.window.accountSummaryReady = Promise.resolve();
    await assert.rejects(() => ctx.ensureFullAccountData('A'), /账户数据读取失败/);
    assert.strictEqual(ctx.data._fullDataLoaded, false, '503 响应不得标记为已完整加载');
    failFull = false;
    const loaded = await ctx.ensureFullAccountData('A');
    assert.strictEqual(fullCalls, 2, '失败后再次进入必须重新请求完整账户');
    assert.strictEqual(loaded._fullDataLoaded, true);
  }

  // 3. F-10：账户 A 摘要晚到不得覆盖当前已切到的账户 B
  {
    const gateA = deferred();
    const { ctx } = bootAccount(async (url) => {
      if (url.indexOf('/api/data/A') === 0) return gateA.promise;
      if (url.indexOf('/api/data/B') === 0) return okResponse({ positions: [{ code: '000001', price: 9, quantity: 10 }], trades: [], navHistory: [], cashFlows: [] });
      throw new Error('unexpected ' + url);
    });
    const pA = ctx.loadAccountSummary('A');
    ctx.currentAccount = 'B';
    ctx.accountLoadSequence++;
    const pB = ctx.loadAccountSummary('B');
    await pB;
    assert.strictEqual(ctx.data.positions[0].code, '000001');
    gateA.resolve(okResponse({ positions: [{ code: '600000', price: 10, quantity: 100 }], trades: [], navHistory: [], cashFlows: [] }));
    await pA;
    assert.strictEqual(ctx.currentAccount, 'B');
    assert.strictEqual(ctx.data.positions[0].code, '000001', 'A 的迟到摘要不得覆盖 B 的持仓');
  }

  // 4. F-10：持仓精简接口版本号与已有完整快照不一致时必须改为完整读取，禁止新版本配旧交易
  {
    let fullCalls = 0;
    const { ctx } = bootAccount(async (url) => {
      if (url.indexOf('scope=holdings') >= 0) {
        return okResponse({ positions: [{ code: '600000', price: 11, quantity: 100 }], version: 2, posVersion: 1, tradeVersion: 2, navVersion: 1, cashflowVersion: 1, valuation: { complete: true } });
      }
      if (url.indexOf('/api/data/A') === 0) {
        fullCalls++;
        return okResponse({ positions: [{ code: '600000', price: 11, quantity: 100 }], trades: [{ id: 'new-trade' }], navHistory: [], cashFlows: [], version: 2, posVersion: 1, tradeVersion: 2, navVersion: 1, cashflowVersion: 1 });
      }
      throw new Error('unexpected ' + url);
    });
    ctx.data = Object.assign({}, FULL_A, { _fullDataLoaded: true });
    ctx._fullDataAccount = 'A';
    const merged = await ctx.loadHoldingsData('A');
    assert.strictEqual(fullCalls, 1, '版本变化必须触发完整读取');
    assert.strictEqual(merged.trades[0].id, 'new-trade', '不得保留旧交易却使用新版本号');
    assert.strictEqual(merged.version, 2);
  }

  // 5. 未读数轮询合并：同身份并发只发一次请求，结束后可再次发起
  {
    let calls = 0;
    let resolveRequest = null;
    const painted = [];
    const ctx = {
      username: 'alice',
      notifPoll: { total: null, seq: 0, timer: null, user: 'alice', inflight: null },
      document: { addEventListener() {} },
      window: {
        resetBell() {},
        paintBell(v) { painted.push(v); },
        siteApi: { requestRaw: () => { calls++; return new Promise(resolve => { resolveRequest = resolve; }); } },
      },
    };
    vm.createContext(ctx);
    vm.runInContext(presenter, ctx);
    const p1 = ctx.refreshUnreadCount();
    const p2 = ctx.refreshUnreadCount();
    assert.strictEqual(calls, 1, '同身份并发未读数请求必须合并为一次');
    resolveRequest({ response: { ok: true, status: 200, json: async () => ({ total: 3 }) } });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1.total, 3);
    assert.strictEqual(r2.total, 3);
    assert.strictEqual(painted[painted.length - 1], 3);
    const p3 = ctx.refreshUnreadCount();
    assert.strictEqual(calls, 2, '在途请求结束后应允许重新发起');
    resolveRequest({ response: { ok: true, status: 200, json: async () => ({ total: 1 }) } });
    await p3;
  }

  console.log('performance-round2-frontend: 摘要/完整并发、失败重试、串账户隔离、版本回退与轮询合并通过');
})().catch(err => { console.error(err && err.stack || err); process.exit(1); });

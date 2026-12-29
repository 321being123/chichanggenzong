// @test-tier: pure
// F-09/F-10/F-13 真实执行回归：从 index.html 抽取真实账户初始化/摘要/完整/持仓读取函数，在 VM 中执行并发进入持仓、
// 失败不误标完成、换账户旧摘要失效、版本不一致回退完整读取；并验证未读数轮询合并。
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const bootstrap = fs.readFileSync('public/js/views/account-bootstrap.js', 'utf8');
const presenter = fs.readFileSync('public/js/presenters/session-presenter.js', 'utf8');
const codeStart = bootstrap.indexOf('// 首页轻量账户摘要');
const codeEnd = bootstrap.indexOf('// 阶段二局部接口公用：从 API 返回的 data 对象刷新内存数据');
assert.ok(codeStart > 0 && codeEnd > codeStart, 'account-bootstrap.js 账户读取函数区必须存在');
const accountCode = bootstrap.slice(codeStart, codeEnd);
// 目标性结构断言：摘要初始化块内不得回头调用 ensureFullAccountData（否则会与等待摘要就绪形成循环等待）。
const summaryBlock = bootstrap.slice(bootstrap.indexOf('accountDataReady = (async function () {'), bootstrap.indexOf('window.accountDataReady = accountDataReady;'));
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
const cloneFULL_A = () => Object.assign({}, FULL_A, { positions: FULL_A.positions.map((p) => Object.assign({}, p)), trades: FULL_A.trades.map((t) => Object.assign({}, t)) });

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

  // 4b. 第三轮：自身保存同步版本后，连续持仓刷新必须继续走精简合并，不得退化为完整账户读取
  {
    const requests = [];
    const { ctx } = bootAccount(async (url) => {
      requests.push(url);
      if (url.indexOf('scope=summary') >= 0) return okResponse({ positions: [], trades: [], navHistory: [], cashFlows: [] });
      if (url.indexOf('scope=holdings') >= 0) {
        return okResponse({ positions: [{ code: '600000', price: 12, quantity: 100 }], version: 8, posVersion: 1, tradeVersion: 1,
          navVersion: 5, cashflowVersion: 1, valuation: { complete: true }, totalAsset: 1200 });
      }
      if (url.indexOf('/api/data/A') === 0) {
        return okResponse(cloneFULL_A());
      }
      throw new Error('unexpected ' + url);
    });
    await ctx.loadData('A');
    assert.strictEqual(ctx.data.version, 1);
    // 模拟 recordNav 精简回执应用：全局与账户对象版本一起同步
    ctx.syncDataVersions({ version: 8, posVersion: 1, tradeVersion: 1, navVersion: 5, cashflowVersion: 1 }, { syncData: true });
    assert.strictEqual(ctx.data.version, 8, '同步版本必须写回当前账户对象');
    const beforeHoldings = requests.filter(u => u.indexOf('scope=holdings') < 0 && u.indexOf('/api/data/A') === 0).length;
    const merged = await ctx.loadHoldingsData('A');
    const fullAfter = requests.filter(u => u.indexOf('scope=holdings') < 0 && u.indexOf('/api/data/A') === 0).length;
    assert.strictEqual(fullAfter, beforeHoldings, '版本已同步时连续刷新不得额外读取完整账户');
    assert.strictEqual(merged._fullDataLoaded, true, '合并后仍保持已完整加载状态');
    assert.strictEqual(merged.trades[0].id, 'old-trade', '已有交易明细必须保留');
    assert.strictEqual(merged.positions[0].price, 12, '持仓价格必须更新为精简接口返回值');
  }

  // 4c. 第三轮：版本变化回退完整读取失败（503）必须抛错给刷新流程，不得吞掉错误返回旧数据
  {
    let fullFails = false;
    const { ctx } = bootAccount(async (url) => {
      if (url.indexOf('scope=summary') >= 0) return okResponse({ positions: [], trades: [], navHistory: [], cashFlows: [] });
      if (url.indexOf('scope=holdings') >= 0) {
        return okResponse({ positions: [{ code: '600000', price: 12, quantity: 100 }], version: 9, posVersion: 1, tradeVersion: 2,
          navVersion: 6, cashflowVersion: 1, valuation: { complete: true } });
      }
      if (url.indexOf('/api/data/A') === 0) {
        return fullFails ? okResponse({ error: '服务暂时不可用' }, 503) : okResponse(cloneFULL_A());
      }
      throw new Error('unexpected ' + url);
    });
    await ctx.loadData('A');
    fullFails = true;
    await assert.rejects(() => ctx.loadHoldingsData('A'), (e) => e && e.holdingsFallbackFailed === true,
      '回退完整读取失败必须以回退失败标记抛出');
    assert.strictEqual(ctx.data.version, 1, '读取失败不得替换现有账户数据或伪装成新版本');
    assert.strictEqual(ctx.data._fullDataLoaded, true);
  }

  // 4d. 第三轮：请求合并只复用同账户同身份在途请求，完成后释放；失败恢复后重试必须重新请求且不得返回旧账户结果
  {
    let failB = true;
    let bCalls = 0;
    const gate = deferred();
    const { ctx, requests } = bootAccount(async (url) => {
      if (url.indexOf('scope=summary') >= 0) return okResponse({ positions: [], trades: [], navHistory: [], cashFlows: [] });
      if (url.indexOf('/api/data/A') === 0) return gate.promise;
      if (url.indexOf('/api/data/B') === 0) {
        bCalls++;
        if (failB) return okResponse({ error: '服务不可用' }, 503);
        return okResponse({ positions: [{ code: '000001', price: 9, quantity: 10 }], trades: [], navHistory: [], cashFlows: [],
          version: 2, posVersion: 1, tradeVersion: 1, navVersion: 1, cashflowVersion: 1 });
      }
      throw new Error('unexpected ' + url);
    });
    // A 的同一个在途请求必须合并
    const pa1 = ctx.ensureFullAccountData('A');
    const pa2 = ctx.ensureFullAccountData('A');
    assert.strictEqual(requests.filter(u => u === '/api/data/A').length, 1, '同账户在途请求必须合并为一次');
    gate.resolve(okResponse(cloneFULL_A()));
    const [fa1, fa2] = await Promise.all([pa1, pa2]);
    assert.strictEqual(fa1, fa2);
    assert.ok(ctx._fullDataInflight === null, '请求完成后在途记录必须释放');
    // 切到 B 读取失败
    ctx.currentAccount = 'B';
    ctx.accountLoadSequence++;
    await assert.rejects(() => ctx.ensureFullAccountData('B'), /账户数据读取失败/);
    assert.strictEqual(bCalls, 1);
    // 恢复后重试 B：必须重新请求，且得到的是 B 的数据而不是先前 A 的结果
    failB = false;
    const bLoaded = await ctx.ensureFullAccountData('B');
    assert.strictEqual(bCalls, 2, '失败恢复后必须重新发起完整账户请求');
    assert.strictEqual(bLoaded.positions[0].code, '000001', '不得复用其他账户的旧结果');
    assert.strictEqual(bLoaded._fullAccount, 'B');
  }

  // 4e. 第四轮：净值回执只同步净值版本；其他窗口新增现金流后必须检测到数据集版本不一致并补读完整数据
  {
    let fullCalls = 0;
    let holdingsCalls = 0;
    let windowBChanged = false;
    const baseFull = { positions: [{ code: '600000', price: 10, quantity: 100 }], trades: [{ id: 'old-trade' }],
      navHistory: [], cashFlows: [], version: 7, posVersion: 1, tradeVersion: 1, navVersion: 4, cashflowVersion: 0 };
    const updatedFull = { positions: [{ code: '600000', price: 12, quantity: 100 }], trades: [{ id: 'old-trade' }],
      navHistory: [], cashFlows: [{ id: 'cf-new', amount: 20 }], version: 11, posVersion: 1, tradeVersion: 1,
      navVersion: 5, cashflowVersion: 1, totalAsset: 1200, valuation: { complete: true } };
    const { ctx } = bootAccount(async (url) => {
      if (url.indexOf('scope=summary') >= 0) return okResponse({ positions: [], trades: [], navHistory: [], cashFlows: [], version: 10 });
      if (url.indexOf('scope=holdings') >= 0) {
        holdingsCalls++;
        return okResponse({ positions: [{ code: '600000', price: 12, quantity: 100 }], version: 11, posVersion: 1, tradeVersion: 1,
          navVersion: 5, cashflowVersion: 1, valuation: { complete: true }, totalAsset: 1200 });
      }
      if (url.indexOf('/api/data/A') === 0) {
        fullCalls++;
        return okResponse(windowBChanged ? updatedFull : baseFull);
      }
      throw new Error('unexpected ' + url);
    });
    await ctx.loadData('A');
    assert.deepStrictEqual(ctx.data.cashFlows, []);
    assert.strictEqual(ctx.data.cashflowVersion, 0);
    // 模拟其他窗口新增现金流水 + 本窗口 409 后自身净值保存成功：只同步 total/nav 版本，
    // 未加载的现金流版本必须保持旧值，下一次精简读取才能发现不一致并补读。
    windowBChanged = true;
    ctx.syncDataVersions({ version: 11, navVersion: 5, posVersion: 1, tradeVersion: 1, cashflowVersion: 1 }, { syncData: true, scope: 'nav' });
    assert.strictEqual(ctx.data.version, 11);
    assert.strictEqual(ctx.data.navVersion, 5);
    assert.strictEqual(ctx.data.cashflowVersion, 0, '未加载的现金流数据集版本不得被伪装成已同步');
    const result = await ctx.loadHoldingsData('A');
    assert.strictEqual(holdingsCalls, 1);
    assert.strictEqual(fullCalls, 2, '检测到现金流版本变化必须回退完整读取补新数据');
    assert.strictEqual(result.cashFlows.length, 1, '补读后页面必须拿到新增现金流');
    assert.strictEqual(result.cashFlows[0].id, 'cf-new');
    assert.strictEqual(result.cashflowVersion, 1);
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

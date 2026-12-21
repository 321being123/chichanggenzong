// @test-tier: pure
// 持仓刷新汇率隔离（12.3 A）：港股交易时段汇率与批量行情并行启动；实时汇率挂起时最多等 1.5 秒即解除阻塞，
// 保留最近确认汇率并提示“汇率更新中”；正常返回时照常采用新汇率。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const TODAY = '2026-12-18';

function buildContext(options) {
  const requests = [];
  const toasts = [];
  const toastEl = {
    textContent: '',
    classList: { add() { toasts.push(toastEl.textContent); }, remove() {} },
  };
  let navCalls = 0;
  let loadCalls = 0;
  let renderCalls = 0;
  const context = {
    window: {},
    console, Promise, Set, Map, Date,
    navCalls: () => navCalls,
    loadCalls: () => loadCalls,
    renderCalls: () => renderCalls,
    // 提示条自身的 3.5 秒消失定时器在测试中无需等待；等待预算定时器按真实时间执行。
    setTimeout: (fn, ms) => (Number(ms) >= 3000 ? 0 : setTimeout(fn, ms)),
    clearTimeout: (handle) => clearTimeout(handle),
    currentAccount: 'A', username: 'u', accountIdentity: 'i', dataVersion: 1,
    data: options.data || { positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }], hkRate: 0.9 },
    priceChangeMap: {},
    marketStateSnapshot: { markets: { HK: { businessDate: TODAY, status: 'open' } } },
    todayCN: () => TODAY,
    marketForPosition: (p) => (p && p.subtype === '港股' ? 'HK' : 'CN'),
    isHkRealtimeRefreshAllowed: () => true,
    getSystemPositionValue: () => 0,
    recognizeCode: () => null,
    quoteDateCN: () => TODAY,
    refreshMarketStateSnapshot: async () => {},
    applyAuthoritativeMarketDelta: () => {},
    calcSummary: () => ({ total: 10 }),
    renderAll: () => { renderCalls++; },
    renderReturnsChart: () => {},
    recordNav: async () => { navCalls++; },
    loadData: async () => { loadCalls++; },
    showToast: (message) => { toasts.push(String(message)); },
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { getElementById: (id) => (id === 'toast' ? toastEl : { classList: { add() {}, remove() {} } }) },
    generation: 0,
  };
  context.captureSmartImportScope = () => ({ g: context.generation });
  context.isSmartImportScopeCurrent = (scope) => scope.g === context.generation;
  context.window.holdingsQuoteApi = {
    quotes: async () => {
      requests.push('quotes');
      await options.quoteDelay();
      const payload = options.quotesPayload || { '00700': { price: 22, name: '港股样例', change: 0.1, quote_time: TODAY + 'T15:00:00+08:00' } };
      return { ok: true, payload };
    },
    hkRate: (realtime) => {
      requests.push('hkrate:' + (realtime ? 'realtime' : 'cache'));
      return options.hkRate();
    },
  };
  if (options.loadHoldingsData) context.loadHoldingsData = options.loadHoldingsData;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../public/shared/core-quote.js'), 'utf8'), context);
  return { context, requests, toasts };
}

(async () => {
  // A. 实时汇率挂起：汇率与报价并行启动；约 1.5 秒解除阻塞；保留最近确认值，提示汇率更新中
  {
    const { context, requests, toasts } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 20)),
      hkRate: () => new Promise(() => {}),
    });
    const startedAt = Date.now();
    await context.refreshAllPrices();
    const elapsed = Date.now() - startedAt;
    assert.strictEqual(requests[0], 'hkrate:realtime', '汇率请求必须与批量行情并行启动，而不是排在报价之后');
    assert.ok(requests.includes('quotes'), '批量行情仍必须发起');
    assert.ok(elapsed >= 1400 && elapsed <= 2600, '实时汇率无响应时交互应在约 1.5 秒解除阻塞，实际 ' + elapsed + 'ms');
    assert.strictEqual(context.data.hkRate, 0.9, '超时必须保留最近确认汇率，不得用固定兜底值覆盖');
    assert.ok(toasts.some((t) => t.indexOf('汇率更新中') >= 0), '必须提示汇率更新中，而非伪造新汇率');
  }

  // B. 汇率正常返回：并行不改变最终采用的新汇率
  {
    const { context, requests, toasts } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => Promise.resolve({ ok: true, payload: { rate: 0.91 } }),
    });
    await context.refreshAllPrices();
    assert.strictEqual(requests[0], 'hkrate:realtime', '汇率请求仍与行情并行');
    assert.strictEqual(context.data.hkRate, 0.91, '实时汇率正常时应采用新值');
    assert.ok(!toasts.some((t) => t.indexOf('汇率更新中') >= 0), '汇率已确认时不得误报更新中');
  }

  // C. 行情本身较慢时，1.5 秒总预算从本轮刷新启动起算，不能被行情耗时推迟
  {
    const { context, toasts } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 1000)),
      hkRate: () => new Promise(() => {}),
    });
    const startedAt = Date.now();
    await context.refreshAllPrices();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 1300 && elapsed <= 1900, '总等待应由启动时刻计时，约 1.5 秒解除阻塞，实际 ' + elapsed + 'ms');
    assert.strictEqual(context.data.hkRate, 0.9, '慢行情场景仍须保留最近确认汇率');
    assert.ok(toasts.some((t) => t.indexOf('汇率更新中') >= 0), '仍须提示汇率更新中');
  }

  // D. 纯 A 股刷新不得发起或等待港币汇率请求
  {
    const { context, requests } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 20)),
      hkRate: () => new Promise(() => {}),
      data: { positions: [{ code: '600000', price: 10, quantity: 100, subtype: '沪市' }], hkRate: 0.9 },
      quotesPayload: { '600000': { price: 10.2, name: 'A 股样例', change: 0.2, quote_time: TODAY + 'T15:00:00+08:00' } },
    });
    const startedAt = Date.now();
    await context.refreshAllPrices();
    const elapsed = Date.now() - startedAt;
    assert.ok(!requests.some((r) => r.indexOf('hkrate') === 0), '纯 A 股刷新不应请求汇率');
    assert.ok(elapsed < 600, '纯 A 股刷新不应等待汇率计时，实际 ' + elapsed + 'ms');
  }

  // E. 服务端标明 updating=true（保留最近确认快照）：采用确认值、记录更新中状态，并允许按服务端确认值保存
  {
    const { context, toasts } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => Promise.resolve({ ok: true, payload: { rate: 0.91, source: 'global_cache', realtime: false, updating: true, confirmed: true, rateDate: TODAY, stale: false } }),
    });
    await context.refreshAllPrices();
    assert.strictEqual(context.data.hkRate, 0.91, '更新中仍应使用最近确认快照');
    assert.strictEqual(context.data.hkRateUpdating, true, '必须保留更新中状态');
    assert.ok(toasts.some((t) => t.indexOf('汇率更新中') >= 0), '必须提示汇率更新中');
    assert.strictEqual(context.navCalls(), 1, '确认快照可用时应正常保存净值一次');
  }

  // F. 无确认汇率（confirmed=false / rate=null）：不得用 0.868 冒充确认值，且不提交净值
  {
    const { context, toasts } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => Promise.resolve({ ok: true, payload: { rate: null, source: 'none', realtime: false, updating: false, confirmed: false, rateDate: null, fetchedAt: null } }),
    });
    context.data.hkRateConfirmed = true;
    await context.refreshAllPrices();
    assert.strictEqual(context.data.hkRate, 0.9, '不得把既有展示值改写成 0.868 兜底');
    assert.strictEqual(context.data.hkRateConfirmed, false, '必须标记汇率未确认');
    assert.strictEqual(context.navCalls(), 0, '汇率未确认时不得调用净值保存');
    assert.ok(toasts.some((t) => t.indexOf('今日净值暂不保存') >= 0), '必须明确提示未保存原因');
  }

  // G. 迟到结果：仅同账户/身份/代次重新读取确认值，不重复写净值
  {
    const { context } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, payload: { rate: 0.93, source: 'realtime_cache', realtime: true, updating: false, confirmed: true, rateDate: TODAY } }), 1700)),
    });
    await context.refreshAllPrices();
    assert.strictEqual(context.data.hkRateConfirmed, false, '超时当下汇率尚未确认');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.strictEqual(context.data.hkRate, 0.93, '迟到确认值应更新到当前账户');
    assert.strictEqual(context.data.hkRateConfirmed, true, '迟到确认值应标记为已确认');
    assert.strictEqual(context.navCalls(), 0, '迟到结果只重新读取，不得重复写净值');
    assert.strictEqual(context.loadCalls(), 2, '迟到结果应重新读取一次服务端确认值');
  }

  // H. F-12：持仓读取失败必须停止后续保存、重绘与成功提示
  {
    const { context, toasts } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => Promise.resolve({ ok: true, payload: { rate: 0.91, rateDate: TODAY, confirmed: true, stale: false } }),
      loadHoldingsData: async () => { throw new Error('服务暂时不可用（503）'); },
    });
    const result = await context.refreshAllPrices();
    assert.ok(result && result.ok === false, '持仓读取失败时刷新必须返回失败状态');
    assert.strictEqual(context.navCalls(), 0, '持仓读取失败时不得调用净值保存');
    assert.strictEqual(context.renderCalls(), 0, '持仓读取失败时不得继续重绘成功结果');
    assert.ok(toasts.some((t) => t.indexOf('持仓数据读取失败') >= 0), '必须明确提示持仓读取失败');
    assert.ok(!toasts.some((t) => t.indexOf('行情刷新完成') >= 0), '不得提示刷新成功');
  }

  // I. F-03：先前请求迟到返回旧日期汇率，不得覆盖后续刷新已确认的新汇率
  {
    let rateCall = 0;
    const { context } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => {
        rateCall++;
        if (rateCall === 1) {
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true, payload: {
            rate: 0.89, rateDate: '2026-12-17', fetchedAt: '2026-12-17T02:00:00Z', confirmed: true, stale: false,
          } }), 1900));
        }
        return Promise.resolve({ ok: true, payload: {
          rate: 0.91, rateDate: TODAY, fetchedAt: TODAY + 'T02:00:00Z', confirmed: true, stale: false,
        } });
      },
    });
    await context.refreshAllPrices();
    assert.ok(rateCall === 1);
    // 第二次刷新拿到更新的确认汇率
    await context.refreshAllPrices();
    assert.strictEqual(context.data.hkRate, 0.91, '第二次刷新应采用新确认汇率');
    assert.strictEqual(context.data.hkRateDate, TODAY);
    // 等第一次请求的迟到结果到达
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.strictEqual(context.data.hkRate, 0.91, '迟到的旧汇率不得覆盖较新的确认汇率');
    assert.strictEqual(context.data.hkRateDate, TODAY, '汇率日期不得回退');
  }

  // J. 第三轮：普通确认响应返回更旧日期（stale）也不得覆盖已确认的新汇率，data 与统一缓存必须保持一致
  {
    let rateCall = 0;
    const { context } = buildContext({
      quoteDelay: () => new Promise((resolve) => setTimeout(resolve, 5)),
      hkRate: () => {
        rateCall++;
        if (rateCall === 1) {
          return Promise.resolve({ ok: true, payload: { rate: 0.91, rateDate: TODAY, fetchedAt: TODAY + 'T02:00:00Z', confirmed: true, stale: false } });
        }
        return Promise.resolve({ ok: true, payload: { rate: 0.89, rateDate: '2026-12-17', fetchedAt: '2026-12-17T02:00:00Z', confirmed: true, stale: true } });
      },
    });
    await context.refreshAllPrices();
    assert.strictEqual(context.data.hkRate, 0.91);
    await context.refreshAllPrices();
    assert.strictEqual(context.data.hkRate, 0.91, '普通响应返回旧日期汇率时不得覆盖已确认新汇率');
    assert.strictEqual(context.data.hkRateDate, TODAY, '汇率日期不得回退');
    assert.strictEqual(context.unifiedHkRate, 0.91, '统一汇率缓存必须与账户展示汇率一致，不得出现双值');
  }

  console.log('hk-rate-parallel-budget: 汇率并行启动、总预算计时、按需请求、确认状态、迟到/旧值不覆盖与持仓失败处理通过');
})().catch((err) => { console.error(err); process.exit(1); });

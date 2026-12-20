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
  const context = {
    window: {},
    console, Promise, Set, Map, Date,
    // 提示条自身的 3.5 秒消失定时器在测试中无需等待；等待预算定时器按真实时间执行。
    setTimeout: (fn, ms) => (Number(ms) >= 3000 ? 0 : setTimeout(fn, ms)),
    clearTimeout: (handle) => clearTimeout(handle),
    currentAccount: 'A', username: 'u', accountIdentity: 'i', dataVersion: 1,
    data: { positions: [{ code: '00700', price: 20, quantity: 1, subtype: '港股' }], hkRate: 0.9 },
    priceChangeMap: {},
    marketStateSnapshot: { markets: { HK: { businessDate: TODAY, status: 'open' } } },
    todayCN: () => TODAY,
    marketForPosition: () => 'HK',
    isHkRealtimeRefreshAllowed: () => true,
    getSystemPositionValue: () => 0,
    recognizeCode: () => null,
    quoteDateCN: () => TODAY,
    refreshMarketStateSnapshot: async () => {},
    applyAuthoritativeMarketDelta: () => {},
    calcSummary: () => ({ total: 10 }),
    renderAll: () => {},
    renderReturnsChart: () => {},
    recordNav: async () => {},
    loadData: async () => {},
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
      return { ok: true, payload: { '00700': { price: 22, name: '港股样例', change: 0.1, quote_time: TODAY + 'T15:00:00+08:00' } } };
    },
    hkRate: (realtime) => {
      requests.push('hkrate:' + (realtime ? 'realtime' : 'cache'));
      return options.hkRate();
    },
  };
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

  console.log('hk-rate-parallel-budget: 汇率并行启动、1.5 秒等待上限、最近确认值保留与提示通过');
})().catch((err) => { console.error(err); process.exit(1); });

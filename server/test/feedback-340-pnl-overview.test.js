// @test-tier: pure
// 线上反馈 #340 回归：精简持仓首屏（scope=holdings）渲染后应自动异步补齐盈亏概览所需数据，
// 加载中显示加载提示、失败可重试、切换账户丢弃迟到响应；不得把「还没加载」说成「暂无净值记录」。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function bootRealHtmlInBrowserOrder(htmlRelPath, { url, fetchImpl } = {}) {
  const html = read(htmlRelPath);
  const dom = new JSDOM(html, { url: url || 'http://127.0.0.1/', runScripts: 'outside-only' });
  const w = dom.window;
  const ctx = dom.getInternalVMContext();
  // 阻止页面自身的 DOMContentLoaded 初始化（它会并发读取账号、覆盖测试注入的 data）。
  const origAdd = w.document.addEventListener.bind(w.document);
  w.document.addEventListener = (type, listener, opts) => {
    if (type === 'DOMContentLoaded') return;
    return origAdd(type, listener, opts);
  };
  w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.requestAnimationFrame = () => 0;
  w.cancelAnimationFrame = () => {};
  w.scrollTo = () => {};
  if (w.HTMLElement && !w.HTMLElement.prototype.scrollIntoView) w.HTMLElement.prototype.scrollIntoView = function () {};
  w.fetch = fetchImpl || (async () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  }));
  const syncItems = [];
  const deferItems = [];
  for (const sc of w.document.querySelectorAll('script')) {
    const src = sc.getAttribute('src');
    if (src) {
      const clean = src.split('?')[0].replace(/^\/+/, '');
      if (/^https?:/.test(clean) || clean.startsWith('vendor/')) continue;
      if (sc.hasAttribute('defer')) deferItems.push({ kind: 'src', clean });
      else syncItems.push({ kind: 'src', clean });
    } else if (sc.textContent.trim()) {
      syncItems.push({ kind: 'inline', code: sc.textContent });
    }
  }
  for (const item of [...syncItems, ...deferItems]) {
    if (item.kind === 'src') vm.runInContext(read('public/' + item.clean), ctx, { filename: item.clean });
    else vm.runInContext(item.code, ctx, { filename: htmlRelPath + '#inline' });
  }
  return { dom, w, ctx };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: () => 'application/json' },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function tick(ms = 30) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function run() {
  const today = '2027-01-02';
  const fullPayload = {
    accountId: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
    version: 5, posVersion: 5, tradeVersion: 5, navVersion: 5, cashflowVersion: 5,
    positions: [{ code: '110081', name: '闻泰转债', price: 66.0, quantity: 300 }],
    trades: [],
    navHistory: [
      { date: '2026-12-31', nav: 1.0, totalAsset: 100000, invested: 100000 },
      { date: '2027-01-02', nav: 1.01, totalAsset: 101000, invested: 100000 },
    ],
    cashFlows: [],
    navAttribution: {
      complete: true, currentDate: today, previousDate: '2026-12-31',
      previousTotalAsset: 101000, totalChange: 100,
    },
    hkRate: 0.853382,
    cash: 1000,
  };

  let fullMode = 'pending'; // pending | ok | fail
  let fullRequests = 0;
  const { w, ctx } = bootRealHtmlInBrowserOrder('public/index.html', {
    url: 'http://127.0.0.1/?main=holdings',
    fetchImpl: async (url) => {
      const text = String(url);
      if (text.includes('scope=holdings')) {
        return jsonResponse({ scope: 'holdings', version: 5, positions: [], hkRate: 0.853382 });
      }
      if (text.includes('/api/data/')) {
        fullRequests += 1;
        if (fullMode === 'fail') return jsonResponse({ ok: false, error: 'boom' }, 500);
        if (fullMode === 'pending') {
          // 延迟返回，方便在等待期间断言「加载中」提示。
          await tick(40);
        }
        return jsonResponse(fullPayload);
      }
      return jsonResponse({ ok: true });
    },
  });
  try {
    w.todayCN = () => today;
    vm.runInContext('username = "tester"; accountIdentity = ' + JSON.stringify(TOXIC_FIXTURES.HEX64_SUBJECT_ID)
      + '; currentAccount = "本人账户";', ctx);
    // 精简持仓首屏：没有 navHistory / navAttribution（真实 scope=holdings 响应就是这些字段为空）。
    vm.runInContext('data = { positions: [{ code: "110081", name: "闻泰转债", price: 66, quantity: 300 }], '
      + 'trades: [], navHistory: [], cashFlows: [], totalAsset: 101000, version: 5, posVersion: 5, tradeVersion: 5, '
      + 'navVersion: 5, cashflowVersion: 5, _fullDataLoaded: false, hkRate: 0.853382 };', ctx);

    // 1) 触发后台补齐：同一帧内应显示「正在加载收益数据…」，不能显示「暂无净值记录」。
    const primePromise = w.primePnlOverviewAfterHoldings('本人账户');
    await tick(0);
    const doc = w.document;
    const todaySub = doc.getElementById('pnl-today-sub');
    assert.ok(todaySub, '盈亏概览必须渲染今日盈亏副文案元素');
    assert.ok(/正在加载收益数据/.test(todaySub.textContent), '加载中必须明确提示正在加载收益数据');
    assert.ok(!/暂无净值/.test(todaySub.textContent), '加载中不得误报为「暂无净值记录」');
    assert.strictEqual(doc.getElementById('pnl-today').textContent, '…', '加载中的今日盈亏数值应显示为省略号');

    // 2) 完整数据返回后：今日/本月/本年盈亏都应有真实数值，且不再标「加载中」。
    await primePromise;
    await tick(10);
    assert.strictEqual(fullRequests >= 1, true, '后台应发出至少一次完整账户读取请求');
    const todaySubAfter = doc.getElementById('pnl-today-sub').textContent;
    assert.ok(!/正在加载收益数据|暂无净值|加载失败/.test(todaySubAfter), '加载完成后不得残留加载中/失败/暂无净值文案');
    assert.ok(/对比 2026-12-31/.test(todaySubAfter), '今日盈亏应显示基于上一净值的对比');
    assert.notStrictEqual(doc.getElementById('pnl-today').textContent, '—', '加载完成后今日盈亏必须有数值');
    assert.notStrictEqual(doc.getElementById('pnl-month').textContent, '—', '加载完成后本月盈亏必须有数值');
    assert.notStrictEqual(doc.getElementById('pnl-year').textContent, '—', '加载完成后本年盈亏必须有数值');

    // 3) 加载失败：显示失败提示与可点击重试入口；点击重试后恢复。
    vm.runInContext('data = { positions: [], trades: [], navHistory: [], cashFlows: [], version: 5, _fullDataLoaded: false };', ctx);
    fullMode = 'fail';
    await w.primePnlOverviewAfterHoldings('本人账户');
    await tick(10);
    const failSub = doc.getElementById('pnl-month-sub');
    assert.ok(/收益数据加载失败/.test(failSub.textContent), '读取失败必须显示失败提示');
    const retryBtn = failSub.querySelector('button[data-act="retryPnlOverview"]');
    assert.ok(retryBtn, '读取失败必须给出可点击的重试按钮');
    fullMode = 'ok';
    const requestsBeforeRetry = fullRequests;
    retryBtn.click();
    await tick(60);
    assert.ok(fullRequests > requestsBeforeRetry, '点击重试后应重新发起完整账户读取');
    assert.ok(!/加载失败/.test(doc.getElementById('pnl-month-sub').textContent), '重试成功后不得残留失败提示');
    assert.notStrictEqual(doc.getElementById('pnl-month').textContent, '—', '重试成功后本月盈亏必须有数值');

    // 4) 切换账户后不得把旧账户结果写进当前页面。
    vm.runInContext('data = { positions: [], trades: [], navHistory: [], cashFlows: [], version: 5, _fullDataLoaded: false };', ctx);
    vm.runInContext('currentAccount = "另一个账户";', ctx);
    await w.primePnlOverviewAfterHoldings('本人账户');
    await tick(10);
    assert.strictEqual(vm.runInContext('data._fullDataLoaded === true', ctx), false,
      '切换账户后旧账户的补齐响应不得被当成当前账户的完整数据');

    // 5) 反馈 F-04：完整补读进行中时精简持仓读取完成（使原请求过期），页面不得永久卡在「正在加载收益数据…」。
    vm.runInContext('currentAccount = "本人账户";', ctx);
    vm.runInContext('data = { positions: [], trades: [], navHistory: [], cashFlows: [], version: 5, _fullDataLoaded: false };', ctx);
    fullMode = 'pending';
    const interleavedPrime = w.primePnlOverviewAfterHoldings('本人账户');
    await tick(5);
    // 精简持仓读取插队并完成 → accountLoadSequence 前进，原完整读取被判过期。
    await vm.runInContext('loadHoldingsData("本人账户")', ctx);
    if (typeof w.renderAll === 'function') w.renderAll();
    await interleavedPrime;
    await tick(60);
    assert.strictEqual(vm.runInContext('data._fullDataLoaded === true', ctx), true,
      '被精简读取取代后必须自动按当前代次重读完整数据，最终补齐收益数据');
    assert.notStrictEqual(vm.runInContext('String(data._pnlPrimeLoading)', ctx), 'true',
      '交错刷新结束后不得仍标记为加载中');
    assert.notStrictEqual(vm.runInContext('String(data._pnlPrimeFailed)', ctx), 'true',
      '交错刷新重读成功不得标记为失败');
    assert.ok(!/正在加载收益数据/.test(doc.getElementById('pnl-today-sub').textContent),
      '交错刷新结束后页面不得残留「正在加载收益数据…」');

    // 6) 反馈 F-04（第二轮）：连续三次打断完整读取（重试耗尽）后，不得退回「暂无净值记录」且无入口，
    //    必须给出可点击的重试入口，重试后恢复真实收益。
    vm.runInContext('data = { positions: [], trades: [], navHistory: [], cashFlows: [], version: 5, _fullDataLoaded: false };', ctx);
    fullMode = 'pending';
    fullRequests = 0;
    const triplePrime = w.primePnlOverviewAfterHoldings('本人账户');
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      let waited = 0;
      while (fullRequests < attempt && waited < 500) { await tick(2); waited += 2; }
      await tick(3);
      await vm.runInContext('loadHoldingsData("本人账户")', ctx);
      if (typeof w.renderAll === 'function') w.renderAll();
      // 反馈 F-04（第三轮）：后台仍在重试（请求在途）时页面必须显示加载中，不能提前报加载失败。
      const midText = doc.getElementById('pnl-today-sub').textContent;
      assert.ok(!/加载失败/.test(midText), '后台重试仍在进行时不得提前显示加载失败');
      assert.ok(/正在加载收益数据/.test(midText), '后台重试仍在进行时必须显示正在加载收益数据');
    }
    await triplePrime;
    await tick(120);
    assert.strictEqual(vm.runInContext('data._fullDataLoaded === true', ctx) || vm.runInContext('(data.navHistory||[]).length > 0', ctx), false,
      '连续打断后仍未取得完整收益数据时，不得假装已加载');
    assert.notStrictEqual(vm.runInContext('String(data._pnlPrimeLoading)', ctx), 'true',
      '连续打断结束后不得仍标记为加载中');
    const exhaustedSub = doc.getElementById('pnl-today-sub');
    assert.ok(!/暂无净值记录/.test(exhaustedSub.textContent),
      '完整读取尚未成功时不得显示「暂无净值记录」（只有完整读取确认无记录时才算真没有）');
    assert.ok(/收益数据加载失败|尚未加载/.test(exhaustedSub.textContent), '重试耗尽必须给出失败/未完成提示');
    const exhaustedRetry = exhaustedSub.querySelector('button[data-act="retryPnlOverview"]');
    assert.ok(exhaustedRetry, '重试耗尽必须保留可点击的重试按钮');
    fullMode = 'ok';
    exhaustedRetry.click();
    await tick(120);
    assert.strictEqual(doc.getElementById('pnl-today-sub').querySelector('button[data-act="retryPnlOverview"]'), null,
      '点击重试成功后不再显示失败入口');
    assert.strictEqual(vm.runInContext('data._fullDataLoaded === true', ctx), true, '点击重试后应完成完整收益读取');
    assert.strictEqual(vm.runInContext('(data.navHistory||[]).length', ctx), 2, '重试成功后净值历史必须补齐');
    fullMode = 'ok';
  } finally {
    w.close();
  }
}

run().then(() => {
  console.log('feedback-340-pnl-overview.test.js 通过');
}).catch((error) => {
  console.error(error && (error.stack || error.message));
  process.exit(1);
});

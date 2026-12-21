// @test-tier: pure
// 12.3 B / 12.4 前端回归：首页只加载摘要，完整数据按需；持仓刷新优先精简数据；
// 未读数同一身份在途轮询合并（隐藏页暂停由 session.js 既有逻辑负责）。
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const index = fs.readFileSync('public/index.html', 'utf8');
const nav = fs.readFileSync('public/js/navigation.js', 'utf8');
const quote = fs.readFileSync('public/shared/core-quote.js', 'utf8');
const presenter = fs.readFileSync('public/js/presenters/session-presenter.js', 'utf8');

// A. 首页启动只加载摘要；完整账户数据由 ensureFullAccountData 按需读取
const startBlock = index.slice(index.indexOf('accountDataReady = (async function () {'), index.indexOf('window.accountDataReady = accountDataReady;'));
assert.ok(startBlock.indexOf('loadAccountSummary(currentAccount)') >= 0, '启动必须加载轻量摘要');
assert.ok(startBlock.indexOf('await loadData(currentAccount)') < 0, '首页启动不得自动加载完整账户数据');
assert.ok(index.includes('async function ensureFullAccountData'), '必须提供完整账户按需读取入口');
assert.ok(index.includes('window.ensureFullAccountData = ensureFullAccountData'));
assert.ok(index.includes('async function loadHoldingsData'), '必须提供持仓精简读取入口');
assert.ok(index.includes('?scope=holdings'), '持仓精简读取必须使用 scope=holdings');
assert.ok(index.includes('_fullDataLoaded'), '必须区分摘要与完整数据就绪状态');
assert.ok(index.includes('accountSummaryReady'), '必须暴露摘要就绪承诺供既有消费者使用');
assert.ok(index.includes('if (activePage && activePage.id === \'main-holdings\') {\n        await ensureFullAccountData(currentAccount);'), '直接落在持仓页时才加载完整数据');
assert.ok(nav.includes('ensureFullAccountData') && nav.includes('renderAll()'), '进入持仓页前必须触发完整数据按需读取');
assert.ok(!/var ready2 = window\.accountDataReady \|\| Promise\.resolve\(\);/.test(nav), '持仓页不得只等摘要就开始全量渲染');

// B. 持仓刷新优先用精简数据并合并，测试环境保留 loadData 回退
const refreshBlock = quote.slice(quote.indexOf('async function refreshAllPrices'), quote.indexOf('function doRefresh'));
assert.ok(refreshBlock.includes('typeof loadHoldingsData === \'function\''), '刷新必须优先请求持仓精简数据');
assert.ok(refreshBlock.includes('await loadHoldingsData(currentAccount)'), '刷新必须调用持仓精简读取');
assert.ok(refreshBlock.includes('else if (typeof loadData === \'function\')'), '旧环境/测试替身必须可回退 loadData');
assert.ok(refreshBlock.indexOf('loadHoldingsData') < refreshBlock.indexOf('await recordNav()'), '先拿到服务端确认估值再记录净值');

// C. 未读数轮询合并：同身份并发只发一次请求，结束后可再次发起
(async () => {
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
  assert.strictEqual(painted[painted.length - 1], 3, '合并后仍必须更新铃铛');
  const p3 = ctx.refreshUnreadCount();
  assert.strictEqual(calls, 2, '在途请求结束后应允许重新发起');
  resolveRequest({ response: { ok: true, status: 200, json: async () => ({ total: 1 }) } });
  await p3;
  console.log('performance-round2-frontend: 摘要首屏/按需完整数据、持仓精简刷新与轮询合并通过');
})().catch(err => { console.error(err && err.stack || err); process.exit(1); });

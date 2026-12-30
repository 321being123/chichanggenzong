// @test-tier: pure
'use strict';

/**
 * 第一轮验收整改专项回归测试（F-01 / F-02 / F-03 / F-04 / F-05）
 * 严格遵循 site-regression-test 规范：全部走真实运行态接缝与负向反例断言。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

async function testF01SyncScheduleSlotsIsolatesModeConflict() {
  const slots = require('../services/jobScheduleSlots');
  const marketState = require('../services/marketState');
  const pool = require('../db/connection').pool;
  const origQuery = pool.query;
  const origConsoleError = console.error;
  const seenErrors = [];
  console.error = (...args) => seenErrors.push(args.join(' '));
  try {
    const inserted = [];
    pool.query = async (sql, params) => {
      const s = String(sql);
      if (/trade_calendar/i.test(s)) {
        const dates = (params && params[0]) || [];
        return {
          rows: dates.map(d => ({
            trade_date: d,
            is_open: true,
            session_type: 'full_day',
            close_time: '16:00',
            source_code: 'hkex',
          })),
        };
      }
      if (/INSERT INTO ops\.job_schedule_slots/i.test(s)) {
        const jobCode = params[0];
        const scheduledFor = new Date(params[1]);
        const payload = JSON.parse(params[4] || '{}');
        inserted.push({ jobCode, iso: scheduledFor.toISOString(), mode: payload.mode || 'core' });
        // 模拟生产 2026-12-30 18:30 (UTC 10:30) 已存在 mode='reconcile' 的冲突槽
        const isConflict = jobCode === 'nav_snapshot'
          && scheduledFor.toISOString() === '2026-12-30T10:30:00.000Z'
          && (payload.mode || 'core') === 'core';
        return {
          rows: [{
            slot_id: isConflict ? 777 : 800 + inserted.length,
            job_code: jobCode,
            business_date: params[2],
            scheduled_for: params[1],
            status: 'pending',
            trigger_type: 'scheduled',
            request_payload: isConflict ? { mode: 'reconcile', freshnessGate: false } : payload,
            result_summary: {},
            updated_at_exact: new Date().toISOString(),
            mode_conflict: isConflict,
          }],
        };
      }
      return { rows: [] };
    };
    marketState.invalidateMarketStateCache({ market: 'HK', businessDate: '2026-12-30' });
    const now = new Date('2026-12-30T03:00:00.000Z'); // 2026-12-30 11:00 BJT
    const res = await slots.syncScheduleSlots(now);
    assert.strictEqual(res.ok, true, '单槽模式冲突不得让 syncScheduleSlots 崩溃');
    assert.ok(Array.isArray(res.conflicts) && res.conflicts.length >= 1, '冲突必须记录在 conflicts 诊断数组');
    const navConflict = res.conflicts.find(c => c.jobCode === 'nav_snapshot' && c.requestedMode === 'core');
    assert.ok(navConflict, '必须记录 nav_snapshot core @ 18:30 冲突');
    assert.ok(inserted.some(i => i.jobCode === 'nav_snapshot' && i.mode === 'reconcile' && i.iso === '2026-12-30T15:30:00.000Z'),
      '冲突后仍必须继续创建 23:30 (UTC 15:30) reconcile 槽位');
    assert.ok(inserted.some(i => i.jobCode === 'ipo_calendar_refresh'),
      '冲突后排在 nav_snapshot 之后的任务必须继续正常排槽');
    assert.ok(seenErrors.some(e => e.includes('调度槽位模式冲突')), '冲突必须记录明确错误日志');
  } finally {
    pool.query = origQuery;
    console.error = origConsoleError;
  }
  console.log('  [pass] F-01 syncScheduleSlots 单槽隔离 SLOT_MODE_CONFLICT 不阻断全站调度');
}

async function testF02CacheItemBudgetAndSlowLogFields() {
  const { createPublicReadCache } = require('../db/publicReadCache');
  const { screenMaxItemBytes } = require('../application/stockSelection/realtimeCache');

  assert.ok(screenMaxItemBytes() >= 24 * 1024 * 1024 && screenMaxItemBytes() <= 48 * 1024 * 1024,
    `选股缓存单条预算应在合理有界范围，实际=${screenMaxItemBytes()}`);

  const cache = createPublicReadCache({ maxBytes: 64 * 1024 * 1024 });
  // 包裹为对象触发真实 V8 堆放大系数（2.5×）：10 MiB UTF-16 × 2.5 ≈ 25 MiB（> 默认 16 MiB，< 选股 32 MiB 上限）
  const bigEntry = { data: 'x'.repeat(5 * 1024 * 1024) };
  const defaultRes = cache.set('stock_selection:realtime:CN', 'k-default', bigEntry);
  assert.strictEqual(defaultRes.stored, false, '未显式放宽时仍遵守默认 16 MiB 单条限制');
  assert.strictEqual(defaultRes.reason, 'oversized');

  const budgetedRes = cache.set('stock_selection:realtime:CN', 'k-budgeted', bigEntry, { maxItemBytes: screenMaxItemBytes() });
  assert.strictEqual(budgetedRes.stored, true, '选股快照传入 screenMaxItemBytes 后应成功入缓存');

  // 超过总上限 64 MiB 仍必须硬拒绝（不破坏有界保证）
  const tooBigRes = cache.set('stock_selection:realtime:CN', 'k-huge', { data: 'x'.repeat(20 * 1024 * 1024) }, { maxItemBytes: 128 * 1024 * 1024 });
  assert.strictEqual(tooBigRes.stored, false, '超过总预算 64 MiB 时 maxItemBytes 被 clamp 后仍必须拒存');
  assert.strictEqual(tooBigRes.reason, 'oversized');

  // 验证 presenter 通过真实 client.js siteApi.createRequestScope 创建并中止前序请求
  const clientSrc = fs.readFileSync(
    path.join(__dirname, '..', '..', 'public', 'js', 'api', 'client.js'),
    'utf8',
  );
  const presenterSrc = fs.readFileSync(
    path.join(__dirname, '..', '..', 'public', 'js', 'presenters', 'stock-selection-presenter.js'),
    'utf8',
  );
  const signals = [];
  let notifyFirstStarted = null;
  const firstStarted = new Promise((r) => { notifyFirstStarted = r; });
  const dom = new JSDOM('<!doctype html><body></body>');
  const sandbox = {
    console, Date, Math, Number, String, Array, Object, Map, Set, JSON, Promise, Error,
    setTimeout, clearTimeout,
    AbortController,
    document: dom.window.document,
    window: {
      location: { search: '' },
      document: dom.window.document,
      AbortController,
    },
    ssState: { market: 'CN', scheme: 'v2', viewMode: 'realtime', asOfDate: '2026-12-29', loading: false, ownerUser: 'u1', ownerIdentity: 'id1' },
    ssBeginLoad: () => ({ current: () => true }),
    ssResetDisplayedRun: () => {},
    ssRenderViewMode: () => {},
    ssSetStatus: () => {},
    ssLatestAvailableAsOfDate: () => '2026-12-29',
    ssShanghaiToday: () => '2026-12-30',
    ssRenderRuleScope: () => {},
    ssRenderMarketTabs: () => {},
    ssRenderMarkets: () => {},
    ssRenderPeriodTabs: () => {},
    ssSettingsResult: () => {},
    ssRenderExclusions: () => {},
    ssRealtimeStrategyCode: () => 'investment_essentials_adapted_v2',
    ssApplyRealtimeScreen: () => {},
    ssRenderCandidates: () => {},
    ssRenderPortfolio: () => {},
    ssRenderDetail: () => {},
    SS_PAGE_SIZE: 50,
    performance: { now: () => 100 },
  };
  sandbox.globalThis = sandbox;
  sandbox.window.document = dom.window.document;
  vm.createContext(sandbox);
  vm.runInContext(clientSrc, sandbox, { filename: 'client.js' });
  sandbox.window.StockSelectionApi = {
    getMarkets: async () => ({ markets: [{ market: 'CN', availableAsOfDate: '2026-12-29' }], strategyCode: 'investment_essentials_adapted_v2' }),
    getSettings: async () => ({ settings: {} }),
    listIndustries: async () => ({ industries: [] }),
    screen: (body) => new Promise((resolve) => {
      signals.push(body.signal);
      if (signals.length === 1 && notifyFirstStarted) notifyFirstStarted();
      if (signals.length === 2) resolve({ candidates: [], portfolio: { members: [] }, market: 'CN', asOfDate: '2026-12-29' });
    }),
  };
  vm.runInContext(presenterSrc, sandbox, { filename: 'stock-selection-presenter.js' });
  const p1 = sandbox.ssLoadRealtimeSelection();
  await firstStarted;
  // 切换目标日发起新筛选（通过真实 ssBeginLoad），验证前序请求被真实 siteApi.createRequestScope 中止
  sandbox.ssState.asOfDate = '2026-12-28';
  sandbox.ssState.asOfDateUserSelected = true;
  const p2 = sandbox.ssLoadRealtimeSelection();
  await p2;
  assert.strictEqual(signals.length, 2, '两次发起筛选应均传入 signal');
  assert.ok(signals[0] && signals[0].aborted === true, '新筛选请求发起时必须中止前序在途请求');
  assert.ok(signals[1] && signals[1].aborted === false, '当前活跃筛选请求不得被误中止');
  void p1;
  console.log('  [pass] F-02 选股缓存单条预算放宽(仍受64MiB约束)与前端 AbortController 取消接线');
}

async function testF03StrictDatasetSqlAndJobScopeFreshness() {
  const { verifyAlertScope } = require('../services/jobAlertMailer');
  const alertRepo = require('../repositories/jobAlertMailerRepository');
  const pool = require('../db/connection').pool;

  // 1) job 作用域告警：故障前 3 次成功绝不能关闭新告警
  const faultTime = new Date('2026-12-30T02:00:00.000Z');
  const jobAlert = {
    alert_id: 2,
    alert_type: 'failure',
    scope_type: 'job',
    scope_key: 'hk_rate',
    last_seen_at: faultTime,
  };
  const oldJobVerdict = await verifyAlertScope(jobAlert, async () => ({
    rows: [
      { slot_id: 3, status: 'succeeded', scheduled_for: new Date('2026-12-30T01:00:00.000Z') },
      { slot_id: 2, status: 'succeeded', scheduled_for: new Date('2026-12-29T08:15:00.000Z') },
      { slot_id: 1, status: 'succeeded', scheduled_for: new Date('2026-12-28T08:15:00.000Z') },
    ],
  }));
  assert.strictEqual(oldJobVerdict.recovered, false, '故障前的 3 次成功不得关闭新 job 告警');
  assert.strictEqual(oldJobVerdict.reason, 'job_success_not_newer_than_alert');

  const freshJobVerdict = await verifyAlertScope(jobAlert, async () => ({
    rows: [
      { slot_id: 13, status: 'succeeded', scheduled_for: new Date('2026-12-30T05:00:00.000Z') },
      { slot_id: 12, status: 'succeeded', scheduled_for: new Date('2026-12-30T04:00:00.000Z') },
      { slot_id: 11, status: 'succeeded', scheduled_for: new Date('2026-12-30T03:00:00.000Z') },
    ],
  }));
  assert.strictEqual(freshJobVerdict.recovered, true, '晚于故障的 3 次成功应允许关闭 job 告警');

  // 2) resolve_alert_with_evidence SQL：8 参数，$8 默认 true（严格数据集禁止 quality_status IS NULL）
  const origQuery = pool.query;
  try {
    let seenSql = '';
    let seenParams = null;
    pool.query = async (sql, params) => {
      seenSql = String(sql);
      seenParams = params;
      return { rows: [] };
    };
    await alertRepo.resolve_alert_with_evidence([1, faultTime.toISOString(), null, false]);
    assert.strictEqual(seenParams.length, 8);
    assert.deepStrictEqual(seenParams.slice(4), [null, null, null, null]);
    assert.ok(/COALESCE\(\$8::boolean,\s*true\)\s+AND\s+dp\.diagnostics->>'quality_status'\s*=\s*'passed'/i.test(seenSql),
      '原子关闭 SQL 必须对严格数据集（及缺省 $8）强制 quality_status = passed');
  } finally {
    pool.query = origQuery;
  }
  console.log('  [pass] F-03 告警原子关闭 SQL 严禁严格数据集 NULL 质量放行 & job 作用域补齐时间下界');
}

async function testF04CoreQuoteEmptyAndIndeterminateNav() {
  const quoteSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'core-quote.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body><div id="toast"></div></body>');
  const perfCalls = [];
  const sandbox = {
    console, Date, Math, Number, String, Array, Object, Map, Set, JSON, Intl, Promise, Error,
    setTimeout, clearTimeout,
    document: dom.window.document,
    performance: { now: () => 50 },
    window: {
      holdingsQuoteApi: { quotes: async () => ({ ok: true, payload: { '600000': { code: '600000', name: '浦发银行', price: 10.2, change: 1.0, quote_time: '2026-12-30 15:00:00' } } }) },
      SiteTelemetry: { trackPerf: (flow, timings, opts) => perfCalls.push({ flow, timings, opts }) },
    },
    currentAccount: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
    username: 'u1',
    accountIdentity: 'id1',
    priceChangeMap: {},
    data: { positions: [], valuation: { complete: true } },
    marketStateSnapshot: { businessDate: '2026-12-30', markets: { CN: { businessDate: '2026-12-30', status: 'open', isTradingNow: false, isAfterMarketClose: true } } },
    todayCN: () => '2026-12-30',
    isCnHoliday: () => false,
    quoteDateCN: v => String(v || '').slice(0, 10),
    holdingMarketStates: () => sandbox.marketStateSnapshot.markets,
    marketForPosition: () => 'CN',
    recognizeCode: () => ({ type: 'stock', subtype: 'A股' }),
    isHoldingsRefreshScopeSameAccount: () => true,
    isHoldingsRefreshScopeCurrent: () => true,
    captureHoldingsRefreshScope: () => ({ account: TOXIC_FIXTURES.HEX64_ACCOUNT_ID, owner: 'u1|id1' }),
    refreshMarketStateSnapshot: async () => sandbox.marketStateSnapshot,
    loadHoldingsData: async () => { sandbox.data = { ...sandbox.data, valuation: { complete: true } }; },
    renderAll: () => {},
    recordNav: async () => undefined, // 模拟早退/未返回显式结果
  };
  vm.createContext(sandbox);
  vm.runInContext(quoteSrc, sandbox, { filename: 'core-quote.js' });

  const emptyRes = await sandbox.doRefresh(['CN']);
  assert.strictEqual(emptyRes.ok, true, '空持仓早退必须返回 ok: true');
  assert.strictEqual(emptyRes.skipped, true);
  assert.strictEqual(perfCalls[perfCalls.length - 1].opts.outcome, 'ok', '空持仓不得在监测中误报 error');

  sandbox.data.positions = [{ code: '600000', name: '浦发银行', market: 'CN', shares: 100, price: 10 }];
  const indeterminateRes = await sandbox.doRefresh(['CN']);
  assert.strictEqual(indeterminateRes.ok, true);
  assert.strictEqual(indeterminateRes.navSaved, null, 'recordNav() 返回 undefined 时 navSaved 必须为 null 而非乐观 true');
  console.log('  [pass] F-04 core-quote 空持仓显式返回值与 recordNav 未确认语义');
}

async function testF05CrossPageRedemptionDecidedLabel() {
  const hubRepo = require('../repositories/securityHubRepository');
  const knowledgeRepo = require('../repositories/knowledgeRepository');
  const hubService = require('../services/securityHubService');
  const orig = {
    findInst: hubRepo.findInstrumentWithCompany,
    listSec: hubRepo.listCompanySecurities,
    readFx: hubRepo.readLatestFxRate,
    listBonds: hubRepo.listRelatedBondDetails,
    readSafety: hubRepo.readLatestPublishedSafetyRatings,
    listArb: hubRepo.listRelatedArbitrageCases,
    listSel: hubRepo.listStockSelectionStatus,
    listArt: knowledgeRepo.listPublishedArticlesForEntities,
  };
  try {
    hubRepo.findInstrumentWithCompany = async () => ({
      instrument_id: 1001, canonical_code: '603466.SH', name: '风语筑', asset_class: 'stock', market: 'CN', currency_code: 'CNY', status: 'active', company_id: 2001,
    });
    hubRepo.listCompanySecurities = async () => [
      { instrument_id: 1001, canonical_code: '603466.SH', name: '风语筑', asset_class: 'stock', market: 'CN', currency_code: 'CNY', status: 'active' },
      { instrument_id: 3001, canonical_code: '113643.SH', bond_short_name: '风语转债', name: '风语转债', asset_class: 'convertible_bond', market: 'CN', currency_code: 'CNY', status: 'active' },
    ];
    hubRepo.readLatestFxRate = async () => null;
    hubRepo.listRelatedBondDetails = async () => [{
      instrument_id: 3001, bond_code: '113643.SH', security_code: '113643', bond_name: '风语转债',
      remain_size: '390216537.60', call_status: 'announced', call_official_status: 'exercise',
      call_last_trade_date: null, call_last_conversion_date: null,
    }];
    hubRepo.readLatestPublishedSafetyRatings = async () => [{ bond_code: '113643', safety: '安全' }];
    hubRepo.listRelatedArbitrageCases = async () => [];
    hubRepo.listStockSelectionStatus = async () => [];
    knowledgeRepo.listPublishedArticlesForEntities = async () => [];

    const ctx = await hubService.getSecurityHubContext('603466.SH', null);
    assert.strictEqual(ctx.relatedBonds[0].official_status, 'exercise');
    assert.strictEqual(ctx.relatedBonds[0].last_trade_date, null);
    assert.strictEqual(ctx.relatedBonds[0].last_conversion_date, null);

    const dom = new JSDOM('<!doctype html><body><div id="security-hub-bar"></div><div id="stock-hub-arbitrage"></div><div id="stock-hub-bonds"></div><div id="stock-hub-articles"></div></body>', { runScripts: 'outside-only' });
    dom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'security-hub.js'), 'utf8'));
    dom.window.securityHubRenderContext(ctx);
    const html = dom.window.document.getElementById('stock-hub-bonds').innerHTML;
    assert.ok(html.includes('已决定强赎（待实施公告披露）'), `关联转债全景应显示已决定强赎（待实施公告披露），实际=${html}`);

    // 上市转债列表接缝：bond-list.js 传递 official_status 与两日期给真实 bond-marks.js
    const listDom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
    listDom.window.escapeHtml = s => String(s == null ? '' : s);
    listDom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'bond-list-contract.js'), 'utf8'));
    listDom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'bond-marks.js'), 'utf8'));
    listDom.window.eval(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'bond-list.js'), 'utf8'));
    const cellHtml = listDom.window.bondListCell({
      bond_code: '113643', ts_code: '113643.SH', bond_name: '风语转债',
      call_status: 'announced', call_official_status: 'exercise',
      call_last_trade_date: null, call_last_conversion_date: null,
    }, 'bond_name');
    assert.ok(cellHtml.includes('已决定强赎（待实施公告披露）'), `上市转债列表标记应显示已决定强赎（待实施公告披露），实际=${cellHtml}`);
  } finally {
    hubRepo.findInstrumentWithCompany = orig.findInst;
    hubRepo.listCompanySecurities = orig.listSec;
    hubRepo.readLatestFxRate = orig.readFx;
    hubRepo.listRelatedBondDetails = orig.listBonds;
    hubRepo.readLatestPublishedSafetyRatings = orig.readSafety;
    hubRepo.listRelatedArbitrageCases = orig.listArb;
    hubRepo.listStockSelectionStatus = orig.listSel;
    knowledgeRepo.listPublishedArticlesForEntities = orig.listArt;
  }
  console.log('  [pass] F-05 #328 跨页一致：关联转债全景与上市转债列表均显示已决定强赎（待实施公告披露）');
}

(async () => {
  console.log('Running Round-1 acceptance fixes regression tests...');
  await testF01SyncScheduleSlotsIsolatesModeConflict();
  await testF02CacheItemBudgetAndSlowLogFields();
  await testF03StrictDatasetSqlAndJobScopeFreshness();
  await testF04CoreQuoteEmptyAndIndeterminateNav();
  await testF05CrossPageRedemptionDecidedLabel();
  console.log('ALL Round-1 acceptance fixes regression tests passed!');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

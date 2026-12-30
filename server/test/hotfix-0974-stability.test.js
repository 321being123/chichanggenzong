// @test-tier: pure
'use strict';

/**
 * 0.9.7.4 稳定性修复专项回归测试（P0-01 / P0-03 / P0-04 / P1-05 / #332）
 * 严格遵循 site-regression-test 规范：全部走真实运行态函数/仓储/前端组件接缝，严禁纯源码正则伪测试。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

async function testP001NavSnapshotScheduleIsolation() {
  const marketState = require('../services/marketState');
  const { resolveScheduleForDate, ensureSlot } = require('../services/jobScheduleSlots');
  const slotsRepo = require('../repositories/jobScheduleSlotsRepository');
  const { getJobDefinition } = require('../services/jobDefinitions');

  const navDef = getJobDefinition('nav_snapshot');
  assert.ok(navDef, 'nav_snapshot 任务定义必须存在');
  const reconcileDef = (navDef.additionalSchedules || []).find(s => s.mode === 'reconcile');
  assert.ok(reconcileDef, 'nav_snapshot 必须声明 reconcile 附加排程');

  const origGetMarketState = marketState.getMarketState;
  const origInsertSlot = slotsRepo.insert_ops_job_schedule_slots;
  const seenCalls = [];
  const pool = require('../db/connection').pool;
  const origPoolQuery = pool.query;
  try {
    // 外部边界替身：港股交易日历返回 2026-12-30 开市、2026-10-01 休市
    pool.query = async (sql, params) => {
      const s = String(sql);
      if (/trade_calendar/i.test(s)) {
        const dates = (params && params[0]) || [];
        return {
          rows: dates.map(d => ({
            trade_date: d,
            is_open: d !== '2026-10-01',
            session_type: d === '2026-10-01' ? null : 'full_day',
            close_time: d === '2026-10-01' ? null : '16:00',
            source_code: 'hkex',
          })),
        };
      }
      return { rows: [] };
    };
    // 使用 A/H 开市日（至少一市开市）：core 必须调整到 18:30，reconcile 必须保留 23:30
    marketState.invalidateMarketStateCache({ market: 'HK', businessDate: '2026-12-30' });
    marketState.invalidateMarketStateCache({ market: 'CN', businessDate: '2026-12-30' });
    const coreResolved = await resolveScheduleForDate(navDef, { hour: navDef.hour, minute: navDef.minute, mode: 'core' }, '2026-12-30');
    const recResolved = await resolveScheduleForDate(navDef, { ...reconcileDef }, '2026-12-30');
    assert.deepStrictEqual([coreResolved.hour, coreResolved.minute], [18, 30], '正常收盘快照必须调整为 18:30');
    assert.deepStrictEqual([recResolved.hour, recResolved.minute], [23, 30], '夜间对账必须保留 23:30，不得被改写成 18:30');

    // 两市均休市日：core 与 reconcile 均不生成槽位
    marketState.invalidateMarketStateCache({ market: 'HK', businessDate: '2026-10-01' });
    marketState.invalidateMarketStateCache({ market: 'CN', businessDate: '2026-10-01' });
    assert.strictEqual(await resolveScheduleForDate(navDef, { hour: 16, minute: 20, mode: 'core' }, '2026-10-01'), null);
    assert.strictEqual(await resolveScheduleForDate(navDef, { ...reconcileDef }, '2026-10-01'), null);

    // 真实仓储函数参数 & 冲突拦截断言：ensureSlot 收到 mode_conflict=true 必须抛 SLOT_MODE_CONFLICT
    let capturedSql = '';
    let capturedParams = null;
    pool.query = async (sql, params) => {
      capturedSql = String(sql);
      capturedParams = params;
      seenCalls.push({ sql: capturedSql, params });
      return {
        rows: [{
          slot_id: 999,
          job_code: params[0],
          scheduled_for: params[1],
          request_payload: { mode: 'reconcile', freshnessGate: false },
          mode_conflict: true,
        }],
      };
    };
    let thrown = null;
    try {
      await ensureSlot('nav_snapshot', new Date('2026-12-30T10:30:00.000Z'), '2026-12-30', 'scheduled', { mode: 'core' });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, '不同 mode 冲突时 ensureSlot 必须显式报错，禁止静默覆盖');
    assert.strictEqual(thrown.code, 'SLOT_MODE_CONFLICT');
    assert.ok(/mode_conflict/i.test(capturedSql), 'SQL 必须返回 mode_conflict 标记');
    assert.ok(/<>.*mode/i.test(capturedSql), 'SQL ON CONFLICT 必须保护不同 mode 不被覆盖');
    assert.strictEqual(JSON.parse(capturedParams[4]).mode, 'core');
  } finally {
    pool.query = origPoolQuery;
    marketState.getMarketState = origGetMarketState;
    slotsRepo.insert_ops_job_schedule_slots = origInsertSlot;
  }
  console.log('  [pass] P0-01 nav_snapshot core(18:30) / reconcile(23:30) 调度隔离与冲突拦截');
}

async function testP003RedemptionQualitySplit() {
  const redRepo = require('../repositories/convertibleBondRedemptionSyncRepository');
  const pool = require('../db/connection').pool;
  const origQuery = pool.query;
  try {
    let sqlSeen = '';
    pool.query = async (sql) => {
      sqlSeen = String(sql);
      return {
        rows: [{
          unmatched: 0,
          document_failures: 0,
          covered_document_failures: 1,
          historical_document_failures: 1,
        }],
      };
    };
    const res = await redRepo.select_ops_data_quality_issues(['bond_redemption_events']);
    assert.strictEqual(res.rows[0].document_failures, 0);
    assert.strictEqual(res.rows[0].covered_document_failures, 1);
    assert.strictEqual(res.rows[0].historical_document_failures, 1);
    assert.ok(sqlSeen.includes('covered_by_issuer'), '质量查询必须区分被完整主公告覆盖的配套文件');
    assert.ok(sqlSeen.includes('Asia/Shanghai'), '历史问题判定必须使用上海时区而非 UTC');
  } finally {
    pool.query = origQuery;
  }
  console.log('  [pass] P0-03 强赎公告质量查询分离主公告覆盖与历史缺口');
}

async function testP004DatasetAlertFreshnessGuard() {
  const { verifyAlertScope } = require('../services/jobAlertMailer');
  const alertRepo = require('../repositories/jobAlertMailerRepository');
  const pool = require('../db/connection').pool;

  // 故障发生在 2026-12-30 03:10 BJT（UTC 2026-12-29T19:10:00Z）
  const faultTime = new Date('2026-12-29T19:10:00.000Z');
  // 昨天 17:33 BJT（UTC 2026-12-29T09:33:00Z）的成功分区——早于故障！
  const stalePublishTime = new Date('2026-12-29T09:33:00.000Z');
  // 今天 04:00 BJT（UTC 2026-12-29T20:00:00Z）的新成功分区——晚于故障！
  const freshPublishTime = new Date('2026-12-29T20:00:00.000Z');

  const alert = {
    alert_id: 1,
    alert_type: 'data_quality',
    scope_type: 'dataset',
    scope_key: 'bond_redemption_events:CN:2026-12-30',
    last_seen_at: faultTime,
    last_seen_at_version: faultTime.toISOString(),
  };

  // 1) 早于故障的旧分区（即便 status='published', quality_status='passed'）绝不能判为恢复
  const oldVerdict = await verifyAlertScope(alert, async () => ({
    rows: [{
      dataset_code: 'bond_redemption_events',
      scope_key: 'CN',
      partition_key: '2026-12-30',
      status: 'published',
      is_stale: false,
      diagnostics: { quality_status: 'passed' },
      published_at: stalePublishTime,
      updated_at: new Date('2026-12-29T19:11:00.000Z'), // updated_at 即使被触碰也无效！
    }],
  }));
  assert.strictEqual(oldVerdict.recovered, false, '早于故障的旧分区不得把新告警误判为已恢复');
  assert.strictEqual(oldVerdict.reason, 'dataset_publish_not_newer_than_alert');

  // 2) 缺 published_at 也绝不能判为恢复
  const missingPubVerdict = await verifyAlertScope(alert, async () => ({
    rows: [{
      dataset_code: 'bond_redemption_events',
      scope_key: 'CN',
      partition_key: '2026-12-30',
      status: 'published',
      is_stale: false,
      diagnostics: { quality_status: 'passed' },
      published_at: null,
    }],
  }));
  assert.strictEqual(missingPubVerdict.recovered, false);

  // 3) 晚于故障的新成功发布分区才能判为恢复
  const newVerdict = await verifyAlertScope(alert, async () => ({
    rows: [{
      dataset_code: 'bond_redemption_events',
      scope_key: 'CN',
      partition_key: '2026-12-30',
      status: 'published',
      is_stale: false,
      diagnostics: { quality_status: 'passed' },
      published_at: freshPublishTime,
    }],
  }));
  assert.strictEqual(newVerdict.recovered, true, '晚于故障的新发布成功分区应判为已恢复');

  // 4) 原子关闭 SQL 必须携带 dataset 守卫参数（且兼容旧 4 参数调用补齐 null）
  const origPoolQuery = pool.query;
  try {
    let seenSql = '';
    let seenParams = null;
    pool.query = async (sql, params) => {
      seenSql = String(sql);
      seenParams = params;
      return { rows: [] };
    };
    await alertRepo.resolve_alert_with_evidence([1, faultTime.toISOString(), null, false]);
    assert.strictEqual(seenParams.length, 8, '4 参数旧调用应安全补齐为 8 参数且默认 null（dataset 失败关闭）');
    assert.deepStrictEqual(seenParams.slice(4), [null, null, null, null]);
    assert.ok(seenSql.includes('dp.published_at > a.last_seen_at'), '原子关闭 SQL 必须复核 published_at > last_seen_at');
  } finally {
    pool.query = origPoolQuery;
  }
  console.log('  [pass] P0-04 数据集告警恢复新鲜度校验与原子关闭守卫');
}

async function testP105CoreQuoteRefreshStatusAndAutoMark() {
  const quoteSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'core-quote.js'), 'utf8');
  const perfCalls = [];
  const toastMessages = [];
  const localValues = new Map();
  let failLoadHoldings = false;
  let returnQuotes = { '600000': { code: '600000', name: '浦发银行', price: 10.2, change: 1.5, quote_time: '2026-12-30 15:00:00' } };
  let recordNavImpl = async () => ({ ok: true });

  const dom = new JSDOM('<!doctype html><body><div id="toast"></div></body>');
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Intl,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    document: dom.window.document,
    performance: { now: () => 100 },
    window: {
      holdingsQuoteApi: {
        quotes: async () => ({ ok: true, payload: returnQuotes }),
      },
      SiteTelemetry: {
        trackPerf: (flow, timings, opts) => { perfCalls.push({ flow, timings, opts }); },
      },
    },
    localStorage: {
      getItem: k => (localValues.has(k) ? localValues.get(k) : null),
      setItem: (k, v) => { localValues.set(k, String(v)); },
    },
    currentAccount: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
    username: 'tester',
    accountIdentity: 'u1',
    priceChangeMap: {},
    data: { positions: [{ code: '600000', name: '浦发银行', market: 'CN', shares: 100, price: 10.0 }], valuation: { complete: true } },
    marketStateSnapshot: {
      businessDate: '2026-12-30',
      markets: { CN: { businessDate: '2026-12-30', status: 'open', isTradingNow: false, isAfterMarketClose: true } },
    },
    todayCN: () => '2026-12-30',
    isCnHoliday: () => false,
    quoteDateCN: v => String(v || '').slice(0, 10),
    holdingMarketStates: () => sandbox.marketStateSnapshot.markets,
    marketForPosition: () => 'CN',
    recognizeCode: () => ({ type: 'stock', subtype: 'A股' }),
    isHoldingsRefreshScopeSameAccount: () => true,
    isHoldingsRefreshScopeCurrent: () => true,
    captureHoldingsRefreshScope: () => ({ account: TOXIC_FIXTURES.HEX64_ACCOUNT_ID, owner: 'tester|u1' }),
    refreshMarketStateSnapshot: async () => sandbox.marketStateSnapshot,
    fetchQuotesBatch: async () => returnQuotes,
    fetchHKRate: async () => ({ rate: 0.92, confirmed: true, rateDate: '2026-12-30' }),
    loadHoldingsData: async () => {
      if (failLoadHoldings) throw new Error('network down');
      sandbox.data = { ...sandbox.data, valuation: { complete: true }, totalAsset: 1020 };
    },
    renderAll: () => {},
    recordNav: () => recordNavImpl(),
  };
  sandbox.window.data = sandbox.data;
  vm.createContext(sandbox);
  vm.runInContext(quoteSrc, sandbox, { filename: 'core-quote.js' });
  const origShowToast = sandbox.showToast;
  sandbox.showToast = (m) => { toastMessages.push(m); if (typeof origShowToast === 'function') origShowToast(m); };

  // 1) 正常刷新完成：doRefresh 必须返回 ok: true 且 telemetry outcome === 'ok'（修复前为 undefined → 'error'）
  const okRes = await sandbox.doRefresh(['CN']);
  assert.strictEqual(okRes && okRes.ok, true, '正常刷新必须返回 ok: true');
  assert.strictEqual(okRes.status, 'ok');
  assert.strictEqual(okRes.navSaved, true);
  assert.strictEqual(perfCalls[perfCalls.length - 1].opts.outcome, 'ok', '正常刷新监测不得误报 error');

  // 2) recordNav 抛错时，行情刷新结果与净值保存必须独立判断
  recordNavImpl = async () => { throw new Error('nav db busy'); };
  const navFailRes = await sandbox.doRefresh(['CN']);
  assert.strictEqual(navFailRes.ok, true, '净值保存失败不得把已完成的行情刷新误标失败');
  assert.strictEqual(navFailRes.navSaved, false);
  assert.ok(String(navFailRes.navError || '').includes('nav db busy'));

  // 3) 收盘后自动刷新失败时，严禁提前标记“今日已刷新”
  failLoadHoldings = true;
  localValues.clear();
  sandbox.data._autoQuoteRefreshDates = {};
  const autoFail = await sandbox.doAutoRefresh();
  assert.strictEqual(autoFail.ok, false);
  assert.strictEqual(localValues.get(`_autoQuoteRefresh_${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}_CN`), undefined,
    '失败的收盘后刷新不得提前记为今日已刷新');
  assert.strictEqual(perfCalls[perfCalls.length - 1].opts.outcome, 'error');

  // 4) 恢复正常后收盘后自动刷新成功并标记“今日已刷新”
  failLoadHoldings = false;
  recordNavImpl = async () => ({ ok: true });
  const autoOk = await sandbox.doAutoRefresh();
  assert.strictEqual(autoOk.ok, true);
  assert.strictEqual(localValues.get(`_autoQuoteRefresh_${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}_CN`), '2026-12-30');
  console.log('  [pass] P1-05 core-quote refreshAllPrices/doRefresh/doAutoRefresh 状态与监测闭环');
}

async function test332SecurityHubRemainSizeUnit() {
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
      instrument_id: 1001,
      canonical_code: '603466.SH',
      name: '风语筑',
      asset_class: 'stock',
      market: 'CN',
      currency_code: 'CNY',
      status: 'active',
      company_id: 2001,
    });
    hubRepo.listCompanySecurities = async () => [
      { instrument_id: 1001, canonical_code: '603466.SH', name: '风语筑', asset_class: 'stock', market: 'CN', currency_code: 'CNY', status: 'active' },
      { instrument_id: 3001, canonical_code: '113643.SH', bond_short_name: '风语转债', name: '风语转债', asset_class: 'convertible_bond', market: 'CN', currency_code: 'CNY', status: 'active' },
    ];
    hubRepo.readLatestFxRate = async () => null;
    hubRepo.listRelatedBondDetails = async () => [{
      instrument_id: 3001,
      bond_code: '113643.SH',
      security_code: '113643',
      bond_name: '风语转债',
      status: 'active',
      delisted: false,
      price: 120.5,
      conversion_premium_pct: 12.34,
      double_low: 132.84,
      remain_size: '390216537.60', // 数据库原值（元）
      maturity_date: '2028-03-24',
      rating: 'AA-',
      call_status: 'announced',
    }];
    hubRepo.readLatestPublishedSafetyRatings = async () => [{ bond_code: '113643', safety: '安全' }];
    hubRepo.listRelatedArbitrageCases = async () => [];
    hubRepo.listStockSelectionStatus = async () => [];
    knowledgeRepo.listPublishedArticlesForEntities = async () => [];

    const ctx = await hubService.getSecurityHubContext('603466.SH', null);
    assert.ok(ctx && ctx.relatedBonds && ctx.relatedBonds.length === 1);
    const remainYi = ctx.relatedBonds[0].remain_size;
    assert.ok(Math.abs(remainYi - 3.902165376) < 1e-6, `风语转债 remain_size 应由元换算为亿元，实际=${remainYi}`);

    // 零值与空值边界
    hubRepo.listRelatedBondDetails = async () => [
      { instrument_id: 3002, bond_code: '110001.SH', security_code: '110001', bond_name: '零规模', remain_size: 0 },
      { instrument_id: 3003, bond_code: '110002.SH', security_code: '110002', bond_name: '空规模', remain_size: null },
    ];
    const edgeCtx = await hubService.getSecurityHubContext('603466.SH', null);
    assert.strictEqual(edgeCtx.relatedBonds[0].remain_size, 0);
    assert.strictEqual(edgeCtx.relatedBonds[1].remain_size, null);

    // 挂载真实前端 security-hub.js 渲染断言：页面显示“3.90亿”，严禁显示“390216537.60亿”
    const dom = new JSDOM('<!doctype html><body><div id="security-hub-bar"></div><div id="stock-hub-arbitrage"></div><div id="stock-hub-bonds"></div><div id="stock-hub-articles"></div></body>', { runScripts: 'outside-only' });
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'security-hub.js'), 'utf8');
    dom.window.eval(src);
    dom.window.securityHubRenderContext(ctx);
    const html = dom.window.document.getElementById('stock-hub-bonds').innerHTML;
    assert.ok(html.includes('3.90亿'), `关联转债表应显示 3.90亿，实际=${html}`);
    assert.ok(!html.includes('390216537'), '严禁把元数值直接拼“亿”展示');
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
  console.log('  [pass] #332 securityHubService → security-hub.js 剩余规模元→亿元单位契约');
}

(async () => {
  console.log('Running 0.9.7.4 stability regression tests...');
  await testP001NavSnapshotScheduleIsolation();
  await testP003RedemptionQualitySplit();
  await testP004DatasetAlertFreshnessGuard();
  await testP105CoreQuoteRefreshStatusAndAutoMark();
  await test332SecurityHubRemainSizeUnit();
  console.log('ALL 0.9.7.4 stability regression tests passed!');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

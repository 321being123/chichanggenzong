'use strict';

/**
 * 第二轮独立验收整改专项回归测试（F-01 真库自愈 / #330 理杏仁正式接入 / F-04 分市场部分失败 / F-02 预热回读 & CN 修订号真库）
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { pool } = require('../db/connection');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

async function testF01RealPgAutoRepairAndProtection() {
  const slotsRepo = require('../repositories/jobScheduleSlotsRepository');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const bizDate = '2026-12-30';
    const t1830 = new Date('2026-12-30T10:30:00.000Z'); // 18:30 BJT
    const t2330 = new Date('2026-12-30T15:30:00.000Z'); // 23:30 BJT

    // 先清理同日 nav_snapshot 槽位（事务内，结束 ROLLBACK）
    await client.query(`DELETE FROM ops.job_schedule_slots WHERE job_code='nav_snapshot' AND scheduled_for = ANY($1::timestamptz[])`, [[t1830, t2330]]);

    // 1) 造出 0.9.7.3 线上真实误覆盖现场：18:30 被写成 mode='reconcile' 且未执行、无重试、无人工接管
    await client.query(
      `INSERT INTO ops.job_schedule_slots(job_code, scheduled_for, business_date, status, trigger_type, next_attempt_at, request_payload, attempt_count, fail_count)
       VALUES ('nav_snapshot', $1, $2::date, 'pending', 'scheduled', $1, '{"mode":"reconcile","freshnessGate":false}'::jsonb, 0, 0)`,
      [t1830, bizDate],
    );

    // 首次同步：18:30 必须受控自愈回 core 并留审计记录；23:30 生成 reconcile
    const core1 = await slotsRepo.insert_ops_job_schedule_slots(['nav_snapshot', t1830, bizDate, 'scheduled', JSON.stringify({ mode: 'core', freshnessGate: false })], client);
    const rec1 = await slotsRepo.insert_ops_job_schedule_slots(['nav_snapshot', t2330, bizDate, 'scheduled', JSON.stringify({ mode: 'reconcile', freshnessGate: false })], client);
    assert.strictEqual(core1.rows[0].mode_conflict, false, '未执行的误覆盖槽位必须自动自愈回 core');
    assert.strictEqual(core1.rows[0].request_payload.mode, 'core');
    assert.strictEqual(core1.rows[0].result_summary.repairedModeConflict.fromMode, 'reconcile');
    assert.strictEqual(core1.rows[0].result_summary.repairedModeConflict.toMode, 'core');
    assert.strictEqual(rec1.rows[0].mode_conflict, false);
    assert.strictEqual(rec1.rows[0].request_payload.mode, 'reconcile');

    // 二次同步：幂等保持 1 条 core @ 18:30 + 1 条 reconcile @ 23:30
    const core2 = await slotsRepo.insert_ops_job_schedule_slots(['nav_snapshot', t1830, bizDate, 'scheduled', JSON.stringify({ mode: 'core', freshnessGate: false })], client);
    const rec2 = await slotsRepo.insert_ops_job_schedule_slots(['nav_snapshot', t2330, bizDate, 'scheduled', JSON.stringify({ mode: 'reconcile', freshnessGate: false })], client);
    assert.strictEqual(core2.rows[0].mode_conflict, false);
    assert.strictEqual(rec2.rows[0].mode_conflict, false);
    const allRows = (await client.query(`SELECT scheduled_for, request_payload->>'mode' AS mode FROM ops.job_schedule_slots WHERE job_code='nav_snapshot' AND scheduled_for = ANY($1::timestamptz[]) ORDER BY scheduled_for`, [[t1830, t2330]])).rows;
    assert.deepStrictEqual(allRows.map(r => r.mode), ['core', 'reconcile'], '连续同步两次后必须保持一条 core 与一条 reconcile');

    // 2) 负向保护：manual_retry 或已执行（attempt_count=1 / status=succeeded）槽位绝不得被自动改写
    await client.query(`DELETE FROM ops.job_schedule_slots WHERE job_code='nav_snapshot' AND scheduled_for = $1`, [t1830]);
    await client.query(
      `INSERT INTO ops.job_schedule_slots(job_code, scheduled_for, business_date, status, trigger_type, next_attempt_at, request_payload, attempt_count, fail_count)
       VALUES ('nav_snapshot', $1, $2::date, 'pending', 'manual_retry', $1, '{"mode":"reconcile","freshnessGate":false}'::jsonb, 0, 0)`,
      [t1830, bizDate],
    );
    const protectedRes = await slotsRepo.insert_ops_job_schedule_slots(['nav_snapshot', t1830, bizDate, 'scheduled', JSON.stringify({ mode: 'core', freshnessGate: false })], client);
    assert.strictEqual(protectedRes.rows[0].mode_conflict, true, 'manual_retry 冲突槽必须保持保护并标记 mode_conflict');
    assert.strictEqual(protectedRes.rows[0].request_payload.mode, 'reconcile', 'manual_retry 槽位 payload 绝不得被改写');

    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  console.log('  [pass] F-01 真库验证：未执行误覆盖槽受控自愈回 core、连续同步幂等、人工重试受保护');
}

async function test330PreferredControllerWiring() {
  const lixingerAdapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
  const announcementAdapter = require('../dataAccess/adapters/announcementSourceAdapter');
  const origLixinger = lixingerAdapter.resolveCnActualControllers;
  const origEastmoney = announcementAdapter.fetchActualController;
  const stockAnalysisPath = require.resolve('../services/stockAnalysis');
  delete require.cache[stockAnalysisPath];

  let lixingerImpl = async () => [];
  let eastmoneyImpl = async () => null;
  let eastmoneyCalls = 0;

  try {
    lixingerAdapter.resolveCnActualControllers = (...args) => lixingerImpl(...args);
    announcementAdapter.fetchActualController = (...args) => { eastmoneyCalls += 1; return eastmoneyImpl(...args); };
    const stockAnalysis = require('../services/stockAnalysis');

    // 样本 1：风语筑 603466.SH —— 理杏仁返回真实控制人（优先采纳，不浪费东方财富请求）
    lixingerImpl = async ({ codes }) => codes[0] === '603466.SH'
      ? [{ code: '603466.SH', name: '李晖', type: '自然人', source: '理杏仁官方', source_code: 'lixinger_official', hold_ratio: null }]
      : [];
    const fengyu = await stockAnalysis.fetchPreferredActualController('603466.SH', null);
    assert.strictEqual(fengyu.name, '李晖');
    assert.strictEqual(fengyu.source_code, 'lixinger_official');
    assert.strictEqual(eastmoneyCalls, 0, '理杏仁命中有效名称时不应再请求东方财富');

    // 样本 2：已有实际控制人股票 —— 两源均空时保留 prevController，严禁空值覆盖
    lixingerImpl = async () => [];
    eastmoneyImpl = async () => null;
    const prev = { name: '上海市国资委', type: '国资', source_code: 'eastmoney', hold_ratio: 42.1 };
    const kept = await stockAnalysis.fetchPreferredActualController('600000.SH', prev);
    assert.strictEqual(kept.name, '上海市国资委', '空结果不得覆盖已有正确实际控制人');
    assert.strictEqual(kept.hold_ratio, 42.1);

    // 样本 3：无实际控制人股票 —— 如实记录，不编造姓名
    lixingerImpl = async () => [{ code: '000001.SZ', name: '无实际控制人', type: '无实际控制人', source: '理杏仁官方', source_code: 'lixinger_official', hold_ratio: null }];
    const noneCtrl = await stockAnalysis.fetchPreferredActualController('000001.SZ', null);
    assert.strictEqual(noneCtrl.name, '无实际控制人');
    assert.strictEqual(noneCtrl.type, '无实际控制人');
    assert.strictEqual(noneCtrl.source_code, 'lixinger_official');
  } finally {
    lixingerAdapter.resolveCnActualControllers = origLixinger;
    announcementAdapter.fetchActualController = origEastmoney;
    delete require.cache[stockAnalysisPath];
  }
  console.log('  [pass] #330 fetchPreferredActualController 三类样本（风语筑命中/已有保留/无实控人）');
}

async function testF04PartialRefreshDoesNotMarkDone() {
  const quoteSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'shared', 'core-quote.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body><div id="toast"></div></body>');
  const localValues = new Map();
  let quotesPayload = {};
  const sandbox = {
    console, Date, Math, Number, String, Array, Object, Map, Set, JSON, Intl, Promise, Error,
    setTimeout, clearTimeout,
    document: dom.window.document,
    performance: { now: () => 50 },
    window: {
      holdingsQuoteApi: {
        quotes: async () => ({ ok: true, payload: quotesPayload }),
        hkRate: async () => ({ ok: true, payload: { rate: 0.92, confirmed: true, rateDate: '2026-12-30' } }),
      },
      SiteTelemetry: { trackPerf: () => {} },
    },
    localStorage: {
      getItem: k => (localValues.has(k) ? localValues.get(k) : null),
      setItem: (k, v) => { localValues.set(k, String(v)); },
    },
    currentAccount: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
    username: 'u1',
    accountIdentity: 'id1',
    priceChangeMap: {},
    data: { positions: [], valuation: { complete: true } },
    marketStateSnapshot: {
      businessDate: '2026-12-30',
      markets: {
        CN: { businessDate: '2026-12-30', status: 'open', isTradingNow: false, isAfterMarketClose: true },
        HK: { businessDate: '2026-12-30', status: 'open', isTradingNow: false, isAfterMarketClose: true },
      },
    },
    todayCN: () => '2026-12-30',
    isCnHoliday: () => false,
    quoteDateCN: v => String(v || '').slice(0, 10),
    holdingMarketStates: () => sandbox.marketStateSnapshot.markets,
    marketForPosition: pos => (pos.market || 'CN'),
    recognizeCode: () => ({ type: 'stock', subtype: 'A股' }),
    isHoldingsRefreshScopeSameAccount: () => true,
    isHoldingsRefreshScopeCurrent: () => true,
    captureHoldingsRefreshScope: () => ({ account: TOXIC_FIXTURES.HEX64_ACCOUNT_ID, owner: 'u1|id1' }),
    refreshMarketStateSnapshot: async () => sandbox.marketStateSnapshot,
    fetchHKRate: async () => ({ rate: 0.92, confirmed: true, rateDate: '2026-12-30' }),
    loadHoldingsData: async () => { sandbox.data = { ...sandbox.data, valuation: { complete: true } }; },
    renderAll: () => {},
    recordNav: async () => ({ ok: true }),
  };
  vm.createContext(sandbox);
  vm.runInContext(quoteSrc, sandbox, { filename: 'core-quote.js' });

  // 场景 1：同一市场 2 只 A 股，1 只成功 1 只失败 -> partial -> 严禁标记 CN 或未持有的 HK 当天完成
  sandbox.data.positions = [
    { code: '600000', name: '浦发银行', market: 'CN', shares: 100, price: 10 },
    { code: '600519', name: '贵州茅台', market: 'CN', shares: 100, price: 1500 },
  ];
  quotesPayload = { '600000': { code: '600000', name: '浦发银行', price: 10.2, change: 1.0, quote_time: '2026-12-30 15:00:00' } };
  const partialRes = await sandbox.doAutoRefresh();
  assert.strictEqual(partialRes.status, 'partial');
  assert.strictEqual(localValues.get(`_autoQuoteRefresh_${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}_CN`), undefined,
    'CN 部分行情失败时严禁标记 CN 当天已完成自动刷新');
  assert.strictEqual(localValues.get(`_autoQuoteRefresh_${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}_HK`), undefined,
    '账户无港股持仓时严禁被误标记 HK 当天已完成自动刷新');

  // 场景 2：跨市场隔离——CN 全成功、HK 失败 -> CN 记完成，HK 保留未完成继续重试
  sandbox.data.positions = [
    { code: '600000', name: '浦发银行', market: 'CN', shares: 100, price: 10 },
    { code: '00700', name: '腾讯控股', market: 'HK', shares: 100, price: 400 },
  ];
  quotesPayload = { '600000': { code: '600000', name: '浦发银行', price: 10.2, change: 1.0, quote_time: '2026-12-30 15:00:00' } };
  const crossRes = await sandbox.doAutoRefresh();
  assert.strictEqual(crossRes.status, 'partial');
  assert.strictEqual(localValues.get(`_autoQuoteRefresh_${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}_CN`), '2026-12-30',
    'CN 全成功应独立标记完成');
  assert.strictEqual(localValues.get(`_autoQuoteRefresh_${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}_HK`), undefined,
    'HK 失败不得被 CN 成功连带标记完成');
  console.log('  [pass] F-04 部分刷新失败不记完成、无持仓市场不误标 & A/H 分市场独立完成判定');
}

async function testF02PrewarmWatermarkAndCnRevisionPg() {
  // 1) 真库验证 stockProjectionRepository.upsertDailyBarsBatch 仅在实际变更时推进 CN 修订号（不误动 HK）
  const projRepo = require('../repositories/stockProjectionRepository');
  const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cnRow = (await client.query(`SELECT instrument_id FROM core.instruments WHERE market='CN' AND asset_class='stock' LIMIT 1`)).rows[0];
    const srcRow = (await client.query(`SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1`)).rows[0];
    if (cnRow && srcRow) {
      const readRev = async (key) => {
        const r = await client.query(`SELECT revision FROM ops.dataset_revisions WHERE dataset_key=$1`, [key]);
        return r.rows[0] ? Number(r.rows[0].revision) : 0;
      };
      const cnBefore = await readRev(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN);
      const hkBefore = await readRev(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK);
      const testDate = '2099-12-30';
      await projRepo.upsertDailyBarsBatch([{ instrumentId: cnRow.instrument_id, tradeDate: testDate, sourceId: srcRow.source_id, close: 12.34, priceAdjust: 'none' }], client);
      const cnAfter1 = await readRev(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN);
      const hkAfter1 = await readRev(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK);
      assert.strictEqual(cnAfter1, cnBefore + 1, '新增/变更 A 股日线必须递增 STOCK_SELECTION_INPUTS_CN');
      assert.strictEqual(hkAfter1, hkBefore, 'A 股写入绝不得递增 HK 修订号');
      // 重复写相同值 -> rowCount = 0 -> 不得再次递增修订号
      await projRepo.upsertDailyBarsBatch([{ instrumentId: cnRow.instrument_id, tradeDate: testDate, sourceId: srcRow.source_id, close: 12.34, priceAdjust: 'none' }], client);
      const cnAfter2 = await readRev(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN);
      assert.strictEqual(cnAfter2, cnAfter1, '无实质变更的重复 A 股日线写入不得空增修订号');
    } else {
      console.log('  [skip-note] 测试库无 CN stock 样本，跳过真实 CN 行插入校验');
    }
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }

  // 2) 直接调用 prewarmRealtimeScreenOnce 验证：水位漂移时有界重试且严禁报告成功；稳定后回读确认命中；再次预热续期 TTL
  const svc = require('../services/stockSelectionService');
  // 反馈 F-01：本用例验证预热缓存与水位协议，数据完整性门控在此替身为「就绪」。
  const readinessSvc = require('../services/stockSelectionReadiness');
  const origAssessPeriodReadiness = readinessSvc.assessPeriodReadiness;
  readinessSvc.assessPeriodReadiness = async () => ({ ready: true, readinessStatus: 'ready', missingDatasets: [], missingDomains: [], evidence: {} });
  const { readScreenCache, clearUnifiedScreenCache } = require('../application/stockSelection/realtimeCache');
  const repo = require('../repositories/stockSelectionRepository');
  const saved = {
    loadSelectionPartitionWatermark: repo.loadSelectionPartitionWatermark,
    loadLatestMarketValuation: repo.loadLatestMarketValuation,
    findStrategyId: repo.findStrategyId,
    latestPublishedRun: repo.latestPublishedRun,
    loadMarketValuation: repo.loadMarketValuation,
    loadUniverseRoster: repo.loadUniverseRoster,
    loadUniverse: repo.loadUniverse,
    findUniverseArtifact: repo.findUniverseArtifact,
  };
  let wmMode = 'drift';
  let wmSeq = 0;
  try {
    repo.loadSelectionPartitionWatermark = async () => (wmMode === 'drift' ? `wm-drift-${++wmSeq}` : 'wm-stable-1');
    repo.loadLatestMarketValuation = async () => ({ tradeDate: '2026-12-29', pb: 1.5, pe: 12, sourceCode: 'mock' });
    repo.findStrategyId = async () => 1;
    repo.latestPublishedRun = async () => null;
    repo.loadMarketValuation = async () => ({ tradeDate: '2026-12-29', pb: 1.5, pe: 12, sourceCode: 'mock' });
    repo.loadUniverseRoster = async () => [];
    repo.loadUniverse = async () => [];
    repo.findUniverseArtifact = async () => null;

    // 2a) 计算期间水位变化：重试 2 次后返回 watermark_changed，cacheHitConfirmed=false，缓存仍为空
    clearUnifiedScreenCache();
    wmMode = 'drift';
    const driftSummary = await svc.prewarmRealtimeScreenOnce({ force: true, strategyCode: 'graham_net_net_v1', maxAttempts: 2 });
    assert.strictEqual(driftSummary.skipped, false);
    assert.strictEqual(driftSummary.results.length, 2, 'CN 与 HK 两个市场都必须有明确结果');
    for (const r of driftSummary.results) {
      assert.strictEqual(r.status, 'watermark_changed', `${r.market} 水位漂移绝不得报 warmed`);
      assert.strictEqual(r.attempts, 2, `${r.market} 应按 maxAttempts 执行有界重试`);
      assert.strictEqual(r.cacheHitConfirmed, false, `${r.market} 未写入缓存不得确认命中`);
    }
    assert.strictEqual(readScreenCache('CN:graham_net_net_v1:2026-12-29:wm-drift-1', 'CN'), null);
    assert.strictEqual(readScreenCache('HK:graham_net_net_v1:2026-12-29:wm-drift-1', 'HK'), null);

    // 2b) 水位稳定：写入后回读确认缓存命中，返回 warmed / cacheHitConfirmed=true
    clearUnifiedScreenCache();
    wmMode = 'stable';
    const okSummary = await svc.prewarmRealtimeScreenOnce({ force: true, strategyCode: 'graham_net_net_v1', maxAttempts: 2 });
    assert.strictEqual(okSummary.skipped, false);
    assert.strictEqual(okSummary.results.length, 2);
    for (const r of okSummary.results) {
      assert.strictEqual(r.status, 'warmed', `${r.market} 稳定水位应返回 warmed`);
      assert.strictEqual(r.attempts, 1);
      assert.strictEqual(r.cacheHitConfirmed, true, `${r.market} 必须经 readScreenCache 确认命中`);
      assert.ok(readScreenCache(`${r.market}:graham_net_net_v1:2026-12-29:wm-stable-1`, r.market), `${r.market} 真实缓存必须可读取`);
    }

    // 2c) 二次预热命中缓存：返回 refreshed_ttl 且 cacheHitConfirmed=true
    const ttlSummary = await svc.prewarmRealtimeScreenOnce({ force: true, strategyCode: 'graham_net_net_v1', maxAttempts: 2 });
    for (const r of ttlSummary.results) {
      assert.strictEqual(r.status, 'refreshed_ttl');
      assert.strictEqual(r.cacheHitConfirmed, true);
    }
  } finally {
    readinessSvc.assessPeriodReadiness = origAssessPeriodReadiness;
    Object.assign(repo, saved);
    clearUnifiedScreenCache();
  }
  console.log('  [pass] F-02 CN 修订号真库精确递增/无变更不空增 & prewarmRealtimeScreenOnce 水位漂移/回读确认/续期');
}

(async () => {
  console.log('Running Round-2 acceptance fixes regression tests...');
  await testF01RealPgAutoRepairAndProtection();
  await test330PreferredControllerWiring();
  await testF04PartialRefreshDoesNotMarkDone();
  await testF02PrewarmWatermarkAndCnRevisionPg();
  console.log('ALL Round-2 acceptance fixes regression tests passed!');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

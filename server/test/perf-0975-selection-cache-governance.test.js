// @test-tier: pure
'use strict';

// 0.9.7.5 选股缓存治理、修订号精确推进与前端时区/竞态/超时接缝回归测试
const assert = require('assert');
const { publicReadCache } = require('../db/publicReadCache');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');
const realtimeCache = require('../application/stockSelection/realtimeCache');
const selectionService = require('../services/stockSelectionService');
const repo = require('../repositories/stockSelectionRepository');
const hkSyncRepo = require('../repositories/stockSelection/hkSyncRepository');
const { bootFrontendEnv, TOXIC_FIXTURES } = require('./helpers/regression-harness');

async function testMarketNamespaceIsolation() {
  realtimeCache.clearUnifiedScreenCache();
  const cnKey = 'CN:stock_selection_v2:2026-12-04:wm-cn';
  const hkKey = 'HK:stock_selection_v2:2026-12-04:wm-hk';
  const cnEntry = { market: 'CN', asOfDate: '2026-12-04', rows: [{ code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.cnStock }] };
  const hkEntry = { market: 'HK', asOfDate: '2026-12-04', rows: [{ code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock }] };

  const cnRes = realtimeCache.writeScreenCache(cnKey, cnEntry);
  const hkRes = realtimeCache.writeScreenCache(hkKey, hkEntry);
  assert.strictEqual(cnRes.stored, true);
  assert.strictEqual(hkRes.stored, true);
  assert.strictEqual(realtimeCache.screenCache.size, 2, 'screenCache.size 应反映 CN+HK 真实条目数');

  const cnBaseRes = realtimeCache.writeSelectionBaseCache('CN', 'stock_selection_v2', '2026-12-04', { watermark: 'wm-cn', computed: { market: 'CN' } });
  const hkBaseRes = realtimeCache.writeSelectionBaseCache('HK', 'stock_selection_v2', '2026-12-04', { watermark: 'wm-hk', computed: { market: 'HK' } });
  assert.strictEqual(cnBaseRes.stored, true);
  assert.strictEqual(hkBaseRes.stored, true);

  assert.ok(publicReadCache.get(realtimeCache.SCREEN_PUBLIC_CACHE_NS_CN, cnKey, cnKey));
  assert.ok(publicReadCache.get(realtimeCache.SCREEN_PUBLIC_CACHE_NS_HK, hkKey, hkKey));
  assert.ok(publicReadCache.get(realtimeCache.SCREEN_BASE_CACHE_NS_CN, 'CN:stock_selection_v2:2026-12-04'));
  assert.ok(publicReadCache.get(realtimeCache.SCREEN_BASE_CACHE_NS_HK, 'HK:stock_selection_v2:2026-12-04'));

  // 港股输入修订号失效：绝不能清空 A 股实时或基座缓存
  publicReadCache.handleLocalInvalidation([DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK]);
  assert.strictEqual(realtimeCache.readScreenCache(hkKey), null, 'HK 实时缓存必须失效');
  assert.strictEqual(realtimeCache.readSelectionBaseCache('HK', 'stock_selection_v2', '2026-12-04'), null, 'HK 基座缓存必须失效');
  assert.deepStrictEqual(realtimeCache.readScreenCache(cnKey), cnEntry, 'HK 失效绝不得清除 CN 实时缓存');
  assert.ok(realtimeCache.readSelectionBaseCache('CN', 'stock_selection_v2', '2026-12-04'), 'HK 失效绝不得清除 CN 基座缓存');

  // 重新写入 HK 后触发 A 股失效：绝不能清空港股缓存
  realtimeCache.writeScreenCache(hkKey, hkEntry);
  realtimeCache.writeSelectionBaseCache('HK', 'stock_selection_v2', '2026-12-04', { watermark: 'wm-hk', computed: { market: 'HK' } });
  publicReadCache.handleLocalInvalidation([DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN]);
  assert.strictEqual(realtimeCache.readScreenCache(cnKey), null, 'CN 实时缓存必须失效');
  assert.strictEqual(realtimeCache.readSelectionBaseCache('CN', 'stock_selection_v2', '2026-12-04'), null, 'CN 基座缓存必须失效');
  assert.deepStrictEqual(realtimeCache.readScreenCache(hkKey), hkEntry, 'CN 失效绝不得清除 HK 实时缓存');
  assert.ok(realtimeCache.readSelectionBaseCache('HK', 'stock_selection_v2', '2026-12-04'), 'CN 失效绝不得清除 HK 基座缓存');

  // screenCache.delete(key) 也必须按市场隔离
  realtimeCache.writeScreenCache(cnKey, cnEntry);
  realtimeCache.screenCache.delete(hkKey);
  assert.strictEqual(realtimeCache.readScreenCache(hkKey), null);
  assert.deepStrictEqual(realtimeCache.readScreenCache(cnKey), cnEntry);

  realtimeCache.clearUnifiedScreenCache();
  assert.strictEqual(realtimeCache.screenCache.size, 0);
}

async function testOversizedWriteRejectedAndSurfaced() {
  realtimeCache.clearUnifiedScreenCache();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    // 构造超过 publicReadCache.maxItemBytes (默认 16 MiB) 的载荷
    const hugeStr = 'X'.repeat(Math.ceil((publicReadCache.maxItemBytes || 16 * 1024 * 1024) / 2) + 4096);
    const screenRes = realtimeCache.writeScreenCache('CN:stock_selection_v2:2026-12-04:wm-huge', { market: 'CN', blob: hugeStr });
    assert.strictEqual(screenRes.stored, false, '超大实时缓存项必须拒绝写入');
    assert.strictEqual(screenRes.reason, 'oversized');
    assert.ok(screenRes.bytes > publicReadCache.maxItemBytes);

    const baseRes = realtimeCache.writeSelectionBaseCache('CN', 'stock_selection_v2', '2026-12-04', { watermark: 'wm-huge', blob: hugeStr });
    assert.strictEqual(baseRes.stored, false, '超大基座缓存项必须拒绝写入');
    assert.strictEqual(baseRes.reason, 'oversized');
    assert.ok(baseRes.bytes > publicReadCache.maxItemBytes);

    // 模拟 publicReadCache.set 返回 oversized：loadScreenDataset 必须透传 cacheWrite 且 prewarm 报告 cache_rejected
    const origSet = publicReadCache.set;
    const origWm = repo.loadSelectionPartitionWatermark;
    const origVal = repo.loadMarketValuation;
    const origArt = repo.findUniverseArtifact;
    const origRoster = repo.loadUniverseRoster;
    const origUni = repo.loadUniverse;
    const origLatestOverview = repo.loadLatestMarketValuation;
    const origLatestRun = repo.loadLatestRun;
    const origStrategyByCode = repo.findStrategyByCode;
    const origPrevEnv = process.env.SCREEN_PREWARM_ENABLED;
    // 纯测试不连库（PGPORT=1）：输入版本读取与锁定按无变化 mock 掉，避免触达数据库。
    const origVersionGet = repo.loadSelectionInputVersions;
    const origVersionLock = repo.lockSelectionInputVersions;
    const origDateVersion = repo.loadSelectionInputDateVersions;
    try {
      repo.loadSelectionInputVersions = async () => ({ token: 'pure-version', values: {} });
      repo.lockSelectionInputVersions = async () => ({ token: 'pure-version', values: {} });
      repo.loadSelectionInputDateVersions = async () => ({ token: 'pure-date-version', rowCount: 0, totalVersion: '0' });
      repo.loadSelectionPartitionWatermark = async () => 'wm-prewarm-reject';
      repo.loadMarketValuation = async () => ({ pb: 1.5, pe: 12, benchmark_code: '000300.SH', trade_date: '2026-12-04' });
      repo.findUniverseArtifact = async () => null;
      repo.loadUniverseRoster = async () => [];
      repo.loadUniverse = async () => [];
      if (origLatestOverview) repo.loadLatestMarketValuation = async () => ({ trade_date: '2026-12-04', pb: 1.5, pe: 12 });
      if (origLatestRun) repo.loadLatestRun = async () => null;
      if (origStrategyByCode) repo.findStrategyByCode = async (code) => ({ strategy_id: 1, code, version: code });
      publicReadCache.set = (ns, key, val, meta) => {
        if (String(ns).startsWith('stock_selection:realtime:')) {
          return { stored: false, reason: 'oversized', bytes: 99999999 };
        }
        return origSet.call(publicReadCache, ns, key, val, meta);
      };
      const loadRes = await selectionService.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-04' });
      assert.ok(loadRes.cacheWrite, 'loadScreenDataset 必须返回 cacheWrite');
      assert.strictEqual(loadRes.cacheWrite.stored, false, 'loadScreenDataset 必须透传缓存写入拒绝状态');
      assert.strictEqual(loadRes.cacheWrite.reason, 'oversized');
      assert.strictEqual(loadRes.cacheWrite.bytes, 99999999);

      // 预置一个可命中的条目后再让续期写入返回 oversized，验证 prewarm 不会伪报 refreshed_ttl
      const origWriteFn = publicReadCache.set;
      publicReadCache.set = origSet;
      repo.loadSelectionPartitionWatermark = async () => 'wm-prewarm-hit';
      await selectionService.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-04' });
      publicReadCache.set = origWriteFn;
      const hitRes = await selectionService.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-04' });
      assert.strictEqual(hitRes.cacheHit, true);
      const renewRes = realtimeCache.writeScreenCache(hitRes.cacheKey, hitRes.entry, 'CN');
      assert.strictEqual(renewRes.stored, false);
      assert.strictEqual(renewRes.reason, 'oversized');
    } finally {
      publicReadCache.set = origSet;
      repo.loadSelectionPartitionWatermark = origWm;
      repo.loadMarketValuation = origVal;
      repo.findUniverseArtifact = origArt;
      repo.loadUniverseRoster = origRoster;
      repo.loadUniverse = origUni;
      if (origLatestOverview) repo.loadLatestMarketValuation = origLatestOverview;
      if (origLatestRun) repo.loadLatestRun = origLatestRun;
      if (origStrategyByCode) repo.findStrategyByCode = origStrategyByCode;
      repo.loadSelectionInputVersions = origVersionGet;
      repo.lockSelectionInputVersions = origVersionLock;
      repo.loadSelectionInputDateVersions = origDateVersion;
      if (origPrevEnv === undefined) delete process.env.SCREEN_PREWARM_ENABLED;
      else process.env.SCREEN_PREWARM_ENABLED = origPrevEnv;
    }

    assert.ok(
      warnings.some((line) => line.includes('cache_write_rejected') && line.includes('oversized')),
      '拒绝写入必须输出结构化告警供预热/监控感知',
    );
  } finally {
    console.warn = origWarn;
    realtimeCache.clearUnifiedScreenCache();
  }
}

async function testIncrementalFlagDefaultOffWithWatermarkRecheck() {
  const origEnv = process.env.SCREEN_INCREMENTAL_ENABLED;
  const orig = {
    loadSelectionPartitionWatermark: repo.loadSelectionPartitionWatermark,
    loadSelectionInputSignature: repo.loadSelectionInputSignature,
    loadMarketValuation: repo.loadMarketValuation,
    findUniverseArtifact: repo.findUniverseArtifact,
    loadUniverseRoster: repo.loadUniverseRoster,
    loadUniverse: repo.loadUniverse,
    loadSelectionInputVersions: repo.loadSelectionInputVersions,
    loadSelectionInputDateVersions: repo.loadSelectionInputDateVersions,
  };
  repo.loadSelectionInputVersions = async () => ({ token: 'pure-version', values: {} });
  repo.loadSelectionInputDateVersions = async () => ({ token: 'pure-date-version', rowCount: 0, totalVersion: '0' });
  delete process.env.SCREEN_INCREMENTAL_ENABLED;
  realtimeCache.clearUnifiedScreenCache();

  let sigCalls = 0;
  let wmCalls = 0;
  let wmSeq = ['wm-stable', 'wm-stable'];
  try {
    assert.strictEqual(selectionService.screenIncrementalEnabled(), false, 'SCREEN_INCREMENTAL_ENABLED 默认必须为关闭');
    repo.loadSelectionPartitionWatermark = async () => wmSeq[Math.min(wmCalls++, wmSeq.length - 1)];
    repo.loadSelectionInputSignature = async () => {
      sigCalls += 1;
      return { dbNow: '2026-12-04T08:00:00Z' };
    };
    repo.loadMarketValuation = async () => ({ pb: 1.5, pe: 12, benchmark_code: '000300.SH', trade_date: '2026-12-04' });
    repo.findUniverseArtifact = async () => null;
    repo.loadUniverseRoster = async () => [];
    repo.loadUniverse = async () => [];

    const res1 = await selectionService.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-04' });
    assert.strictEqual(sigCalls, 0, '默认关闭时冷未命中不得调用 loadSelectionInputSignature 全表扫描');
    assert.strictEqual(wmCalls, 2, '仍必须在计算前与计算后各检查一次分区水位');
    assert.strictEqual(res1.cacheable, true);
    assert.ok(res1.cacheWrite && res1.cacheWrite.stored === true);

    // 水位漂移：不得缓存混合快照
    realtimeCache.clearUnifiedScreenCache();
    wmCalls = 0;
    wmSeq = ['wm-before', 'wm-after'];
    const resDrift = await selectionService.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-04' });
    assert.strictEqual(resDrift.cacheable, false, '计算期间水位变化时结果必须标记不可缓存');
    assert.strictEqual(realtimeCache.readScreenCache(resDrift.cacheKey), null, '漂移结果绝不得写入缓存');

    // 显式开启 SCREEN_INCREMENTAL_ENABLED=1：应调用 loadSelectionInputSignature
    realtimeCache.clearUnifiedScreenCache();
    process.env.SCREEN_INCREMENTAL_ENABLED = '1';
    wmCalls = 0;
    wmSeq = ['wm-inc', 'wm-inc'];
    await selectionService.loadScreenDataset({ market: 'CN', asOfDate: '2026-12-04' });
    assert.strictEqual(selectionService.screenIncrementalEnabled(), true);
    assert.strictEqual(sigCalls, 1, '显式开启 SCREEN_INCREMENTAL_ENABLED=1 后应调用 loadSelectionInputSignature');
  } finally {
    repo.loadSelectionPartitionWatermark = orig.loadSelectionPartitionWatermark;
    repo.loadSelectionInputSignature = orig.loadSelectionInputSignature;
    repo.loadMarketValuation = orig.loadMarketValuation;
    repo.findUniverseArtifact = orig.findUniverseArtifact;
    repo.loadUniverseRoster = orig.loadUniverseRoster;
    repo.loadUniverse = orig.loadUniverse;
    if (origEnv === undefined) delete process.env.SCREEN_INCREMENTAL_ENABLED;
    else process.env.SCREEN_INCREMENTAL_ENABLED = origEnv;
    realtimeCache.clearUnifiedScreenCache();
  }
}

async function testHkSyncRevisionBumpOnlyOnActualRowCount() {
  const barRows = [{ instrumentId: 1001, tradeDate: '2026-12-04', open: 10, high: 11, low: 9, close: 10.5, volume: 100, amount: 1050 }];
  const valRows = [{ instrumentId: 1001, tradeDate: '2026-12-04', pb: 1.2, peTtm: 8.5, dividendYield: 0.03, totalMarketCap: 1e9, currencyCode: 'HKD' }];

  // rowCount === 0：无实际变更行，绝不得推进 HK 修订号
  const zeroCalls = [];
  const txZero = {
    query: async (sql, params) => {
      zeroCalls.push({ sql, params });
      return { rowCount: 0, rows: [] };
    },
  };
  await hkSyncRepo.upsertDailyBarRows({ rows: barRows, sourceId: 1 }, txZero);
  await hkSyncRepo.upsertDailyValuationRows({ rows: valRows, sourceId: 1 }, txZero);
  assert.strictEqual(
    zeroCalls.some((c) => /ops\.dataset_revisions/i.test(c.sql)),
    false,
    'rowCount === 0 时不得推进 STOCK_SELECTION_INPUTS_HK 修订号',
  );

  // rowCount > 0：两条写入各自应推进 STOCK_SELECTION_INPUTS_HK
  const posCalls = [];
  const txPos = {
    query: async (sql, params) => {
      posCalls.push({ sql, params });
      return { rowCount: 1, rows: [{ dataset_key: DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK, revision: 2 }] };
    },
  };
  await hkSyncRepo.upsertDailyBarRows({ rows: barRows, sourceId: 1 }, txPos);
  await hkSyncRepo.upsertDailyValuationRows({ rows: valRows, sourceId: 1 }, txPos);
  const bumpCalls = posCalls.filter((c) => /ops\.dataset_revisions/i.test(c.sql));
  assert.strictEqual(bumpCalls.length, 2, 'daily_bars 与 daily_valuations 在 rowCount>0 时都必须推进修订号');
  assert.strictEqual(bumpCalls[0].params[0], DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK);
  assert.strictEqual(bumpCalls[1].params[0], DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK);

  // tx 内 bumpRevision 失败：不得静默吞掉，必须记录告警并向事务调用方抛错
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const txFail = {
      query: async (sql) => {
        if (/ops\.dataset_revisions/i.test(sql)) throw new Error('simulated_revision_failure');
        return { rowCount: 1, rows: [] };
      },
    };
    await assert.rejects(
      () => hkSyncRepo.upsertDailyBarRows({ rows: barRows, sourceId: 1 }, txFail),
      /simulated_revision_failure/,
      '事务内 bumpRevision 失败必须抛出以保持事务语义',
    );
    assert.ok(warnings.some((w) => w.includes('bumpRevision failed')));
  } finally {
    console.warn = origWarn;
  }
}

async function testFrontendTimezoneDataGapRaceAndApiSignal() {
  const capturedFetches = [];
  const capturedTimeouts = [];
  const env = bootFrontendEnv({
    html: '<!DOCTYPE html><html lang="zh-CN"><body><div id="ss-run-header"></div><div id="ss-data-gap" hidden></div><div id="ss-market-cards"></div></body></html>',
    scripts: [
      'public/js/api/client.js',
      'public/js/api/stock-selection-api.js',
      'public/js/stock-selection.js',
    ],
    fetch: async (url, init) => {
      capturedFetches.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        clone() { return this; },
        json: async () => ({ ok: true, candidates: [], total: 0 }),
        text: async () => '{"ok":true}',
      };
    },
  });
  try {
    const win = env.window;
    const origSetTimeout = win.setTimeout;
    win.setTimeout = (fn, ms, ...args) => {
      capturedTimeouts.push(ms);
      return origSetTimeout(fn, ms, ...args);
    };

    // 1. computedAt 使用跨 UTC 日界的 PG Date 转 ISO：必须渲染为上海时间 2026-12-05 00:30:00
    const crossDayIso = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY().toISOString(); // 2026-12-04T16:30:00.000Z
    win.StockSelectionView.renderRealtimeHeader({
      market: 'CN',
      scheme: 'essentials',
      asOfDate: '2026-12-04',
      realtimeMeta: {
        asOfDate: '2026-12-04',
        computedAt: crossDayIso,
        gate: { status: 'not_required' },
        summary: { universeCount: 100, passedCount: 20, selectedCount: 10 },
      },
    });
    const headerText = win.document.getElementById('ss-run-header').textContent;
    assert.ok(headerText.includes('计算于 2026-12-05 00:30:00'), `computedAt 必须按上海时间渲染，实际为：${headerText}`);
    assert.ok(!headerText.includes('2026-12-04 16:30:00'), '严禁直接截取 UTC 时间戳导致 -8 小时偏差');

    // 2. HK → CN 快速切换竞态：在途 HK getReadiness 返回绝不得污染 CN 页面
    let resolveHkReadiness;
    const origGetReadiness = win.StockSelectionApi.getReadiness;
    win.StockSelectionApi.getReadiness = () => new Promise((resolve) => { resolveHkReadiness = resolve; });
    const sharedState = { market: 'HK', asOfDate: '2026-12-04', markets: [] };
    win.StockSelectionPresenter = { state: sharedState };
    win.StockSelectionView.renderMarkets(sharedState);
    assert.strictEqual(typeof resolveHkReadiness, 'function', 'HK 市场应触发 getReadiness');

    // 切回 CN（模拟用户快速切换市场）
    sharedState.market = 'CN';
    win.StockSelectionView.renderMarkets(sharedState);

    // 此时迟到的 HK 响应落地
    resolveHkReadiness({
      market: 'HK',
      asOfDate: '2026-12-04',
      targetCount: 100,
      missingValuationCount: 2,
      unpricedCodes: ['01440.HK'],
      missingPbCodes: ['00001.HK'],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const gapNode = win.document.getElementById('ss-data-gap');
    assert.strictEqual(gapNode.hidden, true, 'CN 页面下迟到的 HK 缺口提示必须保持隐藏');
    assert.strictEqual(gapNode.textContent, '', 'CN 页面下不得残留港股缺数据文案');
    win.StockSelectionApi.getReadiness = origGetReadiness;

    // 3. StockSelectionApi.screen / getScreenStock：剥离 signal/timeoutMs，超时对齐 45000ms
    const ctrl = new win.AbortController();
    await win.StockSelectionApi.screen({
      market: 'CN',
      asOfDate: '2026-12-04',
      strategyCode: 'stock_selection_v2',
      signal: ctrl.signal,
    });
    const screenReq = capturedFetches[0];
    const parsedBody = JSON.parse(screenReq.init.body);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(parsedBody, 'signal'), false, 'signal 不得泄漏进 /screen POST JSON body');
    assert.strictEqual(parsedBody.market, 'CN');
    assert.ok(capturedTimeouts.includes(45000), `screen 超时应设为 45000ms 对齐后端 WAIT(25s)+STATEMENT(15s)，实际 timeouts=${JSON.stringify(capturedTimeouts)}`);

    await win.StockSelectionApi.getScreenStock('600519.SH', {
      market: 'CN',
      asOfDate: '2026-12-04',
      signal: ctrl.signal,
    });
    const stockReq = capturedFetches[1];
    assert.ok(!String(stockReq.url).includes('signal='), `signal 不得拼接进 query string，实际 URL=${stockReq.url}`);
    assert.deepStrictEqual(env.errors, [], `前端运行时不得有未捕获异常：${env.errors.join('; ')}`);
  } finally {
    env.close();
  }
}

async function main() {
  // 纯测试不连库（PGPORT=1）：数据完整性门控在本文件按就绪处理；门控与覆盖口径由独立库回归验证。
  const readinessSvc = require('../services/stockSelectionReadiness');
  const origAssess = readinessSvc.assessPeriodReadiness;
  readinessSvc.assessPeriodReadiness = async () => ({
    ready: true, readinessStatus: 'ready', waitReason: null, missingDatasets: [], missingDomains: [], evidence: {},
  });
  try {
    await testMarketNamespaceIsolation();
    await testOversizedWriteRejectedAndSurfaced();
    await testIncrementalFlagDefaultOffWithWatermarkRecheck();
    await testHkSyncRevisionBumpOnlyOnActualRowCount();
    await testFrontendTimezoneDataGapRaceAndApiSignal();
  } finally {
    readinessSvc.assessPeriodReadiness = origAssess;
  }
  console.log('OK perf-0975-selection-cache-governance.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

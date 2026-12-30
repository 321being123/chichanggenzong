// @test-tier: pure
'use strict';

/**
 * T03 缓存一致性与真实容量测试（12 个业务场景）
 *
 * 直接调用真实 publicReadCache（createPublicReadCache / estimatePayloadBytes /
 * assertPublicNamespace / publishDatasetInvalidation），使用等体积构造样本
 * 验证生产规模选股容量、单飞合并、版本复核、跨市场失效与私有命名空间拦截。
 */

const assert = require('assert');
const {
  createPublicReadCache,
  publicReadCache,
  publishDatasetInvalidation,
  estimatePayloadBytes,
  assertPublicNamespace,
  DEFAULT_MAX_BYTES,
  HARD_CEILING_BYTES,
} = require('../db/publicReadCache');
const { createSuiteTracker } = require('./lib/businessCoverage');
const { createDeferred } = require('./helpers/regression-harness');

// 构造接近生产 5,200 只 A 股的等体积选股结果（含嵌套估值/财务摘要字段，避免用 4 只玩具数据或超薄平铺对象自嗨）
function buildRealisticSelectionPayload(stockCount = 5200) {
  const rows = new Array(stockCount);
  for (let i = 0; i < stockCount; i += 1) {
    rows[i] = {
      instrument_id: i + 1,
      code: String(600000 + i).padStart(6, '0') + '.SH',
      name: `样本证券${i}`,
      industry: '制造业',
      pb: 1.25 + (i % 100) * 0.03,
      pe_ttm: 12.5,
      dividend_yield: 0.0325,
      market_cap: 7197000000,
      pb_percentile: 0.22,
      selected: i < 20,
      reasons: ['估值达标', '流动性达标', '分红连续达标'],
      metrics: {
        roe: 0.145,
        debt_ratio: 0.38,
        cash_ratio: 1.42,
        pb_10y_min: 0.85,
        pb_10y_max: 4.12,
        pb_10y_median: 1.88,
        revenue_cagr_3y: 0.09,
        profit_cagr_3y: 0.11,
        div_years: 5,
        div_avg_3y: 0.031,
      },
      annualDividends: [
        { year: 2021, yield: 0.029, cash: 0.45 },
        { year: 2022, yield: 0.031, cash: 0.50 },
        { year: 2023, yield: 0.033, cash: 0.55 },
        { year: 2024, yield: 0.032, cash: 0.52 },
        { year: 2025, yield: 0.034, cash: 0.58 },
      ],
    };
  }
  return { market: 'CN', strategy: 'investment_essentials_adapted_v2', asOfDate: '2026-12-28', total: stockCount, rows };
}

async function main() {
  const tracker = createSuiteTracker('T03', '缓存一致性与真实容量');

  // 1. 首次请求构建，第二次请求必须真实命中
  await tracker.runScenario('first_build_second_request_real_hit', async () => {
    const cache = createPublicReadCache({ maxBytes: 8 * 1024 * 1024 });
    let builds = 0;
    const first = await cache.getOrBuild({
      namespace: 'bond_list', key: 'daily:2026-12-28', versionTag: 'v1',
      build: async () => { builds += 1; return { total: 301, rows: [1, 2, 3] }; },
    });
    const second = await cache.getOrBuild({
      namespace: 'bond_list', key: 'daily:2026-12-28', versionTag: 'v1',
      build: async () => { builds += 1; return { total: 999 }; },
    });
    assert.strictEqual(first.cacheHit, false);
    assert.strictEqual(second.cacheHit, true, '第二次同版本请求必须命中缓存');
    assert.strictEqual(builds, 1, '命中时不得重复执行 build');
    assert.strictEqual(second.value.total, 301);
  });

  // 2. 真实选股缓存容量契约（对齐 0.9.7.5）：
  //    ① 常规精简选股结果（< 16 MiB 单条上限）写入后必须真实命中；
  //    ② 超过 16 MiB 单条上限的超大载荷必须被拒收并明确上报 stored=false / reason=oversized，严禁冒充预热成功。
  await tracker.runScenario('selection_compact_retained_and_oversized_explicitly_rejected', async () => {
    const cache = createPublicReadCache();
    assert.strictEqual(cache.maxBytes, DEFAULT_MAX_BYTES);
    assert.strictEqual(DEFAULT_MAX_BYTES, HARD_CEILING_BYTES);

    // 精简结果（生产默认 lazy 投影形态，5200 股基础行）必须可落盘并命中
    const compactPayload = {
      market: 'CN',
      strategy: 'investment_essentials_adapted_v2',
      asOfDate: '2026-12-28',
      total: 5200,
      rows: Array.from({ length: 5200 }, (_, i) => ({
        id: i + 1,
        code: String(600000 + i).padStart(6, '0') + '.SH',
        pb: 1.25 + (i % 50) * 0.02,
        selected: i < 20,
      })),
    };
    const putCompact = cache.set('stock_selection:realtime:CN', 'CN:v2:2026-12-28', compactPayload, { versionTag: 'rev:10' });
    assert.strictEqual(putCompact.stored, true, `精简选股结果应可写入公共缓存（reason=${putCompact.reason}）`);
    const hitCompact = cache.get('stock_selection:realtime:CN', 'CN:v2:2026-12-28', 'rev:10');
    assert.ok(hitCompact && hitCompact.value.total === 5200, '精简选股结果写入后必须真实命中');

    // 超大载荷（> 16 MiB 估算）必须显式拒收且不留在缓存中
    const oversizedPayload = buildRealisticSelectionPayload(5200);
    const estOversized = estimatePayloadBytes(oversizedPayload, null);
    assert.ok(estOversized > cache.maxItemBytes, `超大测试样本必须真实超过单条上限（${estOversized} <= ${cache.maxItemBytes}）`);
    const putOversized = cache.set('stock_selection:realtime:CN', 'CN:v2:oversized', oversizedPayload, { versionTag: 'rev:10' });
    assert.strictEqual(putOversized.stored, false, '超限结果必须拒收，严禁静默突破 16 MiB 单条上限');
    assert.strictEqual(putOversized.reason, 'oversized');
    assert.strictEqual(cache.get('stock_selection:realtime:CN', 'CN:v2:oversized', 'rev:10'), null);
  });

  // 3. 预热写入失败不得冒充成功
  await tracker.runScenario('cache_write_failure_reports_not_stored', async () => {
    const cache = createPublicReadCache({ maxBytes: 4096, maxItemBytes: 1024 });
    const huge = { blob: 'x'.repeat(4000) };
    const result = cache.set('selection_realtime', 'oversized', huge, { versionTag: 'v1' });
    assert.strictEqual(result.stored, false, '超限条目必须返回 stored=false');
    assert.strictEqual(result.reason, 'oversized');
    assert.strictEqual(cache.get('selection_realtime', 'oversized', 'v1'), null);
    assert.strictEqual(cache.getStats().oversizedBypass, 1);
  });

  // 4. 容量上限淘汰：LRU 正确淘汰旧项且保留热项与其他业务命名空间
  await tracker.runScenario('capacity_eviction_preserves_hot_and_other_namespaces', async () => {
    const cache = createPublicReadCache({ maxBytes: 10000, maxItemBytes: 5000 });
    cache.set('indices_history', 'csi300', 'a', { bytes: 3000, versionTag: 'v1' });
    cache.set('bond_list', 'table', 'b', { bytes: 3000, versionTag: 'v1' });
    // 访问 csi300 使其变为热项
    assert.ok(cache.get('indices_history', 'csi300', 'v1'));
    cache.set('selection_realtime', 'cn', 'c', { bytes: 3000, versionTag: 'v1' });
    // 总量 9000 <= 10000 未超；再写入 3000 应淘汰最冷的 bond_list
    cache.set('fx_rates', 'hkd', 'd', { bytes: 3000, versionTag: 'v1' });
    assert.strictEqual(cache.get('bond_list', 'table', 'v1'), null, '最冷条目应被 LRU 淘汰');
    assert.ok(cache.get('indices_history', 'csi300', 'v1'), '热项应被保留');
    assert.ok(cache.get('fx_rates', 'hkd', 'v1'), '新写入项应存在');
    assert.ok(cache.getStats().totalBytes <= 10000, '总字节数不得突破上限');
  });

  // 5. 同键并发单飞：多个并发请求只计算一次
  await tracker.runScenario('singleflight_coalesces_concurrent_requests', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    const d = createDeferred();
    let calls = 0;
    const reqs = Array.from({ length: 5 }, () => cache.getOrBuild({
      namespace: 'bond_list', key: 'hot', versionTag: 'v1',
      build: async () => { calls += 1; return d.promise; },
    }));
    await new Promise((r) => setImmediate(r));
    d.resolve({ ok: true });
    const results = await Promise.all(reqs);
    assert.strictEqual(calls, 1, '同键并发请求只允许构建一次');
    assert.strictEqual(results.filter((r) => r.coalesced).length, 4, '其余 4 个请求应标记为合并等待');
  });

  // 6. 数据修改后缓存立即失效
  await tracker.runScenario('data_mutation_invalidates_bound_namespace', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    cache.bindDatasetToNamespaces('bond_list_daily', ['bond_list']);
    cache.set('bond_list', 'k1', { v: 1 }, { versionTag: 'rev:1' });
    assert.ok(cache.get('bond_list', 'k1', 'rev:1'));
    const removed = cache.handleLocalInvalidation(['bond_list_daily']);
    assert.strictEqual(removed, 1);
    assert.strictEqual(cache.get('bond_list', 'k1', 'rev:1'), null);
  });

  // 7. F-04：直接调用真实生产写入服务 convertibleBondListService.buildDailyMetrics()，
  //    验证事务内真实调用 datasetRevisionRepository.bumpRevision 且提交后真实调用 publishDatasetInvalidation 清理缓存！
  await tracker.runScenario('same_day_equal_row_correction_detected_by_version', async () => {
    const bondListService = require('../services/convertibleBondListService');
    const bondListRepo = require('../repositories/convertibleBondListServiceRepository');
    const revisionRepo = require('../repositories/datasetRevisionRepository');
    const redemptionService = require('../services/convertibleBondRedemptionService');
    const { pool } = require('../db');
    const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');

    const origConnect = pool.connect;
    const origQuery = pool.query;
    const origBump = revisionRepo.bumpRevision;
    const origCallStates = redemptionService.getLatestCallStateMap;
    const origLocalInvalidate = publicReadCache.handleLocalInvalidation.bind(publicReadCache);

    const events = [];
    const writtenMetrics = new Map();
    let insertUsedTxClient = false;
    let bumpUsedSameTxClient = false;
    const sampleUniverseRow = {
      instrument_id: 9001,
      stock_instrument_id: 8001,
      trade_date: '2026-12-28',
      bond_code: '110081.SH',
      bond_name: '闻泰转债',
      close: 112.5,
      conversion_value: 105,
      bond_value: 98,
      conversion_premium_pct: 7.14,
      maturity_date: '2027-07-28',
      stock_close: 30,
      stock_dividend_yield: 0.01,
      current_conv_price: 28,
      remain_size: 390640334.6,
      issue_size: 8600000000,
      profile_payload: {},
    };
    // 严格分离 pool.query 与事务 client.query：任何写入误走连接池都会被立即检出！
    const handleSql = (viaTx) => async (sql, params = []) => {
      const s = String(sql);
      const upper = s.trim().toUpperCase();
      if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
        events.push(`${viaTx ? 'TX' : 'POOL'}:${upper}`);
        return { rows: [] };
      }
      if (/INSERT INTO analytics\.convertible_bond_list_metrics_daily/i.test(s)) {
        if (viaTx) insertUsedTxClient = true;
        events.push(`${viaTx ? 'TX' : 'POOL'}:INSERT_METRIC`);
        const rec = {
          tradeDate: String(params[0]).slice(0, 10),
          instrumentId: params[1],
          formulaVersion: params[2],
          doubleLow: params[18],
          dataStatus: params[22],
        };
        writtenMetrics.set(`${rec.tradeDate}:${rec.instrumentId}`, rec);
        return { rows: [] };
      }
      if (/SELECT[\s\S]*FROM\s+market\.convertible_bond_daily_metrics/i.test(s) || /core\.instruments/i.test(s)) {
        if (/stock_instrument_id|bond_code|conversion_value/i.test(s)) return { rows: [sampleUniverseRow] };
      }
      return { rows: [] };
    };
    const txQuery = handleSql(true);
    const poolQueryStub = handleSql(false);
    const client = { query: txQuery, release: () => { events.push('TX:RELEASE'); } };

    publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.BOND_LIST_DAILY, ['bond_list']);
    publicReadCache.set('bond_list', 't03:prod:2026-12-28', { price: 100.0 }, { versionTag: 'rev:10' });
    assert.ok(publicReadCache.get('bond_list', 't03:prod:2026-12-28', 'rev:10'), '写入前缓存必须存在');

    try {
      pool.connect = async () => client;
      pool.query = poolQueryStub;
      redemptionService.getLatestCallStateMap = async () => new Map();
      publicReadCache.handleLocalInvalidation = (keys, meta) => {
        events.push(`CACHE:INVALIDATE:${(Array.isArray(keys) ? keys : [keys]).join(',')}`);
        return origLocalInvalidate(keys, meta);
      };
      revisionRepo.bumpRevision = async (key, meta, txClient) => {
        bumpUsedSameTxClient = txClient === client;
        events.push(`REV:BUMP:${key}:${meta && meta.dataAsOf}`);
        return { revision: 11 };
      };

      const res = await bondListService.buildDailyMetrics({ tradeDate: '2026-12-28', reason: 't03_verify' });
      assert.strictEqual(res.count, 1, '真实 buildDailyMetrics 必须处理 1 条样本');
      // 先断言实际写入发生，再断言事务连接归属，确保“跳过写入”与“脱离事务”产生互不重叠的精确错误
      assert.strictEqual(writtenMetrics.size, 1, 'buildDailyMetrics 必须实际写入 1 条每日指标');
      assert.strictEqual(insertUsedTxClient, true, '每日指标 INSERT 必须使用当前事务 client 连接（严禁脱离事务走 pool.query）');
      // 独立检查各项写入字段，确保每个错误产生互不重叠的精确断言消息
      const written = [...writtenMetrics.values()][0];
      assert.strictEqual(written.instrumentId, 9001, `写入字段 instrument_id 不符: 实得 ${written.instrumentId}`);
      assert.strictEqual(written.tradeDate, '2026-12-28', `写入字段 trade_date 不符: 实得 ${written.tradeDate}`);
      assert.strictEqual(written.formulaVersion, bondListService.FORMULA_VERSION, `写入字段 formula_version 不符: 实得 ${written.formulaVersion}`);
      const expectedDoubleLow = 112.5 + (112.5 / 105 - 1) * 100;
      assert.ok(
        Number.isFinite(written.doubleLow) && Math.abs(written.doubleLow - expectedDoubleLow) < 0.05,
        `写入字段 double_low 不符: 实得 ${written.doubleLow} 预期约 ${expectedDoubleLow.toFixed(2)}`
      );
      // 先断言版本推进实际执行，再断言是否复用同一事务连接
      const beginIdx = events.indexOf('TX:BEGIN');
      const insertIdx = events.indexOf('TX:INSERT_METRIC');
      const bumpIdx = events.indexOf(`REV:BUMP:${DATASET_REVISION_KEYS.BOND_LIST_DAILY}:2026-12-28`);
      const commitIdx = events.indexOf('TX:COMMIT');
      const invIdx = events.indexOf(`CACHE:INVALIDATE:${DATASET_REVISION_KEYS.BOND_LIST_DAILY}`);
      assert.ok(bumpIdx >= 0, 'buildDailyMetrics 必须实际执行 bumpRevision 版本推进');
      assert.strictEqual(bumpUsedSameTxClient, true, 'bumpRevision 必须复用同一事务 client 连接（严禁脱离事务单独推进版本）');
      assert.ok(beginIdx >= 0 && insertIdx > beginIdx, `指标写入必须发生在 TX:BEGIN 之后: ${events.join(' -> ')}`);
      assert.ok(bumpIdx > insertIdx, `版本推进必须发生在指标写入之后: ${events.join(' -> ')}`);
      assert.ok(commitIdx > bumpIdx, `bumpRevision 必须在 TX:COMMIT 之前同一事务内完成: ${events.join(' -> ')}`);
      assert.ok(invIdx > commitIdx, `缓存失效必须严格发生在 TX:COMMIT 之后（严禁提交前提前清缓存）: ${events.join(' -> ')}`);

      assert.strictEqual(
        publicReadCache.get('bond_list', 't03:prod:2026-12-28', 'rev:10'),
        null,
        'buildDailyMetrics 提交后必须真实调用 publishDatasetInvalidation 清除旧缓存'
      );
      // 重读直接读取上面实际落库的 written（禁止硬编码假数值！）
      const reread = await publicReadCache.getOrBuild({
        namespace: 'bond_list',
        key: 't03:prod:2026-12-28',
        versionTag: 'rev:11',
        build: async () => written,
      });
      assert.strictEqual(reread.cacheHit, false);
      assert.strictEqual(reread.value && reread.value.instrumentId, 9001, '失效后重读 instrument_id 不符');
      assert.strictEqual(reread.value && reread.value.tradeDate, '2026-12-28', '失效后重读 trade_date 不符');
      assert.strictEqual(reread.value && reread.value.formulaVersion, bondListService.FORMULA_VERSION, '失效后重读 formula_version 不符');
      assert.strictEqual(reread.value && reread.value.doubleLow, written.doubleLow, '失效后重读 double_low 不符');
    } finally {
      pool.connect = origConnect;
      pool.query = origQuery;
      revisionRepo.bumpRevision = origBump;
      redemptionService.getLatestCallStateMap = origCallStates;
      publicReadCache.handleLocalInvalidation = origLocalInvalidate;
      publicReadCache.handleLocalInvalidation([DATASET_REVISION_KEYS.BOND_LIST_DAILY]);
    }
  });

  // 8. 无实际数据变化时命中缓存且不无意义更新版本号
  await tracker.runScenario('no_data_change_reuses_cache_and_version', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    let builds = 0;
    const ver = 'rev:10';
    await cache.getOrBuild({ namespace: 'indices_history', key: 'hs300', versionTag: ver, build: async () => { builds += 1; return [1, 2]; } });
    const r2 = await cache.getOrBuild({ namespace: 'indices_history', key: 'hs300', versionTag: ver, build: async () => { builds += 1; return [3, 4]; } });
    assert.strictEqual(r2.cacheHit, true);
    assert.strictEqual(r2.versionTag, ver);
    assert.strictEqual(builds, 1);
  });

  // 9. 港股行情更新不得误杀 A 股选股缓存
  await tracker.runScenario('hk_invalidation_isolated_from_cn_cache', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    cache.bindDatasetToNamespaces('stock_selection_inputs_cn', ['selection_cn']);
    cache.bindDatasetToNamespaces('stock_selection_inputs_hk', ['selection_hk']);
    cache.set('selection_cn', 'k', { m: 'CN' }, { versionTag: 'v1' });
    cache.set('selection_hk', 'k', { m: 'HK' }, { versionTag: 'v1' });
    cache.handleLocalInvalidation(['stock_selection_inputs_hk']);
    assert.strictEqual(cache.get('selection_hk', 'k', 'v1'), null, 'HK 缓存必须失效');
    assert.ok(cache.get('selection_cn', 'k', 'v1'), 'CN 缓存必须保留');
  });

  // 10. Redis 中断/广播丢失后，数据库权威版本仍保证读到最新数据
  await tracker.runScenario('dropped_pubsub_fallback_to_pg_version_authority', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    let pgRev = 'pg:1';
    await cache.getOrBuild({ namespace: 'selection_cn', key: 'screen', readVersion: async () => pgRev, build: async () => ({ rev: 'pg:1' }) });
    // 模拟 Redis 广播丢失（未调用 handleLocalInvalidation），但 PG 版本已推进
    pgRev = 'pg:2';
    const fresh = await cache.getOrBuild({ namespace: 'selection_cn', key: 'screen', readVersion: async () => pgRev, build: async () => ({ rev: 'pg:2' }) });
    assert.strictEqual(fresh.cacheHit, false);
    assert.strictEqual(fresh.value.rev, 'pg:2', '跨进程广播丢失时 PG 版本必须兜底保证强一致');
  });

  // 11. 旧请求晚完成时不能覆盖已失效的新代次缓存
  await tracker.runScenario('stale_inflight_build_rejected_after_invalidation', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    const d = createDeferred();
    const pending = cache.getOrBuild({
      namespace: 'bond_list', key: 'race', versionTag: 'v1',
      build: async () => d.promise,
    });
    await new Promise((r) => setImmediate(r));
    cache.invalidateNamespace('bond_list');
    d.resolve({ stale: true });
    const res = await pending;
    assert.strictEqual(res.invalidatedDuringBuild, true, '构建期间命名空间作废必须识别');
    assert.strictEqual(res.versionTag, null, '过期结果不得携带已认证 versionTag');
    assert.strictEqual(cache.get('bond_list', 'race', 'v1'), null, '过期结果严禁回写缓存');
  });

  // 12. 个人/账户/私有命名空间严禁进入公共缓存 + Map 容器深字节估算准确
  await tracker.runScenario('private_namespace_forbidden_and_map_deep_sizing', async () => {
    for (const forbidden of ['user_holdings', 'account:123', 'private_cache', 'session_store', 'auth_tokens', 'admin_panel', 'personal_notes']) {
      assert.throws(() => assertPublicNamespace(forbidden), /禁止将私有/, `${forbidden} 必须被禁止`);
    }
    const bigMap = new Map();
    for (let i = 0; i < 200; i += 1) bigMap.set(`k${i}`, 'v'.repeat(1000));
    const sized = estimatePayloadBytes(bigMap, null);
    assert.ok(sized > 400000, `Map 深字节估算不得退化为 64B，实得 ${sized}`);
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
// 选股分段 SQL 基准（阶段 0，2026-11-27）。
//
// 直接调用现行 stockSelectionRepository 的分段查询，避免另写一套“基准 SQL”与生产漂移。
// 只读：所有查询均为 SELECT；不写业务表、不改任务、不触发外采。
//
// 用法：
//   node server/scripts/benchmarkSelectionQueries.js --market=CN --iterations=3
//   node server/scripts/benchmarkSelectionQueries.js --market=CN --as-of=2026-09-30 --json
//
// 输出：每段 P50/P95/最小/最大毫秒 + 本机库规模。生产 1,285 万行必须在同规模隔离库复测，
// 本机结果只能作为相对基线，不能冒充生产阈值。
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const { pool } = require('../db/connection');
const repo = require('../repositories/stockSelectionRepository');
const service = require('../services/stockSelectionService');
const { STRATEGY_CODE_V2 } = require('../domain/stockSelectionRulesV2');
const { STRATEGY_CODE_GRAHAM } = require('../domain/stockSelectionGrahamRules');

function parseArgs(argv) {
  const options = {
    market: 'CN', asOf: null, iterations: 3, json: false, readMode: 'legacy',
    js: false, detailMode: 'eager', memoryKeys: 0, memoryMarkets: ['CN', 'HK'],
    strategy: null, allowNonTest: false,
  };
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg === '--js') options.js = true;
    else if (arg.startsWith('--market=')) options.market = arg.split('=')[1].toUpperCase();
    else if (arg.startsWith('--as-of=')) options.asOf = arg.split('=')[1];
    else if (arg.startsWith('--iterations=')) options.iterations = Math.max(Number(arg.split('=')[1]) || 1, 1);
    else if (arg.startsWith('--read-mode=')) options.readMode = arg.split('=')[1].toLowerCase();
    else if (arg.startsWith('--strategy=')) options.strategy = arg.split('=')[1];
    else if (arg === '--allow-non-test') options.allowNonTest = true;
    else if (arg.startsWith('--detail-mode=')) options.detailMode = arg.split('=')[1].toLowerCase();
    else if (arg.startsWith('--memory-keys=')) {
      const rawCount = arg.slice('--memory-keys='.length);
      const count = Number(rawCount);
      if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(count)) {
        throw new Error('--memory-keys 必须是非负整数');
      }
      options.memoryKeys = count;
    }
    else if (arg.startsWith('--memory-markets=')) {
      options.memoryMarkets = arg.split('=')[1].toUpperCase().split(',').map(item => item.trim()).filter(Boolean);
    } else throw new Error(`未知参数：${arg}`);
  }
  if (!['CN', 'HK'].includes(options.market)) throw new Error('--market 只能是 CN 或 HK');
  if (options.asOf && !/^\d{4}-\d{2}-\d{2}$/.test(options.asOf)) throw new Error('--as-of 必须是 YYYY-MM-DD');
  if (!['legacy', 'projected', 'both'].includes(options.readMode)) {
    throw new Error('--read-mode 只能是 legacy、projected 或 both');
  }
  if (!['eager', 'lazy', 'both'].includes(options.detailMode)) {
    throw new Error('--detail-mode 只能是 eager、lazy 或 both');
  }
  if (!options.memoryMarkets.length || options.memoryMarkets.some(item => !['CN', 'HK'].includes(item))) {
    throw new Error('--memory-markets 只能包含 CN 或 HK');
  }
  return options;
}

function minusYears(dateText, years) {
  const date = new Date(`${dateText}T00:00:00Z`);
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}

function minusMonths(dateText, months) {
  const date = new Date(`${dateText}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.toISOString().slice(0, 10);
}

function percentile(values, pct) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(Math.max(Math.ceil((pct / 100) * sorted.length) - 1, 0), sorted.length - 1);
  return sorted[index];
}

function summarize(samples) {
  const values = samples.filter(value => Number.isFinite(value));
  return {
    count: values.length,
    min: values.length ? Math.round(Math.min(...values)) : null,
    p50: values.length ? Math.round(percentile(values, 50)) : null,
    p95: values.length ? Math.round(percentile(values, 95)) : null,
    max: values.length ? Math.round(Math.max(...values)) : null,
    samples: values.map(value => Math.round(value)),
  };
}

async function timeIt(fn) {
  const started = process.hrtime.bigint();
  const result = await fn();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, result };
}

function memorySnapshot() {
  const usage = process.memoryUsage();
  return { heapUsed: usage.heapUsed, rss: usage.rss, heapTotal: usage.heapTotal, external: usage.external };
}

function memoryDelta(before, after) {
  return {
    heapUsed: after.heapUsed - before.heapUsed,
    rss: after.rss - before.rss,
    heapTotal: after.heapTotal - before.heapTotal,
    external: after.external - before.external,
  };
}

function forceGc() {
  if (typeof global.gc === 'function') { global.gc(); return true; }
  return false;
}

/** JS 侧：纯规则计算总耗时 + 明细投影建缓存耗时 + 首页 50 行按需生成耗时 + 堆/RSS。 */
async function measureJsProjection(computed, detailMode) {
  const modes = detailMode === 'both' ? ['eager', 'lazy'] : [detailMode];
  const results = {};
  for (const mode of modes) {
    const collected = forceGc();
    const before = memorySnapshot();
    const build = await timeIt(() => service.projectionRowsOfComputed(computed, { lazyDetail: mode === 'lazy' }));
    const rows = build.result;
    const detailBytes = rows.reduce((sum, row) => {
      const detail = row.detail;
      return sum + (detail ? Buffer.byteLength(JSON.stringify(detail)) : 0);
    }, 0);
    let materializeMs = null;
    if (mode === 'lazy') {
      const sample = rows.slice(0, 50);
      const materialized = await timeIt(() => {
        sample.forEach(row => service.ensureRowDetail(row));
        return sample.filter(row => row.detail).length;
      });
      materializeMs = materialized.ms;
      eqSample(materialized.result, Math.min(50, rows.length), '按需明细首页生成行数');
    }
    const after = memorySnapshot();
    results[mode] = {
      rows: rows.length,
      buildMs: build.ms,
      materializeFirst50Ms: materializeMs,
      eagerDetailBytes: detailBytes,
      collectedBeforeMeasure: collected,
      heapUsedDelta: memoryDelta(before, after).heapUsed,
      rssDelta: memoryDelta(before, after).rss,
    };
  }
  return results;
}

function eqSample(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}：期望 ${expected}，实得 ${actual}`);
}

/** 20 键内存门禁：先全量填充，再另起一轮统一回读，避免每写一次就立即命中而掩盖上限/淘汰。 */
async function measureCacheMemory({ keys, maxConcurrent = 1 }) {
  if (typeof global.gc !== 'function') {
    throw new Error('--memory-keys 必须用 node --expose-gc 运行，否则 heapUsed 不可作为门禁证据');
  }
  service.resetScreenStateForTests();
  forceGc();
  const baseline = memorySnapshot();
  const filled = [];
  let fillFailures = 0;
  for (const key of keys) {
    const started = process.hrtime.bigint();
    try {
      const result = await service.screenStocksRealtime({
        market: key.market, asOfDate: key.asOfDate, strategyCode: key.strategyCode, limit: 1, offset: 0,
      }, { maxConcurrent, waitMs: 120000 });
      filled.push({
        ...key, fillMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
        cacheHit: result.cache.hit, cacheKey: result.cache.key, total: result.total,
      });
    } catch (error) {
      fillFailures += 1;
      filled.push({ ...key, error: error.message });
    }
  }
  // 全部填充完成后，另起一轮只读回读；此时任何淘汰/上限不足都会表现为 miss。
  const readBack = [];
  let readBackHits = 0;
  let readBackFailures = 0;
  for (const item of filled) {
    if (!item.cacheKey) continue;
    try {
      const result = await service.screenStocksRealtime({
        market: item.market, asOfDate: item.asOfDate, strategyCode: item.strategyCode, limit: 1, offset: 0,
      }, { maxConcurrent, waitMs: 120000 });
      const hit = result.cache.hit === true && result.cache.key === item.cacheKey;
      if (hit) readBackHits += 1;
      readBack.push({ key: item.cacheKey, hit });
    } catch (error) {
      readBackFailures += 1;
      readBack.push({ key: item.cacheKey, error: error.message });
    }
  }
  forceGc();
  const after = memorySnapshot();
  const uniqueKeys = new Set(filled.map(item => item.cacheKey).filter(Boolean)).size;
  return {
    keyCount: keys.length,
    uniqueKeys,
    fillFailures,
    readBackFailures,
    readBackHits,
    allReadBackHit: uniqueKeys === keys.length && fillFailures === 0
      && readBackFailures === 0 && readBackHits === keys.length,
    baseline,
    after,
    delta: memoryDelta(baseline, after),
    filled,
    readBack,
    note: '先填满全部键再统一回读；生产/隔离库规模差异会影响绝对值，只用于比较 eager 与 lazy。',
  };
}

async function buildMemoryKeys({ markets, count, strategies }) {
  const keys = [];
  const seen = new Set();
  const perMarketDates = new Map();
  for (const market of markets) {
    const { rows } = await pool.query(`
      SELECT DISTINCT v.trade_date::text AS trade_date
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1
       ORDER BY 1 DESC
       LIMIT $2`, [market, Math.ceil(count / Math.max(markets.length * strategies.length, 1))]);
    perMarketDates.set(market, rows.map(row => row.trade_date));
  }
  for (const market of markets) {
    const dates = perMarketDates.get(market) || [];
    for (const strategyCode of strategies) {
      for (const asOfDate of dates) {
        if (keys.length >= count) return keys;
        const signature = `${market}:${strategyCode}:${asOfDate}`;
        if (seen.has(signature)) continue;
        seen.add(signature);
        keys.push({ market, strategyCode, asOfDate });
      }
    }
  }
  return keys;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const market = options.market;
  const database = ((await pool.query('SELECT current_database() AS db')).rows[0] || {}).db;
  if (!/test/i.test(String(database || '')) && !options.allowNonTest) {
    throw new Error(`拒绝运行：current_database=${database || '(空)'} 未包含 test 标识；如确需只读基准请显式 --allow-non-test`);
  }
  const row = (await pool.query(`
    SELECT MAX(v.trade_date)::text AS max_date,
           COUNT(*)::bigint AS valuation_rows
      FROM market.daily_valuations v
      JOIN core.instruments i ON i.instrument_id = v.instrument_id
     WHERE i.market = $1`, [market])).rows[0] || {};
  const asOf = options.asOf || row.max_date;
  if (!asOf) throw new Error('没有可用估值日期，请显式传 --as-of');
  const windowStart = minusYears(asOf, 10);
  const availableBefore = service.knowledgeCutoffFor(market, asOf);

  const universe = await repo.loadUniverse({ market, asOfDate: asOf });
  const instrumentIds = universe.map(item => Number(item.instrument_id));
  const companyIds = Array.from(new Set(universe.map(item => Number(item.company_id)).filter(Number.isFinite)));
  if (!instrumentIds.length) throw new Error(`隔离库没有 ${market} 股票，空样本不视为基准通过`);
  const samples = new Map();
  const record = (name, ms) => {
    if (!samples.has(name)) samples.set(name, []);
    samples.get(name).push(ms);
  };

  // 先跑一次预热，避免连接池新建与 PG 计划缓存把首轮算进 P95。
  const requestedModes = options.readMode === 'both' ? ['legacy', 'projected'] : [options.readMode];
  const withMode = async (mode, fn) => {
    const previous = process.env.PB_PROJECTION_READ_ENABLED;
    process.env.PB_PROJECTION_READ_ENABLED = mode === 'projected' ? '1' : '0';
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.PB_PROJECTION_READ_ENABLED;
      else process.env.PB_PROJECTION_READ_ENABLED = previous;
    }
  };
  const preheatErrors = {};
  const readModes = [];
  for (const mode of requestedModes) {
    try {
      await withMode(mode, () => repo.loadPbWindow({ market, windowStart, asOfDate: asOf }));
      readModes.push(mode);
    } catch (error) {
      // 投影尚未回填时 projected 预热会抛 PB_PROJECTION_NOT_READY；记录后继续测 legacy，
      // 不让一次基准脚本把“还没回填”误报成脚本故障。
      preheatErrors[mode] = error.message;
    }
  }
  if (!readModes.length) throw new Error(`所有读路径预热失败：${JSON.stringify(preheatErrors)}`);
  for (let index = 0; index < options.iterations; index += 1) {
    record('loadUniverse', (await timeIt(() => repo.loadUniverse({ market, asOfDate: asOf }))).ms);
    for (const mode of readModes) {
      record(`loadPbWindow(${mode})`, await withMode(mode, async () => {
        const measured = await timeIt(() => repo.loadPbWindow({ market, windowStart, asOfDate: asOf }));
        return measured.ms;
      }));
    }
    record('marketDaysOnly', (await timeIt(() => pool.query(`
      SELECT COUNT(DISTINCT v.trade_date)::int AS market_days
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1 AND v.trade_date > $2::date AND v.trade_date <= $3::date`,
    [market, windowStart, asOf]))).ms);
    record('loadDividendWindow', (await timeIt(() => repo.loadDividendWindow({
      instrumentIds, windowStart: minusMonths(asOf, 12), asOfDate: asOf, market,
    }))).ms);
    record('loadAnnualDividends', (await timeIt(() => repo.loadAnnualDividends({
      companyIds, asOfDate: asOf, availableBefore, market,
    }))).ms);
    record('loadEquityFacts', (await timeIt(() => repo.loadEquityFacts({
      companyIds, asOfDate: asOf, availableBefore, market,
    }))).ms);
    record('loadAnnualProfits', (await timeIt(() => repo.loadAnnualProfits({
      companyIds, asOfDate: asOf, availableBefore, market,
    }))).ms);
    record('loadTtmInputs', (await timeIt(() => repo.loadTtmInputs({
      companyIds, asOfDate: asOf, availableBefore, market,
    }))).ms);
    record('loadIndustries', (await timeIt(() => repo.loadIndustries({ companyIds, market, asOfDate: asOf }))).ms);
  }

  const applicationReadMode = readModes.includes('projected') ? 'projected' : 'legacy';
  let jsReport = null;
  if (options.js) {
    const strategyCode = options.strategy || service.DEFAULT_STRATEGY_CODE;
    const compute = await withMode(applicationReadMode, () => timeIt(() => service.computeSelection({
      market, asOfDate: asOf, strategyCode, positionRatio: 1,
      writeUniverseArtifact: false, allowUniverseDrift: true,
    }, pool)));
    jsReport = {
      strategyCode,
      readMode: applicationReadMode,
      // 墙钟包含数据库 I/O 与规则计算。
      computeSelectionWallMs: compute.ms,
      evaluated: (compute.result.evaluated || []).length,
      effectiveLazyDetail: service.screenLazyDetailEnabled(),
      projection: await measureJsProjection(compute.result, options.detailMode),
    };
  }

  let memoryReport = null;
  if (options.memoryKeys > 0) {
    const keys = await buildMemoryKeys({
      markets: options.memoryMarkets, count: options.memoryKeys,
      strategies: [STRATEGY_CODE_V2, STRATEGY_CODE_GRAHAM],
    });
    if (keys.length !== options.memoryKeys) {
      throw new Error(`缓存基准需要 ${options.memoryKeys} 个键，只有 ${keys.length} 个可用`);
    }
    memoryReport = await withMode(applicationReadMode, () => measureCacheMemory({ keys }));
    memoryReport.readMode = applicationReadMode;
    service.resetScreenStateForTests();
  }

  const sizes = (await pool.query(`
    SELECT 'daily_valuations' AS table_name, COUNT(*)::bigint AS row_count,
           pg_total_relation_size('market.daily_valuations')::bigint AS bytes
      FROM market.daily_valuations
    UNION ALL
    SELECT 'financial_reports', COUNT(*)::bigint,
           pg_total_relation_size('fundamental.financial_reports')::bigint
      FROM fundamental.financial_reports`)).rows;

  const report = {
    mode: 'local-baseline',
    market,
    asOfDate: asOf,
    windowStart,
    iterations: options.iterations,
    readModes,
    effectiveDetailMode: service.screenLazyDetailEnabled() ? 'lazy' : 'eager',
    queryConcurrency: service.screenQueryConcurrency(),
    localWorkMem: service.screenLocalWorkMem() || null,
    preheatErrors,
    universe: instrumentIds.length,
    companies: companyIds.length,
    database,
    databaseIsTest: /test/i.test(String(database || '')),
    tables: sizes.map(item => ({
      table: item.table_name, rows: Number(item.row_count), bytes: Number(item.bytes),
      sizeMb: Math.round(Number(item.bytes) / 1024 / 1024),
    })),
    segments: Object.fromEntries([...samples.entries()].map(([name, values]) => [name, summarize(values)])),
    jsProjection: jsReport,
    cacheMemory: memoryReport,
    note: 'computeSelectionWallMs 含数据库 I/O，不是纯规则耗时；jsProjection/cacheMemory 只用于 eager 与 lazy 的相对比较。生产 1,285 万行必须同规模复测，不能当生产性能。',
    measuredAt: new Date().toISOString(),
  };
  console.log(JSON.stringify(report, null, 2));
  if (memoryReport && !memoryReport.allReadBackHit) process.exitCode = 2;
}

main()
  .catch(error => {
    console.error('[benchmark] 失败：', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });

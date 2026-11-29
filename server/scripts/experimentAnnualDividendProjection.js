#!/usr/bin/env node
// 首批 §3.1.4 对照实验：年度分红 CTE `ca.*` vs 窄列投影（保留原始历史窗口）。
//
// 只读：显式 REPEATABLE READ READ ONLY 同一连接同快照；不写业务表、不连接生产库。
// 对比原始结果行（全部列，不经过 normalizedYears），按 SQL 输出顺序比较；空样本必须失败。
//
// 用法（PGDATABASE 必须指向隔离库，脚本会再校验 current_database）：
//   node server/scripts/experimentAnnualDividendProjection.js --market=CN --iterations=3
//   node ... --market=HK --as-of=2026-11-27 --company-limit=500 --json
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const { pool } = require('../db/connection');
const repo = require('../repositories/stockSelectionRepository');
const service = require('../services/stockSelectionService');

function parseArgs(argv) {
  const options = { market: 'CN', asOf: null, iterations: 3, json: false, companyLimit: 0 };
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg.startsWith('--market=')) options.market = arg.split('=')[1].toUpperCase();
    else if (arg.startsWith('--as-of=')) options.asOf = arg.split('=')[1];
    else if (arg.startsWith('--iterations=')) options.iterations = Math.max(Number(arg.split('=')[1]) || 1, 1);
    else if (arg.startsWith('--company-limit=')) options.companyLimit = Math.max(Number(arg.split('=')[1]) || 0, 0);
    else throw new Error(`未知参数：${arg}`);
  }
  if (!['CN', 'HK'].includes(options.market)) throw new Error('--market 只能是 CN 或 HK');
  if (options.asOf && !/^\d{4}-\d{2}-\d{2}$/.test(options.asOf)) throw new Error('--as-of 必须是 YYYY-MM-DD');
  return options;
}

async function openSnapshot() {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT current_database() AS db');
    const database = rows[0] && rows[0].db;
    if (!/test/i.test(String(database || ''))) {
      throw new Error(`拒绝运行：连接目标 current_database=${database || '(空)'} 未包含 test 标识`);
    }
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SELECT set_config('statement_timeout', '180000', true)");
    return { client, database };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    client.release();
    throw error;
  }
}

/** 连库前先按实际连接优先级校验目标库名，避免 DATABASE_URL 绕过 PGDATABASE。 */
function assertConfiguredTarget() {
  const url = String(process.env.DATABASE_URL || '').trim();
  let database = null;
  if (url) {
    try {
      const parsed = new URL(url);
      database = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || null;
    } catch (_) {
      throw new Error('DATABASE_URL 无法解析，拒绝连接');
    }
  } else {
    database = String(process.env.PGDATABASE || '').trim() || null;
  }
  if (!database || !/test/i.test(database)) {
    throw new Error(`拒绝运行：配置选择的库名 ${database || '(空)'} 未包含 test 标识`);
  }
}

async function timeIt(fn) {
  const started = process.hrtime.bigint();
  const result = await fn();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, result };
}

function summarize(values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return null;
  const at = pct => list[Math.min(Math.max(Math.ceil(pct * list.length) - 1, 0), list.length - 1)];
  return {
    count: list.length, min: Math.round(list[0]), p50: Math.round(at(0.5)),
    p95: Math.round(at(0.95)), max: Math.round(list[list.length - 1]),
  };
}

/** 原始行逐列比较：不裁剪、不排序年份，只按 SQL 稳定输出顺序对齐。 */
function diffRawRows(allRows, narrowRows) {
  const columns = allRows.length ? Object.keys(allRows[0]) : [];
  const narrowColumns = narrowRows.length ? Object.keys(narrowRows[0]) : [];
  const columnMismatch = JSON.stringify(columns) !== JSON.stringify(narrowColumns);
  const diffs = [];
  const max = Math.max(allRows.length, narrowRows.length);
  for (let index = 0; index < max; index += 1) {
    const a = allRows[index];
    const b = narrowRows[index];
    if (!a || !b) {
      diffs.push({ row: index, missing: !a ? 'all' : 'narrow' });
      continue;
    }
    for (const column of columns) {
      if (JSON.stringify(a[column]) !== JSON.stringify(b[column])) {
        diffs.push({ row: index, companyId: a.company_id, year: a.fiscal_year, column, all: a[column], narrow: b[column] });
      }
    }
  }
  return { columns, columnMismatch, allRows: allRows.length, narrowRows: narrowRows.length, diffCount: diffs.length, diffs: diffs.slice(0, 50) };
}

async function explain(client, sql, params) {
  const started = process.hrtime.bigint();
  const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const plan = rows[0] && rows[0]['QUERY PLAN'] ? rows[0]['QUERY PLAN'][0] : null;
  const pick = node => node ? ({
    nodeType: node['Node Type'],
    actualRows: node['Actual Rows'],
    actualTotalTime: node['Actual Total Time'],
    sharedHitBlocks: node['Shared Hit Blocks'],
    sharedReadBlocks: node['Shared Read Blocks'],
    tempReadBlocks: node['Temp Read Blocks'],
    tempWrittenBlocks: node['Temp Written Blocks'],
    heapFetches: node['Heap Fetches'],
    plans: (node.Plans || []).map(pick),
  }) : null;
  return {
    ms: Math.round(ms),
    planningTime: plan ? plan['Planning Time'] : null,
    executionTime: plan ? plan['Execution Time'] : null,
    plan: pick(plan && plan.Plan),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const market = options.market;
  assertConfiguredTarget();
  const { client, database } = await openSnapshot();
  try {
    const { rows: dateRow } = await client.query(`
      SELECT MAX(v.trade_date)::text AS max_date
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1`, [market]);
    const asOfDate = options.asOf || (dateRow[0] && dateRow[0].max_date);
    if (!asOfDate) throw new Error(`隔离库没有 ${market} 估值日期，空样本不视为通过`);

    const universe = await repo.loadUniverse({ market, asOfDate }, client);
    let companyIds = Array.from(new Set(universe.map(item => Number(item.company_id)).filter(Number.isFinite)));
    if (options.companyLimit) companyIds = companyIds.slice(0, options.companyLimit);
    if (!companyIds.length) throw new Error(`隔离库没有 ${market} 公司，空样本不视为通过`);

    const availableBefore = service.knowledgeCutoffFor(market, asOfDate);
    const params = { companyIds, asOfDate, availableBefore, market };
    const allQuery = repo.buildAnnualDividendsSql(market, 'all');
    const narrowQuery = repo.buildAnnualDividendsSql(market, 'narrow');
    const ordered = text => `${text}\n ORDER BY 1, 2`;

    const allRaw = (await client.query(ordered(allQuery.text), [companyIds, asOfDate, availableBefore || null])).rows;
    const narrowRaw = (await client.query(ordered(narrowQuery.text), [companyIds, asOfDate, availableBefore || null])).rows;
    if (!allRaw.length || !narrowRaw.length) throw new Error('分红结果空样本，不视为等价通过');
    const rawDiffs = diffRawRows(allRaw, narrowRaw);

    // 同时核对生产消费者返回的 Map（防止原始行相同但装配层有差异）。
    const all = await repo.loadAnnualDividends(params, client, { projection: 'all' });
    const narrow = await repo.loadAnnualDividends(params, client, { projection: 'narrow' });
    const mapSnapshot = map => [...map.entries()]
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
      .map(([key, rows]) => [key, [...rows].sort((a, b) => Number(a.year) - Number(b.year))]);
    const mapDiff = JSON.stringify(mapSnapshot(all)) !== JSON.stringify(mapSnapshot(narrow));

    const timings = { all: [], narrow: [] };
    for (let index = 0; index < options.iterations; index += 1) {
      for (const projection of ['all', 'narrow']) {
        timings[projection].push((await timeIt(() => repo.loadAnnualDividends(params, client, { projection }))).ms);
      }
    }

    const report = {
      experiment: 'annual-dividends-all-columns-vs-narrow',
      isolation: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY (single connection)',
      database,
      market,
      asOfDate,
      availableBefore,
      companies: companyIds.length,
      totals: {
        diffCount: rawDiffs.diffCount + (rawDiffs.columnMismatch ? 1 : 0) + (mapDiff ? 1 : 0),
        rawRows: rawDiffs.allRows,
        comparedYears: allRaw.length,
      },
      rawComparison: rawDiffs,
      consumerMapDiff: mapDiff,
      timings: { all: summarize(timings.all), narrow: summarize(timings.narrow) },
      explain: {
        all: await explain(client, allQuery.text, [companyIds, asOfDate, availableBefore || null]),
        narrow: await explain(client, narrowQuery.text, [companyIds, asOfDate, availableBefore || null]),
      },
      details: '历史窗口完全保留，不实施固定 13 年裁剪；原始行全列比较，窄列必须覆盖 currency_code、action_id 等全部实际引用。',
      measuredAt: new Date().toISOString(),
    };
    console.log(JSON.stringify(report, null, 2));
    if (report.totals.diffCount !== 0) process.exitCode = 2;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

main()
  .catch(error => {
    console.error('[experiment-dividend] 失败：', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });

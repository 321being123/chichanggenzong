#!/usr/bin/env node
// 首批 §3.1.3 / §3.2B 对照实验：PB 中段月汇总 `ARRAY_AGG(...)[1]` vs 集合关联。
//
// 只读：显式 REPEATABLE READ READ ONLY 同一连接同快照；不写投影、不改任务、不连接生产库。
// 默认不改变现役 SQL；只有「15 项字段双向 EXCEPT ALL=0 + 头尾月一致 + 实测更优」才允许切换。
//
// 用法（PGDATABASE 必须指向隔离库，脚本会再校验 current_database）：
//   node --expose-gc server/scripts/experimentPbProjectionAggregates.js --market=CN --iterations=3
//   node ... --market=HK --as-of=2026-11-27 --json
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const { pool } = require('../db/connection');
const pb = require('../repositories/pbProjectionRepository');

const MIDDLE_FIELDS = [
  'listed_days', 'exempt_days', 'covered_days', 'observed_days', 'non_positive_days', 'invalid_days',
  'max_pb', 'max_positive_pb', 'min_positive_pb', 'min_pb_date', 'max_pb_date',
  'effective_start', 'series_digest', 'series_rows',
];
const WINDOW_FIELDS = [
  'expected_days', 'exempt_days', 'list_date', 'covered_days', 'observed_days', 'non_positive_days',
  'invalid_days', 'max_pb', 'max_positive_pb', 'min_positive_pb', 'effective_start',
  'min_pb_date', 'max_pb_date', 'series_digest', 'series_rows',
];

function parseArgs(argv) {
  const options = { market: 'CN', asOf: null, iterations: 3, json: false, companyLimit: 0, dates: 3 };
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg.startsWith('--market=')) options.market = arg.split('=')[1].toUpperCase();
    else if (arg.startsWith('--as-of=')) options.asOf = arg.split('=')[1];
    else if (arg.startsWith('--iterations=')) options.iterations = Math.max(Number(arg.split('=')[1]) || 1, 1);
    else if (arg.startsWith('--company-limit=')) options.companyLimit = Math.max(Number(arg.split('=')[1]) || 0, 0);
    else if (arg.startsWith('--dates=')) options.dates = Math.max(Number(arg.split('=')[1]) || 1, 1);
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

function minusYears(dateText, years) {
  const date = new Date(`${dateText}T00:00:00Z`);
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}

function normalize(value) {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value;
}

function diffRows(leftRows, rightRows, fields) {
  const left = new Map(leftRows.map(row => [String(row.instrument_id), row]));
  const right = new Map(rightRows.map(row => [String(row.instrument_id), row]));
  const ids = new Set([...left.keys(), ...right.keys()]);
  const diffs = [];
  for (const id of ids) {
    const a = left.get(id);
    const b = right.get(id);
    if (!a || !b) {
      diffs.push({ instrument_id: id, missing: !a ? 'array' : 'set' });
      continue;
    }
    for (const field of fields) {
      if (normalize(a[field]) !== normalize(b[field])) {
        diffs.push({ instrument_id: id, field, array: normalize(a[field]), set: normalize(b[field]) });
      }
    }
  }
  return { leftCount: left.size, rightCount: right.size, diffCount: diffs.length, diffs: diffs.slice(0, 50) };
}

async function timeIt(fn) {
  const started = process.hrtime.bigint();
  const result = await fn();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, result };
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

function summarize(values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return null;
  const at = pct => list[Math.min(Math.max(Math.ceil(pct * list.length) - 1, 0), list.length - 1)];
  return {
    count: list.length, min: Math.round(list[0]), p50: Math.round(at(0.5)),
    p95: Math.round(at(0.95)), max: Math.round(list[list.length - 1]),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const market = options.market;
  assertConfiguredTarget();
  const { client, database } = await openSnapshot();
  try {
    const { rows: dateRows } = await client.query(`
      SELECT DISTINCT v.trade_date::text AS trade_date
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1
       ORDER BY 1 DESC
       LIMIT $2`, [market, options.dates]);
    if (!dateRows.length) throw new Error(`隔离库没有 ${market} 估值日期`);
    // 额外补一个尾月边界日（月内 25 日以后），避免样本只落在月中。
    const { rows: edgeRows } = await client.query(`
      SELECT DISTINCT v.trade_date::text AS trade_date
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1 AND EXTRACT(day FROM v.trade_date) >= 25
       ORDER BY 1 DESC
       LIMIT 1`, [market]);
    let asOfDates = options.asOf
      ? [options.asOf, ...dateRows.map(row => row.trade_date).filter(item => item !== options.asOf)]
      : dateRows.map(row => row.trade_date);
    if (edgeRows[0] && !asOfDates.includes(edgeRows[0].trade_date)) asOfDates.push(edgeRows[0].trade_date);
    // 再补一个月中日，保证样本同时覆盖月中与月尾；两者都没有则显式失败。
    const { rows: midRows } = await client.query(`
      SELECT DISTINCT v.trade_date::text AS trade_date
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1 AND EXTRACT(day FROM v.trade_date) BETWEEN 10 AND 20
       ORDER BY 1 DESC
       LIMIT 1`, [market]);
    if (midRows[0] && !asOfDates.includes(midRows[0].trade_date)) asOfDates.push(midRows[0].trade_date);
    const positions = new Set(asOfDates.map(item => Number(item.slice(8, 10)) >= 25 ? 'month_end_tail' : 'mid_month'));
    if (positions.size < 2) throw new Error(`${market} 样本缺少月中/月尾对照，不能作为边界证据`);
    asOfDates = asOfDates.slice(0, Math.max(options.dates, 1) + 2);

    const { rows: universe } = await client.query(`
      SELECT instrument_id FROM core.instruments
       WHERE market = $1 AND asset_class = 'stock'
         AND COALESCE(raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
       ORDER BY instrument_id
       LIMIT $2`, [market, options.companyLimit || 100000]);
    const instrumentIds = universe.map(row => Number(row.instrument_id));
    if (!instrumentIds.length) throw new Error(`隔离库没有 ${market} 股票，空样本不视为通过`);

    const perDate = [];
    for (const asOfDate of asOfDates) {
      const windowStart = minusYears(asOfDate, 10);
      const params = { market, windowStart, asOfDate, instrumentIds };
      const arrayQuery = pb.buildMiddleAggregateQuery({ ...params, strategy: 'array' });
      const setQuery = pb.buildMiddleAggregateQuery({ ...params, strategy: 'set' });
      if (!arrayQuery || !setQuery) {
        perDate.push({ asOfDate, skipped: 'window_within_one_month' });
        continue;
      }

      const middleRows = await pb.loadMiddleAggregates(params, client, { strategy: 'array' });
      const setRows = await pb.loadMiddleAggregates(params, client, { strategy: 'set' });
      if (!middleRows.length || !setRows.length) throw new Error(`${asOfDate} 中段聚合空结果，空样本不视为通过`);
      const middleDiffs = diffRows(middleRows, setRows, MIDDLE_FIELDS);
      const { rows: exceptRows } = await client.query(`
        WITH a AS (${arrayQuery.text}), b AS (${setQuery.text})
        SELECT
          (SELECT COUNT(*)::int FROM ((SELECT * FROM a) EXCEPT ALL (SELECT * FROM b)) x) AS only_array,
          (SELECT COUNT(*)::int FROM ((SELECT * FROM b) EXCEPT ALL (SELECT * FROM a)) y) AS only_set`,
      arrayQuery.params);
      if (!exceptRows[0]) throw new Error(`${asOfDate} EXCEPT ALL 未返回结果`);

      const fullParams = { market, windowStart, asOfDate, instrumentIds: null };
      const fullArray = await pb.loadProjectedPbWindow(fullParams, client, { strategy: 'array' });
      const fullSet = await pb.loadProjectedPbWindow(fullParams, client, { strategy: 'set' });
      if (!fullArray.rows.length || !fullSet.rows.length) throw new Error(`${asOfDate} 全市场窗口空结果`);
      if (!(Number(fullArray.marketDays) > 0) || !(Number(fullSet.marketDays) > 0)) {
        throw new Error(`${asOfDate} marketDays 未就绪，不能作为边界证据`);
      }
      const metadataDiff = Number(fullArray.marketDays) !== Number(fullSet.marketDays)
        || Number(fullArray.calendarDays) !== Number(fullSet.calendarDays);
      const windowDiffs = diffRows(fullArray.rows, fullSet.rows, WINDOW_FIELDS);

      const timings = { array: [], set: [] };
      for (let index = 0; index < options.iterations; index += 1) {
        for (const strategy of ['array', 'set']) {
          const measured = await timeIt(() => pb.loadMiddleAggregates(params, client, { strategy }));
          timings[strategy].push(measured.ms);
        }
      }

      perDate.push({
        asOfDate,
        windowStart,
        monthPosition: Number(asOfDate.slice(8, 10)) >= 25 ? 'month_end_tail' : 'mid_month',
        instruments: instrumentIds.length,
        middle: {
          diffs: middleDiffs,
          exceptAll: exceptRows[0],
          timings: { array: summarize(timings.array), set: summarize(timings.set) },
        },
        fullMarketWindow: {
          instruments: fullArray.rows.length,
          marketDays: { array: fullArray.marketDays, set: fullSet.marketDays },
          calendarDays: { array: fullArray.calendarDays, set: fullSet.calendarDays },
          metadataDiff,
          diffs: windowDiffs,
        },
        explain: {
          array: await explain(client, arrayQuery.text, arrayQuery.params),
          set: await explain(client, setQuery.text, setQuery.params),
        },
      });
    }

    const totalDiffs = perDate.reduce((sum, item) => sum
      + (item.middle && item.middle.diffs.diffCount || 0)
      + (item.middle && item.middle.exceptAll
        ? Number(item.middle.exceptAll.only_array) + Number(item.middle.exceptAll.only_set) : 0)
      + (item.fullMarketWindow && item.fullMarketWindow.diffs.diffCount || 0)
      + (item.fullMarketWindow && item.fullMarketWindow.metadataDiff ? 1 : 0), 0);
    const report = {
      experiment: 'pb-middle-aggregate-array-vs-set',
      isolation: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY (single connection)',
      database,
      market,
      details: '只读同快照对照；默认现役 SQL 仍为 array。diffs/EXCEPT ALL 必须为 0，且 set 实测有收益才允许切换。',
      totals: { diffCount: totalDiffs, dates: perDate.length, instruments: instrumentIds.length },
      dates: perDate,
      measuredAt: new Date().toISOString(),
    };
    console.log(JSON.stringify(report, null, 2));
    if (totalDiffs !== 0) process.exitCode = 2;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

main()
  .catch(error => {
    console.error('[experiment-pb] 失败：', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });

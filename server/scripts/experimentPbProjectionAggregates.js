#!/usr/bin/env node
// 首批 §3.1.3 对照实验：PB 中段月汇总 `ARRAY_AGG(...)[1]` vs 集合关联。
//
// 只读：SELECT / EXPLAIN (ANALYZE, BUFFERS)；不写投影、不改任务、不连接生产库。
// 默认不改变现役 SQL；只有本脚本给出「15 项字段 diffs=0 + 头尾边界一致 + 实测更优」后，
// 才允许另开变更把 loadMiddleAggregates 的默认策略切到 set。
//
// 用法（必须在隔离测试库；PGDATABASE 名必须含 test）：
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

function guardDatabase() {
  const name = String(process.env.PGDATABASE || '');
  if (!/test/i.test(name)) {
    throw new Error(`拒绝运行：PGDATABASE=${name || '(空)'} 未包含 test 标识，不能把实验跑在业务库`);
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

async function explain(sql, params) {
  const started = process.hrtime.bigint();
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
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
    count: list.length,
    min: Math.round(list[0]),
    p50: Math.round(at(0.5)),
    p95: Math.round(at(0.95)),
    max: Math.round(list[list.length - 1]),
  };
}

async function main() {
  guardDatabase();
  const options = parseArgs(process.argv.slice(2));
  const market = options.market;

  const { rows: dateRows } = await pool.query(`
    SELECT DISTINCT v.trade_date::text AS trade_date
      FROM market.daily_valuations v
      JOIN core.instruments i ON i.instrument_id = v.instrument_id
     WHERE i.market = $1
     ORDER BY 1 DESC
     LIMIT $2`, [market, options.dates]);
  if (!dateRows.length) throw new Error(`隔离库没有 ${market} 估值日期`);
  const asOfDates = options.asOf
    ? [options.asOf, ...dateRows.map(row => row.trade_date).filter(item => item !== options.asOf)].slice(0, options.dates)
    : dateRows.map(row => row.trade_date);

  const { rows: universe } = await pool.query(`
    SELECT instrument_id FROM core.instruments
     WHERE market = $1 AND asset_class = 'stock'
       AND COALESCE(raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
     ORDER BY instrument_id
     ${options.companyLimit ? 'LIMIT ' + Number(options.companyLimit) : ''}`, [market]);
  const instrumentIds = universe.map(row => Number(row.instrument_id));
  if (!instrumentIds.length) throw new Error(`隔离库没有 ${market} 股票`);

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

    const middleDiffs = diffRows(
      await pb.loadMiddleAggregates(params, pool, { strategy: 'array' }),
      await pb.loadMiddleAggregates(params, pool, { strategy: 'set' }),
      MIDDLE_FIELDS);
    const windowDiffs = diffRows(
      (await pb.loadProjectedPbWindow(params, pool, { strategy: 'array' })).rows,
      (await pb.loadProjectedPbWindow(params, pool, { strategy: 'set' })).rows,
      WINDOW_FIELDS);

    const timings = { array: [], set: [] };
    for (let index = 0; index < options.iterations; index += 1) {
      for (const strategy of ['array', 'set']) {
        const measured = await timeIt(() => pb.loadMiddleAggregates(params, pool, { strategy }));
        timings[strategy].push(measured.ms);
      }
    }

    perDate.push({
      asOfDate,
      windowStart,
      instruments: instrumentIds.length,
      middle: { diffs: middleDiffs, timings: { array: summarize(timings.array), set: summarize(timings.set) } },
      window: { diffs: windowDiffs },
      explain: {
        array: await explain(arrayQuery.text, arrayQuery.params),
        set: await explain(setQuery.text, setQuery.params),
      },
    });
  }

  const totalDiffs = perDate.reduce((sum, item) => sum
    + (item.middle && item.middle.diffs.diffCount || 0)
    + (item.window && item.window.diffs.diffCount || 0), 0);
  const report = {
    experiment: 'pb-middle-aggregate-array-vs-set',
    market,
    details: '只读对照；默认现役 SQL 仍为 array。diffs 必须为 0，且 set 的实测耗时/临时块有收益才允许切换。',
    totals: { diffCount: totalDiffs, dates: perDate.length, instruments: instrumentIds.length },
    dates: perDate,
    measuredAt: new Date().toISOString(),
    database: process.env.PGDATABASE,
  };
  console.log(JSON.stringify(report, null, 2));
  if (totalDiffs !== 0) process.exitCode = 2;
}

main()
  .catch(error => {
    console.error('[experiment-pb] 失败：', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });

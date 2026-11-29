#!/usr/bin/env node
// 首批 §3.1.4 对照实验：年度分红 CTE `ca.*` vs 窄列投影（保留原始历史窗口）。
//
// 只读：SELECT / EXPLAIN (ANALYZE, BUFFERS)；不写业务表、不连接生产库。
// 默认现役仍为 all；只有全量逐公司逐财年 diff=0（含跨财年去重、零分红、币种、缺金额）
// 且实测有收益，才允许另开变更切换默认投影。
//
// 用法（PGDATABASE 名必须含 test）：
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

function guardDatabase() {
  const name = String(process.env.PGDATABASE || '');
  if (!/test/i.test(name)) {
    throw new Error(`拒绝运行：PGDATABASE=${name || '(空)'} 未包含 test 标识，不能把实验跑在业务库`);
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
  return { count: list.length, min: Math.round(list[0]), p50: Math.round(at(0.5)), p95: Math.round(at(0.95)), max: Math.round(list[list.length - 1]) };
}

function normalizedYears(list) {
  return (list || []).map(row => ({
    year: Number(row.year),
    dividend: row.dividend === null || row.dividend === undefined ? null : Number(row.dividend),
    eventCount: row.eventCount,
    dividendKnown: row.dividendKnown === true,
    dividendCurrencies: [...(row.dividendCurrencies || [])].map(String).sort(),
    dividendCurrencyUnknown: row.dividendCurrencyUnknown === true,
    amountBasis: row.amountBasis || null,
    dividendBasis: row.dividendBasis || null,
  })).sort((a, b) => a.year - b.year);
}

function diffMaps(left, right) {
  const keys = new Set([...left.keys(), ...right.keys()]);
  const diffs = [];
  let comparedYears = 0;
  for (const key of keys) {
    const a = normalizedYears(left.get(key));
    const b = normalizedYears(right.get(key));
    comparedYears += Math.max(a.length, b.length);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      const byYear = new Map(a.map(row => [row.year, row]));
      const other = new Map(b.map(row => [row.year, row]));
      const years = new Set([...byYear.keys(), ...other.keys()]);
      for (const year of years) {
        if (JSON.stringify(byYear.get(year)) !== JSON.stringify(other.get(year))) {
          diffs.push({ companyId: key, year, all: byYear.get(year) || null, narrow: other.get(year) || null });
        }
      }
    }
  }
  return { companies: keys.size, comparedYears, diffCount: diffs.length, diffs: diffs.slice(0, 50) };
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

async function main() {
  guardDatabase();
  const options = parseArgs(process.argv.slice(2));
  const market = options.market;
  const { rows: dateRow } = await pool.query(`
    SELECT MAX(v.trade_date)::text AS max_date
      FROM market.daily_valuations v
      JOIN core.instruments i ON i.instrument_id = v.instrument_id
     WHERE i.market = $1`, [market]);
  const asOfDate = options.asOf || (dateRow[0] && dateRow[0].max_date);
  if (!asOfDate) throw new Error(`隔离库没有 ${market} 估值日期`);

  const universe = await repo.loadUniverse({ market, asOfDate });
  let companyIds = Array.from(new Set(universe.map(item => Number(item.company_id)).filter(Number.isFinite)));
  if (options.companyLimit) companyIds = companyIds.slice(0, options.companyLimit);
  if (!companyIds.length) throw new Error(`隔离库没有 ${market} 公司`);

  const availableBefore = service.knowledgeCutoffFor(market, asOfDate);
  const params = { companyIds, asOfDate, availableBefore, market };
  const allQuery = repo.buildAnnualDividendsSql(market, 'all');
  const narrowQuery = repo.buildAnnualDividendsSql(market, 'narrow');

  const all = await repo.loadAnnualDividends(params, pool, { projection: 'all' });
  const narrow = await repo.loadAnnualDividends(params, pool, { projection: 'narrow' });
  const diffs = diffMaps(all, narrow);

  const timings = { all: [], narrow: [] };
  for (let index = 0; index < options.iterations; index += 1) {
    for (const projection of ['all', 'narrow']) {
      timings[projection].push((await timeIt(() => repo.loadAnnualDividends(params, pool, { projection }))).ms);
    }
  }

  const report = {
    experiment: 'annual-dividends-all-columns-vs-narrow',
    market,
    asOfDate,
    availableBefore,
    companies: companyIds.length,
    totals: { diffCount: diffs.diffCount, comparedYears: diffs.comparedYears },
    diffs: diffs.diffs,
    timings: { all: summarize(timings.all), narrow: summarize(timings.narrow) },
    explain: {
      all: await explain(allQuery.text, [companyIds, asOfDate, availableBefore || null]),
      narrow: await explain(narrowQuery.text, [companyIds, asOfDate, availableBefore || null]),
    },
    details: '历史窗口完全保留，不实施固定 13 年裁剪；窄列必须与现行 CTE 实际引用一致（含 currency_code、action_id）。',
    measuredAt: new Date().toISOString(),
    database: process.env.PGDATABASE,
  };
  console.log(JSON.stringify(report, null, 2));
  if (diffs.diffCount !== 0) process.exitCode = 2;
}

main()
  .catch(error => {
    console.error('[experiment-dividend] 失败：', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });

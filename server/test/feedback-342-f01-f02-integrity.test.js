// 反馈 F-01 / F-02 回归：数据完整性门控必须覆盖季度、实时、缓存与覆盖口径本身。
// 使用独立迁移测试库（不触碰 portfolio_test），走真实服务、真实 SQL、真实发布表。
'use strict';
const assert = require('assert');
const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

const TARGET = '2026-09-30';
const PREV = '2026-09-29';

function adminConfig() {
  return {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || '',
    database: process.env.PGDATABASE || 'portfolio',
  };
}

async function insertStock(client, code, name) {
  const { rows } = await client.query(
    `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,raw_data)
     VALUES($1,$2,'stock','CN','SSE','CNY',DATE '2015-01-05','{}'::jsonb) RETURNING instrument_id`,
    [code, name],
  );
  const instrumentId = Number(rows[0].instrument_id);
  const company = await client.query(
    `INSERT INTO core.companies(legal_name,short_name,country_code) VALUES($1,$2,'CN') RETURNING company_id`,
    [`${name}股份有限公司`, name],
  );
  await client.query(
    `INSERT INTO core.company_instruments(company_id,instrument_id,relation_type) VALUES($1,$2,'issued_by')`,
    [company.rows[0].company_id, instrumentId],
  );
  return instrumentId;
}

async function main() {
  const admin = new Client(adminConfig());
  await admin.connect();
  const tmpDb = 'portfolio_test_f01_' + Date.now();
  try {
    await require('./helpers/migrated-database').createMigratedDatabase(admin, tmpDb);
    process.env.PGDATABASE = tmpDb;
    delete process.env.DATABASE_URL;
    process.env.STOCK_SELECTION_REALTIME = '1';
    const { pool } = require('../db');
    const readiness = require('../services/stockSelectionReadiness');
    const service = require('../services/stockSelectionService');
    const repo = require('../repositories/stockSelectionRepository');
    service.resetScreenStateForTests();

    const source = await pool.query("SELECT source_id FROM ops.data_sources WHERE source_code='tushare'");
    const tushare = source.rows[0].source_id;
    const official = (await pool.query("SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official'")).rows[0].source_id;

    // 交易日历：季度末与前一交易日（目标日解析与覆盖率比较用）
    for (const day of [PREV, TARGET]) {
      await pool.query(`INSERT INTO market.trade_calendar(exchange,trade_date,is_open) VALUES('SSE',$1::date,true)`, [day]);
    }
    const codes = ['990001.SH', '990002.SH', '990003.SH', '990004.SH'];
    const ids = [];
    for (let i = 0; i < codes.length; i += 1) ids.push(await insertStock(pool, codes[i], `门控夹具${i + 1}`));
    // 估值：四只都有当日有效估值；行情：只有前两只有当日行情，第三只只有前一天行情，第四只没有行情 → 覆盖率 50%
    for (const id of ids) {
      await pool.query(
        `INSERT INTO market.daily_valuations(instrument_id,trade_date,source_id,pe_ttm,pb,total_market_cap,currency_code)
         VALUES($1,$2::date,$3,8.5,1.2,10000000000,'CNY')`, [id, TARGET, tushare]);
    }
    await pool.query(
      `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close,volume) VALUES
       ($1,$3::date,$4,10,1000),($2,$3::date,$4,20,1000),($5,$6::date,$4,30,1000)`,
      [ids[0], ids[1], TARGET, tushare, ids[2], PREV]);
    for (const dataset of ['stock_daily', 'stock_valuation', 'stock_suspend_calendar']) {
      await pool.query(
        `INSERT INTO ops.dataset_partitions(dataset_code,scope_key,partition_key,status,is_stale,row_count,diagnostics,published_at)
         VALUES($1,'CN',$2::date,'published',false,$3,$4::jsonb,now())`,
        [dataset, TARGET, dataset === 'stock_suspend_calendar' ? 0 : 2,
          JSON.stringify({ quality_status: 'passed', query_status: 'success', partition_row_count: dataset === 'stock_suspend_calendar' ? 0 : 2 })]);
    }

    // ---------- F-02：覆盖口径 ----------
    let coverage = await repo.loadCnDailyCoverage({ asOfDate: TARGET });
    eq(coverage.rosterCount, 4, '应有股票名单必须是 4 只夹具');
    eq(coverage.barCount, 2, '当日有行情只算 2 只');
    eq(coverage.unexplainedMissingCount, 2, '未解释缺口 = 应有 − 有行情（无停牌豁免）');
    eq(coverage.barWithoutValuationCount, 0, '有行情且有估值时估值缺口为 0');
    eq(coverage.previousBarCount, 1, '前一日行情数必须只在同一应有名单内按证券去重（第三只 1 只）');

    let estimate = await readiness.assessPeriodReadiness({ market: 'CN', periodType: 'day', asOfDate: TARGET });
    eq(estimate.ready, false, '覆盖率 50% 必须判未就绪');
    ok(estimate.missingDomains.includes('cn_daily_bars'), '必须给出 cn_daily_bars 缺失域');

    // ---------- F-01：季度选股三策略都必须被拦下且不发布 ----------
    const before = await pool.query('SELECT COUNT(*)::int AS c FROM analytics.stock_selection_runs');
    const pubBefore = await pool.query('SELECT COUNT(*)::int AS c FROM analytics.stock_selection_publications');
    const quarterlyPlans = [
      ['投资要义 V1', undefined],
      ['投资要义 V2', service.RULES_V2.STRATEGY_CODE_V2],
      ['格雷厄姆', 'graham_net_net_v1'],
    ];
    for (const [label, strategyCode] of quarterlyPlans) {
      const res = await service.runQuarterly({ market: 'CN', quarter: '2026Q3', strategyCode });
      eq(res.status, 'not_ready', `${label} 季度选股在缺数据时必须返回 not_ready`);
      eq(res.published, false, `${label} 不得发布正式组合`);
      eq(res.selectedCount, 0, `${label} 不得给出入选股票`);
    }
    const after = await pool.query('SELECT COUNT(*)::int AS c FROM analytics.stock_selection_runs');
    const pubAfter = await pool.query('SELECT COUNT(*)::int AS c FROM analytics.stock_selection_publications');
    eq(Number(after.rows[0].c), Number(before.rows[0].c), '缺数据时不得写入任何季度批次');
    eq(Number(pubAfter.rows[0].c), Number(pubBefore.rows[0].c), '缺数据时正式发布指针不得变化');

    // ---------- F-01：实时筛选不返回正常组合、不写缓存 ----------
    const screenRes = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
    eq(screenRes.status, 'not_ready', '实时筛选在缺数据时必须返回 not_ready');
    eq(screenRes.candidates.length, 0, '缺数据时不得返回候选股票');
    eq(screenRes.portfolio.members.length, 0, '缺数据时不得返回正常组合');
    eq(screenRes.summary.rosterCount, 4, '缺数据时仍必须保留真实原始股票数');
    ok(screenRes.cache.cacheable === false, '缺数据时结果不得缓存');
    const screenAgain = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
    eq(screenAgain.cache.hit, false, '缺数据结果不得命中正常缓存');

    // 已存在缓存也必须重新校验：先按当前水位写入一份「正常结果」缓存，再请求一次，数据不完整时不得命中。
    const cacheMod = require('../application/stockSelection/realtimeCache');
    const wm = await repo.loadSelectionPartitionWatermark({
      market: 'CN', asOfDate: TARGET, datasetCodes: cacheMod.SCREEN_PARTITION_DATASETS.CN,
    });
    const seededKey = `CN:investment_essentials_adapted_v1:${TARGET}:${wm}`;
    const seedWrite = cacheMod.writeScreenCache(seededKey, {
      market: 'CN', asOfDate: TARGET, strategyCode: 'investment_essentials_adapted_v1',
      quality: { universeCount: 4, passed: 4, rosterCount: 4 }, coverage: { universeCount: 4 },
      valuation: null, gate: { eligible: true }, rows: [], portfolio: { members: [] },
      computedAt: new Date().toISOString(), industryIdentityCounts: [],
    }, 'CN');
    ok(seedWrite && seedWrite.stored !== false, '夹具缓存必须写入成功');
    const cachedAttempt = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
    eq(cachedAttempt.status, 'not_ready', '即使存在正常结果缓存，数据不完整时也必须返回 not_ready');
    ok(!cachedAttempt.cache || cachedAttempt.cache.hit === false, '数据不完整时不得命中正常缓存');

    // ---------- F-02 ② 同口径去重：前一日同一证券多一个来源不得算成多只、更不得误报缩水 ----------
    await pool.query(
      `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close,volume) VALUES($1,$2::date,$3,30,1000)`,
      [ids[2], PREV, official]);
    coverage = await repo.loadCnDailyCoverage({ asOfDate: TARGET });
    eq(coverage.previousBarCount, 1, '前一日同证券多来源仍只按 1 只统计');

    // ---------- F-02 ② 估值完整性：行情齐全但估值几乎全缺时必须判未就绪 ----------
    // 先补齐当日行情让行情覆盖达标。
    await pool.query(
      `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close,volume) VALUES
       ($1,$3::date,$4,30,1000),($2,$3::date,$4,40,1000)`,
      [ids[2], ids[3], TARGET, tushare]);
    estimate = await readiness.assessPeriodReadiness({ market: 'CN', periodType: 'day', asOfDate: TARGET });
    eq(estimate.ready, true, '行情与估值齐全、停牌为 0 时必须就绪');
    await pool.query(
      `DELETE FROM market.daily_valuations WHERE trade_date=$1::date AND instrument_id = ANY($2::bigint[])`,
      [TARGET, ids.slice(1)]);
    estimate = await readiness.assessPeriodReadiness({ market: 'CN', periodType: 'day', asOfDate: TARGET });
    eq(estimate.ready, false, '有行情但 75% 没有当日有效估值时必须判未就绪');
    ok(estimate.missingDomains.includes('cn_valuation'), '必须给出 cn_valuation 缺失域');

    // ---------- F-02 ③ 行情全缺时仍必须保留真实原始股票数与未评估口径 ----------
    await pool.query('DELETE FROM market.daily_bars WHERE trade_date = ANY($1::date[])', [[PREV, TARGET]]);
    coverage = await repo.loadCnDailyCoverage({ asOfDate: TARGET });
    eq(coverage.rosterCount, 4, '清空全部行情后应有股票名单仍必须是 4 只');
    eq(coverage.barCount, 0, '清空全部行情后当日有行情为 0');
    const emptyComputed = await service.computeSelection({
      market: 'CN', asOfDate: TARGET, strategyCode: service.STRATEGY_CODES[0], writeUniverseArtifact: false,
    });
    eq(emptyComputed.universe.length, 0, '无行情时没有可评估股票');
    eq(Number(emptyComputed.quality.rosterCount), 4, '无行情时空池也必须保留真实原始股票数');
    eq(Number(emptyComputed.quality.unavailableCount), 4, '无行情时暂不可评估数必须等于原始股票数');
    eq(Number(emptyComputed.coverage.rosterCount), 4, '覆盖摘要也必须保留原始股票数');
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${tmpDb}"`).catch(() => {});
    await admin.end().catch(() => {});
  }
}

main().then(() => {
  console.log(`OK feedback-342-f01-f02-integrity: ${checks} 项完整性门控与覆盖口径通过`);
  process.exit(0);
}).catch((error) => {
  console.error(error && (error.stack || error.message));
  process.exit(1);
});

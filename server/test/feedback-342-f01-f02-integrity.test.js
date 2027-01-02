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
    // 本夹具不构造 PB 月度投影数据，走原始估值表查询（与生产投影路径同一覆盖语义）。
    process.env.PB_PROJECTION_READ_ENABLED = '0';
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
    // 市场指数估值：让质量门控可入（否则季度只能得到 market_pb_missing，无法验证「通过时确实会发布」）。
    await pool.query(
      `INSERT INTO market.index_valuation_history(index_code,valuation_method,trade_date,close,pe_ttm,pb,source_code)
       VALUES('000985','market_cap_weighted',$1::date,6000,15,1.5,'lixinger_official') ON CONFLICT DO NOTHING`, [TARGET]);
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

    // ---------- 第二轮 F-01/F-02：并发撤回分区/删行情时，所有正式入口必须在提交前终止 ----------
    // 周度目标日解析需要整周交易日历（10-01、10-02 休市，使本周最后开市日 = TARGET）。
    for (const [day, isOpen] of [['2026-09-28', true], ['2026-10-01', false], ['2026-10-02', false], ['2026-10-03', false], ['2026-10-04', false]]) {
      await pool.query(
        `INSERT INTO market.trade_calendar(exchange,trade_date,is_open) VALUES('SSE',$1::date,$2)
         ON CONFLICT (exchange,trade_date) DO UPDATE SET is_open=EXCLUDED.is_open`, [day, isOpen]);
    }
    const resetReady = async () => {
      await pool.query('DELETE FROM market.daily_bars WHERE trade_date = $1::date', [TARGET]);
      await pool.query(
        `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close,volume)
         SELECT x, $2::date, $3, 10, 1000 FROM unnest($1::bigint[]) AS x`, [ids, TARGET, tushare]);
      await pool.query('DELETE FROM market.daily_valuations WHERE trade_date = $1::date', [TARGET]);
      await pool.query(
        `INSERT INTO market.daily_valuations(instrument_id,trade_date,source_id,pe_ttm,pb,total_market_cap,currency_code)
         SELECT x, $2::date, $3, 8.5, 1.2, 10000000000, 'CNY' FROM unnest($1::bigint[]) AS x`, [ids, TARGET, tushare]);
      await pool.query(
        `UPDATE ops.dataset_partitions SET status='published', is_stale=false, row_count=4,
           diagnostics=jsonb_build_object('quality_status','passed','query_status','success','partition_row_count',4)
         WHERE scope_key='CN' AND partition_key=$1::date AND dataset_code = ANY($2::text[])`,
        [TARGET, ['stock_daily', 'stock_valuation']]);
    };
    const breaker = new Client({ ...adminConfig(), database: tmpDb });
    await breaker.connect();
    // 另一个数据库连接提交：分区撤回为 partial_published 并删除后两只股票当日行情（真实并发场景）。
    const breakData = async () => {
      await breaker.query('BEGIN');
      await breaker.query(
        `UPDATE ops.dataset_partitions SET status='partial_published', row_count=2,
           diagnostics = diagnostics || '{"quality_status":"partial"}'::jsonb
         WHERE dataset_code='stock_daily' AND scope_key='CN' AND partition_key=$1::date`, [TARGET]);
      await breaker.query('DELETE FROM market.daily_bars WHERE trade_date=$1::date AND instrument_id = ANY($2::bigint[])',
        [TARGET, [ids[2], ids[3]]]);
      await breaker.query('COMMIT');
    };
    const breakPartitionOnly = async () => {
      await breaker.query(
        `UPDATE ops.dataset_partitions SET status='partial_published',
           diagnostics = diagnostics || '{"quality_status":"partial"}'::jsonb
         WHERE dataset_code='stock_daily' AND scope_key='CN' AND partition_key=$1::date`, [TARGET]);
    };
    const realAssess = readiness.assessPeriodReadiness;
    let assessCalls = 0;
    let armed = null;
    readiness.assessPeriodReadiness = async (args) => {
      const result = await realAssess(args);
      assessCalls += 1;
      if (armed && assessCalls === armed.at) {
        const fn = armed.fn;
        armed = null;
        await fn();
      }
      return result;
    };
    const armBreak = (at, fn) => { assessCalls = 0; armed = { at, fn }; };
    const countRuns = async () => Number((await pool.query('SELECT COUNT(*)::int AS c FROM analytics.stock_selection_runs')).rows[0].c);
    const countPubs = async () => Number((await pool.query('SELECT COUNT(*)::int AS c FROM analytics.stock_selection_publications')).rows[0].c);
    try {
      // 1) 季度三策略：第 2 次检查返回 ready 后另一连接撤回并删行情 → 必须在提交前终止，发布表不动。
      for (const [label, strategyCode] of quarterlyPlans) {
        await resetReady();
        const runsBefore = await countRuns();
        const pubsBefore = await countPubs();
        armBreak(2, breakData);
        const res = await service.runQuarterly({ market: 'CN', quarter: '2026Q3', strategyCode });
        eq(res.status, 'not_ready', `${label}：计算期间数据被撤回后季度选股必须返回 not_ready`);
        eq(res.published, false, `${label}：不得发布正式组合`);
        eq(res.runId, null, `${label}：不得留下正式批次`);
        ok(assessCalls >= 3, `${label}：必须在计算后/发布前再次复核数据完整性`);
        eq(await countRuns(), runsBefore, `${label}：并发撤回后不得新增季度批次`);
        eq(await countPubs(), pubsBefore, `${label}：并发撤回后正式发布指针不得变化`);
      }

      // 2) 日度/周度三策略：同样在计算期间被撤回 → not_ready、无新批次、无发布指针变化。
      for (const periodType of ['day', 'week']) {
        for (const [label, strategyCode] of quarterlyPlans) {
          await resetReady();
          const runsBefore = await countRuns();
          const pubsBefore = await countPubs();
          armBreak(2, breakData);
          const input = periodType === 'day'
            ? { market: 'CN', periodType: 'day', targetDate: TARGET, strategyCode }
            : { market: 'CN', periodType: 'week', periodKey: 'W:2026-09-28', strategyCode };
          const res = await service.runPeriodic(input);
          eq(res.status, 'not_ready', `${label} ${periodType}：计算期间数据被撤回后必须返回 not_ready`);
          eq(res.published, false, `${label} ${periodType}：不得发布正式组合`);
          eq(res.runId, null, `${label} ${periodType}：不得留下正式批次`);
          eq(await countRuns(), runsBefore, `${label} ${periodType}：不得新增批次`);
          eq(await countPubs(), pubsBefore, `${label} ${periodType}：发布指针不得变化`);
        }
      }

      // 3) 对照组：只把分区撤回为 partial_published（行情仍在）同样必须拦截。
      await resetReady();
      {
        const runsBefore = await countRuns();
        armBreak(2, breakPartitionOnly);
        const res = await service.runPeriodic({ market: 'CN', periodType: 'day', targetDate: TARGET, strategyCode: undefined });
        eq(res.status, 'not_ready', '只撤回分区（不删行情）也必须拦截发布');
        eq(await countRuns(), runsBefore, '只撤回分区时不得新增批次');
      }

      // 4) 实时筛选：第 1 次检查后数据被撤回 → 不返回组合/候选、不写缓存；并保留真实原始股票数（F-02）。
      await resetReady();
      service.resetScreenStateForTests();
      armBreak(1, breakData);
      const rt = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
      eq(rt.status, 'not_ready', '实时筛选计算期间数据被撤回必须返回 not_ready');
      eq(rt.candidates.length, 0, '实时筛选不得返回候选股票');
      eq(rt.portfolio.members.length, 0, '实时筛选不得返回正常组合');
      eq(rt.summary.rosterCount, 4, '分区撤回为 partial_published 后仍必须保留真实原始股票数（不能报 0）');
      eq(rt.coverage.rosterCount, 4, '覆盖摘要也必须保留原始股票数');
      ok(rt.summary.missingDomains.length > 0, '必须回传真实缺失域');
      ok(rt.cache.cacheable === false, '失效结果不得写入正常缓存');
      const rtAgain = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
      eq(rtAgain.cache.hit, false, '失效结果不得命中长缓存');

      // 5) F-02：估值缺失（行情齐全）必须单独归因 cn_valuation，不能解释成缺行情。
      await resetReady();
      await pool.query('DELETE FROM market.daily_valuations WHERE trade_date=$1::date AND instrument_id = ANY($2::bigint[])',
        [TARGET, ids.slice(1)]);
      service.resetScreenStateForTests();
      const valuationBlocked = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
      eq(valuationBlocked.status, 'not_ready', '估值缺口超限时实时筛选必须未就绪');
      ok(valuationBlocked.missingDomains.includes('cn_valuation'), '必须明确给出 cn_valuation 缺失域');
      ok(!valuationBlocked.missingDomains.includes('cn_daily_bars'), '行情齐全时不得误报缺行情');
      eq(valuationBlocked.summary.rosterCount, 4, '估值缺口时仍保留真实原始股票数');

      // 6) 数据恢复后，门控放行且正常发布（证明拦截只针对失效窗口）。
      await resetReady();
      armed = null;
      const recovered = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
      ok(recovered.status !== 'not_ready', '数据恢复完整后实时筛选应能正常计算（不再返回 not_ready）');

      // ---------- 第三轮 F-01：最后一次复核之后、提交等待期间的并发撤回也必须拦截 ----------
      // 用第二连接对正式发布表取 SHARE 表锁，让发布写入真实等待；等待期间另一事务撤回分区并删行情提交。
      const breakerPid = Number((await breaker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const breakInOpenTx = async () => {
        await breaker.query(
          `UPDATE ops.dataset_partitions SET status='partial_published', row_count=2,
             diagnostics = diagnostics || '{"quality_status":"partial"}'::jsonb
           WHERE dataset_code='stock_daily' AND scope_key='CN' AND partition_key=$1::date`, [TARGET]);
        await breaker.query('DELETE FROM market.daily_bars WHERE trade_date=$1::date AND instrument_id = ANY($2::bigint[])',
          [TARGET, [ids[2], ids[3]]]);
      };
      const waitBlockedByBreaker = async () => {
        for (let i = 0; i < 100; i += 1) {
          const { rows } = await pool.query(
            `SELECT COUNT(*)::int AS c FROM pg_stat_activity
              WHERE $1 = ANY(pg_blocking_pids(pid)) AND pid <> pg_backend_pid()`, [breakerPid]);
          if (Number(rows[0].c) > 0) return true;
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        return false;
      };
      for (const periodType of ['quarter', 'day', 'week']) {
        for (const [label, strategyCode] of quarterlyPlans) {
          await resetReady();
          const runsBefore = await countRuns();
          const pubsBefore = await countPubs();
          await breaker.query('BEGIN');
          await breaker.query('LOCK TABLE analytics.stock_selection_publications IN SHARE MODE');
          const pending = periodType === 'quarter'
            ? service.runQuarterly({ market: 'CN', quarter: '2026Q3', strategyCode })
            : (periodType === 'day'
              ? service.runPeriodic({ market: 'CN', periodType: 'day', targetDate: TARGET, strategyCode })
              : service.runPeriodic({ market: 'CN', periodType: 'week', periodKey: 'W:2026-09-28', strategyCode }));
          const blocked = await waitBlockedByBreaker();
          ok(blocked, `${label} ${periodType}：正式发布写入必须真实等待到发布表锁`);
          await breakInOpenTx();
          await breaker.query('COMMIT');
          const res = await pending;
          eq(res.status, 'not_ready', `${label} ${periodType}：提交等待期间被撤回必须判未就绪`);
          eq(res.published, false, `${label} ${periodType}：提交等待期间被撤回不得发布`);
          eq(await countRuns(), runsBefore, `${label} ${periodType}：不得留下新季度/日批次`);
          eq(await countPubs(), pubsBefore, `${label} ${periodType}：正式发布表不得新增记录`);
        }
      }

      // ---------- 第三轮 F-01：计算过程中行情被撤回又恢复，仍必须按版本变化作废本次结果 ----------
      const origLoadUniverse = repo.loadUniverse;
      let beforeLoadUniverse = null;
      let afterLoadUniverse = null;
      repo.loadUniverse = async (...args) => {
        if (beforeLoadUniverse) { const fn = beforeLoadUniverse; beforeLoadUniverse = null; await fn(); }
        const rows = await origLoadUniverse.apply(repo, args);
        if (afterLoadUniverse) { const fn = afterLoadUniverse; afterLoadUniverse = null; await fn(); }
        return rows;
      };
      try {
        for (const periodType of ['quarter', 'day', 'week']) {
          for (const [label, strategyCode] of quarterlyPlans) {
            await resetReady();
            const runsBefore = await countRuns();
            const pubsBefore = await countPubs();
            beforeLoadUniverse = breakData;
            afterLoadUniverse = resetReady;
            const res = periodType === 'quarter'
              ? await service.runQuarterly({ market: 'CN', quarter: '2026Q3', strategyCode })
              : (periodType === 'day'
                ? await service.runPeriodic({ market: 'CN', periodType: 'day', targetDate: TARGET, strategyCode })
                : await service.runPeriodic({ market: 'CN', periodType: 'week', periodKey: 'W:2026-09-28', strategyCode }));
            eq(res.status, 'not_ready', `${label} ${periodType}：计算中撤回又恢复也必须作废本次结果`);
            eq(res.published, false, `${label} ${periodType}：不得带着旧版本输入发布`);
            eq(await countRuns(), runsBefore, `${label} ${periodType}：不得留下批次`);
            eq(await countPubs(), pubsBefore, `${label} ${periodType}：发布表不得变化`);
          }
        }

        // 两个并发实时请求共享一次计算；计算中撤回又恢复时，发起者与等待者都必须收到未就绪，且不写缓存。
        await resetReady();
        service.resetScreenStateForTests();
        beforeLoadUniverse = breakData;
        afterLoadUniverse = resetReady;
        const [rtA, rtB] = await Promise.all([
          service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET }),
          service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET }),
        ]);
        eq(rtA.status, 'not_ready', '并发实时发起者必须收到未就绪');
        eq(rtB.status, 'not_ready', '并发实时等待者必须同样收到未就绪');
        eq(rtA.portfolio.members.length + rtB.portfolio.members.length, 0, '失效结果不得返回任何组合成员');
        ok(rtA.cache.cacheable === false && rtB.cache.cacheable === false, '失效结果不得标记可缓存');
        const afterRecovery = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
        ok(afterRecovery.status !== 'not_ready', '恢复并重新请求后实时筛选应正常计算（不命中旧缓存）');
      } finally {
        repo.loadUniverse = origLoadUniverse;
        beforeLoadUniverse = null;
        afterLoadUniverse = null;
      }

      // ---------- 第三轮 F-02：覆盖查询超时/失败时数量是未知，不得显示 0 只或误报缺行情 ----------
      await resetReady();
      service.resetScreenStateForTests();
      const origCoverage = repo.loadCnDailyCoverage;
      repo.loadCnDailyCoverage = async () => { throw new Error('statement timeout'); };
      try {
        const unavailable = await readiness.assessPeriodReadiness({ market: 'CN', periodType: 'day', asOfDate: TARGET });
        eq(unavailable.ready, false, '覆盖查询失败必须判未就绪');
        ok(unavailable.missingDomains.includes('cn_coverage_unavailable'), '必须给出 cn_coverage_unavailable 缺失域');
        ok(!unavailable.missingDomains.includes('cn_daily_bars'), '覆盖查询失败不得冒充已证实缺行情');
        const blockedScreen = await service.screenStocksRealtime({ market: 'CN', asOfDate: TARGET });
        eq(blockedScreen.status, 'not_ready', '覆盖查询失败时实时筛选必须未就绪');
        eq(blockedScreen.summary.rosterCount, null, '数量未知时原始股票数必须为 null 而不是 0');
        eq(blockedScreen.summary.coverageKnown, false, '必须标明覆盖数量未知');
        ok(blockedScreen.missingDomains.includes('cn_coverage_unavailable'), '响应必须带回真实缺失域');
      } finally {
        repo.loadCnDailyCoverage = origCoverage;
      }
    } finally {
      armed = null;
      readiness.assessPeriodReadiness = realAssess;
      await breaker.end().catch(() => {});
    }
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

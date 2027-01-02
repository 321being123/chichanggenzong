// 反馈 F-01 第四轮回归：实时选股缓存 / 预热 / 候选还原必须绑定目标日输入版本。
// 真实独立迁移库 + 真实估值写入函数 + 真实实时筛选与轻量归档还原，不替换就绪检查与计算。
'use strict';
const assert = require('assert');
const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

const AS_OF = '2026-09-30';
const PREV = '2026-09-29';
const CODES = ['699101.SH', '699102.SH', '699103.SH', '699104.SH'];
const V1 = 'investment_essentials_adapted_v1';
const V2 = 'investment_essentials_adapted_v2';

function adminConfig() {
  return {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || '',
    database: process.env.PGDATABASE || 'portfolio',
  };
}

async function seedCalendar(client) {
  // 目标日 2026-09-30 为季度末与周最后交易日：09-28~09-30 开市，10-01/10-02 休市（周与季度目标日都落在 09-30）。
  for (const [day, isOpen] of [['2026-09-28', true], ['2026-09-29', true], ['2026-09-30', true], ['2026-10-01', false], ['2026-10-02', false], ['2026-10-03', false], ['2026-10-04', false]]) {
    await client.query(
      `INSERT INTO market.trade_calendar(exchange,trade_date,is_open) VALUES('SSE',$1::date,$2)
       ON CONFLICT(exchange,trade_date) DO UPDATE SET is_open = EXCLUDED.is_open`, [day, isOpen]);
  }
}

async function seedFixture(client) {
  const source = await client.query(
    `SELECT source_id FROM ops.data_sources WHERE source_code = 'lixinger_official' LIMIT 1`);
  assert.ok(source.rows[0], '隔离库缺少 lixinger_official 数据源');
  const sourceId = source.rows[0].source_id;
  await seedCalendar(client);

  const taxonomy = await client.query(
    `SELECT taxonomy_id FROM core.industry_taxonomies WHERE taxonomy_code='SW2021' LIMIT 1`);
  assert.ok(taxonomy.rows[0], '隔离库缺少 SW2021 行业分类');
  const node = await client.query(
    `INSERT INTO core.industry_nodes(taxonomy_id,industry_code,industry_name,level)
     VALUES($1,$2,'缓存版本测试行业',1) RETURNING industry_node_id`,
    [taxonomy.rows[0].taxonomy_id, 'CACHE_IND']);
  const nodeId = node.rows[0].industry_node_id;

  const stocks = [];
  for (let index = 0; index < CODES.length; index += 1) {
    const code = CODES[index];
    const company = await client.query(
      `INSERT INTO core.companies(legal_name, short_name, country_code, company_type)
       VALUES($1,$2,'CN','listed') RETURNING company_id`,
      [`CACHE${code}`, code]);
    const companyId = Number(company.rows[0].company_id);
    const instrument = await client.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,status)
       VALUES($1,$2,'stock','CN','SSE','CNY',DATE '2010-01-01','listed') RETURNING instrument_id`,
      [code, `CACHE${code}`]);
    const instrumentId = Number(instrument.rows[0].instrument_id);
    await client.query(
      `INSERT INTO core.company_instruments(company_id,instrument_id,relation_type,valid_from)
       VALUES($1,$2,'issued_by','2010-01-01')`, [companyId, instrumentId]);
    await client.query(
      `INSERT INTO core.company_industry_memberships(company_id,industry_node_id,source_id,valid_from,is_current)
       VALUES($1,$2,$3,'2010-01-01',true)`, [companyId, nodeId, sourceId]);
    await client.query(
      `INSERT INTO market.daily_valuations(instrument_id,trade_date,source_id,pb,pe_ttm,total_market_cap,currency_code)
       VALUES($1,$2::date,$3,$4,$5,50000000000,'CNY')`,
      [instrumentId, AS_OF, sourceId, String(1.1 + index * 0.1), String(7 + index)]);
    await client.query(
      `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,open,high,low,close,volume,amount,bar_status,price_adjust,quality_status)
       VALUES($1,$2::date,$3,$4,$4,$4,$4,1000,10000,'terminal','none','passed')`,
      [instrumentId, AS_OF, sourceId, 10 + index]);
    for (let year = 2015; year <= 2025; year += 1) {
      const income = await client.query(
        `INSERT INTO fundamental.financial_reports
           (company_id,report_kind,period_end,period_type,statement_scope,announced_at,source_id,raw_payload,
            source_version,update_flag,is_current_version,report_type)
         VALUES($1,'income',$2::date,'annual','consolidated',$3::date,$4,$5::jsonb,'v1','',true,'1') RETURNING report_id`,
        [companyId, `${year}-12-31`, `${year + 1}-03-31`, sourceId, JSON.stringify({ ts_code: code })]);
      await client.query(
        `INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated)
         VALUES($1,'income','net_profit_parent',1000000000,'CNY','CNY','src_field',false)`, [income.rows[0].report_id]);
      await client.query(
        `INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated)
         VALUES($1,'balance','equity_parent',50000000000,'CNY','CNY','src_field',false)`, [income.rows[0].report_id]);
      const balance = await client.query(
        `INSERT INTO fundamental.financial_reports
           (company_id,report_kind,period_end,period_type,statement_scope,announced_at,source_id,raw_payload,
            source_version,update_flag,is_current_version,report_type)
         VALUES($1,'balance',$2::date,'annual','consolidated',$3::date,$4,$5::jsonb,'v1','',true,'1') RETURNING report_id`,
        [companyId, `${year}-12-31`, `${year + 1}-03-31`, sourceId, JSON.stringify({ ts_code: code })]);
      await client.query(
        `INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated)
         VALUES($1,'balance','total_assets',10000000000,'CNY','CNY','src_field',false)`, [balance.rows[0].report_id]);
      await client.query(
        `INSERT INTO fundamental.financial_facts(report_id,statement_type,metric_code,numeric_value,unit_code,currency_code,source_field,is_calculated)
         VALUES($1,'balance','total_liabilities',6000000000,'CNY','CNY','src_field',false)`, [balance.rows[0].report_id]);
      await client.query(
        `INSERT INTO fundamental.corporate_actions
           (instrument_id,action_type,fiscal_period_end,announced_at,ex_date,status,cash_per_share_pre_tax,
            stock_dividend_ratio,capitalization_ratio,total_cash_amount,currency_code,source_id,source_key)
         VALUES($1,'dividend',$2::date,$3::date,$4::date,'实施',0.5,0,0,100000000,'CNY',$5,$6)`,
        [instrumentId, `${year}-12-31`, `${year + 1}-05-01`, `${year + 1}-06-15`, sourceId,
          `CACHE-DIV-${instrumentId}-${year}`]);
    }
    stocks.push({ code, companyId, instrumentId });
  }
  await client.query(
    `INSERT INTO market.index_valuation_history(index_code,valuation_method,trade_date,close,pe_ttm,pb,source_code)
     VALUES('000985','market_cap_weighted',$1::date,6000,15,1.5,'lixinger_official')
     ON CONFLICT DO NOTHING`, [AS_OF]);
  for (const dataset of ['stock_daily', 'stock_valuation', 'stock_suspend_calendar']) {
    await client.query(
      `INSERT INTO ops.dataset_partitions(dataset_code,scope_key,partition_key,status,is_stale,row_count,diagnostics,published_at,data_as_of)
       VALUES($1,'CN',$2::date,'published',false,$3,$4::jsonb,now(),$2::date)
       ON CONFLICT(dataset_code,scope_key,partition_key) DO UPDATE
         SET status='published', is_stale=false, row_count=EXCLUDED.row_count, diagnostics=EXCLUDED.diagnostics,
             published_at=now(), updated_at=now()`,
      [dataset, AS_OF, dataset === 'stock_suspend_calendar' ? 0 : 4,
        JSON.stringify({ quality_status: 'passed', query_status: 'success', partition_row_count: dataset === 'stock_suspend_calendar' ? 0 : 4 })]);
  }
  return { sourceId, stocks };
}

async function main() {
  const admin = new Client(adminConfig());
  await admin.connect();
  const tmpDb = 'portfolio_test_cachever_' + Date.now();
  try {
    await require('./helpers/migrated-database').createMigratedDatabase(admin, tmpDb);
    process.env.PGDATABASE = tmpDb;
    delete process.env.DATABASE_URL;
    process.env.STOCK_SELECTION_REALTIME = '1';
    const { pool } = require('../db');
    const service = require('../services/stockSelectionService');
    const repo = require('../repositories/stockSelectionRepository');
    const store = require('../services/convertibleBondAnalysisStore');
    const PERIODS = require('../services/stockSelectionPeriods');
    service.resetScreenStateForTests();

    const { sourceId, stocks } = await seedFixture(pool);
    const ids = stocks.map(item => item.instrumentId);
    const instrumentMap = new Map(stocks.map(item => [item.code, item.instrumentId]));
    const targetId = stocks[0].instrumentId;
    // 十年 PB 窗口走月度投影（与生产同一读取路径）。
    const pbProjectionRepository = require('../repositories/pbProjectionRepository');
    await pbProjectionRepository.rebuildProjectionRange({
      market: 'CN', fromDate: '2016-09-30', toDate: AS_OF,
      months: pbProjectionRepository.monthsBetween('2016-09-30', AS_OF), instrumentIds: ids,
    }, pool);

    // 估值写入（同源同日覆盖）：走真实写入函数，触发器会递增目标日输入版本。
    const writeValuation = async (pb, pe, client = pool) => {
      const res = await store.saveFullStockMarketPartition(client, instrumentMap, [], [{
        ts_code: CODES[0], trade_date: AS_OF, pb, pe_ttm: pe, total_mv: 5000000, circ_mv: 3000000,
      }], sourceId, [], { expectedTradeDate: AS_OF });
      eq(res.valuations, 1, `估值更正必须真实落库（pb=${pb}）`);
      const dbVal = await client.query(
        `SELECT pb::float8 AS pb, pe_ttm::float8 AS pe FROM market.daily_valuations
          WHERE instrument_id=$1 AND trade_date=$2::date AND source_id=$3`, [targetId, AS_OF, sourceId]);
      eq(Number(dbVal.rows[0].pb), Number(pb), `数据库回读 PB 必须为 ${pb}`);
      eq(Number(dbVal.rows[0].pe), Number(pe), `数据库回读 PE 必须为 ${pe}`);
    };

    const rejectValue = async (pb, pe) => {
      // 另一个数据库连接：同一事务更正估值并重新发布估值分区（模拟真实并发重发）。
      const breaker = new Client({ ...adminConfig(), database: tmpDb });
      await breaker.connect();
      try {
        await breaker.query('BEGIN');
        await store.saveFullStockMarketPartition(breaker, instrumentMap, [], [{
          ts_code: CODES[0], trade_date: AS_OF, pb, pe_ttm: pe, total_mv: 5000000, circ_mv: 3000000,
        }], sourceId, [], { expectedTradeDate: AS_OF });
        await breaker.query(
          `UPDATE ops.dataset_partitions SET updated_at=now(), published_at=now(),
             diagnostics = diagnostics || '{"re_published":true}'::jsonb
           WHERE dataset_code='stock_valuation' AND scope_key='CN' AND partition_key=$1::date`, [AS_OF]);
        await breaker.query('COMMIT');
      } finally {
        await breaker.end().catch(() => {});
      }
    };

    const dateVersionOf = async () => {
      const r = await pool.query(
        `SELECT COALESCE(SUM(version),0)::bigint AS total FROM ops.selection_input_date_versions
          WHERE scope='CN' AND trade_date <= $1::date`, [AS_OF]);
      return String(r.rows[0].total);
    };
    const publicationCount = async () => Number((await pool.query(
      'SELECT COUNT(*)::int AS c FROM analytics.stock_selection_publications')).rows[0].c);
    const memberCodes = (res) => (res.portfolio && res.portfolio.members ? res.portfolio.members : [])
      .map(item => String(item.code || item)).sort();
    const candidateOf = (res, code) => (res.candidates || []).find(item => String(item.code) === code) || null;

    // 先出正式轻量归档日批次（后续 getCandidates 走实时引擎还原）。
    const dailyInput = {
      market: 'CN', asOfDate: AS_OF, runKind: 'daily', periodType: 'day',
      periodKey: PERIODS.periodKeyOf('day', AS_OF), strategyCode: V2, positionRatio: 1,
    };
    const daily = await service.computeAndPersist(dailyInput);
    ok(daily && daily.runId, '正式轻量归档日批次必须生成');
    // 此后实时筛选与缓存失效全程不得改动正式发布指针。
    const pubsBefore = await publicationCount();

    // ---------- 1) 初始筛选：PB 1.1 / PE 7 全部入选，二次命中缓存 ----------
    const screenV2 = () => service.screenStocksRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode: V2, limit: 200 });
    const first = await screenV2();
    eq(first.cache.hit, false, '首次实时筛选必须冷计算');
    eq(first.portfolio.members.length, 4, '初始估值下 4 只夹具必须全部入选');
    ok(memberCodes(first).includes('699101.SH'), '699101.SH 初始必须入选');
    const firstCand = candidateOf(first, '699101.SH');
    ok(firstCand, '首屏候选必须包含 699101.SH');
    eq(Number(firstCand.currentPb), 1.1, '候选当前 PB 必须为 1.1');
    eq(Number(firstCand.currentPe), 7, '候选当前 PE 必须为 7');
    const second = await screenV2();
    eq(second.cache.hit, true, '数据未变时二次调用必须命中缓存');
    ok(memberCodes(second).includes('699101.SH'), '缓存命中结果仍包含 699101.SH');
    // 个股详情与轻量归档候选还原（改数据前的基线）
    const detailBefore = await service.screenStockRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode: V2, code: '699101.SH' });
    eq(Number(detailBefore.candidate.currentPb), 1.1, '改数据前个股详情当前 PB 必须为 1.1');
    const candBefore = await service.getCandidates({ runId: daily.runId, limit: 200, offset: 0 });
    const restoreBefore = candBefore.rows.find(row => row.code === '699101.SH');
    eq(Number(restoreBefore.current_pb), 1.1, '改数据前轻量归档候选还原必须为 PB 1.1');

    // ---------- 2) 同日同源更正估值 → 缓存不得再返回旧结果 ----------
    const versionBefore = await dateVersionOf();
    await writeValuation(9, 80);
    const versionAfterFix = await dateVersionOf();
    ok(versionAfterFix !== versionBefore, '同日估值更正必须推进目标日输入版本');
    const afterFix = await screenV2();
    eq(afterFix.cache.hit, false, '估值更正后缓存不得命中旧结果');
    eq(afterFix.portfolio.members.length, 3, '更正后 3 只入选（PB 9 / PE 80 被淘汰）');
    ok(!memberCodes(afterFix).includes('699101.SH'), '更正后被淘汰股票不得出现在组合');
    const fixedCand = candidateOf(afterFix, '699101.SH');
    ok(fixedCand, '被淘汰股票仍须出现在候选列表供查看');
    eq(Number(fixedCand.currentPb), 9, '更正后候选当前 PB 必须为 9');
    ok(/fail/i.test(String(fixedCand.filterStatus || '')), '更正后该股票筛选状态必须为不通过');
    const detailAfter = await service.screenStockRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode: V2, code: '699101.SH' });
    eq(Number(detailAfter.candidate.currentPb), 9, '更正后个股详情必须为最新 PB 9');
    const restored = await service.getCandidates({ runId: daily.runId, limit: 200, offset: 0 });
    const restoreAfter = restored.rows.find(row => row.code === '699101.SH');
    eq(Number(restoreAfter.current_pb), 9, '更正后轻量归档候选还原必须为最新 PB 9');

    // ---------- 3) 预热不得给已失效旧缓存续期 ----------
    // 再次更正估值（不先发起筛选，缓存中仍是上一版 3 只结果，现已失效），预热必须重算而非续期旧条目。
    await writeValuation(9.5, 85);
    const savedLatest = repo.loadLatestMarketValuation;
    const savedStrategy = repo.findStrategyId;
    const savedPublished = repo.latestPublishedRun;
    try {
      repo.loadLatestMarketValuation = async () => ({ tradeDate: AS_OF, pb: 1.5, pe: 12, sourceCode: 'mock' });
      repo.findStrategyId = async () => 1;
      repo.latestPublishedRun = async () => null;
      const warm = await service.prewarmRealtimeScreenOnce({ force: true, strategyCode: V2, maxAttempts: 2 });
      const cn = (warm.results || []).find(item => item.market === 'CN');
      ok(cn, '预热必须给出 CN 结果');
      eq(cn.status, 'warmed', '已失效缓存预热必须重算为 warmed，不得给旧条目续期（refreshed_ttl）');
      ok(cn.cacheHitConfirmed === true, '预热重算后必须确认新缓存可读');
    } finally {
      repo.loadLatestMarketValuation = savedLatest;
      repo.findStrategyId = savedStrategy;
      repo.latestPublishedRun = savedPublished;
    }
    const afterWarm = await screenV2();
    eq(afterWarm.cache.hit, true, '预热重算后下一次筛选可命中新缓存');
    eq(afterWarm.portfolio.members.length, 3, '预热后命中结果仍必须是更正后的 3 只');
    ok(!memberCodes(afterWarm).includes('699101.SH'), '预热后不得返回旧组合');
    eq(Number(candidateOf(afterWarm, '699101.SH').currentPb), 9.5, '预热重算结果必须反映最新估值 PB 9.5');

    // ---------- 4) 反向恢复原估值：旧缓存（3 只）不得继续返回，重新回到 4 只 ----------
    await writeValuation(1.1, 7);
    const afterRestore = await screenV2();
    eq(afterRestore.cache.hit, false, '恢复估值后缓存不得命中旧结果');
    eq(afterRestore.portfolio.members.length, 4, '恢复原估值后必须回到 4 只入选');
    ok(memberCodes(afterRestore).includes('699101.SH'), '恢复后 699101.SH 必须重新入选');
    eq(Number(candidateOf(afterRestore, '699101.SH').currentPb), 1.1, '恢复后候选当前 PB 必须回到 1.1');

    // ---------- 5) 仅重新发布估值分区（数据未变）也必须让缓存失效并重算一致 ----------
    await pool.query(
      `UPDATE ops.dataset_partitions SET updated_at=now(), published_at=now(),
         diagnostics = diagnostics || '{"re_published":true}'::jsonb
       WHERE dataset_code='stock_valuation' AND scope_key='CN' AND partition_key=$1::date`, [AS_OF]);
    const afterRepublish = await screenV2();
    eq(afterRepublish.cache.hit, false, '重新发布估值分区后缓存必须失效');
    eq(afterRepublish.portfolio.members.length, 4, '重新发布后重算结果仍为 4 只');
    eq(JSON.stringify(memberCodes(afterRepublish)), JSON.stringify(memberCodes(afterRestore)), '重新发布重算结果与前一结果一致');

    // ---------- 6) 清缓存重新计算对照 ----------
    service.resetScreenStateForTests();
    const afterClear = await screenV2();
    eq(afterClear.cache.hit, false, '清缓存后首次必须冷计算');
    eq(JSON.stringify(memberCodes(afterClear)), JSON.stringify(memberCodes(afterRestore)), '清缓存重算结果必须一致');

    // ---------- 7) 并发重新发布：读取旧水位后、就绪检查前另一连接更正并重发分区 ----------
    const realWatermark = repo.loadSelectionPartitionWatermark;
    try {
      for (const [label, strategyCode] of [['投资要义 V1', V1], ['投资要义 V2', V2]]) {
        // 先建立「4 只」有效缓存。
        await writeValuation(1.1, 7);
        service.resetScreenStateForTests();
        const base = await service.screenStocksRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode, limit: 200 });
        eq(base.cache.hit, false, `${label}：并发场景基线必须冷计算`);
        const warmBase = await service.screenStocksRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode, limit: 200 });
        eq(warmBase.cache.hit, true, `${label}：并发场景基线第二次必须命中缓存`);
        eq(warmBase.portfolio.members.length, 4, `${label}：并发场景基线为 4 只`);

        let armed = true;
        repo.loadSelectionPartitionWatermark = async (...args) => {
          const watermark = await realWatermark.apply(repo, args);
          if (armed) {
            armed = false;
            // 水位已读旧值后、就绪检查之前，另一连接提交估值更正 + 分区重发。
            await rejectValue(9, 80);
          }
          return watermark;
        };
        const concurrent = await service.screenStocksRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode, limit: 200 });
        repo.loadSelectionPartitionWatermark = realWatermark;
        const returnedOld = memberCodes(concurrent).includes('699101.SH') && concurrent.portfolio.members.length === 4;
        ok(!returnedOld, `${label}：并发更正后不得返回旧的 4 只组合`);
        ok(concurrent.status === 'not_ready' || concurrent.portfolio.members.length === 3,
          `${label}：并发更正后只能判未就绪或按最新数据重算 3 只`);
        if (concurrent.status === 'not_ready') {
          ok(concurrent.cache.cacheable === false, `${label}：未就绪结果不得缓存`);
        }
        const next = await service.screenStocksRealtime({ market: 'CN', asOfDate: AS_OF, strategyCode, limit: 200 });
        eq(next.cache.hit, false, `${label}：并发更正后下一请求必须重新计算`);
        eq(next.portfolio.members.length, 3, `${label}：并发更正后下一请求必须为 3 只`);
        ok(!memberCodes(next).includes('699101.SH'), `${label}：并发更正后 699101.SH 必须被淘汰`);
      }
    } finally {
      repo.loadSelectionPartitionWatermark = realWatermark;
    }

    // 恢复后：重新回到 4 只（清缓存对照一致）。
    await writeValuation(1.1, 7);
    service.resetScreenStateForTests();
    const recovered = await screenV2();
    eq(recovered.cache.hit, false, '恢复后首次重新计算');
    eq(recovered.portfolio.members.length, 4, '恢复后必须回到 4 只入选');

    // ---------- 8) 第五轮 A-02g：把原交易日估值改到未来日期，旧日期版本与缓存都必须失效 ----------
    const moveDate = async (fromDate, toDate) => {
      const r = await pool.query(
        `UPDATE market.daily_valuations SET trade_date=$4::date
          WHERE instrument_id=$1 AND trade_date=$2::date AND source_id=$3`,
        [targetId, fromDate, sourceId, toDate]);
      eq(r.rowCount, 1, `改移交易日期必须命中目标行（${fromDate} → ${toDate}）`);
    };
    await writeValuation(1.1, 7);
    service.resetScreenStateForTests();
    eq((await screenV2()).cache.hit, false, '日期改移场景基线必须冷计算');
    const dateHitBase = await screenV2();
    eq(dateHitBase.cache.hit, true, '日期改移场景基线第二次必须命中缓存');
    eq(dateHitBase.portfolio.members.length, 4, '日期改移场景基线为 4 只');
    const tokenBeforeDateMove = await dateVersionOf();
    await moveDate(AS_OF, '2027-01-15');
    ok((await dateVersionOf()) !== tokenBeforeDateMove, '把估值改到未来日期必须推进原交易日（OLD 归属）版本');
    const afterDateMove = await screenV2();
    eq(afterDateMove.cache.hit, false, '改走交易日期后旧缓存不得命中');
    ok(!(memberCodes(afterDateMove).includes('699101.SH') && afterDateMove.portfolio.members.length === 4),
      '改走交易日期后不得返回旧的 4 只组合');
    if (afterDateMove.status === 'not_ready') ok(afterDateMove.cache.cacheable === false, '改走交易日期后的未就绪结果不得缓存');
    await moveDate('2027-01-15', AS_OF);
    const afterDateBack = await screenV2();
    eq(afterDateBack.cache.hit, false, '改回原交易日后旧缓存不得命中');
    eq(afterDateBack.portfolio.members.length, 4, '改回原交易日后必须回到 4 只');

    // ---------- 9) 跨市场归属更改（估值从 A 股证券改挂到港股证券）：缓存不得返回旧结果 ----------
    const hkRow = await pool.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,status,raw_data)
       VALUES('09901.HK','CACHE09901.HK','stock','HK','HKEX','HKD',DATE '2010-01-01','listed','{}'::jsonb) RETURNING instrument_id`);
    const hkId = Number(hkRow.rows[0].instrument_id);
    const moveMarket = async (toInstrumentId, fromInstrumentId = targetId) => {
      const r = await pool.query(
        `UPDATE market.daily_valuations SET instrument_id=$4
          WHERE instrument_id=$1 AND trade_date=$2::date AND source_id=$3`,
        [fromInstrumentId, AS_OF, sourceId, toInstrumentId]);
      eq(r.rowCount, 1, `跨市场改挂必须命中目标行（${fromInstrumentId} → ${toInstrumentId}）`);
    };
    service.resetScreenStateForTests();
    eq((await screenV2()).cache.hit, false, '跨市场场景基线必须冷计算');
    const marketHitBase = await screenV2();
    eq(marketHitBase.cache.hit, true, '跨市场场景基线第二次必须命中缓存');
    const tokenBeforeMarketMove = await dateVersionOf();
    await moveMarket(hkId);
    ok((await dateVersionOf()) !== tokenBeforeMarketMove, '估值改挂港股必须推进原市场与日期（OLD 归属）版本');
    const afterMarketMove = await screenV2();
    eq(afterMarketMove.cache.hit, false, '估值改挂港股后旧缓存不得命中');
    ok(!(memberCodes(afterMarketMove).includes('699101.SH') && afterMarketMove.portfolio.members.length === 4),
      '估值改挂港股后不得返回旧的 4 只组合');
    if (afterMarketMove.status === 'not_ready') ok(afterMarketMove.cache.cacheable === false, '跨市场改挂后的未就绪结果不得缓存');
    await moveMarket(targetId, hkId);

    // ---------- 10) 仅新增更晚日期的行情：不得推进目标日版本，历史日期缓存仍须命中 ----------
    await writeValuation(1.1, 7);
    service.resetScreenStateForTests();
    eq((await screenV2()).cache.hit, false, '未来日期场景基线必须冷计算');
    const futureBase = await screenV2();
    eq(futureBase.cache.hit, true, '未来日期场景基线第二次必须命中缓存');
    const tokenBeforeFuture = await dateVersionOf();
    await pool.query(
      `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,open,high,low,close,volume,amount,bar_status,price_adjust,quality_status)
       VALUES($1, DATE '2027-01-15', $2, 10, 10, 10, 10, 1000, 10000, 'terminal', 'none', 'passed')`,
      [targetId, sourceId]);
    eq(await dateVersionOf(), tokenBeforeFuture, '仅新增更晚日期的行情不得推进目标日及历史窗口版本');
    const futureHit = await screenV2();
    eq(futureHit.cache.hit, true, '更晚日期写入后历史日期缓存仍必须命中');
    eq(futureHit.portfolio.members.length, 4, '未来日期写入后历史日期结果仍为 4 只');

    // ---------- 11) 并发跨市场归属更改：投资要义 V1/V2 × 日/周/季共 6 个正式批次都不得发布 ----------
    const readinessSvc = require('../services/stockSelectionReadiness');
    const realAssess = readinessSvc.assessPeriodReadiness;
    let assessCalls = 0;
    let armed = null;
    readinessSvc.assessPeriodReadiness = async (args) => {
      const result = await realAssess(args);
      assessCalls += 1;
      if (armed && assessCalls === armed.at) {
        const fn = armed.fn;
        armed = null;
        await fn();
      }
      return result;
    };
    const countRuns = async () => Number((await pool.query(
      'SELECT COUNT(*)::int AS c FROM analytics.stock_selection_runs')).rows[0].c);
    const restoreTargetValuation = async () => {
      const moved = await pool.query(
        `SELECT 1 FROM market.daily_valuations WHERE instrument_id=$1 AND trade_date=$2::date AND source_id=$3`,
        [hkId, AS_OF, sourceId]);
      if (moved.rowCount > 0) await moveMarket(targetId, hkId);
      await writeValuation(1.1, 7);
    };
    try {
      for (const [label, strategyCode] of [['投资要义 V1', V1], ['投资要义 V2', V2]]) {
        for (const period of ['day', 'week', 'quarter']) {
          await restoreTargetValuation();
          const runsBefore = await countRuns();
          const pubsBeforeCase = await publicationCount();
          assessCalls = 0;
          armed = { at: 2, fn: () => moveMarket(hkId) };
          let res;
          if (period === 'quarter') res = await service.runQuarterly({ market: 'CN', quarter: '2026Q3', strategyCode });
          else if (period === 'day') res = await service.runPeriodic({ market: 'CN', periodType: 'day', targetDate: AS_OF, strategyCode });
          else res = await service.runPeriodic({ market: 'CN', periodType: 'week', periodKey: 'W:2026-09-28', strategyCode });
          eq(res.status, 'not_ready', `${label} ${period}：计算期间跨市场改挂必须判未就绪`);
          eq(res.published, false, `${label} ${period}：不得发布正式组合`);
          eq(await countRuns(), runsBefore, `${label} ${period}：不得新增正式批次`);
          eq(await publicationCount(), pubsBeforeCase, `${label} ${period}：正式发布指针不得变化`);
        }
      }
    } finally {
      armed = null;
      readinessSvc.assessPeriodReadiness = realAssess;
      await restoreTargetValuation();
    }

    eq(await publicationCount(), pubsBefore, '全程实时筛选与缓存失效不得改动正式发布指针');
    ok(ids.length === 4, '夹具 4 只股票完整');
  } finally {
    await new Promise(resolve => setTimeout(resolve, 50));
    await admin.query(`DROP DATABASE IF EXISTS "${tmpDb}"`).catch(() => {});
    await admin.end().catch(() => {});
  }
  console.log(`OK feedback-f01-cache-version: ${checks} 项缓存命中、预热与并发重发版本校验通过`);
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error && (error.stack || error.message));
  process.exit(1);
});

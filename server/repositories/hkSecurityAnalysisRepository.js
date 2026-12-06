// 港股单股刷新的逐域本地覆盖审计（SQL 只在仓储层）。
// 统计按「证券 + 市场」而不是整张混合表，A 股分区不能抵消港股缺口。
'use strict';

const { pool } = require('../db/connection');
const { reportMarketPredicate, latestMarketReportPredicate } = require('./stockStatementsRepository');

async function readHkCoverage(tsCode, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `WITH target AS (
       SELECT i.instrument_id,ci.company_id,to_char(i.list_date,'YYYY-MM-DD') AS list_date FROM core.instruments i
       LEFT JOIN core.company_instruments ci ON ci.instrument_id=i.instrument_id
      WHERE upper(i.canonical_code)=upper($1) AND i.market='HK' LIMIT 1
     )
     SELECT
       (SELECT count(*) FROM target) AS master,
       (SELECT list_date FROM target LIMIT 1) AS list_date,
       (SELECT count(*) FROM market.daily_bars b JOIN target t ON t.instrument_id=b.instrument_id) AS bars,
       (SELECT to_char(min(b.trade_date),'YYYY-MM-DD') FROM market.daily_bars b JOIN target t ON t.instrument_id=b.instrument_id) AS bars_min_date,
       (SELECT to_char(max(b.trade_date),'YYYY-MM-DD') FROM market.daily_bars b JOIN target t ON t.instrument_id=b.instrument_id) AS bars_date,
       (SELECT count(*) FROM market.daily_valuations v JOIN target t ON t.instrument_id=v.instrument_id) AS valuations,
       (SELECT to_char(min(v.trade_date),'YYYY-MM-DD') FROM market.daily_valuations v JOIN target t ON t.instrument_id=v.instrument_id) AS valuation_min_date,
       (SELECT to_char(max(v.trade_date),'YYYY-MM-DD') FROM market.daily_valuations v JOIN target t ON t.instrument_id=v.instrument_id) AS valuation_date,
       (SELECT count(*) FROM market.adjustment_factors a JOIN target t ON t.instrument_id=a.instrument_id) AS adjustments,
       (SELECT to_char(min(a.trade_date),'YYYY-MM-DD') FROM market.adjustment_factors a JOIN target t ON t.instrument_id=a.instrument_id) AS adjustments_min_date,
       (SELECT to_char(max(a.trade_date),'YYYY-MM-DD') FROM market.adjustment_factors a JOIN target t ON t.instrument_id=a.instrument_id) AS adjustments_date,
       (SELECT count(*) FROM fundamental.statement_income_hkfrs w JOIN target t ON t.company_id=w.company_id) AS income_rows,
       (SELECT to_char(min(w.period_end),'YYYY-MM-DD') FROM fundamental.statement_income_hkfrs w JOIN target t ON t.company_id=w.company_id) AS reports_min_date,
       (SELECT count(*) FROM fundamental.statement_balance_hkfrs w JOIN target t ON t.company_id=w.company_id) AS balance_rows,
       (SELECT count(*) FROM fundamental.statement_cashflow_hkfrs w JOIN target t ON t.company_id=w.company_id) AS cashflow_rows,
       (SELECT count(*) FROM fundamental.corporate_actions a JOIN target t ON t.instrument_id=a.instrument_id
         WHERE a.action_type='dividend') AS dividends,
       (SELECT count(*) FROM analytics.analysis_snapshots s JOIN target t ON t.instrument_id=s.instrument_id
         WHERE s.snapshot_type='stock_analysis') AS snapshots`,
    [tsCode]
  );
  const row = rows[0] || {};
  const count = key => Number(row[key] || 0);
  return {
    master: count('master') > 0,
    listDate: row.list_date || null,
    bars: count('bars'), barsMinDate: row.bars_min_date || null, barsDate: row.bars_date || null,
    valuations: count('valuations'), valuationMinDate: row.valuation_min_date || null, valuationDate: row.valuation_date || null,
    adjustments: count('adjustments'), adjustmentsMinDate: row.adjustments_min_date || null, adjustmentsDate: row.adjustments_date || null,
    reports: count('income_rows') + count('balance_rows') + count('cashflow_rows'),
    reportsMinDate: row.reports_min_date || null,
    dividends: count('dividends'),
    snapshots: count('snapshots'),
  };
}

// 日常自动更新的目标集：所有用户持仓 ∪ 显式自选中的港股，按完整标准身份去重。
// 不以是否港股通/恒生成分作为准入，也不改变选股股票池。
async function listTrackedHkCodes(tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT DISTINCT i.canonical_code AS code FROM core.instruments i
      WHERE i.market='HK' AND i.asset_class='stock' AND i.canonical_code ~ '^[0-9]{5}\\.HK$'
        AND (
          EXISTS (SELECT 1 FROM stock_watchlist w WHERE upper(w.ts_code)=upper(i.canonical_code))
          OR EXISTS (SELECT 1 FROM positions p
                      WHERE lpad(replace(upper(p.code),'.HK',''),5,'0')=substring(i.canonical_code,1,5)
                        AND p.code ~ '^[0-9]{5}(\\.HK)?$')
        )
      ORDER BY i.canonical_code`
  );
  return rows.map(row => row.code);
}

// 普通用户刷新进度授权投影：只按 slotId + 发起人账号返回安全状态字段，
// 不返回内部错误栈、凭据、request_payload 全文或任意他人任务详情。
async function readRefreshSlotForUser(slotId, username) {
  const id = Number(slotId);
  if (!Number.isSafeInteger(id) || id <= 0 || !username) return null;
  const { rows } = await pool.query(
    `SELECT slot_id,status,to_char(business_date,'YYYY-MM-DD') AS target_date,
            COALESCE(result_summary->>'status','') AS stage_status,
            COALESCE((result_summary->>'stageComplete')::boolean,false) AS stage_complete,
            COALESCE(result_summary->>'effectiveDataDate','') AS effective_data_date,
            COALESCE(result_summary->>'analysisVersion','') AS analysis_version,
            COALESCE((result_summary->>'remainingCount')::int,0) AS remaining_count,
            COALESCE(result_summary->>'market','') AS market,
            COALESCE(request_payload->>'targetCodes','[]') AS target_codes,
            updated_at
       FROM ops.job_schedule_slots
      WHERE slot_id=$1 AND job_code='company_financial_incremental_sync'
        AND request_payload->>'requestedBy'=$2
        AND request_payload->>'mode'='stock_analysis' LIMIT 1`, [id, username]
  );
  return rows[0] || null;
}

// ---- 港股证券分析所需的标准事实读取（SQL 只在仓储层；表名/列名由调用方从版本化字典传入） ----
const REPORT_TABLES = Object.freeze({
  income: 'fundamental.statement_income_hkfrs',
  balance: 'fundamental.statement_balance_hkfrs',
  cashflow: 'fundamental.statement_cashflow_hkfrs',
});
// 反馈 #115/#118：除基础三表外补充官方已有的分红与安全性字段。
// 分红率/分红金额直接取理杏仁年报指标，不再依赖本地分红事件是否采集完整；
// 现金、短期投资与有息负债用于净现金安全额，利润总额与利息支出用于利息保障倍数。
const REPORT_SELECTS = Object.freeze({
  income: 'w.ps_npatoshopc,w.ps_npatshaoehopc,w.ps_np,w.ps_toi,w.ps_oi,w.ps_beps,w.ps_da,w.ps_d_np_r,w.ps_tp,w.ps_ie,w.ps_fc,w.ps_fe',
  balance: 'w.bs_tetoshopc,w.bs_tetshaoehopc,w.bs_ta,w.bs_tl,w.bs_gw,w.bs_cabb,w.bs_sti,w.bs_cfiafvtpol,w.bs_stl,w.bs_stpl,w.bs_ltl,w.bs_ltpl,w.bs_bp,w.bs_stbp,w.bs_stlcofcb,w.bs_ltlcofcb,w.bs_stll,w.bs_ltll',
  cashflow: 'w.cfs_ncffoa,w.cfs_ncffia',
});
const REPORT_KINDS = Object.freeze(['income', 'balance', 'cashflow']);

async function readHkReportFacts(tsCode, limit = null, tx) {
  const runner = tx || pool;
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const results = await Promise.all(REPORT_KINDS.map(kind => runner.query(
    `SELECT '${kind}' AS kind,to_char(w.period_end,'YYYY-MM-DD') AS period_end,
            COALESCE(NULLIF(w.period_type,'unknown'),NULLIF(r.period_type,'unknown'),CASE lower(r.raw_payload->>'report_period_label') WHEN 'annual_report' THEN 'annual' WHEN 'annual' THEN 'annual' WHEN 'year_report' THEN 'annual' WHEN 'semi_annual_report' THEN 'semiannual' WHEN 'semiannual_report' THEN 'semiannual' WHEN 'interim_report' THEN 'semiannual' WHEN 'second_quarterly_report' THEN 'semiannual' WHEN 'first_quarterly_report' THEN 'q1' WHEN 'quarterly_report' THEN 'q1' WHEN 'q1' THEN 'q1' WHEN 'third_quarterly_report' THEN 'q3' WHEN 'q3' THEN 'q3' WHEN 'fourth_quarterly_report' THEN 'annual' WHEN 'q4' THEN 'annual' END,'unknown') AS period_type,
            to_char(w.announced_at,'YYYY-MM-DD') AS announced_at,w.currency_code,r.raw_payload->>'currency' AS source_currency,
            COALESCE(r.statement_scope,'consolidated') AS statement_scope,
            w.source_version,w.report_id,w.company_id,ds.source_code,r.raw_payload->'__statement_coverage' AS statement_coverage,
            r.raw_payload->'__statement_comparisons' AS statement_comparisons,
            to_char(w.ingested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US') AS statement_revision,${REPORT_SELECTS[kind]}
       FROM ${REPORT_TABLES[kind]} w
       JOIN core.company_instruments ci ON ci.company_id=w.company_id
       JOIN core.instruments i ON i.instrument_id=ci.instrument_id
       JOIN fundamental.financial_reports r ON r.report_id=w.report_id
       LEFT JOIN ops.data_sources ds ON ds.source_id=COALESCE(w.source_id,r.source_id)
      WHERE i.canonical_code=$1 AND ${reportMarketPredicate('r', 'w', "'HK'")}
        AND ${latestMarketReportPredicate('r', "'HK'", REPORT_TABLES[kind])}
      ORDER BY w.period_end DESC,w.announced_at DESC NULLS LAST,w.report_id DESC${hasLimit ? ' LIMIT $2' : ''}`,
    hasLimit ? [tsCode, Number(limit)] : [tsCode]
  )));
  return results.map((result, index) => ({ kind: REPORT_KINDS[index], rows: result.rows }));
}

// 宽表名与列清单必须来自 dataAccess/lixingerReportMetrics 受控常量，不接受请求参数。
async function listHkStatementRows(tsCode, type, table, columns, limit, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT w.report_id,to_char(w.period_end,'YYYY-MM-DD') AS period_end,w.period_type,
            to_char(w.announced_at,'YYYY-MM-DD') AS announced_at,w.currency_code,
            w.accounting_standard,w.source_version,w.company_id,
       ${columns}
       FROM ${table} w
       JOIN core.company_instruments ci ON ci.company_id=w.company_id
       JOIN core.instruments i ON i.instrument_id=ci.instrument_id
       JOIN fundamental.financial_reports r ON r.report_id=w.report_id
      WHERE i.canonical_code=$1 AND ${reportMarketPredicate('r', 'w', "'HK'")}
        AND ${latestMarketReportPredicate('r', "'HK'", table)}
      ORDER BY w.period_end DESC,w.announced_at DESC NULLS LAST,w.report_id DESC
      LIMIT $2`, [tsCode, limit]
  );
  return rows;
}

async function searchInstrumentCandidates(text, tx) {
  const runner = tx || pool;
  const like = `%${text}%`, prefix = `${text}%`;
  const { rows } = await runner.query(
    `SELECT canonical_code,name,market,asset_class,currency_code,status
       FROM core.instruments
      WHERE asset_class='stock' AND (market='HK' OR market='CN')
        AND (name ILIKE $1 OR canonical_code ILIKE $1)
      ORDER BY CASE WHEN name ILIKE $2 THEN 0 ELSE 1 END, canonical_code LIMIT 12`, [like, prefix]
  );
  return rows;
}

// 港股复权因子：由官方前复权收盘价 / 不复权收盘价派生，写入现有 market.adjustment_factors。
// 只写官方来源；同一日期重复刷新覆盖，不新建平行价格表。
async function saveAdjustmentFactors({ instrumentId, sourceId, rows = [] }, tx) {
  const runner = tx || pool;
  const valid = (rows || []).filter(row => row && row.tradeDate && Number.isFinite(Number(row.adjFactor)) && Number(row.adjFactor) > 0);
  if (!instrumentId || !sourceId || !valid.length) return 0;
  const dates = valid.map(row => String(row.tradeDate).slice(0, 10));
  const factors = valid.map(row => Number(row.adjFactor));
  await runner.query(
    `INSERT INTO market.adjustment_factors(instrument_id,trade_date,source_id,adj_factor)
     SELECT $1::bigint,d::date,$2::smallint,f
       FROM unnest($3::text[],$4::numeric[]) AS t(d,f)
     ON CONFLICT(instrument_id,trade_date,source_id)
     DO UPDATE SET adj_factor=EXCLUDED.adj_factor,ingested_at=now()`,
    [instrumentId, sourceId, dates, factors],
  );
  return valid.length;
}

// 读取最新一条官方复权因子，用于日终增量校验重叠日是否发生除权除息重锚（#213）。
async function readLatestAdjustmentFactor(instrumentId, tx) {
  if (!instrumentId) return null;
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT to_char(trade_date,'YYYY-MM-DD') AS trade_date, adj_factor::double precision AS adj_factor
       FROM market.adjustment_factors
      WHERE instrument_id=$1::bigint
      ORDER BY trade_date DESC
      LIMIT 1`,
    [instrumentId],
  );
  return rows[0] || null;
}

// 读取指定日期区间内的已落库不复权收盘价（用于尾部复权因子计算，避免重复外采日线）。
async function readDailyBarsRange({ instrumentId, startDate, endDate }, tx) {
  if (!instrumentId || !startDate || !endDate) return [];
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT DISTINCT ON (trade_date)
            to_char(trade_date,'YYYY-MM-DD') AS trade_date,
            close::double precision AS close
       FROM market.daily_bars
      WHERE instrument_id=$1::bigint AND trade_date BETWEEN $2::date AND $3::date AND close > 0
      ORDER BY trade_date ASC, ingested_at DESC`,
    [instrumentId, startDate, endDate],
  );
  return rows;
}

module.exports = {
  readHkCoverage, listTrackedHkCodes, readRefreshSlotForUser,
  readHkReportFacts, listHkStatementRows, searchInstrumentCandidates,
  saveAdjustmentFactors, readLatestAdjustmentFactor, readDailyBarsRange,
};

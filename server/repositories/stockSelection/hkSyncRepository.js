'use strict';

// 港股选股就绪核验与日估值/K 线同步写入仓储（2026-12-28 Item 11 拆分自 stockSelectionRepository.js）
const {
  executorOf,
  marketConfig,
  payloadFsTableTypeSql,
  HK_INSTRUMENT_NAME_FALLBACK,
  HK_INSTRUMENT_NAME_EXPR,
} = require('./sqlPredicates');
const { bumpRevision } = require('../datasetRevisionRepository');
const { DATASET_REVISION_KEYS } = require('../../domain/datasetRevisionKeys');

async function findInstrumentMeta({ tsCode }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT i.instrument_id, i.canonical_code AS ts_code, ${HK_INSTRUMENT_NAME_EXPR}, i.market, i.list_date::text AS list_date,
            i.currency_code, i.raw_data
       FROM core.instruments i
       ${HK_INSTRUMENT_NAME_FALLBACK}
      WHERE i.canonical_code = $1 LIMIT 1`, [tsCode]);
  return rows[0] || null;
}

/**
 * B2-2：批量读取本地已核实的 fsTableType（财报类型）。
 * 来源优先级：证券主档 raw_data → 最近一份财报的 __statement_coverage.fs_table_type → 顶层字段。
 * 只读、不联网；缺失的代码由服务层按 ≤100 只/批向官方档案核对并回写原文缓存。
 */
async function loadFsTableTypes({ codes = [] } = {}, tx) {
  const list = Array.from(new Set((codes || []).filter(Boolean).map(code => String(code))));
  const result = new Map();
  if (!list.length) return result;
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT i.canonical_code AS code,
           COALESCE(
             NULLIF(lower(trim(i.raw_data->>'fs_table_type')), ''),
             ${payloadFsTableTypeSql('r')}
           ) AS fs_table_type
      FROM core.instruments i
      LEFT JOIN LATERAL (
        SELECT fr.payload_meta_synced, fr.payload_fs_table_type, fr.raw_payload
          FROM core.company_instruments ci
          JOIN fundamental.financial_reports fr ON fr.company_id = ci.company_id
         WHERE ci.instrument_id = i.instrument_id
         ORDER BY fr.ingested_at DESC NULLS LAST, fr.report_id DESC
         LIMIT 1
      ) r ON true
     WHERE i.canonical_code = ANY($1::text[])`,
  [list]);
  rows.forEach(row => {
    if (row.fs_table_type) result.set(String(row.code), String(row.fs_table_type));
  });
  return result;
}

/**
 * B2-3：港股本地已覆盖的估值/行情交易日（单一证券、目标区间内）。
 * 返回 Set 便于与本地交易日历求差集，只补真实断档起止段。
 */
async function loadHkCoverageDates({ instrumentId, startDate, endDate }, tx) {
  const result = { valuation: new Set(), bars: new Set() };
  if (!instrumentId || !startDate || !endDate) return result;
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT 'valuation' AS dataset, v.trade_date::text AS trade_date
      FROM market.daily_valuations v
     WHERE v.instrument_id = $1::bigint
       AND v.trade_date BETWEEN $2::date AND $3::date
    UNION ALL
    SELECT 'bar' AS dataset, b.trade_date::text AS trade_date
      FROM market.daily_bars b
     WHERE b.instrument_id = $1::bigint
       AND b.trade_date BETWEEN $2::date AND $3::date`,
  [instrumentId, startDate, endDate]);
  rows.forEach(row => {
    const target = row.dataset === 'valuation' ? result.valuation : result.bars;
    target.add(String(row.trade_date).slice(0, 10));
  });
  return result;
}

/** 港股本地交易日历（HKEX 开市日）；缺日历时返回空数组，由服务层回退按周计算。 */
async function loadHkTradeCalendar({ startDate, endDate }, tx) {
  if (!startDate || !endDate) return [];
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT trade_date::text AS trade_date
      FROM market.trade_calendar
     WHERE exchange = 'HKEX' AND is_open = true
       AND trade_date BETWEEN $1::date AND $2::date
     ORDER BY trade_date`,
  [startDate, endDate]);
  return rows.map(row => String(row.trade_date).slice(0, 10));
}

/** 这批代码里，谁在目标日往前 days 天内已经有收盘价（避免对同一批对象重复请求外部接口）。 */
async function listCodesWithRecentBars({ codes = [], asOfDate, days = 60 }, tx) {
  const list = (codes || []).filter(Boolean);
  if (!list.length || !asOfDate) return new Set();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT DISTINCT i.canonical_code AS code
      FROM market.daily_bars b
      JOIN core.instruments i ON i.instrument_id = b.instrument_id
     WHERE i.canonical_code = ANY($1::text[])
       AND (i.list_date IS NULL OR i.list_date <= $2::date)
       AND b.trade_date <= $2::date AND b.trade_date > ($2::date - $3::int)`,
  [list, asOfDate, Number(days) || 60]);
  return new Set(rows.map(row => row.code));
}

/**
 * 港股当日应有数据的可评估目标池（与就绪检查同一口径）。
 *
 * 与 `resolveHkTargetPool`（指数成分+港股通名单）不同：这里只保留"当日确有成交、
 * 且目标日未停牌"的在册港股，因此停牌股、长期无行情股不会被当成"今天缺数据"，
 * 港股日终补当日快照必须用这个口径，否则每天都会因几只不可补标的判 partial。
 */
async function listHkReadyTargetCodes({ asOfDate }, tx) {
  if (!asOfDate) return [];
  const exec = executorOf(tx);
  const { rows } = await exec(`
    WITH raw_target AS (
      SELECT i.instrument_id, i.canonical_code
        FROM core.instruments i
       WHERE i.market = 'HK' AND i.asset_class = 'stock'
         AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
         AND (i.list_date IS NULL OR i.list_date <= $1::date)
         AND (i.delist_date IS NULL OR i.delist_date > $1::date)
         AND EXISTS (SELECT 1 FROM market.daily_bars bt
                      WHERE bt.instrument_id = i.instrument_id
                        AND bt.trade_date <= $1::date
                        AND bt.trade_date > ($1::date - INTERVAL '60 days'))
         AND NOT EXISTS (SELECT 1 FROM market.stock_suspend_calendar sc
                          WHERE sc.instrument_id = i.instrument_id
                            AND sc.trade_date = $1::date AND sc.suspend_type = 'S')
    ),
    unpriced AS (
      SELECT DISTINCT b.instrument_id
        FROM raw_target t
        JOIN market.daily_bars b ON b.instrument_id = t.instrument_id AND b.trade_date = $1::date
       WHERE COALESCE(b.volume, 0) <= 0
    )
    SELECT t.canonical_code AS code
      FROM raw_target t
     WHERE NOT EXISTS (SELECT 1 FROM unpriced u WHERE u.instrument_id = t.instrument_id)
     ORDER BY t.canonical_code`, [asOfDate]);
  return rows.map(row => row.code);
}

/**
 * 目标日 T 缺失当日行情的港股代码（供港股日终补当日快照使用）。
 * 与 listCodesWithRecentBars 的区别：这里只看 **T 当天** 是否有收盘价，
 * 近 60 天有没有历史行情不算数——选股就绪要的是 T 日当日价格。
 */
async function listCodesMissingDailyBar({ codes = [], asOfDate }, tx) {
  const list = (codes || []).filter(Boolean);
  if (!list.length || !asOfDate) return [];
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT i.canonical_code AS code
      FROM unnest($1::text[]) AS wanted(code)
      JOIN core.instruments i ON i.canonical_code = wanted.code
      LEFT JOIN market.daily_bars b
        ON b.instrument_id = i.instrument_id AND b.trade_date = $2::date AND b.close IS NOT NULL
     WHERE b.instrument_id IS NULL
     ORDER BY i.canonical_code`, [list, asOfDate]);
  return rows.map(row => row.code);
}

/**
 * 港股目标日上游覆盖证据（B1-2 前置就绪检查）。
 * 只读目标日 T 的港股行情/估值覆盖与 HKD→CNY 汇率水位，不借用 A 股分区：
 * 港股与 A 股日历、开市日和采集窗口各自独立，拿 CN 分区做前提会让港股独立开市日永远 not_ready。
 *
 * 覆盖必须按**同一证券**双齐判定（F-07）：目标池 = 在册且近 60 日有行情的港股可评估池，
 * 排除目标日 asOfDate 停牌（suspend_type='S'）的证券；只有同一证券在 T 日同时具备
 * 有效行情（daily_bars.close 非空）与有效估值（daily_valuations.pb 非空）才算覆盖。
 * 全池任一证券缺任一侧都回传 missingCoverageCount，禁止"两条记录各有 1 条"就提前放行。
 */
async function loadHkPeriodReadiness({ asOfDate }, tx) {
  if (!asOfDate) {
    return {
      targetCount: 0, bothReadyCount: 0, missingBarCount: 0,
      missingValuationCount: 0, missingCoverageCount: 0, fxDate: null,
    };
  }
  const exec = executorOf(tx);
  const { rows } = await exec(`
    WITH raw_target AS (
      SELECT i.instrument_id, i.canonical_code
        FROM core.instruments i
       WHERE i.market = 'HK' AND i.asset_class = 'stock'
         AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
         AND (i.list_date IS NULL OR i.list_date <= $1::date)
         AND (i.delist_date IS NULL OR i.delist_date > $1::date)
         AND EXISTS (SELECT 1 FROM market.daily_bars bt
                      WHERE bt.instrument_id = i.instrument_id
                        AND bt.trade_date <= $1::date
                        AND bt.trade_date > ($1::date - INTERVAL '60 days'))
         AND NOT EXISTS (SELECT 1 FROM market.stock_suspend_calendar sc
                          WHERE sc.instrument_id = i.instrument_id
                            AND sc.trade_date = $1::date AND sc.suspend_type = 'S')
    ),
    -- 当日有 K 线但没有成交量 = 停牌/当日无成交：这类标的既算不出有效估值，也不该
    -- 让整个市场永久"未就绪"（2026-11-29 生产实证：01440 应星控股停牌仍写回 close）。
    -- 单独回传代码供页面提示，但不计入"缺数据"分母。
    unpriced AS (
      SELECT DISTINCT b.instrument_id, i.canonical_code
        FROM raw_target t
        JOIN core.instruments i ON i.instrument_id = t.instrument_id
        JOIN market.daily_bars b ON b.instrument_id = t.instrument_id AND b.trade_date = $1::date
       WHERE COALESCE(b.volume, 0) <= 0
    ),
    target AS (
      SELECT t.instrument_id, t.canonical_code
        FROM raw_target t
       WHERE NOT EXISTS (SELECT 1 FROM unpriced u WHERE u.instrument_id = t.instrument_id)
    ),
    bar_ready AS (
      SELECT DISTINCT b.instrument_id
        FROM market.daily_bars b
       WHERE b.trade_date = $1::date AND b.close IS NOT NULL
    ),
    valuation_ready AS (
      SELECT DISTINCT v.instrument_id
        FROM market.daily_valuations v
       WHERE v.trade_date = $1::date AND v.pb IS NOT NULL
    )
    SELECT
      COUNT(*)::int AS target_count,
      COUNT(*) FILTER (WHERE b.instrument_id IS NOT NULL AND v.instrument_id IS NOT NULL)::int AS both_ready_count,
      COUNT(*) FILTER (WHERE b.instrument_id IS NULL)::int AS missing_bar_count,
      COUNT(*) FILTER (WHERE v.instrument_id IS NULL)::int AS missing_valuation_count,
      (SELECT MAX(f.rate_date)::text
         FROM market.fx_rates f
        WHERE f.base_currency = 'HKD' AND f.quote_currency = 'CNY' AND f.rate_date <= $1::date) AS fx_date,
      (SELECT COALESCE(json_agg(code ORDER BY code), '[]'::json)
         FROM (SELECT DISTINCT canonical_code AS code FROM unpriced) u) AS unpriced_codes,
      (SELECT COALESCE(json_agg(code ORDER BY code), '[]'::json)
         FROM (SELECT t2.canonical_code AS code
                 FROM target t2
                WHERE NOT EXISTS (SELECT 1 FROM valuation_ready v2 WHERE v2.instrument_id = t2.instrument_id)
                ORDER BY t2.canonical_code LIMIT 20) miss) AS missing_pb_codes
      FROM target t
      LEFT JOIN bar_ready b USING (instrument_id)
      LEFT JOIN valuation_ready v USING (instrument_id)`,
  [asOfDate]);
  const row = rows[0] || {};
  const targetCount = Number(row.target_count || 0);
  const bothReadyCount = Number(row.both_ready_count || 0);
  return {
    targetCount,
    bothReadyCount,
    missingBarCount: Number(row.missing_bar_count || 0),
    missingValuationCount: Number(row.missing_valuation_count || 0),
    // 双齐缺口 = 目标池证券数 − 同证券双齐数（同一证券同时缺两侧时只算 1 个覆盖缺口）。
    missingCoverageCount: Math.max(targetCount - bothReadyCount, 0),
    fxDate: row.fx_date ? String(row.fx_date).slice(0, 10) : null,
    unpricedCodes: Array.isArray(row.unpriced_codes) ? row.unpriced_codes.map(String) : [],
    missingPbCodes: Array.isArray(row.missing_pb_codes) ? row.missing_pb_codes.map(String) : [],
  };
}

/**
 * 港股选股补估值：批量按 (instrument_id, trade_date, source_id) 幂等写入。
 * 行由数据层给出标准字段（total_market_cap 已是元、dividend_yield_ttm 已是小数），
 * 这里只负责落库，不做单位换算与口径判断；币种必须随行写入，避免 HKD 被当成人民币。
 */
async function upsertDailyValuationRows({ rows = [], sourceId }, tx) {
  const list = (rows || []).filter(row => row && row.instrumentId && row.tradeDate).map(row => ({
    instrument_id: Number(row.instrumentId),
    trade_date: row.tradeDate,
    pe_static: row.peStatic === undefined ? null : row.peStatic,
    pe_ttm: row.peTtm === undefined ? null : row.peTtm,
    pb: row.pb === undefined ? null : row.pb,
    dividend_yield_ttm: row.dividendYield === undefined ? null : row.dividendYield,
    total_market_cap: row.totalMarketCap === undefined ? null : row.totalMarketCap,
    circulating_market_cap: row.circulatingMarketCap === undefined ? null : row.circulatingMarketCap,
    currency_code: row.currencyCode || null,
  }));
  if (!list.length) return 0;
  const exec = executorOf(tx);
  const result = await exec(`
    INSERT INTO market.daily_valuations(instrument_id,trade_date,source_id,pe_static,pe_ttm,pb,dividend_yield_ttm,
      total_market_cap,circulating_market_cap,currency_code)
    SELECT x.instrument_id,x.trade_date,$2,x.pe_static,x.pe_ttm,x.pb,x.dividend_yield_ttm,
           x.total_market_cap,x.circulating_market_cap,x.currency_code
      FROM jsonb_to_recordset($1::jsonb) AS x(instrument_id bigint,trade_date date,pe_static numeric,pe_ttm numeric,
           pb numeric,dividend_yield_ttm numeric,total_market_cap numeric,circulating_market_cap numeric,currency_code text)
    ON CONFLICT(instrument_id,trade_date,source_id) DO UPDATE SET
      pe_static=COALESCE(EXCLUDED.pe_static,market.daily_valuations.pe_static),
      pe_ttm=COALESCE(EXCLUDED.pe_ttm,market.daily_valuations.pe_ttm),
      pb=COALESCE(EXCLUDED.pb,market.daily_valuations.pb),
      dividend_yield_ttm=COALESCE(EXCLUDED.dividend_yield_ttm,market.daily_valuations.dividend_yield_ttm),
      total_market_cap=COALESCE(EXCLUDED.total_market_cap,market.daily_valuations.total_market_cap),
      circulating_market_cap=COALESCE(EXCLUDED.circulating_market_cap,market.daily_valuations.circulating_market_cap),
      currency_code=COALESCE(EXCLUDED.currency_code,market.daily_valuations.currency_code),
      ingested_at=now()
    -- B2-3：无变化行不触发物理更新与 ingested_at 刷新（重复快照不再制造死元组/TOAST 重写）。
    WHERE (market.daily_valuations.pe_static,market.daily_valuations.pe_ttm,market.daily_valuations.pb,
           market.daily_valuations.dividend_yield_ttm,market.daily_valuations.total_market_cap,
           market.daily_valuations.circulating_market_cap,market.daily_valuations.currency_code)
      IS DISTINCT FROM
          (COALESCE(EXCLUDED.pe_static,market.daily_valuations.pe_static),
           COALESCE(EXCLUDED.pe_ttm,market.daily_valuations.pe_ttm),
           COALESCE(EXCLUDED.pb,market.daily_valuations.pb),
           COALESCE(EXCLUDED.dividend_yield_ttm,market.daily_valuations.dividend_yield_ttm),
           COALESCE(EXCLUDED.total_market_cap,market.daily_valuations.total_market_cap),
           COALESCE(EXCLUDED.circulating_market_cap,market.daily_valuations.circulating_market_cap),
           COALESCE(EXCLUDED.currency_code,market.daily_valuations.currency_code))`, [JSON.stringify(list), sourceId]);
  const changedCount = result && Number.isFinite(Number(result.rowCount)) ? Number(result.rowCount) : 0;
  if (changedCount > 0) {
    try {
      await bumpRevision(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK, {}, tx || undefined);
    } catch (err) {
      console.warn('[hkSyncRepository] bumpRevision failed for STOCK_SELECTION_INPUTS_HK (daily_valuations):', err && err.message ? err.message : String(err));
      if (tx) throw err;
    }
  }
  return list.length;
}

/** 港股选股补收盘价：批量按 (instrument_id, trade_date, source_id) 幂等写入 OHLC。 */
async function upsertDailyBarRows({ rows = [], sourceId }, tx) {
  const list = (rows || []).filter(row => row && row.instrumentId && row.tradeDate).map(row => ({
    instrument_id: Number(row.instrumentId),
    trade_date: row.tradeDate,
    open: row.open === undefined ? null : row.open,
    high: row.high === undefined ? null : row.high,
    low: row.low === undefined ? null : row.low,
    close: row.close === undefined ? null : row.close,
    volume: row.volume === undefined ? null : row.volume,
    amount: row.amount === undefined ? null : row.amount,
  }));
  if (!list.length) return 0;
  const exec = executorOf(tx);
  const result = await exec(`
    INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,open,high,low,close,volume,amount)
    SELECT x.instrument_id,x.trade_date,$2,x.open,x.high,x.low,x.close,x.volume,x.amount
      FROM jsonb_to_recordset($1::jsonb) AS x(instrument_id bigint,trade_date date,open numeric,high numeric,
           low numeric,close numeric,volume numeric,amount numeric)
    ON CONFLICT(instrument_id,trade_date,source_id) DO UPDATE SET
      open=EXCLUDED.open,high=EXCLUDED.high,low=EXCLUDED.low,close=EXCLUDED.close,
      volume=EXCLUDED.volume,amount=EXCLUDED.amount,ingested_at=now()
    -- B2-3：无变化行不触发物理更新与 ingested_at 刷新。
    WHERE (market.daily_bars.open,market.daily_bars.high,market.daily_bars.low,market.daily_bars.close,
           market.daily_bars.volume,market.daily_bars.amount)
      IS DISTINCT FROM
          (EXCLUDED.open,EXCLUDED.high,EXCLUDED.low,EXCLUDED.close,EXCLUDED.volume,EXCLUDED.amount)`, [JSON.stringify(list), sourceId]);
  const changedCount = result && Number.isFinite(Number(result.rowCount)) ? Number(result.rowCount) : 0;
  if (changedCount > 0) {
    try {
      await bumpRevision(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK, {}, tx || undefined);
    } catch (err) {
      console.warn('[hkSyncRepository] bumpRevision failed for STOCK_SELECTION_INPUTS_HK (daily_bars):', err && err.message ? err.message : String(err));
      if (tx) throw err;
    }
  }
  return list.length;
}

module.exports = {
  findInstrumentMeta,
  loadFsTableTypes,
  loadHkCoverageDates,
  loadHkTradeCalendar,
  listCodesWithRecentBars,
  listHkReadyTargetCodes,
  listCodesMissingDailyBar,
  loadHkPeriodReadiness,
  upsertDailyValuationRows,
  upsertDailyBarRows,
};

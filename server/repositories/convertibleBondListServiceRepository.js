const { pool } = require('../db/connection');

// 自 server/services/convertibleBondListService.js 迁入的数据读写函数（只做标准事实读写，业务判定仍留在服务层）。

async function fetchCoupons(instrumentIds) {
  if (!instrumentIds.length) return new Map();
  const { rows } = await pool.query(`
    SELECT instrument_id,interest_year,coupon_rate,pay_date,pre_tax_interest,after_tax_interest
      FROM fundamental.convertible_bond_coupon_schedule
     WHERE instrument_id=ANY($1::bigint[])
     ORDER BY instrument_id,interest_year
  `, [instrumentIds]);
  const result = new Map();
  for (const row of rows) {
    const key = String(row.instrument_id);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(row);
  }
  return result;
}

async function fetchStockHistory(stockIds, tradeDate) {
  if (!stockIds.length) return new Map();
  const { rows } = await pool.query(`
    SELECT instrument_id,trade_date,close
      FROM (
        SELECT instrument_id,trade_date,close,
               ROW_NUMBER() OVER (PARTITION BY instrument_id ORDER BY trade_date DESC) AS rn
          FROM market.daily_bars
         WHERE instrument_id=ANY($1::bigint[]) AND trade_date <= $2::date AND close > 0
      ) history
     WHERE rn <= 251
     ORDER BY instrument_id,trade_date DESC
  `, [stockIds, tradeDate]);
  const history = new Map();
  for (const row of rows) {
    if (!history.has(String(row.instrument_id))) history.set(String(row.instrument_id), []);
    const list = history.get(String(row.instrument_id));
    if (list.length < 251) list.push(row);
  }
  return history;
}

async function fetchBondHistoricalMinClose(instrumentIds, targetTradeDate, client = pool) {
  if (!Array.isArray(instrumentIds) || !instrumentIds.length || !targetTradeDate) return new Map();
  const { rows } = await client.query(`
    SELECT t.instrument_id,
           s.prev_min_close,
           s.history_days,
           s.history_start_date
      FROM unnest($1::bigint[]) AS t(instrument_id)
      CROSS JOIN LATERAL (
        SELECT MIN(m.close) AS prev_min_close,
               COUNT(*)::int AS history_days,
               to_char(MIN(m.trade_date), 'YYYY-MM-DD') AS history_start_date
          FROM market.convertible_bond_daily_metrics m
         WHERE m.instrument_id = t.instrument_id
           AND m.trade_date < $2::date
           AND m.close > 0
      ) s
     WHERE s.history_days > 0
  `, [instrumentIds, targetTradeDate]);
  return new Map(rows.map(r => [String(r.instrument_id), r]));
}

async function fetchUniverseRows(tradeDate) {
  const { rows } = await pool.query(`
    WITH bond_rows AS (
      SELECT DISTINCT ON (m.instrument_id)
             m.instrument_id,m.trade_date,m.close,m.conversion_value,m.conversion_premium_pct,
             m.bond_value,m.bond_premium_pct,m.raw_payload,
             p.stock_instrument_id,p.bond_short_name,p.remain_size,
             p.maturity_date,p.value_date,p.current_conv_price,p.rate_clause,p.coupon_rate,p.maturity_call_price,
             p.raw_payload AS profile_payload,p.newest_rating,p.issue_rating,
             b.canonical_code,b.name AS instrument_name,u.status,b.list_date,b.delist_date,
             s.canonical_code AS stock_code,s.name AS stock_name,
             sb.stock_trade_date,sb.stock_close,sb.stock_prev_close,sv.stock_pb,sv.stock_dividend_yield,sv.stock_market_cap,
             f.data AS financial_data,f.report_end_date AS financial_period_end,
             fh.report_date AS fund_report_date,fh.remain_size_ratio AS fund_ratio,
             fh.holding_quantity AS fund_quantity,
             put_term.trigger_ratio AS put_trigger_ratio,
             put_term.observation_days AS put_observation_days,
             put_term.required_days AS put_required_days,
             put_term.clause_text AS put_term_clause
        FROM market.convertible_bond_daily_metrics m
        JOIN fundamental.convertible_bond_profiles p ON p.instrument_id=m.instrument_id
        JOIN core.instruments b ON b.instrument_id=m.instrument_id
        JOIN public.bond_unified u ON u.instrument_id=m.instrument_id
        LEFT JOIN core.instruments s ON s.instrument_id=p.stock_instrument_id
        -- 只取最近两条行情（2026-11-10 反馈 #32）：原来用窗口函数给该股全部历史排序再取 rn=1/2，
        -- 单次列表要按 310 只正股各扫一遍完整历史（约 12 万页缓冲），首次打开要 5 秒以上。
        LEFT JOIN LATERAL (
          SELECT (array_agg(trade_date ORDER BY trade_date DESC,source_id DESC))[1] AS stock_trade_date,
                 (array_agg(close ORDER BY trade_date DESC,source_id DESC))[1] AS stock_close,
                 (array_agg(close ORDER BY trade_date DESC,source_id DESC))[2] AS stock_prev_close
            FROM (
              SELECT trade_date,close,source_id
                FROM market.daily_bars
               WHERE instrument_id=p.stock_instrument_id AND trade_date <= $1::date AND close > 0
               ORDER BY trade_date DESC,source_id DESC LIMIT 2
            ) x
        ) sb ON true
        LEFT JOIN LATERAL (
          SELECT pb AS stock_pb,dividend_yield_ttm AS stock_dividend_yield,total_market_cap AS stock_market_cap
            FROM market.daily_valuations
           WHERE instrument_id=p.stock_instrument_id AND trade_date <= $1::date
           ORDER BY trade_date DESC,source_id DESC LIMIT 1
        ) sv ON true
        LEFT JOIN bond_safety_financial_cache f ON f.ts_code=s.canonical_code
        LEFT JOIN LATERAL (
          SELECT report_date,remain_size_ratio,holding_quantity
            FROM fundamental.convertible_bond_fund_holdings
           WHERE instrument_id=m.instrument_id AND report_date <= $1::date
           ORDER BY report_date DESC LIMIT 1
        ) fh ON true
        LEFT JOIN LATERAL (
          SELECT trigger_ratio,observation_days,required_days,clause_text
            FROM fundamental.convertible_bond_terms
           WHERE instrument_id=m.instrument_id AND term_type='put'
             AND effective_from <= $1::date
             AND (effective_to IS NULL OR effective_to >= $1::date)
           ORDER BY effective_from DESC,term_id DESC LIMIT 1
        ) put_term ON true
       WHERE m.trade_date=$1::date
         AND u.status='listed'
         AND (u.issue_type IS NULL OR u.issue_type NOT IN ('定向','私募'))
         AND (b.list_date IS NULL OR b.list_date <= $1::date)
         AND (b.delist_date IS NULL OR b.delist_date > $1::date)
         AND (p.maturity_date IS NULL OR p.maturity_date >= $1::date)
         AND (p.conv_end_date IS NULL OR p.conv_end_date >= $1::date)
         AND (u.conv_stop_date IS NULL OR u.conv_stop_date > $1::date)
         -- 生命周期必须可判定（2026-10-31 反馈 #17）：到期日、转股截止日、退市日全空的债券无法证明目标日仍在市，
         -- 而行情源对已到期僵尸债仍会返回当日冻结价（成交量 0），单靠“当日有行情”会把它混进上市列表。
         -- 缺字段的债券由 fetchLifecycleUndetermined 登记数据质量问题，主档补齐后自动回到列表。
         AND (p.maturity_date IS NOT NULL OR p.conv_end_date IS NOT NULL OR b.delist_date IS NOT NULL)
       ORDER BY m.instrument_id,m.source_id DESC
    )
    SELECT * FROM bond_rows ORDER BY canonical_code
  `, [tradeDate]);
  return rows;
}

// 目标日有行情、但生命周期（到期日/转股截止日/退市日）全空而被排除的债券。
// 用于登记可追溯的数据质量问题（反馈 #17：不能在页面上按名称隐藏）。
async function fetchLifecycleUndetermined(tradeDate) {
  const { rows } = await pool.query(`
    SELECT DISTINCT m.instrument_id, b.canonical_code AS bond_code, b.name AS bond_name,
           m.close, m.raw_payload->>'vol' AS vol, m.raw_payload->>'amount' AS amount
      FROM market.convertible_bond_daily_metrics m
      JOIN fundamental.convertible_bond_profiles p ON p.instrument_id=m.instrument_id
      JOIN core.instruments b ON b.instrument_id=m.instrument_id
      JOIN public.bond_unified u ON u.instrument_id=m.instrument_id
     WHERE m.trade_date=$1::date
       AND u.status='listed'
       AND (u.issue_type IS NULL OR u.issue_type NOT IN ('定向','私募'))
       AND (b.list_date IS NULL OR b.list_date <= $1::date)
       AND b.delist_date IS NULL
       AND p.maturity_date IS NULL
       AND p.conv_end_date IS NULL
     ORDER BY b.canonical_code
  `, [tradeDate]);
  return rows;
}

async function select_market_convertible_bond_daily_metrics(params, client = pool) {
  return client.query(`
    SELECT MAX(trade_date)::text AS trade_date
      FROM market.convertible_bond_daily_metrics
  `);
}

async function select_analytics_convertible_bond_list_metrics_daily(params, client = pool) {
  return client.query(`
    SELECT MAX(trade_date)::text AS trade_date
      FROM analytics.convertible_bond_list_metrics_daily
     WHERE formula_version=$1
  `, params);
}

async function select_bond_safety_snapshots(params, client = pool) {
  return client.query(`
      SELECT data
        FROM bond_safety_snapshots
       WHERE publication_status = 'published'
       ORDER BY id DESC
       LIMIT 1
    `);
}

async function insert_analytics_convertible_bond_list_metrics_daily(params, client = pool) {
  return client.query(`
        INSERT INTO analytics.convertible_bond_list_metrics_daily
          (trade_date,instrument_id,formula_version,theoretical_option_value,theoretical_value,theoretical_deviation_pct,
           stock_volatility,call_trigger_price,bond_market_cap_ratio,asset_liability_ratio,fund_holding_ratio,
           turnover_rate,maturity_yield_pre_tax,earliest_put_trigger_date,earliest_put_remaining_years,
           expected_put_payment_date,put_yield_pre_tax,put_yield_after_tax,double_low,financial_period_end,
           fund_report_date,input_hash,data_status,diagnostics,calculated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,now())
        ON CONFLICT(trade_date,instrument_id,formula_version) DO UPDATE SET
          theoretical_option_value=EXCLUDED.theoretical_option_value,theoretical_value=EXCLUDED.theoretical_value,
          theoretical_deviation_pct=EXCLUDED.theoretical_deviation_pct,stock_volatility=EXCLUDED.stock_volatility,
          call_trigger_price=EXCLUDED.call_trigger_price,bond_market_cap_ratio=EXCLUDED.bond_market_cap_ratio,
          asset_liability_ratio=EXCLUDED.asset_liability_ratio,fund_holding_ratio=EXCLUDED.fund_holding_ratio,
          turnover_rate=EXCLUDED.turnover_rate,maturity_yield_pre_tax=EXCLUDED.maturity_yield_pre_tax,
          earliest_put_trigger_date=EXCLUDED.earliest_put_trigger_date,earliest_put_remaining_years=EXCLUDED.earliest_put_remaining_years,
          expected_put_payment_date=EXCLUDED.expected_put_payment_date,put_yield_pre_tax=EXCLUDED.put_yield_pre_tax,
          put_yield_after_tax=EXCLUDED.put_yield_after_tax,double_low=EXCLUDED.double_low,
          financial_period_end=EXCLUDED.financial_period_end,fund_report_date=EXCLUDED.fund_report_date,
          input_hash=EXCLUDED.input_hash,data_status=EXCLUDED.data_status,diagnostics=EXCLUDED.diagnostics,calculated_at=now()
      `, params);
}

async function select_analytics_convertible_bond_list_metrics_daily_1(params, client = pool) {
  return client.query(`
      SELECT * FROM analytics.convertible_bond_list_metrics_daily
       WHERE trade_date=$1::date AND formula_version=$2
    `, params);
}

module.exports = {
  fetchCoupons,
  fetchStockHistory,
  fetchBondHistoricalMinClose,
  fetchUniverseRows,
  fetchLifecycleUndetermined,
  select_market_convertible_bond_daily_metrics,
  select_analytics_convertible_bond_list_metrics_daily,
  select_bond_safety_snapshots,
  insert_analytics_convertible_bond_list_metrics_daily,
  select_analytics_convertible_bond_list_metrics_daily_1,
};

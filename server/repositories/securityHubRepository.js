// 证券分析全景聚合只读仓储（2026-11-26）
// 职责：只做标准层与已发布快照的只读联表查询；不触发任何外部行情/公告请求，不做业务裁决。
const { pool } = require('../db/connection');
const { buildCaseFilter } = require('./arbitrageServiceRepository');

// 统一公司归属解析：优先 core.company_instruments，可转债缺直连时经正股回到公司。
const COMPANY_ID_SQL = `COALESCE(
  (SELECT ci.company_id FROM core.company_instruments ci
    WHERE ci.instrument_id = i.instrument_id
    ORDER BY ci.valid_from DESC NULLS LAST LIMIT 1),
  (SELECT ci2.company_id FROM fundamental.convertible_bond_profiles cbp
     JOIN core.company_instruments ci2 ON ci2.instrument_id = cbp.stock_instrument_id
    WHERE cbp.instrument_id = i.instrument_id
    ORDER BY ci2.valid_from DESC NULLS LAST LIMIT 1)
)`;

async function findInstrumentWithCompany({ canonicalCode }, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT i.instrument_id::text AS instrument_id,
            i.canonical_code,
            regexp_replace(COALESCE(i.name, ''), '<[^>]+>', '', 'g') AS name,
            i.asset_class,
            i.market,
            i.exchange_code,
            i.currency_code,
            i.status,
            i.list_date::text AS list_date,
            i.delist_date::text AS delist_date,
            ${COMPANY_ID_SQL}::text AS company_id,
            (SELECT cbp.stock_instrument_id::text
               FROM fundamental.convertible_bond_profiles cbp
              WHERE cbp.instrument_id = i.instrument_id LIMIT 1) AS stock_instrument_id
       FROM core.instruments i
      WHERE upper(i.canonical_code) = upper($1)
      LIMIT 1`,
    [canonicalCode],
  );
  return rows[0] || null;
}

// 同公司全谱系证券（A 股 / H 股 / 公募可转债）+ 库内最新收盘价
// 只纳入公募可转债：排除定向/私募发行（convertible_bond_issuance.issue_type）与非公募品种（cb_type 非 CB/空，如私募 EB）。
// 已退市转债仍返回但显式标记，排序后置。
async function listCompanySecurities({ instrumentId, companyId, stockInstrumentId }, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `WITH seed_stocks AS (
       SELECT $1::bigint AS id
       UNION SELECT $3::bigint WHERE $3::bigint IS NOT NULL
       UNION SELECT ci.instrument_id
               FROM core.company_instruments ci
              WHERE $2::bigint IS NOT NULL AND ci.company_id = $2::bigint
     ),
     related_ids AS (
       SELECT id AS instrument_id FROM seed_stocks
       UNION SELECT cbp.instrument_id
               FROM fundamental.convertible_bond_profiles cbp
               LEFT JOIN fundamental.convertible_bond_issuance iss0 ON iss0.instrument_id = cbp.instrument_id
              WHERE cbp.stock_instrument_id IN (SELECT id FROM seed_stocks)
                AND COALESCE(cbp.cb_type, 'CB') IN ('CB', '')
                AND (iss0.issue_type IS NULL OR iss0.issue_type NOT IN ('定向','私募'))
     )
     SELECT i.instrument_id::text AS instrument_id,
            i.canonical_code,
            regexp_replace(COALESCE(i.name, ''), '<[^>]+>', '', 'g') AS name,
            i.asset_class,
            i.market,
            i.currency_code,
            i.status,
            (i.status = 'delisted' OR (i.delist_date IS NOT NULL AND i.delist_date <= CURRENT_DATE)) AS delisted,
            i.list_date::text AS list_date,
            i.delist_date::text AS delist_date,
            COALESCE(cbm.close, bar.close) AS latest_close,
            COALESCE(cbm.trade_date, bar.trade_date)::text AS latest_trade_date,
            cbp.bond_short_name,
            cbp.stock_instrument_id::text AS stock_instrument_id
       FROM related_ids r
       JOIN core.instruments i ON i.instrument_id = r.instrument_id
       LEFT JOIN fundamental.convertible_bond_profiles cbp ON cbp.instrument_id = i.instrument_id
       LEFT JOIN fundamental.convertible_bond_issuance iss ON iss.instrument_id = i.instrument_id
       LEFT JOIN LATERAL (
         SELECT dm.close, dm.trade_date
           FROM market.convertible_bond_daily_metrics dm
          WHERE i.asset_class = 'convertible_bond' AND dm.instrument_id = i.instrument_id AND dm.close IS NOT NULL
          ORDER BY dm.trade_date DESC LIMIT 1
       ) cbm ON true
       LEFT JOIN LATERAL (
         SELECT b.close, b.trade_date
           FROM market.daily_bars b
          WHERE i.asset_class = 'stock' AND b.instrument_id = i.instrument_id AND b.close IS NOT NULL
          ORDER BY b.trade_date DESC LIMIT 1
       ) bar ON true
      WHERE i.asset_class IN ('stock', 'convertible_bond')
        AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
        AND (
          i.asset_class = 'stock'
          OR (
            cbp.instrument_id IS NOT NULL
            AND COALESCE(cbp.cb_type, 'CB') IN ('CB', '')
            AND (iss.issue_type IS NULL OR iss.issue_type NOT IN ('定向','私募'))
          )
        )
      ORDER BY CASE i.asset_class WHEN 'stock' THEN 0 ELSE 1 END,
               CASE i.market WHEN 'CN' THEN 0 WHEN 'HK' THEN 1 ELSE 2 END,
               CASE WHEN i.status = 'listed' OR i.status IS NULL THEN 0 ELSE 1 END,
               i.canonical_code`,
    [instrumentId, companyId || null, stockInstrumentId || null],
  );
  return rows;
}

async function readLatestFxRate({ baseCurrency, quoteCurrency }, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT f.rate, f.rate_date::text AS rate_date,
            COALESCE(ds.source_code, ds.source_name, '') AS source
       FROM market.fx_rates f
       LEFT JOIN ops.data_sources ds ON ds.source_id = f.source_id
      WHERE f.base_currency = $1 AND f.quote_currency = $2
      ORDER BY f.rate_date DESC, f.fetched_at DESC NULLS LAST LIMIT 1`,
    [baseCurrency, quoteCurrency],
  );
  return rows[0] || null;
}

// 旗下/关联可转债核心状态（只读标准层 + 已发布/最新计算视图）
async function listRelatedBondDetails({ bondInstrumentIds }, tx) {
  const ids = (bondInstrumentIds || []).map(String).filter(Boolean);
  if (!ids.length) return [];
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT i.instrument_id::text AS instrument_id,
            i.canonical_code AS bond_code,
            split_part(i.canonical_code, '.', 1) AS security_code,
            COALESCE(NULLIF(p.bond_short_name, ''), i.name) AS bond_name,
            i.status,
            (i.status = 'delisted' OR (i.delist_date IS NOT NULL AND i.delist_date <= CURRENT_DATE)) AS delisted,
            i.list_date::text AS list_date,
            i.delist_date::text AS delist_date,
            p.remain_size,
            p.current_conv_price,
            p.maturity_date::text AS maturity_date,
            p.conv_start_date::text AS conv_start_date,
            p.conv_end_date::text AS conv_end_date,
            p.conv_stop_date::text AS conv_stop_date,
            p.newest_rating AS rating,
            dm.trade_date::text AS trade_date,
            dm.close AS price,
            dm.conversion_value,
            dm.conversion_premium_pct,
            lm.double_low,
            lm.maturity_yield_pre_tax AS ytm_pre_tax,
            call_v.business_status AS call_status,
            call_v.official_status AS call_official_status,
            call_v.last_trade_date::text AS call_last_trade_date,
            call_v.last_conversion_date::text AS call_last_conversion_date,
            call_v.matched_days AS call_matched_days,
            call_v.required_days AS call_required_days,
            call_v.observation_days AS call_observation_days,
            call_v.no_call_until::text AS no_call_until,
            rev_v.business_status AS revision_status,
            rev_v.matched_days AS revision_matched_days,
            rev_v.required_days AS revision_required_days,
            rev_v.observation_days AS revision_observation_days,
            rev_v.next_eligible_date::text AS revision_next_eligible_date,
            motive.motive_level AS revision_motive_level
       FROM core.instruments i
       JOIN fundamental.convertible_bond_profiles p ON p.instrument_id = i.instrument_id
       LEFT JOIN fundamental.convertible_bond_issuance iss ON iss.instrument_id = i.instrument_id
       LEFT JOIN LATERAL (
         SELECT trade_date, close, conversion_value, conversion_premium_pct
           FROM market.convertible_bond_daily_metrics
          WHERE instrument_id = i.instrument_id
          ORDER BY trade_date DESC LIMIT 1
       ) dm ON true
       LEFT JOIN LATERAL (
         SELECT double_low, maturity_yield_pre_tax
           FROM analytics.convertible_bond_list_metrics_daily
          WHERE instrument_id = i.instrument_id
          ORDER BY trade_date DESC, calculated_at DESC LIMIT 1
       ) lm ON true
       LEFT JOIN analytics.convertible_bond_call_latest call_v ON call_v.instrument_id = i.instrument_id
       LEFT JOIN analytics.convertible_bond_revision_latest rev_v ON rev_v.instrument_id = i.instrument_id
       LEFT JOIN LATERAL (
         SELECT motive_level
           FROM analytics.convertible_bond_revision_motive_daily
          WHERE instrument_id = i.instrument_id
          ORDER BY trade_date DESC, calculated_at DESC LIMIT 1
       ) motive ON true
      WHERE i.instrument_id = ANY($1::bigint[])
        AND COALESCE(p.cb_type, 'CB') IN ('CB', '')
        AND (iss.issue_type IS NULL OR iss.issue_type NOT IN ('定向','私募'))
      ORDER BY CASE WHEN i.status = 'listed' OR i.status IS NULL THEN 0 ELSE 1 END,
               i.list_date DESC NULLS LAST, i.canonical_code`,
    [ids],
  );
  return rows;
}

async function readLatestPublishedSafetyRatings(tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT data FROM bond_safety_snapshots
      WHERE publication_status = 'published'
      ORDER BY id DESC LIMIT 1`,
  );
  return rows[0] && Array.isArray(rows[0].data) ? rows[0].data : [];
}

// 关联套利案件：区分 target（被收购/被合并标的）与 reference（换股吸收合并方）
// 价格只读库内 market_quote_cache 或 market.daily_bars，不触发外部实时报价请求。
async function listRelatedArbitrageCases({ instrumentIds, buyerOfferPattern }, tx) {
  const ids = (instrumentIds || []).map(String).filter(Boolean);
  if (!ids.length) return [];
  const runner = tx || pool;
  const filter = buildCaseFilter(buyerOfferPattern);
  const { rows } = await runner.query(
    `SELECT c.case_id::text AS case_id,
            c.market,
            c.strategy_type,
            c.event_status,
            c.offer_price,
            c.cash_choice_price,
            c.cash_component,
            c.swap_ratio,
            c.subscription_price,
            c.rights_units_per_new_share,
            c.announced_at::text AS announced_at,
            c.expected_completion_date::text AS expected_completion_date,
            c.terms_updated_at,
            c.target_instrument_id::text AS target_instrument_id,
            c.reference_instrument_id::text AS reference_instrument_id,
            ti.canonical_code AS target_code,
            regexp_replace(COALESCE(ti.name, ''), '<[^>]+>', '', 'g') AS target_name,
            ri.canonical_code AS ref_code,
            regexp_replace(COALESCE(ri.name, ''), '<[^>]+>', '', 'g') AS ref_name,
            rwi.canonical_code AS rights_code,
            COALESCE(tq.price, tb.close) AS target_price,
            COALESCE(tq.quote_time::text, tb.trade_date::text) AS target_price_as_of,
            CASE WHEN tq.price IS NOT NULL THEN 'quote_cache' ELSE 'daily_bars' END AS target_price_source,
            COALESCE(rq.price, rb.close) AS ref_price,
            count(*) OVER() AS total_count
       FROM event.arbitrage_cases c
       LEFT JOIN core.instruments ti ON ti.instrument_id = c.target_instrument_id
       LEFT JOIN core.instruments ri ON ri.instrument_id = c.reference_instrument_id
       LEFT JOIN core.instruments rwi ON rwi.instrument_id = c.rights_instrument_id
       LEFT JOIN LATERAL (
         SELECT q.price, q.quote_time, q.source
           FROM public.market_quote_cache q
          WHERE ti.canonical_code IS NOT NULL
            AND (upper(q.symbol) = upper(ti.canonical_code)
                 OR (upper(q.code) = upper(split_part(ti.canonical_code, '.', 1))
                     AND upper(COALESCE(q.market, '')) = upper(COALESCE(ti.market, ''))))
            AND q.price IS NOT NULL
          ORDER BY q.fetched_at DESC LIMIT 1
       ) tq ON true
       LEFT JOIN LATERAL (
         SELECT close, trade_date FROM market.daily_bars
          WHERE instrument_id = c.target_instrument_id AND close IS NOT NULL
          ORDER BY trade_date DESC LIMIT 1
       ) tb ON true
       LEFT JOIN LATERAL (
         SELECT q.price, q.quote_time, q.source
           FROM public.market_quote_cache q
          WHERE ri.canonical_code IS NOT NULL
            AND (upper(q.symbol) = upper(ri.canonical_code)
                 OR (upper(q.code) = upper(split_part(ri.canonical_code, '.', 1))
                     AND upper(COALESCE(q.market, '')) = upper(COALESCE(ri.market, ''))))
            AND q.price IS NOT NULL
          ORDER BY q.fetched_at DESC LIMIT 1
       ) rq ON true
       LEFT JOIN LATERAL (
         SELECT close, trade_date FROM market.daily_bars
          WHERE c.reference_instrument_id IS NOT NULL
            AND instrument_id = c.reference_instrument_id AND close IS NOT NULL
          ORDER BY trade_date DESC LIMIT 1
       ) rb ON true
      WHERE ${filter}
        AND (c.target_instrument_id = ANY($1::bigint[])
             OR c.reference_instrument_id = ANY($1::bigint[]))
      ORDER BY c.terms_updated_at DESC NULLS LAST, c.case_id DESC
      LIMIT 12`,
    [ids],
  );
  return rows;
}

// 选股中心公开状态（适配 0.9.5.15–0.9.5.21 轻量归档）
// 只读已发布指针 + 组合成员；不再依赖被裁剪的 candidates 淘汰行，也不触发实时全市场筛选。
// 按策略分别取最新「周正式（week）」与「日动态（day）」各一条；未入选用 selected=false + 批次 as_of_date 表示。
async function listStockSelectionStatus({ instrumentId, market }, tx) {
  if (!instrumentId || !market) return [];
  const runner = tx || pool;
  const { rows } = await runner.query(
    `WITH pubs AS (
       SELECT p.run_id, p.strategy_id, p.period_type, p.period_key, p.activated_at, p.publication_id,
              s.strategy_code, s.version AS strategy_version,
              r.as_of_date::text AS as_of_date
         FROM analytics.stock_selection_publications p
         JOIN analytics.stock_selection_strategies s ON s.strategy_id = p.strategy_id
         JOIN analytics.stock_selection_runs r ON r.run_id = p.run_id
        WHERE p.market = $2
          AND p.period_type IN ('week','day')
          AND r.is_shadow = false
     ),
     latest AS (
       SELECT DISTINCT ON (strategy_code, period_type) *
         FROM pubs
        ORDER BY strategy_code, period_type, activated_at DESC NULLS LAST, publication_id DESC
     )
     SELECT l.strategy_code, l.strategy_version, l.period_type, l.period_key, l.as_of_date,
            m.slot_no, m.weight_in_market_budget, m.weight_in_equity_target,
            (m.instrument_id IS NOT NULL) AS selected
       FROM latest l
       LEFT JOIN analytics.stock_selection_portfolio_members m
              ON m.run_id = l.run_id AND m.instrument_id = $1::bigint
      ORDER BY l.strategy_code, CASE l.period_type WHEN 'week' THEN 0 ELSE 1 END`,
    [instrumentId, market],
  );
  return rows;
}

// 登录用户的本人持仓与自选状态（严格按 username 隔离）
// 防串标：优先 positions.instrument_id；其次完整标准代码 code+market；历史裸码只在“同公司可归属标的中该裸码唯一”时纳入。
// 返回逐条命中结果，聚合与跨币种拆分在服务层完成。
async function readUserSecurityContext({ username, instrumentIds, canonicalCodes, bareCodes, targetCode }, tx) {
  if (!username) return null;
  const runner = tx || pool;
  const ids = (instrumentIds || []).map(String).filter(Boolean);
  const canonicalUpper = (canonicalCodes || []).map(c => String(c).toUpperCase());
  const bareUpper = (bareCodes || []).map(c => String(c).toUpperCase());
  const [posRes, watchRes, tradeRes] = await Promise.all([
    (canonicalUpper.length || ids.length)
      ? runner.query(
        `WITH allowed AS (
           SELECT i.instrument_id, upper(i.canonical_code) AS canonical_code, upper(i.market) AS market,
                  i.currency_code, i.asset_class,
                  upper(split_part(i.canonical_code, '.', 1)) AS bare,
                  regexp_replace(COALESCE(i.name, ''), '<[^>]+>', '', 'g') AS name
             FROM core.instruments i
            WHERE i.instrument_id = ANY($2::bigint[])
               OR upper(i.canonical_code) = ANY($3::text[])
         ),
         globally_unique_bares AS (
           SELECT upper(split_part(i.canonical_code, '.', 1)) AS bare
             FROM core.instruments i
            GROUP BY 1
           HAVING count(DISTINCT upper(i.canonical_code)) = 1
         )
         SELECT p.account_name, p.code, p.name, p.quantity, p.cost, p.price,
                a.instrument_id::text AS instrument_id, a.canonical_code, a.market,
                a.currency_code, a.asset_class,
                COALESCE(a.name, p.name) AS display_name
           FROM public.positions p
           LEFT JOIN LATERAL (
             SELECT cand.*
               FROM allowed cand
              WHERE cand.instrument_id = p.instrument_id
                 OR (p.instrument_id IS NULL AND cand.canonical_code = upper(p.code))
                 OR (
                   p.instrument_id IS NULL
                   AND COALESCE(p.code, '') <> ''
                   AND cand.bare = upper(split_part(p.code, '.', 1))
                   AND (
                     (strpos(p.code, '.') > 0 AND cand.market = upper(split_part(p.code, '.', 2)))
                     OR (strpos(p.code, '.') = 0
                         AND EXISTS (SELECT 1 FROM globally_unique_bares g WHERE g.bare = upper(p.code)))
                   )
                 )
              ORDER BY (cand.instrument_id = p.instrument_id) DESC, cand.market
              LIMIT 1
           ) a ON true
          WHERE p.username = $1 AND p.quantity > 0
          ORDER BY p.account_name, p.code`,
        [username, ids, canonicalUpper],
      )
      : Promise.resolve({ rows: [] }),
    runner.query(
      `SELECT ts_code FROM public.stock_watchlist
        WHERE username = $1 AND upper(ts_code) = upper($2) LIMIT 1`,
      [username, targetCode],
    ),
    (canonicalUpper.length || bareUpper.length)
      ? runner.query(
        `WITH globally_unique_bares AS (
           SELECT upper(split_part(i.canonical_code, '.', 1)) AS bare
             FROM core.instruments i
            GROUP BY 1
           HAVING count(DISTINCT upper(i.canonical_code)) = 1
         )
         SELECT MAX(t.date) AS latest_trade_date
           FROM public.trades t
          WHERE t.username = $1
            AND (
              upper(t.code) = ANY($2::text[])
              OR (upper(t.code) = ANY($3::text[])
                  AND EXISTS (SELECT 1 FROM globally_unique_bares g WHERE g.bare = upper(t.code)))
            )`,
        [username, canonicalUpper, bareUpper],
      )
      : Promise.resolve({ rows: [] }),
  ]);
  return {
    watchlisted: watchRes.rows.length > 0,
    positions: posRes.rows,
    latestTradeDate: tradeRes.rows[0] ? (tradeRes.rows[0].latest_trade_date || null) : null,
  };
}

module.exports = {
  findInstrumentWithCompany,
  listCompanySecurities,
  readLatestFxRate,
  listRelatedBondDetails,
  readLatestPublishedSafetyRatings,
  listRelatedArbitrageCases,
  listStockSelectionStatus,
  readUserSecurityContext,
};

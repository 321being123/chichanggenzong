'use strict';

// 选股运行/候选查询、水位与实时补列仓储（2026-12-28 Item 11 拆分自 stockSelectionRepository.js）
const { pool } = require('../../db/connection');
const {
  executorOf,
  MARKET_CONFIG,
  SAFE_FINANCIAL_FACT_SQL,
  marketConfig,
  reportMarketParts,
  marketFinancialPredicate,
  marketFinancialCandidatePredicate,
  HK_INSTRUMENT_NAME_FALLBACK,
  HK_INSTRUMENT_NAME_EXPR,
} = require('./sqlPredicates');
const { toNullableInt } = require('./runPublishRepository');
const { readRevisions } = require('../datasetRevisionRepository');
const { selectionInputRevisionKey } = require('../../domain/datasetRevisionKeys');


/** 某渠道是否已有正式（非影子）批次：自动排队只做去重，不判断要不要重算（方案 27.8）。 */
async function hasPeriodRun({ market, periodType, periodKey, strategyCode }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT 1 FROM analytics.stock_selection_runs r
      JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
     WHERE r.market = $1 AND r.period_type = $2 AND r.period_key = $3
       AND r.is_shadow = false AND r.run_kind IN ('daily','weekly')
       AND ($4::text IS NULL OR s.strategy_code = $4::text)
     LIMIT 1`, [market, periodType, periodKey, strategyCode || null]);
  return rows.length > 0;
}

/**
 * 该策略在该市场是否从未产生过任何正式（非影子）日/周批次。
 * 只用于「新策略首次上线」的入队回补判断：从来没有批次的策略，光排当天/本周会让页面
 * 在周批次生成前一直空白（格雷厄姆 2026-11-22 上线后正是这样空了整整一周）。
 */
async function hasNoPeriodRunAtAll({ market, strategyCode }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT 1 FROM analytics.stock_selection_runs r
      JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
     WHERE r.market = $1 AND r.is_shadow = false AND r.run_kind IN ('daily','weekly')
       AND s.strategy_code = $2::text
     LIMIT 1`, [market, strategyCode]);
  return rows.length === 0;
}

async function listRuns({ market, quarter, kind, ownerUsername, ownerSubjectId, publishedOnly, periodType, strategyCode, includeShadow, limit, offset }, tx) {
  const exec = executorOf(tx);
  const conditions = [];
  const params = [];
  if (market) { params.push(market); conditions.push(`r.market = $${params.length}`); }
  if (quarter) { params.push(quarter); conditions.push(`r.quarter = $${params.length}`); }
  if (kind) { params.push(kind); conditions.push(`r.run_kind = $${params.length}`); }
  if (periodType) { params.push(periodType); conditions.push(`r.period_type = $${params.length}`); }
  if (Array.isArray(strategyCode) && strategyCode.length) {
    params.push(strategyCode);
    conditions.push(`s.strategy_code = ANY($${params.length}::text[])`);
  } else if (strategyCode) {
    params.push(strategyCode);
    conditions.push(`s.strategy_code = $${params.length}`);
  }
  // 影子批次默认不出现在普通列表里：它是工程观察渠道，混进正式下拉会让用户以为已上线。
  if (!includeShadow) conditions.push('r.is_shadow = false');
  // 页面批次下拉只列有意义的批次：已正式发布的组合，以及本人的个人测算结果。
  // 未发布的 preview（部分数据预览）既没有可买入席位也不代表本期结论，混在可选列表里只会误导
  // （2026-11-05 用户反馈：同一季度堆了 6 条「未发布」）。
  if (publishedOnly) conditions.push("(r.published_at IS NOT NULL OR r.run_kind = 'personal')");
  // 个人运行只有本人可见；主体（迁移 187 subject_id）优先，缺失时才回退 username（旧记录边界）。
  // 账号删除重建后同名用户拿不到旧结果：新主体与旧行的 owner_subject_id 不相等（方案 27.9）。
  if (ownerUsername || ownerSubjectId) {
    const ownClauses = [];
    if (ownerSubjectId) {
      params.push(ownerSubjectId);
      ownClauses.push(`r.owner_subject_id = $${params.length}::uuid`);
    }
    if (ownerUsername) {
      params.push(ownerUsername);
      ownClauses.push(`(r.owner_subject_id IS NULL AND r.owner_username = $${params.length})`);
    }
    conditions.push(`(r.run_kind <> 'personal' OR (${ownClauses.join(' OR ')}))`);
  } else conditions.push(`r.run_kind <> 'personal'`);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit, offset);
  // 公开批次列表（publishedOnly）按「市场×策略×周期×期次」仅保留最新修订版，并按保留策略收口：
  // 每日最多 30 期、每周最多 5 期、历史季度最多 2 期（线上反馈 #150），消除同日重复修订与历史列表膨胀。
  if (publishedOnly && kind !== 'personal') {
    const { rows } = await exec(`
      WITH filtered AS (
        SELECT r.run_id, r.market, r.run_kind, r.quarter, r.as_of_date::text AS as_of_date, r.strategy_id,
               r.execution_status, r.quality_status, r.business_status, r.universe_count, r.pending_count,
               r.selected_count, r.market_pb, r.market_pe, r.revision, r.published_at, r.owner_username,
               r.position_ratio, r.budget_ratio, s.version AS strategy_version, s.strategy_code,
               r.period_type, r.period_key, r.period_start::text AS period_start, r.period_end::text AS period_end,
               r.is_shadow, r.computed_at, r.created_at,
               ROW_NUMBER() OVER (
                 PARTITION BY r.market, r.strategy_id, r.run_kind, COALESCE(r.period_type, ''),
                              COALESCE(NULLIF(r.period_key, ''), NULLIF(r.quarter, ''), r.as_of_date::text),
                              COALESCE(r.owner_username, '')
                 ORDER BY r.revision DESC NULLS LAST, r.published_at DESC NULLS LAST, r.run_id DESC
               ) AS period_rev_rn
          FROM analytics.stock_selection_runs r
          JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
          ${where}
      ),
      deduped AS (
        SELECT f.*,
               ROW_NUMBER() OVER (
                 PARTITION BY f.market, f.run_kind, COALESCE(f.period_type, ''),
                              CASE
                                WHEN f.run_kind = 'quarterly' OR f.period_type = 'quarter' THEN
                                  CASE WHEN f.strategy_code = 'graham_net_net_v1' THEN 'graham' ELSE 'essentials' END
                                ELSE f.strategy_id::text
                              END
                 ORDER BY f.as_of_date DESC, f.run_id DESC
               ) AS retention_rn
          FROM filtered f
         WHERE f.period_rev_rn = 1
      ),
      capped AS (
        SELECT d.*
          FROM deduped d
         WHERE d.run_kind = 'personal'
            OR (COALESCE(d.period_type, CASE d.run_kind WHEN 'daily' THEN 'day' WHEN 'weekly' THEN 'week' WHEN 'quarterly' THEN 'quarter' ELSE '' END) = 'day' AND d.retention_rn <= 30)
            OR (COALESCE(d.period_type, CASE d.run_kind WHEN 'daily' THEN 'day' WHEN 'weekly' THEN 'week' WHEN 'quarterly' THEN 'quarter' ELSE '' END) = 'week' AND d.retention_rn <= 5)
            OR (COALESCE(d.period_type, CASE d.run_kind WHEN 'daily' THEN 'day' WHEN 'weekly' THEN 'week' WHEN 'quarterly' THEN 'quarter' ELSE '' END) = 'quarter' AND d.retention_rn <= 2)
            OR (COALESCE(d.period_type, CASE d.run_kind WHEN 'daily' THEN 'day' WHEN 'weekly' THEN 'week' WHEN 'quarterly' THEN 'quarter' ELSE '' END) NOT IN ('day', 'week', 'quarter'))
      )
      SELECT run_id, market, run_kind, quarter, as_of_date, strategy_id,
             execution_status, quality_status, business_status, universe_count, pending_count,
             selected_count, market_pb, market_pe, revision, published_at, owner_username,
             position_ratio, budget_ratio, strategy_version, strategy_code,
             period_type, period_key, period_start, period_end,
             is_shadow, computed_at, created_at, COUNT(*) OVER () AS total
        FROM capped
       ORDER BY as_of_date DESC, period_type NULLS LAST, run_id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { rows, total: rows.length ? Number(rows[0].total) : 0 };
  }
  const { rows } = await exec(`
    SELECT r.run_id, r.market, r.run_kind, r.quarter, r.as_of_date::text AS as_of_date, r.strategy_id,
           r.execution_status, r.quality_status, r.business_status, r.universe_count, r.pending_count,
           r.selected_count, r.market_pb, r.market_pe, r.revision, r.published_at, r.owner_username,
           r.position_ratio, r.budget_ratio, s.version AS strategy_version, s.strategy_code,
           r.period_type, r.period_key, r.period_start::text AS period_start, r.period_end::text AS period_end,
           r.is_shadow, r.computed_at, r.created_at, COUNT(*) OVER () AS total
      FROM analytics.stock_selection_runs r
      JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
      ${where}
     ORDER BY r.as_of_date DESC, r.period_type NULLS LAST, r.run_id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { rows, total: rows.length ? Number(rows[0].total) : 0 };
}

async function findRun(runId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT r.*, r.as_of_date::text AS as_of_date_text, r.knowledge_cutoff::text AS knowledge_cutoff_text,
           r.period_start::text AS period_start_text, r.period_end::text AS period_end_text,
           s.version AS strategy_version, s.strategy_code, s.formula_version, s.parameters
      FROM analytics.stock_selection_runs r
      JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
     WHERE r.run_id = $1`, [runId]);
  return rows[0] || null;
}

/** 个人派生事务内锁定源批次，避免源状态/访问权限在复制期间变化。 */
async function findRunForUpdate(runId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT r.*, r.as_of_date::text AS as_of_date_text, r.knowledge_cutoff::text AS knowledge_cutoff_text,
           r.period_start::text AS period_start_text, r.period_end::text AS period_end_text,
           s.version AS strategy_version, s.strategy_code, s.formula_version, s.parameters
      FROM analytics.stock_selection_runs r
      JOIN analytics.stock_selection_strategies s ON s.strategy_id = r.strategy_id
     WHERE r.run_id = $1
     FOR UPDATE OF r`, [runId]);
  return rows[0] || null;
}

/**
 * 周度受控复用候选（B4-1A，方案 27.6）：同市场、同策略、同目标日 T、同信息截止的
 * 共享非影子完整 daily 批次。只返回质量已通过且无待裁决缺口（pending_count=0）的批次。
 * 是否真能复用由服务层比对 `computationInputHash` 与 `computationOutputHash` 后决定；
 * 仓储不自行把「有 daily」当成「可复用」。
 */
/**
 * 可复用的共享非影子 daily（B4-1A / F-13）。
 * 除双向哈希外，还带出周度受控复用判定所需的冻结清单、运行列与内容行数：
 * - `inputManifest` 携带 daily 落库时的 `computationInputWatermark` 与质量/覆盖摘要；
 * - `strategyId` 让复用路径直接沿用源 daily 的策略身份，不重复猜测；
 * - `candidateCount`/`memberCount` 用于证明源 daily 的候选与成员完整存在。
 * 只读，不修改任何批次。
 */
async function listReusableDailyRuns(tx, { market, strategyId, asOfDate, knowledgeCutoff }) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT r.run_id, r.revision, r.computed_at, r.strategy_id,
           r.quality_status, r.business_status, r.pending_count, r.selected_count,
           r.universe_count, r.market_pb, r.market_pe, r.benchmark_code, r.valuation_method,
           r.position_ratio, r.is_shadow,
           r.input_manifest,
           r.input_manifest->>'computationInputHash' AS computation_input_hash,
           r.input_manifest->>'computationOutputHash' AS computation_output_hash,
           r.knowledge_cutoff::text AS knowledge_cutoff_text,
           (SELECT COUNT(*)::int FROM analytics.stock_selection_candidates c WHERE c.run_id = r.run_id) AS candidate_count,
           (SELECT COUNT(*)::int FROM analytics.stock_selection_portfolio_members m WHERE m.run_id = r.run_id) AS member_count
      FROM analytics.stock_selection_runs r
     WHERE r.market = $1 AND r.strategy_id = $2 AND r.as_of_date = $3::date
       AND r.run_kind = 'daily' AND r.is_shadow = false
       AND r.quality_status = 'passed'
       AND COALESCE(r.pending_count, 0) = 0
       AND r.knowledge_cutoff = $4::timestamptz
     ORDER BY r.revision DESC, r.computed_at DESC NULLS LAST, r.run_id DESC`,
  [market, strategyId, asOfDate, knowledgeCutoff]);
  return rows.map(row => ({
    runId: Number(row.run_id),
    revision: Number(row.revision),
    computedAt: row.computed_at,
    strategyId: row.strategy_id === null || row.strategy_id === undefined ? null : Number(row.strategy_id),
    qualityStatus: row.quality_status || null,
    businessStatus: row.business_status || null,
    pendingCount: Number(row.pending_count || 0),
    selectedCount: Number(row.selected_count || 0),
    universeCount: row.universe_count === null || row.universe_count === undefined ? null : Number(row.universe_count),
    marketPb: row.market_pb === null || row.market_pb === undefined ? null : Number(row.market_pb),
    marketPe: row.market_pe === null || row.market_pe === undefined ? null : Number(row.market_pe),
    benchmarkCode: row.benchmark_code || null,
    valuationMethod: row.valuation_method || null,
    positionRatio: row.position_ratio === null || row.position_ratio === undefined ? null : Number(row.position_ratio),
    inputManifest: row.input_manifest && typeof row.input_manifest === 'object' ? row.input_manifest : {},
    computationInputHash: row.computation_input_hash || null,
    computationOutputHash: row.computation_output_hash || null,
    knowledgeCutoff: row.knowledge_cutoff_text || null,
    candidateCount: Number(row.candidate_count || 0),
    memberCount: Number(row.member_count || 0),
  }));
}

/**
 * 计算输入轻量水印（B4-1A / F-13）：一次性汇总目标日纯计算所依赖的冻结事实指纹，
 * 不跑十年 PB 窗口排序、也不跑四条规则引擎。用聚合值（行数/求和/最大值/摘要哈希）覆盖：
 * 股票池 artifact、指数估值、目标日前估值与当日日线、交易日历/停牌、汇率、
 * 可见财报与事实、分红事件、行业归属与分类版本。
 * 任何一只证券的 PB、年度利润、分红、行业版本或汇率原地变化都会改变对应聚合值，
 * 因此可用于「同输入受控复用」与「输入变化即拒绝复用」的严格比对。
 */
async function loadComputationInputWatermark({ market, asOfDate, knowledgeCutoff = null }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT
      (SELECT content_hash
         FROM analytics.stock_selection_universe_artifacts
        WHERE market = $1 AND target_date = $2::date
        ORDER BY created_at DESC NULLS LAST, artifact_id DESC LIMIT 1) AS universe_artifact_hash,
      (SELECT COUNT(*)::text
         FROM analytics.stock_selection_universe_artifacts
        WHERE market = $1 AND target_date = $2::date) AS universe_artifact_count,
      (SELECT md5(COALESCE(string_agg(t.index_code || ':' || COALESCE(t.pb::text, '') || ':'
                     || COALESCE(t.pe_ttm::text, '') || ':' || t.trade_date::text, '|' ORDER BY t.index_code), ''))
         FROM (
           SELECT DISTINCT ON (iv.index_code) iv.index_code, iv.pb, iv.pe_ttm, iv.trade_date
             FROM market.index_valuation_history iv
            WHERE iv.index_code = ANY($3::text[])
              AND iv.valuation_method = 'market_cap_weighted'
              AND iv.trade_date <= $2::date
            ORDER BY iv.index_code, iv.trade_date DESC,
                     CASE WHEN iv.source_code LIKE 'lixinger%' THEN 0 ELSE 1 END
         ) t) AS market_valuation_digest,
      (SELECT COUNT(*)::text FROM market.daily_valuations WHERE trade_date <= $2::date) AS valuation_rows,
      (SELECT COALESCE(SUM(pb), 0)::text FROM market.daily_valuations WHERE trade_date <= $2::date) AS valuation_pb_sum,
      (SELECT COALESCE(SUM(pe_ttm), 0)::text FROM market.daily_valuations WHERE trade_date <= $2::date) AS valuation_pe_sum,
      (SELECT COALESCE(SUM(dividend_yield_ttm), 0)::text FROM market.daily_valuations WHERE trade_date <= $2::date) AS valuation_div_sum,
      (SELECT COALESCE(MAX(ingested_at)::text, '') FROM market.daily_valuations WHERE trade_date <= $2::date) AS valuation_ingested_max,
      (SELECT COUNT(*)::text FROM market.daily_bars WHERE trade_date = $2::date) AS bar_rows_on_date,
      (SELECT COALESCE(SUM(close), 0)::text FROM market.daily_bars WHERE trade_date = $2::date) AS bar_close_sum,
      (SELECT COUNT(*)::text FROM market.trade_calendar
        WHERE exchange = ANY($4::text[]) AND trade_date <= $2::date) AS calendar_rows,
      (SELECT COALESCE(MAX(trade_date)::text, '') FROM market.trade_calendar
        WHERE exchange = ANY($4::text[]) AND trade_date <= $2::date) AS calendar_max_date,
      (SELECT COUNT(*)::text FROM market.stock_suspend_calendar WHERE trade_date <= $2::date) AS suspend_rows,
      (SELECT COALESCE(MAX(trade_date)::text, '') FROM market.stock_suspend_calendar
        WHERE trade_date <= $2::date) AS suspend_max_date,
      (SELECT COUNT(*)::text FROM market.fx_rates) AS fx_rows,
      (SELECT COALESCE(SUM(rate), 0)::text FROM market.fx_rates) AS fx_rate_sum,
      (SELECT COALESCE(MAX(rate_date)::text, '') FROM market.fx_rates) AS fx_max_date,
      (SELECT COUNT(*)::text FROM fundamental.financial_reports r
        WHERE r.announced_at IS NOT NULL AND r.announced_at < $2::date
          AND ($5::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $5::timestamptz)) AS report_rows,
      (SELECT COALESCE(MAX(r.report_id), 0)::text FROM fundamental.financial_reports r
        WHERE r.announced_at IS NOT NULL AND r.announced_at < $2::date
          AND ($5::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $5::timestamptz)) AS report_max_id,
      (SELECT COALESCE(MAX(r.ingested_at)::text, '') FROM fundamental.financial_reports r
        WHERE r.announced_at IS NOT NULL AND r.announced_at < $2::date
          AND ($5::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $5::timestamptz)) AS report_max_ingested,
      (SELECT COUNT(*)::text FROM fundamental.financial_facts f
         JOIN fundamental.financial_reports r ON r.report_id = f.report_id
        WHERE r.announced_at IS NOT NULL AND r.announced_at < $2::date
          AND ($5::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $5::timestamptz)) AS fact_rows,
      (SELECT COALESCE(SUM(f.numeric_value), 0)::text FROM fundamental.financial_facts f
         JOIN fundamental.financial_reports r ON r.report_id = f.report_id
        WHERE r.announced_at IS NOT NULL AND r.announced_at < $2::date
          AND ($5::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $5::timestamptz)) AS fact_value_sum,
      (SELECT COALESCE(MAX(f.fact_id), 0)::text FROM fundamental.financial_facts f
         JOIN fundamental.financial_reports r ON r.report_id = f.report_id
        WHERE r.announced_at IS NOT NULL AND r.announced_at < $2::date
          AND ($5::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $5::timestamptz)) AS fact_max_id,
      (SELECT COUNT(*)::text FROM fundamental.corporate_actions
        WHERE action_type = 'dividend') AS dividend_rows,
      (SELECT COALESCE(SUM(total_cash_amount), 0)::text FROM fundamental.corporate_actions
        WHERE action_type = 'dividend') AS dividend_cash_sum,
      (SELECT COALESCE(SUM(cash_per_share_pre_tax), 0)::text FROM fundamental.corporate_actions
        WHERE action_type = 'dividend') AS dividend_per_share_sum,
      (SELECT COUNT(*)::text FROM core.company_industry_memberships) AS industry_membership_rows,
      (SELECT COALESCE(MAX(membership_id), 0)::text FROM core.company_industry_memberships) AS industry_membership_max_id,
      (SELECT md5(COALESCE(string_agg(tx.taxonomy_code || ':' || COALESCE(tx.version, ''), '|'
                     ORDER BY tx.taxonomy_code), ''))
         FROM core.industry_taxonomies tx) AS industry_taxonomy_digest`,
  [market, asOfDate, config.indexCodes, config.calendarExchanges, knowledgeCutoff]);
  const row = rows[0] || {};
  // 全部值统一为字符串/计数，保证 daily 落库的 JSON 与 weekly 实时重算的序列化结果完全一致。
  const numeric = key => (row[key] === null || row[key] === undefined ? null : String(row[key]));
  return {
    universeArtifactHash: row.universe_artifact_hash || null,
    universeArtifactCount: numeric('universe_artifact_count'),
    marketValuationDigest: row.market_valuation_digest || null,
    valuationRows: numeric('valuation_rows'),
    valuationPbSum: numeric('valuation_pb_sum'),
    valuationPeSum: numeric('valuation_pe_sum'),
    valuationDivSum: numeric('valuation_div_sum'),
    valuationIngestedMax: row.valuation_ingested_max || null,
    barRowsOnDate: numeric('bar_rows_on_date'),
    barCloseSum: numeric('bar_close_sum'),
    calendarRows: numeric('calendar_rows'),
    calendarMaxDate: row.calendar_max_date || null,
    suspendRows: numeric('suspend_rows'),
    suspendMaxDate: row.suspend_max_date || null,
    fxRows: numeric('fx_rows'),
    fxRateSum: numeric('fx_rate_sum'),
    fxMaxDate: row.fx_max_date || null,
    reportRows: numeric('report_rows'),
    reportMaxId: numeric('report_max_id'),
    reportMaxIngested: row.report_max_ingested || null,
    factRows: numeric('fact_rows'),
    factValueSum: numeric('fact_value_sum'),
    factMaxId: numeric('fact_max_id'),
    dividendRows: numeric('dividend_rows'),
    dividendCashSum: numeric('dividend_cash_sum'),
    dividendPerShareSum: numeric('dividend_per_share_sum'),
    industryMembershipRows: numeric('industry_membership_rows'),
    industryMembershipMaxId: numeric('industry_membership_max_id'),
    industryTaxonomyDigest: row.industry_taxonomy_digest || null,
  };
}

// 港股主档名可能是英文或代码（如 01114.HK 的 BRILLIANCE CHI）；腾讯行情缓存里已有中文名，
// 仅对名称不含汉字的港股回退，中文名、A 股与所有计算字段都不变。
const HK_NAME_FALLBACK = `
      LEFT JOIN LATERAL (
        SELECT q.name FROM market_quote_cache q
         WHERE c.code LIKE '%.HK' AND q.source = 'tencent'
           AND q.symbol = 'hk' || substring(c.code from 1 for 5)
           AND q.name ~ '[一-龥]'
         ORDER BY q.fetched_at DESC LIMIT 1
      ) q ON true`;

// 个人零复制批次（B3-1）：候选行属于 `supersedes_run_id` 指向的公共源批次。
// 只对显式标记 `candidatesRefMode='source_run'`、或自有候选行数为 0 且存在来源批次的 personal 生效；
// 历史已物理复制候选的旧 personal 批次仍读自己的行，不做迁移，只读回放语义不变。
const EFFECTIVE_CANDIDATE_RUN_SQL = `(CASE
      WHEN r.run_kind = 'personal'
       AND (COALESCE(r.input_manifest->>'candidatesRefMode','') = 'source_run'
         OR (r.supersedes_run_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM analytics.stock_selection_candidates own_c WHERE own_c.run_id = r.run_id)))
      THEN r.supersedes_run_id ELSE r.run_id END)`;

async function resolveCandidateRunId(runId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT r.run_id, r.run_kind, r.supersedes_run_id,
           COALESCE(r.input_manifest->>'candidatesRefMode','') AS candidates_ref_mode,
           EXISTS (SELECT 1 FROM analytics.stock_selection_candidates own_c WHERE own_c.run_id = r.run_id) AS has_own_candidates
      FROM analytics.stock_selection_runs r
     WHERE r.run_id = $1`, [runId]);
  const row = rows[0];
  if (!row) return Number(runId);
  if (row.run_kind !== 'personal' || !row.supersedes_run_id) return Number(runId);
  if (row.candidates_ref_mode === 'source_run' || row.has_own_candidates === false) {
    return Number(row.supersedes_run_id);
  }
  return Number(runId);
}

async function listCandidates({ runId, limit, offset, filterStatus, orderBy }, tx) {
  const exec = executorOf(tx);
  const candidateRunId = await resolveCandidateRunId(runId, tx);
  const params = [candidateRunId];
  let where = 'WHERE c.run_id = $1';
  if (filterStatus) { params.push(filterStatus); where += ` AND c.filter_status = $${params.length}`; }
  params.push(limit, offset);
  const order = orderBy === 'code' ? 'c.code ASC' : 'COALESCE(c.selection_order, 100000) ASC, c.code ASC';
  const { rows } = await exec(`
    SELECT c.instrument_id, c.company_id, c.code,
           CASE WHEN c.name ~ '[一-龥]' THEN c.name
                ELSE COALESCE(NULLIF(q.name, ''), c.name) END AS name,
           c.industry_code, c.industry_name, c.industry_system, c.industry_version,
           c.current_pb, c.historical_pb_max, c.historical_pb_min, c.current_pe, c.profit_status, c.dividend_yield, c.equity_amount,
           c.equity_currency, c.equity_cny, c.fx_rate, c.fx_date::text AS fx_date, c.pb_rank, c.pe_rank, c.dividend_rank,
           c.total_score, c.selection_order, c.filter_status, c.data_quality_status, c.exclusion_reasons,
           c.pb_positive_extrema_ratio, c.pb_pe_product, c.valuation_status, c.valuation_pass_reason,
           c.ttm_profit_status, c.rank_ready, c.rank_block_reasons,
           c.pb_covered_days, c.pb_expected_days, c.pb_gap_days, c.pb_history_years,
           COUNT(*) OVER () AS total
      FROM analytics.stock_selection_candidates c
      ${HK_NAME_FALLBACK}
      ${where}
     ORDER BY ${order}
     LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { rows, total: rows.length ? Number(rows[0].total) : 0 };
}

/**
 * 来源快照中的行业完整身份及受影响候选数；用于个人排除的可审计映射提示。
 * 轻量归档（≤30 席候选）把全市场一级行业计数冻结在 runs.input_manifest.industryIdentityCounts，
 * 归档读取必须优先用这份摘要，缺失时才回退查候选表（历史旧批次仍走原口径）。
 */
async function listIndustryIdentityCounts(runId, tx) {
  const exec = executorOf(tx);
  const manifest = await exec(`
    SELECT input_manifest->'industryIdentityCounts' AS counts
      FROM analytics.stock_selection_runs WHERE run_id = $1`, [runId]);
  const stored = manifest.rows[0] && manifest.rows[0].counts;
  if (Array.isArray(stored)) {
    return stored.map(item => ({
      code: item && item.code !== undefined ? item.code : null,
      name: item && item.name !== undefined ? item.name : null,
      system: item && item.system !== undefined ? item.system : null,
      version: item && item.version !== undefined ? item.version : null,
      affected_count: Number(item && (item.affectedCount === undefined ? item.affected_count : item.affectedCount) || 0),
    }));
  }
  const candidateRunId = await resolveCandidateRunId(runId, tx);
  const { rows } = await exec(`
    SELECT industry_code AS code, MIN(industry_name) AS name,
           industry_system AS system, industry_version AS version,
           COUNT(*)::int AS affected_count
      FROM analytics.stock_selection_candidates
     WHERE run_id = $1 AND industry_code IS NOT NULL
     GROUP BY industry_system, industry_version, industry_code
     ORDER BY industry_system NULLS LAST, industry_version NULLS LAST, industry_code`, [candidateRunId]);
  return rows;
}

async function findCandidate({ runId, code }, tx) {
  const exec = executorOf(tx);
  const candidateRunId = await resolveCandidateRunId(runId, tx);
  const { rows } = await exec(`
    SELECT c.*,
           CASE WHEN c.name ~ '[一-龥]' THEN c.name
                ELSE COALESCE(NULLIF(q.name, ''), c.name) END AS name
      FROM analytics.stock_selection_candidates c
      ${HK_NAME_FALLBACK}
     WHERE c.run_id = $1 AND c.code = $2 LIMIT 1`, [candidateRunId, code]);
  return rows[0] || null;
}

async function listMembers(runId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT m.slot_no, m.instrument_id, m.industry_code, m.industry_system, m.industry_version,
           m.weight_in_market_budget, m.weight_in_equity_target, m.weight_in_invested_equity,
           m.issuer_duplicate,
           c.code,
           CASE WHEN c.name ~ '[一-龥]' THEN c.name
                ELSE COALESCE(NULLIF(q.name, ''), c.name) END AS name,
           c.company_id, c.industry_name,
           c.current_pb, c.current_pe, c.dividend_yield, c.total_score,
           c.pb_pe_product, c.historical_pb_min, c.historical_pb_max, c.pb_positive_extrema_ratio,
           c.valuation_status, c.valuation_pass_reason, c.ttm_profit_status
      FROM analytics.stock_selection_portfolio_members m
      JOIN analytics.stock_selection_runs r ON r.run_id = m.run_id
      JOIN analytics.stock_selection_candidates c
        ON c.run_id = ${EFFECTIVE_CANDIDATE_RUN_SQL}
       AND c.instrument_id = m.instrument_id
      ${HK_NAME_FALLBACK}
     WHERE m.run_id = $1
     ORDER BY m.slot_no`, [runId]);
  return rows;
}


/**
 * 最新正式结果：先限定 market／已激活策略／周期／非影子正式渠道，再按日期稳定排序。
 * 有发布指针时优先读指针（指针就是"当前生效"的唯一事实），没有指针才回退到 published_at 扫描，
 * 绝不按 period_key 字典序或跨 day/week/quarter 直接取最大值。
 */
async function latestPublishedRun({ market, strategyId, periodType }, tx) {
  const exec = executorOf(tx);
  const type = periodType || 'quarter';
  if (strategyId) {
    const pointer = await exec(`
      SELECT r.run_id, r.quarter, r.as_of_date::text AS as_of_date, r.revision, r.selected_count,
             r.business_status, r.strategy_id, r.market_pb, r.market_pe, r.benchmark_code,
             r.valuation_method, r.input_manifest, r.period_type, r.period_key,
             r.period_start::text AS period_start, r.period_end::text AS period_end,
             r.published_at, r.computed_at, p.pointer_revision
        FROM analytics.stock_selection_publications p
        JOIN analytics.stock_selection_runs r ON r.run_id = p.run_id
       WHERE p.market = $1 AND p.strategy_id = $2 AND p.period_type = $3
       ORDER BY p.activated_at DESC LIMIT 1`, [market, strategyId, type]);
    if (pointer.rows[0]) return pointer.rows[0];
  }
  const kinds = type === 'quarter' ? ['quarterly'] : (type === 'week' ? ['weekly'] : ['daily']);
  const { rows } = await exec(`
    SELECT run_id, quarter, as_of_date::text AS as_of_date, revision, selected_count, business_status,
           strategy_id, market_pb, market_pe, benchmark_code, valuation_method, input_manifest,
           period_type, period_key, period_start::text AS period_start, period_end::text AS period_end,
           published_at, computed_at
      FROM analytics.stock_selection_runs
     WHERE market = $1 AND run_kind = ANY($2::text[]) AND published_at IS NOT NULL AND is_shadow = false
       AND ($3::bigint IS NULL OR strategy_id = $3::bigint)
     ORDER BY period_start DESC NULLS LAST, as_of_date DESC, revision DESC, run_id DESC LIMIT 1`,
  [market, kinds, strategyId || null]);
  return rows[0] || null;
}

/**
 * 个人测算复制源批次的候选快照（历史机制，B3-1 起 createSimulation 不再调用）。
 * 保留给回滚/旧数据修复路径；新个人批次只写 run 与 members，候选按 `candidatesRefMode='source_run'`
 * 读取 `supersedes_run_id` 指向的源批次，不为每个个人结果物理复制全市场候选。
 */
async function copyCandidates({ sourceRunId, targetRunId }, tx) {
  const exec = executorOf(tx);
  await exec(`
    INSERT INTO analytics.stock_selection_candidates
      (run_id, instrument_id, company_id, code, name, industry_code, industry_name, industry_system, industry_version,
       current_pb, historical_pb_max, historical_pb_min, current_pe, profit_status, dividend_yield,
       equity_amount, equity_currency, equity_cny, fx_rate, fx_date,
       pb_rank, pe_rank, dividend_rank, total_score, selection_order,
       filter_status, data_quality_status, exclusion_reasons, detail,
       pb_positive_extrema_ratio, pb_pe_product, valuation_status, valuation_pass_reason,
       ttm_profit_status, rank_ready, rank_block_reasons,
       pb_covered_days, pb_expected_days, pb_gap_days, pb_history_years)
    SELECT $2, instrument_id, company_id, code, name, industry_code, industry_name, industry_system, industry_version,
           current_pb, historical_pb_max, historical_pb_min, current_pe, profit_status, dividend_yield,
           equity_amount, equity_currency, equity_cny, fx_rate, fx_date,
           pb_rank, pe_rank, dividend_rank, total_score, selection_order,
           filter_status, data_quality_status, exclusion_reasons, detail,
           pb_positive_extrema_ratio, pb_pe_product, valuation_status, valuation_pass_reason,
           ttm_profit_status, rank_ready, rank_block_reasons,
           pb_covered_days, pb_expected_days, pb_gap_days, pb_history_years
      FROM analytics.stock_selection_candidates
     WHERE run_id = $1
    ON CONFLICT (run_id, instrument_id) DO NOTHING`, [sourceRunId, targetRunId]);
}

/** 周度受控复用（B4-1A / F-13）：只复制源 daily 的入选成员候选（≤30 行），保持轻量归档。 */
async function copyMemberCandidates({ sourceRunId, targetRunId }, tx) {
  const exec = executorOf(tx);
  await exec(`
    INSERT INTO analytics.stock_selection_candidates
      (run_id, instrument_id, company_id, code, name, industry_code, industry_name, industry_system, industry_version,
       current_pb, historical_pb_max, historical_pb_min, current_pe, profit_status, dividend_yield,
       equity_amount, equity_currency, equity_cny, fx_rate, fx_date,
       pb_rank, pe_rank, dividend_rank, total_score, selection_order,
       filter_status, data_quality_status, exclusion_reasons, detail,
       pb_positive_extrema_ratio, pb_pe_product, valuation_status, valuation_pass_reason,
       ttm_profit_status, rank_ready, rank_block_reasons,
       pb_covered_days, pb_expected_days, pb_gap_days, pb_history_years)
    SELECT $2, c.instrument_id, c.company_id, c.code, c.name, c.industry_code, c.industry_name, c.industry_system, c.industry_version,
           c.current_pb, c.historical_pb_max, c.historical_pb_min, c.current_pe, c.profit_status, c.dividend_yield,
           c.equity_amount, c.equity_currency, c.equity_cny, c.fx_rate, c.fx_date,
           c.pb_rank, c.pe_rank, c.dividend_rank, c.total_score, c.selection_order,
           c.filter_status, c.data_quality_status, c.exclusion_reasons, c.detail,
           c.pb_positive_extrema_ratio, c.pb_pe_product, c.valuation_status, c.valuation_pass_reason,
           c.ttm_profit_status, c.rank_ready, c.rank_block_reasons,
           c.pb_covered_days, c.pb_expected_days, c.pb_gap_days, c.pb_history_years
      FROM analytics.stock_selection_candidates c
      JOIN analytics.stock_selection_portfolio_members m
        ON m.run_id = $1 AND m.instrument_id = c.instrument_id
     WHERE c.run_id = $1
    ON CONFLICT (run_id, instrument_id) DO NOTHING`, [sourceRunId, targetRunId]);
}

/**
 * 实时筛选缓存键的“目标市场 + 目标日”分区水位：只统计该市场、且分区日期不晚于目标日的
 * 实际依赖数据集。published_at 与 updated_at 分别纳入：同分区补数只刷新 updated_at 时也必须失效。
 * 禁止用全站最新入库水位，否则今日凌晨入库会让所有历史日期缓存一起失效。
 */
async function loadSelectionPartitionWatermark({ market, asOfDate, datasetCodes }, tx) {
  const exec = executorOf(tx);
  const codes = Array.isArray(datasetCodes) && datasetCodes.length ? datasetCodes : [];
  const { rows } = await exec(`
    SELECT dataset_code, scope_key,
           COALESCE(MAX(published_at)::text, '') AS max_published_at,
           COALESCE(MAX(updated_at)::text, '') AS max_updated_at,
           MAX(partition_key)::text AS max_partition_key
      FROM ops.dataset_partitions
     WHERE dataset_code = ANY($1::text[])
       AND scope_key IN ($2::text, 'GLOBAL')
       AND partition_key <= $3::date
     GROUP BY dataset_code, scope_key
     ORDER BY dataset_code, scope_key`, [codes, market, asOfDate]);
  const partSig = rows.map(row => [
    row.dataset_code, row.scope_key, row.max_published_at || '', row.max_updated_at || '', row.max_partition_key || '',
  ].join(':')).join(';');
  // 2026-12-28 Item 10：纳入 ops.dataset_revisions 权威单调修订号，确保同日等量更正/撤回/停复牌/行业体系变化立即失效
  let revSig = '';
  try {
    const revKey = selectionInputRevisionKey(market);
    const { map } = await readRevisions([revKey], exec);
    const rec = map.get(revKey);
    if (rec) revSig = `|rev:${rec.revision}:${rec.qualityStatus || 'passed'}`;
  } catch (_) {}
  return partSig + revSig;
}

/** 周度受控复用（B4-1A / F-13）：把源 daily 的组合成员原样复制到新 weekly 批次。 */
async function copyMembers({ sourceRunId, targetRunId }, tx) {
  const exec = executorOf(tx);
  await exec(`
    INSERT INTO analytics.stock_selection_portfolio_members
      (run_id, instrument_id, slot_no, industry_code, industry_system, industry_version,
       weight_in_market_budget, weight_in_equity_target, issuer_duplicate, weight_in_invested_equity, detail)
    SELECT $2, instrument_id, slot_no, industry_code, industry_system, industry_version,
           weight_in_market_budget, weight_in_equity_target, issuer_duplicate, weight_in_invested_equity, detail
      FROM analytics.stock_selection_portfolio_members
     WHERE run_id = $1
    ON CONFLICT (run_id, instrument_id) DO NOTHING`, [sourceRunId, targetRunId]);
}

/**
 * 个人派生用的完整冻结投影（方案 27.9）：分页游标读取源批次**全部**候选，
 * 显式带出 detail/company_id/rankReady/reasons，不再用 5000 行上限截断、也不补 rankReady=true。
 */
async function listCandidatesForProjection({ runId, batchSize = 1000 }, tx) {
  const exec = executorOf(tx);
  const candidateRunId = await resolveCandidateRunId(runId, tx);
  const rows = [];
  let lastInstrumentId = 0;
  for (;;) {
    const page = await exec(`
      SELECT instrument_id, company_id, code, name, industry_code, industry_name, industry_system, industry_version,
             current_pb, historical_pb_max, historical_pb_min, current_pe, profit_status, dividend_yield,
             pb_rank, pe_rank, dividend_rank, total_score, selection_order,
             filter_status, data_quality_status, exclusion_reasons, detail,
             pb_positive_extrema_ratio, pb_pe_product, valuation_status, valuation_pass_reason,
             ttm_profit_status, rank_ready, rank_block_reasons
        FROM analytics.stock_selection_candidates
       WHERE run_id = $1 AND instrument_id > $2
       ORDER BY instrument_id
       LIMIT $3`, [candidateRunId, lastInstrumentId, batchSize]);
    if (!page.rows.length) break;
    page.rows.forEach(row => rows.push(row));
    lastInstrumentId = Number(page.rows[page.rows.length - 1].instrument_id);
    if (page.rows.length < batchSize) break;
  }
  return rows;
}

/**
 * 候选补充指标（线上反馈 #291）：最新完整年度 ROE/ROA（财务指标表口径）、
 * 近十年正 PB 交易日分位、目标日前最近收盘价（仅详情缺价时兜底）。
 * 只读已落库事实，不触发任何外部采集。
 */
async function loadCandidateIndicatorAnnual({ instrumentIds, asOfDate }) {
  if (!instrumentIds.length) return [];
  const { rows } = await pool.query(`
    SELECT DISTINCT ON (ci.instrument_id, f.metric_code)
           ci.instrument_id, f.metric_code, f.numeric_value, r.period_end::text AS period_end
      FROM core.company_instruments ci
      JOIN fundamental.financial_reports r ON r.company_id = ci.company_id AND r.report_kind = 'indicator'
      JOIN fundamental.financial_facts f ON f.report_id = r.report_id AND f.metric_code IN ('roe', 'roa')
     WHERE ci.instrument_id = ANY($1::bigint[])
       AND r.period_type = 'annual'
       AND r.announced_at IS NOT NULL AND r.announced_at < $2::date
       AND COALESCE(f.unit_code, 'percent') = 'percent'
     ORDER BY ci.instrument_id, f.metric_code, r.period_end DESC, r.announced_at DESC, r.report_id DESC`,
  [instrumentIds, asOfDate]);
  return rows;
}

async function loadCandidatePbPercentiles({ instrumentIds, currentPbPairs, market, windowStart, asOfDate }) {
  if (!instrumentIds.length || !currentPbPairs.length) return [];
  // #310：改用 CROSS JOIN LATERAL 强制走 stock_daily_pb_picked_pkey (instrument_id, trade_date) 索引点查，
  // 消除 Hash Join 触发 1000 万行全表并行顺序扫描（生产 I/O 降 63 倍、冷查耗时减半以上）。
  const { rows } = await pool.query(`
    WITH cur AS (
      SELECT * FROM unnest($1::bigint[], $2::numeric[]) AS t(instrument_id, current_pb)
    )
    SELECT cur.instrument_id,
           stats.positive_days,
           stats.at_or_below_days
      FROM cur
      CROSS JOIN LATERAL (
        SELECT COUNT(*) FILTER (WHERE p.pb > 0)::int AS positive_days,
               COUNT(*) FILTER (WHERE p.pb > 0 AND p.pb <= cur.current_pb)::int AS at_or_below_days
          FROM analytics.stock_daily_pb_picked p
         WHERE p.instrument_id = cur.instrument_id
           AND p.market = $3
           AND p.trade_date > $4::date AND p.trade_date <= $5::date
           AND p.pb IS NOT NULL
      ) stats
     WHERE stats.positive_days > 0`,
  [instrumentIds, currentPbPairs, market, windowStart, asOfDate]);
  return rows;
}

async function loadCandidateLatestCloses({ instrumentIds, asOfDate }) {
  if (!instrumentIds.length) return [];
  const { rows } = await pool.query(`
    SELECT DISTINCT ON (instrument_id) instrument_id, close::text AS close, trade_date::text AS trade_date
      FROM market.daily_bars
     WHERE instrument_id = ANY($1::bigint[]) AND trade_date <= $2::date
     ORDER BY instrument_id, trade_date DESC, source_id`,
  [instrumentIds, asOfDate]);
  return rows;
}

// #300/#309：候选总市值读取——复用 market.daily_valuations，严格匹配目标日 trade_date = asOfDate，
// 与当前股价同日口径，禁止静默回退到 60 日前旧市值冒充目标日市值；过滤非正/NULL 避免同日多源 NULL 行遮盖有效市值。
async function loadCandidateLatestMarketCaps({ instrumentIds, asOfDate }) {
  if (!instrumentIds.length) return [];
  const { rows } = await pool.query(`
    SELECT DISTINCT ON (instrument_id)
           instrument_id,
           total_market_cap::text AS total_market_cap,
           currency_code,
           trade_date::text AS trade_date
      FROM market.daily_valuations
     WHERE instrument_id = ANY($1::bigint[])
       AND trade_date = $2::date
       AND total_market_cap IS NOT NULL
       AND total_market_cap > 0
     ORDER BY instrument_id, source_id DESC`,
  [instrumentIds, asOfDate]);
  return rows;
}


// 2026-12-29 F-06 第五轮/第六轮：完整依赖反向覆盖签名（MVCC 快照 + 60 天回看行情/估值 + 主档 + 分红 + 行业归属 + 财报头/明细 + PB 日拣选）。
// 任何来源无法证明变更集合完整时自动回退全量计算。
async function loadSelectionInputSignature({ market, asOfDate } = {}, tx) {
  const exec = executorOf(tx);
  const cfg = marketConfig(market);
  const normalizedMarket = cfg.market || String(market || '').toUpperCase();
  const balTable = normalizedMarket === 'HK' ? 'fundamental.statement_balance_hkfrs' : 'fundamental.statement_balance_cas';
  const { rows } = await exec(`
    SELECT
      now()::text AS db_now,
      pg_current_snapshot()::text AS pg_snap,
      pg_snapshot_xmin(pg_current_snapshot())::text AS pg_xmin,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(v.instrument_id), 0)::text || ':' || COALESCE(SUM((v.trade_date - DATE '2000-01-01')::bigint), 0)::text
         FROM market.daily_valuations v
         JOIN core.instruments i ON i.instrument_id = v.instrument_id
        WHERE v.trade_date <= $2::date
          AND v.trade_date > ($2::date - INTERVAL '60 days')
          AND i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS val_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(b.instrument_id), 0)::text || ':' || COALESCE(SUM((b.trade_date - DATE '2000-01-01')::bigint), 0)::text
         FROM market.daily_bars b
         JOIN core.instruments i ON i.instrument_id = b.instrument_id
        WHERE b.trade_date <= $2::date
          AND b.trade_date > ($2::date - INTERVAL '60 days')
          AND i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS bar_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(i.instrument_id), 0)::text
         FROM core.instruments i
        WHERE i.asset_class = 'stock'
          AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
          AND i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND (i.list_date IS NULL OR i.list_date <= $2::date)
          AND (i.delist_date IS NULL OR i.delist_date > $2::date)
      ) AS master_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(ca.action_id), 0)::text
         FROM fundamental.corporate_actions ca
         JOIN core.instruments i ON i.instrument_id = ca.instrument_id
        WHERE i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS ca_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(m.membership_id), 0)::text
         FROM core.company_industry_memberships m
         JOIN core.company_instruments ci ON ci.company_id = m.company_id AND ci.relation_type = 'issued_by'
         JOIN core.instruments i ON i.instrument_id = ci.instrument_id
        WHERE i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS ind_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(fr.report_id), 0)::text
         FROM fundamental.financial_reports fr
         JOIN core.company_instruments ci ON ci.company_id = fr.company_id AND ci.relation_type = 'issued_by'
         JOIN core.instruments i ON i.instrument_id = ci.instrument_id
        WHERE i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS rep_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(ff.fact_id), 0)::text
         FROM fundamental.financial_facts ff
         JOIN fundamental.financial_reports fr ON fr.report_id = ff.report_id
         JOIN core.company_instruments ci ON ci.company_id = fr.company_id AND ci.relation_type = 'issued_by'
         JOIN core.instruments i ON i.instrument_id = ci.instrument_id
        WHERE i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS fact_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(p.instrument_id), 0)::text
         FROM analytics.stock_daily_pb_picked p
        WHERE p.market = $3
          AND p.trade_date <= $2::date
      ) AS pb_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(sb.statement_id), 0)::text
         FROM ${balTable} sb
         JOIN core.company_instruments ci ON ci.company_id = sb.company_id AND ci.relation_type = 'issued_by'
         JOIN core.instruments i ON i.instrument_id = ci.instrument_id
        WHERE i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS bal_sig,
      (SELECT COUNT(*)::bigint || ':' || COALESCE(SUM(sc.instrument_id), 0)::text || ':' || COALESCE(SUM((sc.trade_date - DATE '2000-01-01')::bigint), 0)::text
         FROM market.stock_suspend_calendar sc
         JOIN core.instruments i ON i.instrument_id = sc.instrument_id
        WHERE sc.trade_date <= $2::date
          AND i.market = $3
          AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
          AND i.asset_class = 'stock'
      ) AS susp_sig,
      ((SELECT COUNT(*)::bigint FROM core.industry_nodes)::text || ':' ||
       (SELECT COUNT(*)::bigint FROM core.industry_taxonomies)::text || ':' ||
       (SELECT COUNT(*)::bigint FROM market.trade_calendar)::text || ':' ||
       (SELECT COUNT(*)::bigint FROM market.fx_rates)::text || ':' ||
       (SELECT COUNT(*)::bigint FROM ops.data_sources)::text || ':' ||
       (SELECT COUNT(*)::bigint FROM core.company_instruments)::text) AS global_sig`,
  [cfg.exchanges, asOfDate, normalizedMarket]);
  const r = (rows && rows[0]) || {};
  return {
    dbNow: r.db_now || null,
    pgSnap: r.pg_snap || null,
    pgXmin: r.pg_xmin || null,
    valSig: r.val_sig || '0:0:0',
    barSig: r.bar_sig || '0:0:0',
    masterSig: r.master_sig || '0:0',
    caSig: r.ca_sig || '0:0',
    indSig: r.ind_sig || '0:0',
    repSig: r.rep_sig || '0:0',
    factSig: r.fact_sig || '0:0',
    pbSig: r.pb_sig || '0:0',
    balSig: r.bal_sig || '0:0',
    suspSig: r.susp_sig || '0:0:0',
    globalSig: r.global_sig || '0:0:0:0:0:0',
  };
}

function isCompleteInputSignature(sig) {
  return Boolean(
    sig
    && typeof sig === 'object'
    && sig.dbNow
    && sig.pgSnap
    && sig.pgXmin
    && sig.valSig
    && sig.barSig
    && sig.masterSig
    && sig.caSig
    && sig.indSig
    && sig.repSig
    && sig.factSig
    && sig.pbSig
    && sig.balSig
    && sig.suspSig
    && sig.globalSig,
  );
}

// 2026-12-29 F-06 第六轮不变量：从完整计算依赖反向建立变更范围（10 张个股/公司表 + 5 张全局表）；
// 无法证明增量与全量等价（缺签名、任一签名变化、全局表变化、跨事务未见变更、超出上限）时一律返回 eligible: false 回退全量。
async function loadChangedSecurityCodesSince({ market, asOfDate, sinceTimestamp, expectedInputSignature = null, maxCodes = 50 } = {}, tx) {
  const exec = executorOf(tx);
  const cfg = marketConfig(market);
  const normalizedMarket = cfg.market || String(market || '').toUpperCase();
  if (!sinceTimestamp || !asOfDate) {
    return { eligible: false, reason: 'missing_since_timestamp', codes: [] };
  }
  const hasExplicitSignature = expectedInputSignature !== null && expectedInputSignature !== undefined;
  if (hasExplicitSignature && !isCompleteInputSignature(expectedInputSignature)) {
    return { eligible: false, reason: 'incomplete_input_signature', codes: [] };
  }
  const globalDatasets = normalizedMarket === 'HK'
    ? ['stock_master', 'hk_trade_calendar', 'hk_trade_rules']
    : ['stock_master', 'stock_suspend_calendar', 'stock_adj_factor'];
  const { rows: globalChanges } = await exec(`
    SELECT dataset_code
      FROM ops.dataset_partitions
     WHERE dataset_code = ANY($1::text[])
       AND updated_at > $2::timestamptz
     LIMIT 1`, [globalDatasets, sinceTimestamp]);
  if (globalChanges && globalChanges.length > 0) {
    return { eligible: false, reason: 'global_dataset_changed', codes: [] };
  }

  const baseSnap = hasExplicitSignature ? expectedInputSignature.pgSnap : null;

  // 若携带完整基座签名，校验全局表变更与全部 8 项删改签名；任一变化立即退回全量计算。
  if (hasExplicitSignature) {
    const { rows: globalTableDirty } = await exec(`
      SELECT 1 AS hit WHERE
        EXISTS (SELECT 1 FROM core.industry_nodes WHERE NOT pg_visible_in_snapshot(xmin::text::xid8, $1::pg_snapshot))
        OR EXISTS (SELECT 1 FROM core.industry_taxonomies WHERE NOT pg_visible_in_snapshot(xmin::text::xid8, $1::pg_snapshot))
        OR EXISTS (SELECT 1 FROM market.trade_calendar WHERE NOT pg_visible_in_snapshot(xmin::text::xid8, $1::pg_snapshot))
        OR EXISTS (SELECT 1 FROM market.fx_rates WHERE NOT pg_visible_in_snapshot(xmin::text::xid8, $1::pg_snapshot))
        OR EXISTS (SELECT 1 FROM ops.data_sources WHERE NOT pg_visible_in_snapshot(xmin::text::xid8, $1::pg_snapshot))
    `, [baseSnap]);
    if (globalTableDirty && globalTableDirty.length > 0) {
      return { eligible: false, reason: 'global_table_changed', codes: [] };
    }

    const currentSig = await loadSelectionInputSignature({ market: normalizedMarket, asOfDate }, tx);
    if (
      currentSig.valSig !== expectedInputSignature.valSig
      || currentSig.barSig !== expectedInputSignature.barSig
      || currentSig.masterSig !== expectedInputSignature.masterSig
      || currentSig.caSig !== expectedInputSignature.caSig
      || currentSig.indSig !== expectedInputSignature.indSig
      || currentSig.repSig !== expectedInputSignature.repSig
      || currentSig.factSig !== expectedInputSignature.factSig
      || currentSig.pbSig !== expectedInputSignature.pbSig
      || currentSig.balSig !== expectedInputSignature.balSig
      || currentSig.suspSig !== expectedInputSignature.suspSig
      || currentSig.globalSig !== expectedInputSignature.globalSig
    ) {
      return { eligible: false, reason: 'input_row_set_changed', codes: [] };
    }
  }

  const balTable = normalizedMarket === 'HK' ? 'fundamental.statement_balance_hkfrs' : 'fundamental.statement_balance_cas';
  const limitPlusOne = Math.max(1, Number(maxCodes) || 50) + 1;
  const { rows } = await exec(`
    WITH changed_ids AS (
      SELECT instrument_id FROM market.daily_bars
       WHERE trade_date <= $2::date
         AND (ingested_at > $3::timestamptz OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot)))
      UNION
      SELECT instrument_id FROM market.daily_valuations
       WHERE trade_date <= $2::date
         AND (ingested_at > $3::timestamptz OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot)))
      UNION
      SELECT instrument_id FROM market.stock_suspend_calendar
       WHERE trade_date <= $2::date
         AND (ingested_at > $3::timestamptz OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot)))
      UNION
      SELECT instrument_id FROM analytics.stock_daily_pb_picked
       WHERE market = $4
         AND trade_date <= $2::date
         AND (picked_at > $3::timestamptz OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot)))
      UNION
      SELECT instrument_id FROM fundamental.corporate_actions
       WHERE ingested_at > $3::timestamptz
          OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot))
      UNION
      SELECT ci.instrument_id
        FROM fundamental.financial_reports fr
        JOIN core.company_instruments ci
          ON ci.company_id = fr.company_id
         AND ci.relation_type = 'issued_by'
         AND (ci.valid_from IS NULL OR ci.valid_from <= $2::date)
         AND (ci.valid_to IS NULL OR ci.valid_to >= $2::date)
       WHERE fr.ingested_at > $3::timestamptz
          OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(fr.xmin::text::xid8, $6::pg_snapshot))
      UNION
      SELECT ci.instrument_id
        FROM fundamental.financial_facts ff
        JOIN fundamental.financial_reports fr ON fr.report_id = ff.report_id
        JOIN core.company_instruments ci
          ON ci.company_id = fr.company_id
         AND ci.relation_type = 'issued_by'
         AND (ci.valid_from IS NULL OR ci.valid_from <= $2::date)
         AND (ci.valid_to IS NULL OR ci.valid_to >= $2::date)
       WHERE $6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(ff.xmin::text::xid8, $6::pg_snapshot)
      UNION
      SELECT ci.instrument_id
        FROM ${balTable} sb
        JOIN core.company_instruments ci
          ON ci.company_id = sb.company_id
         AND ci.relation_type = 'issued_by'
         AND (ci.valid_from IS NULL OR ci.valid_from <= $2::date)
         AND (ci.valid_to IS NULL OR ci.valid_to >= $2::date)
       WHERE sb.ingested_at > $3::timestamptz
          OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(sb.xmin::text::xid8, $6::pg_snapshot))
      UNION
      SELECT ci.instrument_id
        FROM core.company_industry_memberships m
        JOIN core.company_instruments ci
          ON ci.company_id = m.company_id
         AND ci.relation_type = 'issued_by'
         AND (ci.valid_from IS NULL OR ci.valid_from <= $2::date)
         AND (ci.valid_to IS NULL OR ci.valid_to >= $2::date)
       WHERE $6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(m.xmin::text::xid8, $6::pg_snapshot)
      UNION
      SELECT instrument_id FROM core.company_instruments
       WHERE $6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot)
      UNION
      SELECT instrument_id FROM core.instruments
       WHERE (updated_at > $3::timestamptz OR ($6::pg_snapshot IS NOT NULL AND NOT pg_visible_in_snapshot(xmin::text::xid8, $6::pg_snapshot)))
         AND market = $4
         AND asset_class = 'stock'
    )
    SELECT DISTINCT i.canonical_code AS code
      FROM changed_ids c
      JOIN core.instruments i ON i.instrument_id = c.instrument_id
     WHERE i.market = $4
       AND (i.market = 'HK' OR i.exchange_code = ANY($1::text[]))
       AND i.asset_class = 'stock'
     ORDER BY i.canonical_code
     LIMIT $5`, [cfg.exchanges, asOfDate, sinceTimestamp, normalizedMarket, limitPlusOne, baseSnap]);

  const codes = (rows || []).map((r) => String(r.code || '').trim().toUpperCase()).filter(Boolean);
  if (codes.length === 0) {
    return { eligible: false, reason: 'scope_unproven_zero_codes', codes: [] };
  }
  if (codes.length > (Number(maxCodes) || 50)) {
    return { eligible: false, reason: 'too_many_changed_codes', codes: codes.slice(0, Number(maxCodes) || 50) };
  }
  return { eligible: true, reason: 'scoped_changes', codes };
}

module.exports = {
  hasPeriodRun,
  hasNoPeriodRunAtAll,
  listRuns,
  findRun,
  findRunForUpdate,
  listReusableDailyRuns,
  loadComputationInputWatermark,
  resolveCandidateRunId,
  listCandidates,
  listIndustryIdentityCounts,
  findCandidate,
  listMembers,
  latestPublishedRun,
  copyCandidates,
  copyMemberCandidates,
  loadSelectionPartitionWatermark,
  copyMembers,
  listCandidatesForProjection,
  loadCandidateIndicatorAnnual,
  loadCandidatePbPercentiles,
  loadCandidateLatestCloses,
  loadCandidateLatestMarketCaps,
  loadSelectionInputSignature,
  loadChangedSecurityCodesSince,
};

// 投资策略选股中心：批量仓储主入口（2026-12-28 Item 11 按职责拆分子仓储，保持完整导出合同）。
// 只做批量 SQL 与库内版本优选；禁止逐股多轮查询，也不在这里做业务判断。
'use strict';

const reportMetrics = require('../dataAccess/lixingerReportMetrics');
const { reportPeriodTypeExpression } = require('./reportPeriodSql');
const pbProjectionRepository = require('./pbProjectionRepository');
const { projectionReadEnabled } = require('../domain/pbProjectionConfig');
const predicates = require('./stockSelection/sqlPredicates');
const runPublishRepo = require('./stockSelection/runPublishRepository');
const runQueryRepo = require('./stockSelection/runQueryAndExtrasRepository');
const hkSyncRepo = require('./stockSelection/hkSyncRepository');
const settingsRepository = require('./stockSelection/settingsRepository');
const backtestRepository = require('./stockSelection/backtestRepository');

const {
  applyEffectivePeriodTypes,
  executorOf,
  MARKET_CONFIG,
  SAFE_FINANCIAL_FACT_SQL,
  payloadTsCodeSql,
  payloadMarketSql,
  payloadCurrencySql,
  payloadValueBasisSql,
  payloadReportPeriodLabelSql,
  payloadReportTypeSql,
  payloadReportTypeLabelSql,
  payloadFsTableTypeSql,
  unverifiedFinancialCurrencySql,
  reportMarketParts,
  marketFinancialPredicate,
  marketFinancialUnverifiedPredicate,
  marketFinancialMatchPredicate,
  marketFinancialCandidatePredicate,
  marketFinancialUnverifiedForMarket,
  marketConfig,
  UNVERIFIED_FINANCIAL_CURRENCY_SQL,
  RISK_NAME_SQL,
  HK_INSTRUMENT_NAME_FALLBACK,
  HK_INSTRUMENT_NAME_EXPR,
} = predicates;

async function loadUniverse({ market, asOfDate, codes = null }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const list = Array.isArray(codes) && codes.length
    ? Array.from(new Set(codes.map(code => String(code || '').trim().toUpperCase()).filter(Boolean)))
    : null;
  const { rows } = await exec(`
    SELECT i.instrument_id, i.canonical_code AS code, ${HK_INSTRUMENT_NAME_EXPR}, i.market, i.currency_code,
           i.exchange_code, i.list_date::text AS list_date, i.delist_date::text AS delist_date,
           ${RISK_NAME_SQL} AS risk_warning,
           ci.company_id,
           -- B4-1B：PB 源值直接返回，PB 空值回退改由服务层复用「随后加载的 loadEquityFacts 批量结果」
           -- 在内存中完成（applyEquityPbFallback），不再对全市场逐股跑归母净资产 LATERAL。
           -- 回退口径与原 COALESCE 表达式一致：总市值与归母权益同币种、权益非零时才相除；否则留 NULL。
           v.pb AS pb,
           -- 静态 PE 自 2026-11-05 起已不参与选股排名（统一用 pe_ttm），只保留源字段供排查。
           -- 这里不再为它逐股现算归母净利，删除对应财报 LATERAL（B4-1B）。
           v.pe_static AS pe_static,
           v.pe_ttm, v.dividend_yield_ttm, v.total_market_cap, v.currency_code AS valuation_currency,
           v.trade_date::text AS valuation_date,
           b.close AS price, b.trade_date::text AS price_date,
           s.suspend_type
      FROM core.instruments i
      ${HK_INSTRUMENT_NAME_FALLBACK}
      LEFT JOIN LATERAL (
        SELECT c.company_id FROM core.company_instruments c
         WHERE c.instrument_id = i.instrument_id AND c.relation_type = 'issued_by'
           AND (c.valid_from IS NULL OR c.valid_from <= $2::date)
           AND (c.valid_to IS NULL OR c.valid_to >= $2::date)
         ORDER BY c.valid_from DESC NULLS LAST LIMIT 1
      ) ci ON true
      -- 停牌先判：只有"当天确实停牌（S=停牌，R=复牌不算）"才允许把估值/价格回退到停牌前最后交易日。
      LEFT JOIN LATERAL (
        SELECT sc.suspend_type FROM market.stock_suspend_calendar sc
         WHERE sc.instrument_id = i.instrument_id AND sc.trade_date = $2::date
           AND sc.suspend_type = 'S' LIMIT 1
      ) s ON true
      -- 停牌或当日数据延迟：取目标日前 60 天窗口内最后一个有值交易日（当天有值仍然是当天）。
      -- 不能只靠 suspend_type 触发回退：停牌表只覆盖转债正股与已跟踪股票，全市场并不完整
      -- （*ST康佳A 这类 9-03 之后就没有任何行情的，表里查不到）。60 天上限保证不会拿长期停牌/退市前的陈旧价格。
      LEFT JOIN LATERAL (
        SELECT dv AS candidate, dv.pb, dv.pe_ttm, dv.currency_code, dv.trade_date, dv.source_id
          FROM market.daily_valuations dv
         WHERE dv.instrument_id = i.instrument_id
           AND dv.trade_date <= $2::date
           AND dv.trade_date > ($2::date - INTERVAL '60 days')
         ORDER BY dv.trade_date DESC, dv.source_id DESC LIMIT 1
      ) preferred ON true
      -- 历史补采保留两个来源。只取同证券、同交易日、同币种的完整估值对，零值不算空。
      LEFT JOIN LATERAL (
        SELECT bval AS candidate
          FROM market.daily_valuations bval
         WHERE i.market='CN' AND i.canonical_code ~ '[.](SH|SZ)$'
           AND preferred.pb IS NULL AND preferred.pe_ttm IS NULL AND preferred.currency_code='CNY'
           AND preferred.source_id=(SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official')
           AND bval.instrument_id=i.instrument_id AND bval.trade_date=preferred.trade_date
           AND bval.currency_code=preferred.currency_code AND bval.pb IS NOT NULL AND bval.pe_ttm IS NOT NULL
           AND bval.source_id=(SELECT source_id FROM ops.data_sources WHERE source_code='tushare')
         LIMIT 1
      ) backup ON true
      CROSS JOIN LATERAL (SELECT (COALESCE(backup.candidate, preferred.candidate)).*) v
      LEFT JOIN LATERAL (
        SELECT bb.close, bb.trade_date FROM market.daily_bars bb
         WHERE bb.instrument_id = i.instrument_id
           AND bb.trade_date <= $2::date
           AND bb.trade_date > ($2::date - INTERVAL '60 days')
         ORDER BY bb.trade_date DESC LIMIT 1
      ) b ON true
     WHERE i.asset_class = 'stock'
       AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
       AND i.market = $1
       -- 港股历史主档里有一批 .HK 证券的交易所被登记成 SZSE（2026-11-05 生产实测 688 只，
       -- 恰好是港股通＋恒生成分目标池），按交易所过滤会把整个港股候选池清空、连带补数任务崩溃。
       -- 港股市场唯一，改以 market 为准纳入；A 股仍按交易所列表过滤。
       AND (i.market = 'HK' OR i.exchange_code = ANY($3::text[]))
       AND (i.list_date IS NULL OR i.list_date <= $2::date)
       AND (i.delist_date IS NULL OR i.delist_date > $2::date)
       -- 续批定点复核：只评估本批对象（$4 为空时保持全市场）。
       AND ($4::text[] IS NULL OR upper(i.canonical_code) = ANY($4::text[]))
       -- 目标日前 60 天内没有任何行情 = 已经停止交易（退市整理、长期停牌）或从未有过任何行情。
       -- 60 天窗口内存在行情已严格蕴含历史上存在行情，无需再单独扫一次全历史行情/估值表。
       AND EXISTS (SELECT 1 FROM market.daily_bars bt
                   WHERE bt.instrument_id = i.instrument_id
                     AND bt.trade_date <= $2::date
                     AND bt.trade_date > ($2::date - INTERVAL '60 days'))
     ORDER BY i.canonical_code`, [market, asOfDate, config.exchanges, list]);
  return rows;
}

/**
 * 自算 TTM 的输入（方案 27.4「TTM 状态与血缘合同」）：每公司最近几个报告期的归母净利，
 * 覆盖「完整年度＋本期累计−上年同期累计」所需的三段。可见时点与净资产/PE 同一口径，
 * 只按 announced_at 与 available_at 截断，不用今天的最新投影补历史。
 */
async function loadTtmInputs({ companyIds, asOfDate, availableBefore = null, market = null }, tx) {
  if (!companyIds.length) return new Map();
  const exec = executorOf(tx);
  const marketPredicate = market ? marketFinancialCandidatePredicate('r', market, 'income') : 'TRUE';
  const marketUnverified = market ? marketFinancialUnverifiedForMarket('r', market, 'income') : 'FALSE';
  const { rows } = await exec(`
    SELECT r.company_id, r.report_id, r.period_end::text AS period_end, r.period_type,
           ${payloadReportPeriodLabelSql('r')} AS report_period_label,
           ${payloadReportTypeSql('r')} AS report_type,
           ${payloadReportTypeLabelSql('r')} AS report_type_label,
           r.announced_at::text AS announced_at,
           (CASE WHEN ${marketUnverified} THEN NULL ELSE ${SAFE_FINANCIAL_FACT_SQL} END)::text AS net_profit,
           f.currency_code,
           ((${UNVERIFIED_FINANCIAL_CURRENCY_SQL}) OR ${marketUnverified}) AS currency_unverified
      FROM fundamental.financial_reports r
      JOIN fundamental.financial_facts f ON f.report_id = r.report_id AND f.metric_code = 'net_profit_parent'
     WHERE r.company_id = ANY($1::bigint[])
       AND r.report_kind = 'income'
       AND r.statement_scope = 'consolidated'
       AND ${marketPredicate}
       AND r.period_end >= ($2::date - INTERVAL '3 years')
       AND r.period_end <= $2::date
       AND r.announced_at IS NOT NULL AND r.announced_at < $2::date
       AND ($3::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $3::timestamptz)
     ORDER BY r.company_id, r.period_end DESC, r.announced_at DESC, r.report_id DESC`,
  [companyIds, asOfDate, availableBefore]);
  const byCompany = new Map();
  applyEffectivePeriodTypes(rows);
  rows.forEach(row => {
    const key = String(row.company_id);
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push({
      reportId: Number(row.report_id),
      periodEnd: row.period_end,
      periodType: row.effective_period_type === 'unknown' ? null : row.effective_period_type,
      announcedAt: row.announced_at || null,
      netProfit: row.net_profit === null ? null : Number(row.net_profit),
      currency: row.currency_code || null,
      currencyUnverified: row.currency_unverified === true,
    });
  });
  return byCompany;
}

/**
 * 目标日已固化的股票池 artifact（方案 27.11 / DEV-02）。
 * 同一目标日取最新一条：先固化的集合是这次历史的"当时名单"，后续重算/回测不得悄悄换成今天的池。
 */
async function findUniverseArtifact({ market, targetDate }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT artifact_id, market, target_date::text AS target_date, content_hash, member_count,
           instrument_ids, members, excluded, knowledge_cutoff, source_versions, basis, replay_type, created_at
      FROM analytics.stock_selection_universe_artifacts
     WHERE market = $1 AND target_date = $2::date
     ORDER BY created_at DESC, artifact_id DESC LIMIT 1`, [market, targetDate]);
  return rows[0] || null;
}

/** 固化股票池 artifact：同内容哈希幂等，不覆盖既有集合。 */
async function insertUniverseArtifact({
  market, targetDate, contentHash, instrumentIds, members, excluded,
  knowledgeCutoff, sourceVersions, basis, replayType,
}, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    INSERT INTO analytics.stock_selection_universe_artifacts
      (market, target_date, content_hash, member_count, instrument_ids, members, excluded,
       knowledge_cutoff, source_versions, basis, replay_type)
    VALUES ($1,$2::date,$3,$4,$5::bigint[],$6::jsonb,$7::jsonb,$8,$9::jsonb,$10::jsonb,$11)
    ON CONFLICT (market, target_date, content_hash) DO NOTHING
    RETURNING artifact_id`,
  [market, targetDate, contentHash, instrumentIds.length, instrumentIds,
    JSON.stringify(members || []), JSON.stringify(excluded || []),
    knowledgeCutoff || null, JSON.stringify(sourceVersions || {}),
    JSON.stringify(basis || {}), replayType || 'pit_research_replay']);
  if (rows[0]) return Number(rows[0].artifact_id);
  const existing = await findUniverseArtifact({ market, targetDate }, tx);
  return existing ? Number(existing.artifact_id) : null;
}

/**
 * 目标日"目标池名单"（C0）：生命周期与准入范围内的**全部**证券，不带"近 60 日有行情"过滤。
 * 是否在池只由生命周期/市场/交易场所决定；能不能交易（有无行情）是另一个维度，
 * 由调用方作为 excluded 证据记录，不能因为当天没行情就把证券从历史名单里抹掉。
 */
async function loadUniverseRoster({ market, asOfDate }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT i.instrument_id, i.canonical_code AS code, ${HK_INSTRUMENT_NAME_EXPR}, i.market, i.exchange_code,
           i.currency_code, i.list_date::text AS list_date, i.delist_date::text AS delist_date,
           EXISTS (SELECT 1 FROM market.daily_bars bx WHERE bx.instrument_id = i.instrument_id) AS has_any_data,
           EXISTS (SELECT 1 FROM market.daily_bars bt
                    WHERE bt.instrument_id = i.instrument_id
                      AND bt.trade_date <= $2::date
                      AND bt.trade_date > ($2::date - INTERVAL '60 days')) AS has_recent_bars
      FROM core.instruments i
      ${HK_INSTRUMENT_NAME_FALLBACK}
     WHERE i.asset_class = 'stock'
       AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
       AND i.market = $1
       AND (i.market = 'HK' OR i.exchange_code = ANY($3::text[]))
       AND (i.list_date IS NULL OR i.list_date <= $2::date)
       AND (i.delist_date IS NULL OR i.delist_date > $2::date)
     ORDER BY i.canonical_code`, [market, asOfDate, config.exchanges]);
  return rows;
}

/**
 * A 股目标日行情/估值覆盖审计（反馈 #342）。
 * 把「当日应有股票集合」「有当日行情」「有估值无行情」「上一正常交易日」「停牌豁免」放在同一次只读查询，
 * 供选股就绪检查识别「几百条行情也能发布通过」的严重缺口。停牌（suspend_type='S'）单独计数，不算缺失。
 */
/**
 * 选股输入版本（反馈 F-01 / 迁移 266）：读取某市场的输入版本快照。
 * 由触发器在 daily_bars / daily_valuations / stock_suspend_calendar / dataset_partitions 写入时递增。
 * scopes 固定含本市场与 ALL，用于识别无法归属市场的变化。
 */
function selectionInputScopes(market) {
  const normalized = String(market || '').toUpperCase();
  return [...new Set([normalized, 'ALL'].filter(Boolean))];
}

function selectionVersionTokenOf(rows) {
  const values = {};
  for (const row of rows || []) values[String(row.scope)] = String(row.version);
  const token = Object.keys(values).sort().map(scope => `${scope}:${values[scope]}`).join('|');
  return { values, token };
}

async function loadSelectionInputVersions({ market, scopes = null } = {}, tx) {
  const list = Array.isArray(scopes) && scopes.length ? [...new Set(scopes.map(String))] : selectionInputScopes(market);
  const exec = executorOf(tx);
  const { rows } = await exec(
    'SELECT scope, version FROM ops.selection_input_versions WHERE scope = ANY($1::text[]) ORDER BY scope',
    [list]);
  return selectionVersionTokenOf(rows);
}

/** 与 loadSelectionInputVersions 相同，但以 FOR SHARE 锁定版本行直到事务提交（阻止并发写入方提交新版本）。 */
async function lockSelectionInputVersions({ market, scopes = null } = {}, tx) {
  const list = Array.isArray(scopes) && scopes.length ? [...new Set(scopes.map(String))] : selectionInputScopes(market);
  const exec = executorOf(tx);
  const { rows } = await exec(
    'SELECT scope, version FROM ops.selection_input_versions WHERE scope = ANY($1::text[]) ORDER BY scope FOR SHARE',
    [list]);
  return selectionVersionTokenOf(rows);
}

/**
 * 目标日（含历史窗口）的按日输入版本（反馈 F-01 / 迁移 267）：
 * 聚合 scope ∈ {市场, ALL} 且 trade_date <= 目标日 的版本行数与版本总和。
 * 目标日及其更早交易的任何行情/估值/停牌/分区写入都会改变 token；更晚日期的写入不影响。
 */
async function loadSelectionInputDateVersions({ market, asOfDate, scopes = null } = {}, tx) {
  const list = Array.isArray(scopes) && scopes.length ? [...new Set(scopes.map(String))] : selectionInputScopes(market);
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT COUNT(*)::int AS row_count, COALESCE(SUM(version), 0)::bigint AS total_version
       FROM ops.selection_input_date_versions
      WHERE scope = ANY($1::text[]) AND trade_date <= $2::date`,
    [list, String(asOfDate)]);
  const row = rows[0] || {};
  const rowCount = Number(row.row_count || 0);
  const totalVersion = String(row.total_version || '0');
  return {
    token: `${list.slice().sort().join(',')}|${rowCount}|${totalVersion}`,
    rowCount,
    totalVersion,
  };
}

async function loadCnDailyCoverage({ asOfDate }, tx) {
  const empty = {
    rosterCount: 0, barCount: 0, missingBarCount: 0, suspendedMissingCount: 0,
    unexplainedMissingCount: 0, valuationCount: 0, valuationWithoutBarCount: 0,
    barWithoutValuationCount: 0, previousBarCount: 0, previousTradeDate: null, missingCodes: [],
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(asOfDate || ''))) return empty;
  const config = marketConfig('CN');
  const exec = executorOf(tx);
  const { rows } = await exec(`
    WITH roster AS (
      SELECT i.instrument_id, i.canonical_code
        FROM core.instruments i
       WHERE i.asset_class = 'stock'
         AND COALESCE(i.raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
         AND i.market = 'CN'
         AND i.exchange_code = ANY($2::text[])
         AND (i.list_date IS NULL OR i.list_date <= $1::date)
         AND (i.delist_date IS NULL OR i.delist_date > $1::date)
    ),
    bars AS (
      SELECT DISTINCT b.instrument_id FROM market.daily_bars b
       WHERE b.trade_date = $1::date AND b.close > 0
    ),
    vals AS (
      SELECT DISTINCT v.instrument_id FROM market.daily_valuations v
       WHERE v.trade_date = $1::date AND (v.pb IS NOT NULL OR v.pe_ttm IS NOT NULL)
    ),
    susp AS (
      SELECT DISTINCT s.instrument_id FROM market.stock_suspend_calendar s
       WHERE s.trade_date = $1::date AND s.suspend_type = 'S'
    ),
    prev AS (
      SELECT MAX(t.trade_date) AS trade_date FROM market.trade_calendar t
       WHERE t.exchange = 'SSE' AND COALESCE(t.is_open, true) = true AND t.trade_date < $1::date
    )
    SELECT
      (SELECT COUNT(*)::int FROM roster) AS roster_count,
      (SELECT COUNT(*)::int FROM roster r JOIN bars b ON b.instrument_id = r.instrument_id) AS bar_count,
      (SELECT COUNT(*)::int FROM roster r
        WHERE NOT EXISTS (SELECT 1 FROM bars b WHERE b.instrument_id = r.instrument_id)) AS missing_bar_count,
      (SELECT COUNT(*)::int FROM roster r JOIN susp s ON s.instrument_id = r.instrument_id
        WHERE NOT EXISTS (SELECT 1 FROM bars b WHERE b.instrument_id = r.instrument_id)) AS suspended_missing_count,
      (SELECT COUNT(*)::int FROM vals) AS valuation_count,
      (SELECT COUNT(*)::int FROM roster r JOIN vals v ON v.instrument_id = r.instrument_id
        WHERE NOT EXISTS (SELECT 1 FROM bars b WHERE b.instrument_id = r.instrument_id)) AS valuation_without_bar_count,
      -- 有当日行情、但当日没有有效估值的应有股票数（反馈 F-02：估值缺口必须参与就绪判断）
      (SELECT COUNT(*)::int FROM roster r JOIN bars b ON b.instrument_id = r.instrument_id
        WHERE NOT EXISTS (SELECT 1 FROM vals v WHERE v.instrument_id = r.instrument_id)) AS bar_without_valuation_count,
      -- 前一交易日行情数必须与当日同口径：同一「应有股票名单」内、按证券去重（反馈 F-02：不再统计整张表混入港股/转债/多来源）。
      (SELECT COUNT(DISTINCT b.instrument_id)::int FROM roster r
        JOIN market.daily_bars b ON b.instrument_id = r.instrument_id
        WHERE b.trade_date = (SELECT trade_date FROM prev) AND b.close > 0) AS previous_bar_count,
      (SELECT trade_date::text FROM prev) AS previous_trade_date,
      (SELECT COALESCE(json_agg(code), '[]'::json) FROM (
         SELECT r.canonical_code AS code FROM roster r
          WHERE NOT EXISTS (SELECT 1 FROM bars b WHERE b.instrument_id = r.instrument_id)
            AND NOT EXISTS (SELECT 1 FROM susp s WHERE s.instrument_id = r.instrument_id)
          ORDER BY r.canonical_code LIMIT 30) x) AS missing_codes
  `, [asOfDate, config.exchanges]);
  const row = rows[0] || {};
  const missingBarCount = Number(row.missing_bar_count || 0);
  const suspendedMissingCount = Math.min(Number(row.suspended_missing_count || 0), missingBarCount);
  return {
    rosterCount: Number(row.roster_count || 0),
    barCount: Number(row.bar_count || 0),
    missingBarCount,
    suspendedMissingCount,
    unexplainedMissingCount: Math.max(missingBarCount - suspendedMissingCount, 0),
    valuationCount: Number(row.valuation_count || 0),
    valuationWithoutBarCount: Number(row.valuation_without_bar_count || 0),
    barWithoutValuationCount: Number(row.bar_without_valuation_count || 0),
    previousBarCount: Number(row.previous_bar_count || 0),
    previousTradeDate: row.previous_trade_date ? String(row.previous_trade_date).slice(0, 10) : null,
    missingCodes: Array.isArray(row.missing_codes) ? row.missing_codes.map(String) : [],
  };
}

/**
 * 十年 PB 证据：按"上市后应有交易日"逐日核验，不看覆盖率阈值（SSV-09）。
 * - 应有日：本地市场交易日历在窗口内的开市日，且晚于该证券上市日（上市前空白不算缺口）；
 * - 有效日：当天有同口径有效 PB（>0），同一天多来源时按官方优先择一，不跨来源拼值；
 * - gapDays = 应有日 − 有效日：>0 说明未覆盖区间可能藏有 PB>1 正证，只能待补。
 * 日历为空时 gapDays 返回 null（未知），绝不当作"无缺口"。
 *
 * `instrumentIds` 只给续批定点复核使用：传入时只统计这批证券的 PB 窗口，
 * 避免为 20 只标的重算全市场十年序列（全市场默认调用保持原语义）。
 */
async function loadPbWindow({ market, windowStart, asOfDate, instrumentIds = null }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const scopedIds = Array.isArray(instrumentIds) && instrumentIds.length
    ? Array.from(new Set(instrumentIds.map(id => Number(id)).filter(id => Number.isFinite(id))))
    : null;
  // 2026-11-27 PB 两步按月投影：中段读月汇总，头尾不完整月严格按精确日期边界读 picked。
  // 投影未初始化时由仓储抛出 PB_PROJECTION_NOT_READY，绝不静默回退成「全市场零覆盖」。
  if (projectionReadEnabled()) {
    const projected = await pbProjectionRepository.loadProjectedPbWindow({
      market, windowStart, asOfDate, instrumentIds: scopedIds,
    }, tx);
    return mapPbWindowResult(projected, windowStart, asOfDate);
  }
  const detail = await exec(`
    WITH cal AS (
      SELECT trade_date FROM market.trade_calendar
       WHERE exchange = ANY($3::text[]) AND COALESCE(is_open, true) = true
         AND trade_date > $1::date AND trade_date <= $2::date
    ),
    inst AS (
      SELECT instrument_id, COALESCE(list_date, DATE '1900-01-01') AS list_date
        FROM core.instruments
       WHERE market = $4 AND asset_class = 'stock'
         AND COALESCE(raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
         AND ($5::bigint[] IS NULL OR instrument_id = ANY($5::bigint[]))
    ),
    exempt AS (
      -- 停牌豁免一次性按证券聚合：原实现把它写成 expect 里的相关子查询，
      -- 而且是 expected_days 与 exempt_days 各写一遍（同一只证券算两次）。
      -- 日历补齐到十年后（应有日基数 5749×2672≈1536 万），逐证券子查询变成主要耗时来源。
      SELECT sc.instrument_id, COUNT(DISTINCT sc.trade_date)::int AS exempt_days
        FROM market.stock_suspend_calendar sc
        JOIN cal c3 ON c3.trade_date = sc.trade_date
       WHERE sc.suspend_type = 'S'
         AND NOT EXISTS (
               SELECT 1 FROM market.daily_valuations v3
                WHERE v3.instrument_id = sc.instrument_id
                  AND v3.trade_date = sc.trade_date AND v3.pb IS NOT NULL)
       GROUP BY 1
    ),
    expect AS (
      -- 停牌且当天没有派生出 PB 的交易日不算"应有证据"：停牌期间没有新价格，估值沿用停牌前是正常的，
      -- 把它算成缺口会让每个停牌股都被判"历史数据待补"（2026-11-04 口径：暂时停牌按停牌前最后交易日）。
      -- 豁免数单独留证（V2 exemptDays），不能只从应有日里悄悄扣掉——否则复牌后重新核验时看不出扣过什么。
      SELECT i.instrument_id, i.list_date,
             GREATEST(COUNT(c.trade_date) - COALESCE(e.exempt_days, 0), 0)::int AS expected_days,
             COALESCE(e.exempt_days, 0)::int AS exempt_days
        FROM inst i
        JOIN cal c ON c.trade_date > i.list_date
        LEFT JOIN exempt e ON e.instrument_id = i.instrument_id
       GROUP BY i.instrument_id, i.list_date, e.exempt_days
    ),
    covered AS (
      SELECT picked.instrument_id,
             -- V1 口径：窗口内最高 PB 如实反映（含负值），用于「是否出现过 PB>1」的正证判断。
             MAX(picked.pb) AS max_pb,
             -- V2 口径：只有正 PB 参与正极值比，负值是非正事实、不参与 min/max。
             MAX(picked.pb) FILTER (WHERE picked.pb > 0) AS max_positive_pb,
             MIN(picked.pb) FILTER (WHERE picked.pb > 0) AS min_positive_pb,
             COUNT(*) FILTER (WHERE picked.pb > 0)::int AS covered_days,
             COUNT(*)::int AS observed_days,
             COUNT(*) FILTER (WHERE picked.pb <= 0)::int AS non_positive_days,
             MIN(picked.trade_date) FILTER (WHERE picked.pb > 0) AS effective_start,
             (ARRAY_AGG(picked.trade_date ORDER BY picked.pb ASC, picked.trade_date ASC)
               FILTER (WHERE picked.pb > 0))[1] AS min_pb_date,
             (ARRAY_AGG(picked.trade_date ORDER BY picked.pb DESC, picked.trade_date ASC)
               FILTER (WHERE picked.pb > 0))[1] AS max_pb_date,
             -- 内容指纹（V2 方案 27.5「同一冻结序列」）：逐行 32 位摘要累加＋行数，
             -- 用于检测"证据被改过"；不是密码学前缀，明细仍以 market.daily_valuations 原始行为准。
             SUM(('x' || substr(md5(picked.trade_date::text || ':' || picked.pb::text), 1, 8))::bit(32)::bigint) AS series_digest,
             COUNT(*)::int AS series_rows
        FROM (
          SELECT DISTINCT ON (v.instrument_id, v.trade_date) v.instrument_id, v.trade_date, v.pb
            FROM market.daily_valuations v
            JOIN inst i2 ON i2.instrument_id = v.instrument_id
            JOIN cal c2 ON c2.trade_date = v.trade_date
            LEFT JOIN ops.data_sources s ON s.source_id = v.source_id
           WHERE v.trade_date > $1::date AND v.trade_date <= $2::date
             AND ($5::bigint[] IS NULL OR v.instrument_id = ANY($5::bigint[]))
             -- 负 PB 是"净资产为负"的真实取值，不是缺失：只排除 NULL（2026-11-04）。
             -- 'NaN' 是 PG NUMERIC 的合法值，但比较恒为 false，必须单独归入 invalid 而不是"缺失"。
             AND v.pb IS NOT NULL
           -- ⚠️ 这里刻意用表达式排序，不要"优化"成物化列：2026-11-07 生产实测过一版
           -- source_priority 物化列 + 复合索引，DISTINCT ON 的 Sort 确实消失了，但索引扫描
           -- 1220 万行反而更慢，loadPbWindow 由 60.7s 变成 62.4s。真正的耗时是"一千多万行必须
           -- 排一次序"这个量级本身，不是排序键的写法。要实质提速只能做按年预聚合（见任务卡 21 节）。
           ORDER BY v.instrument_id, v.trade_date,
                    CASE WHEN s.source_code LIKE 'lixinger%' THEN 0 ELSE 1 END, v.source_id
        ) picked
       GROUP BY 1
    )
    SELECT e.instrument_id, e.expected_days, e.exempt_days, e.list_date::text AS list_date,
           COALESCE(c.covered_days, 0)::int AS covered_days,
           COALESCE(c.observed_days, 0)::int AS observed_days,
           COALESCE(c.non_positive_days, 0)::int AS non_positive_days,
           COALESCE(c.observed_days, 0)::int
             - COALESCE(c.covered_days, 0)::int
             - COALESCE(c.non_positive_days, 0)::int AS invalid_days,
           c.max_pb, c.max_positive_pb, c.min_positive_pb,
           c.effective_start::text AS effective_start,
           c.min_pb_date::text AS min_pb_date, c.max_pb_date::text AS max_pb_date,
           c.series_digest, c.series_rows
      FROM expect e
      LEFT JOIN covered c USING (instrument_id)`,
  [windowStart, asOfDate, config.calendarExchanges, market, scopedIds]);
  const calendarDays = await exec(`
      SELECT COUNT(*)::int AS calendar_days
        FROM market.trade_calendar
       WHERE exchange = ANY($1::text[]) AND trade_date > $2::date AND trade_date <= $3::date
         AND COALESCE(is_open, true) = true`,
  [config.calendarExchanges, windowStart, asOfDate]);
  const calendarCount = Number((calendarDays.rows[0] || {}).calendar_days || 0);
  // F-08：定点复核（scopedIds 非空）只算本批证券，绝不能为了一个市场级证据字段
  // 再去扫全市场十年 market.daily_valuations（隔离库实测输入约 18.1 万行）。
  // marketDays 只用于证据展示、不参与任何规则判定；收窄模式直接复用已核验的交易日历分母，
  // 保证与全市场审计对同一证券的规则结论、逐字段证据完全一致。
  let marketDayCount;
  if (scopedIds) {
    marketDayCount = calendarCount;
  } else {
    const marketDays = await exec(`
      SELECT COUNT(DISTINCT v.trade_date)::int AS market_days
        FROM market.daily_valuations v
        JOIN core.instruments i ON i.instrument_id = v.instrument_id
       WHERE i.market = $1 AND v.trade_date > $2::date AND v.trade_date <= $3::date`, [market, windowStart, asOfDate]);
    marketDayCount = Number((marketDays.rows[0] || {}).market_days || 0);
  }
  return mapPbWindowResult({
    rows: detail.rows,
    marketDays: marketDayCount,
    calendarDays: calendarCount,
  }, windowStart, asOfDate);
}

/**
 * 把「原始行（legacy daily_valuations 或投影三段合并）」映射成选股规则消费的窗口证据。
 * 两种来源的 SQL 必须产出同一组字段；任何字段增删都要同步 pb-projection-equivalence 测试。
 */
function mapPbWindowResult({ rows = [], marketDays = 0, calendarDays = 0 }, windowStart, asOfDate) {
  const byInstrument = new Map();
  rows.forEach(row => {
    const expectedDays = Number(row.expected_days || 0);
    // 两个口径必须分开，不能互相顶替：
    //   V1「十年 PB 覆盖」= 有观测（含负 PB 这类真实非正事实）——2026-11-04 口径，不能改成只算正值；
    //   V2「有效正 PB 覆盖」= 只有 pb>0 才算覆盖（正极值比需要正值序列）。
    const observedDays = Number(row.observed_days || 0);
    const positiveDays = Number(row.covered_days || 0);
    const listDate = row.list_date || null;
    const effectiveStart = row.effective_start || listDate || null;
    const gapOf = days => (calendarDays === 0 ? null : Math.max(expectedDays - days, 0));
    byInstrument.set(String(row.instrument_id), {
      // V1 合同（R02「十年内出现过 PB>1」）沿用原字段，语义不变。
      maxPb: row.max_pb === null ? null : Number(row.max_pb),
      coveredDays: observedDays,
      expectedDays,
      gapDays: gapOf(observedDays),
      // V2：正极值比与覆盖分账。原始 NUMERIC 文本一并返回，判定走十进制，不先转 Number。
      positiveDays,
      positiveGapDays: gapOf(positiveDays),
      minPb: row.min_positive_pb === null ? null : Number(row.min_positive_pb),
      minPbRaw: row.min_positive_pb === null ? null : String(row.min_positive_pb),
      maxPbRaw: row.max_positive_pb === null ? null : String(row.max_positive_pb),
      observedDays,
      nonPositiveDays: Number(row.non_positive_days || 0),
      invalidDays: Number(row.invalid_days || 0),
      missingDays: gapOf(observedDays),
      exemptDays: Number(row.exempt_days || 0),
      calendarComplete: calendarDays > 0,
      windowStart,
      windowEnd: asOfDate,
      effectiveStart,
      listDate,
      minPbDate: row.min_pb_date || null,
      maxPbDate: row.max_pb_date || null,
      historyYears: effectiveStart ? Math.round((Date.parse(asOfDate) - Date.parse(effectiveStart)) / 86400000 / 365.25 * 10) / 10 : null,
      pbSeriesDigest: row.series_digest === null || row.series_digest === undefined
        ? null : `${row.series_digest}:${row.series_rows}`,
      pbSeriesRows: Number(row.series_rows || 0),
    });
  });
  return {
    byInstrument,
    marketDays,
    calendarDays,
  };
}

/**
 * 指定证券在 PB 窗口内的**缺失交易日清单**（应有交易日里没有有效正 PB 的那些天）。
 * 只给已登记「源端不可恢复」的极少数证券单独调用：全市场口径的 loadPbWindow 不输出清单，
 * 因为对 688 只逐日保留集合会把十年级查询再放大一轮（该查询已是本模块最慢的一段）。
 * 判据用途：窗口内缺失日是否**全部**被 governance 登记覆盖，只有全覆盖才允许判不可评估。
 *
 * ⚠️ 语义必须与 loadPbWindow 的 expect/covered 完全一致，否则这里列出的"缺失日"和规则看到的
 * positiveGapDays 不是同一批天，登记永远对不上：① 窗口严格 > windowStart；② 排除上市日
 * （c.trade_date > list_date）；③ 停牌且当天无 PB 的交易日豁免；④ 只有 pb > 0 才算覆盖
 * （负债真实取值的负 PB 在规则层先被判为非正事实，走不到缺口分支）。
 */
async function loadPbMissingDaysForCodes({ market, codes = [], windowStart, asOfDate }, tx) {
  const list = (codes || []).filter(Boolean);
  if (!list.length) return new Map();
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    WITH inst AS (
      SELECT instrument_id, canonical_code, COALESCE(list_date, DATE '1900-01-01') AS list_date
        FROM core.instruments
       WHERE market = $5 AND asset_class = 'stock'
         AND COALESCE(raw_data->>'identity_backfill', '') <> 'tencent_quote_fund_etf'
         AND canonical_code = ANY($3::text[])
    ), cal AS (
      SELECT trade_date FROM market.trade_calendar
       WHERE exchange = ANY($4::text[]) AND COALESCE(is_open, true) = true
         AND trade_date > $1::date AND trade_date <= $2::date
    ), susp AS (
      SELECT sc.instrument_id, sc.trade_date
        FROM market.stock_suspend_calendar sc
        JOIN cal c3 ON c3.trade_date = sc.trade_date
       WHERE sc.suspend_type = 'S'
         AND NOT EXISTS (
               SELECT 1 FROM market.daily_valuations v3
                WHERE v3.instrument_id = sc.instrument_id
                  AND v3.trade_date = sc.trade_date AND v3.pb IS NOT NULL)
    )
    SELECT i.canonical_code AS code, to_char(c.trade_date, 'YYYY-MM-DD') AS missing_day
      FROM inst i
      JOIN cal c ON c.trade_date > i.list_date
     WHERE NOT EXISTS (
             SELECT 1 FROM market.daily_valuations v
              WHERE v.instrument_id = i.instrument_id
                AND v.trade_date = c.trade_date
                AND v.pb IS NOT NULL AND v.pb > 0)
       AND NOT EXISTS (
             SELECT 1 FROM susp s
              WHERE s.instrument_id = i.instrument_id AND s.trade_date = c.trade_date)
     ORDER BY 1, 2`, [windowStart, asOfDate, list, config.calendarExchanges, market]);
  const map = new Map();
  rows.forEach(row => {
    const key = String(row.code || '').toUpperCase();
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(String(row.missing_day).slice(0, 10));
  });
  return map;
}

/** 最新可见归母权益（按公告日严格早于目标日，目录日期不当作公告日）。 */
async function loadEquityFacts({ companyIds, asOfDate, availableBefore, market = null }, tx) {
  if (!companyIds.length) return new Map();
  const exec = executorOf(tx);
  const marketPredicate = market ? marketFinancialCandidatePredicate('r', market, 'balance') : 'TRUE';
  const marketUnverified = market ? marketFinancialUnverifiedForMarket('r', market, 'balance') : 'FALSE';
  const queryWithKind = kindPredicate => `
    SELECT picked.*
      FROM (SELECT DISTINCT company_id FROM unnest($1::bigint[]) AS cid(company_id)) c
      CROSS JOIN LATERAL (
        SELECT r.company_id, r.report_id, r.period_end::text AS period_end, r.announced_at::text AS announced_at,
               r.available_at, r.availability_basis, r.source_version,
               CASE WHEN ${marketUnverified} THEN NULL ELSE ${SAFE_FINANCIAL_FACT_SQL} END AS numeric_value,
               f.currency_code,
               ((${UNVERIFIED_FINANCIAL_CURRENCY_SQL}) OR ${marketUnverified}) AS currency_unverified
          FROM fundamental.financial_reports r
          JOIN fundamental.financial_facts f ON f.report_id = r.report_id AND f.metric_code = 'equity_parent'
         WHERE r.company_id = c.company_id
           AND ${kindPredicate}
           AND ${marketPredicate}
           AND r.statement_scope = 'consolidated'
           AND r.announced_at IS NOT NULL
           AND r.announced_at < $2::date
           AND ($3::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $3::timestamptz)
         ORDER BY r.period_end DESC, r.announced_at DESC, r.report_id DESC
         LIMIT 1
      ) picked`;

  // #160：生产 100% equity_parent 落在 balance 报表，先按 (company_id, report_kind='balance', period_end DESC)
  // 命中反向索引（减少 3 倍无关利润/现金流报表扫描），再仅对未命中的少数公司兜底非 balance 报表，保持严格零差异。
  const toEntry = row => ({
    reportId: row.report_id,
    amount: row.numeric_value === null ? null : Number(row.numeric_value),
    currency: row.currency_code || null,
    currencyUnverified: row.currency_unverified === true,
    periodEnd: row.period_end,
    announcedAt: row.announced_at,
    availableAt: row.available_at,
    availabilityBasis: row.availability_basis,
    sourceVersion: row.source_version,
  });

  const primary = await exec(queryWithKind(`r.report_kind = 'balance'`), [companyIds, asOfDate, availableBefore || null]);
  const map = new Map(primary.rows.map(row => [String(row.company_id), toEntry(row)]));
  const missingIds = companyIds.filter(id => !map.has(String(id)));
  if (missingIds.length) {
    const fallback = await exec(queryWithKind(`r.report_kind <> 'balance'`), [missingIds, asOfDate, availableBefore || null]);
    fallback.rows.forEach(row => {
      const key = String(row.company_id);
      if (!map.has(key)) map.set(key, toEntry(row));
    });
  }
  return map;
}

/**
 * 目标组合成员的两项基本面指标（#39）：资产负债率与最近财报利润同比。
 * 只读批次可见时点内的合并报表（announced_at < asOfDate，available_at < knowledgeCutoff），
 * 不改表结构；缺值、币种不可比或上年同期为 0 时返回 null，不猜。
 */
async function loadMemberFundamentals({ companyIds, asOfDate, availableBefore, market = null }, tx) {
  if (!companyIds || !companyIds.length) return new Map();
  const exec = executorOf(tx);
  const stamp = 'r.announced_at < $2::date AND ($3::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $3::timestamptz)';
  const balancePredicate = market ? marketFinancialCandidatePredicate('r', market, 'balance') : 'TRUE';
  const balanceUnverified = market ? marketFinancialUnverifiedForMarket('r', market, 'balance') : 'FALSE';
  // 同 report_id 同时有资产合计与负债合计才算一份可用报表，避免拿两期数据拼比率。
  // #250 性能优化：改用 CROSS JOIN LATERAL 只取每家公司最新 1 期（取代扫几十年全量历史再 GROUP BY），
  // 并将利润表窗口收窄至近 30 个月（足以匹配最新期与上年同期），消除冷库数千行 raw_payload TOAST 磁盘随机读。
  const balance = await exec(`
    SELECT r.company_id, r.report_id, r.period_end::text AS period_end,
           MAX(CASE WHEN f.metric_code='total_assets' THEN ${SAFE_FINANCIAL_FACT_SQL} END) AS total_assets,
           MAX(CASE WHEN f.metric_code='total_liabilities' THEN ${SAFE_FINANCIAL_FACT_SQL} END) AS total_liabilities,
           MAX(CASE WHEN f.metric_code='total_assets' THEN f.currency_code END) AS assets_currency,
           MAX(CASE WHEN f.metric_code='total_liabilities' THEN f.currency_code END) AS liabilities_currency,
           BOOL_OR((${UNVERIFIED_FINANCIAL_CURRENCY_SQL}) OR ${balanceUnverified}) AS currency_unverified
      FROM (SELECT DISTINCT company_id FROM unnest($1::bigint[]) AS cid(company_id)) c
      CROSS JOIN LATERAL (
        SELECT fr.*
          FROM fundamental.financial_reports fr
         WHERE fr.company_id = c.company_id
           AND ${market ? marketFinancialCandidatePredicate('fr', market, 'balance') : 'TRUE'}
           AND fr.report_kind = 'balance'
           AND fr.statement_scope = 'consolidated'
           AND fr.announced_at IS NOT NULL
           AND fr.announced_at < $2::date
           AND ($3::timestamptz IS NULL OR fr.available_at IS NULL OR fr.available_at < $3::timestamptz)
           AND EXISTS (SELECT 1 FROM fundamental.financial_facts fa
                        WHERE fa.report_id = fr.report_id AND fa.metric_code = 'total_assets')
           AND EXISTS (SELECT 1 FROM fundamental.financial_facts fl
                        WHERE fl.report_id = fr.report_id AND fl.metric_code = 'total_liabilities')
         ORDER BY fr.period_end DESC, fr.announced_at DESC, fr.report_id DESC
         LIMIT 1
      ) r
      JOIN fundamental.financial_facts f ON f.report_id = r.report_id
       AND f.metric_code IN ('total_assets','total_liabilities')
     GROUP BY r.company_id, r.report_id, r.period_end, r.announced_at`,
  [companyIds, asOfDate, availableBefore || null]);

  const incomePredicate = market ? marketFinancialCandidatePredicate('r', market, 'income') : 'TRUE';
  const incomeUnverified = market ? marketFinancialUnverifiedForMarket('r', market, 'income') : 'FALSE';
  // 一季报/半年报/三季报/年报都参与同比；上年同期按同一 period_type 与同月日匹配，只读取近 30 个月报告期避免扫几十年历史 TOAST。
  const income = await exec(`
    SELECT r.company_id, r.report_id, r.period_end::text AS period_end, r.period_type,
           ${payloadReportPeriodLabelSql('r')} AS report_period_label,
           ${payloadReportTypeSql('r')} AS report_type,
           ${payloadReportTypeLabelSql('r')} AS report_type_label,
           ${SAFE_FINANCIAL_FACT_SQL} AS net_profit,
           f.currency_code,
           ((${UNVERIFIED_FINANCIAL_CURRENCY_SQL}) OR ${incomeUnverified}) AS currency_unverified
      FROM fundamental.financial_reports r
      JOIN fundamental.financial_facts f ON f.report_id = r.report_id AND f.metric_code = 'net_profit_parent'
     WHERE r.company_id = ANY($1::bigint[])
       AND ${incomePredicate}
       AND r.report_kind = 'income'
       AND r.statement_scope = 'consolidated'
       -- unknown 也读出来，由 applyEffectivePeriodTypes 用官方标签/财年锚点识别，
       -- 避免已公告的中报因历史 period_type 未回补而被整条过滤（反馈 #102）。
       AND (r.period_type IN ('annual','semiannual','q1','q3') OR r.period_type = 'unknown' OR r.period_type IS NULL)
       AND r.period_end >= ($2::date - INTERVAL '30 months')
       AND r.announced_at IS NOT NULL
       AND ${stamp}
     ORDER BY r.company_id, r.period_end DESC, r.announced_at DESC, r.report_id DESC`,
  [companyIds, asOfDate, availableBefore || null]);

  const map = new Map();
  balance.rows.forEach(row => {
    const assets = row.total_assets === null ? null : Number(row.total_assets);
    const liabilities = row.total_liabilities === null ? null : Number(row.total_liabilities);
    const sameCurrency = row.currency_unverified !== true
      && !!row.assets_currency && !!row.liabilities_currency
      && String(row.assets_currency).toUpperCase() === String(row.liabilities_currency).toUpperCase();
    map.set(String(row.company_id), {
      debtToAssetRatio: sameCurrency && Number.isFinite(assets) && Number.isFinite(liabilities) && assets > 0
        ? liabilities / assets : null,
      debtToAssetPeriodEnd: sameCurrency ? row.period_end : null,
      latestProfitYoy: null,
      latestProfitPeriodEnd: null,
    });
  });
  const incomeByCompany = new Map();
  applyEffectivePeriodTypes(income.rows);
  income.rows.filter(row => row.effective_period_type !== 'unknown').forEach(row => {
    const key = String(row.company_id);
    const list = incomeByCompany.get(key) || [];
    list.push(row);
    incomeByCompany.set(key, list);
  });
  incomeByCompany.forEach((rows, companyId) => {
    const entry = map.get(companyId) || {
      debtToAssetRatio: null, debtToAssetPeriodEnd: null, latestProfitYoy: null, latestProfitPeriodEnd: null,
    };
    const latest = rows[0] || null;
    entry.latestProfitPeriodEnd = latest ? latest.period_end : null;
    if (latest) {
      const prior = rows.find(row => row.period_end === shiftYear(latest.period_end)
        && row.effective_period_type === latest.effective_period_type);
      const current = latest.net_profit === null ? null : Number(latest.net_profit);
      const priorProfit = prior && prior.net_profit !== null ? Number(prior.net_profit) : null;
      const comparable = prior && latest.currency_unverified !== true && prior.currency_unverified !== true
        && !!latest.currency_code && !!prior.currency_code
        && String(latest.currency_code).toUpperCase() === String(prior.currency_code).toUpperCase();
      entry.latestProfitYoy = comparable && Number.isFinite(current) && Number.isFinite(priorProfit) && priorProfit !== 0
        ? (current - priorProfit) / Math.abs(priorProfit) : null;
    }
    map.set(companyId, entry);
  });
  return map;
}

/** 上年同一报告期（2/29 在上年不存在时落到 2/28）。 */
function shiftYear(dateText) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateText || ''));
  if (!match) return null;
  const year = Number(match[1]) - 1;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${match[2]}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}

/** 年度归母利润（只取年报口径），同一财年取最新公告版本。 */
async function loadAnnualProfits({ companyIds, asOfDate, availableBefore, market = null }, tx) {
  if (!companyIds.length) return new Map();
  const exec = executorOf(tx);
  const marketPredicate = market ? marketFinancialCandidatePredicate('r', market, 'income') : 'TRUE';
  const marketUnverified = market ? marketFinancialUnverifiedForMarket('r', market, 'income') : 'FALSE';
  const { rows } = await exec(`
    SELECT r.company_id,
           date_part('year', r.period_end)::int AS fiscal_year,
           r.period_end::text AS period_end,
           r.period_type,
           ${payloadReportPeriodLabelSql('r')} AS report_period_label,
           ${payloadReportTypeSql('r')} AS report_type,
           ${payloadReportTypeLabelSql('r')} AS report_type_label,
           r.source_version,
           CASE WHEN ${marketUnverified} THEN NULL ELSE ${SAFE_FINANCIAL_FACT_SQL} END AS numeric_value,
           f.currency_code,
           ((${UNVERIFIED_FINANCIAL_CURRENCY_SQL}) OR ${marketUnverified}) AS currency_unverified
      FROM fundamental.financial_reports r
      JOIN fundamental.financial_facts f ON f.report_id = r.report_id AND f.metric_code = 'net_profit_parent'
     WHERE r.company_id = ANY($1::bigint[])
       AND ${marketPredicate}
       AND r.report_kind = 'income'
       -- unknown 由有效类型归一后再筛 annual（反馈 #102），不能直接丢掉或按年份猜。
       AND (r.period_type = 'annual' OR r.period_type = 'unknown' OR r.period_type IS NULL)
       AND r.statement_scope = 'consolidated'
       AND r.announced_at IS NOT NULL
       AND r.announced_at < $2::date
       AND ($3::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $3::timestamptz)
     ORDER BY r.company_id, r.period_end DESC, r.announced_at DESC, r.report_id DESC`,
  [companyIds, asOfDate, availableBefore || null]);
  const map = new Map();
  applyEffectivePeriodTypes(rows);
  const seen = new Set();
  rows.forEach(row => {
    if (row.effective_period_type !== 'annual') return;
    const fiscalYear = Number(row.fiscal_year);
    const dedupeKey = `${row.company_id}|${fiscalYear}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const key = String(row.company_id);
    const list = map.get(key) || [];
    list.push({
      year: fiscalYear,
      periodEnd: row.period_end,
      profit: row.numeric_value === null ? null : Number(row.numeric_value),
      currency: row.currency_code || null,
      currencyUnverified: row.currency_unverified === true,
      // 事实版本进入输入指纹（R2-02）：同一财年被更正后版本会变，不能继续命中旧快照。
      sourceVersion: row.source_version || null,
    });
    map.set(key, list);
  });
  // 保持原读取顺序（按财年升序），供十年序列与分红规则直接消费。
  for (const list of map.values()) list.sort((a, b) => a.year - b.year);
  return map;
}

/**
 * T 前十二个月按除息日计入的现金股息（每股，税前），折算到 **T 日股本单位**。
 * - 送转拆合会让历史上"每股派 X 元"在除权前后不可比，必须用其后发生的送转因子折算（前复权）；
 * - 送转比例直接来自官方分红接口（bonusSharesFromProfit / bonusSharesFromCapitalReserve），
 *   A 股没有独立股权变动接口，但这两项随每笔分红一起返回，不需要另建采集；
 * - A 股源逐行下发比例，只有"该笔确实发生过送转、但比例字段为空"才判股份单位未知（旧备源数据），这种情况下不猜、不折算；
 *   港股源未下发比例（见函数内 2026-11-05 实测说明），两列空属常态、不能推断送转，按官方每股现金累计；
 * - 同一除息日多来源重复登记只取一条（官方优先），避免把同一笔派息加两遍。
 */
async function loadDividendWindow({ instrumentIds, windowStart, asOfDate, market }, tx) {
  if (!instrumentIds.length) return new Map();
  // 送转比例取自官方分红接口。2026-11-05 实测：`hk/company/dividend` 对港股（含 01211、
  // 01171、00754 这些确实派过红股/转增的标的）不返回 bonusSharesFromProfit /
  // bonusSharesFromCapitalReserve，方案原文也不含送转；`cn/company/dividend` 才逐行下发（含 0）。
  // 所以港股「两列都空」是常态、不能推断发生过送转：官方每股现金本就是按当期股本单位
  // 公布的已实施金额，直接累计即可。若日后源端对港股下发了比例，仍按下面同一套因子折算。
  const hkDividend = String(market || '').toUpperCase() === 'HK';
  const exec = executorOf(tx);
  const detail = await exec(`
      SELECT ca.instrument_id,
             ca.ex_date,
             ca.cash_per_share_pre_tax,
             ca.stock_dividend_ratio,
             ca.capitalization_ratio,
             ca.currency_code,
             ca.total_cash_amount
        FROM fundamental.corporate_actions ca
       WHERE ca.instrument_id = ANY($1::bigint[])
         AND ca.action_type = 'dividend'
         AND ca.status = '实施'
         AND ca.ex_date IS NOT NULL
         AND ca.ex_date > $2::date AND ca.ex_date <= $3::date
       ORDER BY ca.instrument_id, ca.ex_date DESC, ca.source_id DESC, ca.action_id DESC`, [instrumentIds, windowStart, asOfDate]);
  const byInstrument = new Map();
  for (const row of detail.rows) {
    const key = String(row.instrument_id);
    const list = byInstrument.get(key) || [];
    // 同一除息日多来源重复登记只保留排序第一条（source_id 降序 = 官方优先）。
    const last = list[list.length - 1];
    if (last && new Date(last.ex_date).getTime() === new Date(row.ex_date).getTime()) continue;
    list.push(row);
    byInstrument.set(key, list);
  }
  // 「采过分红但窗口内一笔都没有」与「从没采过」必须分开：前者是明确的"近 12 个月无现金分红"
  // （可判不通过），后者才可能是数据缺失。判"采过"的证据有两条：
  //   ①该证券有任意分红历史记录；②该证券所属公司有财报——补数是同一任务里一起采的，
  //   财报采到了说明分红接口也请求过（新股接口返回空则是"确实没分红"，不是"没采"）。
  const history = await exec(`
      SELECT instrument_id FROM fundamental.corporate_actions
       WHERE instrument_id = ANY($1::bigint[]) AND action_type = 'dividend'
      UNION
      SELECT ci.instrument_id
        FROM core.company_instruments ci
        JOIN fundamental.financial_reports r ON r.company_id = ci.company_id
       WHERE ci.instrument_id = ANY($1::bigint[]) AND ci.relation_type = 'issued_by'`, [instrumentIds]);
  const hasHistory = new Set(history.rows.map(row => String(row.instrument_id)));
  const map = new Map();
  for (const instrumentId of instrumentIds) {
    const key = String(instrumentId);
    const rows = byInstrument.get(key) || [];
    // 按除息日倒序遍历：先累积"这笔之后发生过的送转"因子，再把这笔现金折算到 T 日股本单位。
    let factor = 1;
    let perShare = null;
    let count = 0;
    let totalCash = null;
    let currency = null;
    let currencyMixed = false;
    let unitUnverified = false;
    let hasSplitRatio = false;
    for (const row of rows) {
      const bonus = row.stock_dividend_ratio === null ? null : Number(row.stock_dividend_ratio);
      const cap = row.capitalization_ratio === null ? null : Number(row.capitalization_ratio);
      const cashValue = row.cash_per_share_pre_tax === null ? null : Number(row.cash_per_share_pre_tax);
      // A 股源逐行下发比例（含 0），两列都空 = 这一笔有没有送转不知道 → 整只标未核验，不猜。
      // 港股源未下发比例，两列空是常态，不能据此推断送转；官方每股现金按当期股本单位给出。
      if (!hkDividend && bonus === null && cap === null) unitUnverified = true;
      if (bonus !== null || cap !== null) hasSplitRatio = true;
      const change = (bonus || 0) + (cap || 0);
      // 本行的送转同样作用于本行现金：除权后股数才变多，所以本行现金要除以含本行的因子。
      if (change > 0) factor *= 1 + change;
      if (cashValue === null || cashValue <= 0) continue;
      perShare = (perShare || 0) + cashValue / factor;
      count += 1;
      if (row.total_cash_amount !== null && Number(row.total_cash_amount) > 0) {
        totalCash = (totalCash || 0) + Number(row.total_cash_amount);
      }
      // 币种不能只留第一条（F09）：同一窗口里混着 USD 与 HKD 的派息，
      // 相加得到的"每股股息"没有量纲，除价格算出来的股息率是错的。
      const rowCurrency = row.currency_code ? String(row.currency_code).toUpperCase() : null;
      if (rowCurrency) {
        if (!currency) currency = rowCurrency;
        else if (currency !== rowCurrency) currencyMixed = true;
      }
    }
    map.set(key, {
      ttmPerShare: perShare,
      count,
      currency,
      currencyMixed,
      totalCash,
      shareUnitUnverified: unitUnverified,
      // 口径留证按实际数据判定，不按市场一刀切：源端给了比例（哪怕将来港股开始给）就走折算，
      // 港股两列全空才按官方每股现金直接累计；A 股维持既有留证值。
      shareUnitBasis: hkDividend && !hasSplitRatio ? 'official_per_share_hk' : 'verified_split_ratio',
      hasDividendHistory: hasHistory.has(key),
      // 折算因子留证：1 表示窗口内没发生送转，>1 表示历史每股金额已按比例折到 T 日单位。
      adjustmentFactor: Number(factor.toFixed(6)),
    });
  }
  return map;
}

/**
 * 分红 CTE 投影列（方案 §3.1.4 实验）：'all' 保持现行 ca.*；'narrow' 只投影 CTE 实际引用的列。
 * 必须同时覆盖过滤、去重排序、金额口径、币种与 action_id 计数所需的列；少一列就会改变结果。
 */
const ANNUAL_DIVIDEND_ACTION_COLUMNS = Object.freeze({
  all: 'ca.*',
  narrow: `ca.instrument_id, ca.action_id, ca.ex_date, ca.fiscal_period_end, ca.source_id, ca.status,
           ca.cash_per_share_pre_tax, ca.total_cash_amount, ca.stock_dividend_ratio,
           ca.capitalization_ratio, ca.currency_code`,
});

/** 构建年度分红 SQL（导出给对照实验；默认调用方仍用 all）。 */
function buildAnnualDividendsSql(market, projection = 'all') {
  const normalizedMarket = market ? String(market).toUpperCase() : null;
  const marketReportPredicate = normalizedMarket
    ? marketFinancialMatchPredicate('r', normalizedMarket, 'income')
    : 'TRUE';
  const instrumentMarketPredicate = normalizedMarket ? `AND div_i.market='${normalizedMarket}'` : '';
  // 金额口径按市场分流（2026-11-05 生产实证）：港股分红多数只有「每股现金」、没有总额，
  // 沿用 A 股的 total_cash_amount 会被判成「已实施但金额缺失」→ 永远待补
  // （01919.HK 46 笔分红全部有每股现金、只有 10 笔有总额）。港股改用每股现金同口径累计：
  // 只在同一公司内部逐财年比较，不跨公司、不与总额口径混用；A 股仍按总额。
  const perShareBasis = String(market || '').toUpperCase() === 'HK';
  const amountExpr = perShareBasis ? 'ca.cash_per_share_pre_tax' : 'ca.total_cash_amount';
  // 官方会返回"已实施、已除息、但每股金额与总金额都是空"的记录（多见于中期分红），
  // 这种行不携带任何金额信息，不能算成"实施但金额缺失"——否则同财年里一笔年度分红已经拿到，
  // 整年仍被判未知（177 只曾因此在年度异常上永远待补）。
  const visibleCash = perShareBasis
    ? `(ca.cash_per_share_pre_tax IS NOT NULL)`
    : `(ca.cash_per_share_pre_tax IS NOT NULL OR ca.total_cash_amount IS NOT NULL)`;
  // 纯送转方案（只有送股/转增比例、没有一分现金）也算「已实施」：它的现金分红就是 0。
  // 不这样算的话，年末那笔转增进不了实现集合，"财年末已实施"恒为 0，该财年永远判未知
  // （2026-11-08 生产实测 600959 的 2015：中期 0.16 元已实施、年末 10 转 3 无现金，整年挂了多年）。
  const pureTransfer = `(ca.cash_per_share_pre_tax IS NULL AND ca.total_cash_amount IS NULL
    AND (COALESCE(ca.stock_dividend_ratio, 0) > 0 OR COALESCE(ca.capitalization_ratio, 0) > 0))`;
  const implemented = `ca.status = '实施' AND ca.ex_date IS NOT NULL AND ca.ex_date <= $2::date AND (${visibleCash} OR ${pureTransfer})`;
  // 明确零分红：官方把"该财年不派现"落成「股东大会通过 + 每股 0 + 无除息日」，
  // 实施且每股 0 同理。只认"实施"会把这类年份判成未知（福莱特 2024/2022/2021/2019 都是这样），
  // 实际上方案已定、就是不分红。预案（board_director_plan）仍属未定，不在此列。
  const explicitZero = `ca.status IN ('实施', '股东大会通过') AND ca.ex_date IS NULL AND COALESCE(ca.cash_per_share_pre_tax, 0) = 0`;
  // 跨财年判重指纹（2026-11-08）：同一笔分红被标成两个财年时金额相同，可以合并；
  // 金额不同就是两笔真实的钱（601966 的 2024 年报 0.014 元与 2025 一季报 0.070 元同为 2025-07-10 除息）。
  // 用「总额优先、退到每股」的文本指纹，同一笔在两个来源间口径统一时能对上。
  const amountKey = `COALESCE(ca.total_cash_amount::text, ca.cash_per_share_pre_tax::text, '0')`;
  const actionColumns = ANNUAL_DIVIDEND_ACTION_COLUMNS[projection] || ANNUAL_DIVIDEND_ACTION_COLUMNS.all;
  const text = `
    WITH annual_ends AS MATERIALIZED (
      -- R5-02：财年期末集合必须与利润查询用**同一套信息截止**。
      -- 只过滤公告日会让"公告在目标日前、但目标日之后才可取到"的年报版本混进来，
      -- 把旧季度的分红从"待补"变成"通过"（未来数据泄漏）。
      -- 期间类型分两支：声明类型明确的走等值（可命中索引），只有声明为空/unknown 的少数存量行
      -- 才回退官方标签。生产实测两者等价（同为 90,301 行），但合并成一句 COALESCE+标签表达式时
      -- 全表逐行解 JSON，单这条过滤就要 13 秒并让索引失效（2026-11-27 定位）。
      -- #160：提前物化并展开 fiscal_year / fiscal_month 整数列，避免 per_instrument 误选 3,800 万行 Nested Loop。
      SELECT DISTINCT company_id, period_end,
             date_part('year', period_end)::int AS fiscal_year,
             date_part('month', period_end)::int AS fiscal_month
        FROM (
        SELECT r.company_id, r.period_end
          FROM fundamental.financial_reports r
         WHERE r.company_id = ANY($1::bigint[])
           AND r.report_kind = 'income'
           AND r.statement_scope = 'consolidated'
           AND r.period_type = 'annual'
           AND ${marketReportPredicate}
           AND r.announced_at IS NOT NULL
           AND r.announced_at < $2::date
           AND ($3::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $3::timestamptz)
        UNION ALL
        SELECT r.company_id, r.period_end
          FROM fundamental.financial_reports r
         WHERE r.company_id = ANY($1::bigint[])
           AND r.report_kind = 'income'
           AND r.statement_scope = 'consolidated'
           AND COALESCE(r.period_type, 'unknown') IN ('', 'unknown')
           AND ${reportPeriodTypeExpression('r')} = 'annual'
           AND ${marketReportPredicate}
           AND r.announced_at IS NOT NULL
           AND r.announced_at < $2::date
           AND ($3::timestamptz IS NULL OR r.available_at IS NULL OR r.available_at < $3::timestamptz)
      ) declared_or_label_annual
    ), scoped_company_instruments AS MATERIALIZED (
      SELECT DISTINCT ci.company_id, ci.instrument_id
        FROM core.company_instruments ci
        JOIN core.instruments div_i ON div_i.instrument_id = ci.instrument_id ${instrumentMarketPredicate}
       WHERE ci.company_id = ANY($1::bigint[])
         AND ci.relation_type = 'issued_by'
    ), scoped_instruments AS (
      SELECT DISTINCT instrument_id FROM scoped_company_instruments
    ), visible_actions AS (
      -- 可见性先于去重：同一笔分红备源公告更晚时，不能因为"官方那条还没到公告日"
      -- 就把一条本来可见的记录整笔丢掉，否则旧季度会把已可见分红当成"该年没有分红"。
      -- 同步按本批公司关联的同市场证券裁剪，避免每 500 家一批都全表扫描并去重全市场 corporate_actions。
      SELECT ${actionColumns}
        FROM fundamental.corporate_actions ca
        JOIN scoped_instruments si ON si.instrument_id = ca.instrument_id
       WHERE ca.action_type = 'dividend'
         AND (
           (ca.announced_at IS NOT NULL AND ca.announced_at < $2::date)
           OR (ca.announced_at IS NULL AND ca.ex_date IS NOT NULL AND ca.ex_date <= $2::date)
         )
    ), same_fiscal_year AS (
      -- 第一步：同一财年 + 同一除息日 就是同一笔，跨来源只留官方那条（source_id 大）。
      -- 财年相同的两条不论金额是否一致都要合并：2026-11-08 生产实测同财年重复组 321 个，
      -- 其中 147 组两个来源金额不一致（一条写 0、一条写空，或港股 0.034 与 0.046），
      -- 按金额判重会在这些组里各留两行、把同一笔钱算两遍。
      SELECT DISTINCT ON (ca.instrument_id, ca.ex_date, ca.fiscal_period_end) ${actionColumns}
        FROM visible_actions ca
       WHERE ca.ex_date IS NOT NULL AND ca.fiscal_period_end IS NOT NULL
       ORDER BY ca.instrument_id, ca.ex_date, ca.fiscal_period_end, ca.source_id DESC, ca.action_id DESC
    ), same_day_no_fy AS (
      -- 缺财年的备源行（港股常见）：只有同一证券同一除息日完全没有带财年的记录时才留，
      -- 否则它就是上面那条的重复登记；留着会让这笔钱被算两遍。
      SELECT DISTINCT ON (ca.instrument_id, ca.ex_date) ${actionColumns}
        FROM visible_actions ca
       WHERE ca.ex_date IS NOT NULL AND ca.fiscal_period_end IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM visible_actions other
            WHERE other.instrument_id = ca.instrument_id
              AND other.ex_date = ca.ex_date
              AND other.fiscal_period_end IS NOT NULL)
       ORDER BY ca.instrument_id, ca.ex_date, ca.source_id DESC, ca.action_id DESC
    ), dedup_actions AS (
      -- 第二步：同证券同除息日但分属不同财年的记录，金额相同 → 同一笔重复打标，留较早财年那条；
      -- 金额不同 → 两笔真实的钱，都保留（2026-11-08 生产实测 601966，原按除息日一刀切把年报那笔吞掉，
      -- 该财年因此永远判"分红未知"；全库同类 22 组）。
      SELECT DISTINCT ON (ca.instrument_id, ca.ex_date, ${amountKey}) ${actionColumns}
        FROM same_fiscal_year ca
       ORDER BY ca.instrument_id, ca.ex_date, ${amountKey}, ca.fiscal_period_end ASC, ca.source_id DESC, ca.action_id DESC
    ), ca_kept AS (
      SELECT * FROM dedup_actions
      UNION ALL
      SELECT * FROM same_day_no_fy
      UNION ALL
      -- 无除息日的行（官方"该财年不派现"= 实施 + 每股 0）不参与按除息日去重，原样保留。
      SELECT * FROM visible_actions WHERE ex_date IS NULL
    ), ca_year AS MATERIALIZED (
      -- 分红明细先按「证券 + 财年」预聚合：与年报期末关联时键是整数年份，
      -- 不再对每一条分红行做 date_part(...) 表达式比较（原写法把函数压在连接条件里，
      -- 全市场口径下无法走哈希连接，118 万行财报表 + 11 万条分红时单条要跑数百秒）。
      SELECT ca.instrument_id,
             date_part('year', ca.fiscal_period_end)::int AS fiscal_year,
             SUM(CASE WHEN ${implemented} THEN COALESCE(${amountExpr}, 0) ELSE 0 END) AS implemented_cash,
             STRING_AGG(DISTINCT NULLIF(upper(trim(ca.currency_code)), ''), ',')
               FILTER (WHERE ${implemented} AND COALESCE(${amountExpr}, 0) <> 0) AS dividend_currencies,
             COUNT(ca.action_id) FILTER (WHERE ${implemented} AND COALESCE(${amountExpr}, 0) <> 0
               AND COALESCE(trim(ca.currency_code), '') = '')::int AS dividend_currency_unknown_count,
             COUNT(ca.action_id) FILTER (WHERE ${implemented})::int AS implemented_count,
             COUNT(ca.action_id) FILTER (WHERE ${implemented} AND ${amountExpr} IS NULL
               AND COALESCE(ca.stock_dividend_ratio, 0) = 0
               AND COALESCE(ca.capitalization_ratio, 0) = 0)::int AS amount_missing_count,
             COUNT(ca.action_id) FILTER (WHERE ca.status = '实施' AND ca.ex_date IS NULL
               AND ca.cash_per_share_pre_tax IS NULL AND ca.total_cash_amount IS NULL)::int AS amount_unknown_count,
             COUNT(ca.action_id) FILTER (WHERE ca.action_id IS NOT NULL AND NOT (${implemented}))::int AS not_implemented_count,
             COUNT(ca.action_id) FILTER (WHERE ca.status IN ('预案', '股东大会通过')
               AND ca.fiscal_period_end <= ($2::date - INTERVAL '2 years'))::int AS stale_plan_count,
             COUNT(ca.action_id) FILTER (WHERE ${explicitZero})::int AS year_zero_count,
             BOOL_OR(${implemented}) AS has_any_implemented,
             COUNT(ca.action_id)::int AS event_count
        FROM ca_kept ca
       WHERE ca.fiscal_period_end IS NOT NULL
       GROUP BY 1, 2
    ), ca_month AS MATERIALIZED (
      -- 「财年末那笔已实施」按年报期末所在月份取值，月份依赖年报本身，
      -- 不能提前并进财年合计，因此单独按「证券 + 财年 + 月份」留一份已实施笔数。
      SELECT ca.instrument_id,
             date_part('year', ca.fiscal_period_end)::int AS fiscal_year,
             date_part('month', ca.fiscal_period_end)::int AS fiscal_month,
             COUNT(ca.action_id) FILTER (WHERE ${implemented})::int AS implemented_count
        FROM ca_kept ca
       WHERE ca.fiscal_period_end IS NOT NULL
       GROUP BY 1, 2, 3
    ), per_instrument AS (
      -- 以「公司实际年报期末」为主表（2026-11-04 口径）：财报采到了就证明这家公司被采集过，
      -- 某个财年一笔分红记录都没有，就是该财年**确实没有分红事件**，判 0 而不是未知。
      -- 原实现从 corporate_actions 出发，无记录的财年根本不出行，于是永远挂在"年度分红未知"上。
      SELECT ci.company_id,
             ae.fiscal_year,
             ci.instrument_id,
             SUM(COALESCE(cy.implemented_cash, 0)) AS implemented_cash,
             STRING_AGG(DISTINCT cy.dividend_currencies, ',') AS dividend_currencies,
             SUM(COALESCE(cy.dividend_currency_unknown_count, 0))::int AS dividend_currency_unknown_count,
             SUM(COALESCE(cy.implemented_count, 0))::int AS implemented_count,
             -- 纯送转方案（只有送股/转增比例、没有一分现金）的现金分红就是 0，不算"金额缺失"：
             -- 2026-11-08 生产实测全库 804 条「实施但现金全空」里 800 条带送转比例
             -- （600959 的 2015 是 10 转 3，cash 全空但 capitalization_ratio=0.3），
             -- 把它们当"没采到"会让这类年份永远挂在待补上。
             SUM(COALESCE(cy.amount_missing_count, 0))::int AS amount_missing_count,
             -- 「已实施但完全没有金额」既不是零分红也不是已知金额（R4-04 对照用例）：
             -- 官方偶尔只给状态、不给钱数，这种年份必须保持未知，不能被后面的"预案判零"规则吞掉。
             -- 只认"连除息日都没有"的空实施记录：官方会给一批「实施 + 无金额 + 有除息日」的
             -- 中期空记录，它们不携带任何金额信息（2026-11-05 口径），不能反过来把整年判未知；
             -- 而同财年已有真实年度分红时必须仍然算已知。
             SUM(COALESCE(cy.amount_unknown_count, 0))::int AS amount_unknown_count,
             -- 「财年末那笔已实施」必须落到本财年期末所在月份，不能用"本财年有过任何一笔实施"代替（R5-02）：
             -- 只有中期分红而年末尚未公告时，该财年仍是未知，不是零分红。
             -- 判据用**同年月**而非精确相等（2026-11-08 生产实测）：港股早年分红记录的
             -- fiscal_period_end 被记成月初（2015-12-01），年报期末是月末（2015-12-31），
             -- 精确相等会把已实施的末期股息当成"只有中期"，整年永远挂在分红未知上
             -- （港股 96 只挂 2015/2016，正是这一位之差）。同年月既不把中期分红
             -- （财年中期 9-30 对期末 12-31）算成末期，也不再依赖"日"这一位的来源差异。
             SUM(COALESCE(cm.implemented_count, 0))::int AS year_end_implemented_count,
             SUM(COALESCE(cy.not_implemented_count, 0))::int AS not_implemented_count,
             -- 财年期末已过 2 年以上、状态仍停在预案/股东大会通过且该财年从未实施：
             -- 这种历史方案就是"没有落地"，再等也不会变，与"金额未知"要分开。
             SUM(COALESCE(cy.stale_plan_count, 0))::int AS stale_plan_count,
             SUM(COALESCE(cy.year_zero_count, 0))::int AS year_zero_count,
             BOOL_OR(cy.has_any_implemented) AS has_any_implemented,
             SUM(COALESCE(cy.event_count, 0))::int AS event_count,
             -- 「零分红」只在财年已经充分尘埃落定时成立：年报出了不等于分红已经公布，
             -- 分红方案公告晚于年报、甚至跨年才实施都常见。给足 1 年，避免把"尚未公告"误判成"没有分红"。
             BOOL_OR(ae.period_end <= ($2::date - INTERVAL '1 year')) AS fiscal_year_settled
        FROM annual_ends ae
        JOIN scoped_company_instruments ci ON ci.company_id = ae.company_id
        LEFT JOIN ca_year cy
          ON cy.instrument_id = ci.instrument_id
         AND cy.fiscal_year = ae.fiscal_year
        LEFT JOIN ca_month cm
          ON cm.instrument_id = ci.instrument_id
         AND cm.fiscal_year = ae.fiscal_year
         AND cm.fiscal_month = ae.fiscal_month
       GROUP BY 1, 2, 3
    )
    SELECT company_id, fiscal_year,
           MAX(implemented_cash) AS implemented_cash,
           STRING_AGG(DISTINCT dividend_currencies, ',') AS dividend_currencies,
           SUM(dividend_currency_unknown_count)::int AS dividend_currency_unknown_count,
           SUM(implemented_count)::int AS implemented_count,
           SUM(amount_missing_count)::int AS amount_missing_count,
           SUM(amount_unknown_count)::int AS amount_unknown_count,
           SUM(not_implemented_count)::int AS not_implemented_count,
           SUM(stale_plan_count)::int AS stale_plan_count,
           SUM(year_zero_count)::int AS year_zero_count,
           SUM(event_count)::int AS event_count,
           BOOL_OR(fiscal_year_settled) AS fiscal_year_settled,
           BOOL_OR(has_any_implemented) AS has_any_implemented,
           SUM(year_end_implemented_count)::int AS year_end_implemented_count
      FROM per_instrument
     GROUP BY 1, 2`;
  return { text, perShareBasis };
}

/** 按公司财年汇总的现金分红（A/H 同一发行人按经济事件去重），只认目标日当时可见的事实（SSV-04）。
 *  - 可见性：公告日严格早于目标日；公告日缺失但除息日已发生（除息必然在公告之后）视为可见；
 *  - 金额只统计目标日之前已除息且状态为"实施"的现金，后续状态变化不会回灌旧季度；
 *  - 完整性独立于行数（R3-03）：只有"财年末那笔分红已实施、已除息且总额已知"才构成该财年完整证据。
 *    只有预案（未实施）= 之后可能再实施一笔；只有中期记录 = 末期可能尚未采集；
 *    已实施但 total_cash_amount 为 NULL = 金额未知。这三种都保留 dividend=NULL、dividendKnown=false，
 *    绝不把"未知"折成 0 参与年度比较；行数只用于诊断，不用于判定。
 *  - 财年末按公司**实际年报期末**识别（R4-03）：港股/变更财年可能是 3/6 月结束，
 *    写死 12-31 会把整段年度分红判成"只有中期"，所以用同期 `period_type='annual'` 的
 *    `financial_reports.period_end` 作为该财年期末集合。
 *  - 明确零分红也算已知（R4-04）：官方"无股息"落成"实施 + 每股 0 + 无除息日"，
 *    这类年度零分红证据要与"金额未知"区分开，不能为了放行零值又回到"有记录即完整"。
 */
async function loadAnnualDividends({ companyIds, asOfDate, availableBefore, market }, tx, options = {}) {
  if (!companyIds.length) return new Map();
  const { text, perShareBasis } = buildAnnualDividendsSql(market, options.projection);
  const { rows } = await executorOf(tx)(text, [companyIds, asOfDate, availableBefore || null]);
  const map = new Map();
  rows.forEach(row => {
    const key = String(row.company_id);
    const list = map.get(key) || [];
    const implementedCount = Number(row.implemented_count || 0);
    const amountMissing = Number(row.amount_missing_count || 0);
    const amountUnknown = Number(row.amount_unknown_count || 0);
    const notImplemented = Number(row.not_implemented_count || 0);
    const yearZero = Number(row.year_zero_count || 0);
    const stalePlan = Number(row.stale_plan_count || 0);
    const eventCount = Number(row.event_count || 0);
    // 完整证据 = 财年末那笔已实施已除息 + 该年所有已实施记录金额都不缺；
    // 或者官方明确给出"该财年零股息"（实施 + 每股 0 + 无除息日）；
    // 或者该财年只有"预案/股东大会通过"、且财年期末已过 2 年以上仍从未实施——
    // 或者该财年**一笔分红记录都没有**：财报采到了就说明这家公司被采集过，
    // 缺记录就是该财年确实没有分红事件（2026-11-04 口径，按真实计 0）。
    const yearEndImplemented = Number(row.year_end_implemented_count || 0) > 0;
    // 金额未知优先：只要有"已实施但完全没有金额"的记录，该财年就是未知（R4-04）。
    const amountIncomplete = amountMissing > 0 || amountUnknown > 0;
    const knownFromImplemented = implementedCount > 0 && !amountIncomplete && yearEndImplemented;
    const knownFromZero = yearZero > 0 && !amountIncomplete;
    // 末期方案停摆 2 年以上仍未实施 → 视为该财年不会再有第二次分红，按已知处理；
    // 即使该财年已有中期实施也成立（2026-11-08 生产实测 002648 的 2022：中期 0.4 元已实施，
    // 年报方案停在「预案」三年，原先因 implementedCount>0 被判成 interim_only 永远待补）。
    // 末期那笔真正实施后 stalePlan 归零，会改走 knownFromImplemented，不会互相打架。
    const knownFromStalePlan = !amountIncomplete && stalePlan > 0 && !yearEndImplemented;
    const knownFromNoEvent = eventCount === 0 && row.fiscal_year_settled === true;
    // 有记录、但一条都没走到实施（只剩预案/股东大会通过）→ 2026-11-04 口径判零分红。
    // 与「金额缺失」区分：amountIncomplete 说明实施记录确实存在、只是金额没采到，那才是未知。
    // 只有预案/股东大会通过时判零分红有前提：该财年已经尘埃落定（期末早于目标日 1 年以上），
    // 或方案已停摆 2 年以上仍未实施。财年还没到期的预案仍按未知——它后面还可能真的实施一笔。
    const knownFromPlanOnly = implementedCount === 0 && !amountIncomplete && eventCount > 0
      && (row.fiscal_year_settled === true || stalePlan > 0);
    const known = knownFromImplemented || knownFromZero || knownFromStalePlan || knownFromNoEvent || knownFromPlanOnly;
    list.push({
      year: Number(row.fiscal_year),
      dividend: known ? Number(row.implemented_cash || 0) : null,
      eventCount: implementedCount + notImplemented,
      dividendKnown: known,
      dividendCurrencies: [...new Set(String(row.dividend_currencies || '').split(',').filter(Boolean))],
      dividendCurrencyUnknown: Number(row.dividend_currency_unknown_count || 0) > 0,
      // 留证：港股按每股现金、A 股按总额；同一公司内部同口径比较，不跨市场混用。
      amountBasis: perShareBasis ? 'per_share' : 'total_amount',
      dividendBasis: knownFromImplemented ? 'annual_implemented_amount'
        : knownFromZero ? (implementedCount > 0 ? 'interim_plus_verified_zero' : 'verified_zero_dividend')
          : knownFromStalePlan ? 'stale_plan_not_implemented'
            : knownFromNoEvent ? 'no_dividend_event_in_fiscal_year'
              : knownFromPlanOnly ? 'plan_not_implemented_zero'
                : amountIncomplete ? 'implemented_amount_missing'
                  : implementedCount > 0 ? 'interim_only' : 'plan_only',
    });
    map.set(key, list);
  });
  return map;
}

/** 一级行业（时点有效），按市场分类体系取。缺分类不塞"其他"。
 *  公司归属记录在**最深**行业节点上（申万三级 / 恒生三级），所以一级要沿 parent 链回溯；
 *  归属直接落在一级时本身即命中。 */
async function loadIndustries({ companyIds, market, asOfDate }, tx) {
  if (!companyIds.length) return new Map();
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    WITH RECURSIVE picked AS (
      SELECT DISTINCT ON (m.company_id, t.taxonomy_code)
             m.company_id, n.industry_node_id, n.parent_id, n.level, n.industry_code, n.industry_name,
             t.taxonomy_code, t.version, m.valid_from
        FROM core.company_industry_memberships m
        JOIN core.industry_nodes n ON n.industry_node_id = m.industry_node_id
        JOIN core.industry_taxonomies t ON t.taxonomy_id = n.taxonomy_id
       WHERE m.company_id = ANY($1::bigint[])
         AND t.taxonomy_code = ANY($2::text[])
         AND (m.valid_from IS NULL OR m.valid_from <= $3::date)
         AND (m.valid_to IS NULL OR m.valid_to >= $3::date)
       ORDER BY m.company_id, t.taxonomy_code, COALESCE(m.is_current, false) DESC, m.valid_from DESC NULLS LAST
    ), walk AS (
      SELECT company_id, industry_node_id, parent_id, level, industry_code, industry_name, taxonomy_code, version
        FROM picked
      UNION ALL
      SELECT w.company_id, parent.industry_node_id, parent.parent_id, parent.level,
             parent.industry_code, parent.industry_name, w.taxonomy_code, w.version
        FROM walk w
        JOIN core.industry_nodes parent ON parent.industry_node_id = w.parent_id
    )
    SELECT DISTINCT ON (company_id)
           company_id, industry_code, industry_name, taxonomy_code, version
      FROM walk
     WHERE level = 1
     ORDER BY company_id, array_position($2::text[], taxonomy_code)`,
  [companyIds, config.industryTaxonomies, asOfDate]);
  return new Map(rows.map(row => [String(row.company_id), {
    code: row.industry_code,
    name: row.industry_name,
    system: row.taxonomy_code,
    version: row.version || null,
  }]));
}

/** 报告期末当日已存在的历史汇率（逐币种逐日期批量取），无当日报价取此前最近有效日并记录实际日期。 */
async function loadFxRatesForPairs({ pairs }, tx) {
  const list = (pairs || []).filter(pair => pair && pair.currency && pair.currency !== 'CNY' && pair.date);
  if (!list.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    WITH need(base_currency, need_date) AS (
      SELECT * FROM unnest($1::text[], $2::date[])
    )
    SELECT DISTINCT ON (n.base_currency, n.need_date)
           n.base_currency, n.need_date::text AS need_date, f.rate, f.rate_date::text AS rate_date
      FROM need n
      JOIN market.fx_rates f
        ON f.base_currency = n.base_currency AND f.quote_currency = 'CNY' AND f.rate_date <= n.need_date
     ORDER BY n.base_currency, n.need_date, f.rate_date DESC`,
  [list.map(pair => String(pair.currency).toUpperCase()), list.map(pair => pair.date)]);
  return new Map(rows.map(row => [`${row.base_currency}|${row.need_date}`, {
    rate: Number(row.rate), date: row.rate_date,
  }]));
}

async function loadGrahamBalanceFacts({ companyIds, asOfDate, availableBefore, market }, tx) {
  if (!companyIds || !companyIds.length) return new Map();
  const exec = executorOf(tx);
  const mkt = String(market || 'CN').toUpperCase();
  const wideTable = mkt === 'HK' ? 'fundamental.statement_balance_hkfrs' : 'fundamental.statement_balance_cas';
  const lateralMarketPredicate = marketFinancialCandidatePredicate('fr', mkt, 'balance');
  const marketUnverified = marketFinancialUnverifiedForMarket('r', mkt, 'balance', 'raw_r');
  const tushareCaExpr = mkt === 'CN' ? `NULLIF(raw_r.raw_payload->>'total_cur_assets', '')::numeric` : 'NULL::numeric';
  const tushareClExpr = mkt === 'CN' ? `NULLIF(raw_r.raw_payload->>'total_cur_liab', '')::numeric` : 'NULL::numeric';
  // 币种口径与 stockStatementsRepository 一致：宽表 → facts → 原件声明，A 股再兜底 CNY。
  // financial_reports 没有 currency_code 列，宽表也没有 statement_coverage 列，两处都不能直接取。
  const grahamCurrencyExpr = `COALESCE(NULLIF(upper(trim(wide.currency_code)),''),
      NULLIF(upper(trim(f_ca.currency_code)),''),
      NULLIF(upper(trim(f_cl.currency_code)),''),
      NULLIF(${payloadCurrencySql('r', 'raw_r')},''),
      ${mkt === 'CN' ? `'CNY'` : 'NULL'})`;
  // 金融企业判定：理杏仁口径的 fs_table_type 在库中不存在（实测 0 条），
  // Tushare 报告只带 comp_type，用它回落，否则银行/保险/证券没有流动科目结构，
  // 会被误判成「缺数据 PENDING」并阻塞整批发布。
  // comp_type 编码经真实数据核验：2=银行(平安银行)、4=证券(信达/东兴证券)、1=一般商业(五粮液)。
  const grahamFsTypeExpr = `COALESCE(
      ${payloadFsTableTypeSql('r', 'raw_r')},
      CASE trim(COALESCE(r.comp_type,'')) WHEN '2' THEN 'bank' WHEN '3' THEN 'insurance' WHEN '4' THEN 'security' ELSE NULL END)`;
  // 避免在 LATERAL 投影里无条件携带 3.0 GB 的 raw_payload TOAST：
  // 金融企业本身无流动科目结构直接判 NOT_APPLICABLE，绝不再触发回表读 TOAST（#250 性能优化）。
  const isKnownFinancialExpr = `(trim(COALESCE(r.comp_type,'')) IN ('2','3','4') OR lower(COALESCE(r.payload_fs_table_type,'')) IN ('bank','insurance','security','other_financial'))`;
  const rawPayloadJoinGuard = mkt === 'CN'
    ? `(NOT r.payload_meta_synced OR (NOT ${isKnownFinancialExpr} AND ((wide.bs_tca IS NULL AND f_ca.numeric_value IS NULL) OR (wide.bs_tcl IS NULL AND f_cl.numeric_value IS NULL))))`
    : `(NOT r.payload_meta_synced)`;

  const { rows } = await exec(`
    SELECT r.company_id,
           r.report_id,
           r.period_end::text AS period_end,
           r.announced_at::text AS announced_at,
           ${grahamCurrencyExpr} AS currency_code,
           ${grahamFsTypeExpr} AS fs_table_type,
           CASE WHEN ${marketUnverified} THEN NULL
                ELSE COALESCE(wide.bs_tca, f_ca.numeric_value, ${tushareCaExpr}) END AS current_assets,
           CASE WHEN ${marketUnverified} THEN NULL
                ELSE COALESCE(wide.bs_tcl, f_cl.numeric_value, ${tushareClExpr}) END AS current_liabilities,
           CASE WHEN ${marketUnverified} THEN NULL
                ELSE wide.bs_tl END AS total_liabilities,
           ((${unverifiedFinancialCurrencySql(grahamCurrencyExpr, 'r', 'raw_r')}) OR ${marketUnverified}) AS currency_unverified
      FROM (SELECT DISTINCT company_id FROM unnest($1::bigint[]) AS cid(company_id)) c
      CROSS JOIN LATERAL (
        SELECT fr.company_id, fr.report_id, fr.period_end, fr.announced_at, fr.source_id, fr.comp_type,
               fr.payload_meta_synced, fr.payload_ts_code, fr.payload_market, fr.payload_currency,
               fr.payload_value_basis, fr.payload_fs_table_type
          FROM fundamental.financial_reports fr
         WHERE fr.company_id = c.company_id
           AND fr.report_kind = 'balance'
           AND fr.statement_scope = 'consolidated'
           AND (fr.report_type = '1' OR fr.report_type IS NULL)
           AND ${lateralMarketPredicate}
           AND fr.announced_at IS NOT NULL
           AND fr.announced_at < $2::date
           AND ($3::timestamptz IS NULL OR fr.available_at IS NULL OR fr.available_at < $3::timestamptz)
         ORDER BY fr.period_end DESC, fr.announced_at DESC, fr.report_id DESC
         LIMIT 1
      ) r
      LEFT JOIN ${wideTable} wide ON wide.report_id = r.report_id
      LEFT JOIN fundamental.financial_facts f_ca ON f_ca.report_id = r.report_id AND f_ca.metric_code = 'total_current_assets'
      LEFT JOIN fundamental.financial_facts f_cl ON f_cl.report_id = r.report_id AND f_cl.metric_code = 'total_current_liabilities'
      LEFT JOIN fundamental.financial_reports raw_r ON raw_r.report_id = r.report_id AND ${rawPayloadJoinGuard}
  `, [companyIds, asOfDate, availableBefore || null]);

  return new Map(rows.map(row => [String(row.company_id), {
    reportId: row.report_id,
    periodEnd: row.period_end,
    announcedAt: row.announced_at,
    currency: row.currency_code || null,
    currencyUnverified: row.currency_unverified === true,
    fsTableType: row.fs_table_type || null,
    currentAssets: row.current_assets === null || row.current_assets === undefined ? null : String(row.current_assets),
    totalLiabilities: row.total_liabilities === null || row.total_liabilities === undefined ? null : String(row.total_liabilities),
    currentLiabilities: row.current_liabilities === null || row.current_liabilities === undefined ? null : String(row.current_liabilities),
  }]));
}

async function loadFxRatesToCurrency({ pairs, targetCurrency = 'CNY' }, tx) {
  const target = String(targetCurrency || 'CNY').toUpperCase();
  const list = (pairs || []).filter(pair => pair && pair.currency && String(pair.currency).toUpperCase() !== target && pair.date);
  if (!list.length) return new Map();
  const exec = executorOf(tx);
  const currencies = Array.from(new Set(list.map(p => String(p.currency).toUpperCase())));
  if (target !== 'CNY' && !currencies.includes(target)) currencies.push(target);
  const dates = Array.from(new Set(list.map(p => p.date)));

  const { rows } = await exec(`
    WITH need(base_currency, need_date) AS (
      SELECT DISTINCT u.c, u.d FROM unnest($1::text[], $2::date[]) AS u(c, d)
    )
    SELECT DISTINCT ON (n.base_currency, n.need_date)
           n.base_currency, n.need_date::text AS need_date, f.rate, f.rate_date::text AS rate_date
      FROM need n
      JOIN market.fx_rates f
        ON f.base_currency = n.base_currency AND f.quote_currency = 'CNY' AND f.rate_date <= n.need_date
     ORDER BY n.base_currency, n.need_date, f.rate_date DESC
  `, [
    list.flatMap(p => target === 'CNY' ? [String(p.currency).toUpperCase()] : [String(p.currency).toUpperCase(), target]),
    list.flatMap(p => target === 'CNY' ? [p.date] : [p.date, p.date]),
  ]);

  const toCny = new Map();
  for (const r of rows) {
    toCny.set(`${r.base_currency}|${r.need_date}`, { rate: Number(r.rate), date: r.rate_date });
  }
  const result = new Map();
  for (const p of list) {
    const base = String(p.currency).toUpperCase();
    const date = p.date;
    if (target === 'CNY') {
      const hit = toCny.get(`${base}|${date}`);
      if (hit && hit.rate > 0) result.set(`${base}|${date}`, hit);
    } else {
      const baseCny = base === 'CNY' ? { rate: 1, date } : toCny.get(`${base}|${date}`);
      const targetCny = toCny.get(`${target}|${date}`);
      if (baseCny && baseCny.rate > 0 && targetCny && targetCny.rate > 0) {
        result.set(`${base}|${date}`, {
          rate: Number((baseCny.rate / targetCny.rate).toFixed(8)),
          date: baseCny.date <= targetCny.date ? baseCny.date : targetCny.date,
        });
      }
    }
  }
  return result;
}

/** 市场估值代理：市值加权（mcw）口径，目标日精确取值。 */
async function loadMarketValuation({ market, asOfDate }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT index_code, valuation_method, trade_date::text AS trade_date, pb, pe_ttm, source_code
      FROM market.index_valuation_history
     WHERE index_code = ANY($1::text[])
       AND valuation_method = 'market_cap_weighted'
       AND trade_date = $2::date
     ORDER BY CASE WHEN source_code LIKE 'lixinger%' THEN 0 ELSE 1 END, index_code
     LIMIT 1`, [config.indexCodes, asOfDate]);
  const row = rows[0] || null;
  return {
    benchmarkCode: config.benchmarkCode,
    valuationMethod: 'market_cap_weighted',
    tradeDate: row ? row.trade_date : null,
    pb: row && row.pb !== null ? Number(row.pb) : null,
    pe: row && row.pe_ttm !== null ? Number(row.pe_ttm) : null,
    sourceCode: row ? row.source_code : null,
  };
}

/** 页面用：指数最近一条可用估值（只读库，不外采）。 */
async function loadLatestMarketValuation({ market }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT index_code, trade_date::text AS trade_date, pb, pe_ttm, source_code
      FROM market.index_valuation_history
     WHERE index_code = ANY($1::text[])
       AND valuation_method = 'market_cap_weighted'
     ORDER BY trade_date DESC, CASE WHEN source_code LIKE 'lixinger%' THEN 0 ELSE 1 END
     LIMIT 1`, [config.indexCodes]);
  const row = rows[0] || null;
  return {
    benchmarkCode: config.benchmarkCode,
    valuationMethod: 'market_cap_weighted',
    tradeDate: row ? row.trade_date : null,
    pb: row && row.pb !== null ? Number(row.pb) : null,
    pe: row && row.pe_ttm !== null ? Number(row.pe_ttm) : null,
    sourceCode: row ? row.source_code : null,
  };
}

/** 目标日所在市场交易日历区间（只取开市日），用于季度末与下一交易日推导。 */
async function loadCalendar({ market, fromDate, toDate }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT trade_date::text AS trade_date
      FROM market.trade_calendar
     WHERE exchange = ANY($1::text[]) AND trade_date >= $2::date AND trade_date <= $3::date
       AND COALESCE(is_open, true) = true
     ORDER BY trade_date`, [config.calendarExchanges, fromDate, toDate]);
  return rows.map(row => row.trade_date);
}

/**
 * 逐日日历证据（方案 27.5 第 1 条 / 27.6）：返回区间内**全部**日历行（含休市），
 * 由上层区分「整周期休市」与「日历缺档」。loadCalendar 的原语义（只返回开市日）
 * 被 V1 季度与回测复用，不能就地改返回结构。
 */
async function loadCalendarEvidence({ market, fromDate, toDate }, tx) {
  const config = marketConfig(market);
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT trade_date::text AS trade_date, COALESCE(is_open, true) AS is_open
      FROM market.trade_calendar
     WHERE exchange = ANY($1::text[]) AND trade_date >= $2::date AND trade_date <= $3::date
     ORDER BY trade_date`, [config.calendarExchanges, fromDate, toDate]);
  return rows.map(row => ({ trade_date: row.trade_date, is_open: row.is_open !== false }));
}

/** 交易日未复权开盘价，用于回测执行价。 */
async function loadOpenPrices({ instrumentIds, dates }, tx) {
  if (!instrumentIds.length || !dates.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT instrument_id, trade_date::text AS trade_date, open
      FROM market.daily_bars
     WHERE instrument_id = ANY($1::bigint[]) AND trade_date = ANY($2::date[])`, [instrumentIds, dates]);
  const map = new Map();
  rows.forEach(row => map.set(`${row.instrument_id}|${row.trade_date}`, row.open === null ? null : Number(row.open)));
  return map;
}

/** 期末估值用收盘价（F10）：调仓按开盘价成交，但区间末净值必须按当日收盘估值，
 *  否则请求到 9-30 的回测会把最后净值停在 7-01。 */
async function loadClosePrices({ instrumentIds, dates }, tx) {
  if (!instrumentIds.length || !dates.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT instrument_id, trade_date::text AS trade_date, close
      FROM market.daily_bars
     WHERE instrument_id = ANY($1::bigint[]) AND trade_date = ANY($2::date[])`, [instrumentIds, dates]);
  const map = new Map();
  rows.forEach(row => map.set(`${row.instrument_id}|${row.trade_date}`, row.close === null ? null : Number(row.close)));
  return map;
}

async function loadBenchmarkCloses({ indexCode, fromDate, toDate }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT trade_date::text AS trade_date, close
      FROM market.index_valuation_history
     WHERE index_code = $1 AND trade_date >= $2::date AND trade_date <= $3::date
     ORDER BY trade_date`, [indexCode, fromDate, toDate]);
  return new Map(rows.map(row => [row.trade_date, row.close === null ? null : Number(row.close)]));
}

/** 持有期内的现金分红（每股税前 × 除息日），用于回测现金收益，避免重复加股息。 */
async function loadDividendCash({ instrumentIds, fromDate, toDate }, tx) {
  if (!instrumentIds.length) return new Map();
  const exec = executorOf(tx);
  // 同一经济事件被两个来源同时落库时不能双计（F10）；同一证券同一天也可能有两笔分属不同财年的
  // 分红（2026-11-08 生产实测 601966：2024 年报 0.014 元与 2025 一季报 0.070 元同为 2025-07-10 除息）。
  // 因此先去「财年 + 除息日」这一层（同财年不论金额都合并），再只合并跨财年且金额完全相同的重复打标。
  const { rows } = await exec(`
    SELECT instrument_id, SUM(cash_per_share_pre_tax) AS per_share
      FROM (
        SELECT DISTINCT ON (d.instrument_id, d.ex_date, d.amount_key)
               d.instrument_id, d.ex_date, d.cash_per_share_pre_tax
          FROM (
            SELECT DISTINCT ON (ca.instrument_id, ca.ex_date, ca.fiscal_period_end)
                   ca.instrument_id, ca.ex_date, ca.fiscal_period_end, ca.cash_per_share_pre_tax,
                   COALESCE(ca.total_cash_amount::text, ca.cash_per_share_pre_tax::text, '0') AS amount_key
              FROM fundamental.corporate_actions ca
             WHERE ca.instrument_id = ANY($1::bigint[])
               AND ca.action_type = 'dividend'
               AND ca.status = '实施'
               AND ca.ex_date IS NOT NULL
               AND ca.ex_date > $2::date AND ca.ex_date <= $3::date
               AND ca.cash_per_share_pre_tax > 0
             ORDER BY ca.instrument_id, ca.ex_date, ca.fiscal_period_end, ca.source_id DESC
          ) d
         ORDER BY d.instrument_id, d.ex_date, d.amount_key, d.fiscal_period_end ASC
      ) e
     GROUP BY 1`, [instrumentIds, fromDate, toDate]);
  return new Map(rows.map(row => [String(row.instrument_id), Number(row.per_share)]));
}

/**
 * 逐日分红事件（除息日 → 每股税前现金）：逐日 NAV 回测必须把分红记在真实除息日，
 * 不能在期末一次性累加，否则区间内现金曲线与再投资路径都不对。
 * 与 loadDividendCash 同一去重口径：先去「财年 + 除息日」，再只合并跨财年金额相同的重复打标；
 * 同一天的两笔不同财年分红（金额不同）各记一次，否则逐日现金曲线会少一笔。
 */
async function loadDividendEvents({ instrumentIds, fromDate, toDate }, tx) {
  if (!instrumentIds.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT DISTINCT ON (e.instrument_id, e.ex_date, e.amount_key)
           e.instrument_id, e.ex_date::text AS ex_date, e.cash_per_share_pre_tax AS per_share
      FROM (
        SELECT DISTINCT ON (ca.instrument_id, ca.ex_date, ca.fiscal_period_end)
               ca.instrument_id, ca.ex_date, ca.fiscal_period_end, ca.cash_per_share_pre_tax,
               COALESCE(ca.total_cash_amount::text, ca.cash_per_share_pre_tax::text, '0') AS amount_key
          FROM fundamental.corporate_actions ca
         WHERE ca.instrument_id = ANY($1::bigint[])
           AND ca.action_type = 'dividend'
           AND ca.status = '实施'
           AND ca.ex_date IS NOT NULL
           AND ca.ex_date > $2::date AND ca.ex_date <= $3::date
           AND ca.cash_per_share_pre_tax > 0
         ORDER BY ca.instrument_id, ca.ex_date, ca.fiscal_period_end, ca.source_id DESC
      ) e
     ORDER BY e.instrument_id, e.ex_date, e.amount_key, e.fiscal_period_end ASC`,
  [instrumentIds, fromDate, toDate]);
  const byDate = new Map();
  rows.forEach(row => {
    if (!byDate.has(row.ex_date)) byDate.set(row.ex_date, []);
    byDate.get(row.ex_date).push({ instrumentId: Number(row.instrument_id), perShare: Number(row.per_share) });
  });
  return byDate;
}

/**
 * 日线窗口（开/高/低/收/量/额）：撮合约束（停牌、涨跌停、容量）与逐日估值共用一次批量读取。
 * 调用方把起始日提前若干天，才能拿到第一个信号日的前收盘价。
 */
async function loadBarWindow({ instrumentIds, fromDate, toDate }, tx) {
  if (!instrumentIds.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT instrument_id, trade_date::text AS trade_date, open, high, low, close, volume, amount
      FROM market.daily_bars
     WHERE instrument_id = ANY($1::bigint[]) AND trade_date >= $2::date AND trade_date <= $3::date
     ORDER BY instrument_id, trade_date`, [instrumentIds, fromDate, toDate]);
  const map = new Map();
  rows.forEach(row => {
    const key = String(row.instrument_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      tradeDate: row.trade_date,
      open: row.open === null ? null : Number(row.open),
      high: row.high === null ? null : Number(row.high),
      low: row.low === null ? null : Number(row.low),
      close: row.close === null ? null : Number(row.close),
      volume: row.volume === null ? null : Number(row.volume),
      amount: row.amount === null ? null : Number(row.amount),
    });
  });
  return map;
}


module.exports = {
  ...predicates,
  ...runPublishRepo,
  ...runQueryRepo,
  ...hkSyncRepo,
  ...settingsRepository,
  ...backtestRepository,
  MARKET_CONFIG,
  SAFE_FINANCIAL_FACT_SQL,
  loadUniverse,
  loadPbWindow,
  loadPbMissingDaysForCodes,
  loadEquityFacts,
  loadAnnualProfits,
  loadDividendWindow,
  loadMemberFundamentals,
  loadAnnualDividends,
  loadIndustries,
  loadFxRatesForPairs,
  loadFxRatesToCurrency,
  loadGrahamBalanceFacts,
  loadMarketValuation,
  loadLatestMarketValuation,
  loadCalendar,
  loadCalendarEvidence,
  findUniverseArtifact,
  insertUniverseArtifact,
  loadUniverseRoster,
  loadSelectionInputVersions,
  lockSelectionInputVersions,
  loadSelectionInputDateVersions,
  loadCnDailyCoverage,
  loadTtmInputs,
  loadOpenPrices,
  loadClosePrices,
  loadBenchmarkCloses,
  loadDividendCash,
  loadDividendEvents,
  loadBarWindow,
  buildAnnualDividendsSql,
  ANNUAL_DIVIDEND_ACTION_COLUMNS,
};

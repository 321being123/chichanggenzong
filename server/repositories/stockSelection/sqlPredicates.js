'use strict';

// 选股仓储共享 SQL 谓词、市场配置与执行器适配（2026-12-28 Item 11 拆分自 stockSelectionRepository.js）
const { pool } = require('../../db/connection');
const reportMetrics = require('../../dataAccess/lixingerReportMetrics');
const {
  fiscalYearEndAnchors, inferFinancialPeriodType, resolveFinancialPeriodType,
} = require('../../domain/financialReportPeriod');
const { reportPeriodTypeExpression } = require('../reportPeriodSql');

// 存量报告期类型可能有 unknown（反馈 #102）。先用官方标签归一，再用同公司已确认年报的
// 财年锚点识别半年报/季报；仍不能确定的保持 unknown，由调用方过滤，绝不按自然月份猜。
function applyEffectivePeriodTypes(rows) {
  const byCompany = new Map();
  for (const row of rows || []) {
    row.effective_period_type = resolveFinancialPeriodType({
      periodType: row.period_type,
      periodEnd: row.period_end,
      reportPeriodLabel: row.report_period_label,
      rawPayload: { reportType: row.report_type, report_type_label: row.report_type_label },
    });
    const key = String(row.company_id);
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push(row);
  }
  for (const list of byCompany.values()) {
    const anchors = fiscalYearEndAnchors(list.map(row => ({
      periodEnd: row.period_end,
      periodType: row.effective_period_type,
    })));
    if (!anchors.length) continue;
    for (const row of list) {
      if (row.effective_period_type !== 'unknown') continue;
      const inferred = inferFinancialPeriodType(row.period_end, anchors);
      if (inferred) row.effective_period_type = inferred;
    }
  }
  return rows;
}

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

const MARKET_CONFIG = Object.freeze({
  CN: {
    market: 'CN',
    exchanges: ['SSE', 'SZSE', 'BSE', 'SH', 'SZ', 'BJ'],
    calendarExchanges: ['SSE'],
    indexCodes: ['000985', 'CSIALL'],
    benchmarkCode: 'CSIALL',
    industryTaxonomies: ['SW2021'],
    industrySystem: 'SW2021',
    currency: 'CNY',
  },
  HK: {
    market: 'HK',
    exchanges: ['HKEX'],
    calendarExchanges: ['HKEX'],
    indexCodes: ['HSI'],
    benchmarkCode: 'HSI',
    industryTaxonomies: ['HSICS', 'HSI', 'SW2021'],
    industrySystem: 'HSICS',
    currency: 'HKD',
  },
});

// 风险名称：目标日已知的 ST/*ST、退市整理与明确退市风险。停牌另由停牌表判定。
const RISK_NAME_SQL = `(i.name ~ '(^|\\s|\\*)ST' OR i.name LIKE '%退市%' OR i.name LIKE '%退' OR i.name ~* '(delist|suspended)')`;

// 216 迁移：优先读取 financial_reports 上的物化标量元数据列，避免逐行解压 3.0 GB raw_payload TOAST；
// 历史未回填行（payload_meta_synced=false）自动回退原 JSONB 表达式，保证部署窗口内语义 100% 一致。
function payloadTsCodeSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN COALESCE(${alias}.payload_ts_code, '') ELSE upper(COALESCE(${rawAlias}.raw_payload->>'ts_code','')) END)`;
}

function payloadMarketSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN COALESCE(${alias}.payload_market, '') ELSE upper(COALESCE(${rawAlias}.raw_payload->'__statement_coverage'->>'market','')) END)`;
}

function payloadCurrencySql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN COALESCE(${alias}.payload_currency, '') ELSE upper(COALESCE(trim(${rawAlias}.raw_payload->>'currency'),'')) END)`;
}

function payloadValueBasisSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN COALESCE(${alias}.payload_value_basis, '') ELSE COALESCE(${rawAlias}.raw_payload->'__statement_coverage'->>'value_basis','') END)`;
}

function payloadReportPeriodLabelSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN ${alias}.payload_report_period_label ELSE ${rawAlias}.raw_payload->>'report_period_label' END)`;
}

function payloadReportTypeSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN ${alias}.payload_report_type ELSE ${rawAlias}.raw_payload->>'reportType' END)`;
}

function payloadReportTypeLabelSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN ${alias}.payload_report_type_label ELSE ${rawAlias}.raw_payload->>'report_type_label' END)`;
}

function payloadFsTableTypeSql(alias = 'r', rawAlias = alias) {
  return `(CASE WHEN ${alias}.payload_meta_synced THEN ${alias}.payload_fs_table_type ELSE COALESCE(NULLIF(lower(trim(${rawAlias}.raw_payload->'__statement_coverage'->>'fs_table_type')),''), NULLIF(lower(trim(${rawAlias}.raw_payload->>'fs_table_type')),'')) END)`;
}

// 港股旧 .t 非原币。报告身份不明但发行人关联港股时宁可屏蔽，不能猜成 A 股；
// 有明确 A 股代码且未标记港股来源的报告保持原口径，A/H 公司身份不能自行证明来源。
// 币种表达式必须由调用方注入：多数查询里有 `financial_facts f`，格雷厄姆取数没有 `f`
// （只有 f_ca/f_cl，且币种以宽表为准）。2026-11-22 隔离 PG 实测：此处写死 `f.currency_code`
// 会让没有 `f` 别名的查询直接报 42703「缺少表 f 的 FROM 子句项」，整套选股无法取数。
function unverifiedFinancialCurrencySql(currencyExpr = 'f.currency_code', alias = 'r', rawAlias = alias) {
  const tsCode = payloadTsCodeSql(alias, rawAlias);
  const market = payloadMarketSql(alias, rawAlias);
  const currency = payloadCurrencySql(alias, rawAlias);
  const valueBasis = payloadValueBasisSql(alias, rawAlias);
  return `(${tsCode} LIKE '%.HK'
    OR ${market} = 'HK'
    OR (${tsCode} !~ '^[0-9]{6}\\.(SH|SZ|BJ)$'
        AND EXISTS (SELECT 1 FROM core.company_instruments currency_ci
          JOIN core.instruments currency_i ON currency_i.instrument_id=currency_ci.instrument_id
          WHERE currency_ci.company_id=${alias}.company_id AND currency_i.market='HK')))
  AND (${currency} !~ '^[A-Z]{3}$'
       OR upper(COALESCE(trim(${currencyExpr}),'')) <> ${currency}
       OR (${currency} <> 'HKD'
           AND ${valueBasis} <> 'source_original_t_o'))
  AND ${alias}.source_id = (SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official')`;
}
const UNVERIFIED_FINANCIAL_CURRENCY_SQL = unverifiedFinancialCurrencySql();
const SAFE_FINANCIAL_FACT_SQL = `CASE WHEN ${UNVERIFIED_FINANCIAL_CURRENCY_SQL} THEN NULL ELSE f.numeric_value END`;

// A/H 同一公司可能各有一份同期期报。原始报告有明确代码/覆盖标记时必须与目标市场一致；
// 身份不明的报告只有对应市场专用宽表能证明归属，否则保留为候选但把事实置空，不能回退到旧报告。
function reportMarketParts(report, market, wideTable, rawAlias = report) {
  const code = payloadTsCodeSql(report, rawAlias);
  const sourceMarket = payloadMarketSql(report, rawAlias);
  const target = String(market || '').toUpperCase();
  const oppositeCode = target === 'HK' ? `${code} ~ '^[0-9]{6}[.](SH|SZ|BJ)$'` : `${code} LIKE '%.HK'`;
  const targetCode = target === 'HK' ? `${code} LIKE '%.HK'` : `${code} ~ '^[0-9]{6}[.](SH|SZ|BJ)$'`;
  const explicit = `((${targetCode} OR ${sourceMarket}='${target}') AND NOT (${oppositeCode}))`;
  const unknown = `(${code} NOT LIKE '%.HK' AND ${code} !~ '^[0-9]{6}[.](SH|SZ|BJ)$'
    AND ${sourceMarket} NOT IN ('CN','HK'))`;
  const wideExists = `EXISTS (SELECT 1 FROM ${wideTable} market_wide WHERE market_wide.report_id=${report}.report_id)`;
  return {
    candidate: `(${explicit} OR ${unknown})`,
    matched: `(${explicit} OR (${unknown} AND ${wideExists}))`,
    unverified: `(${unknown} AND NOT ${wideExists})`,
  };
}

function marketFinancialPredicate(report, statement, marketExpression = null) {
  const clauses = ['CN', 'HK'].map(market => {
    const parts = reportMarketParts(report, market, reportMetrics.tableNameOf(market, statement));
    const prefix = marketExpression ? `(${marketExpression}='${market}' AND ` : '';
    return `${prefix}${parts.candidate}${marketExpression ? ')' : ''}`;
  });
  return `(${clauses.join(' OR ')})`;
}

function marketFinancialUnverifiedPredicate(report, statement, marketExpression = null) {
  const clauses = ['CN', 'HK'].map(market => {
    const parts = reportMarketParts(report, market, reportMetrics.tableNameOf(market, statement));
    const prefix = marketExpression ? `(${marketExpression}='${market}' AND ` : '';
    return `${prefix}${parts.unverified}${marketExpression ? ')' : ''}`;
  });
  return `(${clauses.join(' OR ')})`;
}

function marketFinancialMatchPredicate(report, market, statement) {
  return reportMarketParts(report, market, reportMetrics.tableNameOf(market, statement)).matched;
}

function marketFinancialCandidatePredicate(report, market, statement) {
  return reportMarketParts(report, market, reportMetrics.tableNameOf(market, statement)).candidate;
}

function marketFinancialUnverifiedForMarket(report, market, statement, rawAlias = report) {
  return reportMarketParts(report, market, reportMetrics.tableNameOf(market, statement), rawAlias).unverified;
}

function marketConfig(market) {
  const config = MARKET_CONFIG[String(market || '').toUpperCase()];
  if (!config) {
    const error = new Error('市场参数不合法');
    error.status = 400;
    throw error;
  }
  return config;
}

/**
 * 目标日股票池 + 当日估值/收盘价/停牌/公司关联，单次批量取数。
 * `codes` 只给续批定点复核使用：传入时把 WHERE 收窄到这批代码，
 * 供 stockSelectionService.auditInputsForCodes 做"本批对象规则重算"，
 * 不改变全市场调用的默认语义（不传即全市场）。
 */
// #245：港股主档名可能是英文（如 Tushare hk_basic 返回的 BRILLIANCE CHI / HTSC / VITASOY INT'L）；
// 腾讯行情缓存里已有官方中文简称，仅对名称不含汉字的港股回退到含汉字的中文简称，中文名与 A 股不变。
const HK_INSTRUMENT_NAME_FALLBACK = `
      LEFT JOIN LATERAL (
        SELECT q.name FROM market_quote_cache q
         WHERE i.market = 'HK' AND i.canonical_code LIKE '%.HK' AND q.source = 'tencent'
           AND q.symbol = 'hk' || substring(i.canonical_code from 1 for 5)
           AND q.name ~ '[一-龥]'
         ORDER BY q.fetched_at DESC LIMIT 1
      ) q_zh ON true`;

const HK_INSTRUMENT_NAME_EXPR = `CASE WHEN i.name ~ '[一-龥]' THEN i.name
           ELSE COALESCE(NULLIF(q_zh.name, ''), i.name) END AS name`;


module.exports = {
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
};

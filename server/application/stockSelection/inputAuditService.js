'use strict';

// 选股输入缺口审计、退市过滤与行业列表服务（2026-12-28 Item 11 拆分自 stockSelectionService.js）
const RULES = require('../../domain/stockSelectionRules');
const RULES_V2 = require('../../domain/stockSelectionRulesV2');
const repo = require('../../repositories/stockSelectionRepository');
const { normalizeMarket, normalizeStrategyCode, buildAnnualYears } = require('../../domain/stockSelectionFacts');

function createInputAuditService({ computeSelection }) {
/**
 * 已退市证券不再进选股输入缺口队列：旧主档 delist_date 常为空、status 仍写 listed，
 * 但交易所简称会改成「XX退」「退市XX」「摘牌XX」，这是本地可核验的退市事实。
 * 退市后上游不会再给行业/财报/行情，继续排队只会永远补不到、把补数槽锁死。
 * 只认名称里的明确退市标记；正常证券不受影响，港股名称没有这类标记也不受影响。
 */
function isDelistedSecurityName(name) {
  const text = String(name || '').replace(/\s+/g, '');
  return /(退市|摘牌)/.test(text) || /退$/.test(text);
}

/**
 * 缺口的采集计划（INC-0054 第一阶段第 2 条）：把「缺证券」细化到报告期、财报种类和必需字段。
 *
 * 原来队列只知道"这只股票缺财报"，补采一律按 12 年 × 四类全量重拉，真正的缺口
 * （例如只缺某一年资产负债表）被整批历史数据淹没。这里从规则原因和年度异常里
 * 推出本次真正需要的种类与报告期；推不出来时不缩小范围（保持原来的保守行为）。
 */
const REPORT_KIND_BY_REASON = Object.freeze({
  // 净资产类缺口只需要资产负债表（R05）。
  equity_unavailable: ['balance'],
  equity_not_evaluable_no_report: ['balance'],
  equity_currency_unknown: ['balance'],
  source_currency_unverified: ['balance'],
  fx_unavailable_not_evaluable: ['balance'],
  // 利润口径未知要补利润表与指标表。
  profit_status_unknown: ['income', 'indicator'],
});

// 财报域的原因前缀：R05（净资产）、RANK:profit_status_unknown（利润口径）、年度异常。
// 其余原因属于行业/估值/未分类，不参与「补哪几张表」的判断。
const FINANCIAL_REASON_PATTERN = /^(R05:|RANK:profit_status_unknown$|annual_anomaly:)/;

function collectionPlanOf({ domains = [], reasons = [], rules = null, anomaly = null } = {}) {
  const plan = {};
  if (!domains.includes('financial_reports')) return plan;
  const kinds = new Set();
  const periods = new Set();
  // 混合原因（例如同时有 R05 净资产缺口和未映射的年度异常）不能只按能识别的那一条收窄：
  // 把 report_kinds 误收成 ['balance'] 会让其余三表永远补不到。只要存在一个无法映射到具体
  // 报表的财报原因，就返回空数组，交给补采端保守回退四类全量。
  let unmapped = false;
  reasons.forEach(reason => {
    // reasons 是跨 domain 的扁平清单（还可能含行业/估值原因），只有财报域的原因参与收窄。
    if (!FINANCIAL_REASON_PATTERN.test(String(reason))) return;
    const plain = String(reason).replace(/^R\d+:/, '').replace(/^RANK:/, '').replace(/^annual_anomaly:/, '');
    const mapped = REPORT_KIND_BY_REASON[plain];
    if (mapped) mapped.forEach(kind => kinds.add(kind));
    else unmapped = true;
  });
  (anomaly && Array.isArray(anomaly.missingYears) ? anomaly.missingYears : [])
    .forEach(year => { if (/^\d{4}$/.test(String(year))) periods.add(String(year)); });
  const r05 = rules && rules.R05;
  const requiredFields = [];
  if (r05 && /^equity_|^source_currency|^fx_unavailable/.test(String(r05.reason || ''))) {
    requiredFields.push('total_hldr_eqy_exc_min_int');
  }
  plan.report_kinds = unmapped ? [] : Array.from(kinds);
  plan.report_periods = Array.from(periods).sort();
  plan.required_fields = requiredFields;
  return plan;
}

/**
 * B2-1：该标的是否已被 A 类确定性证据淘汰（任何可靠 FAIL 或白名单内客观不适用）。
 * V1/V2 由领域层给出 deterministicElimination；格雷厄姆单规则路径没有该字段，
 * 按其自身 G01 合同独立判断（FAIL / NOT_APPLICABLE 均属确定性不入选），不套用四项规则白名单。
 */
function isDeterministicallyEliminated(item) {
  const evidence = item && item.deterministicElimination;
  if (evidence && evidence.eliminated === true) return true;
  if (evidence && evidence.eliminated === false) return false;
  const rules = (item && item.rules) || {};
  return Object.values(rules).some(rule => rule
    && (rule.status === RULES.STATUS.FAIL || rule.status === RULES.STATUS.NOT_APPLICABLE));
}

/**
 * B2-1 行业补采收窄：只有未淘汰且可能进入排名池的标的才需要行业外采。
 * PASS 与未淘汰的 PENDING 可能转成可发布候选；A 类淘汰与 RISK 永远不会进池。
 */
function industryRequiredOf(item) {
  if (!item || isDeterministicallyEliminated(item)) return false;
  if (item.filterStatus === RULES.STATUS.RISK) return false;
  return item.filterStatus === RULES.STATUS.PASS || item.filterStatus === RULES.STATUS.PENDING;
}

/**
 * 缺口的数据集归属（R2-04）：每个原因必须能落到"补什么"，
 * 补不了的（估值由共享行情任务负责）也要显式分类，不能变成"没有原因"。
 */
function gapDomainsOf(item, anomaly, options = {}) {
  const domains = new Set();
  const reasons = [];
  const add = (domain, reason) => { domains.add(domain); reasons.push(reason); };
  const includeIndustry = options.includeIndustry !== false;

  if (item.filterStatus === RULES.STATUS.PENDING) {
    RULES.RULE_CODES.forEach(code => {
      const rule = (item.rules || {})[code];
      if (!rule || rule.status !== RULES.STATUS.PENDING) return;
      const reason = `${code}:${rule.reason || rule.status}`;
      // R04 走分红事实、R05 走财报、R01/R02 走行情估值。
      if (code === 'R04') add('dividends', reason);
      else if (code === 'R05') add('financial_reports', reason);
      else add('valuation', reason);
    });
  }
  // 排名受阻：利润口径未知要补财报，静态 PE 缺失要补估值。
  (item.rankBlockReasons || []).forEach(reason => {
    if (reason === 'profit_status_unknown') add('financial_reports', `RANK:${reason}`);
    else add('valuation', `RANK:${reason}`);
  });
  if (anomaly && anomaly.status === RULES.STATUS.PENDING) {
    const code = `annual_anomaly:${anomaly.reason || 'pending'}`;
    const unknownYears = anomaly.dividendUnknownYears || [];
    // 分红未知 → 补分红；利润历史不全 → 补财报；两者都可能时都入队。
    if (unknownYears.length) add('dividends', code);
    if (!unknownYears.length || (anomaly.missingYears || []).length) add('financial_reports', code);
  }
  if (includeIndustry && !item.industry) add('industry', 'industry_unverified');
  // 未识别原因也保留：不允许"有缺口但 reasons 为空"。
  if (!reasons.length) {
    const fallback = Array.from(new Set((item.exclusionReasons || []).map(row => row.code))).filter(Boolean);
    if (fallback.length) fallback.forEach(code => add('unclassified', code));
    else add('unclassified', 'gap_reason_unresolved');
  }
  return { domains: Array.from(domains), reasons: Array.from(new Set(reasons)) };
}

/**
 * 选股输入缺口审计（对应选股任务 selection_inputs 模式）：
 * 只读库内标准事实，冻结"应补未补"的对象清单并持久化可续跑队列；
 * 不在这里新增第二条外部采集链路（方案 7.1 要求复用原采集入口）。
 *
 * R2-04：缺口必须带明确的字段/数据集分类（domains），并且：
 * - 只有"待补/排名输入未知/年度异常待补/行业未核验"才进队列，明确不符合(FAIL)与风险暂缓(RISK)不是缺口；
 * - 因此不会出现"gapCount=1 但 reasons=[]"导致补齐任务处理 0 个还报成功；
 * - 明细全量持久化（不再按 5000 条截断），续跑队列因此完整。
 */
/**
 * 从一次计算的结果提取"应补未补"清单（B1-1 定点复核复用同一套规则）：
 * 全市场 auditInputs 与本批 auditInputsForCodes 必须用同一份缺口判定，
 * 否则续批"同一只股票"在两次审计里会得到不同结论。
 */
function gapsFromComputed(computed) {
  const gaps = [];
  const excludedDelisted = [];
  (computed.evaluated || []).forEach(item => {
    if (isDelistedSecurityName(item.name)) {
      excludedDelisted.push({ code: item.code, name: item.name });
      return;
    }
    const anomaly = computed.anomalyById ? computed.anomalyById[item.instrumentId] : null;
    // B2-1：A 类确定性淘汰与 RISK 是结论，不是缺口；也不再为它们入队补行业。
    // 单规则诊断仍留在 item.rules 里，页面/历史证据能看到每条规则自己的状态与原因码。
    if (isDeterministicallyEliminated(item) || item.filterStatus === RULES.STATUS.RISK) return;
    const pending = item.filterStatus === RULES.STATUS.PENDING;
    const rankBlocked = item.filterStatus === RULES.STATUS.PASS && item.rankReady === false;
    const anomalyPending = item.filterStatus === RULES.STATUS.PASS && anomaly && anomaly.status === RULES.STATUS.PENDING;
    // 明确不符合(FAIL)与当期风险(RISK)是结论，不是缺口；它们不该被反复"补齐"。
    // 行业补采同样收窄：只有可能进入排名池（PASS / 未淘汰 PENDING）才需要行业。
    const needsIndustry = industryRequiredOf(item) && !item.industry;
    if (!pending && !rankBlocked && !anomalyPending && !needsIndustry) return;
    const classified = gapDomainsOf(item, anomaly, {
      includeIndustry: industryRequiredOf(item),
    });
    const plan = collectionPlanOf({
      domains: classified.domains, reasons: classified.reasons, rules: item.rules, anomaly,
    });
    gaps.push({
      code: item.code,
      name: item.name,
      companyId: item.companyId,
      filterStatus: item.filterStatus,
      domains: classified.domains,
      reasons: classified.reasons,
      // 采集计划随队列冻结：补采只按真正缺的种类/报告期取数，不再一律 12 年 × 四类全量。
      ...(Object.keys(plan).length ? { collection_plan: plan } : {}),
    });
  });
  return { gaps, excludedDelisted };
}

function domainCountsOf(gaps) {
  return (gaps || []).reduce((acc, gap) => {
    (gap.domains || []).forEach(domain => { acc[domain] = (acc[domain] || 0) + 1; });
    return acc;
  }, {});
}

async function auditInputs({ market, asOfDate, strategyCode }) {
  const computed = await computeSelection({ market, asOfDate, positionRatio: 1, strategyCode });
  const { gaps, excludedDelisted } = gapsFromComputed(computed);
  const domainCounts = domainCountsOf(gaps);
  const payload = {
    market: computed.market,
    asOfDate: computed.asOfDate,
    generatedAt: new Date().toISOString(),
    universeCount: computed.coverage.universeCount,
    gapCount: gaps.length,
    domainCounts,
    excludedDelisted,
    coverage: computed.coverage,
    quality: computed.quality,
    // 全量保存：补齐任务与续跑判定都依赖完整队列，截断会让"剩余数量"失真。
    gaps,
    truncated: false,
  };
  const queueId = await repo.saveInputGapQueue({ market: computed.market, payload });
  return { queueId, gapCount: gaps.length, domainCounts, excludedDelisted, coverage: computed.coverage, quality: computed.quality, gaps };
}

/**
 * 续批定点复核（B1-1）：只对本批处理过的代码重读事实并重算规则。
 * - 不跑全市场审计、不写 artifact、不写缺口队列（队列由调用方原地合并）；
 * - 返回 universeCodes 供调用方区分"已核实解除"与"不在可评估池、无法确认"：
 *   后者必须保留原缺口项（例如港股尚未补到行情的标的），不能被当成已补齐。
 */
async function auditInputsForCodes({ market, asOfDate, strategyCode, codes = [] }) {
  const normalized = normalizeMarket(market);
  const list = Array.from(new Set((codes || []).map(code => String(code || '').trim().toUpperCase()).filter(Boolean)));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(asOfDate || '')) || !list.length) {
    return { market: normalized, asOfDate: asOfDate || null, gaps: [], evaluatedCodes: [], universeCount: 0 };
  }
  const computed = await computeSelection({
    market: normalized, asOfDate, positionRatio: 1, strategyCode,
    restrictCodes: list,
    // 子集计算不得固化/覆盖当日全市场 artifact，也不按名单漂移阻断（本路径只取缺口结论）。
    writeUniverseArtifact: false,
    allowUniverseDrift: true,
  });
  const { gaps } = gapsFromComputed(computed);
  return {
    market: normalized,
    asOfDate,
    codes: list,
    gaps,
    evaluatedCodes: (computed.evaluated || []).map(item => String(item.code || '').toUpperCase()),
    universeCount: computed.coverage ? Number(computed.coverage.universeCount || 0) : 0,
  };
}

/** 行业下拉：只读库内合法一级分类，不现场调用行业源（方案 27.10）。 */
async function listIndustries({ market }) {
  const normalized = normalizeMarket(market);
  const rows = await repo.listIndustryOptions({ market: normalized });
  return {
    market: normalized,
    // 分类体系代码由库内 taxonomy 给出，不伪造 HSICS 版本（方案 27.9）。
    industries: rows.map(row => ({
      code: row.code,
      name: row.name,
      system: row.system,
      version: row.version || null,
      level: row.level === null || row.level === undefined ? null : Number(row.level),
    })),
  };
}


  return {
    isDelistedSecurityName,
    collectionPlanOf,
    isDeterministicallyEliminated,
    industryRequiredOf,
    gapDomainsOf,
    gapsFromComputed,
    domainCountsOf,
    auditInputs,
    auditInputsForCodes,
    listIndustries,
  };
}

module.exports = { createInputAuditService };

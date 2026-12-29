'use strict';

// 选股中心纯日期、哈希、TTM/年度财务事实与 PB 空值回退规则（2026-12-28 Item 11 拆分自 stockSelectionService.js）
// 严格 0 SQL / 0 网络 / 0 DOM。
const crypto = require('crypto');
const RULES = require('./stockSelectionRules');
const RULES_V2 = require('./stockSelectionRulesV2');
const GRAHAM_RULES = require('./stockSelectionGrahamRules');
const { sourceGapYearsOf } = require('./financialSourceGaps');
const CoreDate = require('../../public/shared/core-date.js');

const STRATEGY_VERSION = 'v1';
const STRATEGY_CODES = Object.freeze([RULES.STRATEGY_CODE, RULES_V2.STRATEGY_CODE_V2, GRAHAM_RULES.STRATEGY_CODE_GRAHAM]);
const DEFAULT_STRATEGY_CODE = (() => {
  const code = String(process.env.STOCK_SELECTION_STRATEGY || '').trim().toLowerCase();
  return STRATEGY_CODES.includes(code) ? code : RULES.STRATEGY_CODE;
})();
const MARKET_LABEL = Object.freeze({ CN: 'A股', HK: '港股' });
const PERIOD_TYPE_OF_KIND = Object.freeze({
  quarterly: 'quarter', daily: 'day', weekly: 'week', preview: 'day', personal: 'day',
});
const CLOSE_CUTOFF = Object.freeze({ CN: 'T15:00:00+08:00', HK: 'T16:00:00+08:00' });

function pad2(value) { return String(value).padStart(2, '0'); }

function quarterOf(date) {
  const month = Number(String(date).slice(5, 7));
  return `${String(date).slice(0, 4)}Q${Math.ceil(month / 3)}`;
}

function quarterEndDate(quarter) {
  const match = /^(\d{4})Q([1-4])$/.exec(String(quarter || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const q = Number(match[2]);
  const month = q * 3;
  const days = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return `${year}-${pad2(month)}-${pad2(days[month - 1])}`;
}

function shiftYears(date, years) {
  const year = Number(String(date).slice(0, 4)) - years;
  const month = Number(String(date).slice(5, 7));
  const day = Number(String(date).slice(8, 10));
  const days = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return `${year}-${pad2(month)}-${pad2(Math.min(day, days[month - 1]))}`;
}

function shiftMonths(date, months) {
  const total = Number(String(date).slice(0, 4)) * 12 + (Number(String(date).slice(5, 7)) - 1) - months;
  const year = Math.floor(total / 12);
  const month = total % 12 + 1;
  const days = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const day = Math.min(Number(String(date).slice(8, 10)), days[month - 1]);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function knowledgeCutoffFor(market, asOfDate) {
  return `${asOfDate}${CLOSE_CUTOFF[market] || 'T15:00:00+08:00'}`;
}

function hashOf(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * 键顺序无关的稳定哈希（用于比对经 JSONB 往返的对象）：JSONB 会重排对象键，
 * 直接 JSON.stringify 会把"内容相同、键序不同"误判为不一致。比较参数等冻结输入时使用本函数。
 */
function stableHashOf(value) {
  const normalize = input => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === 'object') {
      const out = {};
      Object.keys(input).sort().forEach(key => { out[key] = normalize(input[key]); });
      return out;
    }
    return input;
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}

function normalizeMarket(market) {
  const value = String(market || '').toUpperCase();
  if (!MARKET_LABEL[value]) {
    const error = new Error('市场参数不合法');
    error.status = 400;
    throw error;
  }
  return value;
}

/** 策略代码规范化：只接受已登记的策略，未知代码直接 400，不静默退回默认。 */
function normalizeStrategyCode(value) {
  const code = String(value || DEFAULT_STRATEGY_CODE).toLowerCase();
  if (!STRATEGY_CODES.includes(code)) {
    const error = new Error('策略版本不合法');
    error.status = 400;
    throw error;
  }
  return code;
}

/**
 * V2 参数覆盖白名单：当前为空。
 * 阈值（maxPb=1.5、乘积 22.5、三倍极值比）与 R02 证据政策只能随公式/策略版本固化，
 * 浏览器请求不得覆盖公共策略——这是方案 27.4 的明确要求，不是遗漏参数。
 */
function sanitizeV2Overrides() {
  return {};
}

/**
 * 年度事实构造（SSV-04）：利润与分红的完整性分别标注。
 * 没有任何分红记录的一年是"未知"，不是"零分红"——记 null 并标 dividendKnown=false，
 * 让年度异常比较整段跳过，而不是拿 0 参与求和把公司误判成异常或正常。
 * R3-03：完整性只认仓储层给出的"该财年分红已完整取证且金额已知"；
 * 预案、只有中期单条、已实施但总额缺失都属未知，一律保持 null，不能因 eventCount>0 就折成 0。
 */
function buildAnnualYears(profits, annualDividends) {
  return (profits || []).map(item => {
    const dividendRow = (annualDividends || []).find(d => d.year === item.year);
    const known = !!dividendRow && dividendRow.dividendKnown === true
      && dividendRow.dividend !== null && dividendRow.dividend !== undefined;
    return {
      year: item.year,
      profit: item.profit === undefined ? null : item.profit,
      profitCurrency: item.currency ? String(item.currency).toUpperCase() : null,
      dividend: known ? Number(dividendRow.dividend) : null,
      dividendKnown: known,
      dividendCurrencies: dividendRow && Array.isArray(dividendRow.dividendCurrencies) ? dividendRow.dividendCurrencies : [],
      dividendCurrencyUnknown: !!(dividendRow && dividendRow.dividendCurrencyUnknown),
      complete: item.profit !== null && item.profit !== undefined,
      // 事实版本随年度一起保留：它是"这一年的利润有没有被更正过"的证据（R2-02）。
      sourceVersion: item.sourceVersion || null,
      dividendBasis: known
        ? (dividendRow.dividendBasis || 'dividend_events_visible')
        : ((dividendRow && dividendRow.dividendBasis) || 'dividend_unknown'),
    };
  }).sort((a, b) => a.year - b.year);
}

/** 年报期类型识别：优先用供应商 periodType，缺失时才回退 12-31，不按月份猜中期性质。 */
const ANNUAL_PERIOD_TYPES = /^(annual|year|yearly|fy|a)$/;
const YTD_PERIOD_TYPES = /^(q1|q2|q3|q4|h1|h2|semi|semiannual|half|half_year|interim|third|ytd|quarter)$/;

function normalizePeriodType(value) {
  const text = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!text || text === 'unknown') return null;
  if (ANNUAL_PERIOD_TYPES.test(text)) return 'annual';
  if (YTD_PERIOD_TYPES.test(text)) return 'ytd';
  return null;
}

/** 同一日往前/后推整数年（2-29 落到 2-28），用于定位"上年同期累计"。 */
function shiftYearsText(date, years) {
  const text = String(date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const year = Number(text.slice(0, 4)) + years;
  const monthDay = text.slice(4);
  if (monthDay === '-02-29' && !(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0))) {
    return `${year}-02-28`;
  }
  return `${year}${monthDay}`;
}

/**
 * 自算 TTM 归母净利（方案 27.4）：完整年度 ＋ 本期累计 − 上年同期累计。
 * - 最新报告是否年度，按供应商 `periodType` 判定（6 月/9 月财年同样适用），不按月份猜；
 * - 中期累计需要「最近一个完整年度」与「去年同期累计」，缺任一段保持未知，不用最新投影凑；
 * - 去年同期必须早于最近年报，否则视为财年变更/口径不一致，保持未知；
 * - 三段币种必须一致，否则相减得到错误量纲的利润。
 * 同一 period_end 有多个版本时取最新公告的一条，不混用不同修订版本。
 */
function computeTtmFromReports(reports) {
  // 币种未核实的最新或历史输入不能被过滤后回退为旧版 TTM。
  if ((reports || []).some(item => item && item.currencyUnverified)) {
    return { value: null, reason: 'source_currency_unverified', evidence: null };
  }
  const list = (reports || []).filter(item => item && item.netProfit !== null && item.netProfit !== undefined);
  if (!list.length) return { value: null, reason: 'ttm_reports_missing', evidence: null };
  const byPeriod = new Map();
  list.forEach(item => {
    const current = byPeriod.get(item.periodEnd);
    if (!current || String(item.announcedAt || '') > String(current.announcedAt || '')) byPeriod.set(item.periodEnd, item);
  });
  const periods = [...byPeriod.values()].sort((a, b) => (a.periodEnd < b.periodEnd ? 1 : -1));
  const latest = periods[0];
  const pick = item => ({
    reportId: item.reportId, periodEnd: item.periodEnd, announcedAt: item.announcedAt,
    netProfit: item.netProfit, currency: item.currency, periodType: item.periodType || null,
  });

  // 性质判定：periodType 明确年度 → 年度；明确累计 → 累计；
  // periodType 缺失时不按"月份"猜，先看该证券有没有更早的 12-31 年报作为财年证据：
  // 有 12-31 年报纸 → 可确认是 12 月制财年，非 12-31 的那期按累计处理；都没有才判未知。
  const declaredType = normalizePeriodType(latest.periodType);
  const monthDay = String(latest.periodEnd).slice(5);
  const hasPriorDecemberAnnual = periods.some(item => item !== latest
    && item.periodEnd < latest.periodEnd
    && String(item.periodEnd).slice(5) === '12-31');
  const isAnnualReport = declaredType === 'annual' || (declaredType === null && monthDay === '12-31');
  if (isAnnualReport) {
    return {
      value: latest.netProfit,
      evidence: {
        method: 'annual_direct',
        basis: declaredType === 'annual' ? 'period_type_annual' : 'period_end_december',
        latest: pick(latest),
        fiscalYearEnd: latest.periodEnd,
      },
    };
  }
  const treatAsYtd = declaredType === 'ytd' || (declaredType === null && hasPriorDecemberAnnual);
  if (!treatAsYtd) {
    // 既不是年度、也没有可确认的财年证据：不猜，直接未知。
    return {
      value: null,
      reason: 'ttm_period_type_unknown',
      evidence: { method: 'period_type_unknown', latest: pick(latest) },
    };
  }

  // 最近一个完整年度（必须早于本期累计，且月份口径由 periodType 决定，不看 12-31）。
  const priorAnnual = periods.find(item => item !== latest
    && item.periodEnd < latest.periodEnd
    && (normalizePeriodType(item.periodType) === 'annual'
      || (normalizePeriodType(item.periodType) === null && String(item.periodEnd).slice(5) === '12-31')));
  const priorSameEnd = shiftYearsText(latest.periodEnd, -1);
  const priorSame = priorSameEnd ? byPeriod.get(priorSameEnd) || null : null;

  if (!priorAnnual || !priorSame) {
    return {
      value: null,
      reason: 'ttm_components_missing',
      evidence: {
        method: 'annual_plus_ytd_minus_prior_ytd',
        latest: pick(latest),
        priorAnnual: priorAnnual ? pick(priorAnnual) : null,
        priorSame: priorSame ? pick(priorSame) : null,
        fiscalYearEnd: priorAnnual ? priorAnnual.periodEnd : null,
      },
    };
  }
  // 去年同期若晚于/等于最近年报，说明财年变更或口径不一致，相减没有意义。
  if (priorSame.periodEnd >= priorAnnual.periodEnd) {
    return {
      value: null,
      reason: 'ttm_fiscal_year_changed',
      evidence: {
        method: 'annual_plus_ytd_minus_prior_ytd',
        latest: pick(latest),
        priorAnnual: pick(priorAnnual),
        priorSame: pick(priorSame),
      },
    };
  }
  const currencies = [priorAnnual.currency, latest.currency, priorSame.currency]
    .map(value => (value ? String(value).toUpperCase() : null));
  if (currencies.some(value => !value)) {
    return { value: null, reason: 'ttm_currency_unknown',
      evidence: { method: 'annual_plus_ytd_minus_prior_ytd', latest: pick(latest),
        priorAnnual: pick(priorAnnual), priorSame: pick(priorSame), currencies } };
  }
  if (new Set(currencies).size > 1) {
    return {
      value: null,
      reason: 'ttm_currency_mismatch',
      evidence: {
        method: 'annual_plus_ytd_minus_prior_ytd',
        latest: pick(latest), priorAnnual: pick(priorAnnual), priorSame: pick(priorSame),
        currencies,
      },
    };
  }
  return {
    value: priorAnnual.netProfit + latest.netProfit - priorSame.netProfit,
    evidence: {
      method: 'annual_plus_ytd_minus_prior_ytd',
      formula: 'priorAnnual + latestYtd - priorSameYtd',
      latest: pick(latest), priorAnnual: pick(priorAnnual), priorSame: pick(priorSame),
      fiscalYearEnd: priorAnnual.periodEnd,
    },
  };
}

/**
 * 构造年度异常/年度分红的规则输入。三项名次与年度异常**共用**这一个函数：
 * 2026-11-08 生产事故——两处各自构造 annual，`sourceGapYears` 只进了名次那一路，
 * 已核实「源端不可恢复」的 601528.SH 仍被判待补，整批继续不可发布。
 */
function annualFactsOf(profits, annualDividends, code, sourceGaps, listDate, asOfDate) {
  const rows = Array.isArray(profits) ? profits : [];
  const years = buildAnnualYears(rows, annualDividends);
  return {
    latestYear: years.length ? years[years.length - 1].year : null,
    years,
    currency: years.length ? years[years.length - 1].profitCurrency : null,
    requireProfitCurrency: true,
    requireDividendCurrency: true,
    // 上市年份：判断「十年比较窗口」是否早于上市（2026-11-08）。
    // 上市前公司只在招股书里披露申报前 3 年，公开定期报告本就没有那些年份；
    // 拿库内最早年份当"历史够长"的证据会被这 3 年骗过（601528 有 2014—2016、缺 2017），
    // 于是把"上市前无年报"误判成"该补没补"。上市年份是硬事实，用它划窗口下限。
    listingYear: listingYearOf(listDate),
    // 已核实「源端不可恢复」的财年（方案 27.5 第 6 条）：只有登记过的年份才允许判 NOT_APPLICABLE。
    sourceGapYears: sourceGaps ? sourceGapYearsOf(sourceGaps, code) : [],
    // FIX-19：评估年份，结合 listingYear 区分上市满一财年缺采集与上市不满一财年客观无年报。
    asOfYear: asOfDate ? (Number(String(asOfDate).slice(0, 4)) || null) : null,
  };
}

/** 从 `list_date`（YYYY-MM-DD 文本或 Date）取上市年份；缺失返回 null，交回原判定。 */
function listingYearOf(listDate) {
  if (!listDate) return null;
  const text = String(listDate);
  const match = text.match(/^(\d{4})/);
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isInteger(year) && year > 1900 ? year : null;
}

/** 把库内事实拼成规则输入（不查库）。 */
function buildRuleFacts(row, ctx) {
  const companyKey = row.company_id === null || row.company_id === undefined ? null : String(row.company_id);
  const equity = companyKey ? ctx.equity.get(companyKey) || null : null;
  const profits = companyKey ? ctx.profits.get(companyKey) || [] : [];
  const annualDividends = companyKey ? ctx.annualDividends.get(companyKey) || [] : [];
  const dividend = ctx.dividends.get(String(row.instrument_id)) || null;
  const industry = companyKey ? ctx.industries.get(companyKey) || null : null;
  const pbEvidence = ctx.pbWindow.byInstrument.get(String(row.instrument_id)) || { maxPb: null, coveredDays: 0 };
  // 自算 TTM（方案 27.4）：供应商 PE(TTM) 只作对照，利润口径由三段报表自行闭合。
  const ttm = companyKey && ctx.ttm ? ctx.ttm.get(companyKey) || null : null;

  const annual = annualFactsOf(profits, annualDividends, row.code, ctx.sourceGaps, row.list_date, ctx.asOfDate);
  const years = annual.years;
  const latestYear = annual.latestYear;

  let fx = null;
  if (equity && equity.currency && equity.currency !== 'CNY' && equity.periodEnd) {
    fx = ctx.fx.get(`${String(equity.currency).toUpperCase()}|${equity.periodEnd}`) || null;
  }

  return {
    instrumentId: Number(row.instrument_id),
    companyId: row.company_id === null || row.company_id === undefined ? null : Number(row.company_id),
    code: row.code,
    name: row.name,
    market: row.market,
    // 原始 NUMERIC 文本：V2 全链路十进制判定必须拿到数据库原文，不能先经过 Number（方案 27.4）。
    pbRaw: row.pb === null || row.pb === undefined ? null : String(row.pb),
    peTtmRaw: row.pe_ttm === null || row.pe_ttm === undefined ? null : String(row.pe_ttm),
    pb: row.pb,
    peStatic: row.pe_static,
    peTtm: row.pe_ttm,
    price: row.price,
    priceDate: row.price_date,
    // 停牌回退时的真实估值日期：V2 要能说清"这是停牌前最后有效 PB"，不能冒充 T 日值。
    valuationAsOf: row.valuation_date || null,
    // 价格币种（F09）：股息必须与价格同币种才能相除，否则算出来的是错误量纲的比率。
    priceCurrency: row.currency_code ? String(row.currency_code).toUpperCase() : null,
    pbWindow: {
      // V1 合同字段
      maxPb: pbEvidence.maxPb,
      coveredDays: pbEvidence.coveredDays,
      expectedDays: pbEvidence.expectedDays,
      gapDays: pbEvidence.gapDays,
      marketDays: ctx.pbWindow.marketDays,
      calendarDays: ctx.pbWindow.calendarDays,
      // V2 正极值比与覆盖分账（原始 NUMERIC 文本一并保留）
      minPb: pbEvidence.minPb,
      minPbRaw: pbEvidence.minPbRaw,
      maxPbRaw: pbEvidence.maxPbRaw,
      positiveDays: pbEvidence.positiveDays,
      positiveGapDays: pbEvidence.positiveGapDays,
      observedDays: pbEvidence.observedDays,
      nonPositiveDays: pbEvidence.nonPositiveDays,
      invalidDays: pbEvidence.invalidDays,
      missingDays: pbEvidence.missingDays,
      exemptDays: pbEvidence.exemptDays,
      calendarComplete: pbEvidence.calendarComplete,
      effectiveStart: pbEvidence.effectiveStart,
      listDate: pbEvidence.listDate,
      minPbDate: pbEvidence.minPbDate,
      maxPbDate: pbEvidence.maxPbDate,
      historyYears: pbEvidence.historyYears,
      windowStart: pbEvidence.windowStart,
      windowEnd: pbEvidence.windowEnd,
    },
    // 证据引用：完整日序列仍在 market.daily_valuations，这里只带摘要指纹（方案 27.7）。
    pbSeriesHash: pbEvidence.pbSeriesDigest || null,
    equity: equity ? {
      amount: equity.amount, currency: equity.currency, periodEnd: equity.periodEnd,
      announcedAt: equity.announcedAt, reportId: equity.reportId,
      currencyUnverified: equity.currencyUnverified === true,
      availabilityBasis: equity.availabilityBasis || 'announced_at',
    } : {},
    fx: fx || {},
    dividend: dividend ? Object.assign({}, dividend, {
      windowStart: ctx.dividendWindowStart,
      windowEnd: ctx.asOfDate,
      // 2026-11-04 口径调整：采过分红事实、但近 12 个月没有一笔已实施现金分红，
      // 就是明确的"本期无现金分红"（R04 判不通过），不再当成"数据不可用"阻断整批发布。
      // 只有从未采过分红的证券才保留未知（继续待补）。
      verifiedZero: dividend.count === 0 && dividend.hasDividendHistory === true,
    }) : { verifiedZero: false },
    annual,
    // 估值缺口已核实为源端不可恢复（窗口内缺失日全部登记在案）→ R02 判不可评估，不进补数队列。
    pbGapSourceUnrecoverable: !!(ctx.pbGapCovered && ctx.pbGapCovered.get(String(row.code || '').toUpperCase())),
    // 自算 TTM 的利润与血缘证据（三份报表 + 公式 + 币种），供应商 PE 的符号另由规则层对照。
    ttmProfit: ttm ? ttm.value : null,
    ttmEvidenceRef: ttm ? ttm.evidence : null,
    ttmStatusReason: ttm && ttm.value === null ? ttm.reason || null : null,
    industry,
    suspended: !!row.suspend_type,
    suspensionReason: row.suspend_type || null,
    riskWarning: row.risk_warning ? 'risk_warning_name' : null,
    delistedAtTargetDate: false,
  };
}


/**
 * 十进制除法（B4-1B）：把两个 NUMERIC 文本/数值按定点小数相除，返回规范化字符串。
 * 用 BigInt 保留原文精度，避免 JS 浮点把 `总市值 ÷ 归母净资产` 的末位算偏；
 * 无法解析或除数为 0 时返回 null（与原 SQL 的 NULL 语义一致，绝不猜）。
 */
function decimalRatio(numerator, denominator, scale = 16) {
  const parse = value => {
    const text = String(value == null ? '' : value).trim();
    if (!/^[-+]?\d+(?:\.\d+)?$/.test(text)) return null;
    const negative = text.startsWith('-');
    const body = text.replace(/^[-+]/, '');
    const [intPart, fracPart = ''] = body.split('.');
    const digits = BigInt((intPart || '0') + fracPart);
    return { digits: negative ? -digits : digits, scale: fracPart.length };
  };
  const left = parse(numerator);
  const right = parse(denominator);
  if (!left || !right || right.digits === 0n) return null;
  const commonScale = Math.max(left.scale, right.scale);
  const leftInt = left.digits * (10n ** BigInt(commonScale - left.scale));
  const rightInt = right.digits * (10n ** BigInt(commonScale - right.scale));
  const multiplier = 10n ** BigInt(scale);
  const scaledNumerator = leftInt * multiplier;
  let quotient = scaledNumerator / rightInt;
  const remainder = scaledNumerator % rightInt;
  if (remainder !== 0n) {
    const absRemainder = remainder < 0n ? -remainder : remainder;
    const absDenominator = rightInt < 0n ? -rightInt : rightInt;
    if (absRemainder * 2n >= absDenominator) {
      quotient += (leftInt < 0n) === (rightInt < 0n) ? 1n : -1n;
    }
  }
  const negative = quotient < 0n;
  let digits = (negative ? -quotient : quotient).toString();
  if (scale > 0) {
    if (digits.length <= scale) digits = '0'.repeat(scale - digits.length + 1) + digits;
    digits = `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
    digits = digits.replace(/0+$/, '').replace(/\.$/, '');
  }
  if (!digits || digits === '-0') digits = '0';
  return `${negative && digits !== '0' ? '-' : ''}${digits}`;
}

/**
 * PB 空值回退（B4-1B）：loadUniverse 只返回源站原值，这里复用随后加载的 `loadEquityFacts`
 * 批量结果，在内存完成与原 COALESCE 表达式等价的同币种闭合回退，不再逐股跑财报 LATERAL。
 *
 * 红线（对齐 fdb52bb3）：
 * - 使用 loadEquityFacts 已撤销 `report_kind='balance'` 限制后的完整净资产事实，不漏非 balance 净资产；
 * - 仅当「总市值非空、归母权益非空且非零、权益币种与估值币种相同」时才相除，否则留 NULL；
 * - 负净资产如实得到负 PB；币种不一致（如 HKD 报表对 CNY 估值）不闭合，保持缺失；
 * - 只覆盖源站 PB 为空的行；源站已有 PB 一律不动。
 */
function applyEquityPbFallback(rows, equityByCompany) {
  const list = Array.isArray(rows) ? rows : [];
  const equityMap = equityByCompany instanceof Map ? equityByCompany : new Map();
  for (const row of list) {
    const companyKey = row && row.company_id !== null && row.company_id !== undefined
      ? String(row.company_id) : null;
    const equity = companyKey ? equityMap.get(companyKey) || null : null;
    if (!equity) continue;
    // 证据字段与原 eq LATERAL 一致：即使权益数值不可用，币种也随事实返回。
    if (equity.currency) row.equity_currency = equity.currency;
    if (row.pb !== null && row.pb !== undefined) continue;
    if (row.total_market_cap === null || row.total_market_cap === undefined) continue;
    if (equity.amount === null || equity.amount === undefined) continue;
    if (!equity.currency || !row.valuation_currency) continue;
    if (String(equity.currency).toUpperCase() !== String(row.valuation_currency).toUpperCase()) continue;
    const ratio = decimalRatio(row.total_market_cap, equity.amount);
    if (ratio !== null) row.pb = ratio;
  }
  return list;
}


module.exports = {
  STRATEGY_VERSION,
  STRATEGY_CODES,
  DEFAULT_STRATEGY_CODE,
  MARKET_LABEL,
  PERIOD_TYPE_OF_KIND,
  CLOSE_CUTOFF,
  pad2,
  quarterOf,
  quarterEndDate,
  shiftYears,
  shiftMonths,
  knowledgeCutoffFor,
  hashOf,
  stableHashOf,
  normalizeMarket,
  normalizeStrategyCode,
  sanitizeV2Overrides,
  buildAnnualYears,
  normalizePeriodType,
  shiftYearsText,
  computeTtmFromReports,
  annualFactsOf,
  listingYearOf,
  buildRuleFacts,
  decimalRatio,
  applyEquityPbFallback,
};

// 投资策略选股中心：纯规则计算（方案第 4、5.1、5.2 节）。
// 本文件只接收事实对象做判断，不含 SQL、不联网、不读环境变量；仓储、服务与任务不得把取数逻辑写进这里。
// 规则集 investment_essentials_adapted_v1：个股硬过滤为 R01/R02/R04/R05 四项，R03（审计机构）已从方案删除。
'use strict';

const STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  PENDING: 'PENDING',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
  // 风险暂缓（SSV-02）：停牌、ST/退市风险、目标日已终止上市属"当期不可入选"，
  // 与"策略不符合(FAIL)"、与"数据待补(PENDING)"都不同——它不缺数据，只是本轮不许买。
  RISK: 'RISK',
});

const STRATEGY_CODE = 'investment_essentials_adapted_v1';

// 默认口径写进参数并随策略版本落库；页面展示的阈值全部从这里取，禁止前端另写一份。
const DEFAULT_PARAMS = Object.freeze({
  maxPb: 1.5,
  marketMaxPb: 2,
  pbLookbackYears: 10,
  pbAboveOne: 1,
  minEquityCny: 10000000000,
  dividendWindowMonths: 12,
  slotsPerMarket: 30,
  industryLimitRatio: 0.2,
  anomalyLookbackYears: 10,
  requiredFiscalYears: 11,
  formulaVersion: 'selection-formula-v1',
  adapterVersion: 'selection-adapter-v1',
  riskVersion: 'selection-risk-v1',
  industryVersion: 'selection-industry-v1',
});

const RULE_CODES = Object.freeze(['R01', 'R02', 'R04', 'R05']);

/**
 * A 类确定性淘汰白名单（B2-1，2026-11-27）：只收「客观确实不适用」的 NOT_APPLICABLE 原因码。
 *
 * 背景：NOT_APPLICABLE 同时混着两类事实——
 *   ① 客观不可评估（一份年报都没有、十年窗口先天为空、币种无法闭合）；
 *   ② 未核实前置（日历未核实、覆盖未知、历史断档未查明）。
 * 只有 ① 能证明「无论怎么补都不可能入选」，才允许短路其它无关补采。
 * ② 必须继续按 PENDING 阻断正式发布，否则会把「没核实」洗成「已淘汰」。
 *
 * 白名单是显式、受测试锁定的；任何未列出的 NOT_APPLICABLE 一律按 B 类处理。
 * 任一规则经可靠事实判 FAIL 同样属于 A 类（结论明确，不依赖其余规则）。
 */
const DETERMINISTIC_NOT_APPLICABLE_REASONS = Object.freeze([
  'pb_not_evaluable_no_report',
  'equity_not_evaluable_no_report',
  'no_annual_report_not_evaluable',
  'pb_non_positive_not_evaluable',
  'pb_window_empty',
  'pb_gap_source_unrecoverable',
  'fx_unavailable_not_evaluable',
  'dividend_currency_mixed_not_evaluable',
  'dividend_currency_mismatch_not_evaluable',
]);

/**
 * 判定一组规则是否已构成「确定性淘汰」。
 * - 任一规则 FAIL → 淘汰（明确不符合，无需再补其它规则的数据）；
 * - 否则任一 NOT_APPLICABLE 的原因码命中 A 类白名单 → 淘汰；
 * - 其余（含未列入白名单的 NOT_APPLICABLE、所有 PENDING）都不是确定性淘汰，不得短路。
 *
 * 单规则诊断（rules.R01/R02/R04/R05 自身的 status/reason）保持原样，本函数只做汇总判定。
 */
function deterministicEliminationOf(rules) {
  const entries = Object.entries(rules || {});
  for (const [code, item] of entries) {
    if (item && item.status === STATUS.FAIL) {
      return { eliminated: true, code, status: STATUS.FAIL, reason: item.reason || null, basis: 'rule_fail' };
    }
  }
  for (const [code, item] of entries) {
    if (item && item.status === STATUS.NOT_APPLICABLE
        && DETERMINISTIC_NOT_APPLICABLE_REASONS.includes(item.reason)) {
      return { eliminated: true, code, status: STATUS.NOT_APPLICABLE, reason: item.reason, basis: 'not_applicable_whitelist' };
    }
  }
  return { eliminated: false, code: null, status: null, reason: null, basis: null };
}

/**
 * 汇总状态：有 A 类确定性淘汰时直接采用淘汰结论（FAIL 优先于 N/A），
 * 否则沿用「PENDING > FAIL > NOT_APPLICABLE > PASS」的原优先级。
 * 禁止把 NOT_APPLICABLE 全局提到 PENDING 之前——那会把未核实前置也当成淘汰。
 */
function aggregateRuleStatus(rules) {
  const elimination = deterministicEliminationOf(rules);
  if (elimination.eliminated) return { status: elimination.status, elimination };
  return { status: worstStatus(RULE_CODES.map(code => (rules[code] || {}).status)), elimination };
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// FIX-19：区分「上市满一财年仍没有年报（采集缺失）」与「上市不满一财年（客观没有年报）」。
function annualReportGap(annual) {
  const asOfYear = Number((annual || {}).asOfYear) || null;
  const listingYear = Number((annual || {}).listingYear) || null;
  return asOfYear !== null && listingYear !== null && listingYear <= asOfYear - 1;
}

function rule(code, status, fields) {
  return Object.assign({ code, status }, fields || {});
}

// R01 当前 PB：0 < PB ≤ maxPb；PB 为空或恰为 0 属数据异常，不能当作"便宜"。
// PB 明确为负是"净资产为负"的真实事实（2026-11-04），它不是缺失：这类公司永远不满足低 PB 条件，
// 应判不通过，不该挂在"待补"上反复重试、也不该阻断整批发布。
function evaluateCurrentPb(facts, params) {
  const pb = num(facts.pb);
  if (pb === null) {
    // 一条财报都没有的标的（生产实证 03774.HK：财报 0 行、PB/PE 全空）：PB 客观算不出来，
    // 属"不可评估"而不是"待补"，与 R05 的 equity_not_evaluable_no_report 同一判据——
    // 不入选、不进补数队列、不阻断整批发布。有财报但 PB 字段缺失仍判待补，避免把漏采当成客观缺失。
    const years = (facts.annual && facts.annual.years) || [];
    if (!years.length) {
      const gap = annualReportGap(facts.annual);
      return {
        rule: rule('R01', STATUS.NOT_APPLICABLE, {
          value: null,
          threshold: params.maxPb,
          reason: gap ? 'pb_missing_report_after_listing' : 'pb_not_evaluable_no_report',
          ...(gap ? { dataGap: true } : {}),
        }),
        pb,
      };
    }
    return {
      rule: rule('R01', STATUS.PENDING, {
        value: pb, threshold: params.maxPb, reason: 'pb_unavailable',
      }),
      pb,
    };
  }
  if (pb < 0) {
    return {
      rule: rule('R01', STATUS.FAIL, {
        value: pb, threshold: params.maxPb, reason: 'pb_negative_equity',
      }),
      pb,
    };
  }
  if (pb === 0) {
    return {
      rule: rule('R01', STATUS.PENDING, {
        value: pb, threshold: params.maxPb, reason: 'pb_non_positive',
      }),
      pb,
    };
  }
  const passed = pb <= params.maxPb;
  return {
    rule: rule('R01', passed ? STATUS.PASS : STATUS.FAIL, {
      value: pb, threshold: params.maxPb,
      reason: passed ? null : 'pb_above_threshold',
    }),
    pb,
  };
}

// R02 十年 PB：窗口内至少一条有效 PB 严格大于 1 即成立（"存在一次"正证）。
// 找不到正证时，只有"应有交易日一天不缺"才能判不通过；有任何缺口都只能待补（SSV-09）。
// 验收反例：1000 个应有日只覆盖 900 日、已知最高 PB=0.9，不能推断未覆盖的 100 日没有 PB>1。
function evaluateHistoricalPb(facts) {
  const window = facts.pbWindow || {};
  const maxPb = num(window.maxPb);
  const coveredDays = num(window.coveredDays) || 0;
  const gapDays = num(window.gapDays);
  const expectedDays = num(window.expectedDays);
  const evidence = { maxPb, coveredDays, expectedDays, gapDays, threshold: 1 };
  if (maxPb !== null && maxPb > 1) {
    // 正证路径不变：找到可靠 PB>1 证据即通过，其余缺口不反向推翻。
    return { rule: rule('R02', STATUS.PASS, Object.assign({ value: maxPb, reason: null }, evidence)), maxPb };
  }
  // 没有缺口信息（旧调用/仓储未提供）时按"未知"处理，绝不猜成完整。
  if (gapDays === null) {
    return { rule: rule('R02', STATUS.NOT_APPLICABLE, Object.assign({ value: maxPb, reason: 'history_coverage_unknown' }, evidence)), maxPb };
  }
  if (gapDays > 0) {
    // 2026-11-04 口径调整：覆盖不全属于"客观不可评估"，不是"该补没补"。
    // 只靠缺失区间推断"十年内没出现过 PB>1"等于把缺数据当成结论，因此既不判通过也不判不通过，
    // 该股本轮不入选、也不进补数队列（避免补不动的对象永远阻断发布）。
    return { rule: rule('R02', STATUS.NOT_APPLICABLE, Object.assign({ value: maxPb, reason: 'history_gap_not_evaluable' }, evidence)), maxPb };
  }
  // 应有交易日全部有有效同口径 PB 且都不大于 1，才是不符合。
  return { rule: rule('R02', STATUS.FAIL, Object.assign({ value: maxPb, reason: 'no_pb_above_one_evidence' }, evidence)), maxPb };
}

// R04 股息率：T 前 12 个月已实施、已除息的现金股息 ÷ T 收盘价，严格大于 0。
function evaluateDividendYield(facts, params) {
  const dividend = facts.dividend || {};
  const price = num(facts.price);
  const perShare = num(dividend.ttmPerShare);
  const priceCurrency = facts.priceCurrency ? String(facts.priceCurrency).toUpperCase() : null;
  const dividendCurrency = dividend.currency ? String(dividend.currency).toUpperCase() : null;
  const base = {
    windowStart: dividend.windowStart || null, windowEnd: dividend.windowEnd || null, count: dividend.count || 0,
    currency: dividendCurrency, priceCurrency,
  };
  if (dividend.shareUnitUnverified) {
    return { rule: rule('R04', STATUS.PENDING, Object.assign({ value: null, reason: 'share_unit_adjustment_unverified' }, base)), yield: null };
  }
  // 币种必须闭合（F09）：分红与价格不同币种时相除没有量纲，0.5 USD + 0.5 HKD ÷ 10 HKD
  // 会算出 10% 这种不存在的结果。这类缺口补数也补不出来（缺的是历史汇率），
  // 因此判"不可评估"而不是"待补"，既不生成伪数值也不阻断整批发布。
  if (dividend.currencyMixed) {
    return { rule: rule('R04', STATUS.NOT_APPLICABLE, Object.assign({ value: null, reason: 'dividend_currency_mixed_not_evaluable' }, base)), yield: null };
  }
  if (perShare !== null && dividendCurrency && priceCurrency && dividendCurrency !== priceCurrency) {
    return { rule: rule('R04', STATUS.NOT_APPLICABLE, Object.assign({ value: null, reason: 'dividend_currency_mismatch_not_evaluable' }, base)), yield: null };
  }
  if (price === null || price <= 0) {
    return { rule: rule('R04', STATUS.PENDING, Object.assign({ value: null, reason: 'price_unavailable' }, base)), yield: null };
  }
  if (perShare === null) {
    // 公司一份年报都没有（本月新上市、还没出过年度报告）时，分红客观上无从评估：
    // 这是"不可评估"，不是"待补"。否则每次有新股上市都会把整批发布卡在 partial。
    // 与 R05 的 equity_not_evaluable_no_report 同一口径（方案 27.5 第 6 条：先天不存在判 NOT_APPLICABLE）。
    const annualYears = facts.annual && Array.isArray(facts.annual.years) ? facts.annual.years : null;
    const noAnnualReport = annualYears !== null && annualYears.length === 0;
    if (!dividend.verifiedZero && noAnnualReport) {
      return {
        rule: rule('R04', STATUS.NOT_APPLICABLE, Object.assign({ value: null, reason: 'no_annual_report_not_evaluable' }, base)),
        yield: null,
      };
    }
    // 明确核验过的零分红才判不通过；没有核验证据就是缺数据。
    const status = dividend.verifiedZero ? STATUS.FAIL : STATUS.PENDING;
    return {
      rule: rule('R04', status, Object.assign({ value: null, reason: dividend.verifiedZero ? 'verified_no_cash_dividend' : 'dividend_unavailable' }, base)),
      yield: null,
    };
  }
  const value = perShare / price;
  const status = value > 0 ? STATUS.PASS : (dividend.verifiedZero ? STATUS.FAIL : STATUS.PENDING);
  return {
    rule: rule('R04', status, Object.assign({ value, reason: status === STATUS.PASS ? null : (dividend.verifiedZero ? 'verified_zero_dividend' : 'dividend_zero_unverified') }, base)),
    yield: value,
  };
}

// R05 净资产：归母权益折人民币 ≥ minEquityCny；币种未知或历史汇率缺口待补，不用现汇倒算。
function evaluateEquity(facts, params) {
  const equity = facts.equity || {};
  const amount = num(equity.amount);
  const currency = equity.currency ? String(equity.currency).toUpperCase() : null;
  const fx = facts.fx || {};
  const base = { currency, periodEnd: equity.periodEnd || null, announcedAt: equity.announcedAt || null, reportId: equity.reportId || null, threshold: params.minEquityCny };
  if (amount === null) {
    if (equity.currencyUnverified) {
      return { rule: rule('R05', STATUS.PENDING, Object.assign({ value: null, reason: 'source_currency_unverified' }, base)), equityCny: null, fxRate: null, fxDate: null };
    }
    // 一点财报事实都没有（新股上市不满一个财年、或该证券根本没人任何年报）：
    // 这是"客观上不可能判断"，不是"该补没补"——不入选，也不阻断整批发布（2026-11-04）。
    const years = (facts.annual && facts.annual.years) || [];
    if (!years.length) {
      const gap = annualReportGap(facts.annual);
      return {
        rule: rule('R05', STATUS.NOT_APPLICABLE, Object.assign({
          value: null,
          reason: gap ? 'equity_missing_report_after_listing' : 'equity_not_evaluable_no_report',
          ...(gap ? { dataGap: true } : {}),
        }, base)),
        equityCny: null, fxRate: null, fxDate: null,
      };
    }
    return { rule: rule('R05', STATUS.PENDING, Object.assign({ value: null, reason: 'equity_unavailable' }, base)), equityCny: null, fxRate: null, fxDate: null };
  }
  let rate = null, fxDate = null;
  if (!currency) {
    return { rule: rule('R05', STATUS.PENDING, Object.assign({ value: amount, reason: 'equity_currency_unknown' }, base)), equityCny: null, fxRate: null, fxDate: null };
  }
  if (currency === 'CNY') {
    rate = 1; fxDate = equity.periodEnd || null;
  } else {
    rate = num(fx.rate);
    fxDate = fx.date || null;
    if (rate === null || rate <= 0) {
      // 非 CNY 记账却拿不到历史汇率（港股 2019 年前财报期、USD 记账的金融股）：现有汇率链路
      // 只有稀疏的 HKD→CNY 日频、没有 USD，补历史等于新增数据源。沿用 2026-11-04 起的既有判据，
      // 这类「客观无法折算」判不可评估：不入选、不进补数队列、不阻断整批发布（不猜汇率）。
      return { rule: rule('R05', STATUS.NOT_APPLICABLE, Object.assign({ value: amount, reason: 'fx_unavailable_not_evaluable' }, base)), equityCny: null, fxRate: null, fxDate: null };
    }
  }
  const equityCny = amount * rate;
  const passed = equityCny >= params.minEquityCny;
  return {
    rule: rule('R05', passed ? STATUS.PASS : STATUS.FAIL, Object.assign({ value: amount, equityCny, fxRate: rate, fxDate, reason: passed ? null : 'equity_below_threshold' }, base)),
    equityCny, fxRate: rate, fxDate,
  };
}

// 汇总优先级：待补(数据缺失) > 明确不符合 > 不可评估(客观无法判定) > 通过。
// 「不可评估」与「待补」是两件事（2026-11-04 口径调整）：
//   待补 = 该有数据但没取到 → 进补数队列、阻断正式发布；
//   不可评估 = 客观无法判定（上市历史不足、估值窗口先天覆盖不全）→ 不进补数队列，但也不入选。
/**
 * 上市历史不足 vs 数据没采全，必须分开：
 *   - 财年连续覆盖、但起点晚于所需起点 → 公司客观上没有更早历史（新股），判"不可评估"；
 *   - 中间断档（有早年份但缺其中几年）→ 属于数据缺口，仍要补，判"待补"。
 * 只看"缺几年"会把没采全也当成新股，那样数据问题就被洗白了。
 */
function fiscalHistoryInsufficient(latestYear, years, requiredYears) {
  const numeric = years.map(row => Number(row.year)).filter(Number.isFinite);
  if (!numeric.length) return false;
  const unique = Array.from(new Set(numeric)).sort((a, b) => a - b);
  const oldest = unique[0];
  const earliestNeeded = latestYear - requiredYears;
  if (oldest <= earliestNeeded) return false;
  const span = latestYear - oldest + 1;
  if (unique.length < span) return false;
  return true;
}

function worstStatus(statuses) {
  if (statuses.includes(STATUS.PENDING)) return STATUS.PENDING;
  if (statuses.includes(STATUS.FAIL)) return STATUS.FAIL;
  if (statuses.includes(STATUS.NOT_APPLICABLE)) return STATUS.NOT_APPLICABLE;
  return STATUS.PASS;
}

/**
 * 单只股票四项规则判定。
 * @returns 规则结果 + 参与排名所需的标准值；filterStatus 为四项汇总（有 PENDING 即待补，不能进正式排名池）。
 */
function evaluateInstrument(facts, params = DEFAULT_PARAMS) {
  const p = Object.assign({}, DEFAULT_PARAMS, params || {});
  const r01 = evaluateCurrentPb(facts, p);
  const r02 = evaluateHistoricalPb(facts);
  const r04 = evaluateDividendYield(facts, p);
  const r05 = evaluateEquity(facts, p);
  const rules = { R01: r01.rule, R02: r02.rule, R04: r04.rule, R05: r05.rule };
  // B2-1：汇总时对「已命中 A 类确定性淘汰」的标的不再被其它无关规则的 PENDING 拉回待补。
  // 单规则 status/reason 原样保留，仍可逐项看到每个缺口。
  const aggregate = aggregateRuleStatus(rules);
  const ruleStatus = aggregate.status;

  // 风险暂缓（SSV-02）：停牌、ST/退市风险、目标日已终止上市必须真的挡住入选，
  // 不能只写进原因却让组合继续接收。规则已明确不符合时保持 FAIL（明确的策略结论优先）。
  const risks = [];
  if (facts.suspended) risks.push({ code: 'suspended_at_target_date', detail: facts.suspensionReason || null });
  if (facts.delistedAtTargetDate) risks.push({ code: 'delisted_at_target_date' });
  if (facts.riskWarning) risks.push({ code: 'risk_warning_name', detail: facts.riskWarning });
  const riskHeld = risks.length > 0;
  const filterStatus = riskHeld && ruleStatus === STATUS.PASS
    ? STATUS.RISK
    : (riskHeld && ruleStatus === STATUS.PENDING ? STATUS.PENDING : ruleStatus);

  const annual = facts.annual || {};
  const latest = annual.latestYear ? findYear(annual.years, annual.latestYear) : null;
  const profit = latest ? num(latest.profit) : null;
  const profitStatus = profit === null ? 'unknown' : profit > 0 ? 'profit' : profit < 0 ? 'loss' : 'zero';
  // PE 口径统一用 PE(TTM)：最近十二个月滚动归母净利，和行情源的滚动市盈率同口径（2026-11-05 用户要求）。
  // 静态 PE 用最近一期年报作分母，年初会明显滞后于当期盈利，不适合用来给"现在贵不贵"排名。
  // TTM 缺失属于待补，不静默回退静态 PE，避免同一批里两种口径混排。
  const pe = num(facts.peTtm);
  // 亏损与零利润保留事实，禁止把负 PE 当成低估值优先；PE 缺失属于待补，不混入亏损组。
  // 负 PE 是"TTM 亏损"的事实、不是缺数据（2026-11-05 生产实证 02039.HK：年报盈利、TTM 亏损
  // pe_ttm=-134.16）：排名时已按 pe>0 过滤并统一给盈利股数量 P 的分数，这里不能反过来当缺口，
  // 否则亏损股会一直挂在待补、还阻断整批发布。PE 恰为 0 更像数据异常，仍按未定处理。
  const peResolved = profitStatus === 'unknown' ? false
    : (profitStatus === 'profit' ? (pe !== null && pe !== 0) : true);
  const peNegative = pe !== null && pe < 0;

  // 排名受阻时把"到底缺哪个字段"写清楚（R2-04）：只给一个布尔会让缺口队列分不到类、
  // 补齐任务处理 0 个对象却报完成。
  const rankBlockReasons = [];
  if (filterStatus === STATUS.PASS && !peResolved) {
    if (profitStatus === 'unknown') rankBlockReasons.push('profit_status_unknown');
    else rankBlockReasons.push('pe_ttm_unavailable');
  }

  const exclusionReasons = [];
  risks.forEach(risk => exclusionReasons.push(risk));
  RULE_CODES.forEach(code => {
    const r = rules[code];
    if (r.status === STATUS.FAIL || r.status === STATUS.PENDING) {
      exclusionReasons.push({ code: `${code}:${r.reason || r.status}`, rule: code, status: r.status });
    }
  });
  rankBlockReasons.forEach(reason => exclusionReasons.push({ code: `RANK:${reason}`, rule: 'RANK', status: STATUS.PENDING }));

  return {
    instrumentId: facts.instrumentId,
    companyId: facts.companyId || null,
    code: facts.code,
    name: facts.name || null,
    market: facts.market,
    industry: facts.industry || null,
    currentPb: r01.pb,
    historicalPbMax: r02.maxPb,
    currentPe: pe,
    profitStatus,
    // 负 PE = TTM 亏损的事实留证，不参与 PE 升序排名，也不当缺口。
    peNegative,
    dividendYield: r04.yield,
    equityAmount: num((facts.equity || {}).amount),
    equityCurrency: (facts.equity || {}).currency || null,
    equityCny: r05.equityCny,
    fxRate: r05.fxRate,
    fxDate: r05.fxDate,
    rules,
    // B2-1：确定性淘汰证据（供服务层收窄行业补采与缺口入队；单规则状态不受影响）。
    deterministicElimination: aggregate.elimination,
    filterStatus,
    riskHeld,
    riskReasons: risks,
    // 名次计算前置：四项通过、无风险暂缓，且 PE/利润口径已定，才允许参与排名。
    rankReady: filterStatus === STATUS.PASS && peResolved,
    rankBlockReasons,
    dataQualityStatus: filterStatus === STATUS.PASS && peResolved ? 'complete' : 'partial',
    exclusionReasons,
    detail: {
      price: num(facts.price) === null ? null : num(facts.price),
      priceDate: facts.priceDate || null,
      peTtm: num(facts.peTtm),
      dividend: facts.dividend || null,
      annual: facts.annual || null,
      equity: facts.equity || null,
      pbWindow: facts.pbWindow || null,
    },
  };
}

function findYear(years, year) {
  if (!Array.isArray(years)) return null;
  return years.find(item => Number(item.year) === Number(year)) || null;
}

/**
 * 年度异常识别（方案 5.2）：Y 为截止 T 已完整披露的最新实际财年，
 * 与 Y 之前十个完整财年比较；利润或现金分红任一严格大于十年合计即排除。
 *
 * 利润与分红的完整性**分别取证**（SSV-04 / R2-01）：
 * - 利润：11 年都得有已披露归母利润，缺一年即待补；
 * - 分红：11 年都要能确认"这一年分红事实已采集"（有记录，含明确的零分红）；
 *   任一年缺失就是**未知** → 整个年度异常判 PENDING 并阻断正式发布，绝不跳过比较后放行；
 *   不会把"没采集到"当 0 参与求和，也不把"未知"当成"通过"。
 *   唯一例外是利润维度已经明确超十年合计——那时"不符合"成立，结论无需依赖分红。
 */
function evaluateAnnualAnomaly(annual, params = DEFAULT_PARAMS) {
  const p = Object.assign({}, DEFAULT_PARAMS, params || {});
  const market = String((annual || {}).market || '').toUpperCase();
  const years = Array.isArray((annual || {}).years) ? annual.years : [];
  const latestYear = annual && annual.latestYear ? Number(annual.latestYear) : null;
  if (!latestYear) {
    // 连一条年报事实都没有（新股上市不满一个财年）：客观无法判断年度异常，
    // 不入选、不进缺口、不阻断整批发布（2026-11-04）。
    if (!years.length) {
      const gap = annualReportGap(annual);
      return {
        status: STATUS.NOT_APPLICABLE,
        reason: gap ? 'fiscal_history_missing_report_after_listing' : 'fiscal_history_not_evaluable_no_report',
        ...(gap ? { dataGap: true } : {}),
        profitY: null, profitSum: null, dividendY: null, dividendSum: null, comparedYears: [],
      };
    }
    return { status: STATUS.PENDING, reason: 'latest_fiscal_year_unknown', profitY: null, profitSum: null, dividendY: null, dividendSum: null, comparedYears: [] };
  }
  const needed = [];
  for (let i = 1; i <= p.anomalyLookbackYears; i++) needed.push(latestYear - i);
  const missing = needed.filter(y => {
    const row = findYear(years, y);
    return !row || row.complete !== true || num(row.profit) === null;
  });
  const current = findYear(years, latestYear);
  const result = {
    latestYear,
    comparedYears: needed.slice().reverse(),
    profitY: current ? num(current.profit) : null,
    dividendY: current ? num(current.dividend) : null,
    currency: annual.currency || null,
  };
  if (missing.length) {
    // 2026-11-04 口径调整：上市不满 requiredFiscalYears 个财年属于"客观上没有这么长历史"，
    // 不是"该补没补"。原来判 PENDING 会让新股永远阻断整批发布、还被反复排进补数队列。
    // 现在判 NOT_APPLICABLE：该股不入选（无法判断是否财务异常），但不进缺口、不阻断发布。
    //
    // 2026-11-08 判据改用**上市年份**：原判据看"库内最早年份"，会被招股书披露的申报前 3 年骗过
    // ——601528.SH 库里有 2014—2016、缺 2017，看着历史够长，实际 2021-06-25 才上市，
    // 2017 年作为定期报告根本不存在（上市前只在招股书里给前 3 年）。上市前的年份一律不要求，
    // 因此只要上市年份晚于十年窗口起点，这段历史客观不可评估，与缺的是哪一年无关。
    // 反向保护：上市早于窗口起点（listingYear <= earliestNeeded）时**不**走本分支，
    // 缺年份仍按真实缺口判 PENDING / 登记，不能拿"有上市日期"当放行条。
    const listingYear = Number((annual || {}).listingYear) || null;
    const earliestNeeded = latestYear - p.anomalyLookbackYears;
    const listedTooLate = listingYear !== null && listingYear > earliestNeeded;
    const insufficientHistory = listedTooLate || fiscalHistoryInsufficient(latestYear, years, needed.length);
    if (insufficientHistory) {
      return Object.assign(result, {
        status: STATUS.NOT_APPLICABLE,
        // 上市太晚与"数据跨度不够"是同一结论：客观没有十年可比历史，不入选也不阻断发布。
        reason: 'fiscal_history_insufficient_not_evaluable',
        listingYear,
        missingYears: missing.sort((a, b) => a - b),
        profitSum: null,
        dividendSum: null,
      });
    }
    // 方案 27.5 第 6 条：先天来源不覆盖、有证据的不可恢复区间标 NOT_APPLICABLE，
    // 真实可补漏采与未查明原因仍标 PENDING。判据只认 governance/financial-source-gaps.json 的
    // 核实登记，且要求缺的年份**全部**被登记覆盖——只登记一部分仍按待补，避免拿一条登记糊整段。
    // 2026-11-08 首个登记：601528.SH 的 2017（理杏仁/Tushare/巨潮/上交所四条通道实查均取不到）。
    const sourceGapYears = Array.isArray((annual || {}).sourceGapYears)
      ? (annual || {}).sourceGapYears.map(Number).filter(Number.isInteger) : [];
    if (sourceGapYears.length && missing.every(y => sourceGapYears.includes(y))) {
      return Object.assign(result, {
        status: STATUS.NOT_APPLICABLE,
        reason: 'fiscal_history_source_unrecoverable',
        missingYears: missing.sort((a, b) => a - b),
        sourceGapYears: sourceGapYears.slice().sort((a, b) => a - b),
        profitSum: null,
        dividendSum: null,
      });
    }
    // 港股财报年份覆盖受官方端点限制，中间缺年份时补数任务反复采集也补不齐（2026-11-05 生产实测）：
    // 按「客观不可评估」处理，不入选、不进补数队列、不阻断整批发布；A 股中间断档仍判待补。
    if (market === 'HK') {
      return Object.assign(result, { status: STATUS.NOT_APPLICABLE, reason: 'fiscal_history_gap_not_evaluable_hk', missingYears: missing.sort((a, b) => a - b), profitSum: null, dividendSum: null });
    }
    return Object.assign(result, { status: STATUS.PENDING, reason: 'insufficient_fiscal_history', missingYears: missing.sort((a, b) => a - b), profitSum: null, dividendSum: null });
  }
  const profitCurrencies = [current, ...needed.map(y => findYear(years, y))]
    .filter(row => row && num(row.profit) !== null)
    .map(row => row.profitCurrency ? String(row.profitCurrency).toUpperCase() : null);
  const knownCurrencies = profitCurrencies.filter(Boolean);
  if ((annual.requireProfitCurrency && (profitCurrencies.length !== needed.length + 1
      || profitCurrencies.some(value => !value || !/^[A-Z]{3}$/.test(value))))
      || (knownCurrencies.length && knownCurrencies.length !== profitCurrencies.length)) {
    return Object.assign(result, { status: STATUS.PENDING, reason: 'annual_profit_currency_unknown',
      profitSum: null, dividendSum: null, profitCurrencies });
  }
  if (new Set(knownCurrencies).size > 1) {
    // 港股年报按各期原币留证。只有全部币种都已核实的跨币种历史才属于客观不可比。
    const allCurrenciesKnown = profitCurrencies.length === needed.length + 1
      && profitCurrencies.every(value => /^[A-Z]{3}$/.test(value || ''));
    const status = market === 'HK' && allCurrenciesKnown ? STATUS.NOT_APPLICABLE : STATUS.PENDING;
    return Object.assign(result, { status, reason: 'annual_profit_currency_mismatch',
      profitSum: null, dividendSum: null, profitCurrencies });
  }
  const profitSum = needed.reduce((sum, y) => sum + (num(findYear(years, y).profit) || 0), 0);
  // 分红完整性独立判断：任一年 dividendKnown 不为真，整段分红比较不成立。
  const dividendUnknownYears = [latestYear, ...needed].filter(y => {
    const row = findYear(years, y);
    return !row || row.dividendKnown !== true || num(row.dividend) === null;
  }).sort((a, b) => a - b);
  const dividendRows = [current, ...needed.map(y => findYear(years, y))];
  const dividendCurrencies = dividendRows.flatMap(row => row && Array.isArray(row.dividendCurrencies) ? row.dividendCurrencies : [])
    .map(value => String(value).toUpperCase());
  const dividendCurrencyUnknown = annual.requireDividendCurrency && dividendRows.some(row => row &&
    (row.dividendCurrencyUnknown || (num(row.dividend) !== null && num(row.dividend) !== 0
      && (!Array.isArray(row.dividendCurrencies) || !row.dividendCurrencies.length))));
  const dividendCurrencyMismatch = dividendCurrencies.some(value => !/^[A-Z]{3}$/.test(value))
    || new Set(dividendCurrencies).size > 1;
  const dividendComparable = dividendUnknownYears.length === 0 && !dividendCurrencyUnknown && !dividendCurrencyMismatch;
  const dividendSum = dividendComparable ? needed.reduce((sum, y) => sum + (num(findYear(years, y).dividend) || 0), 0) : null;
  if (result.profitY === null && result.dividendY === null) {
    return Object.assign(result, { status: STATUS.PENDING, reason: 'annual_facts_unavailable', profitSum, dividendSum });
  }
  // 有符号归母利润：不取绝对值、不清零历史亏损。严格大于才排除（恰等不排除）。
  const profitExceeded = result.profitY !== null && result.profitY > profitSum;
  const dividendExceeded = dividendComparable && result.dividendY !== null && result.dividendY > dividendSum;
  const excluded = profitExceeded || dividendExceeded;
  // R2-01：分红是年度异常的**必要维度**之一，未知不等于通过。
  // 原实现把"分红不可比"当成跳过比较后直接 PASS，等于未知条件被放行——
  // 数据不足继续待补；港股各年分红均有原币证据但确实跨币种时，客观不可比的证券不入选。
  const dividendNotEvaluable = market === 'HK' && dividendCurrencyMismatch && !dividendCurrencyUnknown
    && dividendUnknownYears.length === 0 && dividendCurrencies.every(value => /^[A-Z]{3}$/.test(value));
  const status = excluded ? STATUS.FAIL
    : (dividendComparable ? STATUS.PASS : dividendNotEvaluable ? STATUS.NOT_APPLICABLE : STATUS.PENDING);
  const reason = excluded
    ? (profitExceeded && dividendExceeded ? 'profit_and_dividend_exceed_decade' : profitExceeded ? 'profit_exceed_decade' : 'dividend_exceed_decade')
    : (dividendComparable ? null : dividendCurrencyUnknown ? 'annual_dividend_currency_unknown'
      : dividendCurrencyMismatch ? 'annual_dividend_currency_mismatch' : 'dividend_history_unknown');
  return Object.assign(result, {
    status,
    reason,
    profitSum, dividendSum,
    profitExceeded, dividendExceeded,
    dividendComparable,
    dividendUnknownYears: dividendComparable ? [] : dividendUnknownYears,
    dividendComparison: dividendComparable ? 'compared' : 'skipped_unknown_dividend',
  });
}

// 竞赛排名 1,2,2,4：并列占位，下一名次跳号。
function competitionRank(items, valueOf, direction) {
  const ranked = items.map(item => ({ item, value: valueOf(item) }))
    .filter(row => row.value !== null && Number.isFinite(row.value));
  ranked.sort((a, b) => direction === 'desc' ? b.value - a.value : a.value - b.value);
  const map = new Map();
  let lastValue = null;
  let lastRank = 0;
  ranked.forEach((row, index) => {
    const same = lastValue !== null && Math.abs(row.value - lastValue) < 1e-12;
    const rank = same ? lastRank : index + 1;
    map.set(row.item.instrumentId, rank);
    lastValue = row.value;
    lastRank = rank;
  });
  return { map, count: ranked.length };
}

/**
 * 排名（方案 5.1）：PB 升序、PE(TTM) 升序、股息率降序，各自竞赛排名后求和。
 * 亏损/零利润的 PE 分统一为盈利股数量 P；P=0 时统一为排名池数量 N。
 * 排序全部用原始精度，不按页面四舍五入值判并列。
 */
function rankCandidates(candidates) {
  const pool = candidates.filter(item => item.rankReady !== false && item.filterStatus === STATUS.PASS);
  const n = pool.length;
  const pbRank = competitionRank(pool, item => num(item.currentPb), 'asc');
  const dyRank = competitionRank(pool, item => num(item.dividendYield), 'desc');
  const profitPool = pool.filter(item => item.profitStatus === 'profit' && num(item.currentPe) !== null && num(item.currentPe) > 0);
  const peRank = competitionRank(profitPool, item => num(item.currentPe), 'asc');
  const profitCount = profitPool.length;

  const ranked = pool.map(item => {
    const pe = item.profitStatus === 'profit' ? peRank.map.get(item.instrumentId) : undefined;
    const peRankValue = pe !== undefined ? pe : (profitCount > 0 ? profitCount : n);
    const pbRankValue = pbRank.map.get(item.instrumentId);
    const dyRankValue = dyRank.map.get(item.instrumentId);
    return Object.assign({}, item, {
      pbRank: pbRankValue === undefined ? null : pbRankValue,
      peRank: peRankValue,
      dividendRank: dyRankValue === undefined ? null : dyRankValue,
      totalScore: (pbRankValue || 0) + peRankValue + (dyRankValue || 0),
    });
  });

  // 总分并列按 PB 升序、股息率降序、标准证券代码字典序稳定决胜，最终写 selection_order。
  ranked.sort((a, b) => {
    if (a.totalScore !== b.totalScore) return a.totalScore - b.totalScore;
    const pbA = num(a.currentPb), pbB = num(b.currentPb);
    if (pbA !== pbB) return (pbA === null ? Infinity : pbA) - (pbB === null ? Infinity : pbB);
    const dyA = num(a.dividendYield), dyB = num(b.dividendYield);
    if (dyA !== dyB) return (dyB === null ? -Infinity : dyB) - (dyA === null ? -Infinity : dyA);
    return String(a.code).localeCompare(String(b.code));
  });
  ranked.forEach((item, index) => { item.selectionOrder = index + 1; });
  return { ranked, profitCount, poolSize: n, peRankFallback: profitCount === 0 ? n : null };
}

// PB 情景参考（方案 6.3）：只展示原方案给出的四档，不做线性插值。
function referencePositionForPb(pb) {
  const value = num(pb);
  if (value === null || value <= 0) return null;
  if (value <= 0.7) return 0.7;
  if (value <= 1.0) return 0.5;
  if (value <= 1.5) return 0.3;
  return null;
}

// 市场准入：只判断有效 PB，0 < PB < 2；PB=2 不准入，PB 缺失/异常是数据故障而不是"市场便宜"。
function evaluateMarketGate(valuation, params = DEFAULT_PARAMS) {
  const p = Object.assign({}, DEFAULT_PARAMS, params || {});
  const pb = num((valuation || {}).pb);
  const pe = num((valuation || {}).pe);
  const base = {
    tradeDate: (valuation || {}).tradeDate || null,
    valuationMethod: (valuation || {}).valuationMethod || null,
    benchmarkCode: (valuation || {}).benchmarkCode || null,
    pb, pe,
  };
  if (pb === null || pb <= 0) {
    return Object.assign(base, { status: 'data_missing', eligible: false, reason: pb === null ? 'market_pb_missing' : 'market_pb_non_positive' });
  }
  if (!(pb < p.marketMaxPb)) {
    return Object.assign(base, { status: 'market_closed', eligible: false, reason: 'market_pb_not_below_threshold' });
  }
  return Object.assign(base, { status: 'eligible', eligible: true, reason: null });
}

module.exports = {
  STATUS,
  STRATEGY_CODE,
  RULE_CODES,
  DEFAULT_PARAMS,
  DETERMINISTIC_NOT_APPLICABLE_REASONS,
  deterministicEliminationOf,
  aggregateRuleStatus,
  evaluateInstrument,
  evaluateCurrentPb,
  evaluateHistoricalPb,
  evaluateDividendYield,
  evaluateEquity,
  evaluateAnnualAnomaly,
  rankCandidates,
  competitionRank,
  referencePositionForPb,
  evaluateMarketGate,
  num,
};

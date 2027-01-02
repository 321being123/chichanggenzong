// 理杏仁官方来源 → 现有业务数据集的字段映射（数据适配层）。
//
// 只做三件事：调用统一官方入口、按官方文档字典取值、把结果转成现有链路的字段口径。
// 不判断业务是否需要、不写数据库、不改标准口径。
//
// 指标口径全部来自官方 API 文档字典（api-docs 的 metricsList.layers），
// 并在 2026-10-30 用 600519 与 Tushare 逐字段对过真值：
//   q.ps.toi.t = 营业总收入（2026H1 92,278,072,083 = Tushare total_revenue）
//   q.bs.ta.t  = 资产总计（309,050,784,569 = Tushare total_assets）
//   q.cfs.ncffoa.t = 经营活动现金流量净额（70,690,750,119 = Tushare n_cashflow_act）
//   q.ps.npadnrpatoshaopc.t = 扣非归母净利润（44,464,207,646 = Tushare profit_dedt）
// 后缀 `.t` 是"报告期累计"，与 Tushare 累计口径一致；`.c` 是单季，本项目不用。
const { callEndpoint } = require('../../services/lixingerOfficial');
const { resolveProviderIdentifier } = require('../../services/securityIdentity');
const crypto = require('crypto');
const reportMetrics = require('../lixingerReportMetrics');
const {
  normalizeFinancialPeriodType, fiscalYearEndAnchors, inferFinancialPeriodType,
} = require('../../domain/financialReportPeriod');

const SOURCE = 'lixinger_official';
const VALUATION_CHUNK = 100; // 官方限制：stockCodes 一次最多 100 个
const VALUATION_METRICS = ['pe_ttm', 'pb', 'dyr', 'mc', 'cmc'];

// 官方估值指标 → 现有链路字段。单位只在这里换一次：
//   mc/cmc 官方是元，现有链路吃 Tushare 的万元 → /10000
//   dyr 官方是小数，现有链路吃 Tushare 的百分数点 → *100
// 官方没有静态市盈率指标（pe/pe_static 均被判为非法指标），pe 保持 null。
const VALUATION_FIELDS = {
  pe_ttm: 'pe_ttm', pb: 'pb', dyr: 'dv_ttm', mc: 'total_mv', cmc: 'circ_mv',
};

const REPORT_METRICS = {
  income: {
    total_revenue: 'ps.toi',
    revenue: 'ps.oi',
    operate_profit: 'ps.op',
    total_profit: 'ps.tp',
    ebit: 'ps.ebit',
    fin_exp_int_exp: 'ps.ieife',
    // 普通股股东净利润不包含其他权益持有者，不能回退充当归母净利润。
    n_income_attr_p: 'ps.npatshaoehopc',
  },
  balance: {
    total_assets: 'bs.ta',
    total_liab: 'bs.tl',
    total_current_assets: 'bs.tca',
    total_current_liabilities: 'bs.tcl',
    total_hldr_eqy_exc_min_int: 'bs.tetshaoehopc',
    goodwill: 'bs.gw',
    money_cap: 'bs.cabb',
    trad_asset: 'bs.tfa',
  },
  cashflow: {
    n_cashflow_act: 'cfs.ncffoa',
    c_pay_acq_const_fiolta: 'cfs.cpfpfiaolta',
  },
  // 指标表：官方比率是小数（m.roe 0.1784 = 17.84%），落库口径是百分数点 → ×100。
  // 利息保障倍数官方没有对应指标，留空（不使用推导值冒充供应商口径）。
  indicator: {
    profit_dedt: 'ps.npadnrpatoshaopc',
    roe: 'm.roe',
    roa: 'm.roa',
    interestdebt: 'bs.lwi',
  },
};

// 需要小数 → 百分数点换算的指标字段。
const PERCENT_FIELDS = new Set(['roe', 'roa']);

// 官方分红状态 → 现有 div_proc 口径。
const DIVIDEND_STATUS = {
  board_director_plan: '预案', shareholders_meeting_plan: '股东大会通过',
  implemented: '实施', canceled: '取消',
};

const { matchesLixingerCodeWithExchange, parseStrictFiniteNumber, strictYmd } = require('../../services/tushareFormat');

function isoDate(value) {
  // F-02：严格日期校验，禁止 '2026-12-30wrong' 被正则前缀截断放行。
  return strictYmd(value, { allowIsoTimestamp: true });
}

function dashDate(value) {
  const ts = isoDate(value);
  return ts ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : null;
}

function numberOrNull(value) {
  // F-02：严格标量数值解析，拒绝 boolean/array/object/空串/纯空格（防 pb=true→1、mc=[500]→500）。
  return parseStrictFiniteNumber(value);
}

// 按已核实同口径的候选顺序取第一个非空指标值，不得把普通股专属字段当归母合计。
function pickFirstMetric(flat, candidates, expression = 't') {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  for (const candidate of list) {
    const value = numberOrNull((flat || {})[`${candidate}.${expression}`]);
    if (value !== null) return value;
  }
  return null;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// 官方财报把指标嵌在 q.<表>.<字段>.<后缀> 里，这里统一拍平成 'ps.toi.t' → 值。
function flattenMetrics(node, prefix = '', out = {}) {
  if (!node || typeof node !== 'object') return out;
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flattenMetrics(value, path, out);
    else out[path] = value;
  }
  return out;
}

// 多批响应的深度合并：q 是 {bs:{ta:{t}}, ps:{...}} 的嵌套结构，
// 浅合并会让后一批整体覆盖同名前缀（例如第二批的 ps 冲掉第一批的 ps 全部字段），
// 结果是标准字段（total_assets 等）凭空消失、行被判"没填到值"而整行丢弃。
function mergeMetricTree(target, source) {
  const out = { ...(target || {}) };
  for (const [key, value] of Object.entries(source || {})) {
    const isObject = value && typeof value === 'object' && !Array.isArray(value);
    out[key] = isObject
      ? mergeMetricTree(out[key] && typeof out[key] === 'object' && !Array.isArray(out[key]) ? out[key] : {}, value)
      : value;
  }
  return out;
}

function stockCodeOf(tsCode) {
  const text = String(tsCode || '').trim();
  if (/^\d{6}$/.test(text)) return text;
  // 港股标准代码是 5 位（如 00700.HK），官方 hk 接口同样收 5 位，不足补零。
  const hk = text.match(/^(\d{1,5})\.HK$/i);
  if (hk) return hk[1].padStart(5, '0');
  const match = text.match(/^(\d{5,6})\.(SH|SZ|BJ|CSI)$/i);
  return match ? match[1] : null;
}

// 官方估值行 → 现有链路字段（Tushare 口径：市值万元、股息率为百分数点）。
// 官方没有静态市盈率指标（实测 metricsList 报 "(pe,pe_static) are invalid price metrics"），
// pe 这里恒为 null，需要静态市盈率时由 fillStaticPe 用官方市值与官方年报归母净利派生。
function valuationRow(rawRow, tsCode) {
  const peTtm = numberOrNull(rawRow.pe_ttm);
  const pb = numberOrNull(rawRow.pb);
  const dyr = numberOrNull(rawRow.dyr);
  const mc = numberOrNull(rawRow.mc);
  const cmc = numberOrNull(rawRow.cmc);
  if ([peTtm, pb, dyr, mc, cmc].every(value => value === null)) return null;
  // F-02：禁止用请求日期 fallbackDate 填补缺失原始日期，缺日期必须留 null 交上层判定缺口。
  return {
    ts_code: tsCode,
    trade_date: isoDate(rawRow.date),
    pe: null,
    pe_ttm: peTtm,
    pb,
    dv_ttm: dyr === null ? null : dyr * 100,
    total_mv: mc === null ? null : mc / 10000,
    circ_mv: cmc === null ? null : cmc / 10000,
    source_code: SOURCE,
  };
}

/**
 * 估值快照：官方 cn/company/fundamental/non_financial 优先。
 * @returns {Promise<object[]|null>} 返回 Tushare 形状的行（万元/百分数点），失败返回 null 由调用方回退。
 */
async function resolveValuationRows({ codes = [], tradeDate, options = {} } = {}) {
  const detail = await resolveValuationRowsDetailed({ codes, tradeDate, options });
  if (!detail) return null;
  if (!detail.complete) {
    // 有批次失败时不再静默返回部分数组（R2-001）：上层要么按详细结果补备源，要么整段回退。
    throw partialResultError('估值快照', detail);
  }
  return detail.rows;
}

// ---------- 估值批次完整性（R2-001）----------
// 计划在请求前冻结：快照按「代码批」，历史按「单证券 × 日期段」。
// 返回 rows 与 planned/succeeded/failed/notAttempted、逐批诊断；
// complete 只证明"计划内的请求全部成功"，不证明业务覆盖（某个证券/交易日有没有值要上层裁决）。
// 控制类与权限/凭据错误立即上抛，不再被"累计三次失败"的门槛吞掉。
const CONTROL_ERROR_CODES = new Set([
  'POLICY_NOT_CONFIGURED', 'JOB_BUDGET_EXCEEDED', 'DATASET_LOCKED',
  'CANCELLED', 'INVALID_CREDENTIAL', 'PERMISSION_DENIED', 'ENDPOINT_DISABLED', 'NOT_CONFIGURED', 'DEADLINE_EXCEEDED',
]);

function isControlError(error) {
  return Boolean(error && CONTROL_ERROR_CODES.has(error.code));
}

function batchDiagnostic(error, extra) {
  return {
    ...extra,
    code: (error && error.code) || 'ERROR',
    retryable: Boolean(error && error.retryable),
    message: String((error && error.message) || '').slice(0, 160),
  };
}

function summarizeBatches({ rows, planned, attempted, failures, emptyBatches, scope }) {
  return {
    rows,
    planned,
    attempted,
    succeeded: attempted - failures.length,
    failed: failures.length,
    notAttempted: planned - attempted,
    emptyBatches,
    // complete = 计划内没有被跳过的段、也没有失败段；不等于业务覆盖完整。
    complete: failures.length === 0 && planned === attempted,
    failures,
    scope,
  };
}

function partialResultError(label, detail) {
  const error = new Error(`理杏仁${label}未取全：计划 ${detail.planned} 段，成功 ${detail.succeeded} 段，失败 ${detail.failed} 段，未执行 ${detail.notAttempted} 段`);
  error.code = 'PARTIAL_RESULT';
  error.retryable = false;
  // 已取到的行随错误带回，调用方可据此保留成功部分，不把失败当成"没有数据"。
  error.partialRows = detail.rows;
  error.failures = detail.failures;
  return error;
}

async function resolveValuationRowsDetailed({ codes = [], tradeDate, options = {} } = {}) {
  const list = (codes || []).map(code => ({ tsCode: String(code), code: stockCodeOf(code) })).filter(item => item.code);
  if (!list.length || !tradeDate) return null;
  const date = dashDate(tradeDate);
  if (!date) return null;
  // B2-3：请求前先冻结计划。CN 仍走 non_financial；HK 按已确认 fsTableType 分组到各自端点，
  // 未知/未准入类型不请求，单独记为缺口（不能硬发非金融端点）。
  const plan = [];
  const unknownTypeCodes = [];
  for (const batch of chunk(list, VALUATION_CHUNK)) {
    const cnBatch = batch.filter(item => !isHkCode(item.tsCode));
    if (cnBatch.length) {
      plan.push({ endpoint: 'cn/company/fundamental/non_financial', items: cnBatch, metrics: VALUATION_METRICS });
    }
    const hkBatch = batch.filter(item => isHkCode(item.tsCode));
    const groups = new Map();
    for (const item of hkBatch) {
      const endpoint = hkFundamentalEndpointOf(resolveFsTableTypeOf(item, options));
      if (!endpoint) { unknownTypeCodes.push(item.tsCode); continue; }
      if (!groups.has(endpoint)) groups.set(endpoint, []);
      groups.get(endpoint).push(item);
    }
    for (const [endpoint, items] of groups) {
      plan.push({ endpoint, items, metrics: HK_VALUATION_METRICS });
    }
  }
  const rows = [];
  const validRowByCode = new Map();
  const conflictCodes = new Set();
  const badDateCodes = new Set();
  const incompleteFieldCodes = new Set();
  const failures = [];
  let attempted = 0;
  let emptyBatches = 0;
  const VAL_COMPARE_FIELDS = ['trade_date', 'pe', 'pe_ttm', 'pb', 'dv_ttm', 'total_mv', 'circ_mv'];
  const sameValuation = (a, b) => VAL_COMPARE_FIELDS.every(k => (a[k] == null ? null : a[k]) === (b[k] == null ? null : b[k]));
  for (const group of plan) {
    attempted += 1;
    try {
      const result = await callEndpoint(group.endpoint, {
        stockCodes: group.items.map(item => item.code), date, metricsList: group.metrics,
      }, { dataset: 'stock_valuation', targetDate: date, ...options });
      if (!result.rows.length) emptyBatches += 1;
      const byCode = new Map(group.items.map(item => [item.code, item.tsCode]));
      for (const row of result.rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.stockCode !== 'string') continue;
        const matchedItem = group.items.find(item => matchesLixingerCodeWithExchange(group.endpoint, row.stockCode, [item.tsCode]));
        if (!matchedItem) continue;
        const tsCode = matchedItem.tsCode;
        // 严格核对原始日期与必需字段：缺日/错日/异常日期单独记污点集合且绝不放进有效 rows（F-02）。
        const rawDateDash = dashDate(row.date);
        if (!rawDateDash || rawDateDash !== date) {
          badDateCodes.add(tsCode);
          continue;
        }
        const isMalformedRaw = value => value !== null && value !== undefined && numberOrNull(value) === null;
        if (isMalformedRaw(row.pb) || isMalformedRaw(row.mc) || isMalformedRaw(row.cmc) || isMalformedRaw(row.pe_ttm)) {
          incompleteFieldCodes.add(tsCode);
          continue;
        }
        const mapped = isHkCode(tsCode) ? hkValuationRow(row, tsCode) : valuationRow(row, tsCode);
        if (!mapped) {
          incompleteFieldCodes.add(tsCode);
          continue;
        }
        // 允许官方仅返回有效市值（pb 为空、非畸形），供上层按「同日双齐备源整行替换」合同裁决；
        // 但市值本身为空/非法或畸形字段仍判为缺口并拦截。
        if (mapped.total_mv === null || mapped.total_mv === undefined || mapped.total_mv <= 0) {
          incompleteFieldCodes.add(tsCode);
          continue;
        }
        // 同一证券同一日期：同值去重，异值（冲突）全部丢弃并标记异常，严禁依赖返回顺序选胜者（F-02）。
        if (conflictCodes.has(tsCode)) continue;
        if (!validRowByCode.has(tsCode)) {
          validRowByCode.set(tsCode, mapped);
          rows.push(mapped);
        } else if (!sameValuation(validRowByCode.get(tsCode), mapped)) {
          conflictCodes.add(tsCode);
          validRowByCode.delete(tsCode);
        }
      }
    } catch (error) {
      if (isControlError(error)) throw error;
      // tsCodes 是站内代码（如 600519.SH），stockCodes 是供应商代码（如 600519）：缺口恢复按站内代码对齐，
      // 否则会出现"按供应商代码记、按站内代码查"永远匹配不上、快照缺口永不恢复。
      failures.push(batchDiagnostic(error, {
        endpoint: group.endpoint, stockCodes: group.items.map(item => item.code),
        tsCodes: group.items.map(item => item.tsCode), tradeDate: date,
      }));
    }
  }
  const cleanRows = conflictCodes.size ? rows.filter(r => !conflictCodes.has(r.ts_code)) : rows;
  const summary = summarizeBatches({
    rows: cleanRows, planned: plan.length, attempted, failures, emptyBatches,
    scope: { kind: 'snapshot', tradeDate: date, codes: list.length },
  });
  // B2-3 / F-02：A 股与港股统一逐证券核对 trade_date 与必需估值字段。
  // 漏返回、日期不符（含同日混入错日）、字段不齐、同日数值冲突都显式留证，严禁把错误数据当成已覆盖或用于关闭缺口。
  const allByCode = new Map();
  list.forEach(item => allByCode.set(item.tsCode, item));
  const missingCodes = [];
  const dateMismatchCodes = [];
  const fieldIncompleteCodes = [];
  const coveredCodes = [];
  const unknownTypeSet = new Set(unknownTypeCodes);
  for (const [tsCode] of allByCode) {
    if (unknownTypeSet.has(tsCode)) continue; // 未确认类型已单独记缺口，不重复算漏返回。
    const hasConflict = conflictCodes.has(tsCode);
    const hasBadDate = badDateCodes.has(tsCode);
    const hasIncomplete = incompleteFieldCodes.has(tsCode);
    const row = validRowByCode.get(tsCode);
    if (hasConflict) {
      fieldIncompleteCodes.push(tsCode);
      continue;
    }
    if (hasBadDate) {
      dateMismatchCodes.push(tsCode);
      continue;
    }
    if (!row) {
      if (hasIncomplete) fieldIncompleteCodes.push(tsCode);
      else missingCodes.push(tsCode);
      continue;
    }
    if (hasIncomplete || dashDate(row.trade_date) !== date) {
      if (hasIncomplete) fieldIncompleteCodes.push(tsCode);
      else dateMismatchCodes.push(tsCode);
      continue;
    }
    if (row.pb === null || row.pb === undefined || row.total_mv === null || row.total_mv === undefined || row.total_mv <= 0) {
      fieldIncompleteCodes.push(tsCode);
      continue;
    }
    coveredCodes.push(tsCode);
  }
  const gaps = { missingCodes, dateMismatchCodes, fieldIncompleteCodes, unknownTypeCodes, conflictCodes: [...conflictCodes] };
  return Object.assign(summary, {
    gaps,
    coveredCodes,
    businessComplete: summary.complete
      && !missingCodes.length && !dateMismatchCodes.length && !fieldIncompleteCodes.length
      && !unknownTypeCodes.length && !conflictCodes.size,
  });
}

/**
 * 官方区间接口有硬限制：起止**年份差不能超过 10 年**。
 * 实测 `cn/company/fs/non_financial`：2001-01-01~2011-12-31 通过，2001-01-01~2012-01-01 返回
 * ForbiddenError「时间跨度不能超过10年。」。业务侧常要「上市以来」二十多年
 * （财报、分红、估值序列、宏观、指数估值、个股日线都是区间接口），所以在这里统一分段取数、
 * 合并结果，调用方不必自己关心这个限制——否则请求会整体失败并静默回退备源，等于没切源。
 */
const MAX_RANGE_YEARS = 10;

// 财报行只带本表的口径（INC-0054 第一阶段，规则见 domain/statementMetricPrefix）：
// 三表各自只留自己那张表的科目与比较值，指标行按它实际使用的科目前缀保留。
const statementMetricPrefix = require('../../domain/statementMetricPrefix');
const trimByPrefix = statementMetricPrefix.trimMetricMap;
const trimComparisonBuckets = statementMetricPrefix.trimComparisonBuckets;

function allowedStatementPrefixes(kind, mapping) {
  const used = new Set();
  for (const value of Object.values((mapping && mapping[kind]) || {})) {
    for (const code of (Array.isArray(value) ? value : [value])) {
      const prefix = statementMetricPrefix.statementPrefixOf(code);
      if (prefix) used.add(prefix);
    }
  }
  return statementMetricPrefix.allowedPrefixesOf(kind, used);
}

function digestOf(values) {
  const list = [...new Set((values || []).filter(Boolean).map(String))].sort();
  if (!list.length) return null;
  return crypto.createHash('sha256').update(list.join('\n')).digest('hex');
}

// 轻量审计指纹：只留去重后的端点、规模与摘要，用于把标准层一行回溯到当时的原文批次。
// 逐条报文不在这里重复保存——原文仍按「来源＋请求键＋内容哈希」在 ops.raw_records 复用。
function financialAuditOf({ endpoint, market, start, end, evidences }) {
  const requests = (evidences || []).flatMap(item => (item && item.requests) || []);
  const rawIds = [...new Set(requests.map(item => item.rawRecordId).filter(v => Number.isInteger(v)))]
    .sort((a, b) => a - b);
  return {
    source: SOURCE,
    endpoint,
    market,
    range: { start, end },
    request_count: requests.length,
    request_digest: digestOf(requests.map(item => item.requestKey)),
    payload_digest: digestOf(requests.map(item => item.payloadHash)),
    raw_record_ids: { count: rawIds.length, first: rawIds[0] == null ? null : rawIds[0], last: rawIds.length ? rawIds[rawIds.length - 1] : null },
  };
}

function rangeChunks(startDate, endDate, years = MAX_RANGE_YEARS) {
  const from = dashDate(startDate), to = dashDate(endDate);
  if (!from || !to || from > to) return [];
  const chunks = [];
  const endYear = Number(to.slice(0, 4));
  let year = Number(from.slice(0, 4));
  let cursor = from;
  while (year <= endYear) {
    const lastYear = Math.min(endYear, year + years);
    chunks.push([cursor, lastYear === endYear ? to : `${lastYear}-12-31`]);
    year = lastYear + 1;
    cursor = `${year}-01-01`;
  }
  return chunks;
}

// 区间取数：按 ≤10 年分段请求并拼接原始行（分段首尾不重叠，不需要去重）。
// 同时把每段真实响应的请求键、内容哈希与原始记录 ID 收成去重证据（evidence），
// 供标准层写一份可复查的轻量审计指纹；不为此额外请求、不改任何取值逻辑。
async function callEndpointRange(endpoint, params, startDate, endDate, options = {}) {
  const rows = [];
  const evidence = { requests: [], requestCount: 0 };
  for (const [from, to] of rangeChunks(startDate, endDate)) {
    const result = await callEndpoint(endpoint, { ...params, startDate: from, endDate: to }, options);
    rows.push(...(result.rows || []));
    evidence.requestCount += 1;
    evidence.requests.push({
      requestKey: result.requestKey || null,
      payloadHash: result.payloadHash || null,
      rawRecordId: result.rawRecordId == null ? null : Number(result.rawRecordId),
      rangeStart: from,
      rangeEnd: to,
    });
  }
  return { rows, evidence };
}

/**
 * 估值序列：同接口的区间用法（startDate/endDate），单只证券的每日估值。
 * 官方按区间返回，不再出现「只取结束日、其余日期沿用备源数值」的情况。
 * @returns {Promise<object[]|null>} Tushare 形状的行（pe 待 fillStaticPe 派生）
 */
async function resolveValuationSeries({ codes = [], startDate, endDate, options = {} } = {}) {
  const detail = await resolveValuationSeriesDetailed({ codes, startDate, endDate, options });
  if (!detail) return null;
  // R2-001：任一证券的任一日期段失败，都不能把剩下的部分当成完整序列返回。
  if (!detail.complete) throw partialResultError('估值历史', detail);
  return detail.rows;
}

function isDateOnlyHkBatch(rows, code, from, to) {
  // 理杏仁早年可能只返回交易日期与证券代码。额外字段不能视为无指标。
  return rows.length > 0 && rows.every(row => {
    if (row.stockCode !== code || Object.keys(row).length !== 2 || typeof row.date !== 'string') return false;
    if (!/^\d{4}-\d{2}-\d{2}(?:T00:00:00\+08:00)?$/.test(row.date)) return false;
    const day = row.date.slice(0, 10);
    const ms = Date.parse(day + 'T00:00:00Z');
    return day >= from && day <= to && Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
  });
}

/**
 * 估值序列的详细结果（R2-001）。
 * 计划按「单证券 × 日期段」冻结；某段失败只记录该段，不跳过该证券余下区间，
 * 也不再用"累计三次失败"的门槛吞掉控制错误。调用方据此决定续跑/回退与是否发布质量分区。
 */
async function resolveValuationSeriesDetailed({ codes = [], startDate, endDate, options = {} } = {}) {
  const list = (codes || []).map(code => ({ tsCode: String(code), code: stockCodeOf(code) })).filter(item => item.code);
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!list.length || !start || !end) return null;
  const rows = [];
  const validRowByCode = new Map();
  const badDateCodes = new Set();
  const incompleteFieldCodes = new Set();
  const failures = [];
  let attempted = 0;
  let emptyBatches = 0;
  let dateOnlyBatches = 0;
  // 官方「区间」模式只接受单个 stockCodes：一次传多只直接 400 ValidationError
  // （2026-11-01 生产实测 n=1 正常、n=10/30/50/100 全部失败）。所以这里按单只循环，
  // 不能像按日快照 resolveValuationRows 那样按 100 只批量；批量调用方要自己承担逐只请求的成本。
  for (const item of list) {
    for (const [from, to] of rangeChunks(start, end)) {
      attempted += 1;
      try {
        const hk = isHkCode(item.tsCode);
        // B2-3 & 沙盘金融股分流：港股与 A 股区间估值均支持按 fsTableType 路由至各自已准入的官方基本面端点。
        // 港股显式传未知类型留缺口；A 股未传或未识别时回退 non_financial（兼容历史单股调用）。
        const fsType = resolveFsTableTypeOf(item, options);
        const hkEndpoint = hk ? (fsType ? hkFundamentalEndpointOf(fsType) : 'hk/company/fundamental/non_financial') : null;
        if (hk && fsType && !hkEndpoint) {
          failures.push({
            code: 'HK_FS_TABLE_TYPE_UNKNOWN', retryable: false,
            message: '港股财报类型未确认，拒绝选择估值端点',
            tsCode: item.tsCode, from, to,
          });
          continue;
        }
        const cnEndpoint = !hk
          ? (cnFundamentalEndpointOf(fsType) || 'cn/company/fundamental/non_financial')
          : null;
        const result = await callEndpoint(hk ? hkEndpoint : cnEndpoint, {
          stockCodes: [item.code], startDate: from, endDate: to,
          metricsList: hk ? HK_VALUATION_METRICS : VALUATION_METRICS,
        }, { dataset: 'stock_valuation', targetDate: end, ...options });
        if (!result.rows.length) emptyBatches += 1;
        else if (hk && isDateOnlyHkBatch(result.rows, item.code, from, to)) dateOnlyBatches += 1;
        for (const row of result.rows) {
          if (String(row.stockCode) !== String(item.code)) continue;
          const mapped = hk ? hkValuationRow(row, item.tsCode, to) : valuationRow(row, item.tsCode, to);
          if (mapped) rows.push(mapped);
        }
      } catch (error) {
        // 控制/凭据类错误立即上抛：既不重试、也不当作"这一段没数据"继续跑。
        if (isControlError(error)) throw error;
        failures.push(batchDiagnostic(error, { tsCode: item.tsCode, from, to }));
      }
    }
  }
  const summary = summarizeBatches({ rows, planned: buildSeriesPlanSize(list, start, end), attempted, failures, emptyBatches,
    scope: { kind: 'series', startDate: start, endDate: end, codes: list.length } });
  return { ...summary, dateOnlyBatches };
}

// 计划段数在请求前就可冻结：证券数 × 该区间的十年段数。
function buildSeriesPlanSize(list, start, end) {
  return list.length * rangeChunks(start, end).length;
}

/**
 * 年报归母净利润（元）：静态市盈率唯一缺的输入。
 * 官方 fs 接口按 reportType=annual_report 过滤，非年报（季报/中报）一律不参与静态市盈率。
 */
async function resolveAnnualNetProfits({ tsCode, startDate, endDate } = {}) {
  const code = stockCodeOf(tsCode);
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!code || !start || !end) return null;
  // 港股报告币种尚未闭合，不能把港币市值与未经核实的原币利润相除。
  if (isHkCode(tsCode)) return [];
  const profiles = await resolveCnCompanyProfiles({ codes: [tsCode] });
  const type = profiles.length === 1 && profiles[0].fsTableType;
  let supported = false;
  try { supported = Boolean(type && reportMetrics.metricsOfType('CN', type).some(metric => metric.code === 'ps.npatshaoehopc')); } catch (_) { /* 未知类型保留缺口 */ }
  if (!supported) {
    const error = new Error('年报财报类型或归母利润字段待确认');
    error.code = 'FINANCIAL_TYPE_UNKNOWN';
    throw error;
  }
  const { rows } = await callEndpointRange(`cn/company/fs/${type}`,
    { stockCodes: [code], metricsList: ['q.ps.npatshaoehopc.t'] }, start, end,
    { dataset: 'stock_financial_reports', targetDate: end });
  return rows.map(item => {
    const periodEnd = isoDate(item.standardDate) || isoDate(item.date);
    const node = item.q && item.q.ps && item.q.ps.npatshaoehopc;
    const netProfit = numberOrNull(node && node.t);
    if (!periodEnd || netProfit === null) return null;
    return {
      periodEnd,
      announcedAt: isoDate(item.reportDate) || periodEnd,
      reportType: String(item.reportType || ''),
      netProfit,
    };
  }).filter(Boolean)
    .filter(item => item.reportType === 'annual_report')
    .sort((a, b) => (a.periodEnd < b.periodEnd ? -1 : a.periodEnd > b.periodEnd ? 1 : 0));
}

// 静态市盈率：站内页面字典就是「当前总市值 ÷ 最新完整年报归母净利润」，两个输入都在官方。
// 2026-10-30 用 600519 校验口径：官方 mc 1,740,176,092,672 ÷ 2025 年报归母 82,320,067,102 = 21.1391，
// 与 Tushare daily_basic.pe 21.1391 完全一致 —— 说明这是同一口径的定义式计算，不是估算兜底。
// 归母净利润缺失或为 0 时该日 pe 保持 null，不猜。
function fillStaticPe(rows, annuals) {
  const usable = (annuals || []).filter(item => item && Number.isFinite(item.netProfit) && item.netProfit !== 0);
  if (!usable.length) return rows;
  return (rows || []).map(row => {
    const day = String(row.trade_date || '');
    const marketCap = numberOrNull(row.total_mv);
    if (!day || marketCap === null) return row;
    let hit = null;
    for (const annual of usable) {
      const available = annual.announcedAt || annual.periodEnd;
      if (available && available <= day) hit = annual; // usable 已按报告期升序，最后一个命中的就是最近一期
    }
    if (!hit) return row;
    const pe = (marketCap * 10000) / hit.netProfit;
    return Number.isFinite(pe) ? { ...row, pe } : row;
  });
}

// ===== 港股（SSV-01）=====
// 港股官方接口是独立端点族：hk/company/fundamental|fs|dividend，指标表名与 A 股不完全相同。
// 这里只映射官方文档明确列出、且与现有标准层字段语义一致的指标；文档里没有的键一律留空，
// 不用推导值冒充供应商口径（例如港股没有 EBIT、没有单独的交易性金融资产）。
// 港股估值指标：**必须与 A 股同形（无前缀）**。2026-11-05 本地实测（00001.HK）：
// `["bs.pe_ttm","bs.pb","bs.dyr","bs.mc"]` 无论带 date 还是 startDate/endDate 都直接 400
// `(bs.pe_ttm,bs.pb,bs.dyr,bs.mc) are invalid price metrics`；
// `["pe_ttm","pb","dyr","mc"]` 两种用法都返回正常（pe_ttm 6.9831 / pb 0.4562 / dyr 0.0341 / mc 港币元）。
// 港股没有流通市值等价字段，cmc 不请求；tsc（总股本）本链路不用。
const HK_VALUATION_METRICS = ['pe_ttm', 'pb', 'dyr', 'mc'];

// B2-3：港股估值/财报按已核实的 fsTableType 分流到各自官方端点。
// 全部端点均已在 governance 目录准入；未确认类型或映射外类型一律留缺口，绝不硬发非金融端点。
const HK_FUNDAMENTAL_ENDPOINTS = Object.freeze({
  non_financial: 'hk/company/fundamental/non_financial',
  bank: 'hk/company/fundamental/bank',
  insurance: 'hk/company/fundamental/insurance',
  security: 'hk/company/fundamental/security',
  other_financial: 'hk/company/fundamental/other_financial',
  reit: 'hk/company/fundamental/reit',
});

// A 股基本面估值按 fsTableType 路由至对应已准入端点（银行/保险/券商/其他金融不再误发 non_financial）。
const CN_FUNDAMENTAL_ENDPOINTS = Object.freeze({
  non_financial: 'cn/company/fundamental/non_financial',
  bank: 'cn/company/fundamental/bank',
  insurance: 'cn/company/fundamental/insurance',
  security: 'cn/company/fundamental/security',
  other_financial: 'cn/company/fundamental/other_financial',
});

function hkFundamentalEndpointOf(type) {
  const key = String(type || '').trim().toLowerCase();
  return HK_FUNDAMENTAL_ENDPOINTS[key] || null;
}

function cnFundamentalEndpointOf(type) {
  const key = String(type || '').trim().toLowerCase();
  return CN_FUNDAMENTAL_ENDPOINTS[key] || null;
}

// fsTableType 许可来自三类入口：按代码的 Map/对象、或按代码解析的函数；也兼容单值字符串。
function resolveFsTableTypeOf(item, options = {}) {
  const source = options.fsTableTypes !== undefined ? options.fsTableTypes : options.fsTableTypeByCode;
  const single = options.fsTableType;
  const code = String((item && item.code) || '').trim();
  const tsCode = String((item && item.tsCode) || '').trim();
  if (typeof source === 'function') return source(tsCode) || source(code) || single || null;
  if (source instanceof Map) return source.get(tsCode) || source.get(code) || single || null;
  if (source && typeof source === 'object') return source[tsCode] || source[code] || single || null;
  return single || null;
}

// 港股金融类型各走自己的端点；只使用该类型的官方科目目录，禁止混发非金融类型科目。
// 普通股专属指标仍可展示。归母合计只映射已验证的报告类型和对应原币科目。
// 2026-12-14 理杏仁 1.22.26 实测：港股 5 类金融/REIT 营业收入字段由 ps.oi 统一更名为 ps.toi。
const HK_FINANCIAL_TABLE_TYPES = new Set(['bank', 'insurance', 'security', 'reit', 'other_financial']);
const HK_FINANCIAL_REPORT_METRICS = {
  income: { total_revenue: 'ps.toi', revenue: 'ps.toi', total_profit: 'ps.tp' },
  balance: { total_assets: 'bs.ta', total_liab: 'bs.tl' },
  cashflow: { n_cashflow_act: 'cfs.ncffoa', n_cashflow_inv: 'cfs.ncffia', n_cash_flows_fnc_act: 'cfs.ncfffa' },
};

const HK_REPORT_METRICS = {
  income: {
    total_revenue: 'ps.toi',
    revenue: 'ps.oi',
    total_profit: 'ps.tp',
    n_income_attr_p: 'ps.npatshaoehopc',
  },
  balance: {
    total_assets: 'bs.ta',
    total_liab: 'bs.tl',
    total_hldr_eqy_exc_min_int: 'bs.tetshaoehopc',
    goodwill: 'bs.gw',
    money_cap: 'bs.cabb',
  },
  cashflow: {
    n_cashflow_act: 'cfs.ncffoa',
  },
  indicator: {
    roe: 'm.roe',
    roa: 'm.roa',
  },
};

function isHkCode(tsCode) {
  return /\.HK$/i.test(String(tsCode || '').trim());
}

// 港股估值行 → 现有链路字段。官方 mc 是港币元，仍按"万元"口径 /10000 并标注币种 HKD。
function hkValuationRow(rawRow, tsCode) {
  const pick = key => (rawRow[key] !== undefined ? rawRow[key] : rawRow[key.replace(/^bs\./, '')]);
  const peTtm = numberOrNull(pick('bs.pe_ttm'));
  const pb = numberOrNull(pick('bs.pb'));
  const dyr = numberOrNull(pick('bs.dyr'));
  const mc = numberOrNull(pick('bs.mc'));
  if ([peTtm, pb, dyr, mc].every(value => value === null)) return null;
  return {
    ts_code: tsCode,
    trade_date: isoDate(rawRow.date),
    pe: null,
    pe_ttm: peTtm,
    pb,
    dv_ttm: dyr === null ? null : dyr * 100,
    total_mv: mc === null ? null : mc / 10000,
    circ_mv: null,
    currency: 'HKD',
    source_code: SOURCE,
  };
}

// 官方报告类型 → 标准期间类型（R2-03）。港股财年可以在 3/6/7 月结束，
// 写库层再按期末月份推断会把它错标成季报，导致年度利润永远取不到。
// 2026-11-25 反馈 #102：映射统一收敛到 domain/financialReportPeriod.js，
// 覆盖中英文别名；认不出的保持 null（上层落 'unknown'，不猜）。
function periodTypeOfReportType(reportType) {
  return normalizeFinancialPeriodType(reportType);
}

// 财务三表按公司已核实的报表类型选择官方端点；未知类型不能猜测。
async function resolveFinancialReports({ tsCode, startDate, endDate, kinds = ['income', 'balance', 'cashflow', 'indicator'], options = {} } = {}) {
  const code = stockCodeOf(tsCode);
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!code || !start || !end) return null;
  // B2-2：双态数据合同。
  // full（默认）：既有单股刷新与公司财务同步行为完全不变（三表全量 + 原生比较值）。
  // selection_core：只请求标准核心指标批次，跳过 extraBatches 与 comparisonBatches，
  //   供选股补财报使用（A 股 12 年从 28 次请求降到 2 次）。
  const profile = String((options || {}).profile || 'full') === 'selection_core' ? 'selection_core' : 'full';
  const selectionCore = profile === 'selection_core';
  const hk = isHkCode(tsCode);
  const market = hk ? 'HK' : 'CN';
  // 港股 .t 会被来源换算；.t_o 为官方报告原始值。缺失时不得回退 .t 冒充原币。
  const expression = hk ? 't_o' : 't';
  // 财报类型决定端点与指标集；未识别或缺失时拒绝请求，不猜成金融/非金融口径。
  const requestedType = String((options || {}).fsTableType || '');
  const allowedTypes = hk ? HK_FINANCIAL_TABLE_TYPES : new Set(['bank', 'insurance', 'security', 'other_financial']);
  if (!allowedTypes.has(requestedType) && requestedType !== 'non_financial') {
    const error = new Error(`${market} 财报类型待确认，拒绝选择财报端点`);
    error.code = 'FINANCIAL_TYPE_UNKNOWN';
    throw error;
  }
  const tableType = requestedType;
  const financialTable = Boolean(tableType && tableType !== 'non_financial');
  const typeCodes = new Set(reportMetrics.metricsOfType(market, tableType).map(item => item.code));
  // 证券和保险的原币归母权益已用对应 HKFRS 合计科目核验；利润仍沿用已验证的银行映射。
  const hkFinancialMapping = {
    ...HK_FINANCIAL_REPORT_METRICS,
    ...(tableType === 'bank' && {
      income: { ...HK_FINANCIAL_REPORT_METRICS.income, n_income_attr_p: 'ps.npatshaoehopc' },
    }),
    ...(['bank', 'insurance', 'security'].includes(tableType) && {
      balance: { ...HK_FINANCIAL_REPORT_METRICS.balance, total_hldr_eqy_exc_min_int: 'bs.tetshaoehopc' },
    }),
  };
  const rawMapping = hk ? (financialTable ? hkFinancialMapping : HK_REPORT_METRICS) : REPORT_METRICS;
  // A 股金融类型不能混入非金融科目；m.* 衍生项沿用已有映射，三表项必须在对应端点目录中。
  // 2026-12-14 理杏仁 1.22.26：A 股金融（银行/保险/证券/其他金融）营业收入由 ps.oi 更名为 ps.toi。
  const mapping = hk || !financialTable ? rawMapping : Object.fromEntries(Object.entries(rawMapping).map(([kind, fields]) => {
    const filtered = Object.fromEntries(Object.entries(fields).filter(([, code]) => (Array.isArray(code) ? code : [code])
      .every(item => item.startsWith('m.') || typeCodes.has(item))));
    if (kind === 'income' && !filtered.revenue && typeCodes.has('ps.toi')) {
      filtered.revenue = 'ps.toi';
    }
    return [kind, filtered];
  }));
  const metrics = [];
  for (const kind of kinds) {
    for (const base of Object.values(mapping[kind] || {})) {
      // 映射值可以是「候选字段数组」（见 REPORT_METRICS.income.n_income_attr_p），
      // 数组里的每个候选都要请求，取值时再按顺序选第一个有值的。
      if (Array.isArray(base)) base.forEach(item => metrics.push(reportMetrics.requestCodeOf(item, expression)));
      else metrics.push(reportMetrics.requestCodeOf(base, expression));
    }
  }
  // 已验证的普通股专属科目仍可展示，但不得写成归母合计标准事实。
  if (financialTable && kinds.includes('income') && typeCodes.has('ps.npatoshopc')) metrics.push(reportMetrics.requestCodeOf('ps.npatoshopc', expression));
  if (financialTable && kinds.includes('balance') && typeCodes.has('bs.tetoshopc')) metrics.push(reportMetrics.requestCodeOf('bs.tetoshopc', expression));
  const uniqueMetrics = [...new Set(metrics)];
  if (!uniqueMetrics.length) return null;
  const endpoint = `${market.toLowerCase()}/company/fs/${tableType}`;
  // 三表全量：官方同一接口按指标点菜，单只股票一次最多 128 个指标，
  // 因此除标准核心指标外，再按字典（A股 CAS / 港股 HKFRS 各自一套）分批发全量科目。
  // 两套准则科目不同，字典按市场取，禁止互相套用。
  const standardCodes = new Set(uniqueMetrics);
  const extraBatches = selectionCore ? [] : reportMetrics.requestBatchesOf(market, undefined, tableType, expression)
    .map(batch => batch.filter(code => !standardCodes.has(code)
      && kinds.includes(reportMetrics.statementOfMetricKey(code.replace(/^q\./, '').replace(/\.t(?:_o)?$/, '')))))
    .filter(batch => batch.length);
  const hasBatchMetrics = q => {
    if (!q || typeof q !== 'object') return false;
    return Object.values(flattenMetrics(q)).some(v => v !== null && v !== undefined && v !== '');
  };
  const merged = new Map();
  const batches = [uniqueMetrics, ...extraBatches];
  const responseEvidence = [];
  // 核心批次（标准科目）是否全部成功取齐；selection_core 下这是唯一计划批次。
  // 单批失败不静默写半份标准事实：记录 core_complete=false 后由数据层拒绝落标准层。
  let coreBatchFailed = false;
  for (const [batchIndex, list] of batches.entries()) {
    let batchRows;
    let evidence;
    try {
      ({ rows: batchRows, evidence } = await callEndpointRange(endpoint,
        { stockCodes: [code], metricsList: list }, start, end,
        { dataset: 'stock_financial_reports', targetDate: end, ...options }));
    } catch (error) {
      if (selectionCore && batchIndex === 0 && !isControlError(error)) {
        coreBatchFailed = true;
        continue;
      }
      throw error;
    }
    responseEvidence.push(evidence);
    for (const item of batchRows) {
      // 同一份报告分散在多批响应里，必须按"报告身份"合并，不能按响应顺序拼接。
      // 公告日、币种和财年也是报告身份的一部分；同一报告期有重述或不同币种时不能跨批混拼。
      const key = JSON.stringify([item.date || null, item.standardDate || null, item.reportType || null,
        item.stockCode || null, item.reportDate || null, item.currency || null,
        item.fiscalYear || item.fiscal_year || null]);
      const batchHasData = batchIndex > 0 || hasBatchMetrics(item.q);
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, {
          item: { ...item, q: { ...(item.q || {}) } },
          batches: new Set(batchHasData ? [batchIndex] : []),
        });
      } else {
        prev.item.q = mergeMetricTree(prev.item.q, item.q || {});
        if (batchHasData) prev.batches.add(batchIndex);
      }
    }
  }
  // 原生同比/环比与单季口径分批采集（单批严格 <=128 指标，单批失败不覆盖已有原值与旧对比值）。
  // selection_core 只保核心标准科目，不请求比较值批次。
  const comparisonBatches = (selectionCore || options.skipNativeComparisons)
    ? []
    : reportMetrics.requestComparisonBatchesOf(market, undefined, tableType, expression, kinds);
  let comparisonReturnedBatches = 0;
  for (const list of comparisonBatches) {
    try {
      const { rows: cmpRows, evidence } = await callEndpointRange(endpoint,
        { stockCodes: [code], metricsList: list }, start, end,
        { dataset: 'stock_financial_reports', targetDate: end, ...options });
      responseEvidence.push(evidence);
      if (Array.isArray(cmpRows) && cmpRows.length) {
        comparisonReturnedBatches++;
        for (const item of cmpRows) {
          const key = JSON.stringify([item.date || null, item.standardDate || null, item.reportType || null,
            item.stockCode || null, item.reportDate || null, item.currency || null,
            item.fiscalYear || item.fiscal_year || null]);
          const prev = merged.get(key);
          if (prev) prev.item.q = mergeMetricTree(prev.item.q, item.q || {});
        }
      }
    } catch (_) { /* 失败保留：单批比较值采集失败不中断原值写入 */ }
  }
  const rows = [...merged.values()];
  const requestedMetricCodes = [...new Set([...metrics, ...extraBatches.flat()]
    .map(code => String(code).replace(/^q\./, '').replace(/\.t(?:_o)?$/, '')))]
    .filter(code => /^(bs|ps|cfs)\.[a-z0-9_]+$/.test(code));
  const out = { income: [], balance: [], cashflow: [], indicator: [] };
  // 审计指纹与「本表允许的科目前缀」都按整次采集算一次，供每份报告的四类行复用。
  const audit = financialAuditOf({ endpoint, market, start, end, evidences: responseEvidence });
  const allowedPrefixesByKind = new Map(kinds.map(kind => [kind, allowedStatementPrefixes(kind, mapping)]));
  for (const { item, batches: returnedBatches } of rows) {
    // B2-2：双态覆盖合同，`complete` 旧字段保留兼容，含义等同 full_statements_complete。
    // - core_complete：本次按计划请求的选股核心科目批次是否全部成功取齐（请求级证据）；
    // - full_statements_complete：该报表三表全量字典科目是否完整采集（selection_core 恒为 false）。
    const coreComplete = !coreBatchFailed;
    const fullStatementsComplete = !selectionCore && returnedBatches.size === batches.length;
    const flat = flattenMetrics(item.q || {});
    // 三表原始科目：键形如 bs.ta.t / ps.toi.t / cfs.ncffoa.t，去掉粒度后缀后按代码交给落库层。
    // 只收 bs/ps/cfs（m.* 是衍生指标，由三表算得，不入库）。
    const statementMetrics = {};
    const statementComparisons = { yoy: {}, qoq: {}, single: {}, single_yoy: {}, single_qoq: {} };
    for (const [key, value] of Object.entries(flat)) {
      if (value === null || value === undefined || value === '') continue;
      const numVal = Number(value);
      const match = /^((?:bs|ps|cfs)\.[a-z0-9_]+)\.(t|t_o)$/.exec(key);
      if (match) {
        if (match[2] === expression) statementMetrics[match[1]] = value;
        continue;
      }
      const cmpMatch = /^((?:bs|ps|cfs)\.[a-z0-9_]+)\.t_(y2y|c2c)$/.exec(key);
      if (cmpMatch && Number.isFinite(numVal)) {
        statementComparisons[cmpMatch[2] === 'y2y' ? 'yoy' : 'qoq'][cmpMatch[1]] = numVal;
        continue;
      }
      const singleExpr = hk ? 'c_o' : 'c';
      const singleMatch = /^((?:bs|ps|cfs)\.[a-z0-9_]+)\.(c|c_o|c_y2y|c_c2c)$/.exec(key);
      if (singleMatch && Number.isFinite(numVal)) {
        if (singleMatch[2] === singleExpr) {
          statementComparisons.single[singleMatch[1]] = numVal;
        } else if (singleMatch[2] === 'c_y2y') {
          statementComparisons.single_yoy[singleMatch[1]] = numVal;
        } else if (singleMatch[2] === 'c_c2c') {
          statementComparisons.single_qoq[singleMatch[1]] = numVal;
        }
      }
    }
    const cleanComparisons = Object.fromEntries(
      Object.entries(statementComparisons).filter(([, map]) => Object.keys(map).length > 0)
    );
    // 港股财年不统一（3/6/7 月结束都有），periodEnd 必须用真实期末 date；
    // A 股沿用 standardDate（标准化后的报告期），两者都不拿"今天"顶替。
    const periodEnd = hk ? (isoDate(item.date) || isoDate(item.standardDate)) : (isoDate(item.standardDate) || isoDate(item.date));
    if (!periodEnd) continue;
    const reportPeriodType = periodTypeOfReportType(item.reportType);
    const base = {
      ts_code: tsCode,
      end_date: periodEnd,
      ann_date: isoDate(item.reportDate) || isoDate(item.date),
      f_ann_date: isoDate(item.reportDate) || isoDate(item.date),
      report_type: '1',
      comp_type: '1',
      // 官方报告类型原值留证；港股缺它就记 'unknown'，让上层按"年度未知"处理而不是按月份猜。
      report_period_label: item.reportType || null,
      fiscal_year: item.fiscalYear || item.fiscal_year || null,
      period_type: reportPeriodType || 'unknown',
      currency: item.currency || null,
      // 官方响应未提供经核实的重述标志，不能人为标成未重述。
      update_flag: null,
      source_code: SOURCE,
    };
    for (const kind of kinds) {
      const allowed = allowedPrefixesByKind.get(kind) || new Set();
      const kindMetrics = trimByPrefix(statementMetrics, allowed);
      const kindComparisons = trimComparisonBuckets(cleanComparisons, allowed);
      // 覆盖清单也只留本表实际请求的科目：读端拿它判断「请求了但未披露」，
      // 把别的表的科目带过来会让字段状态判成错误结论，也把每行撑大一个数量级。
      const kindRequested = requestedMetricCodes.filter(codeCode => {
        const prefix = statementMetricPrefix.statementPrefixOf(codeCode);
        return !prefix || allowed.has(prefix);
      });
      const row = {
        ...base,
        __statement_coverage: {
          source: SOURCE,
          market,
          fs_table_type: tableType,
          fs_table_type_evidence: options.fsTableTypeEvidence || null,
          value_basis: hk ? 'source_original_t_o' : 'source_t',
          requested_metric_codes: kindRequested,
          returned_metric_codes: Object.keys(kindMetrics),
          requested_batch_count: batches.length,
          returned_batch_count: returnedBatches.size,
          collection_profile: profile,
          // 双态字段：选股核心批次是否取齐、三表全量是否完整。旧 `complete` 继续等于后者。
          core_complete: coreComplete,
          full_statements_complete: fullStatementsComplete,
          complete: fullStatementsComplete,
          comparison_requested: comparisonBatches.length > 0,
          comparison_complete: comparisonBatches.length > 0 && comparisonReturnedBatches === comparisonBatches.length,
          audit,
        },
        // 三表科目随行返回，落库层据此写宽表；没有科目时不挂空对象，避免污染原始留证。
        ...(Object.keys(kindMetrics).length ? { __statement_metrics: kindMetrics } : {}),
        ...(Object.keys(kindComparisons).length ? { __statement_comparisons: kindComparisons } : {}),
      };
      let filled = 0;
      for (const [field, official] of Object.entries(mapping[kind] || {})) {
        // 候选字段按顺序取第一个非空值；全空才是真的没有这个指标。
        const raw = pickFirstMetric(flat, official, expression);
        const value = raw !== null && PERCENT_FIELDS.has(field) ? raw * 100 : raw;
        row[field] = value;
        if (value !== null) filled += 1;
      }
      // 基础映射全空时，仍须保留字典中已返回的三表科目，不能把部分报告当空结果丢弃。
      const hasStatementMetric = reportMetrics.STATEMENTS.includes(kind)
        && reportMetrics.metricsByStatement(market, kind)
          .some(metric => numberOrNull(kindMetrics[metric.code]) !== null);
      if (filled || hasStatementMetric) out[kind].push(row);
    }
  }
  // 港股：官方 reportType 缺失时，用同一批里已明确标注为 annual 的期末推导财年锚点，
  // 再识别 unknown 的半年报/季报（反馈 #102）。没有可靠 annual 锚点时保持 unknown。
  if (hk) {
    const allRows = [...out.income, ...out.balance, ...out.cashflow];
    const anchors = fiscalYearEndAnchors(allRows.map(row => ({
      periodEnd: row.end_date,
      periodType: row.period_type,
    })));
    if (anchors.length) {
      for (const row of allRows) {
        if (row.period_type !== 'unknown') continue;
        const inferred = inferFinancialPeriodType(row.end_date, anchors);
        if (inferred) row.period_type = inferred;
      }
    }
  }
  return out;
}

// 分红：官方 cn/company/dividend → 现有 stock_dividends 形状（cash_div_tax 为每股税前，已对过真值 28.02423）。
// 港股分红行映射与去重（线上反馈 #298）：同财年/同公告日/同除净日可能有多笔
// （如特别股息 + 末期息），去重键必须包含每股金额、总额与方案原文，否则后一笔覆盖前一笔。
function mapHkDividendRows(rows, tsCode) {
  const unique = new Map();
  let incompleteReason = null;
  for (const row of rows || []) {
    const cash = numberOrNull(row.dividend);
    const amount = numberOrNull(row.dividendAmount);
    const fsEnd = isoDate(row.fsEndDate);
    if (!fsEnd) {
      if ((cash !== null && cash > 0) || (amount !== null && amount > 0)) {
        incompleteReason = 'missing_fiscal_year';
      }
      continue;
    }
    const exDate = isoDate(row.exDate);
    const mappedRow = {
      ts_code: tsCode,
      end_date: fsEnd,
      ann_date: isoDate(row.date),
      imp_ann_date: isoDate(row.date),
      div_proc: exDate ? '实施' : (cash !== null && cash > 0 ? '预案' : '实施'),
      cash_div_tax: cash,
      cash_div: null,
      stk_bo_rate: numberOrNull(row.bonusSharesFromProfit),
      stk_co_rate: numberOrNull(row.bonusSharesFromCapitalReserve),
      record_date: isoDate(row.registerDate),
      ex_date: exDate,
      pay_date: isoDate(row.paymentDate),
      total_cash_amount: amount,
      currency: row.currency || 'HKD',
      content: row.content || null,
      source_code: SOURCE,
    };
    unique.set(
      `${mappedRow.end_date}:${mappedRow.ann_date || ''}:${mappedRow.ex_date || `${mappedRow.pay_date || ''}:${mappedRow.record_date || ''}`}:${mappedRow.div_proc}:${mappedRow.cash_div_tax == null ? '' : mappedRow.cash_div_tax}:${mappedRow.total_cash_amount == null ? '' : mappedRow.total_cash_amount}:${mappedRow.content || ''}`,
      mappedRow
    );
  }
  const outRows = [...unique.values()];
  if (incompleteReason) {
    Object.defineProperty(outRows, '__incompleteCoverage', { value: incompleteReason, enumerable: false });
  }
  return outRows;
}

async function resolveDividendRows({ tsCode, startDate, endDate, options = {} } = {}) {
  const code = stockCodeOf(tsCode);
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!code || !start || !end) return null;
  const hk = isHkCode(tsCode);
  const result = await callEndpointRange(hk ? 'hk/company/dividend' : 'cn/company/dividend', { stockCode: code }, start, end,
    { dataset: 'stock_cash_dividend_facts', targetDate: end, ...options });
  if (hk) {
    // 港股分红接口没有"进度"字段：按是否已定除净日推断实施状态。
    // dividend=0 的行（官方明确"无股息截至期末…"）落成 cash=0 的实施记录，
    // 这正好是年度异常需要的"该财年确实零分红"证据，而不是补 0 猜测。
    return mapHkDividendRows(result.rows, tsCode);
  }
  const mapped = result.rows.map(row => {
    const cashRaw = numberOrNull(row.dividend);
    const amount = numberOrNull(row.dividendAmount);
    // 预案阶段（board_director_plan）官方只给 dividend=0、dividendAmount=null，即"金额未定"。
    // 不能当成"每股派 0 元"落库：0 会被当成已定金额，在现金收益里按权威等级压过备源的真实金额。
    const cash = cashRaw === 0 && amount === null ? null : cashRaw;
    // 现有落库口径是 cash_div_tax(每股) × base_share(万股) × 10000 = 总现金，这里反推 base_share。
    const baseShare = cash && amount ? Number((amount / (cash * 10000)).toFixed(4)) : null;
    return {
      ts_code: tsCode,
      end_date: isoDate(row.fsEndDate),
      ann_date: isoDate(row.date),
      imp_ann_date: isoDate(row.date),
      div_proc: DIVIDEND_STATUS[String(row.status || '')] || String(row.status || ''),
      cash_div_tax: cash,
      cash_div: null,
      stk_bo_rate: numberOrNull(row.bonusSharesFromProfit),
      stk_co_rate: numberOrNull(row.bonusSharesFromCapitalReserve),
      record_date: isoDate(row.registerDate),
      ex_date: isoDate(row.exDate),
      pay_date: isoDate(row.paymentDate),
      base_share: baseShare,
      source_code: SOURCE,
    };
  }).filter(row => row.end_date);
  // 分段拼接后同一事件可能重复出现（预案与实施跨报告期/跨年），按「报告期+公告日+进度」保留一条。
  const unique = new Map();
  for (const row of mapped) unique.set(`${row.end_date}:${row.ann_date || ''}:${row.div_proc || ''}`, row);
  return [...unique.values()];
}

// 指数日线：官方 cn/index/candlestick。现有 index_history 只存日期与收盘价。
async function resolveIndexDaily({ tsCode, startDate, endDate, type = 'normal', market = 'cn' } = {}) {
  // 指数 K 线 type 只接受 normal / total_return；恒指代码是字母（HSI），不按数字代码规则处理。
  const raw = String(tsCode || '').trim();
  const code = /^[A-Za-z]/.test(raw) ? raw.toUpperCase() : stockCodeOf(raw);
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!code || !start || !end) return null;
  const endpoint = market === 'hk' ? 'hk/index/candlestick' : 'cn/index/candlestick';
  const result = await callEndpointRange(endpoint, { stockCode: code, type }, start, end,
    { dataset: 'index_daily', targetDate: end });
  const points = new Map();
  for (const row of result.rows) {
    const date = dashDate(row.date), close = numberOrNull(row.close);
    if (date && close !== null && close > 0) points.set(date, { date, close });
  }
  return [...points.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}



// 指数估值：官方 `cn/index/fundamental` 的 `pe_ttm.mcw` / `pb.mcw` 是总市值加权口径，
// 与站内既有 CSI300 加权 PE 同一口径（2026-10-30 CSI300 = 12.86，等权 ew 是 20.10，不能混用）。
async function resolveIndexValuation({ indexCode, startDate, endDate, market = 'cn', areaCode = 'cn' } = {}) {
  const start = dashDate(startDate), end = dashDate(endDate);
  const code = String(indexCode || '').trim();
  if (!code || !start || !end) return null;
  const endpoint = market === 'hk' ? 'hk/index/fundamental' : 'cn/index/fundamental';
  // cn 额外取 mc_om（A股市值），港股没有该指标。
  const metrics = market === 'hk' ? ['pe_ttm.mcw', 'pb.mcw', 'mc'] : ['pe_ttm.mcw', 'pb.mcw', 'mc', 'mc_om'];
  const result = await callEndpointRange(endpoint, { stockCodes: [code], metricsList: metrics }, start, end,
    { dataset: 'market_index_valuation', targetDate: end });
  const byDay = new Map();
  for (const row of result.rows) {
    const day = dashDate(row.date);
    const pe = numberOrNull(row['pe_ttm.mcw']);
    const pb = numberOrNull(row['pb.mcw']);
    const mc = numberOrNull(row.mc);
    if (!day || (pe === null && pb === null)) continue;
    byDay.set(day, { day, pe, pb, marketCap: mc, raw: row });
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

function nextCalendarDate(isoDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay || ''));
  if (!m) return isoDay;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// 股票/港股日线：官方 `cn|hk/company/candlestick`。
// - adjustment='none'（默认）：type=ex_rights，不复权；现有收盘价链路只认这一口径。
// - adjustment='forward'：type=lxr_fc_rights + adjustForwardDate=nextCalendarDate(end)，比例前复权；
//   反馈 #115/#117/#118 生产实测：上游仅认 lxr_fc_rights（传 forward 会退化为不复权），且
//   adjustForwardDate 按 00:00:00 对比 endDate 23:59:59，相等会报 403，必须取 end 次日以保持跨段因子连续。
//   与不复权收盘价比值生成港股复权因子，绝不写进 market.daily_bars 的收盘价列。
// 单位换算回 Tushare 口径：官方 volume 是股 → 手(/100)，amount 是元 → 千元(/1000)。
async function resolveStockDaily({ tsCode, startDate, endDate, market = 'cn', adjustment = 'none', options = {} } = {}) {
  const resolved = await officialStockCode(tsCode).catch(() => null);
  const code = (typeof resolved === 'string' && resolved) || stockCodeOf(tsCode);
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!code || !start || !end) return null;
  const endpoint = market === 'hk' ? 'hk/company/candlestick' : 'cn/company/candlestick';
  const params = {
    stockCode: code,
    type: adjustment === 'forward' ? 'lxr_fc_rights' : adjustment === 'backward' ? 'lxr_bc_rights' : 'ex_rights',
  };
  if (adjustment === 'forward') params.adjustForwardDate = nextCalendarDate(end);
  if (adjustment === 'backward') params.adjustBackwardDate = start;
  const result = await callEndpointRange(endpoint, params, start, end,
    { dataset: 'market_daily_bars', targetDate: end, ...options });
  const priceAdjust = adjustment === 'forward' ? 'qfq' : adjustment === 'backward' ? 'hfq' : 'none';
  const byDay = new Map();
  for (const row of result.rows) {
    const tradeDate = isoDate(row.date);
    const close = numberOrNull(row.close);
    if (!tradeDate || close === null) continue;
    byDay.set(tradeDate, {
      ts_code: tsCode,
      trade_date: tradeDate,
      open: numberOrNull(row.open),
      high: numberOrNull(row.high),
      low: numberOrNull(row.low),
      close,
      vol: numberOrNull(row.volume) === null ? null : numberOrNull(row.volume) / 100,
      amount: numberOrNull(row.amount) === null ? null : numberOrNull(row.amount) / 1000,
      source_code: SOURCE,
      price_adjust: priceAdjust,
    });
  }
  return [...byDay.values()].sort((a, b) => (a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : 0));
}


// 按需批量日线：官方 candlestick 是单只接口，没有"按交易日取全市场"的批量接口
// （2026-10-31 逐条核对 261 条目录：返回 OHLC 的 6 个接口全部只接受单值 stockCode，
//  带 stockCodes 复数的接口都不返回开高低收）。因此只对"确实需要日线"的证券逐个取，
// 并发受限、失败按只记缺失，交由调用方用原来源补，不把整批打断。
// 串行取数：统一 Guard 对「来源+数据集+业务日」持有咨询锁，同一数据集并发请求会被判为
// DATASET_LOCKED 直接拒绝，这是既有设计（额度记账按数据集分区）。因此这里逐只串行，
// 节奏由 Guard 的最小间隔（官方 28ms/次）控制，不在这里另外并发。
const { ABORT_CODES, isAdapterAbort } = require('../AdapterError');
const DAILY_BATCH_CONCURRENCY = 1;

// 统一理杏仁→内部标准/Tushare 日线单位换算（FIX-16 单一实现）：volume 股->手(/100)，amount 元->千元(/1000)
function toTushareDailyUnits({ volume, amount } = {}) {
  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const v = num(volume);
  const a = num(amount);
  return {
    vol: v == null ? null : v / 100,
    amount: a == null ? null : a / 1000,
  };
}

async function resolveStockDailyBatch({ tsCodes = [], tradeDate, market = 'cn', options = {} } = {}) {
  const list = Array.from(new Set((tsCodes || []).filter(Boolean)));
  const rows = [];
  const missing = [];
  if (!list.length || !tradeDate) return { rows, missing: list };
  for (const group of chunk(list, DAILY_BATCH_CONCURRENCY)) {
    const settled = await Promise.all(group.map(async tsCode => {
      try {
        const got = await resolveStockDaily({ tsCode, startDate: tradeDate, endDate: tradeDate, market, options });
        return { tsCode, rows: got || [] };
      } catch (error) {
        if (isAdapterAbort(error)) throw error;
        return { tsCode, rows: [], error };
      }
    }));
    for (const item of settled) {
      if (item.rows.length) rows.push(...item.rows);
      else missing.push(item.tsCode);
    }
  }
  return { rows, missing };
}

// 宏观：M2 货币供应。官方 `macro/money-supply` 的 `m.m2.t`（月·累积）单位是元，
// 站内 `market.money_supply_monthly.m2_100m_yuan` 是亿元 → /1e8。
// 2026-09 官方 359,628,970,000,000 元 = 3,596,289.7 亿元，与央行口径一致。
async function resolveMoneySupply({ startDate, endDate, areaCode = 'cn' } = {}) {
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!start || !end) return null;
  const result = await callEndpointRange('macro/money-supply', { areaCode, metricsList: ['m.m2.t'] }, start, end,
    { dataset: 'market_money_supply', targetDate: end });
  const byMonth = new Map();
  for (const row of result.rows) {
    const value = numberOrNull(row.m && row.m.m2 && row.m.m2.t);
    const date = dashDate(row.date);
    if (value === null || !date) continue;
    byMonth.set(date.slice(0, 7), { month: date.slice(0, 7), m2: value / 1e8 });
  }
  return [...byMonth.values()].sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
}

// 宏观：中国 10 年期国债收益率。官方 `macro/national-debt` 的 `tcm_y10` 是小数（0.0165 = 1.65%），
// 站内 `market.sovereign_yield_daily.yield_pct` 是百分数点 → ×100。
async function resolveSovereignYield10y({ startDate, endDate, areaCode = 'cn' } = {}) {
  const start = dashDate(startDate), end = dashDate(endDate);
  if (!start || !end) return null;
  const result = await callEndpointRange('macro/national-debt', { areaCode, metricsList: ['tcm_y10'] }, start, end,
    { dataset: 'market_sovereign_yield', targetDate: end });
  const byDay = new Map();
  for (const row of result.rows) {
    const value = numberOrNull(row.tcm_y10);
    const date = dashDate(row.date);
    if (value === null || !date) continue;
    byDay.set(date, { workTime: date, tenYear: value * 100 });
  }
  return [...byDay.values()].sort((a, b) => (a.workTime < b.workTime ? -1 : a.workTime > b.workTime ? 1 : 0));
}

// 股票行业分类（A 股一次返回 sw / sw_2021 / cni，港股返回 hsi 恒生行业分类）：只回原始行，
// 选哪套体系、怎么判级属于领域规则，不在适配层决定。
// 行业分类端点按市场分流：A 股返回申万等多套体系，港股返回恒生行业分类（hsi）。
function industryEndpointOf(tsCode) {
  return isHkCode(tsCode) ? 'hk/company/industries' : 'cn/company/industries';
}

async function resolveIndustryRows({ tsCode, cacheMs, asOfDate } = {}) {
  const resolved = await officialStockCode(tsCode).catch(() => null);
  const code = (typeof resolved === 'string' && resolved) || stockCodeOf(tsCode);
  if (!code) return null;
  const endpoint = industryEndpointOf(tsCode);
  const result = await callEndpoint(endpoint, { stockCode: code, ...(asOfDate ? { date: asOfDate } : {}) },
    { dataset: 'stock_analysis_industry', ...(cacheMs ? { maxAgeMs: cacheMs } : {}) });
  return result.rows;
}

/**
 * 港股公司档案（按代码批量）：`hk/company` 的 stockCodes 用法，一次最多 100 只。
 * 主要拿 `fsTableType`（non_financial / bank / insurance / security / other_financial / reit），
 * 港股财报端点与指标口径按它分流——2026-11-05 实测：银行/保险用 non_financial 的指标名会被判
 * `are invalid fs metrics`，所以类型必须先确认再决定取哪种财报。
 */
async function resolveCompanyProfiles({ codes = [], maxAgeMs = 6 * 60 * 60 * 1000 } = {}) {
  const list = Array.from(new Set((codes || []).map(stockCodeOf).filter(Boolean)));
  if (!list.length) return [];
  const rows = [];
  for (let i = 0; i < list.length; i += 100) {
    const batch = list.slice(i, i + 100);
    const result = await callEndpoint('hk/company', { stockCodes: batch },
      { dataset: 'hk_company_profile', maxAgeMs });
    for (const item of result.rows || []) {
      const bare = String((item && item.stockCode) || '').trim();
      if (!bare) continue;
      rows.push({
        code: `${bare.padStart(5, '0')}.HK`,
        name: (item && item.name) || null,
        fsTableType: (item && item.fsTableType) || null,
        listingStatus: (item && item.listingStatus) || null,
        sharesPerLot: numberOrNull(item && item.sharesPerLot),
        ipoDate: dashDate(item && item.ipoDate),
        source_code: SOURCE,
      });
    }
  }
  return rows;
}

// A 股分类只接受官方公司档案中的代码和交易所均与目标一致的记录。
async function resolveCnCompanyProfiles({ codes = [], maxAgeMs = 6 * 60 * 60 * 1000 } = {}) {
  const targets = new Map();
  for (const input of codes || []) {
    const canonical = String(input || '').trim().toUpperCase();
    const match = /^(\d{6})\.(SH|SZ|BJ)$/.exec(canonical);
    if (match) targets.set(`${match[1]}|${match[2]}`, canonical);
  }
  const bareCodes = [...new Set([...targets.keys()].map(key => key.split('|')[0]))];
  const rows = [];
  for (let i = 0; i < bareCodes.length; i += 100) {
    const result = await callEndpoint('cn/company', { stockCodes: bareCodes.slice(i, i + 100) },
      { dataset: 'stock_financial_reports', maxAgeMs });
    for (const item of result.rows || []) {
      const key = `${String(item.stockCode || '').trim()}|${String(item.exchange || '').trim().toUpperCase()}`;
      const code = targets.get(key);
      if (!code) continue;
      rows.push({ code, name: item.name || null, fsTableType: item.fsTableType || null,
        listingStatus: item.listingStatus || null, ipoDate: dashDate(item.ipoDate), source_code: SOURCE,
        fsTableTypeEvidence: { source_code: SOURCE, raw_record_id: result.rawRecordId || null,
          scope: 'current_company_profile' } });
    }
  }
  return rows;
}

/**
 * 港股通标的清单（2026-11-05 实测确认）：
 * 官方 `hk/company` 支持 `isMutualMarketAhFlag: true` 直接筛出全部互联互通（港股通）标的，
 * 实测单次返回 **666 只**、`total=666`、每条 `mutualMarketFlag=true` 且 `mutualMarkets=["ah"]`，
 * 不需要港交所官方名单文件、也不需要逐只查询。
 * 同时返回每手股数 `sharesPerLot`、财报类型 `fsTableType`、上市状态 `listingStatus`，供选股与财报端点选择使用。
 * 名单按日调整：这里只原样给事实，是否入池由调用方决定（本函数不判断业务用途）。
 */
async function resolveMutualMarketCompanies({ maxAgeMs = 6 * 60 * 60 * 1000 } = {}) {
  const result = await callEndpoint('hk/company', {
    // 实测：不带 stockCodes、不带分页参数时一次返回全部 666 条（total=666），不需要翻页。
    isMutualMarketAhFlag: true,
  }, { dataset: 'hk_mutual_market_universe', maxAgeMs });
  const rows = [];
  const seen = new Set();
  for (const item of result.rows || []) {
    const bare = String((item && item.stockCode) || '').trim();
    if (!bare) continue;
    const canonical = `${bare.padStart(5, '0')}.HK`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    rows.push({
      code: canonical,
      name: (item && item.name) || null,
      // 只认官方明确的互联互通标记；缺失或为 false 都不算港股通标的。
      mutualMarketFlag: item && item.mutualMarketFlag === true,
      mutualMarkets: Array.isArray(item && item.mutualMarkets) ? item.mutualMarkets : [],
      sharesPerLot: numberOrNull(item && item.sharesPerLot),
      fsTableType: (item && item.fsTableType) || null,
      listingStatus: (item && item.listingStatus) || null,
      // 上市日按标准层习惯给 YYYY-MM-DD（isoDate 是紧凑格式，别混用）。
      ipoDate: dashDate(item && item.ipoDate),
      source_code: SOURCE,
    });
  }
  return rows;
}

/**
 * 指数成分股（港股恒生成分）：官方 `hk/index/constituents`。
 * 参数名虽写 stockCodes，实际传的是**指数代码**，日期为可选；
 * 2026-11-05 生产实测：`{stockCodes:['HSI'], date:'2026-11-04'}` 返回
 * `[{stockCode:'HSI', constituents:[{stockCode:'00001', stockName:{cmn_hans_cn:'长和'}}...]}]`。
 * 只输出规范代码（补足 5 位 + `.HK`）与名称，不写库、不判断业务用途。
 */
async function resolveIndexConstituents({ indexCode, date } = {}) {
  const code = String(indexCode || '').trim().toUpperCase();
  if (!code) return null;
  const day = dashDate(date);
  const result = await callEndpoint('hk/index/constituents', {
    stockCodes: [code], ...(day ? { date: day } : {}),
    // 成分按日调整，同一业务日反复跑任务不该重复消耗配额：6 小时内复用同一响应。
  }, { dataset: 'hk_index_constituents', targetDate: day || undefined, maxAgeMs: 6 * 60 * 60 * 1000 });
  const rows = [];
  const seen = new Set();
  for (const batch of result.rows || []) {
    for (const item of (batch && batch.constituents) || []) {
      const bare = String((item && item.stockCode) || '').trim();
      if (!bare) continue;
      const canonical = `${bare.padStart(5, '0')}.HK`;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      const names = (item && item.stockName) || {};
      rows.push({ code: canonical, name: names.cmn_hans_cn || names.cmn_hant_hk || names.en || null, source_code: SOURCE });
    }
  }
  return rows;
}

// 官方证券代码走统一身份映射，业务不得自己拼后缀。// 官方供应商代码：标识层可能返回标识行对象，也可能是字符串；
// 这里统一收敛成纯代码，避免把对象塞进请求体（会被上游判为 400 ValidationError）。
async function officialStockCode(canonicalCode) {
  const resolved = await resolveProviderIdentifier({ canonicalCode, sourceCode: SOURCE, identifierType: 'stock_code' });
  if (resolved && typeof resolved === 'object') {
    return resolved.identifier_value || resolved.identifierValue || null;
  }
  return resolved || null;
}

// 将官方 `cn/company/profile` 单行映射为项目统一实际控制人对象（含 source_code: 'lixinger_official'）。
// 该接口不提供持股比例（hold_ratio 留空，禁止臆造），保留原始 actualControllerTypes 供后续审计。
function mapCnActualControllerType(name, types) {
  const text = String(name || '');
  const list = (Array.isArray(types) ? types : (types ? [types] : []))
    .map(item => String(item || '').trim())
    .filter(Boolean);
  const joined = `${text} ${list.join(' ')}`;
  if (/无实际控制人|no_actual_controller|none/i.test(joined)) return '无实际控制人';
  if (/国资|财政部|人民政府|国有资产|国务院|sasac|state|government/i.test(joined)) return '国资';
  if (/自然人|individual|person/i.test(list.join(' ')) || /^[\u4e00-\u9fa5·]{2,6}$/.test(text)) return '自然人';
  if (list.length) return list[0];
  return text ? '企业或机构' : '';
}

function mapCnActualController(item, { canonicalCode = null, rawRecordId = null } = {}) {
  const rawName = String((item && item.actualControllerName) || '').trim();
  const controllerTypes = (Array.isArray(item && item.actualControllerTypes)
    ? item.actualControllerTypes
    : (item && item.actualControllerTypes ? [item.actualControllerTypes] : []))
    .map(t => String(t || '').trim())
    .filter(Boolean);
  // 反馈 F-05：上游只给「无实际控制人」类型（含官方枚举 none）、名称为空时也要作为有效事实产出，
  // 不能因为名称为空当成没有数据而丢弃。
  const noControllerByType = controllerTypes.some(t => /^(无实际控制人|no_actual_controller|none)$/i.test(String(t).trim()));
  const name = rawName || (noControllerByType ? '无实际控制人' : '');
  if (!name) return null;
  return {
    code: canonicalCode || null,
    name,
    type: noControllerByType ? '无实际控制人' : mapCnActualControllerType(name, controllerTypes),
    controller_types: controllerTypes,
    hold_ratio: null,
    source: '理杏仁官方',
    source_code: SOURCE,
    province: (item && item.province) || null,
    city: (item && item.city) || null,
    company_name: (item && item.companyName) || null,
    raw_record_id: rawRecordId || null,
  };
}

/**
 * A 股实际控制人批量获取：`cn/company/profile`（经统一 `lixingerOfficial.callEndpoint` 走守卫与留证）。
 * 本函数只负责批量拉取与字段映射，不写库、不挂载定时任务，供后续回填/同步入口复用。
 */
async function resolveCnActualControllers({ codes = [], maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const targetsByBare = new Map();
  for (const input of codes || []) {
    const canonical = String(input || '').trim().toUpperCase();
    const match = /^(\d{6})\.(SH|SZ|BJ)$/.exec(canonical);
    if (!match) continue;
    const bare = match[1];
    if (!targetsByBare.has(bare)) targetsByBare.set(bare, []);
    const list = targetsByBare.get(bare);
    if (!list.includes(canonical)) list.push(canonical);
  }
  const bareCodes = [...targetsByBare.keys()];
  if (!bareCodes.length) return [];
  const rows = [];
  for (let i = 0; i < bareCodes.length; i += VALUATION_CHUNK) {
    const result = await callEndpoint('cn/company/profile', { stockCodes: bareCodes.slice(i, i + VALUATION_CHUNK) },
      { dataset: 'stock_actual_controller', maxAgeMs });
    for (const item of result.rows || []) {
      const bare = String((item && item.stockCode) || '').trim();
      const matchedCodes = targetsByBare.get(bare) || [];
      // 仅在 6 位代码能唯一映射回目标规范代码时产出，避免跨交易所误归属。
      if (matchedCodes.length !== 1) continue;
      const mapped = mapCnActualController(item, {
        canonicalCode: matchedCodes[0],
        rawRecordId: result.rawRecordId || null,
      });
      if (mapped) rows.push(mapped);
      else if (item && (item.companyName || item.name)) {
        // 反馈 F-05（第二轮）：只有画像本身有公司信息（公司名）时，「没有控制人字段」才算明确尚未披露；
        // 只有股票代码的空壳记录不足以证明已披露或未披露，不得据此标 not_disclosed。
        rows.push({
          code: matchedCodes[0], name: '', type: '', controller_types: [], hold_ratio: null,
          source: '理杏仁官方', source_code: SOURCE, status: 'not_disclosed',
          province: (item && item.province) || null, city: (item && item.city) || null,
          company_name: (item && item.companyName) || null, raw_record_id: result.rawRecordId || null,
        });
      }
    }
  }
  return rows;
}

module.exports = {
  SOURCE,
  CONTROL_ERROR_CODES,
  MAX_RANGE_YEARS,
  rangeChunks,
  mergeMetricTree,
  stockCodeOf,
  REPORT_METRICS,
  pickFirstMetric,
  VALUATION_METRICS,
  fillStaticPe,
  officialStockCode,
  resolveAnnualNetProfits,
  resolveDividendRows,
  mapHkDividendRows,
  resolveFinancialReports,
  resolveIndexDaily,
  resolveIndustryRows,
  resolveIndexConstituents,
  resolveMutualMarketCompanies,
  resolveCompanyProfiles,
  resolveCnCompanyProfiles,
  mapCnActualController,
  resolveCnActualControllers,
  resolveIndexValuation,
  resolveMoneySupply,
  resolveSovereignYield10y,
  resolveStockDaily,
  resolveStockDailyBatch,
  resolveValuationRows,
  resolveValuationRowsDetailed,
  resolveValuationSeries,
  resolveValuationSeriesDetailed,
  isHkCode,
  CN_FUNDAMENTAL_ENDPOINTS,
  cnFundamentalEndpointOf,
  industryEndpointOf,
  periodTypeOfReportType,
  HK_REPORT_METRICS,
  HK_VALUATION_METRICS,
  toTushareDailyUnits,
};

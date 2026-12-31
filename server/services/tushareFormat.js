// Tushare 响应格式化与基础严格校验纯工具（零 I/O，服务层与数据层可共用）。
function tsRows(data) {
  if (!data || !Array.isArray(data.items)) return [];
  const fields = data.fields || [];
  return data.items.map((it) => { const o = {}; fields.forEach((f, i) => o[f] = it[i]); return o; });
}

function tsDateStr(d) {
  const cn = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return '' + cn.getUTCFullYear() + p(cn.getUTCMonth() + 1) + p(cn.getUTCDate());
}

// 统一日期格式为 YYYY-MM-DD：上游 trade_date 是 20230101，行情源多是横线格式。
function normDate(s) {
  const text = String(s == null ? '' : s);
  if (/^\d{8}$/.test(text)) return text.slice(0, 4) + '-' + text.slice(4, 6) + '-' + text.slice(6, 8);
  return text;
}

const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

// 严格有限数值解析：拒绝 null/undefined/boolean/array/object/空串/纯空格/十六进制/Infinity。
function parseStrictFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || Array.isArray(value)) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !STRICT_NUM_RE.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function parseStrictPositiveNumber(value) {
  const num = parseStrictFiniteNumber(value);
  return num !== null && num > 0 ? num : null;
}

// 严格日期校验：仅接受恰好 YYYYMMDD 或 YYYY-MM-DD（或完整 ISO 时间前缀），严禁截断 '20200102wrong'。
function strictYmd(value, { allowIsoTimestamp = false } = {}) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  let digits = null;
  if (/^\d{8}$/.test(raw)) {
    digits = raw;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    digits = raw.replace(/-/g, '');
  } else if (allowIsoTimestamp && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(raw)) {
    digits = raw.slice(0, 10).replace(/-/g, '');
  }
  if (!digits) return null;
  const y = Number(digits.slice(0, 4));
  const m = Number(digits.slice(4, 6));
  const d = Number(digits.slice(6, 8));
  if (m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return digits;
}

// 上游 HTTP 状态与错误码唯一分类规则（F-08）：
// 明确的 HTTP 429 永远最高优先为 RATE_LIMIT，严禁被响应正文中的“permission”等词覆盖；
// 同理 401/403 优先于正文模糊关键词。
function classifyTushareUpstreamError(payload, statusCode, apiName) {
  const code = payload && payload.code;
  const message = String(payload && (payload.msg || payload.message) || `Tushare HTTP ${statusCode || 'error'}`);
  if (statusCode === 429) {
    return { code: 'RATE_LIMIT', errorType: 'rate_limit', message, upstreamCode: code };
  }
  if (statusCode === 401 || code === 401 || code === 40101) {
    return { code: 'AUTH_ERROR', errorType: 'permission', message, upstreamCode: code };
  }
  if (statusCode === 403 || code === 2002) {
    return { code: 'PERMISSION_DENIED', errorType: 'permission', message, upstreamCode: code };
  }
  if (/当日|每日|当天|日频|今日.*次数|次数.*耗尽|额度.*耗尽|配额.*耗尽|daily.*quota|daily.*limit/i.test(message)) {
    return { code: 'QUOTA_EXHAUSTED', errorType: 'rate_limit', message, upstreamCode: code };
  }
  if (code === 40203 || /429|每分钟最多访问|频率|频次|限速|配额|rate.?limit|quota/i.test(message)) {
    return { code: 'RATE_LIMIT', errorType: 'rate_limit', message, upstreamCode: code };
  }
  if (/token\s*(无效|错误|不对)|无效 token|invalid token|token is invalid/i.test(message)) {
    return { code: 'AUTH_ERROR', errorType: 'permission', message, upstreamCode: code };
  }
  if (/权限|permission|积分不足|没有接口|无权限/i.test(message)) {
    return { code: 'PERMISSION_DENIED', errorType: 'permission', message, upstreamCode: code };
  }
  if (/参数|parameter|invalid/i.test(message)) {
    return { code: 'INVALID_PARAMETER', errorType: 'non_retryable', message, upstreamCode: code };
  }
  return {
    code: statusCode >= 500 ? 'UPSTREAM_5XX' : 'UPSTREAM_ERROR',
    errorType: statusCode >= 500 ? 'network' : 'upstream',
    message,
    upstreamCode: code,
  };
}

function isNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function rowToObject(fields, row) {
  const obj = {};
  for (let i = 0; i < fields.length; i += 1) obj[fields[i]] = row[i];
  return obj;
}

function matchesTushareDateRange(obj, params) {
  if (!params || typeof params !== 'object') return true;
  if (params.period) {
    const reqPeriod = strictYmd(params.period);
    const gotEnd = strictYmd(obj.end_date);
    if (!reqPeriod || !gotEnd || gotEnd !== reqPeriod) return false;
  }
  const dateFields = ['trade_date', 'cal_date', 'end_date', 'ann_date', 'ipo_date', 'change_date', 'publish_date'];
  for (const df of dateFields) {
    if (Object.prototype.hasOwnProperty.call(obj, df) && obj[df] !== null && obj[df] !== undefined && String(obj[df]).trim() !== '') {
      if (!strictYmd(obj[df])) return false;
    }
  }
  if (params.trade_date) {
    const reqTd = strictYmd(params.trade_date);
    const gotTd = strictYmd(obj.trade_date);
    if (!reqTd || !gotTd || gotTd !== reqTd) return false;
  }
  if (params.end_date && !params.start_date) {
    const reqEnd = strictYmd(params.end_date);
    const gotEnd = strictYmd(obj.end_date);
    if (!reqEnd || !gotEnd || gotEnd !== reqEnd) return false;
  }
  if (params.start_date || params.end_date) {
    const rangeField = ['trade_date', 'cal_date', 'ipo_date', 'end_date'].find(k => Object.prototype.hasOwnProperty.call(obj, k));
    if (rangeField) {
      const got = strictYmd(obj[rangeField]);
      if (!got) return false;
      if (params.start_date && got < strictYmd(params.start_date)) return false;
      if (params.end_date && got > strictYmd(params.end_date)) return false;
    }
  }
  return true;
}

const KNOWN_STRICT_TUSHARE_APIS = new Set([
  'trade_cal', 'stock_basic', 'daily', 'daily_basic', 'adj_factor',
  'income', 'income_vip', 'balancesheet', 'balancesheet_vip',
  'cashflow', 'cashflow_vip', 'fina_indicator', 'fina_indicator_vip',
  'forecast', 'dividend', 'rt_min', 'new_share',
  'cb_basic', 'cb_daily', 'cb_issue', 'cb_price_chg',
  'index_daily', 'index_member_all', 'top10_cb_holders', 'pledge_stat',
]);

// 全部 25 个已登记 Tushare 接口的唯一业务有效性校验（主动探测与正常业务请求共用，F-01）。
function isValidTushareRow(apiName, obj, params = null) {
  if (params && params.ts_code) {
    if (!Object.prototype.hasOwnProperty.call(obj, 'ts_code')) return false;
    // F-01：批量请求 ts_code 为逗号分隔多只证券，解析成集合后逐行判定归属，严禁整串等值比较。
    const requestedCodes = new Set(
      String(params.ts_code).split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    );
    const gotCode = String(obj.ts_code || '').trim().toUpperCase();
    if (!gotCode || (requestedCodes.size && !requestedCodes.has(gotCode))) return false;
  }
  if (!matchesTushareDateRange(obj, params)) return false;
  switch (apiName) {
    case 'trade_cal':
      return strictYmd(obj.cal_date) !== null
        && obj.is_open !== null && obj.is_open !== undefined
        && !Array.isArray(obj.is_open) && typeof obj.is_open !== 'boolean'
        && (String(obj.is_open).trim() === '0' || String(obj.is_open).trim() === '1');
    case 'stock_basic':
      return isNonEmptyText(obj.name) && isNonEmptyText(obj.list_status);
    case 'daily':
    case 'index_daily':
    case 'cb_daily':
      return parseStrictPositiveNumber(obj.close) !== null;
    case 'rt_min':
      return isNonEmptyText(obj.time) && parseStrictPositiveNumber(obj.close) !== null;
    case 'adj_factor':
      return parseStrictPositiveNumber(obj.adj_factor) !== null;
    case 'daily_basic':
      return parseStrictPositiveNumber(obj.total_mv) !== null
        && (obj.pb === null || obj.pb === undefined || parseStrictFiniteNumber(obj.pb) !== null);
    case 'income':
    case 'income_vip':
      return isNonEmptyText(obj.ts_code)
        && parseStrictFiniteNumber(obj.total_revenue) !== null
        && parseStrictFiniteNumber(obj.n_income_attr_p) !== null;
    case 'balancesheet':
    case 'balancesheet_vip':
      return isNonEmptyText(obj.ts_code)
        && parseStrictPositiveNumber(obj.total_assets) !== null
        && parseStrictFiniteNumber(obj.total_liab) !== null;
    case 'cashflow':
    case 'cashflow_vip':
      return isNonEmptyText(obj.ts_code)
        && parseStrictFiniteNumber(obj.n_cashflow_act) !== null;
    case 'fina_indicator':
    case 'fina_indicator_vip':
      return isNonEmptyText(obj.ts_code)
        && (parseStrictFiniteNumber(obj.roe) !== null || parseStrictFiniteNumber(obj.roa) !== null);
    case 'forecast':
      return isNonEmptyText(obj.type);
    case 'dividend':
      return isNonEmptyText(obj.div_proc) && (strictYmd(obj.ann_date) !== null || strictYmd(obj.end_date) !== null);
    case 'new_share':
      return isNonEmptyText(obj.ts_code) && isNonEmptyText(obj.name) && strictYmd(obj.ipo_date) !== null;
    case 'cb_basic':
      return isNonEmptyText(obj.bond_short_name) && isNonEmptyText(obj.stk_code);
    case 'cb_issue':
      return parseStrictPositiveNumber(obj.issue_size) !== null;
    case 'cb_price_chg':
      return parseStrictPositiveNumber(obj.convert_price_initial) !== null
        || parseStrictPositiveNumber(obj.convertprice_aft) !== null;
    case 'index_member_all':
      return isNonEmptyText(obj.l1_code) && isNonEmptyText(obj.l1_name)
        && (!params || !params.is_new || String(obj.is_new || '').trim().toUpperCase() === String(params.is_new).trim().toUpperCase());
    case 'top10_cb_holders':
      return parseStrictPositiveNumber(obj.holder_rank) !== null && isNonEmptyText(obj.holder_name)
        && (parseStrictPositiveNumber(obj.hold_amount) !== null || parseStrictPositiveNumber(obj.hold_ratio) !== null);
    case 'pledge_stat': {
      const cnt = parseStrictFiniteNumber(obj.pledge_count);
      return cnt !== null && cnt >= 0
        && (parseStrictPositiveNumber(obj.total_share) !== null || parseStrictFiniteNumber(obj.pledge_ratio) !== null);
    }
    default:
      return false;
  }
}

function validateTusharePayload(apiName, data, params = null) {
  if (!data || typeof data !== 'object') return { ok: false, code: 'EMPTY_DATA', message: `Tushare ${apiName} 未返回有效数据集` };
  const fields = Array.isArray(data.fields) ? data.fields : [];
  const items = Array.isArray(data.items) ? data.items : [];
  if (!fields.length || !items.length) return { ok: false, code: 'EMPTY_DATA', message: `Tushare ${apiName} 返回空数据，不能作为恢复证据` };
  if (items.some(row => !Array.isArray(row) || row.length !== fields.length)) {
    return { ok: false, code: 'INVALID_RESPONSE', message: `Tushare ${apiName} 数据列数不一致` };
  }
  if (!KNOWN_STRICT_TUSHARE_APIS.has(apiName)) {
    // 非探测白名单接口无法做字段级恢复保证时，交由上层按需处理（不阻断未知业务接口，但不放宽白名单 25 项）。
    return { ok: false, code: 'NO_VALIDATOR', message: `Tushare ${apiName} 未登记严格恢复校验规则` };
  }
  const hasValidRow = items.some(row => isValidTushareRow(apiName, rowToObject(fields, row), params));
  if (!hasValidRow) {
    return { ok: false, code: 'INVALID_RESPONSE', message: `Tushare ${apiName} 未返回匹配请求且数值有效的业务数据` };
  }
  return { ok: true };
}

// 规范推断 A 股 6 位代码对应唯一交易所后缀；非规范或港股返回 null。
function expectedCnExchangeOfBare(bare) {
  const code = String(bare || '').trim();
  if (/^6\d{5}$/.test(code)) return 'SH';
  if (/^(00|30)\d{4}$/.test(code)) return 'SZ';
  if (/^(43|83|87|92)\d{4}$/.test(code)) return 'BJ';
  return null;
}

// 严格匹配理杏仁返回的股票代码与交易所身份（拒绝数组/对象/错市场/错交易所，F-02）。
function matchesLixingerCodeWithExchange(endpointKey, rowCodeRaw, targetCodesRaw) {
  if (typeof rowCodeRaw !== 'string') return false;
  const raw = rowCodeRaw.trim().toUpperCase();
  if (!raw) return false;
  const isHk = String(endpointKey || '').startsWith('hk/');
  const targets = Array.isArray(targetCodesRaw) ? targetCodesRaw : [];
  if (!targets.length) return false;

  const gotMatch = /^([A-Z0-9]+)(?:\.([A-Z]+))?$/.exec(raw);
  if (!gotMatch) return false;
  const gotBare = gotMatch[1];
  const gotEx = gotMatch[2] || null;
  if (isHk) {
    if (gotEx && gotEx !== 'HK') return false;
    return targets.some(t => {
      const s = String(t || '').trim().toUpperCase();
      const tm = /^(\d{1,5})(?:\.HK)?$/.exec(s);
      return Boolean(tm && tm[1].padStart(5, '0') === gotBare.padStart(5, '0'));
    });
  }
  if (!['SH', 'SZ', 'BJ'].includes(expectedCnExchangeOfBare(gotBare))) return false;
  const requiredEx = expectedCnExchangeOfBare(gotBare);
  if (gotEx && gotEx !== requiredEx) return false;
  return targets.some(t => {
    const s = String(t || '').trim().toUpperCase();
    const tm = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(s);
    if (!tm) return false;
    const tBare = tm[1];
    const tEx = tm[2] || expectedCnExchangeOfBare(tBare);
    return tBare === gotBare && (!gotEx || gotEx === tEx);
  });
}

module.exports = {
  tsRows,
  tsDateStr,
  normDate,
  parseStrictFiniteNumber,
  parseStrictPositiveNumber,
  strictYmd,
  classifyTushareUpstreamError,
  KNOWN_STRICT_TUSHARE_APIS,
  isValidTushareRow,
  validateTusharePayload,
  expectedCnExchangeOfBare,
  matchesLixingerCodeWithExchange,
};

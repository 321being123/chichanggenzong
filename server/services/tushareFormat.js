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
// 当 allowIsoTimestamp=true 时支持 PostgreSQL 返回的 JS Date 对象，统一按上海业务日（UTC+8）换算。
function strictYmd(value, { allowIsoTimestamp = false } = {}) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()) || !allowIsoTimestamp) return null;
    return tsDateStr(value);
  }
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  let digits = null;
  let isoHasTz = false;
  if (/^\d{8}$/.test(raw)) {
    digits = raw;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    digits = raw.replace(/-/g, '');
  } else if (allowIsoTimestamp && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.test(raw)) {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(raw);
    const hh = Number(m[2]), mm = Number(m[3]), ss = m[4] ? Number(m[4]) : 0;
    if (hh > 23 || mm > 59 || ss > 59) return null;
    digits = m[1].replace(/-/g, '');
    isoHasTz = Boolean(m[5]);
  }
  if (!digits) return null;
  const y = Number(digits.slice(0, 4));
  const m = Number(digits.slice(4, 6));
  const d = Number(digits.slice(6, 8));
  if (m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  if (isoHasTz) {
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    return tsDateStr(parsed);
  }
  return digits;
}

// 严格日期时间校验（供 rt_min 的 time 字段使用）：支持 'YYYY-MM-DD HH:mm(:ss)?'、ISO 时间戳与 Date 对象。
function strictDateTime(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const cn = new Date(value.getTime() + 8 * 3600 * 1000);
    const p = n => String(n).padStart(2, '0');
    const ymd = '' + cn.getUTCFullYear() + p(cn.getUTCMonth() + 1) + p(cn.getUTCDate());
    return { ymd, key: `${ymd} ${p(cn.getUTCHours())}:${p(cn.getUTCMinutes())}:${p(cn.getUTCSeconds())}` };
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(raw);
  if (!m) return null;
  const baseYmd = strictYmd(m[1]);
  if (!baseYmd) return null;
  const hh = Number(m[2]), mm = Number(m[3]), ss = m[4] ? Number(m[4]) : 0;
  if (hh > 23 || mm > 59 || ss > 59) return null;
  if (m[5]) {
    const parsed = new Date(`${m[1]}T${m[2]}:${m[3]}:${String(ss).padStart(2, '0')}${m[5]}`);
    if (Number.isNaN(parsed.getTime())) return null;
    return strictDateTime(parsed);
  }
  const p = n => String(n).padStart(2, '0');
  return { ymd: baseYmd, key: `${baseYmd} ${p(hh)}:${p(mm)}:${p(ss)}` };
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
    const gotTd = Object.prototype.hasOwnProperty.call(obj, 'trade_date')
      ? strictYmd(obj.trade_date)
      : (Object.prototype.hasOwnProperty.call(obj, 'time') ? ((strictDateTime(obj.time) || {}).ymd || null) : null);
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
    case 'rt_min': {
      const dt = strictDateTime(obj.time);
      if (!dt) return false;
      if (params && params.trade_date) {
        const reqTd = strictYmd(params.trade_date);
        if (!reqTd || dt.ymd !== reqTd) return false;
      }
      return parseStrictPositiveNumber(obj.close) !== null;
    }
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

function canonicalScalar(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = parseStrictFiniteNumber(value);
  if (num !== null) return `n:${num}`;
  return `s:${String(value).trim()}`;
}

// 按全部 25 个已登记 Tushare 接口的合法多行语义生成业务唯一键（F-01）。
// - 行情/日估值/复权因子：(ts_code, trade_date)
// - top10_cb_holders：同一报告期允许 10 名不同持有人，键含 holder_rank
// - cb_price_chg：同一转债允许多次调价，键含 change_date / ann_date / publish_date
// - 三表/财务指标/预告/分红/指数成分：纳入各自合法多行区分列
// - 若调用方仅请求无身份列的极简投影（如 fields='close'），返回空串代表跳过键去重
function tushareRowKey(apiName, obj) {
  const txt = v => (v === null || v === undefined ? '' : String(v).trim().toUpperCase());
  const ymd = v => strictYmd(v) || '';
  const code = txt(obj && obj.ts_code);
  switch (apiName) {
    case 'trade_cal': {
      const cal = ymd(obj && obj.cal_date);
      return cal ? `${txt(obj && obj.exchange)}|${cal}` : '';
    }
    case 'stock_basic':
    case 'cb_basic':
      return code;
    case 'daily':
    case 'daily_basic':
    case 'adj_factor':
    case 'index_daily':
    case 'cb_daily': {
      const td = ymd(obj && obj.trade_date);
      return code && td ? `${code}|${td}` : '';
    }
    case 'rt_min': {
      if (!code) return '';
      const dt = obj && obj.time != null ? strictDateTime(obj.time) : null;
      return dt ? `${code}|${dt.key}` : code;
    }
    case 'income':
    case 'income_vip':
    case 'balancesheet':
    case 'balancesheet_vip':
    case 'cashflow':
    case 'cashflow_vip': {
      const end = ymd(obj && obj.end_date);
      if (!code && !end) return '';
      return [code, end, ymd(obj && obj.ann_date), txt(obj && obj.report_type), txt(obj && obj.comp_type), txt(obj && obj.update_flag)].join('|');
    }
    case 'fina_indicator':
    case 'fina_indicator_vip': {
      const end = ymd(obj && obj.end_date);
      if (!code && !end) return '';
      return [code, end, ymd(obj && obj.ann_date), txt(obj && obj.update_flag)].join('|');
    }
    case 'forecast': {
      const end = ymd(obj && obj.end_date);
      if (!code && !end) return '';
      return [code, end, ymd(obj && obj.ann_date), txt(obj && obj.type)].join('|');
    }
    case 'dividend': {
      const end = ymd(obj && obj.end_date);
      const ann = ymd(obj && obj.ann_date);
      if (!code && !end && !ann) return '';
      return [code, end, ann, ymd(obj && obj.ex_date), txt(obj && obj.div_proc), ymd(obj && obj.record_date)].join('|');
    }
    case 'new_share': {
      const ipo = ymd(obj && obj.ipo_date);
      return code && ipo ? `${code}|${ipo}` : code;
    }
    case 'cb_issue': {
      const ann = ymd(obj && obj.ann_date);
      return code ? (ann ? `${code}|${ann}` : code) : '';
    }
    case 'cb_price_chg': {
      if (!code) return '';
      const chg = ymd(obj && obj.change_date);
      const ann = ymd(obj && obj.ann_date);
      const pub = ymd(obj && obj.publish_date);
      return chg || ann || pub ? [code, chg, ann, pub].join('|') : '';
    }
    case 'index_member_all': {
      const l1 = txt(obj && obj.l1_code);
      if (!l1 && !code) return '';
      return [l1, txt(obj && obj.l2_code), txt(obj && obj.l3_code), code, ymd(obj && obj.in_date), ymd(obj && obj.out_date), txt(obj && obj.is_new)].join('|');
    }
    case 'top10_cb_holders': {
      const end = ymd(obj && obj.end_date);
      const rank = parseStrictFiniteNumber(obj && obj.holder_rank);
      if (!code && rank === null) return '';
      return [code, end, rank === null ? '' : String(rank)].join('|');
    }
    case 'pledge_stat': {
      const end = ymd(obj && obj.end_date);
      return code && end ? `${code}|${end}` : code;
    }
    default: {
      const td = ymd(obj && obj.trade_date) || ymd(obj && obj.end_date) || ymd(obj && obj.ann_date) || ymd(obj && obj.ipo_date);
      return code && td ? `${code}|${td}` : code;
    }
  }
}

function tushareRowSignature(obj, ignoredKeys = new Set(['source_code', 'ingested_at'])) {
  const keys = Object.keys(obj || {}).filter(k => !ignoredKeys.has(k)).sort();
  return JSON.stringify(keys.map(k => [k, canonicalScalar(obj[k])]));
}

// 逐行过滤有效 Tushare 行，并按业务唯一键执行幂等去重；
// 同键同值保留 1 条，同键异值（冲突）全部丢弃，严禁按响应顺序选胜者（F-01）。
function filterValidTushareRows(apiName, rows, params = null, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const allowMissingTime = Boolean(options.allowMissingTime && apiName === 'rt_min');
  const requestedCodes = params && params.ts_code
    ? new Set(String(params.ts_code).split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
    : null;
  const reqTd = params && params.trade_date ? strictYmd(params.trade_date) : null;
  const keptByKey = new Map();
  const sigByKey = new Map();
  const unkeyedRows = [];
  const conflictedKeys = new Set();
  let rejectedCount = 0;

  for (const row of list) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) { rejectedCount += 1; continue; }
    let valid = false;
    if (allowMissingTime && (row.time === undefined || row.time === null)) {
      const gotCode = String(row.ts_code || '').trim().toUpperCase();
      valid = Boolean(gotCode && (!requestedCodes || !requestedCodes.size || requestedCodes.has(gotCode)) && parseStrictPositiveNumber(row.close) !== null);
    } else {
      valid = isValidTushareRow(apiName, row, params);
      if (valid && reqTd && apiName === 'rt_min' && row.time != null) {
        const dt = strictDateTime(row.time);
        valid = Boolean(dt && dt.ymd === reqTd);
      }
    }
    if (!valid) { rejectedCount += 1; continue; }
    const key = tushareRowKey(apiName, row);
    if (!key) {
      // 调用方仅查询无身份列的极简投影（如 fields='close' 的认证证据探测），保留合法行但不参与跨行键冲突判定。
      unkeyedRows.push(row);
      continue;
    }
    if (conflictedKeys.has(key)) { rejectedCount += 1; continue; }
    const sig = tushareRowSignature(row);
    if (!keptByKey.has(key)) {
      keptByKey.set(key, row);
      sigByKey.set(key, sig);
    } else if (sigByKey.get(key) !== sig) {
      keptByKey.delete(key);
      sigByKey.delete(key);
      conflictedKeys.add(key);
      rejectedCount += 2;
    } else {
      rejectedCount += 1;
    }
  }
  return { rows: [...keptByKey.values(), ...unkeyedRows], rejectedCount, conflictedKeys: [...conflictedKeys] };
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
  const filtered = filterValidTushareRows(apiName, items.map(row => rowToObject(fields, row)), params);
  if (!filtered.rows.length) {
    return { ok: false, code: 'INVALID_RESPONSE', message: `Tushare ${apiName} 未返回匹配请求且无冲突的有效业务数据` };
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
  strictDateTime,
  classifyTushareUpstreamError,
  KNOWN_STRICT_TUSHARE_APIS,
  isValidTushareRow,
  filterValidTushareRows,
  validateTusharePayload,
  expectedCnExchangeOfBare,
  matchesLixingerCodeWithExchange,
};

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

module.exports = {
  tsRows,
  tsDateStr,
  normDate,
  parseStrictFiniteNumber,
  parseStrictPositiveNumber,
  strictYmd,
  classifyTushareUpstreamError,
};

// 过期临时熔断的主动恢复探测服务。
// 场景：多人共用 Tushare / 理杏仁 Token 时，第三方触发的 1 分钟/2 秒限流会在本站
// 开启 ops.external_circuits（state='open' + recover_at）；若后续没有业务请求再次调用
// 同一接口，被动恢复会让熔断和告警长期悬挂。
// 严格恢复不变量（F-01 / F-02）：
//   1. 未登记专属探针的具体接口一律跳过，禁止用其他接口（如 trade_cal）冒充恢复证据；
//   2. 空数据、data:null、缺少必需字段或结构异常必须在 Guard 认定成功前抛错，不得关闭熔断；
//   3. 探测结束后回读数据库确认原记录确已 closed 且具有有效 last_success_at 才报告 recovered。
const {
  loadExpiredOpenCircuits,
  readCircuitState,
  withExternalCallGuard,
  openExternalCircuit,
  releaseExternalCircuitProbe,
  tokenFingerprint,
} = require('./externalCallGuard');
const { getProviderRuntime, TUSHARE_TEST_PROBES, readTushareHealth } = require('./externalApiConfig');
const CoreDate = require('../../public/shared/core-date.js');

function recentWeekdayDate(now = new Date()) {
  const today = CoreDate.todayInZone('Asia/Shanghai', now);
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
    dt.setUTCDate(dt.getUTCDate() - 1);
  }
  return dt.toISOString().slice(0, 10);
}

function isStrictPositiveNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean' || Array.isArray(value)) return false;
  const num = Number(value);
  return Number.isFinite(num) && num > 0;
}

function isStrictFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean' || Array.isArray(value)) return false;
  const num = Number(value);
  return Number.isFinite(num);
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
  const dateField = ['trade_date', 'cal_date', 'end_date', 'ann_date', 'ipo_date', 'change_date', 'publish_date']
    .find(k => Object.prototype.hasOwnProperty.call(obj, k));
  if (!dateField) return true;
  const val = String(obj[dateField] || '').replace(/-/g, '').slice(0, 8);
  if (!/^\d{8}$/.test(val)) return false;
  if (params.trade_date && val !== String(params.trade_date).replace(/-/g, '').slice(0, 8)) return false;
  if (params.start_date && val < String(params.start_date).replace(/-/g, '').slice(0, 8)) return false;
  if (params.end_date && val > String(params.end_date).replace(/-/g, '').slice(0, 8)) return false;
  return true;
}

function isValidTushareRow(probeApi, obj, params, expectedFields) {
  if (params && params.ts_code && Object.prototype.hasOwnProperty.call(obj, 'ts_code')) {
    if (String(obj.ts_code || '').trim().toUpperCase() !== String(params.ts_code).trim().toUpperCase()) return false;
  }
  if (!matchesTushareDateRange(obj, params)) return false;
  const nonEmptyCount = expectedFields.filter(f => obj[f] !== null && obj[f] !== undefined && String(obj[f]).trim() !== '').length;
  if (expectedFields.length && nonEmptyCount === 0) return false;
  switch (probeApi) {
    case 'daily':
    case 'index_daily':
    case 'cb_daily':
    case 'rt_min':
      return isStrictPositiveNumber(obj.close);
    case 'adj_factor':
      return isStrictPositiveNumber(obj.adj_factor);
    case 'daily_basic':
      return isStrictPositiveNumber(obj.total_mv) || isStrictFiniteNumber(obj.pb);
    case 'cb_issue':
      return isStrictPositiveNumber(obj.issue_size);
    case 'cb_price_chg':
      return isStrictPositiveNumber(obj.convert_price_initial) || isStrictPositiveNumber(obj.convertprice_aft);
    case 'trade_cal':
      return obj.is_open !== null && obj.is_open !== undefined && (String(obj.is_open) === '0' || String(obj.is_open) === '1');
    case 'stock_basic':
      return isNonEmptyText(obj.name);
    case 'cb_basic':
      return isNonEmptyText(obj.bond_short_name);
    default: {
      if (Object.prototype.hasOwnProperty.call(obj, 'close') && !isStrictPositiveNumber(obj.close)) return false;
      if (Object.prototype.hasOwnProperty.call(obj, 'adj_factor') && !isStrictPositiveNumber(obj.adj_factor)) return false;
      return expectedFields.length === 0 || nonEmptyCount >= Math.min(2, expectedFields.length);
    }
  }
}

function validateTushareProbeResult(probeApi, health) {
  if (!health || typeof health !== 'object') {
    const err = new Error(`Tushare ${probeApi} 探测未返回有效对象`);
    err.code = 'INVALID_RESPONSE';
    throw err;
  }
  const returned = health.returned_data;
  const fields = returned && Array.isArray(returned.fields) ? returned.fields : [];
  const items = returned && Array.isArray(returned.items) ? returned.items : [];
  if (!returned || !fields.length || !items.length || Number(health.data_count || 0) <= 0) {
    const err = new Error(`Tushare ${probeApi} 探测返回空数据，不能作为恢复证据`);
    err.code = 'EMPTY_DATA';
    throw err;
  }
  const probeSpec = TUSHARE_TEST_PROBES[probeApi];
  const expectedFields = String(probeSpec && probeSpec.fields || '')
    .split(',').map(f => f.trim()).filter(Boolean);
  const missingFields = expectedFields.filter(f => !fields.includes(f));
  if (missingFields.length) {
    const err = new Error(`Tushare ${probeApi} 探测缺少必需字段：${missingFields.join(',')}`);
    err.code = 'INVALID_RESPONSE';
    throw err;
  }
  if (items.some(row => !Array.isArray(row) || row.length !== fields.length)) {
    const err = new Error(`Tushare ${probeApi} 探测响应列数不一致`);
    err.code = 'INVALID_RESPONSE';
    throw err;
  }
  const params = probeSpec && probeSpec.params ? probeSpec.params : null;
  const hasValidRow = items.some(row => isValidTushareRow(probeApi, rowToObject(fields, row), params, expectedFields));
  if (!hasValidRow) {
    const err = new Error(`Tushare ${probeApi} 探测未返回匹配请求且数值有效的业务数据`);
    err.code = 'INVALID_RESPONSE';
    throw err;
  }
}

async function confirmClosedInDb(source, apiName, fp, deps = {}) {
  const readFn = deps.readCircuitState || readCircuitState;
  const after = await readFn(source, apiName, fp);
  if (!after) return { confirmed: false, reason: 'circuit_row_missing', state: null };
  if (after.state === 'closed' && after.last_success_at) {
    return { confirmed: true, state: after.state, lastSuccessAt: after.last_success_at };
  }
  return { confirmed: false, reason: 'circuit_still_open', state: after.state, lastSuccessAt: after.last_success_at || null };
}

async function probeTushareCircuit(row, deps = {}) {
  const runtimeFn = deps.getProviderRuntime || getProviderRuntime;
  const guardFn = deps.withExternalCallGuard || withExternalCallGuard;
  const openFn = deps.openExternalCircuit || openExternalCircuit;
  const releaseFn = deps.releaseExternalCircuitProbe || releaseExternalCircuitProbe;
  const healthFn = deps.readTushareHealth || readTushareHealth;
  const runtime = await runtimeFn('tushare');
  const role = row.source === 'tushare_backup' ? 'backup' : 'primary';
  const token = runtime && runtime[role];
  if (!token) return { status: 'skipped', reason: 'token_not_configured' };
  const fp = tokenFingerprint(token);
  if (row.token_fingerprint && row.token_fingerprint !== 'none' && row.token_fingerprint !== fp) {
    return { status: 'skipped', reason: 'credential_fingerprint_mismatch' };
  }
  const rawApi = String(row.api_name || '*').trim();
  // 只有 Token 级通配熔断 '*' 允许使用 trade_cal；具体接口无专属探针时必须跳过，严禁跨接口冒充恢复。
  let probeApi = null;
  if (rawApi === '*') {
    probeApi = 'trade_cal';
  } else if (Object.prototype.hasOwnProperty.call(TUSHARE_TEST_PROBES, rawApi)) {
    probeApi = rawApi;
  } else {
    return { status: 'skipped', reason: 'no_registered_probe', source: row.source, apiName: rawApi };
  }
  const guardApiName = rawApi === '*' ? '*' : rawApi;
  let probeToken = null;
  try {
    await guardFn(
      row.source,
      `recovery_probe:${probeApi}`,
      null,
      async (guardClient, guardResult) => {
        probeToken = guardResult && guardResult.probeToken || null;
        try {
          const health = await healthFn(token, probeApi);
          validateTushareProbeResult(probeApi, health);
          return health;
        } catch (err) {
          const code = String(err && err.code || '').toUpperCase();
          if (code === 'RATE_LIMIT' || code === 'QUOTA_EXHAUSTED') {
            await openFn(row.source, err.message || code, {
              apiName: guardApiName,
              tokenFingerprint: fp,
              errorCode: code,
              errorType: 'rate_limit',
            }, {}, guardClient).catch(() => {});
          }
          throw err;
        }
      },
      { circuitSource: row.source, apiName: guardApiName, tokenFingerprint: fp }
    );
    const dbCheck = await confirmClosedInDb(row.source, guardApiName, fp, deps);
    if (!dbCheck.confirmed) {
      return {
        status: 'failed',
        source: row.source,
        apiName: guardApiName,
        code: dbCheck.reason.toUpperCase(),
        circuitState: dbCheck.state,
        message: '探测返回后数据库熔断仍未关闭或缺少成功时间',
      };
    }
    return { status: 'recovered', source: row.source, apiName: guardApiName, probeApi, lastSuccessAt: dbCheck.lastSuccessAt };
  } catch (error) {
    const code = String(error && error.code || '').toUpperCase();
    if (probeToken && code !== 'RATE_LIMIT' && code !== 'QUOTA_EXHAUSTED') {
      await releaseFn(row.source, guardApiName, fp, 60000, probeToken).catch(() => {});
    }
    if (code === 'CIRCUIT_OPEN') return { status: 'skipped', reason: 'circuit_not_ready' };
    return { status: 'failed', source: row.source, apiName: guardApiName, code: code || 'PROBE_ERROR', message: String(error && error.message || error).slice(0, 200) };
  }
}

const LIXINGER_RECOVERY_PROBES = Object.freeze({
  'cn/company/fundamental/non_financial': (now) => ({
    date: recentWeekdayDate(now),
    stockCodes: ['600519'],
    metricsList: ['pe_ttm'],
  }),
  'cn/company/profile': () => ({ stockCodes: ['600519'] }),
  'cn/company': () => ({ stockCodes: ['600519'] }),
  'hk/company': () => ({ stockCodes: ['00700'] }),
});

function normalizeBareCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\.(SH|SZ|BJ|HK)$/, '');
}

function validateLixingerProbeResult(endpointKey, params, parsed) {
  const rows = parsed && Array.isArray(parsed.rows) ? parsed.rows : [];
  if (!rows.length) {
    const err = new Error(`理杏仁 ${endpointKey} 探测返回空数据，不能作为恢复证据`);
    err.code = 'EMPTY_DATA';
    throw err;
  }
  const targetCodes = Array.isArray(params && params.stockCodes)
    ? new Set(params.stockCodes.map(normalizeBareCode).filter(Boolean))
    : null;
  const metricsList = Array.isArray(params && params.metricsList) ? params.metricsList : [];
  const valid = rows.some(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (targetCodes && targetCodes.size) {
      const rowCode = normalizeBareCode(row.stockCode || row.code || '');
      if (!rowCode || !targetCodes.has(rowCode)) return false;
    }
    if (endpointKey === 'cn/company/fundamental/non_financial') {
      if (metricsList.length) {
        return metricsList.every(m => isStrictFiniteNumber(row[m]));
      }
      return isStrictFiniteNumber(row.pe_ttm);
    }
    if (endpointKey === 'cn/company/profile') {
      return isNonEmptyText(row.companyName) || isNonEmptyText(row.name) || isNonEmptyText(row.actualControllerName);
    }
    if (endpointKey === 'cn/company' || endpointKey === 'hk/company') {
      return isNonEmptyText(row.name) || isNonEmptyText(row.shortName) || isNonEmptyText(row.market);
    }
    return Object.values(row).some(v => v !== null && v !== undefined && String(v).trim() !== '');
  });
  if (!valid) {
    const err = new Error(`理杏仁 ${endpointKey} 探测返回无效数据或股票/指标不匹配`);
    err.code = 'INVALID_RESPONSE';
    throw err;
  }
}

async function probeLixingerCircuit(row, deps = {}) {
  const token = String((deps.lixingerToken != null ? deps.lixingerToken : process.env.LIXINGER_TOKEN) || '').trim();
  if (!token) return { status: 'skipped', reason: 'token_not_configured' };
  const fp = tokenFingerprint(token);
  if (row.token_fingerprint && row.token_fingerprint !== 'none' && row.token_fingerprint !== fp) {
    return { status: 'skipped', reason: 'credential_fingerprint_mismatch' };
  }
  const sourceText = String(row.source || '');
  const apiSegment = sourceText.includes(':') ? sourceText.slice(sourceText.indexOf(':') + 1) : '';
  const endpointKey = apiSegment.replace(/\./g, '/');
  const buildParams = LIXINGER_RECOVERY_PROBES[endpointKey];
  if (!buildParams) return { status: 'skipped', reason: 'no_registered_probe', source: row.source, apiName: row.api_name || '*' };
  const guardApiName = row.api_name || '*';
  const callEndpoint = deps.callLixingerEndpoint || require('./lixingerOfficial').callEndpoint;
  const probeParams = buildParams(deps.now);
  try {
    await callEndpoint(endpointKey, probeParams, {
      dataset: `recovery_probe:${endpointKey}`,
      persist: false,
      timeoutMs: 10000,
      validateResponse: (parsed) => validateLixingerProbeResult(endpointKey, probeParams, parsed),
    });
    const dbCheck = await confirmClosedInDb(row.source, guardApiName, fp, deps);
    if (!dbCheck.confirmed) {
      return {
        status: 'failed',
        source: row.source,
        apiName: guardApiName,
        code: dbCheck.reason.toUpperCase(),
        circuitState: dbCheck.state,
        message: '理杏仁探测返回后数据库熔断仍未关闭或缺少成功时间',
      };
    }
    return { status: 'recovered', source: row.source, apiName: guardApiName, endpointKey, lastSuccessAt: dbCheck.lastSuccessAt };
  } catch (error) {
    const code = String(error && error.code || '').toUpperCase();
    if (code === 'CIRCUIT_OPEN') return { status: 'skipped', reason: 'circuit_not_ready' };
    return { status: 'failed', source: row.source, apiName: guardApiName, code: code || 'PROBE_ERROR', message: String(error && error.message || error).slice(0, 200) };
  }
}

async function probeSingleCircuit(row, deps = {}) {
  const source = String(row && row.source || '');
  if (source === 'tushare' || source === 'tushare_backup') {
    return probeTushareCircuit(row, deps);
  }
  if (source.startsWith('lixinger_official:')) {
    return probeLixingerCircuit(row, deps);
  }
  return { status: 'skipped', reason: 'unsupported_source', source };
}

let lastProbeRunAt = 0;
let probingInFlight = false;

async function probeExpiredCircuits(options = {}) {
  const deps = options.deps || {};
  const minIntervalMs = options.minIntervalMs != null ? Number(options.minIntervalMs) : 60 * 1000;
  const nowMs = options.now ? new Date(options.now).getTime() : Date.now();
  if (!options.force && (probingInFlight || (lastProbeRunAt > 0 && nowMs - lastProbeRunAt < minIntervalMs))) {
    return { ok: true, skipped: true, reason: probingInFlight ? 'in_flight' : 'interval_throttled', results: [] };
  }
  probingInFlight = true;
  lastProbeRunAt = nowMs;
  try {
    const loadFn = deps.loadExpiredOpenCircuits || loadExpiredOpenCircuits;
    const rows = await loadFn(options.limit || 10);
    const results = [];
    for (const row of rows || []) {
      const outcome = await probeSingleCircuit(row, { ...deps, now: options.now || new Date(nowMs) });
      results.push(outcome);
    }
    const recovered = results.filter(item => item.status === 'recovered').length;
    const failed = results.filter(item => item.status === 'failed').length;
    const skipped = results.filter(item => item.status === 'skipped').length;
    if (recovered || failed) {
      console.info(JSON.stringify({
        event: 'circuit_recovery_probe',
        checked: (rows || []).length,
        recovered,
        failed,
        skipped,
      }));
    }
    return { ok: true, checked: (rows || []).length, recovered, failed, skipped, results };
  } finally {
    probingInFlight = false;
  }
}

module.exports = {
  probeExpiredCircuits,
  probeSingleCircuit,
  validateTushareProbeResult,
  validateLixingerProbeResult,
  recentWeekdayDate,
  LIXINGER_RECOVERY_PROBES,
};

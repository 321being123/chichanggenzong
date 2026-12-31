const { classifyTushareUpstreamError, KNOWN_STRICT_TUSHARE_APIS, validateTusharePayload } = require('./tushareFormat');
const {
  withExternalCallGuard,
  openExternalCircuit,
  closeExternalCircuit,
  releaseExternalCircuitProbe,
  tokenFingerprint,
} = require('./externalCallGuard');
const { getProviderRuntime } = require('./externalApiConfig');
const { recordEndpointPermission, recoverCredentialAuthentication } = require('./sourceEndpointPolicy');

const API_URL = 'https://api.tushare.pro';
const PRIMARY_SOURCE = 'tushare';
const BACKUP_SOURCE = 'tushare_backup';

// 账号能力只按 Tushare 官方积分门槛做静态预筛选；具体权限仍以数据库中的
// 接口探测结果为准。这样 2000 积分备用账号不会拿明知需要更高积分的接口去撞上游。
const ACCOUNT_POINTS = Object.freeze({ primary: 6000, backup: 2000 });
const ENDPOINT_MIN_POINTS = Object.freeze({
  trade_cal: 2000,
  stock_basic: 2000,
  daily: 120,
  adj_factor: 2000,
  daily_basic: 2000,
  income: 2000,
  income_vip: 5000,
  balancesheet: 2000,
  balancesheet_vip: 5000,
  cashflow: 2000,
  cashflow_vip: 5000,
  fina_indicator: 2000,
  fina_indicator_vip: 5000,
  forecast: 2000,
  dividend: 2000,
  repo_daily: 2000,
  fina_mainbz: 2000,
  cb_basic: 2000,
  cb_issue: 2000,
  cb_daily: 2000,
  cb_rating: 2000,
  cb_rate: 5000,
  pledge_stat: 2000,
  new_share: 120,
  index_member_all: 2000,
  index_dailybasic: 4000,
  top10_cb_holders: 5000,
  hk_tradecal: 2000,
});

function supportsTushareApi(apiName, profile) {
  const required = ENDPOINT_MIN_POINTS[String(apiName || '').trim()];
  return required == null || required <= Number(ACCOUNT_POINTS[profile] || 0);
}

class TushareRequestError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TushareRequestError';
    this.code = code;
    this.errorType = details.errorType || (code === 'RATE_LIMIT' || code === 'QUOTA_EXHAUSTED' ? 'rate_limit' : 'network');
    this.statusCode = details.statusCode || null;
    this.apiName = details.apiName || '';
    this.source = details.source || 'tushare';
    this.tokenFingerprint = details.tokenFingerprint || '';
    this.upstreamCode = details.upstreamCode == null ? null : details.upstreamCode;
    this.retryable = !['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'AUTH_ERROR', 'PERMISSION_DENIED', 'INVALID_PARAMETER'].includes(code);
  }
}

const https = require('https');

function classifyUpstreamError(payload, statusCode, apiName) {
  const c = classifyTushareUpstreamError(payload, statusCode, apiName);
  return new TushareRequestError(c.code, c.message, {
    errorType: c.errorType,
    statusCode,
    apiName,
    upstreamCode: c.upstreamCode,
  });
}

function hasValidBusinessRecoveryPayload(apiName, data, params = null) {
  if (!KNOWN_STRICT_TUSHARE_APIS.has(apiName)) return false;
  return validateTusharePayload(apiName, data, params).ok;
}

function failoverEligible(error, options = {}) {
  if (!error) return false;
  if (error.code === 'EMPTY_DATA' && options.failoverOnEmpty === true) return true;
  return ['AUTH_ERROR', 'PERMISSION_DENIED', 'RATE_LIMIT', 'QUOTA_EXHAUSTED', 'CIRCUIT_OPEN'].includes(error.code);
}

function requestWithToken(apiName, params, fields, token, guardSource, dataset, options = {}) {
  const body = JSON.stringify({ api_name: apiName, token, params: params || {}, fields: fields || '' });
  const fingerprint = tokenFingerprint(token);
  let probeToken = null;
  const guardedRequest = withExternalCallGuard(guardSource, dataset, process.env.JOB_BUSINESS_DATE, (guardClient, guardResult) => {
    probeToken = guardResult && guardResult.probeToken || null;
    return new Promise((resolve, reject) => {
      const requestTimeout = Number(guardResult && guardResult.timeoutMs);
      const request = https.request(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: Number.isFinite(requestTimeout) && requestTimeout > 0 ? requestTimeout : 30000,
    }, response => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { responseBody += chunk; });
      response.on('end', async () => {
        let payload = null;
        let parseFailed = false;
        try { payload = JSON.parse(responseBody); }
        catch (_) { parseFailed = true; }
        // F-08：HTTP 429/401/403 优先按状态码分类，即使上游返回纯文本、HTML 或空正文也能准确触发限频退避。
        if (parseFailed && ![429, 401, 403].includes(response.statusCode)) {
          return reject(new TushareRequestError('INVALID_RESPONSE', 'Tushare 返回了无法解析的 JSON', { apiName, statusCode: response.statusCode }));
        }
        if (response.statusCode !== 200 || !payload || payload.code !== 0) {
          const effectivePayload = payload || { msg: String(responseBody || '').replace(/\s+/g, ' ').trim().slice(0, 120) || `Tushare HTTP ${response.statusCode}` };
          const error = classifyUpstreamError(effectivePayload, response.statusCode, apiName);
          if (error.errorType === 'rate_limit') {
            const circuit = await openExternalCircuit(guardSource, error.message, {
              // 上游日额度属于当前接口；本系统总预算由 externalCallGuard 单独写入 Token 级 '*'.
              apiName,
              tokenFingerprint: fingerprint,
              errorCode: error.code,
              errorType: error.errorType,
            }, {}, guardClient).catch(() => null);
            error.recoverAt = circuit && circuit.recoverAt || null;
          } else if (error.code === 'AUTH_ERROR' || error.code === 'PERMISSION_DENIED') {
            const profile = guardSource === BACKUP_SOURCE ? 'backup' : 'primary';
            await recordEndpointPermission(PRIMARY_SOURCE, profile,
              error.code === 'AUTH_ERROR' ? '*' : apiName, fingerprint,
              { status: 'permission_denied', message: error.code === 'AUTH_ERROR' ? `AUTH_ERROR: ${error.message}` : error.message }).catch(() => {});
          }
          error.source = guardSource;
          error.tokenFingerprint = fingerprint;
          return reject(error);
        }
        const data = payload.data;
        if (!data) return reject(new TushareRequestError('EMPTY_DATA', `Tushare ${apiName} 未返回数据集`, { errorType: 'empty_data', apiName, statusCode: response.statusCode }));
        if (!Array.isArray(data.fields) || !Array.isArray(data.items)) {
          return reject(new TushareRequestError('INVALID_RESPONSE', `Tushare ${apiName} 数据结构无效`, { apiName, statusCode: response.statusCode }));
        }
        if (data.items.some(row => !Array.isArray(row) || row.length !== data.fields.length)) {
          return reject(new TushareRequestError('INVALID_RESPONSE', `Tushare ${apiName} 数据列数不一致`, { apiName, statusCode: response.statusCode }));
        }
        // 区分「业务允许空结果」与「取得有效恢复证据」（F-01）：
        //   - 空数组且 !allowEmpty → 抛 EMPTY_DATA；
        //   - 空数组且 allowEmpty → 置 skipCircuitClose=true 正常返回空结果，但绝不关闭熔断；
        //   - 非空但未通过全部 25 接口共享严格校验 → 抛 INVALID_RESPONSE，绝不关闭熔断；
        //   - 非登记的未知接口 → 仅放行结构完整结果，但不据此关闭熔断。
        const profile = guardSource === BACKUP_SOURCE ? 'backup' : 'primary';
        await recoverCredentialAuthentication(PRIMARY_SOURCE, profile, fingerprint,
          guardResult && guardResult.requestStartedAt, guardClient)
          .catch(() => console.warn('[Tushare] 凭据恢复检查失败，本次业务结果不受影响'));
        if (data.items.length === 0 && !options.allowEmpty) {
          return reject(new TushareRequestError('EMPTY_DATA', `Tushare ${apiName} 返回空数据`, { errorType: 'empty_data', apiName, statusCode: response.statusCode }));
        }
        const knownStrict = KNOWN_STRICT_TUSHARE_APIS.has(apiName);
        const recoveryCheck = knownStrict ? validateTusharePayload(apiName, data, params) : { ok: false };
        const hasRequestedCoreFields = (name, fields) => {
          const set = new Set(Array.isArray(fields) ? fields : []);
          const coreMap = {
            trade_cal: ['cal_date', 'is_open'],
            stock_basic: ['name', 'list_status'],
            daily: ['close'], index_daily: ['close'], cb_daily: ['close'],
            rt_min: ['time', 'close'],
            adj_factor: ['adj_factor'],
            daily_basic: ['total_mv'],
            income: ['total_revenue', 'n_income_attr_p'], income_vip: ['total_revenue', 'n_income_attr_p'],
            balancesheet: ['total_assets', 'total_liab'], balancesheet_vip: ['total_assets', 'total_liab'],
            cashflow: ['n_cashflow_act'], cashflow_vip: ['n_cashflow_act'],
            fina_indicator: ['roe', 'roa'], fina_indicator_vip: ['roe', 'roa'],
            forecast: ['type'], dividend: ['div_proc'],
            new_share: ['name', 'ipo_date'],
            cb_basic: ['bond_short_name', 'stk_code'],
            cb_issue: ['issue_size'],
            cb_price_chg: ['convert_price_initial', 'convertprice_aft'],
            index_member_all: ['l1_code', 'l1_name'],
            top10_cb_holders: ['holder_rank', 'holder_name'],
            pledge_stat: ['pledge_count'],
          };
          const req = coreMap[name];
          return Array.isArray(req) && req.every(f => set.has(f));
        };
        if (data.items.length > 0 && knownStrict && !recoveryCheck.ok) {
          // 响应已包含核心业务字段但值无效（如营收全空、close=-1）→ 拒绝返回并保留熔断；
          // 仅因调用方未请求恢复所需完整字段（如仅查 cal_date 或 ts_code）→ 业务照常返回但绝不据此关闭熔断！
          if (hasRequestedCoreFields(apiName, data.fields)) {
            return reject(new TushareRequestError('INVALID_RESPONSE', `Tushare ${apiName} 返回的数据未通过业务有效性校验，不能关闭熔断`, { apiName, statusCode: response.statusCode }));
          }
          if (guardResult) guardResult.skipCircuitClose = true;
          await releaseExternalCircuitProbe(guardSource, apiName, fingerprint, 5000, probeToken).catch(() => {});
          return resolve(data);
        }
        try {
          if (data.items.length > 0 && knownStrict && recoveryCheck.ok) {
            await closeExternalCircuit(guardSource, apiName, fingerprint, guardClient, probeToken);
          } else {
            if (guardResult) guardResult.skipCircuitClose = true;
            await releaseExternalCircuitProbe(guardSource, apiName, fingerprint, 5000, probeToken).catch(() => {});
          }
          resolve(data);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', error => reject(new TushareRequestError(
      'NETWORK_ERROR', error.message || 'Tushare 网络请求失败', { errorType: 'network', apiName }
    )));
    request.on('timeout', () => {
      request.destroy();
      reject(new TushareRequestError('NETWORK_TIMEOUT', `Tushare ${apiName} 请求超时`, { errorType: 'network', apiName }));
    });
    request.write(body);
    request.end();
    });
  }, { apiName, tokenFingerprint: fingerprint });
  return guardedRequest.catch(async error => {
    if (error && error.name === 'TushareRequestError') error.source = guardSource;
    if (error && !error.apiName) error.apiName = apiName;
    if (error && !error.tokenFingerprint) error.tokenFingerprint = fingerprint;
    // 恢复探测遇到网络、空数据或结构错误时，释放探测占用并短暂退避，避免永久卡死。
    await releaseExternalCircuitProbe(guardSource, apiName, fingerprint, 5000, probeToken).catch(() => {});
    throw error;
  });
}

async function tushareQuery(apiName, params = {}, fields = '', options = {}) {
  const runtime = await getProviderRuntime('tushare');
  const allCandidates = [
    { token: runtime.primary, source: PRIMARY_SOURCE, profile: 'primary' },
    { token: runtime.backup, source: BACKUP_SOURCE, profile: 'backup' },
  ];
  const configuredCandidates = (runtime.mode === 'primary' ? allCandidates.slice(0, 1)
    : runtime.mode === 'backup' ? allCandidates.slice(1)
      : allCandidates).filter(item => item.token);
  const candidates = configuredCandidates.filter(item => supportsTushareApi(apiName, item.profile));
  if (!candidates.length) {
    if (configuredCandidates.length) {
      throw new TushareRequestError(
        'PERMISSION_DENIED', `Tushare ${apiName} 不在当前账号积分能力范围内`,
        { errorType: 'permission', apiName }
      );
    }
    throw new TushareRequestError(
      'AUTH_ERROR', `Tushare 未配置${runtime.mode === 'backup' ? '备用' : ''} Token，无法调用外部数据接口`,
      { errorType: 'permission', apiName }
    );
  }

  const dataset = `${apiName}:${JSON.stringify(params || {})}:${fields || ''}`;
  let lastError = null;
  let primaryFailure = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      const result = await requestWithToken(apiName, params, fields, candidate.token, candidate.source, dataset, options);
      if (candidate.source === BACKUP_SOURCE && primaryFailure && runtime.mode === 'auto') {
        const { notifyTushareFailover } = require('./externalApiConfig');
        await notifyTushareFailover(apiName, 'primary', 'backup', primaryFailure.message, primaryFailure.recoverAt).catch(() => {});
      }
      return result;
    } catch (error) {
      lastError = error;
      // 主账号已得到明确的上游错误时，备用账号若仅因本地策略未配置/被禁用而无法尝试，
      // 不得用本地策略错误覆盖主账号的真实错误（否则限流会被误报成“策略缺失”）。
      if (candidate.source === BACKUP_SOURCE && primaryFailure
        && ['POLICY_NOT_CONFIGURED', 'POLICY_DISABLED', 'PERMISSION_DENIED'].includes(error && error.code)) {
        throw primaryFailure;
      }
      if (index === candidates.length - 1 || !failoverEligible(error, options)) throw error;
      if (candidate.source === PRIMARY_SOURCE && runtime.mode === 'auto') {
        primaryFailure = error;
      }
    }
  }
  throw lastError;
}

module.exports = { tushareQuery, TushareRequestError, supportsTushareApi, ACCOUNT_POINTS, ENDPOINT_MIN_POINTS };

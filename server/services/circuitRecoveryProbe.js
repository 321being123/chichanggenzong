// 过期临时熔断的主动恢复探测服务。
// 场景：多人共用 Tushare / 理杏仁 Token 时，第三方触发的 1 分钟/2 秒限流会在本站
// 开启 ops.external_circuits（state='open' + recover_at）；若后续没有业务请求再次调用
// 同一接口，被动恢复会让熔断和告警长期悬挂。
// 本模块仅复用现有 withExternalCallGuard、externalApiConfig 和 lixingerOfficial 探针，
// 仅在 recover_at 到期且凭据指纹一致时发起最小只读探测；成功才自动关闭熔断并收敛告警。
const {
  loadExpiredOpenCircuits,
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
  const probeApi = Object.prototype.hasOwnProperty.call(TUSHARE_TEST_PROBES, rawApi) ? rawApi : 'trade_cal';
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
          return await healthFn(token, probeApi);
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
    return { status: 'recovered', source: row.source, apiName: guardApiName, probeApi };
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
  if (!buildParams) return { status: 'skipped', reason: 'no_registered_probe' };
  const callEndpoint = deps.callLixingerEndpoint || require('./lixingerOfficial').callEndpoint;
  try {
    await callEndpoint(endpointKey, buildParams(deps.now), {
      dataset: `recovery_probe:${endpointKey}`,
      persist: false,
      timeoutMs: 10000,
    });
    return { status: 'recovered', source: row.source, apiName: row.api_name || '*', endpointKey };
  } catch (error) {
    const code = String(error && error.code || '').toUpperCase();
    if (code === 'CIRCUIT_OPEN') return { status: 'skipped', reason: 'circuit_not_ready' };
    return { status: 'failed', source: row.source, apiName: row.api_name || '*', code: code || 'PROBE_ERROR', message: String(error && error.message || error).slice(0, 200) };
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
  recentWeekdayDate,
  LIXINGER_RECOVERY_PROBES,
};

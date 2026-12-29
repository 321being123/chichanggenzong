// ========== 港币→人民币汇率：盘中实时、收盘最终值 ==========
// 盘中使用 Yahoo Finance Japan 的 HKDCNY=X 行情页，数据库按 5 分钟去重；收盘任务强制再抓一次。
// open.er-api.com 仍作为收盘实时源失败时的每日汇率兜底。
const { tryClaimJob, releaseJob, startJobRun, finishJobRun } = require('../db');
const { cnDate, validRate, upsertFxRate, syncLegacyAccountRates, getFxRate, getCurrentFxRate, getCurrentFxRateSnapshot } = require('../services/fxRate');
const { getMarketState, shanghaiDateTime, isPotentialHkTradingTime } = require('../services/marketState');
const requestTiming = require('../services/requestTiming');
const { publishDatasetInvalidation } = require('../db/publicReadCache');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');

const REALTIME_REFRESH_STATUS = new Map();

function getRealtimeRefreshStatus(shanghaiDay) {
  const day = String(shanghaiDay || cnDate(new Date()));
  return REALTIME_REFRESH_STATUS.get(day) || { status: 'idle', lastError: null, lastAttemptAt: null, lastSuccessAt: null };
}

function setRealtimeRefreshStatus(shanghaiDay, patch) {
  const day = String(shanghaiDay || cnDate(new Date()));
  const prev = REALTIME_REFRESH_STATUS.get(day) || { status: 'idle', lastError: null, lastAttemptAt: null, lastSuccessAt: null };
  const next = { ...prev, ...patch };
  REALTIME_REFRESH_STATUS.set(day, next);
  if (REALTIME_REFRESH_STATUS.size > 14) {
    const oldest = REALTIME_REFRESH_STATUS.keys().next().value;
    if (oldest && oldest !== day) REALTIME_REFRESH_STATUS.delete(oldest);
  }
  return next;
}
const { openExternalCircuit, ExternalCallGuardError } = require('../services/externalCallGuard');
const hkRateSource = require('../services/hkRateSource');
const { syncRecentForeignRates } = require('../services/fxForeignRate');
const CoreDate = require('../../public/shared/core-date.js');

const FRESH_RATE_MS = 24 * 60 * 60 * 1000;
const REALTIME_RATE_MAX_AGE_MS = 5 * 60 * 1000;
const REALTIME_API_NAME = 'exchange_rate_realtime';

function structuredRateError(error, fallbackCode = 'EXCHANGE_RATE_FETCH_FAILED', fallbackType = 'network', apiName = 'exchange_rate') {
  if (error && error.code) return error;
  const wrapped = new ExternalCallGuardError(
    fallbackCode,
    error && error.message ? error.message : String(error || '港币汇率抓取失败'),
    'exchange-rate',
    'HKD:CNY',
    { apiName, credentialProfile: 'anonymous', tokenFingerprint: 'none' }
  );
  wrapped.errorType = fallbackType;
  wrapped.retryable = true;
  return wrapped;
}

// 抓取港币→人民币汇率（成功返回 number，失败返回 null）
// 数据源 open.er-api.com：免费、无需 key，返回 rates.CNY = 1 HKD 兑多少人民币（约 0.865）
async function fetchHkRate() {
  try {
    const text = await hkRateSource.fetchDailyText();
    let json;
    try { json = JSON.parse(text); }
    catch (error) { throw structuredRateError(error, 'INVALID_RESPONSE', 'parse'); }
    if (json && json.result === 'success' && json.rates && json.rates.CNY) {
      const rate = parseFloat(json.rates.CNY);
      if (!isNaN(rate) && rate > 0) return rate;
    }
    throw structuredRateError(new Error('汇率接口响应缺少有效 CNY 汇率'), 'INVALID_RESPONSE', 'parse');
  } catch (e) {
    // 本系统自己的 BUDGET_WAIT 只表示“暂时不该发起请求”，不能升级成来源熔断。
    // 只有真实上游限流/额度错误才写入熔断，并完整保留恢复时间和接口范围。
    if (e && e.errorType === 'rate_limit' && e.code !== 'BUDGET_WAIT') {
      await openExternalCircuit(e.source || 'exchange-rate', e.message, e.source || 'exchange-rate', {
        errorCode: e.code,
        errorType: e.errorType,
        recoverAt: e.recoverAt,
        apiName: e.apiName || 'exchange_rate',
        credentialProfile: e.credentialProfile || 'anonymous',
        tokenFingerprint: e.tokenFingerprint || 'none',
      }).catch(() => {});
    }
    throw structuredRateError(e);
  }
}

function parseRealtimeHkRateHtml(text) {
  const html = String(text || '');
  const boardStart = html.indexOf('CurrencyDetailContents__priceBoard');
  const board = boardStart >= 0 ? html.slice(boardStart, boardStart + 8000) : html;
  const match = board.match(/_CommonPriceBoard__priceBlock[\s\S]{0,1600}?_StyledPrice__value[^>]*>\s*([0-9]+(?:\.[0-9]+)?)\s*</)
    || board.match(/_CommonPriceBoard__priceBlock[\s\S]{0,1600}?_StyledNumber__value[^>]*>\s*([0-9]+(?:\.[0-9]+)?)\s*</);
  return match ? validRate(Number(match[1])) : null;
}

// 抓取盘中港币→人民币汇率。Yahoo Finance 主 API 在生产出口容易触发 429，
// 改读同一报价的 Yahoo Finance Japan 行情页；数据库和 Guard 共同限制为 5 分钟一次。
async function fetchRealtimeHkRate() {
  try {
    const text = await hkRateSource.fetchRealtimeText(REALTIME_API_NAME);
    const rate = parseRealtimeHkRateHtml(text);
    if (rate) return rate;
    throw structuredRateError(new Error('实时汇率接口响应缺少有效 HKD/CNY 汇率'), 'INVALID_RESPONSE', 'parse', REALTIME_API_NAME);
  } catch (e) {
    if (e && e.errorType === 'rate_limit' && e.code !== 'BUDGET_WAIT') {
      await openExternalCircuit(e.source || 'exchange-rate', e.message, e.source || 'exchange-rate', {
        errorCode: e.code,
        errorType: e.errorType,
        recoverAt: e.recoverAt,
        apiName: e.apiName || REALTIME_API_NAME,
        credentialProfile: e.credentialProfile || 'anonymous',
        tokenFingerprint: e.tokenFingerprint || 'none',
      }).catch(() => {});
    }
    throw structuredRateError(e, 'EXCHANGE_RATE_REALTIME_FETCH_FAILED', 'network', REALTIME_API_NAME);
  }
}

async function isHkTradingTime(value = new Date(), { allowUnknown = false } = {}) {
  const { businessDate, time } = shanghaiDateTime(value);
  const state = await getMarketState({ market: 'HK', businessDate, time });
  if (state.status === 'open') return state.isTradingNow;
  return Boolean(allowUnknown && state.status === 'unknown' && isPotentialHkTradingTime(businessDate, time));
}

async function persistHkRate(rate, options = {}) {
  const targetDate = options.rateDate || cnDate(new Date());
  const fetchedAt = options.fetchedAt ? new Date(options.fetchedAt) : new Date();
  const forceFinal = options.forceFinal === true;
  try {
    const saved = await requestTiming.measure('fxPersist', async () => {
      await upsertFxRate(rate, { rateDate: targetDate, sourceId: 7, fetchedAt, forceFinal });
      return getCurrentFxRateSnapshot();
    });
    const count = await requestTiming.measure('fxLegacySync', () => syncLegacyAccountRates(saved && saved.rate ? saved.rate : rate));
    await publishDatasetInvalidation([DATASET_REVISION_KEYS.HK_FX_RATE], { dataAsOf: targetDate }).catch(() => {});
    return { ok: true, rate: saved && saved.rate ? saved.rate : rate, rateDate: saved && saved.rateDate, fetchedAt: saved && saved.fetchedAt, count };
  } catch (e) { throw structuredRateError(e, 'EXCHANGE_RATE_STORE_FAILED', 'database'); }
}

// 抓取最新汇率并更新所有账户（全量覆盖，幂等；抓取失败则不更新）
// hk_rate_updated_at 记录真实汇率更新时间（迁移 039），不随持仓保存/公开状态修改而更新
async function ensureHkRate({ force = false, forceFinal = false } = {}) {
  const snapshot = await getCurrentFxRateSnapshot();
  const fetchedAt = snapshot && snapshot.fetchedAt ? new Date(snapshot.fetchedAt).getTime() : NaN;
  const age = Date.now() - fetchedAt;
  if (!force && snapshot && Number.isFinite(fetchedAt) && age >= 0 && age < FRESH_RATE_MS) {
    return { ok: true, status: 'fresh', reason: 'fresh', rate: snapshot.rate, rateDate: snapshot.rateDate, fetchedAt: snapshot.fetchedAt, externalCalls: 0 };
  }
  const requestDate = cnDate(new Date());
  const rate = await requestTiming.measure('fxUpstream', () => fetchHkRate());
  return persistHkRate(rate, { rateDate: requestDate, fetchedAt: new Date(), forceFinal });
}

// 盘中/收盘实时路径：同一自然日内 5 分钟内直接复用已落库快照，避免每个页面请求都打外部接口。
// 锁定发起时的上海业务日与抓取时刻，防止慢响应跨午夜写错日期或覆盖更新的收盘确认值。
async function ensureRealtimeHkRate({ force = false, forceFinal = undefined, expectedDate = null } = {}) {
  const isFinalWrite = forceFinal === undefined ? Boolean(force) : Boolean(forceFinal);
  const requestDate = expectedDate || cnDate(new Date());
  const snapshot = await getCurrentFxRateSnapshot();
  const fetchedAt = snapshot && snapshot.fetchedAt ? new Date(snapshot.fetchedAt).getTime() : NaN;
  const age = Date.now() - fetchedAt;
  if (!force && snapshot && snapshot.rateDate === requestDate && Number.isFinite(fetchedAt) && age >= 0 && age < REALTIME_RATE_MAX_AGE_MS) {
    return { ok: true, status: 'fresh', reason: 'realtime_cache', rate: snapshot.rate, rateDate: snapshot.rateDate, fetchedAt: snapshot.fetchedAt, externalCalls: 0 };
  }
  setRealtimeRefreshStatus(requestDate, { status: 'updating', lastAttemptAt: new Date().toISOString() });
  try {
    const fetchStartedAt = new Date();
    const rate = await requestTiming.measure('fxUpstream', () => fetchRealtimeHkRate());
    // 若非收盘强制且请求期间已跨上海自然日，放弃落库避免晚到值污染新交易日
    const nowDate = cnDate(new Date());
    if (!isFinalWrite && nowDate !== requestDate) {
      setRealtimeRefreshStatus(requestDate, { status: 'stale_cross_day', lastError: 'cross_day_discarded' });
      const latest = await getCurrentFxRateSnapshot();
      return { ok: true, status: 'discarded_cross_day', reason: 'cross_day', rate: latest && latest.rate, rateDate: latest && latest.rateDate, fetchedAt: latest && latest.fetchedAt, externalCalls: 1 };
    }
    const saved = await persistHkRate(rate, { rateDate: requestDate, fetchedAt: fetchStartedAt, forceFinal: isFinalWrite });
    setRealtimeRefreshStatus(requestDate, { status: 'ok', lastError: null, lastSuccessAt: new Date().toISOString() });
    return { ...saved, status: 'realtime', externalCalls: 1 };
  } catch (err) {
    setRealtimeRefreshStatus(requestDate, { status: 'failed', lastError: err && err.message ? String(err.message).slice(0, 120) : 'refresh_failed' });
    throw err;
  }
}

// 带幂等锁与执行记录的汇率任务；只有收盘调用才强制取当天最终值。
async function historicalRateResult(targetDate, findRate = getFxRate) {
  const rate = await findRate(targetDate);
  return rate == null
    ? { ok: false, status: 'blocked', reason: 'historical_rate_missing', dataAsOf: null, externalCalls: 0 }
    : { ok: true, status: 'historical', rate, rateDate: targetDate, dataAsOf: targetDate, externalCalls: 0 };
}

async function runHkRateJob({ final = false, targetDate } = {}) {
  if (!(await tryClaimJob('hk_rate'))) return { ok: false, skipped: true };
  const runId = await startJobRun('hk_rate');
  let result = { ok: false, rate: null };
  try {
    let r;
    const today = CoreDate.todayInZone('Asia/Shanghai', new Date());
    const stateDate = targetDate == null ? today : CoreDate.normalizeBusinessDate(targetDate);
    if (!stateDate) {
      r = { ok: false, status: 'blocked', reason: 'invalid_target_date', dataAsOf: null, externalCalls: 0 };
    } else if (stateDate > today) {
      r = { ok: false, status: 'blocked', reason: 'future_target_unsupported', dataAsOf: null, externalCalls: 0 };
    } else if (stateDate < today) {
      r = await historicalRateResult(stateDate);
    } else if (final) {
      const stateTime = stateDate === today ? shanghaiDateTime(new Date()).time : '23:59';
      const marketState = await getMarketState({ market: 'HK', businessDate: stateDate, time: stateTime });
      if (marketState.status === 'unknown') {
        r = { ok: true, skipped: true, reason: 'hk_calendar_unknown', externalCalls: 0 };
      } else if (marketState.status === 'closed') {
        r = await ensureHkRate({ force: true });
        r.fallback = 'hk_market_closed_daily_rate';
      } else {
        try {
          // 港股收市后不走 24 小时新鲜度短路，必须再取一次最终汇率。
          r = await ensureRealtimeHkRate({ force: true });
        } catch (realtimeError) {
          // 实时源临时不可用时保留原有每日源兜底，不能因为新源故障清空当天汇率。
          r = await ensureHkRate({ force: true });
          r.fallback = 'daily_exchange_rate';
          r.realtimeError = realtimeError && realtimeError.message;
        }
      }
    } else {
      // Web/Worker 启动补漏只沿用 24 小时门禁，不在交易时段额外触发收盘抓取。
      r = await ensureHkRate();
    }
    // 仅返回实际入库的汇率日期；失败、跳过或没有日期时不能伪造任务水位。
    result = { ...r, dataAsOf: rateResultWatermark(r) };
    // 外币财报折算汇率（USD→CNY）与港币汇率是同一张表、同一类事实：港币写入后顺带增量同步最近几天。
    // 该同步自身吞掉异常，只把结果挂在返回体里，不改变港币汇率任务的成败与水位。
    result.foreignRates = await syncRecentForeignRates({ days: 7 });
    await finishJobRun(runId, !!r.ok, r.ok ? ('汇率 ' + r.rate) : (r.error || r.reason || '抓取失败'));
  } catch (e) {
    await finishJobRun(runId, false, e.message || String(e));
    result = {
      ok: false, rate: null, error: e.message || String(e), errorCode: e.code,
      errorType: e.errorType || e.type, source: e.source, apiName: e.apiName,
      recoverAt: e.recoverAt, tokenFingerprint: e.tokenFingerprint,
      credentialProfile: e.credentialProfile, budgetWindow: e.budgetWindow,
    };
  } finally {
    await releaseJob('hk_rate');
  }
  return result;
}

function rateResultWatermark(result) {
  if (!result || !result.ok || result.skipped) return null;
  return CoreDate.normalizeBusinessDate(result.rateDate) || null;
}

module.exports = {
  rateResultWatermark,
  fetchHkRate,
  fetchRealtimeHkRate,
  parseRealtimeHkRateHtml,
  ensureHkRate,
  ensureRealtimeHkRate,
  isHkTradingTime,
  historicalRateResult,
  runHkRateJob,
  getCurrentFxRate,
  getCurrentFxRateSnapshot,
  getRealtimeRefreshStatus,
  REALTIME_RATE_MAX_AGE_MS,
};

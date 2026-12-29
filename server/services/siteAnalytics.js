// 网站数据看板：身份归属、统计上下文、双层内部识别、事件接收与运行采样。
// 明确区分「统计事实」「运行采样」和「依赖健康」，绝不采集持仓明细、金额、搜索词或完整 URL。
'use strict';

const crypto = require('crypto');
const os = require('os');
const { pool } = require('../db/connection');
const { redis, redisUsable, SECRET } = require('../config');
const accessControl = require('./accessControl');
const Catalog = require('../../public/shared/analytics-catalog');
const repository = require('../repositories/siteAnalyticsRepository.js');
const { purgeAnalyticsData } = repository;

const VISITOR_COOKIE = 'site_visitor';
const VISITOR_MAX_AGE = 30 * 24 * 60 * 60;
const EVENT_BATCH_MAX = 20;
const PROPERTY_MAX_BYTES = 4096;
const RUNTIME_CACHE_TTL = 30 * 1000;
const DASHBOARD_CACHE_TTL = 60 * 1000;
const MEMORY_CACHE_MAX = 128;
const CLASSIFICATION_RULE_VERSION = 2;
const APP_PROCESS = `${os.hostname()}:${process.pid}`.slice(0, 120);

const EVENT_NAMES = new Set(Object.keys(Catalog.EVENTS));
const SERVER_ONLY_EVENTS = new Set(
  Object.keys(Catalog.EVENTS).filter((k) => Catalog.EVENTS[k].serverOnly)
);
const PAGE_KEYS = new Set(Object.keys(Catalog.PAGES));
const SAFE_VALUE_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const BOT_UA_RE = /\b(bot|spider|crawler|curl|wget|python-requests|go-http-client|headlesschrome|playwright|puppeteer|lighthouse|uptime-kuma)\b/i;
// 12.2 / 2026-12-28 Item 12 客户端相对耗时字段白名单（与 analytics-catalog.js / telemetry.js 共用单源目录，不存毫秒原值）。
const PERF_TIMING_FLOWS = new Set(
  (Catalog.PERF_TIMING && Array.isArray(Catalog.PERF_TIMING.flows))
    ? Catalog.PERF_TIMING.flows
    : ['feedback_submit', 'holdings_refresh', 'holdings_enter', 'nav_save', 'bond_list_load', 'indices_overview_load', 'stock_selection_screen', 'deeplink_open']
);
const PERF_TIMING_STAGES = (Catalog.PERF_TIMING && Array.isArray(Catalog.PERF_TIMING.stages))
  ? Catalog.PERF_TIMING.stages.slice()
  : ['click_to_request', 'request_to_response', 'response_to_render', 'render_to_confirm', 'intent_to_trusted', 'intent_to_fresh', 'intent_to_confirmed'];
const PERF_TIMING_BUCKETS = new Set(
  (Catalog.PERF_TIMING && Array.isArray(Catalog.PERF_TIMING.buckets))
    ? Catalog.PERF_TIMING.buckets
    : ['0_100', '100_300', '300_1000', '1000_3000', '3000_10000', '10000_plus']
);
const PERF_TIMING_OUTCOMES = new Set(
  (Catalog.PERF_TIMING && Array.isArray(Catalog.PERF_TIMING.outcomes))
    ? Catalog.PERF_TIMING.outcomes
    : ['ok', 'stale', 'error', 'timeout', 'aborted', 'rejected']
);

const memoryCache = new Map();
const appRuntimeBuckets = new Map();
let dependencyHealthCache = null;
const MAX_RUNTIME_RETRY_BUCKETS = 240;

function isEnabled() {
  return process.env.SITE_ANALYTICS_ENABLED !== '0';
}

function subjectKeyVersion() {
  const n = Number(process.env.SITE_ANALYTICS_KEY_VERSION || 2);
  return Number.isInteger(n) && n >= 2 ? n : 2;
}

function analyticsSecret() {
  const value = String(process.env.SITE_ANALYTICS_SECRET || '');
  return value.length >= 32 ? value : '';
}

function previousAnalyticsSecrets() {
  const raw = String(process.env.SITE_ANALYTICS_PREVIOUS_SECRETS || '').trim();
  if (!raw) return [];
  return raw.split(',').map((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    const colon = trimmed.indexOf(':');
    if (colon > 0 && /^\d+$/.test(trimmed.slice(0, colon))) {
      const ver = Number(trimmed.slice(0, colon));
      const sec = trimmed.slice(colon + 1);
      return sec.length >= 32 ? { version: ver, secret: sec } : null;
    }
    return trimmed.length >= 32 ? { version: 2, secret: trimmed } : null;
  }).filter(Boolean);
}

function hmacWithSecret(secret, value) {
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

function hmac(value) {
  const secret = analyticsSecret();
  if (!secret) return null;
  return hmacWithSecret(secret, value);
}

function contextHmac(value) {
  const key = analyticsSecret() || String(SECRET || 'site-analytics-ctx-fallback');
  return hmacWithSecret(key, value);
}

function sha(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqualHex(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  if (left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
  } catch (_) {
    return false;
  }
}

function parseCookie(header) {
  const result = {};
  String(header || '').split(';').forEach(pair => {
    const at = pair.indexOf('=');
    if (at < 0) return;
    try {
      result[pair.slice(0, at).trim()] = decodeURIComponent(pair.slice(at + 1).trim());
    } catch (_) {
      result[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
    }
  });
  return result;
}

function visitorKeyFromValue(value) {
  const secret = analyticsSecret();
  const match = /^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(String(value || ''));
  if (!secret || !match) return null;
  const expected = hmac('visitor-cookie:' + match[1]);
  if (!expected || !safeEqualHex(expected, match[2])) return null;
  return hmac('visitor:' + match[1]);
}

function requestVisitorKey(req) {
  const cookies = parseCookie(req && req.headers && req.headers.cookie);
  return visitorKeyFromValue(cookies[VISITOR_COOKIE]);
}

function ensureVisitorCookie(req, res) {
  const cookies = parseCookie(req && req.headers && req.headers.cookie);
  const existing = cookies[VISITOR_COOKIE];
  const existingKey = visitorKeyFromValue(existing);
  const reset = String(req && req.headers && req.headers['x-site-analytics-reset'] || '').trim() === '1';
  if (existingKey && !reset) {
    req.analyticsIdentity = { visitorKey: existingKey };
    return req.analyticsIdentity;
  }
  const secret = analyticsSecret();
  if (!secret) {
    req.analyticsIdentity = { visitorKey: null };
    return req.analyticsIdentity;
  }
  const id = crypto.randomBytes(16).toString('hex');
  const signed = id + '.' + hmac('visitor-cookie:' + id);
  const secure = req.secure || (req.headers && req.headers['x-forwarded-proto'] === 'https');
  const parts = [
    `${VISITOR_COOKIE}=${encodeURIComponent(signed)}`,
    `Max-Age=${VISITOR_MAX_AGE}`,
    'Path=/', 'HttpOnly', 'SameSite=Lax'
  ];
  if (secure) parts.push('Secure');
  if (res && typeof res.append === 'function') res.append('Set-Cookie', parts.join('; '));
  req.analyticsIdentity = { visitorKey: hmac('visitor:' + id) };
  return req.analyticsIdentity;
}

function clearVisitorCookie(req, res) {
  const secure = req && (req.secure || (req.headers && req.headers['x-forwarded-proto'] === 'https'));
  const parts = [`${VISITOR_COOKIE}=`, 'Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (secure) parts.push('Secure');
  if (res && typeof res.append === 'function') res.append('Set-Cookie', parts.join('; '));
}

// 兼容一期间的用户名键；二期正式使用基于不可复用 users.subject_id 的 subjectKeyV2
function userKey(username) {
  return username ? hmac('user:' + username) : null;
}

function subjectKeyV2(subjectId, version = subjectKeyVersion(), secret = analyticsSecret()) {
  if (!subjectId || !secret) return null;
  return hmacWithSecret(secret, `subject:v${version}:${String(subjectId)}`);
}

function allSubjectKeysForDeletion(subjectId) {
  if (!subjectId) return [];
  const pairs = [];
  const seen = new Set();
  const add = (ver, sec) => {
    const key = subjectKeyV2(subjectId, ver, sec);
    if (!key) return;
    const sig = `${ver}:${key}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    pairs.push({ version: ver, userKey: key });
  };
  const currentSec = analyticsSecret();
  if (currentSec) {
    add(subjectKeyVersion(), currentSec);
    if (subjectKeyVersion() !== 2) add(2, currentSec);
  }
  for (const prev of previousAnalyticsSecrets()) {
    add(prev.version, prev.secret);
  }
  return pairs;
}

function computeTelemetryContext({ subjectId, authVersion, loginNonce, prefVersion }) {
  if (!subjectId || !loginNonce) return '';
  const payload = `telemetry-ctx:v2:${String(subjectId)}:${Number(authVersion || 1)}:${String(loginNonce)}:${Number(prefVersion || 1)}`;
  return contextHmac(payload);
}

function hashFlowRef(flowType, flowId) {
  if (!flowType || flowId == null || flowId === '') return '';
  const payload = `flow:v2:${String(flowType)}:${String(flowId)}`;
  return (hmac(payload) || sha(payload)).slice(0, 48);
}

function hashTargetRef(targetType, targetCode) {
  if (!targetType || targetCode == null || targetCode === '') return '';
  const payload = `target:v2:${String(targetType)}:${String(targetCode)}`;
  return (hmac(payload) || sha(payload)).slice(0, 48);
}

function isAnomalyUserAgent(ua) {
  const text = String(ua || '').trim();
  if (!text) return false;
  return BOT_UA_RE.test(text);
}

function isInternalListUser(username) {
  if (!username) return false;
  const users = String(process.env.SITE_ANALYTICS_INTERNAL_USERS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  return users.includes(username);
}

// 双层内部访问分类（第四节）：
// 第一层（环境与页面）：非生产环境、后台页面、异常爬虫不进入生产运营报表，不可用「包含内部访问」放回；
// 第二层（人员）：以事件发生时的有效后台角色（accessControl.isStaffActor，不含仅前台角色）或显式测试名单为准。
function classifyTraffic(req, targetActor, pageKey, override = null) {
  let envClass = 'prod';
  const reqPath = String((req && (req.originalUrl || req.path)) || '');
  const pg = String(pageKey || '');
  if (process.env.NODE_ENV !== 'production') {
    envClass = 'non_prod';
  } else if (pg.startsWith('admin') || reqPath.startsWith('/admin') || reqPath.startsWith('/api/admin')) {
    envClass = 'admin_page';
  } else if (req && isAnomalyUserAgent(req.get && req.get('user-agent'))) {
    envClass = 'anomaly';
  }

  let actorClass = 'external';
  let reason = 'guest';
  if (override && override.actor_class) {
    actorClass = override.actor_class;
    reason = `override:${override.reason || 'manual_correction'}`;
  } else if (targetActor && targetActor.username) {
    if (accessControl.isStaffActor(targetActor)) {
      actorClass = 'internal_staff';
      reason = 'effective_staff_role';
    } else if (isInternalListUser(targetActor.username)) {
      actorClass = 'internal_list';
      reason = 'env_internal_list';
    } else {
      actorClass = 'external';
      reason = 'external_user';
    }
  } else if (targetActor === 'unknown') {
    actorClass = 'unknown';
    reason = 'actor_unverified';
  }

  return {
    envClass,
    actorClass,
    classificationReason: reason,
    classificationRuleVersion: CLASSIFICATION_RULE_VERSION,
    internal: envClass !== 'prod' || actorClass !== 'external',
  };
}

function cleanSourceDomain(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw);
    const hostname = parsed.hostname.toLowerCase();
    return /^[a-z0-9.-]{1,120}$/.test(hostname) ? hostname : '';
  } catch (_) { return ''; }
}

function sourceDomain(req) {
  const value = req && req.get && (req.get('referer') || req.get('origin'));
  const source = cleanSourceDomain(value);
  const requestHost = cleanSourceDomain(req && req.get && req.get('host'));
  return source && source !== requestHost ? source : '';
}

function sessionKey(value) {
  const text = String(value || '').trim();
  return /^[a-zA-Z0-9._:-]{8,128}$/.test(text) ? sha('session:' + text) : null;
}

function validPageKey(value, clientVersion = 2) {
  const resolved = Catalog.resolvePageKey(value, { clientVersion });
  return resolved.ok ? resolved.pageKey : '';
}

function safeValue(value) {
  const text = String(value == null ? '' : value).trim();
  return SAFE_VALUE_RE.test(text) ? text : '';
}

function boundedInteger(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) return null;
  return number;
}

function sanitizeProperties(eventName, input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const output = {};
  const put = (key, value) => { if (value !== null && value !== '') output[key] = value; };
  if (eventName === 'engagement') put('duration_sec', boundedInteger(source.duration_sec, 1, 600));
  if (eventName === 'filter_apply') put('filter_name', safeValue(source.filter_name));
  if (eventName === 'detail_open') put('detail_type', safeValue(source.detail_type));
  if (eventName === 'register_view' || eventName === 'register_submit') put('step', safeValue(source.step));
  if (eventName === 'telemetry_init') {
    put('script_version', safeValue(source.script_version));
    if (['ready', 'disabled', 'error'].includes(source.init_status)) put('init_status', source.init_status);
  }
  if (eventName === 'import_result') {
    put('import_type', safeValue(source.import_type));
    if (['success', 'failure'].includes(source.result)) put('result', source.result);
    if (['0', '1_10', '11_50', '51_200', '200_plus'].includes(source.count_bucket)) put('count_bucket', source.count_bucket);
  }
  if (eventName === 'feature_action' || eventName === 'feature_result') {
    put('action_key', safeValue(source.action_key));
    put('filter_name', safeValue(source.filter_name));
    put('detail_type', safeValue(source.detail_type));
    put('entry_source', safeValue(source.entry_source));
    put('progress_mode', safeValue(source.progress_mode));
    if (['0', '1_10', '11_50', '51_200', '200_plus'].includes(source.count_bucket)) put('count_bucket', source.count_bucket);
  }
  // 12.2 客户端相对耗时：只收白名单流程、档位与结果状态，绝不保存毫秒原值或页面明细。
  if (eventName === 'perf_timing') {
    if (PERF_TIMING_FLOWS.has(source.flow)) put('flow', source.flow);
    PERF_TIMING_STAGES.forEach((key) => {
      if (PERF_TIMING_BUCKETS.has(source[key])) put(key, source[key]);
    });
    if (PERF_TIMING_OUTCOMES.has(source.outcome)) put('outcome', source.outcome);
  }
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > PROPERTY_MAX_BYTES) return null;
  return output;
}

function occurredAt(value, now = Date.now()) {
  if (value == null || value === '') return new Date(now);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  if (date.getTime() > now + 5 * 60 * 1000 || date.getTime() < now - 24 * 60 * 60 * 1000) return null;
  return date;
}

function sanitizeEvent(raw, options = {}) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const server = options.server === true;
  const now = options.now != null ? Number(options.now) : Date.now();
  const eventName = String(item.event_name || item.eventName || '');
  if (!EVENT_NAMES.has(eventName) || (!server && SERVER_ONLY_EVENTS.has(eventName))) return { error: '事件类型不允许' };

  // 12.2 分档耗时事件：只能带白名单流程与档位，禁止用顶层通用计时字段还原精确毫秒；
  // 非法流程/档位或空属性直接拒绝，不能以空属性静默入库。
  if (eventName === 'perf_timing') {
    if (item.duration_ms != null || item.durationMs != null || item.started_at != null || item.startedAt != null
      || item.ended_at != null || item.endedAt != null) {
      return { error: '分档耗时事件不允许携带精确计时' };
    }
    const perfSource = item.properties && typeof item.properties === 'object' && !Array.isArray(item.properties) ? item.properties : {};
    if (!PERF_TIMING_FLOWS.has(perfSource.flow)) return { error: '耗时流程未登记' };
    let perfStageCount = 0;
    let perfInvalidStage = false;
    PERF_TIMING_STAGES.forEach((key) => {
      if (perfSource[key] == null || perfSource[key] === '') return;
      if (!PERF_TIMING_BUCKETS.has(perfSource[key])) { perfInvalidStage = true; return; }
      perfStageCount++;
    });
    if (perfInvalidStage) return { error: '耗时档位不合法' };
    if (perfSource.outcome != null && perfSource.outcome !== '' && !PERF_TIMING_OUTCOMES.has(perfSource.outcome)) {
      return { error: '耗时结果状态不合法' };
    }
    if (perfStageCount === 0 && !PERF_TIMING_OUTCOMES.has(perfSource.outcome)) return { error: '耗时事件缺少有效档位' };
  }

  const clientVer = boundedInteger(item.client_version || item.clientVersion, 1, 20) || 2;
  const pageResolved = Catalog.resolvePageKey(item.page_key || item.pageKey, { clientVersion: clientVer });
  if (!pageResolved.ok) return { error: pageResolved.error || '页面标识不允许' };
  const pageKey = pageResolved.pageKey;

  const eventId = String(item.event_id || item.eventId || '');
  if (!/^[a-zA-Z0-9._:-]{8,80}$/.test(eventId)) return { error: '事件编号无效' };
  const occurred = occurredAt(item.occurred_at || item.occurredAt, now);
  if (!occurred) return { error: '事件时间无效' };
  const properties = sanitizeProperties(eventName, item.properties);
  if (!properties) return { error: '事件属性过大' };

  if (eventName === 'page_view' && item.page_view_id && !/^[a-zA-Z0-9._:-]{8,80}$/.test(String(item.page_view_id))) {
    return { error: '页面访问编号无效' };
  }

  let actionKey = safeValue(item.action_key || item.actionKey || properties.action_key || '');
  if (eventName === 'feature_action' || eventName === 'feature_result') {
    const act = Catalog.resolveAction(actionKey);
    if (!act) return { error: '操作标识未登记' };
    if (!server && act.serverOnly) return { error: '服务端专属操作不允许客户端上报' };
  } else if (!actionKey) {
    if (eventName === 'filter_apply') actionKey = 'filter_apply';
    else if (eventName === 'register_submit') actionKey = 'register_submit';
    else if (eventName === 'register_success') actionKey = 'register_complete';
    else if (eventName === 'watchlist_add_success') actionKey = (item.target_type === 'bond' || item.module === 'bond' || pageKey === 'bond.analysis') ? 'bond_watchlist_add' : 'watchlist_add';
    else if (eventName === 'import_result') actionKey = 'nav_import_save';
  }

  const actMeta = Catalog.resolveAction(actionKey);
  let featureKey = safeValue(item.feature_key || item.featureKey || '');
  if (actMeta && actMeta.featureKey) featureKey = actMeta.featureKey;
  if (!featureKey || !Object.prototype.hasOwnProperty.call(Catalog.FEATURES, featureKey)) {
    featureKey = pageResolved.featureKey || '';
  }
  if (eventName === 'watchlist_add_success' && (item.target_type === 'bond' || item.module === 'bond' || pageKey === 'bond.analysis')) {
    featureKey = 'convertible_bond';
  }

  let startedAt = null;
  let endedAt = null;
  let durationMs = null;
  if (item.started_at != null || item.ended_at != null || item.duration_ms != null) {
    const s = item.started_at != null ? new Date(item.started_at) : null;
    const e = item.ended_at != null ? new Date(item.ended_at) : occurred;
    const durInput = item.duration_ms != null ? Number(item.duration_ms) : (s && e ? e.getTime() - s.getTime() : null);
    if ((s && !Number.isFinite(s.getTime())) || !Number.isFinite(e.getTime())) {
      return { error: '计时起止时间无效' };
    }
    if (s && e.getTime() <= s.getTime()) return { error: '计时结束时间必须晚于开始时间' };
    if (s && (s.getTime() < now - 25 * 60 * 60 * 1000 || e.getTime() > now + 5 * 60 * 1000)) {
      return { error: '计时区间超出允许时间范围' };
    }
    if (!Number.isFinite(durInput) || durInput < 0 || durInput > 3600000) {
      return { error: '计时毫秒数超出允许范围' };
    }
    if (eventName === 'engagement' && durInput <= 0) {
      return { error: '零秒计时片段不予入库' };
    }
    startedAt = s || new Date(e.getTime() - Math.round(durInput));
    endedAt = e;
    durationMs = Math.round(durInput);
  } else if (eventName === 'engagement') {
    const sec = boundedInteger(properties.duration_sec, 1, 600);
    if (!sec) return { error: '有效停留必须提供正数时长' };
    durationMs = sec * 1000;
    endedAt = occurred;
    startedAt = new Date(occurred.getTime() - durationMs);
  }

  const targetType = ['stock', 'bond', 'article', 'course', 'lesson', 'account', 'review', 'classroom', 'feedback', ''].includes(String(item.target_type || ''))
    ? String(item.target_type || '') : '';
  const resultStatus = server && ['success', 'failure', 'pending', 'delivered', ''].includes(String(item.result_status || ''))
    ? String(item.result_status || '') : '';
  const failureCategory = server ? safeValue(item.failure_category || '') : '';

  return {
    eventId,
    occurredAt: occurred,
    eventName,
    pageKey,
    featureKey,
    actionKey,
    resultStatus,
    failureCategory,
    flowRefHash: server ? safeValue(item.flow_ref_hash || '') : '',
    targetType,
    targetRefHash: server ? safeValue(item.target_ref_hash || '') : '',
    module: safeValue(item.module || (pageResolved.page && pageResolved.page.module) || ''),
    entry: safeValue(item.entry),
    deviceType: ['mobile', 'desktop', 'tablet', 'unknown'].includes(item.device_type) ? item.device_type : 'unknown',
    sessionKey: sessionKey(item.session_id),
    pageViewId: item.page_view_id ? String(item.page_view_id).slice(0, 80) : null,
    sourceDomain: cleanSourceDomain(item.source_domain || item.sourceDomain),
    dataVersion: 2,
    startedAt,
    endedAt,
    durationMs,
    segmentSeq: boundedInteger(item.segment_seq, 0, 1000000),
    attemptId: safeValue(item.attempt_id || ''),
    properties,
  };
}

function currentUser(req) {
  return (req && req.authUser && req.authUser.username) || (req && req.session && req.session.user) || '';
}

function createAuthError(status, message, extra = {}) {
  const error = new Error(message);
  error.status = status;
  Object.assign(error, extra);
  return error;
}

async function insertEvents(events, identity = {}) {
  if (!events.length || !isEnabled()) return { accepted: 0, disabled: !isEnabled() };
  const result = await repository.insertSiteEvents({ events, identity });
  return { accepted: result.rowCount || 0, received: events.length, rejectedDeleted: Boolean(result.rejectedDeleted) };
}

async function ingestTelemetry(req, events) {
  if (!Array.isArray(events) || events.length < 1 || events.length > EVENT_BATCH_MAX) {
    throw createAuthError(400, `一次最多提交 ${EVENT_BATCH_MAX} 条事件`);
  }

  const ctxHeader = String(req && req.get && req.get('X-Site-Analytics-Ctx') || '').trim();
  const modeHeader = String(req && req.get && req.get('X-Site-Analytics-Mode') || '').trim();
  const optOutHeader = String(req && req.get && req.get('X-Site-Analytics-Opt-Out') || '').trim() === '1';

  const authUser = req && req.authUser;
  if (authUser) {
    if (authUser.analyticsOptOut || optOutHeader) {
      return { accepted: 0, optedOut: true, stopRetry: true };
    }
    const expectedCtx = computeTelemetryContext({
      subjectId: authUser.subject_identity,
      authVersion: authUser.auth_version,
      loginNonce: req.session && req.session.analyticsNonce,
      prefVersion: authUser.analyticsPrefVersion || 1,
    });
    if (!ctxHeader || !expectedCtx || !safeEqualHex(ctxHeader, expectedCtx)) {
      throw createAuthError(403, '统计上下文已失效，请刷新当前身份状态', {
        code: 'ANALYTICS_CONTEXT_MISMATCH',
        stopRetry: true,
      });
    }
  } else {
    if (ctxHeader || modeHeader === 'authenticated') {
      throw createAuthError(403, '登录状态已结束，旧批次事件不作为游客重放', {
        code: 'ANALYTICS_CONTEXT_MISMATCH',
        stopRetry: true,
      });
    }
    if (modeHeader === 'pending') {
      throw createAuthError(403, '尚未取得可信身份，暂不归属', {
        code: 'ANALYTICS_IDENTITY_PENDING',
        stopRetry: true,
      });
    }
    if (optOutHeader) {
      return { accepted: 0, optedOut: true, stopRetry: true };
    }
  }

  const normalized = [];
  for (const item of events) {
    const result = sanitizeEvent(item);
    if (result.error) throw createAuthError(400, result.error);
    normalized.push(result);
  }

  const identity = (req && req.analyticsIdentity) || ensureVisitorCookie(req, { append: () => {} });
  if (authUser && authUser.subject_identity) {
    const keyVer = subjectKeyVersion();
    const uKey = subjectKeyV2(authUser.subject_identity, keyVer);
    identity.subjectKeyVersion = keyVer;
    identity.userKey = uKey;
    const state = await repository.readTargetUserAnalyticsState(authUser.username).catch(() => null);
    if (state) {
      if (state.analytics_opt_out) return { accepted: 0, optedOut: true, stopRetry: true };
      identity.cohortMembership = state.is_member ? 'member' : 'non_member';
      identity.cohortLearner = state.is_learner ? 'learner' : 'non_learner';
    }
    const override = await repository.readActiveInternalOverride(keyVer, uKey, normalized[0].occurredAt).catch(() => null);
    const cls = classifyTraffic(req, authUser, normalized[0].pageKey, override);
    Object.assign(identity, cls);
  } else {
    identity.subjectKeyVersion = 1;
    identity.userKey = null;
    const cls = classifyTraffic(req, null, normalized[0].pageKey, null);
    Object.assign(identity, cls);
  }
  identity.sourceDomain = sourceDomain(req);

  return insertEvents(normalized, identity);
}

function serverEventId(eventName, dedupeKey) {
  return `server:${eventName}:${sha(dedupeKey || crypto.randomUUID()).slice(0, 48)}`;
}

async function recordServerEvent(eventName, data = {}, options = {}) {
  if (!SERVER_ONLY_EVENTS.has(eventName) || !isEnabled()) return { accepted: 0, disabled: !isEnabled() };

  const targetUsername = options.targetUsername || options.username || (options.req && currentUser(options.req));
  const isStaffTargetOverride = Boolean(options.targetUsername && options.req && options.req.authUser && options.targetUsername !== options.req.authUser.username);

  if (!isStaffTargetOverride && options.req && String(options.req.get && options.req.get('X-Site-Analytics-Opt-Out') || '').trim() === '1') {
    return { accepted: 0, optedOut: true };
  }

  let targetState = null;
  if (targetUsername) {
    targetState = await repository.readTargetUserAnalyticsState(targetUsername).catch(() => null);
  }

  // 若目标用户存在，必须核验主体与统计退出偏好；无法核验或已退出时停止采集（§6.7 / §7.2）
  if (targetUsername && !targetState) {
    return { accepted: 0, rejectedUnverified: true };
  }
  if (targetState && targetState.analytics_opt_out) {
    return { accepted: 0, optedOut: true };
  }
  if (!isStaffTargetOverride && options.req && options.req.authUser && options.req.authUser.analyticsOptOut) {
    return { accepted: 0, optedOut: true };
  }

  const keyVer = subjectKeyVersion();
  const uKey = targetState && targetState.subject_identity
    ? subjectKeyV2(targetState.subject_identity, keyVer)
    : null;

  const identity = (!isStaffTargetOverride && options.req && options.req.analyticsIdentity)
    ? { ...options.req.analyticsIdentity }
    : { visitorKey: (!isStaffTargetOverride && options.req) ? requestVisitorKey(options.req) : null };

  const requestSession = isStaffTargetOverride
    ? null
    : (options.sessionId || (options.req && options.req.get && options.req.get('X-Site-Session')));

  const flowRefHash = data.flowRefHash || hashFlowRef(data.flowType, data.flowId);
  const targetRefHash = data.targetRefHash || hashTargetRef(data.targetType, data.targetCode);

  const event = sanitizeEvent({
    event_id: serverEventId(eventName, options.dedupeKey || `${eventName}:${targetUsername || 'anon'}:${Date.now()}`),
    occurred_at: data.occurredAt || new Date(),
    event_name: eventName,
    page_key: data.pageKey || data.page_key || (eventName === 'register_success' ? 'register' : 'holdings.dashboard'),
    feature_key: data.featureKey || data.feature_key || '',
    action_key: data.actionKey || data.action_key || '',
    result_status: data.resultStatus || data.result_status || (eventName === 'register_success' || eventName === 'watchlist_add_success' ? 'success' : ''),
    failure_category: data.failureCategory || data.failure_category || '',
    flow_ref_hash: flowRefHash,
    target_type: data.targetType || data.target_type || '',
    target_ref_hash: targetRefHash,
    attempt_id: data.attemptId || data.attempt_id || '',
    module: data.module,
    entry: data.entry,
    device_type: data.deviceType || 'unknown',
    session_id: requestSession,
    source_domain: (!isStaffTargetOverride && options.req) ? sourceDomain(options.req) : '',
    properties: data.properties || data,
  }, { server: true });

  if (event.error) return { accepted: 0, error: event.error };

  const actorForClassify = targetState
    ? { username: targetState.username, grantedPermissions: targetState.permissions || [] }
    : (isStaffTargetOverride ? 'unknown' : ((options.req && options.req.authUser) || null));

  const override = uKey
    ? await repository.readActiveInternalOverride(keyVer, uKey, event.occurredAt).catch(() => null)
    : null;
  const cls = classifyTraffic(isStaffTargetOverride ? null : options.req, actorForClassify, event.pageKey, override);

  return insertEvents([event], {
    visitorKey: identity.visitorKey,
    subjectKeyVersion: keyVer,
    userKey: uKey,
    sourceDomain: event.sourceDomain || ((!isStaffTargetOverride && options.req) ? sourceDomain(options.req) : ''),
    sessionKey: event.sessionKey,
    cohortMembership: targetState ? (targetState.is_member ? 'member' : 'non_member') : null,
    cohortLearner: targetState ? (targetState.is_learner ? 'learner' : 'non_learner') : null,
    ...cls,
  });
}

function bucketStart(date = new Date()) {
  const value = new Date(date);
  value.setUTCSeconds(0, 0);
  return value;
}

// 运行时长互斥分桶：100 毫秒到 1 秒保留原有细桶，1 秒以上细分到 1/2/3/5/10/30 秒，
// 用于区分 2 秒与 20 秒级慢请求；历史数据只有粗桶 gte1000，读取时单列，不再新写入。
const DURATION_BUCKETS = Object.freeze([
  { key: 'lt100', upperMs: 100, estimateMs: 50, slow: false },
  { key: 'ms100_499', upperMs: 500, estimateMs: 250, slow: false },
  { key: 'ms500_999', upperMs: 1000, estimateMs: 750, slow: false },
  { key: 'ms1000_1999', upperMs: 2000, estimateMs: 1500, slow: true },
  { key: 'ms2000_2999', upperMs: 3000, estimateMs: 2500, slow: true },
  { key: 'ms3000_4999', upperMs: 5000, estimateMs: 4000, slow: true },
  { key: 'ms5000_9999', upperMs: 10000, estimateMs: 7500, slow: true },
  { key: 'ms10000_29999', upperMs: 30000, estimateMs: 20000, slow: true },
  { key: 'gte30000', upperMs: Infinity, estimateMs: 30000, slow: true },
]);
const LEGACY_DURATION_BUCKET_KEY = 'gte1000';

function emptyDurationBuckets() {
  const buckets = {};
  DURATION_BUCKETS.forEach(item => { buckets[item.key] = 0; });
  return buckets;
}

function durationBucketKey(durationMs) {
  const value = Math.max(Number(durationMs) || 0, 0);
  for (const item of DURATION_BUCKETS) {
    if (value < item.upperMs) return item.key;
  }
  return DURATION_BUCKETS[DURATION_BUCKETS.length - 1].key;
}

// 慢请求数（≥1 秒）= 所有 1 秒以上互斥桶之和 + 历史粗桶 gte1000（历史数据无法细分，单列相加）。
function countSlowRequests(buckets) {
  const source = (buckets && typeof buckets === 'object') ? buckets : {};
  let count = Number(source[LEGACY_DURATION_BUCKET_KEY]) || 0;
  DURATION_BUCKETS.forEach(item => {
    if (item.slow) count += Number(source[item.key]) || 0;
  });
  return count;
}

function runtimeBucket(key, bucket, routeKey, sampleType = 'request') {
  let item = appRuntimeBuckets.get(key);
  if (!item) {
    item = { layer: 'app', bucketStart: bucket, routeKey, requestKind: 'unknown', requestCount: 0,
      status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, durationBuckets: emptyDurationBuckets(),
      status429: 0,
      bytesSent: 0, errorCount: 0, sampleType, coverageStatus: 'complete', eventLoopP50Ms: null, eventLoopP95Ms: null, eventLoopMaxMs: null };
    appRuntimeBuckets.set(key, item);
  }
  return item;
}

function resolveFullRequestPath(req) {
  if (!req) return '';
  const base = String(req.baseUrl || '');
  const sub = String(req.path || '');
  if (base) return base + (sub === '/' ? '' : sub);
  if (req.originalUrl) return String(req.originalUrl).split('?')[0];
  return sub;
}

function normalizedRoute(pathname) {
  const raw = String(pathname || '').split('?')[0].replace(/\\+/g, '/');
  if (!raw || raw === '/health' || raw === '/ready') return '';
  if (raw.startsWith('/admin') || raw.startsWith('/api/admin')) return '';
  if (raw.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|map)$/i)) return '';
  return raw.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id')
    // F-06 脱敏：账户名可能含中文或敏感字符，必须在其它规则之前归并为占位符。
    .replace(/\/accounts\/[^/]+(?=\/|$)/gi, '/accounts/:account')
    .replace(/\/nav\/\d{4}-\d{2}-\d{2}(?=\/|$)/gi, '/nav/:date')
    .replace(/\/data\/[^/]+(?=\/|$)/gi, '/data/:account')
    .replace(/\/knowledge\/share\/[^/]+(?=\/|$)/gi, '/knowledge/share/:token')
    .replace(/\/s\/security\/(?:stock|bond)\/[^/]+(?=\/|$)/gi, '/s/security/:kind/:code')
    .replace(/\/(?:stock-analysis|bond-analysis|security-hub)\/[^/]+(?=\/(?:refresh|context|statements)(?:\/|$)|$)/gi, (m) => m.slice(0, m.lastIndexOf('/')) + '/:code')
    .replace(/\/\d{5}\.HK(?=\/|$)/gi, '/:code')
    .replace(/\/\d{6}(?:\.(?:SH|SZ|BJ))?(?=\/|$)/gi, '/:code')
    .replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 160);
}

function requestKind(pathname) {
  const raw = String(pathname || '');
  if (raw.startsWith('/api/')) return 'api';
  if (raw.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|map)$/i)) return 'static';
  return 'page';
}

function recordAppRequest(req, res, startedAt) {
  const fullPath = resolveFullRequestPath(req);
  if (fullPath.startsWith('/api/telemetry')) return null;
  const status = Number(res && res.statusCode) || 0;
  // F-06：客户端主动断开（未完成响应即 close）不能算作 2xx 成功，按 4xx 类中断统计，避免高估成功率。
  const aborted = Boolean((req && req.timing && req.timing.aborted === true) || (req && req.aborted === true)
    || (res && res.writableEnded === false && req && req.destroyed === true));
  let routeKey = normalizedRoute(fullPath);
  if (!routeKey) return null;
  if (status === 404 && req && !req.route && !fullPath.startsWith('/api/')) {
    routeKey = '__not_found__';
  }
  const bucket = bucketStart();
  const key = `${bucket.toISOString()}:${routeKey}`;
  const item = runtimeBucket(key, bucket, routeKey);
  item.requestKind = routeKey === '__not_found__' ? 'unknown' : requestKind(fullPath);
  item.requestCount++;
  if (aborted) item.status4xx++;
  else if (status >= 200 && status < 300) item.status2xx++;
  else if (status >= 300 && status < 400) item.status3xx++;
  else if (status === 429) { item.status4xx++; item.status429++; }
  else if (status >= 400 && status < 500) item.status4xx++;
  else if (status >= 500) { item.status5xx++; item.errorCount++; }
  const duration = Math.max(Date.now() - Number(startedAt || Date.now()), 0);
  const bucketKey = durationBucketKey(duration);
  item.durationBuckets[bucketKey] = (Number(item.durationBuckets[bucketKey]) || 0) + 1;
  return { routeKey: item.routeKey, requestKind: item.requestKind };
}

function recordEventLoopSample(sample = {}) {
  const bucket = bucketStart();
  const key = `${bucket.toISOString()}:__event_loop__`;
  const item = runtimeBucket(key, bucket, '__event_loop__', 'event_loop');
  item.eventLoopP50Ms = Number(sample.p50Ms) || 0;
  item.eventLoopP95Ms = Number(sample.p95Ms) || 0;
  item.eventLoopMaxMs = Number(sample.maxMs) || 0;
  item.coverageStatus = 'sampled';
}

async function writeRuntimeRows(rows, client = pool) {
  for (const row of rows) {
    await repository.insert_ops_site_runtime_minute([
      row.layer, row.bucketStart, row.batchId, row.processInstance || APP_PROCESS, row.routeKey || '', row.requestKind || 'unknown',
      row.requestCount || 0, row.status2xx || 0, row.status3xx || 0, row.status4xx || 0, row.status429 || 0, row.status5xx || 0,
      JSON.stringify(row.durationBuckets || {}), row.bytesSent || 0, row.errorCount || 0, row.sampleType || 'request',
      row.coverageStatus || 'complete', row.eventLoopP50Ms, row.eventLoopP95Ms, row.eventLoopMaxMs, row.sourceFile || ''
    ], client);
  }
}

async function flushRuntimeMinute(options) {
  const force = options === true || !!(options && options.force === true);
  const current = bucketStart();
  const ready = [];
  for (const [key, item] of appRuntimeBuckets) {
    if (!force && item.bucketStart >= current) continue;
    ready.push({ ...item, batchId: `app:${APP_PROCESS}:${item.bucketStart.toISOString()}:${item.routeKey}` });
    appRuntimeBuckets.delete(key);
  }
  if (!ready.length || !isEnabled()) return { flushed: 0 };
  try {
    await writeRuntimeRows(ready);
    return { flushed: ready.length };
  } catch (error) {
    for (const item of ready) {
      const key = `${item.bucketStart.toISOString()}:${item.routeKey}`;
      if (!appRuntimeBuckets.has(key)) appRuntimeBuckets.set(key, { ...item, durationBuckets: { ...(item.durationBuckets || {}) } });
    }
    while (appRuntimeBuckets.size > MAX_RUNTIME_RETRY_BUCKETS) appRuntimeBuckets.delete(appRuntimeBuckets.keys().next().value);
    console.warn('[site-analytics] 应用运行采样写入失败:', error.message);
    return { flushed: 0, retrying: ready.length, error: error.message };
  }
}

function parseAnalyticsRange(query = {}) {
  const allowed = new Set(['today', '7d', '30d', '90d']);
  const range = allowed.has(String(query.range || '30d')) ? String(query.range || '30d') : '30d';
  const end = new Date();
  const start = range === 'today'
    ? new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(end)}T00:00:00+08:00`)
    : new Date(end.getTime() - (Number(range.slice(0, -1)) || 30) * 24 * 60 * 60 * 1000);
  return { range, start, end, includeInternal: String(query.include_internal || '') === '1' };
}

function numberRows(rows) {
  return (rows || []).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (value !== null && /^\d+(\.\d+)?$/.test(String(value))) return [key, Number(value)];
    return [key, value];
  })));
}

function percentileFromBuckets(value, percentile) {
  let buckets = value;
  if (typeof buckets === 'string') { try { buckets = JSON.parse(buckets); } catch (_) { buckets = {}; } }
  buckets = buckets && typeof buckets === 'object' ? buckets : {};
  // 历史粗桶 gte1000 只知下界 ≥1 秒，排在下界之后且无法推出上界；落入无上界桶时返回 null 表示“不可估”，
  // 不能拿桶下界冒充上界（如 99 个粗桶 + 1 个 10–30 秒样本的 P95 不能写成 1000 毫秒）。其他桶沿用既有展示口径。
  const limits = [
    ['lt100', 50], ['ms100_499', 250], ['ms500_999', 750], ['gte1000', null],
    ['ms1000_1999', 1500], ['ms2000_2999', 2500], ['ms3000_4999', 4000], ['ms5000_9999', 7500],
    ['ms10000_29999', 20000], ['gte30000', null],
  ];
  const total = limits.reduce((sum, item) => sum + (Number(buckets[item[0]]) || 0), 0);
  if (!total) return null;
  const target = total * percentile;
  let seen = 0;
  for (const item of limits) {
    seen += Number(buckets[item[0]]) || 0;
    if (seen >= target) return item[1];
  }
  return limits[limits.length - 1][1];
}

let cacheEpoch = 1;
function invalidateAnalyticsCache() {
  memoryCache.clear();
  cacheEpoch += 1;
}

async function cacheGet(key, ttl, loader) {
  const fullKey = `v2:${cacheEpoch}:${key}`;
  const now = Date.now();
  const memory = memoryCache.get(fullKey);
  if (memory && memory.expiresAt > now) return memory.value;
  if (redis.ready && redis.client) {
    try {
      const cached = await redis.client.get('site:analytics:' + fullKey);
      if (cached) return JSON.parse(cached);
    } catch (_) { /* Redis 失败时使用有界内存缓存 */ }
  }
  const value = await loader();
  memoryCache.set(fullKey, { expiresAt: now + ttl, value });
  while (memoryCache.size > MEMORY_CACHE_MAX) memoryCache.delete(memoryCache.keys().next().value);
  if (redis.ready && redis.client) {
    try { await redis.client.setEx('site:analytics:' + fullKey, Math.ceil(ttl / 1000), JSON.stringify(value)); } catch (_) {}
  }
  return value;
}

async function getOverview(query = {}) {
  const scope = parseAnalyticsRange(query);
  const cacheKey = `overview:${scope.range}:${scope.includeInternal ? 'internal' : 'public'}`;
  return cacheGet(cacheKey, DASHBOARD_CACHE_TTL, async () => {
    const [overviewData, newUsers, pending] = await Promise.all([
      repository.loadOverviewData(scope),
      repository.select_users([scope.start, scope.end]),
      repository.select_ops_alert_notifications([]),
    ]);
    const summaryRow = numberRows(overviewData.summary)[0] || {};
    summaryRow.new_registrations = Number(newUsers.rows[0] && newUsers.rows[0].new_registrations || 0);
    summaryRow.pending_exceptions = Number(pending.rows[0] && pending.rows[0].pending_exceptions || 0);
    const hasData = Number(summaryRow.pv || 0) > 0 || Number(summaryRow.sessions || 0) > 0;
    return {
      range: scope.range,
      timezone: 'Asia/Shanghai',
      metricVersion: 2,
      generatedAt: new Date().toISOString(),
      summary: summaryRow,
      daily: numberRows(overviewData.daily),
      topPages: numberRows(overviewData.pages),
      devices: numberRows(overviewData.devices),
      coverage: { status: hasData ? 'complete' : 'no_data', source: 'ops.site_events' },
    };
  });
}

async function getTraffic(query = {}) {
  const scope = parseAnalyticsRange(query);
  const cacheKey = `traffic:${scope.range}:${scope.includeInternal ? 'internal' : 'public'}`;
  return cacheGet(cacheKey, DASHBOARD_CACHE_TTL, async () => {
    const trafficData = await repository.loadTrafficData(scope);
    const sources = trafficData.sources || [];
    const entries = trafficData.entries || [];
    return {
      range: scope.range,
      timezone: 'Asia/Shanghai',
      metricVersion: 2,
      sources: numberRows(sources),
      entries: numberRows(entries),
      sessions: numberRows(trafficData.sessions || []),
      pages: numberRows(trafficData.pages || []),
      coverage: { status: sources.length || entries.length ? 'complete' : 'no_data' },
    };
  });
}

async function getBehavior(query = {}) {
  const scope = parseAnalyticsRange(query);
  scope.allowPersonalRecent = query.allowPersonalRecent === true;
  const load = async () => {
    const behaviorData = await repository.loadBehaviorData(scope);
    const events = behaviorData.events || [];
    const recentAggregated = behaviorData.recentAggregated || [];
    const recentIndividual = scope.allowPersonalRecent
      ? (behaviorData.recentIndividual || []).map((row) => ({
          occurred_at: row.occurred_at,
          event_name: row.event_name,
          page_key: row.page_key,
          feature_key: row.feature_key,
          action_key: row.action_key,
          result_status: row.result_status,
          module: row.module,
          entry: row.entry,
          logged_in: row.logged_in,
          user_ref: row.user_key ? `${Number(row.subject_key_version || 2)}:${String(row.user_key)}` : '',
        }))
      : [];
    return {
      range: scope.range,
      timezone: 'Asia/Shanghai',
      metricVersion: 2,
      events: numberRows(events),
      funnel: numberRows(behaviorData.funnel || [])[0] || {},
      details: numberRows(behaviorData.details || []),
      recent: scope.allowPersonalRecent ? recentIndividual : [],
      recentAggregated: numberRows(recentAggregated),
      personalAllowed: scope.allowPersonalRecent,
      coverage: { status: events.length ? 'complete' : 'no_data' },
    };
  };
  if (scope.allowPersonalRecent) return load();
  const cacheKey = `behavior:${scope.range}:${scope.includeInternal ? 'internal' : 'public'}`;
  return cacheGet(cacheKey, DASHBOARD_CACHE_TTL, load);
}

async function getRuntime(query = {}) {
  const scope = parseAnalyticsRange(query);
  const cacheKey = `runtime:${scope.range}`;
  return cacheGet(cacheKey, RUNTIME_CACHE_TTL, async () => {
    const [detailResult, summaryResult, errorRouteResult] = await Promise.all([
      repository.select_ops_site_runtime_minute([scope.start, scope.end]),
      repository.select_ops_site_runtime_minute_1([scope.start, scope.end]),
      repository.select_ops_site_runtime_error_routes([scope.start, scope.end])
    ]);
    const rows = detailResult.rows;
    const enriched = rows.map(row => ({
      ...row,
      p50_ms: percentileFromBuckets(row.duration_buckets, 0.5),
      p95_ms: percentileFromBuckets(row.duration_buckets, 0.95),
      slow_requests: countSlowRequests(row.duration_buckets)
    }));
    const summary = summaryResult.rows.map(row => {
      const durationBuckets = {
        lt100: Number(row.duration_lt100) || 0,
        ms100_499: Number(row.duration_ms100_499) || 0,
        ms500_999: Number(row.duration_ms500_999) || 0,
        ms1000_1999: Number(row.duration_ms1000_1999) || 0,
        ms2000_2999: Number(row.duration_ms2000_2999) || 0,
        ms3000_4999: Number(row.duration_ms3000_4999) || 0,
        ms5000_9999: Number(row.duration_ms5000_9999) || 0,
        ms10000_29999: Number(row.duration_ms10000_29999) || 0,
        gte30000: Number(row.duration_gte30000) || 0,
        gte1000: Number(row.duration_gte1000) || 0,
      };
      return { ...row, duration_buckets: durationBuckets,
        p50_ms: percentileFromBuckets(durationBuckets, 0.5),
        p95_ms: percentileFromBuckets(durationBuckets, 0.95),
        slow_requests: countSlowRequests(durationBuckets),
        sample_rows: Number(row.sample_rows) || 0,
        partial_rows: Number(row.partial_rows) || 0,
      };
    });
    const totalRows = Number(rows[0] && rows[0].total_rows) || 0;
    let appVersion = '';
    try { appVersion = require('../../package.json').appVersion || ''; } catch (_) {}
    // F-04：覆盖状态必须同时反映采集缺失（部分行 coverage_status=partial），不能只看明细是否被截断。
    const partialSamples = summary.reduce((sum, row) => sum + (Number(row.partial_rows) || 0), 0);
    const coverageStatus = !rows.length ? 'no_sample' : (totalRows > rows.length || partialSamples > 0 ? 'partial' : 'complete');
    return {
      range: scope.range,
      timezone: 'Asia/Shanghai',
      rows: numberRows(enriched),
      summary: numberRows(summary),
      errorRoutes: numberRows(errorRouteResult.rows),
      dependency: await getDependencyHealth(),
      process: { rss_mb: Math.round(process.memoryUsage().rss / 1024 / 1024), load_1m: Number(os.loadavg()[0] || 0).toFixed(2), version: appVersion },
      coverage: { status: coverageStatus, rowCount: totalRows, partialSamples: partialSamples }
    };
  });
}

async function getConfigStatus() {
  const { rows } = await repository.select_platform_config();
  const values = Object.fromEntries(rows.map(row => [row.key, row.value]));
  return {
    enabled: isEnabled(),
    secretConfigured: !!analyticsSecret(),
    keyVersion: subjectKeyVersion(),
    retentionDays: Math.min(Math.max(Number(process.env.SITE_ANALYTICS_RETENTION_DAYS || 30), 7), 365),
    nginxConfigured: !!process.env.NGINX_ACCESS_LOG_PATH,
    enabledAt: values.site_analytics_enabled_at || null,
  };
}

async function getDataHealth(query = {}) {
  const scope = parseAnalyticsRange(query);
  const cacheKey = `health:${scope.range}`;
  return cacheGet(cacheKey, RUNTIME_CACHE_TTL, async () => {
    const [events, runtime, cursor, config, datasets, quality, jobs, alerts, budgets, circuits, dependency] = await Promise.all([
      repository.select_ops_site_events([scope.start, scope.end]),
      repository.select_ops_site_runtime_minute_2([scope.start, scope.end]),
      repository.select_ops_sync_cursors(),
      getConfigStatus(),
      repository.select_ops_dataset_partitions(),
      repository.select_ops_data_quality_issues(),
      repository.select_ops_job_schedule_slots(),
      repository.select_ops_alert_notifications_1(),
      repository.select_ops_external_call_budgets(),
      repository.select_ops_external_circuits(),
      getDependencyHealth()
    ]);
    const eventSummary = numberRows(events.rows)[0] || {};
    const runtimeSummary = numberRows(runtime.rows)[0] || {};
    const hasData = Number(eventSummary.count || 0) > 0 || Number(runtimeSummary.row_count || 0) > 0 || datasets.rows.length > 0;
    return {
      range: scope.range,
      timezone: 'Asia/Shanghai',
      events: eventSummary,
      runtime: runtimeSummary,
      nginxCursor: cursor.rows[0] || null,
      config,
      datasets: datasets.rows,
      quality: numberRows(quality.rows),
      jobs: numberRows(jobs.rows),
      alerts: numberRows(alerts.rows),
      budgets: numberRows(budgets.rows),
      circuits: circuits.rows,
      dependency,
      coverage: { status: hasData ? 'complete' : 'no_data' }
    };
  });
}

async function getDependencyHealth() {
  const now = Date.now();
  if (dependencyHealthCache && dependencyHealthCache.expiresAt > now) return dependencyHealthCache.value;
  const database = { configured: true, status: 'error', ready: false, reason: '连接失败' };
  try {
    await Promise.race([
      repository.select_data(),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('数据库检查超时')), 1200); if (timer.unref) timer.unref(); })
    ]);
    database.status = 'ok'; database.ready = true; database.reason = '连接正常';
  } catch (error) { database.reason = error.message || '连接失败'; }

  const configured = !!process.env.REDIS_URL;
  let redisStatus = configured ? 'error' : 'not_configured';
  const required = process.env.REDIS_REQUIRED === '1';
  let redisReason = configured ? '未连接' : (required ? '环境要求 Redis 但未配置' : '未配置（可选依赖）');
  const redisHealthy = typeof redisUsable === 'function' ? redisUsable() : (redis.ready && redis.client);
  if (configured && redisHealthy) {
    try {
      await Promise.race([
        redis.client.ping(),
        new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('PING超时')), 1200); if (timer.unref) timer.unref(); })
      ]);
      redisStatus = 'ok'; redisReason = 'PING正常';
    } catch (error) { redisReason = error.message || 'PING失败'; }
  }
  if (!configured && required) redisStatus = 'error';

  let worker = { status: 'not_seen', ready: false, reason: '未发现 Worker 心跳' };
  if (process.env.NODE_ENV !== 'production') {
    worker = { status: 'disabled', ready: false, reason: '非生产环境不运行后台调度' };
  } else try {
    const result = await repository.select_ops_worker_heartbeats();
    const row = result.rows.find(item => item.role === 'worker') || result.rows[0];
    if (row) {
      const lastSeen = new Date(row.last_seen_at).getTime();
      const ready = row.status === 'running' && Number.isFinite(lastSeen) && lastSeen >= Date.now() - 120000;
      worker = { status: ready ? 'ok' : 'stale', ready, reason: ready ? '心跳正常' : '心跳已过期或 Worker 未运行', workerId: row.worker_id, pid: row.pid, appVersion: row.app_version, lastSeenAt: row.last_seen_at };
    }
  } catch (error) { worker = { status: 'error', ready: false, reason: error.message || '心跳查询失败' }; }

  const value = {
    database,
    redis: { configured, required, status: redisStatus, ready: redisStatus === 'ok', reason: redisReason },
    worker,
    checkedAt: new Date().toISOString()
  };
  dependencyHealthCache = { expiresAt: now + 15000, value };
  return value;
}

module.exports = {
  EVENT_NAMES, PAGE_KEYS, SERVER_ONLY_EVENTS, sanitizeEvent, parseAnalyticsRange,
  subjectKeyVersion, subjectKeyV2, allSubjectKeysForDeletion, userKey,
  computeTelemetryContext, safeEqualHex, hashFlowRef, hashTargetRef, classifyTraffic,
  ensureVisitorCookie, clearVisitorCookie, ingestTelemetry, recordServerEvent, recordAppRequest, recordEventLoopSample,
  flushRuntimeMinute, writeRuntimeRows, getOverview, getTraffic, getBehavior, getRuntime, getDataHealth,
  getConfigStatus, getDependencyHealth, purgeAnalyticsData, normalizedRoute, parseCookie,
  cacheGet, invalidateAnalyticsCache, numberRows,
  DURATION_BUCKETS, emptyDurationBuckets, durationBucketKey, countSlowRequests, percentileFromBuckets,
};

// 网站运营分析客户端 2.0：单调时钟分段计时、登录周期上下文隔离、只发允许枚举，不发敏感正文或完整查询参数。
(function (window) {
  'use strict';
  var document = window.document;
  var navigator = window.navigator;
  var location = window.location;
  var history = window.history;
  var performance = window.performance;
  var BroadcastChannel = window.BroadcastChannel;
  var ENDPOINT = '/api/telemetry/events';
  var ME_ENDPOINT = '/api/me';
  var OPT_OUT_ENDPOINT = '/api/telemetry/opt-out';
  var OPT_OUT_KEY = 'site_analytics_opt_out';
  var SESSION_KEY = 'site_analytics_session';
  var SYNC_STORAGE_KEY = 'site_analytics_ctx_signal';
  var SESSION_MAX_IDLE = 30 * 60 * 1000;
  var FIRST_SEGMENT_MS = 30 * 1000;
  var NEXT_SEGMENT_MS = 60 * 1000;
  var IDLE_TIMEOUT_MS = 60 * 1000;
  var MAX_SEGMENT_MS = 600 * 1000;
  var MAX_QUEUE = 100;
  var MAX_RETRIES = 2;
  var CLIENT_VERSION = 2;

  var queue = [];
  var pendingPreAuth = [];
  var currentPage = '';
  var currentFeature = '';
  var currentPageView = '';
  var sessionId = '';
  var flushing = false;
  var retryTimer = 0;
  var segmentTimer = 0;
  var identityResetPending = false;
  var detailMarkers = {};
  var initialSourceDomain = '';
  var retryDelayMs = 10000;
  var refreshAttemptedForMismatch = false;
  var bc = null;

  var authState = {
    loaded: false,
    mode: 'pending', // pending | authenticated | guest
    username: null,
    accountIdentity: '',
    analyticsContext: '',
    accountOptOut: false,
    prefVersion: 1,
    authEpoch: 0,
  };

  var lastInteractionMono = perfNow();
  var lastInteractionWall = Date.now();
  var activeSegment = null;
  var segmentSeqByPageView = {};

  var FALLBACK_PAGES = {
    home: true, login: true, register: true, profile: true, changelog: true, 'membership.join': true,
    'holdings.dashboard': true, 'holdings.positions': true, 'holdings.trades': true, 'holdings.nav': true,
    'holdings.review': true, 'position.compare': true,
    'ipo.calendar': true, 'ipo.report': true,
    'bond.safety': true, 'bond.cycle': true, 'bond.valuation': true, 'bond.list': true,
    'bond.redemption': true, 'bond.revision': true, 'bond.analysis': true,
    'stock.selection': true, 'stock.analysis': true, 'market.volatility': true,
    'knowledge.list': true, 'knowledge.detail': true, 'knowledge.share': true,
    'courses.list': true, 'courses.lesson': true, 'courses.homework': true,
    'arbitrage.list': true, 'arbitrage.detail': true,
    'classroom.play': true, 'feedback.list': true, 'feedback.detail': true, 'notifications.inbox': true,
  };

  var FALLBACK_ALLOWED = {
    page_view: true, engagement: true, detail_open: true, filter_apply: true,
    register_view: true, register_submit: true, telemetry_init: true, feature_action: true,
    perf_timing: true,
  };

  // 12.2 / 2026-12-28 Item 12 客户端相对耗时：仅上报白名单流程与分档，不传原始毫秒、账户、证券或页面明细；沿用既有统计同意、退出与限流。
  var FALLBACK_PERF_FLOWS = {
    feedback_submit: true,
    holdings_refresh: true,
    holdings_enter: true,
    nav_save: true,
    bond_list_load: true,
    indices_overview_load: true,
    stock_selection_screen: true,
    deeplink_open: true,
  };
  var FALLBACK_PERF_STAGES = [
    'click_to_request',
    'request_to_response',
    'response_to_render',
    'render_to_confirm',
    'intent_to_trusted',
    'intent_to_fresh',
    'intent_to_confirmed',
  ];

  function isAllowedPerfFlow(flow) {
    var cat = catalog();
    if (cat && cat.PERF_TIMING && Array.isArray(cat.PERF_TIMING.flows)) {
      return cat.PERF_TIMING.flows.indexOf(flow) >= 0;
    }
    return Boolean(FALLBACK_PERF_FLOWS[flow]);
  }

  function perfStagesList() {
    var cat = catalog();
    if (cat && cat.PERF_TIMING && Array.isArray(cat.PERF_TIMING.stages)) {
      return cat.PERF_TIMING.stages;
    }
    return FALLBACK_PERF_STAGES;
  }

  function perfBucket(ms) {
    var value = Number(ms);
    if (!isFinite(value) || value < 0) return '';
    if (value < 100) return '0_100';
    if (value < 300) return '100_300';
    if (value < 1000) return '300_1000';
    if (value < 3000) return '1000_3000';
    if (value < 10000) return '3000_10000';
    return '10000_plus';
  }

  var FALLBACK_PERF_OUTCOMES = {
    ok: true,
    stale: true,
    error: true,
    timeout: true,
    aborted: true,
    rejected: true,
  };

  function isAllowedPerfOutcome(outcome) {
    if (!outcome) return false;
    var cat = catalog();
    if (cat && cat.PERF_TIMING && Array.isArray(cat.PERF_TIMING.outcomes)) {
      return cat.PERF_TIMING.outcomes.indexOf(outcome) >= 0;
    }
    return Boolean(FALLBACK_PERF_OUTCOMES[outcome]);
  }

  function buildPerfProperties(flow, timings, outcome) {
    if (!isAllowedPerfFlow(flow) || !timings || typeof timings !== 'object') return null;
    var stages = perfStagesList();
    var props = { flow: flow };
    var any = false;
    for (var i = 0; i < stages.length; i += 1) {
      var name = stages[i];
      var bucket = perfBucket(timings[name]);
      if (bucket) { props[name] = bucket; any = true; }
    }
    if (isAllowedPerfOutcome(outcome)) {
      props.outcome = outcome;
      any = true;
    }
    return any ? props : null;
  }

  function trackPerf(flow, timings, options) {
    try {
      var opts = options || {};
      var props = buildPerfProperties(flow, timings, opts.outcome);
      if (!props || disabled()) return null;
      enqueueEvent('perf_timing', opts.page_key || currentPage || 'home', opts.module || currentFeature || '',
        opts.entry || 'timing', props, {});
      return props;
    } catch (_) { return null; }
  }

  var PAGE_LOCATION_MAP = {
    '/': 'home', '/index.html': 'home', '/login.html': 'login', '/join.html': 'membership.join',
    '/ipo-report.html': 'ipo.report', '/share-knowledge.html': 'knowledge.share',
    '/bond-revision-motive.html': 'bond.revision', '/classroom.html': 'classroom.play',
  };

  function perfNow() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function catalog() {
    return (typeof window !== 'undefined' && window.SiteAnalyticsCatalog) ? window.SiteAnalyticsCatalog : null;
  }

  function resolvePageInfo(pageKey) {
    var cat = catalog();
    if (cat && typeof cat.resolvePageKey === 'function') {
      return cat.resolvePageKey(pageKey, { clientVersion: CLIENT_VERSION });
    }
    var key = String(pageKey || '').trim();
    if (!key || !FALLBACK_PAGES[key]) return { ok: false, pageKey: '', featureKey: '' };
    return { ok: true, pageKey: key, featureKey: key.split('.')[0] };
  }

  function isAllowedEvent(eventName) {
    var cat = catalog();
    if (cat && cat.EVENTS && Object.prototype.hasOwnProperty.call(cat.EVENTS, eventName)) {
      return !cat.EVENTS[eventName].serverOnly;
    }
    return Boolean(FALLBACK_ALLOWED[eventName]);
  }

  function browserOptedOut() {
    try { return window.localStorage.getItem(OPT_OUT_KEY) === '1'; } catch (_) { return false; }
  }

  function disabled() {
    return browserOptedOut() || Boolean(authState.accountOptOut);
  }

  function id() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'ev_' + String(Date.now()) + '_' + Math.random().toString(16).slice(2, 12);
  }

  function resetSessionId(generateNew) {
    try { window.localStorage.removeItem(SESSION_KEY); } catch (_) {}
    try { window.sessionStorage.removeItem(SESSION_KEY); } catch (_) {}
    sessionId = generateNew && !disabled() ? getSessionId() : '';
  }

  function getSessionId() {
    if (disabled()) return '';
    try {
      var storage = window.localStorage;
      var value = storage.getItem(SESSION_KEY);
      var parts = value ? value.split('|') : [];
      var now = Date.now();
      if (!parts[0] || !Number(parts[1]) || now - Number(parts[1]) >= SESSION_MAX_IDLE) parts = [id()];
      storage.setItem(SESSION_KEY, parts[0] + '|' + now);
      return parts[0];
    } catch (_) {
      try {
        var fallback = window.sessionStorage.getItem(SESSION_KEY);
        if (fallback) return fallback;
        fallback = id();
        window.sessionStorage.setItem(SESSION_KEY, fallback);
        return fallback;
      } catch (__) {
        return sessionId || (sessionId = id());
      }
    }
  }

  function pageForLocation() {
    var path = window.location.pathname || '/';
    var direct = PAGE_LOCATION_MAP[path];
    if (path !== '/' && path !== '/index.html') return direct || '';
    var params = new URLSearchParams(window.location.search || '');
    var main = params.get('main') || 'home';
    if (main === 'holdings') {
      var hSub = params.get('sub');
      return hSub === 'positions' ? 'holdings.positions' : hSub === 'trades' ? 'holdings.trades' : hSub === 'earnings' ? 'holdings.nav' : 'holdings.dashboard';
    }
    if (main === 'holdings-review') return 'holdings.review';
    if (main === 'position-compare') return 'position.compare';
    if (main === 'ipo') return 'ipo.calendar';
    if (main === 'stock-selection') return 'stock.selection';
    if (main === 'stock-analysis') return 'stock.analysis';
    if (main === 'market-volatility') return 'market.volatility';
    if (main === 'arbitrage') return params.get('case') ? 'arbitrage.detail' : 'arbitrage.list';
    if (main === 'knowledge') return 'knowledge.list';
    if (main === 'courses') {
      if (params.get('homework')) return 'courses.homework';
      if (params.get('lesson')) return 'courses.lesson';
      return 'courses.list';
    }
    if (main === 'feedback') return params.get('feedback') ? 'feedback.detail' : 'feedback.list';
    if (main === 'notifications') return 'notifications.inbox';
    if (main === 'bond-safety') {
      var bSub = params.get('sub');
      var bCand = 'bond.' + bSub;
      return resolvePageInfo(bCand).ok ? bCand : 'bond.safety';
    }
    var r = resolvePageInfo(main);
    return r.ok ? r.pageKey : 'home';
  }

  function referrerDomain() {
    try {
      var referrer = document.referrer;
      if (!referrer) return '';
      var hostname = new URL(referrer, window.location.href).hostname.toLowerCase();
      if (!hostname || hostname === String(window.location.hostname || '').toLowerCase()) return '';
      return hostname.slice(0, 120);
    } catch (_) { return ''; }
  }

  function deviceType() {
    var width = window.innerWidth || 0;
    if (width && width <= 760) return 'mobile';
    if (width && width <= 1024) return 'tablet';
    return 'desktop';
  }

  function endpoint(p) { return typeof window.api === 'function' ? window.api(p || ENDPOINT) : (p || ENDPOINT); }
  function cleanProperties(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function snapshotContext() {
    return {
      mode: authState.mode,
      analyticsContext: authState.analyticsContext || '',
      prefVersion: authState.prefVersion || 1,
      authEpoch: authState.authEpoch,
      sessionId: getSessionId(),
    };
  }

  function clearSegmentTimer() {
    if (segmentTimer) {
      clearTimeout(segmentTimer);
      segmentTimer = 0;
    }
  }

  function isForegroundFocused() {
    if (typeof document === 'undefined') return false;
    if (document.visibilityState === 'hidden') return false;
    if (typeof document.hasFocus === 'function') return document.hasFocus();
    return true;
  }

  function startActiveSegment() {
    if (!currentPage || disabled() || !isForegroundFocused()) return;
    if (activeSegment) return;
    var pv = currentPageView || id();
    currentPageView = pv;
    var seq = (segmentSeqByPageView[pv] || 0) + 1;
    segmentSeqByPageView[pv] = seq;
    activeSegment = {
      pageKey: currentPage,
      featureKey: currentFeature || resolvePageInfo(currentPage).featureKey || '',
      pageViewId: pv,
      seq: seq,
      startWallMs: Date.now(),
      startMono: perfNow(),
      ctx: snapshotContext(),
    };
    scheduleSegmentTimer();
  }

  function finalizeActiveSegment(reason) {
    clearSegmentTimer();
    var seg = activeSegment;
    if (!seg) return;
    activeSegment = null;

    var nowMono = perfNow();
    var nowWall = Date.now();
    var maxEndMono = Math.min(nowMono, lastInteractionMono + IDLE_TIMEOUT_MS);
    var monoDur = Math.round(maxEndMono - seg.startMono);
    var wallCap = Math.max(0, (lastInteractionWall + IDLE_TIMEOUT_MS) - seg.startWallMs);
    var wallElapsed = Math.max(0, nowWall - seg.startWallMs);
    var durationMs = Math.min(monoDur, wallCap, wallElapsed, MAX_SEGMENT_MS);

    // 同一尾段只结算一次；零秒/不足 1 秒尾段不发送；上下文已切换或退出统计时不发送
    if (!Number.isFinite(durationMs) || durationMs < 1000) return;
    if (disabled()) return;
    if (seg.ctx && seg.ctx.authEpoch !== authState.authEpoch) return;

    var endedWall = seg.startWallMs + durationMs;
    var durSec = Math.max(1, Math.min(600, Math.round(durationMs / 1000)));
    enqueueEvent('engagement', seg.pageKey, seg.featureKey, reason || 'active', {
      duration_sec: durSec,
    }, {
      feature_key: seg.featureKey,
      page_view_id: seg.pageViewId,
      started_at: new Date(seg.startWallMs).toISOString(),
      ended_at: new Date(endedWall).toISOString(),
      duration_ms: durationMs,
      segment_seq: seg.seq,
    }, seg.ctx);
  }

  function scheduleSegmentTimer() {
    clearSegmentTimer();
    if (!activeSegment || disabled() || !isForegroundFocused()) return;
    var seg = activeSegment;
    var nowMono = perfNow();
    var targetInterval = seg.seq === 1 ? FIRST_SEGMENT_MS : NEXT_SEGMENT_MS;
    var remainingToSegment = Math.max(250, (seg.startMono + targetInterval) - nowMono);
    var remainingToIdle = Math.max(250, (lastInteractionMono + IDLE_TIMEOUT_MS) - nowMono);
    var waitMs = Math.min(remainingToSegment, remainingToIdle);

    segmentTimer = setTimeout(function () {
      segmentTimer = 0;
      if (!activeSegment || disabled()) return;
      var curMono = perfNow();
      if (!isForegroundFocused() || (curMono - lastInteractionMono >= IDLE_TIMEOUT_MS)) {
        finalizeActiveSegment('idle');
        flush();
        return;
      }
      var elapsed = curMono - activeSegment.startMono;
      var threshold = activeSegment.seq === 1 ? FIRST_SEGMENT_MS : NEXT_SEGMENT_MS;
      if (elapsed >= threshold - 150) {
        var pv = activeSegment.pageViewId;
        var fk = activeSegment.featureKey;
        var pk = activeSegment.pageKey;
        finalizeActiveSegment('active');
        flush();
        if (currentPage === pk && currentPageView === pv && isForegroundFocused() && (perfNow() - lastInteractionMono < IDLE_TIMEOUT_MS)) {
          var nextSeq = (segmentSeqByPageView[pv] || 0) + 1;
          segmentSeqByPageView[pv] = nextSeq;
          activeSegment = {
            pageKey: pk,
            featureKey: fk,
            pageViewId: pv,
            seq: nextSeq,
            startWallMs: Date.now(),
            startMono: perfNow(),
            ctx: snapshotContext(),
          };
          scheduleSegmentTimer();
        }
      } else {
        scheduleSegmentTimer();
      }
    }, waitMs);
  }

  function enqueueEvent(eventName, pageKey, moduleName, entry, properties, extra, forcedCtx) {
    if (!isAllowedEvent(eventName) || disabled()) return;
    var resolved = resolvePageInfo(pageKey);
    if (!resolved.ok) return;

    var item = Object.assign({
      event_id: id(),
      client_version: CLIENT_VERSION,
      occurred_at: (extra && extra.ended_at) || new Date().toISOString(),
      event_name: eventName,
      page_key: resolved.pageKey,
      feature_key: (extra && extra.feature_key) || resolved.featureKey || '',
      action_key: (extra && extra.action_key) || '',
      module: moduleName || resolved.featureKey || '',
      entry: entry || '',
      device_type: deviceType(),
      page_view_id: (extra && extra.page_view_id) || currentPageView || '',
      source_domain: initialSourceDomain,
      properties: cleanProperties(properties),
    }, extra || {});

    if (authState.mode === 'pending') {
      if (pendingPreAuth.length >= 50) pendingPreAuth.shift();
      pendingPreAuth.push(item);
      return;
    }

    var ctx = forcedCtx || snapshotContext();
    if (ctx.mode === 'authenticated' && !ctx.analyticsContext) return;
    item.session_id = ctx.sessionId || getSessionId();
    item.__ctx = ctx;

    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push(item);
    if (queue.length >= 10) flush();
  }

  function drainPendingWithAuthState() {
    if (authState.mode === 'pending' || !pendingPreAuth.length) return;
    if (disabled() || (authState.mode === 'authenticated' && !authState.analyticsContext)) {
      pendingPreAuth = [];
      return;
    }
    var ctx = snapshotContext();
    var buffered = pendingPreAuth.splice(0, pendingPreAuth.length);
    for (var i = 0; i < buffered.length; i += 1) {
      var item = buffered[i];
      item.session_id = ctx.sessionId;
      item.__ctx = ctx;
      if (queue.length >= MAX_QUEUE) queue.shift();
      queue.push(item);
    }
  }

  function applyAuthSnapshot(next, meta) {
    var mode = !next || !next.loaded
      ? 'pending'
      : (next.username ? 'authenticated' : 'guest');
    var nextCtx = String((next && next.analyticsContext) || '');
    var nextAccountOptOut = Boolean(next && next.analyticsOptOut);
    var nextPrefVer = Number((next && next.analyticsPrefVersion) || 1);
    var nextUser = (next && next.username) ? String(next.username) : null;
    var nextId = String((next && next.accountIdentity) || '');

    var contextChanged = (authState.mode !== 'pending') && (
      authState.mode !== mode ||
      authState.username !== nextUser ||
      authState.accountIdentity !== nextId ||
      authState.analyticsContext !== nextCtx ||
      authState.prefVersion !== nextPrefVer ||
      authState.accountOptOut !== nextAccountOptOut
    );

    if (contextChanged) {
      // 登录、退出、换号或偏好变化：立即丢弃旧上下文未发队列并重置会话
      activeSegment = null;
      clearSegmentTimer();
      queue = [];
      identityResetPending = true;
      authState.authEpoch += 1;
      resetSessionId(!nextAccountOptOut && !browserOptedOut());
    }

    authState.loaded = Boolean(next && next.loaded);
    authState.mode = mode;
    authState.username = nextUser;
    authState.accountIdentity = nextId;
    authState.analyticsContext = nextCtx;
    authState.accountOptOut = nextAccountOptOut;
    authState.prefVersion = nextPrefVer;
    refreshAttemptedForMismatch = false;

    if (disabled()) {
      queue = [];
      pendingPreAuth = [];
      activeSegment = null;
      clearSegmentTimer();
    } else if (authState.loaded) {
      drainPendingWithAuthState();
      if (currentPage && !activeSegment && isForegroundFocused()) {
        startActiveSegment();
      }
      if (queue.length) flush();
    }

    if (meta && meta.broadcast) {
      broadcastSync({
        kind: nextAccountOptOut ? 'opt_out' : 'context_changed',
        epoch: authState.authEpoch,
        optOut: nextAccountOptOut,
      });
    }
  }

  function syncFromSiteAuth(reason) {
    if (!window.SiteAuth || typeof window.SiteAuth.getAnalyticsState !== 'function') return false;
    var st = window.SiteAuth.getAnalyticsState();
    applyAuthSnapshot({
      loaded: st.loaded,
      username: window.SiteAuth.getUsername ? window.SiteAuth.getUsername() : null,
      accountIdentity: window.SiteAuth.getAccountIdentity ? window.SiteAuth.getAccountIdentity() : '',
      analyticsContext: st.analyticsContext,
      analyticsOptOut: st.analyticsOptOut,
      analyticsPrefVersion: st.analyticsPrefVersion,
    }, { broadcast: reason === 'auth_changed' });
    return true;
  }

  function fetchStandaloneAuth() {
    return fetch(endpoint(ME_ENDPOINT), { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
      .then(function (resp) { return resp && resp.ok ? resp.json() : null; })
      .then(function (data) {
        if (!data) return;
        applyAuthSnapshot({
          loaded: true,
          username: data.username || null,
          accountIdentity: data.accountIdentity || '',
          analyticsContext: data.analyticsContext || '',
          analyticsOptOut: Boolean(data.analyticsOptOut),
          analyticsPrefVersion: Number(data.analyticsPrefVersion || 1),
        });
      })
      .catch(function () {});
  }

  function broadcastSync(payload) {
    var msg = Object.assign({ ts: Date.now() }, payload || {});
    try {
      if (bc) bc.postMessage(msg);
    } catch (_) {}
    try {
      window.localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(msg));
    } catch (_) {}
  }

  function handleSyncSignal(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'opt_out') {
      queue = [];
      pendingPreAuth = [];
      activeSegment = null;
      clearSegmentTimer();
    }
    if (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function') {
      window.SiteAuth.refreshProfile({ reason: 'cross_tab_sync', forceNew: true });
    } else {
      fetchStandaloneAuth();
    }
  }

  function track(eventName, pageKey, moduleName, entry, properties) {
    enqueueEvent(eventName, pageKey, moduleName, entry, properties, {});
  }

  function trackPage(pageKey, moduleName, entry) {
    if (!pageKey || pageKey === 'admin') return;
    var resolved = resolvePageInfo(pageKey);
    if (!resolved.ok) return;
    if (resolved.pageKey === currentPage) return;

    finalizeActiveSegment('switch');
    currentPage = resolved.pageKey;
    currentFeature = resolved.featureKey || '';
    currentPageView = id();
    detailMarkers = {};
    enqueueEvent('page_view', currentPage, moduleName || currentFeature, entry || 'nav', {}, {
      page_view_id: currentPageView,
      feature_key: currentFeature,
    });
    lastInteractionMono = perfNow();
    lastInteractionWall = Date.now();
    startActiveSegment();
  }

  function trackDetail(data) {
    data = data || {};
    var pageKey = data.page_key || currentPage || 'home';
    var resolved = resolvePageInfo(pageKey);
    if (!resolved.ok) return;
    var marker = currentPageView + ':' + resolved.pageKey + ':' + String(data.detail_key || 'default');
    if (detailMarkers[marker]) return;
    detailMarkers[marker] = true;
    enqueueEvent('detail_open', resolved.pageKey, data.module || resolved.featureKey, data.entry || 'detail', data.properties || {}, {
      feature_key: resolved.featureKey,
      target_type: data.target_type || '',
    });
  }

  function trackAction(actionKey, data) {
    data = data || {};
    var actKey = String(actionKey || '').trim();
    if (!actKey) return;
    var cat = catalog();
    var actMeta = cat && typeof cat.resolveAction === 'function' ? cat.resolveAction(actKey) : null;
    if (actMeta && actMeta.serverOnly) return;
    var pageKey = data.page_key || currentPage || 'home';
    var resolved = resolvePageInfo(pageKey);
    if (!resolved.ok) return;
    var featKey = (actMeta && actMeta.featureKey) || data.feature_key || resolved.featureKey || '';
    var props = Object.assign({}, cleanProperties(data.properties), { action_key: actKey });
    if (data.filter_name) props.filter_name = data.filter_name;
    if (data.detail_type) props.detail_type = data.detail_type;
    if (data.entry_source) props.entry_source = data.entry_source;
    if (data.progress_mode) props.progress_mode = data.progress_mode;
    enqueueEvent('feature_action', resolved.pageKey, data.module || featKey, data.entry || 'action', props, {
      action_key: actKey,
      feature_key: featKey,
      target_type: data.target_type || '',
    });
  }

  function flush() {
    if (flushing || !queue.length || disabled()) return;
    if (authState.mode === 'pending') return;

    // 仅发送同当前生效 epoch 一致的事件；过期上下文直接清理
    queue = queue.filter(function (item) {
      return item && item.__ctx && item.__ctx.authEpoch === authState.authEpoch;
    });
    if (!queue.length) return;

    flushing = true;
    var firstCtx = queue[0].__ctx;
    var batchRaw = [];
    while (queue.length && batchRaw.length < 20) {
      var head = queue[0];
      if (!head || !head.__ctx || head.__ctx.analyticsContext !== firstCtx.analyticsContext || head.__ctx.mode !== firstCtx.mode) {
        break;
      }
      batchRaw.push(queue.shift());
    }
    var payloadEvents = batchRaw.map(function (item) {
      var copy = Object.assign({}, item);
      delete copy.__ctx;
      return copy;
    });

    var body;
    try { body = JSON.stringify({ events: payloadEvents }); } catch (_) { flushing = false; return; }

    var headers = {
      'Content-Type': 'application/json',
      'X-Site-Analytics-Mode': firstCtx.mode || 'guest',
    };
    if (firstCtx.analyticsContext) headers['X-Site-Analytics-Ctx'] = firstCtx.analyticsContext;
    if (identityResetPending) headers['X-Site-Analytics-Reset'] = '1';

    fetch(endpoint(ENDPOINT), {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: body,
      keepalive: true,
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (json) {
        return { response: response, json: json };
      });
    }).then(function (pack) {
      var response = pack.response;
      var json = pack.json;
      if (response.ok) {
        retryDelayMs = 10000;
        identityResetPending = false;
        if (json && json.optedOut) {
          authState.accountOptOut = true;
          queue = [];
        }
        return;
      }
      // 403 或明确要求 stopRetry 时直接停发，绝不把账号事件重放给游客或死循环重试
      if (response.status === 403 || response.status === 400 || (json && json.stopRetry)) {
        retryDelayMs = 10000;
        if (json && json.code === 'ANALYTICS_CONTEXT_MISMATCH' && !refreshAttemptedForMismatch) {
          refreshAttemptedForMismatch = true;
          if (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function') {
            window.SiteAuth.refreshProfile({ reason: 'telemetry_mismatch', forceNew: true });
          } else {
            fetchStandaloneAuth();
          }
        }
        return;
      }
      if (response.status === 429 || response.status >= 500) {
        var retryAfter = Number(response.headers && response.headers.get && response.headers.get('Retry-After'));
        retryDelayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60000) : 10000;
        var retryBatch = batchRaw.filter(function (item) {
          item.__retry = (item.__retry || 0) + 1;
          return item.__retry <= MAX_RETRIES && item.__ctx && item.__ctx.authEpoch === authState.authEpoch;
        });
        queue = retryBatch.concat(queue).slice(0, MAX_QUEUE);
      }
    }).catch(function () {
      var retryBatch = batchRaw.filter(function (item) {
        item.__retry = (item.__retry || 0) + 1;
        return item.__retry <= MAX_RETRIES && item.__ctx && item.__ctx.authEpoch === authState.authEpoch;
      });
      queue = retryBatch.concat(queue).slice(0, MAX_QUEUE);
    }).finally(function () {
      flushing = false;
      if (queue.length && !disabled() && !retryTimer) {
        retryTimer = setTimeout(function () { retryTimer = 0; flush(); }, retryDelayMs);
      }
    });
  }

  function onUserInteraction() {
    if (disabled()) return;
    lastInteractionMono = perfNow();
    lastInteractionWall = Date.now();
    if (currentPage && !activeSegment && isForegroundFocused()) {
      startActiveSegment();
    }
  }

  function init() {
    var page = pageForLocation();
    if (!page) return;
    initialSourceDomain = referrerDomain();

    if (typeof BroadcastChannel === 'function') {
      try {
        bc = new BroadcastChannel('site_analytics_sync');
        bc.onmessage = function (ev) { handleSyncSignal(ev && ev.data); };
      } catch (_) {}
    }
    window.addEventListener('storage', function (ev) {
      if (ev && ev.key === SYNC_STORAGE_KEY && ev.newValue) {
        try { handleSyncSignal(JSON.parse(ev.newValue)); } catch (_) {}
      } else if (ev && ev.key === OPT_OUT_KEY) {
        handleSyncSignal({ kind: browserOptedOut() ? 'opt_out' : 'opt_in' });
      }
    });

    window.addEventListener('site:auth-changed', function () { syncFromSiteAuth('auth_changed'); });
    window.addEventListener('site:analytics-context', function () { syncFromSiteAuth('context_changed'); });

    if (!syncFromSiteAuth('init')) {
      fetchStandaloneAuth();
    }

    if (!disabled()) {
      var resolved = resolvePageInfo(page);
      currentPage = resolved.ok ? resolved.pageKey : page;
      currentFeature = resolved.featureKey || '';
      currentPageView = id();
      enqueueEvent('page_view', currentPage, currentFeature, 'direct', {}, {
        page_view_id: currentPageView,
        feature_key: currentFeature,
      });
      enqueueEvent('telemetry_init', currentPage, 'telemetry', 'boot', {
        script_version: String(CLIENT_VERSION),
        init_status: 'ready',
      }, {});
      if (isForegroundFocused()) startActiveSegment();
    }

    ['click', 'keydown', 'scroll', 'touchstart', 'pointerdown'].forEach(function (evName) {
      window.addEventListener(evName, onUserInteraction, { passive: true });
    });

    window.addEventListener('blur', function () {
      finalizeActiveSegment('blur');
      flush();
    });

    window.addEventListener('focus', function () {
      lastInteractionMono = perfNow();
      lastInteractionWall = Date.now();
      if (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function' && authState.loaded) {
        // 失焦后恢复按需同步，不在计时器中轮询
        window.SiteAuth.refreshProfile({ reason: 'focus_resume' });
      }
      startActiveSegment();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        finalizeActiveSegment('hide');
        flush();
      } else {
        lastInteractionMono = perfNow();
        lastInteractionWall = Date.now();
        startActiveSegment();
      }
    });

    window.addEventListener('pagehide', function () {
      finalizeActiveSegment('leave');
      flush();
    });
    window.addEventListener('beforeunload', function () {
      finalizeActiveSegment('leave');
      flush();
    });
  }

  window.SiteTelemetry = {
    trackPage: trackPage,
    trackEvent: function (eventName, data) {
      data = data || {};
      track(eventName, data.page_key || currentPage || 'home', data.module, data.entry, data.properties || data);
    },
    trackDetail: trackDetail,
    trackAction: trackAction,
    trackPerf: trackPerf,
    perfBucket: perfBucket,
    buildPerfProperties: buildPerfProperties,
    scheduleForegroundAction: function (delayMs, actionKey, data, guardFn) {
      return setTimeout(function () {
        if (!disabled() && isForegroundFocused() && (!guardFn || guardFn())) {
          trackAction(actionKey, data);
        }
      }, Math.max(1000, Number(delayMs) || 30000));
    },
    flush: flush,
    getSessionId: getSessionId,
    isOptedOut: disabled,
    isBrowserOptedOut: browserOptedOut,
    isAccountOptedOut: function () { return Boolean(authState.accountOptOut); },
    getStatus: function () {
      return {
        mode: authState.mode,
        browserOptOut: browserOptedOut(),
        accountOptOut: Boolean(authState.accountOptOut),
        effectiveOptOut: disabled(),
        prefVersion: authState.prefVersion,
        currentPage: currentPage,
      };
    },
    getHeaders: function (base) {
      var headers = Object.assign({}, base || {});
      if (disabled()) {
        headers['X-Site-Analytics-Opt-Out'] = '1';
        return headers;
      }
      var sid = getSessionId();
      if (sid) headers['X-Site-Session'] = sid;
      if (authState.analyticsContext) headers['X-Site-Analytics-Ctx'] = authState.analyticsContext;
      headers['X-Site-Analytics-Mode'] = authState.mode || 'pending';
      return headers;
    },
    disable: function (options) {
      var scopeAccount = Boolean(options && options.account);
      try { window.localStorage.setItem(OPT_OUT_KEY, '1'); } catch (_) {}
      resetSessionId(false);
      queue = [];
      pendingPreAuth = [];
      activeSegment = null;
      clearSegmentTimer();
      identityResetPending = true;
      document.cookie = 'site_visitor=; Max-Age=0; Path=/';
      broadcastSync({ kind: 'opt_out', optOut: true });
      fetch(endpoint(OPT_OUT_ENDPOINT), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Site-Analytics-Opt-Out': '1' },
        body: JSON.stringify({ optOut: true, scope: scopeAccount ? 'account' : 'browser' }),
        keepalive: true,
      }).catch(function () {});
    },
    enable: function () {
      try { window.localStorage.removeItem(OPT_OUT_KEY); } catch (_) {}
      identityResetPending = true;
      authState.authEpoch += 1;
      resetSessionId(!authState.accountOptOut);
      broadcastSync({ kind: 'opt_in', optOut: Boolean(authState.accountOptOut) });
      if (!disabled() && currentPage && isForegroundFocused()) {
        startActiveSegment();
      }
    },
    applyAccountOptOut: function (optOut, prefVersion) {
      applyAuthSnapshot({
        loaded: true,
        username: authState.username,
        accountIdentity: authState.accountIdentity,
        analyticsContext: authState.analyticsContext,
        analyticsOptOut: Boolean(optOut),
        analyticsPrefVersion: Number(prefVersion || authState.prefVersion || 1),
      }, { broadcast: true });
    },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
}(typeof window !== 'undefined' ? window : globalThis));

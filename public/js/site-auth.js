// ========== 站内轻量共享会话与权限模块（2026-11-30 权限二期 §9.3.1）==========
// 主站（index.html）、管理后台（admin.html）与模拟沙盘（classroom.html）共用本模块：
// - 唯一从 /api/me 同步当前账号状态、不透明 accountIdentity、staff 标识与动作权限；
// - 提供 hasAction(code) / hasAnyAction(codes) / getAccountIdentity() / refreshProfile()；
// - 并发刷新自动合并；切号即递增 sessionEpoch 并丢弃旧响应对界面的影响；
// - AppSession 与 SiteSession 转发到本模块，迁移期保持完全兼容。
(function (global) {
  'use strict';

  if (global.SiteAuth) return;

  var state = {
    username: null,
    accountIdentity: '',
    staff: false,
    roles: [],
    permissions: [],
    actions: {},
    capabilities: {},
    siteFeatures: { coursesPublic: false },
    analyticsContext: '',
    analyticsOptOut: false,
    analyticsPrefVersion: 1,
    profile: null,
    loaded: false,
    sessionEpoch: 0,
    lastRefreshedAt: 0,
  };

  var inFlightRefresh = null;

  function normalizeSiteFeatures(raw, fallback) {
    var base = (fallback && typeof fallback === 'object') ? fallback : { coursesPublic: false };
    var src = raw && raw.siteFeatures && typeof raw.siteFeatures === 'object' ? raw.siteFeatures : null;
    if (!src) return { coursesPublic: Boolean(base.coursesPublic) };
    return {
      coursesPublic: Boolean(src.coursesPublic),
    };
  }

  function normalizeProfile(raw, prevSiteFeatures) {
    var siteFeatures = normalizeSiteFeatures(raw, prevSiteFeatures);
    if (!raw || !raw.username) {
      return {
        username: null,
        accountIdentity: '',
        staff: false,
        roles: [],
        permissions: [],
        actions: {},
        capabilities: {},
        siteFeatures: siteFeatures,
        analyticsContext: '',
        analyticsOptOut: false,
        analyticsPrefVersion: 1,
        profile: null,
      };
    }
    var perms = Array.isArray(raw.permissions) ? raw.permissions.slice() : [];
    var actions = {};
    if (raw.actions && typeof raw.actions === 'object') {
      Object.keys(raw.actions).forEach(function (k) { actions[k] = !!raw.actions[k]; });
    }
    perms.forEach(function (p) { actions[p] = true; });
    return {
      username: String(raw.username),
      accountIdentity: String(raw.accountIdentity || ''),
      staff: Boolean(raw.staff),
      roles: Array.isArray(raw.roles) ? raw.roles.slice() : [],
      permissions: perms,
      actions: actions,
      capabilities: (raw.capabilities && typeof raw.capabilities === 'object') ? Object.assign({}, raw.capabilities) : {},
      siteFeatures: siteFeatures,
      analyticsContext: String(raw.analyticsContext || ''),
      analyticsOptOut: Boolean(raw.analyticsOptOut),
      analyticsPrefVersion: Number(raw.analyticsPrefVersion || 1),
      profile: raw,
    };
  }

  function dispatch(name, detail) {
    try {
      if (typeof global.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
      if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
    } catch (_) {}
  }

  function setProfile(raw, meta) {
    var next = normalizeProfile(raw, state.siteFeatures);
    var prevUser = state.username;
    var prevIdentity = state.accountIdentity;
    var prevPermsKey = state.permissions.slice().sort().join(',');
    var nextPermsKey = next.permissions.slice().sort().join(',');
    var prevFeaturesKey = JSON.stringify(state.siteFeatures || {});
    var nextFeaturesKey = JSON.stringify(next.siteFeatures || {});
    var prevAnalyticsKey = [state.analyticsContext, state.analyticsOptOut ? 1 : 0, state.analyticsPrefVersion].join('|');
    var nextAnalyticsKey = [next.analyticsContext, next.analyticsOptOut ? 1 : 0, next.analyticsPrefVersion].join('|');
    var accountChanged = (prevUser !== next.username) || (prevIdentity !== next.accountIdentity);
    if (accountChanged) state.sessionEpoch += 1;

    state.username = next.username;
    state.accountIdentity = next.accountIdentity;
    state.staff = next.staff;
    state.roles = next.roles;
    state.permissions = next.permissions;
    state.actions = next.actions;
    state.capabilities = next.capabilities;
    state.siteFeatures = next.siteFeatures;
    state.analyticsContext = next.analyticsContext;
    state.analyticsOptOut = next.analyticsOptOut;
    state.analyticsPrefVersion = next.analyticsPrefVersion;
    state.profile = next.profile;
    state.loaded = true;
    state.lastRefreshedAt = Date.now();

    if (accountChanged) {
      dispatch('site:auth-changed', {
        previousUser: prevUser,
        previousIdentity: prevIdentity,
        username: state.username,
        accountIdentity: state.accountIdentity,
        analyticsContext: state.analyticsContext,
        analyticsOptOut: state.analyticsOptOut,
        analyticsPrefVersion: state.analyticsPrefVersion,
        siteFeatures: Object.assign({}, state.siteFeatures),
        sessionEpoch: state.sessionEpoch,
        reason: (meta && meta.reason) || 'sync',
      });
    } else if (prevAnalyticsKey !== nextAnalyticsKey) {
      dispatch('site:analytics-context', {
        username: state.username,
        accountIdentity: state.accountIdentity,
        analyticsContext: state.analyticsContext,
        analyticsOptOut: state.analyticsOptOut,
        analyticsPrefVersion: state.analyticsPrefVersion,
        sessionEpoch: state.sessionEpoch,
        reason: (meta && meta.reason) || 'sync',
      });
    }
    if (prevPermsKey !== nextPermsKey || prevFeaturesKey !== nextFeaturesKey || (meta && meta.forceNotify)) {
      dispatch('site:permissions-updated', {
        username: state.username,
        accountIdentity: state.accountIdentity,
        permissions: state.permissions.slice(),
        actions: Object.assign({}, state.actions),
        siteFeatures: Object.assign({}, state.siteFeatures),
        staff: state.staff,
        reason: (meta && meta.reason) || 'sync',
      });
    }
    return state.profile;
  }

  function clear(reason) {
    inFlightRefresh = null;
    return setProfile(null, { reason: reason || 'logout' });
  }

  function hasAction(code) {
    if (!code || !state.username) return false;
    var key = String(code);
    if (Object.prototype.hasOwnProperty.call(state.actions, key)) return !!state.actions[key];
    return state.permissions.indexOf(key) >= 0;
  }

  function hasAnyAction(codes) {
    if (!Array.isArray(codes) || !codes.length) return false;
    return codes.some(function (c) { return hasAction(c); });
  }

  function hasSiteFeature(key) {
    if (!key) return false;
    return Boolean(state.siteFeatures && state.siteFeatures[String(key)]);
  }

  async function refreshProfile(opts) {
    var options = opts || {};
    if (inFlightRefresh && !options.forceNew) return inFlightRefresh;
    var startEpoch = state.sessionEpoch;
    var expectedIdentity = options.expectedIdentity !== undefined ? String(options.expectedIdentity) : null;

    var task = (async function () {
      try {
        var payload = null;
        if (global.siteApi && typeof global.siteApi.get === 'function') {
          var res = await global.siteApi.get('/api/me', { cache: 'no-store' });
          if (!res || !res.ok) return null;
          payload = res.payload || null;
        } else {
          return null;
        }
        // 切号守卫：若等待期间本地已切号或明确期望主体不一致，丢弃旧响应对界面的影响
        if (options.dropOnSwitch && state.sessionEpoch !== startEpoch) {
          return null;
        }
        var respIdentity = payload && payload.username ? String(payload.accountIdentity || '') : '';
        if (expectedIdentity !== null && expectedIdentity !== '' && respIdentity !== '' && expectedIdentity !== respIdentity && options.dropOnIdentityMismatch) {
          return null;
        }
        return setProfile(payload, {
          reason: options.reason || 'refresh',
          forceNotify: Boolean(options.forceNotify),
        });
      } catch (_) {
        return null;
      } finally {
        if (inFlightRefresh === task) inFlightRefresh = null;
      }
    })();

    inFlightRefresh = task;
    return task;
  }

  // 页面重新进入前台时按当前主体合并刷新权限（处理此前无权、后来获权的入口）
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.username && Date.now() - state.lastRefreshedAt > 30000) {
        refreshProfile({ reason: 'visibility', dropOnSwitch: true });
      }
    });
  }

  global.SiteAuth = {
    hasAction: hasAction,
    hasAnyAction: hasAnyAction,
    hasSiteFeature: hasSiteFeature,
    getSiteFeatures: function () { return Object.assign({}, state.siteFeatures); },
    isLoggedIn: function () { return Boolean(state.username); },
    isLoaded: function () { return Boolean(state.loaded); },
    isStaff: function () { return Boolean(state.username && state.staff); },
    getUsername: function () { return state.username; },
    getAccountIdentity: function () { return state.accountIdentity; },
    getAnalyticsState: function () {
      return {
        loaded: Boolean(state.loaded),
        mode: !state.loaded ? 'pending' : (state.username ? 'authenticated' : 'guest'),
        analyticsContext: state.analyticsContext,
        analyticsOptOut: Boolean(state.analyticsOptOut),
        analyticsPrefVersion: Number(state.analyticsPrefVersion || 1),
        sessionEpoch: state.sessionEpoch,
      };
    },
    getSessionEpoch: function () { return state.sessionEpoch; },
    getProfile: function () { return state.profile; },
    getPermissions: function () { return state.permissions.slice(); },
    getRoles: function () { return state.roles.slice(); },
    setProfile: setProfile,
    clear: clear,
    refreshProfile: refreshProfile,
  };
})(typeof window !== 'undefined' ? window : globalThis);

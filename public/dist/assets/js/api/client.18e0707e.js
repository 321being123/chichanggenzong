// 站内 HTTP 客户端（批次4，方案 5.3：View 不直接取数）。
// 职责：唯一负责站内请求的发送、JSON 解析与错误归一；不做 DOM、不做业务计算。
// 约定：所有页面脚本经此入口取数，便于统一加遥测头、超时与重试口径。
// 说明：本文件是渐进收口的公共底座，页面脚本按批次逐个迁移，未迁移者登记在
// governance/architecture-boundaries.json 的 frontendApiClients.pending 中。
(function (global) {
  'use strict';

  var DEFAULT_TIMEOUT_MS = 30000;

  function endpoint(path) {
    return typeof api === 'function' ? api(path) : path;
  }

  function withTelemetry(headers) {
    var merged = Object.assign({}, headers || {});
    if (global.SiteTelemetry && typeof global.SiteTelemetry.getHeaders === 'function') {
      return global.SiteTelemetry.getHeaders(merged);
    }
    return merged;
  }

  function jsonHeaders(extra) {
    return withTelemetry(Object.assign({ 'Content-Type': 'application/json' }, extra || {}));
  }

  // 撤权刷新（2026-11-29）：服务端按动作权限拒绝时返回 denied='permission'。
  // 页面收到这类拒绝必须合并刷新当前账号权限、刷新菜单与按钮，并保留未提交的编辑内容；
  // 同一批并发拒绝只触发一次刷新，避免连续重拉 /api/me。
  var permissionRefresh = { promise: null, timer: null };

  function schedulePermissionRefresh(payload) {
    try {
      if (global.SiteSession && typeof global.SiteSession.refreshProfile === 'function') {
        if (!permissionRefresh.promise) {
          permissionRefresh.promise = new Promise(function (resolve) {
            clearTimeout(permissionRefresh.timer);
            permissionRefresh.timer = setTimeout(async function () {
              permissionRefresh.promise = null;
              try { await global.SiteSession.refreshProfile(); } catch (_) { /* 刷新失败保留旧视图，不打断用户 */ }
              try {
                global.dispatchEvent(new CustomEvent('site:permission-refreshed', { detail: payload || {} }));
              } catch (_) {}
              resolve();
            }, 30);
          });
        }
      }
      global.dispatchEvent(new CustomEvent('site:permission-denied', { detail: payload || {} }));
    } catch (_) { /* 事件派发失败不影响请求结果 */ }
  }

  /**
   * 统一请求：返回 { ok, status, payload }，永不因 JSON 解析失败抛出。
   * options.timeoutMs 为 0 时禁用超时（长任务可用）。
   */
  async function request(path, options) {
    var opts = Object.assign({}, options || {});
    var timeoutMs = opts.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;
    var externalSignal = opts.signal || null;
    delete opts.timeoutMs;
    opts.headers = withTelemetry(opts.headers);
    var controller = null;
    var timer = null;
    var onExternalAbort = null;
    if ((timeoutMs > 0 || externalSignal) && typeof AbortController === 'function') {
      controller = new AbortController();
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else {
          onExternalAbort = function () { controller.abort(); };
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      opts.signal = controller.signal;
      if (timeoutMs > 0) timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    }
    try {
      var response = await fetch(endpoint(path), opts);
      var payload = {};
      try { payload = await response.json(); } catch (_) { payload = {}; }
      if (response.status === 403 && payload && payload.denied === 'permission') {
        schedulePermissionRefresh({ path: path, permission: payload.permission || '' });
      }
      return { ok: response.ok, status: response.status, payload: payload };
    } catch (error) {
      var aborted = Boolean((externalSignal && externalSignal.aborted) || (error && (error.name === 'AbortError' || String(error.message || '').indexOf('abort') >= 0)));
      return {
        ok: false,
        status: 0,
        payload: {},
        aborted: aborted,
        error: aborted ? '请求已取消或超时' : (error && error.message) || '网络异常',
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * 原始响应：用于下载 Excel/PDF 等二进制，不解析 body。
   * 返回 { ok, status, response }；超时与网络异常同样归一到 ok:false，由调用方决定提示文案。
   */
  async function requestRaw(path, options) {
    var opts = Object.assign({}, options || {});
    var timeoutMs = opts.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;
    var relativePath = opts.relativePath === true;
    var externalSignal = opts.signal || null;
    delete opts.timeoutMs;
    delete opts.relativePath;
    opts.headers = withTelemetry(opts.headers);
    var controller = null;
    var timer = null;
    var onExternalAbort = null;
    if ((timeoutMs > 0 || externalSignal) && typeof AbortController === 'function') {
      controller = new AbortController();
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else {
          onExternalAbort = function () { controller.abort(); };
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      opts.signal = controller.signal;
      if (timeoutMs > 0) timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    }
    try {
      var response = await fetch(relativePath ? path : endpoint(path), opts);
      return { ok: response.ok, status: response.status, response: response };
    } catch (error) {
      var aborted = Boolean((externalSignal && externalSignal.aborted) || (error && (error.name === 'AbortError' || String(error.message || '').indexOf('abort') >= 0)));
      return {
        ok: false,
        status: 0,
        response: null,
        aborted: aborted,
        error: aborted ? '请求已取消或超时' : (error && error.message) || '网络异常',
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 取 JSON 或把失败归一成 Error（供需要 try/catch 的调用方使用） */
  async function requestOrThrow(path, options) {
    var result = await request(path, options);
    if (!result.ok) {
      var message = (result.payload && result.payload.error) || result.error || ('请求失败（' + result.status + '）');
      var error = new Error(message);
      error.status = result.status;
      error.payload = result.payload;
      throw error;
    }
    return result.payload;
  }

  // 兼容既有页面的 Response 消费方式；调用方已完成同源路径拼接（FIX-22：保留遥测头）。
  async function fetchResponse(url, options) {
    var opts = Object.assign({ timeoutMs: 0, relativePath: true }, options || {});
    opts.headers = withTelemetry(opts.headers);
    var result = await requestRaw(url, opts);
    if (!result.response) throw new Error(result.error || '网络异常');
    return result.response;
  }

  // FIX-22：统一并发请求作用域（AbortController + 不可变会话/视角序号），切账号或快切视图自动取消旧请求防回填
  function createRequestScope(meta) {
    var info = Object.assign({ username: '', accountIdentity: '', sessionEpoch: 0, viewId: '' }, meta || {});
    var seq = 0;
    var currentController = null;
    var disposed = false;

    function abortInFlight() {
      if (currentController) {
        try { currentController.abort(); } catch (_) {}
        currentController = null;
      }
    }

    return {
      meta: function () { return Object.assign({}, info, { scopeSeq: seq }); },
      abort: abortInFlight,
      dispose: function () { disposed = true; seq++; abortInFlight(); },
      isCurrent: function (tokenSeq) { return !disposed && tokenSeq === seq; },
      run: async function (fn) {
        if (disposed) return { stale: true, aborted: true, result: null };
        abortInFlight();
        var mySeq = ++seq;
        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        currentController = ctrl;
        try {
          var res = await fn({ signal: ctrl ? ctrl.signal : undefined, seq: mySeq, meta: Object.assign({}, info, { scopeSeq: mySeq }) });
          if (disposed || mySeq !== seq || (ctrl && ctrl.signal.aborted)) {
            return { stale: true, aborted: Boolean(ctrl && ctrl.signal.aborted), result: null };
          }
          return { stale: false, aborted: false, result: res };
        } finally {
          if (currentController === ctrl) currentController = null;
        }
      },
    };
  }

  global.siteApi = {
    request: request,
    requestRaw: requestRaw,
    requestOrThrow: requestOrThrow,
    fetchResponse: fetchResponse,
    createRequestScope: createRequestScope,
    jsonHeaders: jsonHeaders,
    get: function (path, options) { return request(path, Object.assign({ method: 'GET' }, options || {})); },
    getRaw: function (path, options) { return requestRaw(path, Object.assign({ method: 'GET' }, options || {})); },
    post: function (path, body, options) {
      return request(path, Object.assign({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body === undefined ? {} : body) }, options || {}));
    },
    put: function (path, body, options) {
      return request(path, Object.assign({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(body === undefined ? {} : body) }, options || {}));
    },
    del: function (path, options) { return request(path, Object.assign({ method: 'DELETE' }, options || {})); },
  };
})(typeof window !== 'undefined' ? window : globalThis);

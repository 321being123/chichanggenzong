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

  // 撤权刷新（2026-11-29；2026-11-30 二期扩展到 requestRaw / fetchResponse 并校验账号主体）：
  // 服务端按动作权限拒绝时返回 403 + denied='permission'。
  // 页面收到这类拒绝后按发起时的账号主体合并刷新当前权限、重绘菜单与按钮并保留未提交输入；
  // 若刷新期间账号切换则丢弃旧响应。
  var permissionRefresh = { promise: null, timer: null, identity: '', epoch: 0 };

  function currentAuthIdentity() {
    if (global.SiteAuth && typeof global.SiteAuth.getAccountIdentity === 'function') {
      return String(global.SiteAuth.getAccountIdentity() || '');
    }
    return typeof global.accountIdentity === 'string' ? global.accountIdentity : '';
  }

  function currentAuthEpoch() {
    if (global.SiteAuth && typeof global.SiteAuth.getSessionEpoch === 'function') {
      return Number(global.SiteAuth.getSessionEpoch() || 0);
    }
    return 0;
  }

  function schedulePermissionRefresh(payload, startIdentity, startEpoch) {
    try {
      var nowIdentity = currentAuthIdentity();
      var nowEpoch = currentAuthEpoch();
      // 发起请求后已切号：丢弃旧账号的 403 拒绝事件，不污染当前账号界面
      if (startIdentity !== undefined && startIdentity !== nowIdentity) return;
      if (startEpoch !== undefined && startEpoch !== nowEpoch) return;

      var detail = Object.assign({ accountIdentity: nowIdentity }, payload || {});
      var refreshFn = (global.SiteSession && typeof global.SiteSession.refreshProfile === 'function')
        ? function () { return global.SiteSession.refreshProfile({ reason: 'permission-denied', dropOnSwitch: true, forceNotify: true }); }
        : (global.SiteAuth && typeof global.SiteAuth.refreshProfile === 'function')
          ? function () { return global.SiteAuth.refreshProfile({ reason: 'permission-denied', dropOnSwitch: true, forceNotify: true }); }
          : null;

      if (refreshFn) {
        if (!permissionRefresh.promise || permissionRefresh.identity !== nowIdentity || permissionRefresh.epoch !== nowEpoch) {
          clearTimeout(permissionRefresh.timer);
          permissionRefresh.identity = nowIdentity;
          permissionRefresh.epoch = nowEpoch;
          permissionRefresh.promise = new Promise(function (resolve) {
            permissionRefresh.timer = setTimeout(async function () {
              var snapIdentity = permissionRefresh.identity;
              var snapEpoch = permissionRefresh.epoch;
              permissionRefresh.promise = null;
              if (currentAuthIdentity() !== snapIdentity || currentAuthEpoch() !== snapEpoch) {
                return resolve();
              }
              try { await refreshFn(); } catch (_) { /* 刷新失败保留旧视图，不打断用户 */ }
              if (currentAuthIdentity() === snapIdentity && currentAuthEpoch() === snapEpoch) {
                try {
                  global.dispatchEvent(new CustomEvent('site:permission-refreshed', { detail: detail }));
                } catch (_) {}
              }
              resolve();
            }, 30);
          });
        }
      }
      global.dispatchEvent(new CustomEvent('site:permission-denied', { detail: detail }));
    } catch (_) { /* 事件派发失败不影响请求结果 */ }
  }

  function inspectRawPermissionDenied(response, path, startIdentity, startEpoch) {
    if (!response || response.status !== 403 || typeof response.clone !== 'function') return;
    try {
      var ct = response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '').toLowerCase()
        : '';
      if (ct && ct.indexOf('json') < 0) return;
      // 仅使用克隆体读取错误 JSON，完全保留原始响应流与二进制下载合同
      response.clone().json().then(function (payload) {
        if (payload && payload.denied === 'permission') {
          schedulePermissionRefresh({ path: path, permission: payload.permission || '' }, startIdentity, startEpoch);
        }
      }).catch(function () {});
    } catch (_) {}
  }

  function classifyHttpErrorCode(status) {
    if (status === 401) return 'UNAUTHORIZED';
    if (status === 403) return 'FORBIDDEN';
    if (status === 404) return 'NOT_FOUND';
    if (status === 409) return 'CONFLICT';
    if (status === 429) return 'RATE_LIMITED';
    if (status >= 500) return 'SERVER_ERROR';
    if (status >= 400) return 'CLIENT_ERROR';
    return null;
  }

  /**
   * 统一请求：返回 { ok, status, payload, errorCode?, retryable?, timedOut? }。
   * options.expectJson=true 时严格区分 JSON 解析失败、204 空响应、304 缺实体重取与真实有效空对象（Item 03）。
   * options.timeoutMs 为 0 时禁用超时（长任务可用）。
   */
  async function request(path, options) {
    var opts = Object.assign({}, options || {});
    var timeoutMs = opts.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;
    var expectJson = opts.expectJson === true;
    var allowNoContent = opts.allowNoContent === true;
    var externalSignal = opts.signal || null;
    delete opts.timeoutMs;
    delete opts.expectJson;
    delete opts.allowNoContent;
    opts.headers = withTelemetry(opts.headers);
    var controller = null;
    var timer = null;
    var timedOut = false;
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
      if (timeoutMs > 0) {
        timer = setTimeout(function () {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
    }
    var startIdentity = currentAuthIdentity();
    var startEpoch = currentAuthEpoch();
    try {
      var response = await fetch(endpoint(path), opts);
      // 304 公共缓存命中但客户端无本地实体时执行一次无条件站内读取，不把 304 当成空对象
      if (expectJson && response.status === 304) {
        var retryOpts = Object.assign({}, opts, { cache: 'no-store' });
        var retryHeaders = Object.assign({}, retryOpts.headers || {});
        delete retryHeaders['If-None-Match'];
        delete retryHeaders['if-none-match'];
        delete retryHeaders['If-Modified-Since'];
        delete retryHeaders['if-modified-since'];
        retryOpts.headers = retryHeaders;
        response = await fetch(endpoint(path), retryOpts);
      }
      if (expectJson && response.status === 204 && !allowNoContent) {
        return {
          ok: false,
          status: 204,
          payload: null,
          errorCode: 'EMPTY_RESPONSE',
          retryable: true,
          error: '响应为空，缺少预期数据',
        };
      }
      var payload = {};
      var jsonFailed = false;
      if (response.status !== 204) {
        try {
          payload = await response.json();
        } catch (_) {
          jsonFailed = true;
          payload = expectJson ? null : {};
        }
      }
      if (response.status === 403 && payload && payload.denied === 'permission') {
        schedulePermissionRefresh({ path: path, permission: payload.permission || '' }, startIdentity, startEpoch);
      }
      if (expectJson && response.ok && jsonFailed) {
        return {
          ok: false,
          status: response.status,
          payload: null,
          errorCode: 'INVALID_JSON',
          retryable: true,
          error: '响应数据格式异常，请重试',
        };
      }
      var httpErrorCode = response.ok ? null : classifyHttpErrorCode(response.status);
      return {
        ok: response.ok,
        status: response.status,
        payload: payload,
        errorCode: httpErrorCode,
        retryable: response.status >= 500 || response.status === 429,
      };
    } catch (error) {
      var externallyAborted = Boolean(externalSignal && externalSignal.aborted);
      var aborted = Boolean(externallyAborted || timedOut || (error && (error.name === 'AbortError' || String(error.message || '').indexOf('abort') >= 0)));
      var errorCode = timedOut ? 'TIMEOUT' : (externallyAborted || aborted ? 'ABORTED' : 'NETWORK_ERROR');
      return {
        ok: false,
        status: 0,
        payload: expectJson ? null : {},
        aborted: aborted,
        timedOut: timedOut,
        errorCode: errorCode,
        retryable: timedOut || !aborted,
        error: timedOut ? '请求超时，请重试' : (aborted ? '请求已取消或超时' : (error && error.message) || '网络异常'),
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
    var startIdentity = currentAuthIdentity();
    var startEpoch = currentAuthEpoch();
    try {
      var response = await fetch(relativePath ? path : endpoint(path), opts);
      inspectRawPermissionDenied(response, path, startIdentity, startEpoch);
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

  // FIX-22 & 2026-12-28 Item 08：统一并发请求作用域与在途只读共享复用。
  // 1. 同一主体、会话代次、账户、页面、读操作与参数完全一致时复用同一个底层在途只读请求；
  // 2. 单个消费者退出/切换只移除自身引用，不影响其他消费者；最后一个消费者退出时才 abort 底层请求；
  // 3. 默认绑定当前登录身份与会话代次，切号/退出/撤权后迟到响应自动判 stale；
  // 4. 写入操作不传 readKey，保持独立顺序与幂等语义。
  var sharedInflightReads = new Map();

  function buildSharedReadKey(readKey, info, startIdentity, startEpoch, runOpts) {
    if (!readKey) return '';
    var acct = (runOpts && runOpts.accountKey !== undefined)
      ? String(runOpts.accountKey || '')
      : String(info.accountKey || info.account || '');
    var page = (runOpts && runOpts.pageKey !== undefined)
      ? String(runOpts.pageKey || '')
      : String(info.viewId || info.pageKey || '');
    return [
      String(startIdentity || ''),
      String(startEpoch || 0),
      acct,
      page,
      String(readKey),
    ].join('|');
  }

  function createRequestScope(meta) {
    var info = Object.assign({ username: '', accountIdentity: '', sessionEpoch: 0, viewId: '', accountKey: '', bindAuth: true }, meta || {});
    var seq = 0;
    var currentController = null;
    var currentSharedCleanup = null;
    var disposed = false;

    function releaseCurrent() {
      if (currentSharedCleanup) {
        var cleanup = currentSharedCleanup;
        currentSharedCleanup = null;
        try { cleanup(); } catch (_) {}
      }
      if (currentController) {
        try { currentController.abort(); } catch (_) {}
        currentController = null;
      }
    }

    function authStillMatches(startIdentity, startEpoch) {
      if (info.bindAuth === false) return true;
      return currentAuthIdentity() === startIdentity && currentAuthEpoch() === startEpoch;
    }

    return {
      meta: function () { return Object.assign({}, info, { scopeSeq: seq }); },
      abort: releaseCurrent,
      bump: function () { seq++; releaseCurrent(); return seq; },
      invalidate: function () { seq++; releaseCurrent(); return seq; },
      dispose: function () { disposed = true; seq++; releaseCurrent(); },
      isCurrent: function (tokenSeq, startIdentity, startEpoch) {
        if (disposed || tokenSeq !== seq) return false;
        if (startIdentity !== undefined && !authStillMatches(startIdentity, startEpoch)) return false;
        return true;
      },
      run: async function (fn, runOpts) {
        if (disposed) return { stale: true, aborted: true, result: null };
        releaseCurrent();
        var mySeq = ++seq;
        var startIdentity = currentAuthIdentity();
        var startEpoch = currentAuthEpoch();
        var sharedKey = runOpts && runOpts.readKey
          ? buildSharedReadKey(runOpts.readKey, info, startIdentity, startEpoch, runOpts)
          : '';
        var callMeta = Object.assign({}, info, {
          scopeSeq: mySeq,
          authIdentity: startIdentity,
          authEpoch: startEpoch,
          sharedReadKey: sharedKey || undefined,
        });

        // 同键在途只读请求复用：引用计数管理底层 AbortController，最后一个消费者退出才取消底层请求
        if (sharedKey) {
          var consumerToken = { seq: mySeq, active: true };
          var entry = sharedInflightReads.get(sharedKey);
          if (!entry) {
            var sharedCtrl = typeof AbortController === 'function' ? new AbortController() : null;
            var consumers = new Set();
            entry = {
              key: sharedKey,
              controller: sharedCtrl,
              consumers: consumers,
              settled: false,
              promise: null,
            };
            sharedInflightReads.set(sharedKey, entry);
            var startedPromise;
            try {
              startedPromise = Promise.resolve(fn({ signal: sharedCtrl ? sharedCtrl.signal : undefined, seq: mySeq, meta: callMeta }));
            } catch (syncErr) {
              startedPromise = Promise.reject(syncErr);
            }
            entry.promise = startedPromise.finally(function () {
              entry.settled = true;
              if (sharedInflightReads.get(sharedKey) === entry) {
                sharedInflightReads.delete(sharedKey);
              }
            });
          }
          entry.consumers.add(consumerToken);
          var detachConsumer = function () {
            if (!consumerToken.active) return;
            consumerToken.active = false;
            entry.consumers.delete(consumerToken);
            if (!entry.settled && entry.consumers.size === 0) {
              if (sharedInflightReads.get(sharedKey) === entry) {
                sharedInflightReads.delete(sharedKey);
              }
              if (entry.controller) {
                try { entry.controller.abort(); } catch (_) {}
              }
            }
          };
          currentSharedCleanup = detachConsumer;
          try {
            var sharedRes = await entry.promise;
            var abortedSelf = !consumerToken.active || Boolean(entry.controller && entry.controller.signal.aborted);
            if (disposed || mySeq !== seq || abortedSelf || !authStillMatches(startIdentity, startEpoch)) {
              return { stale: true, aborted: abortedSelf, result: null };
            }
            return { stale: false, aborted: false, result: sharedRes };
          } finally {
            if (currentSharedCleanup === detachConsumer) currentSharedCleanup = null;
            detachConsumer();
          }
        }

        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        currentController = ctrl;
        try {
          var res = await fn({ signal: ctrl ? ctrl.signal : undefined, seq: mySeq, meta: callMeta });
          if (disposed || mySeq !== seq || (ctrl && ctrl.signal.aborted) || !authStillMatches(startIdentity, startEpoch)) {
            return { stale: true, aborted: Boolean(ctrl && ctrl.signal.aborted), result: null };
          }
          return { stale: false, aborted: false, result: res };
        } finally {
          if (currentController === ctrl) currentController = null;
        }
      },
    };
  }

  function sharedInflightReadCount() {
    return sharedInflightReads.size;
  }

  global.siteApi = {
    request: request,
    requestRaw: requestRaw,
    requestOrThrow: requestOrThrow,
    fetchResponse: fetchResponse,
    createRequestScope: createRequestScope,
    _sharedInflightReadCount: sharedInflightReadCount,
    jsonHeaders: jsonHeaders,
    get: function (path, options) { return request(path, Object.assign({ method: 'GET' }, options || {})); },
    getRaw: function (path, options) { return requestRaw(path, Object.assign({ method: 'GET' }, options || {})); },
    post: function (path, body, options) {
      return request(path, Object.assign({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body === undefined ? {} : body) }, options || {}));
    },
    put: function (path, body, options) {
      return request(path, Object.assign({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(body === undefined ? {} : body) }, options || {}));
    },
    patch: function (path, body, options) {
      return request(path, Object.assign({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(body === undefined ? {} : body) }, options || {}));
    },
    del: delRequest,
    delete: delRequest,
  };

  function delRequest(path, options) {
    return request(path, Object.assign({ method: 'DELETE' }, options || {}));
  }
})(typeof window !== 'undefined' ? window : globalThis);

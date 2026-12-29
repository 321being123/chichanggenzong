// 市场周期「常见指数」Presenter（View / Presenter 分离，allowDom = false）。
// 职责：管理 10 大常见指数的概览、周期切换、选中指数、历史曲线模式与日期区间状态。
var mviState = {
  period: '1d',
  selectedCode: '000300.SH',
  mode: 'close',
  range: '10y',
  customStart: null,
  customEnd: null,
  overview: null,
  historyCache: Object.create(null),
  loading: false,
  refreshing: false,
  historyLoading: false,
  overviewScope: null,
  historyScope: null,
};

function mviEnsureScope(prop, viewId) {
  if (!mviState[prop] && typeof window !== 'undefined' && window.siteApi && typeof window.siteApi.createRequestScope === 'function') {
    mviState[prop] = window.siteApi.createRequestScope({ viewId: viewId });
  }
  return mviState[prop];
}

async function loadMarketCycleIndices(force, options) {
  var skipHistory = Boolean(options && options.skipHistory);
  if (typeof mviInit === 'function') mviInit();
  if (mviState.overview && !force) {
    if (typeof mviRender === 'function') mviRender();
    if (!skipHistory && !mviState.historyCache[mviState.selectedCode]) {
      await loadMarketCycleIndexHistory(mviState.selectedCode);
    } else if (!skipHistory && typeof mviRenderChartSection === 'function') {
      mviRenderChartSection();
    }
    return;
  }
  var scope = mviEnsureScope('overviewScope', 'mvi:overview');
  var perfStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  var perfReported = false;
  var reportOverviewPerf = function (timings, outcome) {
    if (perfReported) return;
    perfReported = true;
    if (window.SiteTelemetry && typeof window.SiteTelemetry.trackPerf === 'function') {
      window.SiteTelemetry.trackPerf('indices_overview_load', timings, {
        page_key: skipHistory ? 'home' : 'market.volatility',
        module: 'market_volatility',
        entry: force ? 'refresh' : 'load',
        outcome: outcome,
      });
    }
  };
  mviState.loading = true;
  if (typeof mviSetStatus === 'function') mviSetStatus('正在读取常见指数数据...');
  var exec = async function (ctx) {
    var res = await window.siteApi.get('/api/market-volatility/indices/overview', ctx && ctx.signal ? { signal: ctx.signal } : undefined);
    return res;
  };
  try {
    var wrapped = scope
      ? await scope.run(exec, { readKey: force ? '' : 'GET /api/market-volatility/indices/overview' })
      : { stale: false, result: await exec({}) };
    if (!wrapped || wrapped.stale) {
      reportOverviewPerf({
        request_to_response: Math.max(0, ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - perfStart),
      }, 'aborted');
      return;
    }
    var res = wrapped.result;
    if (!res.ok) {
      var perfErrAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var httpOutcome = res.status === 408 || res.status === 504 ? 'timeout' : (res.status === 401 || res.status === 403 || res.status === 409 ? 'rejected' : 'error');
      reportOverviewPerf({ request_to_response: Math.max(0, perfErrAt - perfStart) }, httpOutcome);
      throw new Error('接口返回 ' + res.status);
    }
    var perfRespAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    mviState.overview = res.payload || { asOfDate: null, indices: [] };
    if (typeof mviRender === 'function') mviRender();
    var perfDoneAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var isStalePayload = Boolean(res.payload && (res.payload.stale === true || res.payload.isStale === true));
    if (isStalePayload) {
      reportOverviewPerf({
        request_to_response: Math.max(0, perfRespAt - perfStart),
        response_to_render: Math.max(0, perfDoneAt - perfRespAt),
      }, 'stale');
    } else {
      reportOverviewPerf({
        request_to_response: Math.max(0, perfRespAt - perfStart),
        response_to_render: Math.max(0, perfDoneAt - perfRespAt),
        intent_to_trusted: Math.max(0, perfDoneAt - perfStart),
      }, 'ok');
    }
    if (!skipHistory) {
      await loadMarketCycleIndexHistory(mviState.selectedCode);
    }
  } catch (e) {
    var perfFailAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var errMsg = String((e && e.message) || '').toLowerCase();
    var errOutcome = (e && (e.aborted || e.name === 'AbortError'))
      ? 'aborted'
      : (e && (e.code === 'TIMEOUT' || e.name === 'TimeoutError' || /timeout|超时/.test(errMsg)) ? 'timeout' : 'error');
    reportOverviewPerf({ request_to_response: Math.max(0, perfFailAt - perfStart) }, errOutcome);
    if (e && e.aborted) return;
    if (typeof mviSetLoadError === 'function') {
      mviSetLoadError(e);
    }
  } finally {
    mviState.loading = false;
  }
}

async function loadMarketCycleIndexHistory(code) {
  var targetCode = code || mviState.selectedCode || '000300.SH';
  mviState.selectedCode = targetCode;
  if (mviState.historyCache[targetCode]) {
    if (typeof mviRenderChartSection === 'function') mviRenderChartSection();
    return;
  }
  var scope = mviEnsureScope('historyScope', 'mvi:history');
  mviState.historyLoading = true;
  if (typeof mviRenderChartSection === 'function') mviRenderChartSection();
  var url = '/api/market-volatility/indices/history?code=' + encodeURIComponent(targetCode);
  var exec = async function (ctx) {
    return window.siteApi.get(url, ctx && ctx.signal ? { signal: ctx.signal } : undefined);
  };
  try {
    var wrapped = scope
      ? await scope.run(exec, { readKey: 'GET ' + url })
      : { stale: false, result: await exec({}) };
    if (!wrapped || wrapped.stale) return;
    var res = wrapped.result;
    if (!res.ok) throw new Error('接口返回 ' + res.status);
    mviState.historyCache[targetCode] = res.payload || { index: null, history: [] };
  } catch (e) {
    if (e && e.aborted) return;
    if (typeof mviSetChartError === 'function') {
      mviSetChartError(e);
    }
  } finally {
    mviState.historyLoading = false;
    if (typeof mviRenderChartSection === 'function') mviRenderChartSection();
  }
}

function mviSelectPeriod(period) {
  if (!period || mviState.period === period) return;
  mviState.period = period;
  if (typeof mviRender === 'function') mviRender();
  else if (typeof mviRenderCards === 'function') mviRenderCards();
}

async function mviRefreshRealtime() {
  if (mviState.refreshing || mviState.loading) return;
  mviState.refreshing = true;
  if (typeof mviSetRefreshBusy === 'function') mviSetRefreshBusy(true);
  try {
    var res = await window.siteApi.post('/api/market-volatility/indices/refresh', {});
    if (!res.ok) throw new Error((res.payload && res.payload.error) || ('接口返回 ' + res.status));
    var payload = res.payload || {};
    if (payload.overview) {
      mviState.overview = payload.overview;
      if (typeof mviRender === 'function') mviRender();
    }
    if (typeof mviSetStatus === 'function' && mviState.overview && mviState.overview.asOfDate) {
      mviSetStatus('');
    }
    var toastMsg = payload.message || '已刷新最新实时行情';
    if (typeof mviNotify === 'function') {
      mviNotify(toastMsg);
    } else if (typeof showToast === 'function') {
      showToast(toastMsg);
    }
  } catch (e) {
    var errMsg = '刷新行情失败：' + (e && e.message ? e.message : '请稍后重试');
    if (typeof mviNotify === 'function') {
      mviNotify(errMsg);
    } else if (typeof showToast === 'function') {
      showToast(errMsg);
    } else if (typeof mviSetStatus === 'function') {
      mviSetStatus(errMsg);
    }
  } finally {
    mviState.refreshing = false;
    if (typeof mviSetRefreshBusy === 'function') mviSetRefreshBusy(false);
  }
}

function mviSelectIndex(code, options) {
  if (!code) return;
  mviState.selectedCode = code;
  if (typeof mviRenderCards === 'function') mviRenderCards();
  if (options && options.fromHome && typeof switchMain === 'function') {
    Promise.resolve(switchMain('market-volatility')).then(function () {
      loadMarketCycleIndexHistory(code);
    });
    return;
  }
  loadMarketCycleIndexHistory(code);
}

function mviSelectMode(mode) {
  if (!mode || mviState.mode === mode) return;
  mviState.mode = mode;
  if (typeof mviRenderChartSection === 'function') mviRenderChartSection();
}

function mviSelectRange(range, customStart, customEnd) {
  mviState.range = range || '10y';
  mviState.customStart = customStart || null;
  mviState.customEnd = customEnd || null;
  if (typeof mviRenderChartSection === 'function') mviRenderChartSection();
}

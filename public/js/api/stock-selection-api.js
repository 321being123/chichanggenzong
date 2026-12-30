// 股票筛选（投资策略选股中心）API 客户端（批次4 角色：api_client）。
// 职责：只负责站内请求与错误归一，不做 DOM、不做业务计算；页面脚本经此入口取数。
(function (global) {
  'use strict';

  function base(path) { return '/api/stock-selection' + path; }

  async function jsonOf(result) {
    if (!result.ok) {
      var message = (result.payload && result.payload.error) || result.error || ('请求失败（' + result.status + '）');
      var error = new Error(message);
      error.status = result.status;
      error.code = result.payload && result.payload.code ? String(result.payload.code) : null;
      error.payload = result.payload || {};
      throw error;
    }
    return result.payload || {};
  }

  // 实时筛选前端超时对齐后端默认 SCREEN_WAIT_MS(25s) + SCREEN_STATEMENT_TIMEOUT_MS(15s) + 余量(5s)
  var SCREEN_TIMEOUT_MS = 45000;

  global.StockSelectionApi = {
    getMarkets: function (query) {
      var qs = new URLSearchParams();
      Object.keys(query || {}).forEach(function (key) {
        if (query[key] !== undefined && query[key] !== null && query[key] !== '') qs.set(key, query[key]);
      });
      return global.siteApi.get(base('/markets') + (qs.toString() ? '?' + qs.toString() : '')).then(jsonOf);
    },
    listRuns: function (query) {
      var qs = new URLSearchParams();
      Object.keys(query || {}).forEach(function (key) {
        if (query[key] !== undefined && query[key] !== null && query[key] !== '') qs.set(key, query[key]);
      });
      return global.siteApi.get(base('/runs') + (qs.toString() ? '?' + qs.toString() : '')).then(jsonOf);
    },
    getRun: function (runId) { return global.siteApi.get(base('/runs/' + runId)).then(jsonOf); },
    // 实时按日筛选（方案 4.6）：必须登录，服务端叠加当前用户个人排除，不落归档。
    // 提取 signal/timeoutMs 到请求选项，避免把 AbortSignal 序列化进 JSON 正文或沿用 30s 默认超时提前中断。
    screen: function (body) {
      var payload = Object.assign({}, body || {});
      var opts = { timeoutMs: payload.timeoutMs === undefined ? SCREEN_TIMEOUT_MS : payload.timeoutMs };
      if (payload.signal) opts.signal = payload.signal;
      delete payload.signal;
      delete payload.timeoutMs;
      return global.siteApi.post(base('/screen'), payload, opts).then(jsonOf);
    },
    getScreenStock: function (code, query) {
      var qs = new URLSearchParams();
      var opts = { timeoutMs: SCREEN_TIMEOUT_MS };
      Object.keys(query || {}).forEach(function (key) {
        if (key === 'signal') { if (query[key]) opts.signal = query[key]; return; }
        if (key === 'timeoutMs') { if (query[key] !== undefined) opts.timeoutMs = query[key]; return; }
        if (query[key] !== undefined && query[key] !== null && query[key] !== '') qs.set(key, query[key]);
      });
      return global.siteApi.get(base('/screen/stocks/' + encodeURIComponent(code)) + (qs.toString() ? '?' + qs.toString() : ''), opts).then(jsonOf);
    },
    getCandidates: function (runId, query) {
      var qs = new URLSearchParams();
      Object.keys(query || {}).forEach(function (key) {
        if (query[key] !== undefined && query[key] !== null && query[key] !== '') qs.set(key, query[key]);
      });
      return global.siteApi.get(base('/runs/' + runId + '/candidates') + (qs.toString() ? '?' + qs.toString() : '')).then(jsonOf);
    },
    getPortfolio: function (runId, baselineRunId) { return global.siteApi.get(base('/runs/' + runId + '/portfolio') + (baselineRunId ? '?baselineRunId=' + encodeURIComponent(baselineRunId) : '')).then(jsonOf); },
    getStock: function (runId, code) {
      return global.siteApi.get(base('/runs/' + runId + '/stocks/' + encodeURIComponent(code))).then(jsonOf);
    },
    getSettings: function () { return global.siteApi.get(base('/settings')).then(jsonOf); },
    // 行业下拉只读库内已落库分类，不现场调用行业源（方案 27.10）。
    listIndustries: function (market) {
      return global.siteApi.get(base('/industries') + '?market=' + encodeURIComponent(market || 'CN')).then(jsonOf);
    },
    // 当日数据就绪摘要（只读）：页面用它提示"今天有几只缺数据"，不触发采集与计算。
    getReadiness: function (market, asOfDate, periodType) {
      var qs = new URLSearchParams();
      qs.set('market', market || 'CN');
      if (asOfDate) qs.set('asOfDate', asOfDate);
      if (periodType) qs.set('periodType', periodType);
      return global.siteApi.get(base('/readiness') + '?' + qs.toString()).then(jsonOf);
    },
    saveSettings: function (body) { return global.siteApi.put(base('/settings'), body).then(jsonOf); },
    simulate: function (body) { return global.siteApi.post(base('/simulations'), body).then(jsonOf); },
    getBacktest: function (backtestId) { return global.siteApi.get(base('/backtests/' + backtestId)).then(jsonOf); },
    listBacktests: function (query) {
      var qs = new URLSearchParams();
      Object.keys(query || {}).forEach(function (key) {
        if (query[key] !== undefined && query[key] !== null && query[key] !== '') qs.set(key, query[key]);
      });
      return global.siteApi.get(base('/backtests') + (qs.toString() ? '?' + qs.toString() : '')).then(jsonOf);
    },
    getBacktestPeriods: function (backtestId, query) {
      var qs = new URLSearchParams();
      Object.keys(query || {}).forEach(function (key) {
        if (query[key] !== undefined && query[key] !== null && query[key] !== '') qs.set(key, query[key]);
      });
      return global.siteApi.get(base('/backtests/' + backtestId + '/periods') + (qs.toString() ? '?' + qs.toString() : '')).then(jsonOf);
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);

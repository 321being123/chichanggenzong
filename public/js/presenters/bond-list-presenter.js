// 上市可转债列表 Presenter（批次4：View／Presenter 分离）。
// 职责：持有列表与加载状态、决定何时取数、何时把结果交给 View。
// 边界：本文件不直接操作 DOM（静态门禁按 role=presenter、allowDom=false 校验），
//       需要改界面时只调用 View 暴露的入口；View 不取数，只渲染并上报用户操作。
var bondListState = {
  rows: [], filtered: [], sortKey: 'double_low', sortDir: 1,
  loaded: false, loading: false, lastRefreshAt: 0, refreshTimer: null,
  seq: 0, exportSeq: 0, prefSeq: 0, prefSaveSeq: 0,
  prefLoadedFor: null, tradeDate: null,
  draftRatings: null, draftSafeties: null, committedFilters: null,
  heldSeq: 0, heldLoadedFor: null, heldPromise: null,
  listScope: null,
};

function ensureBondListScope() {
  if (!bondListState.listScope && typeof window !== 'undefined' && window.siteApi && typeof window.siteApi.createRequestScope === 'function') {
    bondListState.listScope = window.siteApi.createRequestScope({
      viewId: 'bond-list:main',
      bindAuth: true,
    });
  }
  return bondListState.listScope;
}

function rerenderLoadedBondTables() {
  if (bondListState.loaded && typeof bondListRender === 'function') bondListRender();
  if (typeof bondRedemptionState !== 'undefined' && bondRedemptionState.loaded && typeof bondRedemptionRender === 'function') bondRedemptionRender();
  if (typeof bondRevisionState !== 'undefined' && bondRevisionState.loaded && typeof bondRevisionRender === 'function') bondRevisionRender();
  if (typeof bondSafetyState !== 'undefined' && bondSafetyState.loaded && typeof bondSafetyRenderTable === 'function') bondSafetyRenderTable();
  if (typeof bondValState !== 'undefined' && bondValState.data && !bondValState.detailCode && typeof renderBondValTable === 'function') renderBondValTable();
}

async function ensureHeldBondCodes(force) {
  var identity = bondListCurrentAuthIdentity();
  if (!identity) {
    bondListState.heldSeq = (bondListState.heldSeq || 0) + 1;
    bondListState.heldLoadedFor = null;
    bondListState.heldPromise = null;
    if (window.BondMarks && typeof window.BondMarks.setHeldCodes === 'function') {
      window.BondMarks.setHeldCodes([]);
    }
    return [];
  }
  if (!force && bondListState.heldLoadedFor === identity) return null;
  if (!force && bondListState.heldPromise && bondListState.heldPromise.identity === identity) {
    return bondListState.heldPromise.promise;
  }
  var seq = (bondListState.heldSeq = (bondListState.heldSeq || 0) + 1);
  var promise = (async function () {
    try {
      var res = await window.siteApi.get('/api/bond-analysis/list/securities', { cache: 'no-store' });
      if (bondListState.heldSeq !== seq || bondListCurrentAuthIdentity() !== identity) return [];
      if (!res || !res.ok) return [];
      var rows = (res.payload && Array.isArray(res.payload.data)) ? res.payload.data : [];
      var codes = rows
        .filter(function (item) { return item && item.held && item.type === 'bond' && item.code; })
        .map(function (item) { return item.code; });
      bondListState.heldLoadedFor = identity;
      if (window.BondMarks && typeof window.BondMarks.setHeldCodes === 'function') {
        window.BondMarks.setHeldCodes(codes);
      }
      rerenderLoadedBondTables();
      return codes;
    } catch (_) {
      return [];
    } finally {
      if (bondListState.heldPromise && bondListState.heldPromise.seq === seq) {
        bondListState.heldPromise = null;
      }
    }
  })();
  bondListState.heldPromise = { seq: seq, identity: identity, promise: promise };
  return promise;
}
window.ensureHeldBondCodes = ensureHeldBondCodes;
window.invalidateHeldBondCodes = function () {
  bondListState.heldLoadedFor = null;
  bondListState.heldPromise = null;
  if (bondListCurrentAuthIdentity()) ensureHeldBondCodes(true);
};

function bondListCurrentAuthIdentity() {
  var user = typeof username === 'string' && username ? username : '';
  if (!user && window.SiteAuth && typeof window.SiteAuth.getProfile === 'function') {
    var profile = window.SiteAuth.getProfile();
    if (profile && profile.username) user = String(profile.username);
  }
  if (!user) return '';
  var id = (window.SiteAuth && typeof window.SiteAuth.getAccountIdentity === 'function')
    ? String(window.SiteAuth.getAccountIdentity() || '')
    : (typeof accountIdentity === 'string' ? accountIdentity : '');
  return id ? (user + '|' + id) : user;
}

async function fetchBondListFilterPreference(identity) {
  if (!identity || bondListState.prefLoadedFor === identity) return { applied: false };
  var seq = (bondListState.prefSeq = (bondListState.prefSeq || 0) + 1);
  try {
    var res = await window.siteApi.get('/api/profile/filter-preferences/bond_list', { cache: 'no-store' });
    if (bondListState.prefSeq !== seq || bondListCurrentAuthIdentity() !== identity) {
      return { applied: false, stale: true };
    }
    if (res && res.ok) {
      bondListState.prefLoadedFor = identity;
      return { applied: true, filters: (res.payload && res.payload.filters) || null };
    }
    return { applied: false };
  } catch (_) {
    return { applied: false };
  }
}

async function saveBondListFiltersPreference(filters) {
  var identity = bondListCurrentAuthIdentity();
  if (!identity) return false;
  var seq = (bondListState.prefSaveSeq = (bondListState.prefSaveSeq || 0) + 1);
  try {
    var res = await window.siteApi.put('/api/profile/filter-preferences/bond_list', { filters: filters || null });
    if (bondListState.prefSaveSeq !== seq || bondListCurrentAuthIdentity() !== identity) return false;
    if (!res || !res.ok) {
      if (typeof showToast === 'function') {
        showToast((res && res.payload && res.payload.error) || '筛选条件保存失败，仅本次生效');
      }
      return false;
    }
    bondListState.prefLoadedFor = identity;
    return true;
  } catch (_) {
    if (bondListState.prefSaveSeq === seq && typeof showToast === 'function') {
      showToast('筛选条件保存失败，仅本次生效');
    }
    return false;
  }
}

async function syncBondListFilterPreferenceAndApply() {
  var identity = bondListCurrentAuthIdentity();
  if (!identity || bondListState.prefLoadedFor === identity) return;
  var prefOutcome = await fetchBondListFilterPreference(identity);
  if (prefOutcome && prefOutcome.applied && typeof bondListHydrateSavedFilters === 'function') {
    bondListHydrateSavedFilters(prefOutcome.filters);
    if (bondListState.loaded && typeof bondListApplyFilters === 'function') {
      bondListApplyFilters();
    }
  }
}

function bondListResetAccount() {
  bondListState.prefSeq = (bondListState.prefSeq || 0) + 1;
  bondListState.prefSaveSeq = (bondListState.prefSaveSeq || 0) + 1;
  bondListState.prefLoadedFor = null;
  bondListState.heldSeq = (bondListState.heldSeq || 0) + 1;
  bondListState.heldLoadedFor = null;
  bondListState.heldPromise = null;
  if (window.BondMarks && typeof window.BondMarks.setHeldCodes === 'function') {
    window.BondMarks.setHeldCodes([]);
  }
  if (typeof bondListResetFilters === 'function') {
    bondListResetFilters({ skipPersist: true });
  } else {
    bondListState.draftRatings = null;
    bondListState.draftSafeties = null;
    bondListState.committedFilters = null;
  }
  rerenderLoadedBondTables();
  if (bondListCurrentAuthIdentity()) {
    if (bondListState.loaded) syncBondListFilterPreferenceAndApply();
    ensureHeldBondCodes(true);
  }
}
window.bondListResetAccount = bondListResetAccount;

async function loadBondList(forceRefresh, scheduledRead = false, isAutoRefresh = false) {
  forceRefresh = Boolean(forceRefresh);
  isAutoRefresh = Boolean(isAutoRefresh);
  var identity = bondListCurrentAuthIdentity();
  if (!forceRefresh && !scheduledRead && bondListState.loaded && Date.now() - bondListState.lastRefreshAt < BOND_LIST_REFRESH_MS) {
    if (identity && bondListState.prefLoadedFor !== identity) {
      var cachedPref = await fetchBondListFilterPreference(identity);
      if (cachedPref && cachedPref.applied && typeof bondListHydrateSavedFilters === 'function') {
        bondListHydrateSavedFilters(cachedPref.filters);
      }
    }
    ensureHeldBondCodes();
    bondListApplyFilters();
    return;
  }
  // 2026-12-28 Item 08：列表读取统一接入 siteApi.createRequestScope（同键共享在途只读 + 切号自动作废），
  // 同时保留 seq 计数兼容既有单测与自动刷新收口。
  var seq = (bondListState.seq = (bondListState.seq || 0) + 1);
  var perfStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  var perfReported = false;
  var reportBondPerf = function (timings, outcome) {
    if (isAutoRefresh || perfReported) return;
    perfReported = true;
    if (window.SiteTelemetry && typeof window.SiteTelemetry.trackPerf === 'function') {
      window.SiteTelemetry.trackPerf('bond_list_load', timings, {
        page_key: 'bond.list',
        module: 'convertible_bond',
        entry: forceRefresh ? 'refresh' : 'load',
        outcome: outcome,
      });
    }
  };
  bondListState.loading = true;
  bondListSetRefreshButton(true);
  var triggerAutoRefresh = false;
  var scope = ensureBondListScope();
  try {
    var url = '/api/bond-analysis/bonds?limit=1000' + (forceRefresh ? ('&refresh=1' + (isAutoRefresh ? '&auto=1' : '')) : '');
    // 批次4：取数统一走 siteApi（View 不直接 fetch），错误与 JSON 解析由客户端归一。
    var needPref = Boolean(identity && bondListState.prefLoadedFor !== identity);
    var runFetch = function (ctx) {
      var reqOpts = { cache: 'no-store' };
      if (ctx && ctx.signal) reqOpts.signal = ctx.signal;
      return window.siteApi.get(url, reqOpts);
    };
    var readPromise = scope
      ? scope.run(runFetch, { readKey: forceRefresh ? '' : ('GET ' + url) }).then(function (w) { return w && !w.stale ? w.result : null; })
      : runFetch({});
    var fetched = await Promise.all([
      readPromise,
      needPref ? fetchBondListFilterPreference(identity) : Promise.resolve({ applied: false }),
      ensureHeldBondCodes(forceRefresh && !isAutoRefresh),
    ]);
    var result = fetched[0];
    var prefOutcome = fetched[1];
    if (!result || bondListState.seq !== seq) {
      reportBondPerf({ request_to_response: Math.max(0, ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - perfStart) }, 'aborted');
      return;
    }
    if (!result.ok) {
      var httpErrOutcome = result.status === 408 || result.status === 504 ? 'timeout' : (result.status === 401 || result.status === 403 || result.status === 409 ? 'rejected' : 'error');
      reportBondPerf({ request_to_response: Math.max(0, ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - perfStart) }, httpErrOutcome);
      throw new Error('接口返回 ' + result.status);
    }
    var perfRespAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var data = result.payload;
    bondListState.rows = Array.isArray(data.data) ? data.data : [];
    bondListState.tradeDate = data.trade_date || null;
    bondListState.loaded = true;
    bondListState.lastRefreshAt = Date.now();
    if (prefOutcome && prefOutcome.applied && typeof bondListHydrateSavedFilters === 'function') {
      bondListHydrateSavedFilters(prefOutcome.filters);
    }
    bondListShowUpdated(data, forceRefresh);
    bondListApplyFilters();
    var perfDoneAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var isStaleBond = Boolean(data && (data.stale === true || data.isStale === true));
    if (isStaleBond) {
      reportBondPerf({
        request_to_response: Math.max(0, perfRespAt - perfStart),
        response_to_render: Math.max(0, perfDoneAt - perfRespAt),
      }, 'stale');
    } else {
      reportBondPerf({
        request_to_response: Math.max(0, perfRespAt - perfStart),
        response_to_render: Math.max(0, perfDoneAt - perfRespAt),
        intent_to_trusted: Math.max(0, perfDoneAt - perfStart),
      }, 'ok');
    }
    // 2026-12-24 方案 A：首屏先秒开渲染本地缓存；交易时段且服务端判定共享缓存过期时，
    // 自动复用同一受控刷新入口发起一次单飞共享刷新（带 auto=1 遵守 5 分钟冷却）。
    triggerAutoRefresh = !forceRefresh && !isAutoRefresh && data && data.should_auto_refresh === true;
  } catch (error) {
    var errMsg = String((error && error.message) || '').toLowerCase();
    var errOutcome = (bondListState.seq !== seq || (error && (error.aborted || error.name === 'AbortError')))
      ? 'aborted'
      : (error && (error.code === 'TIMEOUT' || error.name === 'TimeoutError' || /timeout|超时/.test(errMsg)) ? 'timeout' : 'error');
    reportBondPerf({ request_to_response: Math.max(0, ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - perfStart) }, errOutcome);
    if (bondListState.seq !== seq) return;
    bondListShowError(error);
  } finally {
    if (bondListState.seq === seq) {
      bondListState.loading = false;
      bondListSetRefreshButton(false);
      bondListStartAutoRefresh();
    }
  }
  if (triggerAutoRefresh && bondListState.seq === seq) {
    return loadBondList(true, false, true);
  }
}

async function exportBondList() {
  // #255：导出前同步当前搜索、状态下拉与筛选面板全部条件，保证只导出当前筛选出的转债。
  if (typeof bondListSyncBeforeExport === 'function') {
    bondListSyncBeforeExport();
  } else if (typeof bondListApplyFilters === 'function') {
    bondListApplyFilters();
  }
  // 点击瞬间冻结当前展示顺序与日期；异步完成后不得再读状态决定文件名或内容。
  var tradeDate = bondListState.tradeDate ? String(bondListState.tradeDate).slice(0, 10) : null;
  var fallbackDate = window.CoreDate && window.CoreDate.todayInZone
    ? window.CoreDate.todayInZone('Asia/Shanghai')
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  var filenameDate = tradeDate || fallbackDate;
  var rows = bondListState.filtered.map(bondListExportRow);
  if (!rows.length) {
    if (typeof showToast === 'function') showToast('当前筛选结果为空，暂无可导出数据');
    return;
  }
  var payload = { tradeDate: tradeDate, rows: rows };
  bondListSetExportButton(true, '导出中...');
  // 与列表取数分离的请求序号：旧导出响应直接丢弃，按钮复位由最后一次导出负责。
  var seq = (bondListState.exportSeq = (bondListState.exportSeq || 0) + 1);
  try {
    var exported = await window.siteApi.requestRaw('/api/bond-analysis/bonds/export', {
      method: 'POST',
      headers: window.siteApi.jsonHeaders(),
      body: JSON.stringify(payload),
    });
    if (bondListState.exportSeq !== seq) return;
    if (!exported.ok) {
      var error = exported.response ? await exported.response.json().catch(function () { return {}; }) : {};
      if (bondListState.exportSeq !== seq) return;
      throw new Error(error.error || exported.error || '导出失败');
    }
    var blob = await exported.response.blob();
    if (bondListState.exportSeq !== seq) return;
    bondListDownload(blob, filenameDate);
  } catch (error) {
    if (bondListState.exportSeq !== seq) return;
    if (typeof showToast === 'function') showToast(error.message || String(error));
  } finally {
    if (bondListState.exportSeq === seq) bondListSetExportButton(false, '导出 Excel');
  }
}

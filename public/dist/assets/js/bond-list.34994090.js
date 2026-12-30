// 上市可转债列表：只展示服务端每日快照，不在浏览器端访问外部数据源。
// 上市可转债列表 View（批次4：View／Presenter 分离）。
// 职责：只做渲染、筛选排序与格式化，并把用户操作上报给全局入口；取数与列表状态在 presenters/bond-list-presenter.js。
// 约定：本文件不直接发请求（静态门禁 frontend_api_client 校验），也不决定何时采集。
var BOND_LIST_REFRESH_MS = 5 * 60 * 1000;
// 兼容旧页面调用名：实际表头吸顶和底部滚动条已统一交给 BusinessTable。
function bondListFloatingHead() { return null; }
function bondListSyncFloatingHead() { if (window.BusinessTable) window.BusinessTable.sync(); }
function bondListFloatingScroll() { return null; }
function bondListSyncFloatingScroll() { if (window.BusinessTable) window.BusinessTable.sync(); }
// 旧版监听曾排除 event.target.id === 'bond-list-floating-scroll'，现由共享组件内部处理。
// 旧版定位选择器 document.querySelector('#main-bond-safety > .bond-header') 已作为 BusinessTable 的 top 作用域传入。
var BOND_LIST_COLUMNS = window.BondListContract.COLUMNS;
var BOND_LIST_PERCENT = { change_pct:1, stock_change_pct:1, conversion_premium:1, bond_floor_premium:1, theoretical_deviation:1,
  stock_volatility:1, bond_market_cap_ratio:1, asset_liability_ratio:1, fund_holding_ratio:1, turnover_rate:1,
  maturity_yield_pre_tax:1, put_yield_pre_tax:1, put_yield_after_tax:1 };

function bondListText(value) { return value === null || value === undefined || value === '' ? '—' : String(value); }
function bondListNumber(value, digits) { if (value === null || value === undefined || value === '') return '—'; var n = Number(value); return Number.isFinite(n) ? n.toFixed(digits == null ? 2 : digits) : '—'; }
function bondListPercent(value) { if (value === null || value === undefined || value === '') return '—'; var n = Number(value); return Number.isFinite(n) ? (n * 100).toFixed(2) + '%' : '—'; }
function bondListDate(value) { return value ? String(value).slice(0, 10) : '—'; }
function bondListSafety(value) {
  var rating = String(value || '未评级');
  var cls = { '安全':'safe', '低风险':'low', '中风险':'medium', '高风险':'high', '未评级':'none' }[rating] || 'none';
  return '<span class="bond-rating bond-rating-' + cls + '">' + escapeHtml(rating) + '</span>';
}
function bondListCell(row, key) {
  if (key === 'bond_code' || key === 'bond_name') return '<span class="bond-list-link" data-act="bondListJump" data-arg1="' + escapeHtml(row.ts_code || row.bond_code) + '">' + escapeHtml(bondListText(row[key])) + '</span>' + (key === 'bond_name' ? bondLifecycleMark({
    call_status: row.call_status,
    maturity_date: row.maturity_date,
    official_status: row.call_official_status,
    last_trade_date: row.call_last_trade_date,
    last_conversion_date: row.call_last_conversion_date,
  }) : '');
  if (key === 'stock_name' && row.stock_code) return '<span class="bond-list-link" data-act="bondListJump" data-arg1="' + escapeHtml(row.stock_code) + '" title="查看正股证券分析">' + escapeHtml(bondListText(row[key])) + '</span>';
  if (key === 'rating') return escapeHtml(bondListText(row[key]));
  if (key === 'safety') return bondListSafety(row[key]);
  if (key.indexOf('date') >= 0) return escapeHtml(bondListDate(row[key]));
  if (key === 'change_pct' || key === 'stock_change_pct') {
    var change = Number(row[key]);
    var changeClass = change > 0 ? 'bond-list-up' : change < 0 ? 'bond-list-down' : '';
    return '<span class="' + changeClass + '">' + escapeHtml(bondListPercent(row[key])) + '</span>';
  }
  if (BOND_LIST_PERCENT[key]) return escapeHtml(bondListPercent(row[key]));
  if (key === 'price' || key === 'stock_price' || key === 'convert_price' || key === 'conversion_value' || key === 'bond_value' || key === 'option_value' || key === 'theoretical_value' || key === 'call_trigger_price' || key === 'double_low') return escapeHtml(bondListNumber(row[key], 2));
  if (key === 'stock_pb') return escapeHtml(bondListNumber(row[key], 2));
  if (key === 'remaining_years' || key === 'earliest_put_remaining_years') return escapeHtml(bondListNumber(row[key], 2));
  if (key === 'remain_size' || key === 'amount') return escapeHtml(bondListNumber(row[key], 2));
  return escapeHtml(bondListText(row[key]));
}
function bondListSort(a, b) {
  var key = bondListState.sortKey, av = a[key], bv = b[key];
  if (av == null || av === '') return (bv == null || bv === '') ? 0 : 1;
  if (bv == null || bv === '') return -1;
  var an = Number(av), bn = Number(bv);
  var result = Number.isFinite(an) && Number.isFinite(bn) ? an - bn : String(av).localeCompare(String(bv), 'zh-CN');
  return result * bondListState.sortDir;
}
function bondListReadNumInput(id) {
  var el = document.getElementById(id);
  if (!el) return null;
  var raw = String(el.value == null ? '' : el.value).trim();
  if (!raw) return null;
  var n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
var BOND_LIST_SAFETY_ORDER = ['安全', '低风险', '中风险', '高风险', '未评级'];
var BOND_LIST_NUM_FIELDS = [
  ['priceMin', 'bond-filter-price-min'],
  ['priceMax', 'bond-filter-price-max'],
  ['remainMax', 'bond-filter-remain-max'],
  ['capRatioMax', 'bond-filter-cap-ratio-max'],
  ['debtRatioMax', 'bond-filter-debt-ratio-max'],
  ['premiumMax', 'bond-filter-premium-max'],
  ['ytmMin', 'bond-filter-ytm-min'],
  ['yearsMin', 'bond-filter-years-min'],
  ['yearsMax', 'bond-filter-years-max'],
];
var bondListMenuEventsBound = false;

function bondListCloseFilterMenus() {
  var ratingMenu = document.getElementById('bond-filter-rating-menu');
  var ratingBtn = document.getElementById('bond-filter-rating-btn');
  if (ratingMenu) ratingMenu.classList.add('js-hidden');
  if (ratingBtn) ratingBtn.setAttribute('aria-expanded', 'false');
  var safetyMenu = document.getElementById('bond-filter-safety-menu');
  var safetyBtn = document.getElementById('bond-filter-safety-btn');
  if (safetyMenu) safetyMenu.classList.add('js-hidden');
  if (safetyBtn) safetyBtn.setAttribute('aria-expanded', 'false');
}

function bondListBindMenuDismiss() {
  if (bondListMenuEventsBound || typeof document === 'undefined' || !document.addEventListener) return;
  bondListMenuEventsBound = true;
  document.addEventListener('click', function(event) {
    var target = event && event.target;
    if (target && target.closest && target.closest('.bond-filter-rating-wrap, .bond-filter-safety-wrap')) return;
    bondListCloseFilterMenus();
  });
  document.addEventListener('keydown', function(event) {
    if (event && event.key === 'Escape') bondListCloseFilterMenus();
  });
}

function bondListAllRatings() {
  var set = {};
  (bondListState.rows || []).forEach(function(r) {
    set[r.rating ? String(r.rating) : '未评级'] = true;
  });
  var list = Object.keys(set);
  return list.length ? list : ['AAA', 'AA+', 'AA', 'AA-', 'A+', 'A'];
}
function bondListAllSafeties() {
  var list = BOND_LIST_SAFETY_ORDER.slice();
  (bondListState.rows || []).forEach(function(r) {
    var s = r && r.safety ? String(r.safety) : '未评级';
    if (list.indexOf(s) < 0) list.push(s);
  });
  return list;
}
function bondListSyncRatingMenu() {
  bondListBindMenuDismiss();
  var menu = document.getElementById('bond-filter-rating-menu');
  var btn = document.getElementById('bond-filter-rating-btn');
  if (!menu) return;
  var ratings = bondListAllRatings();
  var selected = bondListState.draftRatings;
  if (!selected) {
    selected = {};
    ratings.forEach(function(r) { selected[r] = true; });
    bondListState.draftRatings = selected;
  }
  menu.innerHTML = '<label class="bond-filter-rating-item"><input type="checkbox" data-rating-all="1"' +
    (ratings.every(function(r) { return selected[r]; }) ? ' checked' : '') + '><span>全选 / 全不选</span></label>' +
    ratings.map(function(r) {
      return '<label class="bond-filter-rating-item"><input type="checkbox" data-rating-val="' + escapeHtml(r) + '"' +
        (selected[r] ? ' checked' : '') + '><span>' + escapeHtml(r) + '</span></label>';
    }).join('');
  menu.querySelectorAll('input[type="checkbox"]').forEach(function(cb) {
    cb.onchange = function() {
      if (cb.dataset.ratingAll) {
        ratings.forEach(function(r) { bondListState.draftRatings[r] = cb.checked; });
      } else if (cb.dataset.ratingVal) {
        bondListState.draftRatings[cb.dataset.ratingVal] = cb.checked;
      }
      bondListSyncRatingMenu();
    };
  });
  if (btn) {
    var cnt = ratings.filter(function(r) { return selected[r]; }).length;
    btn.textContent = cnt === ratings.length ? '全部评级' : ('已选 ' + cnt + '/' + ratings.length);
  }
}
function bondListSyncSafetyMenu() {
  bondListBindMenuDismiss();
  var menu = document.getElementById('bond-filter-safety-menu');
  var btn = document.getElementById('bond-filter-safety-btn');
  if (!menu) return;
  var safeties = bondListAllSafeties();
  var selected = bondListState.draftSafeties;
  if (!selected) {
    selected = {};
    safeties.forEach(function(s) { selected[s] = true; });
    bondListState.draftSafeties = selected;
  }
  menu.innerHTML = '<label class="bond-filter-safety-item"><input type="checkbox" data-safety-all="1"' +
    (safeties.every(function(s) { return selected[s]; }) ? ' checked' : '') + '><span>全选 / 全不选</span></label>' +
    safeties.map(function(s) {
      return '<label class="bond-filter-safety-item"><input type="checkbox" data-safety-val="' + escapeHtml(s) + '"' +
        (selected[s] ? ' checked' : '') + '><span>' + escapeHtml(s) + '</span></label>';
    }).join('');
  menu.querySelectorAll('input[type="checkbox"]').forEach(function(cb) {
    cb.onchange = function() {
      if (cb.dataset.safetyAll) {
        safeties.forEach(function(s) { bondListState.draftSafeties[s] = cb.checked; });
      } else if (cb.dataset.safetyVal) {
        bondListState.draftSafeties[cb.dataset.safetyVal] = cb.checked;
      }
      bondListSyncSafetyMenu();
    };
  });
  if (btn) {
    var picked = safeties.filter(function(s) { return selected[s]; });
    if (picked.length === safeties.length) btn.textContent = '全部安全性';
    else if (picked.length > 0 && picked.length <= 2) btn.textContent = picked.join('、');
    else btn.textContent = '已选 ' + picked.length + '/' + safeties.length;
  }
}
function bondListToggleRatingMenu() {
  var menu = document.getElementById('bond-filter-rating-menu');
  var btn = document.getElementById('bond-filter-rating-btn');
  if (!menu) return;
  var open = menu.classList.contains('js-hidden');
  bondListCloseFilterMenus();
  if (open) {
    bondListSyncRatingMenu();
    menu.classList.remove('js-hidden');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
}
function bondListToggleSafetyMenu() {
  var menu = document.getElementById('bond-filter-safety-menu');
  var btn = document.getElementById('bond-filter-safety-btn');
  if (!menu) return;
  var open = menu.classList.contains('js-hidden');
  bondListCloseFilterMenus();
  if (open) {
    bondListSyncSafetyMenu();
    menu.classList.remove('js-hidden');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
}
function bondListToggleFilterPanel() {
  var panel = document.getElementById('bond-list-filters-panel');
  var btn = document.getElementById('bond-list-filter-toggle');
  if (!panel) return;
  var open = !panel.classList.contains('is-open');
  panel.classList.toggle('is-open', open);
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}
function bondListReadDraftFilters() {
  var ratings = bondListAllRatings();
  var draftRatings = bondListState.draftRatings || {};
  var allRatingsSelected = !bondListState.draftRatings || ratings.every(function(r) { return draftRatings[r]; });
  var selectedRatings = allRatingsSelected ? null : ratings.filter(function(r) { return draftRatings[r]; });
  var safeties = bondListAllSafeties();
  var draftSafeties = bondListState.draftSafeties || {};
  var allSafetiesSelected = !bondListState.draftSafeties || safeties.every(function(s) { return draftSafeties[s]; });
  var selectedSafeties = allSafetiesSelected ? null : safeties.filter(function(s) { return draftSafeties[s]; });
  return {
    priceMin: bondListReadNumInput('bond-filter-price-min'),
    priceMax: bondListReadNumInput('bond-filter-price-max'),
    remainMax: bondListReadNumInput('bond-filter-remain-max'),
    capRatioMax: bondListReadNumInput('bond-filter-cap-ratio-max'),
    debtRatioMax: bondListReadNumInput('bond-filter-debt-ratio-max'),
    premiumMax: bondListReadNumInput('bond-filter-premium-max'),
    ytmMin: bondListReadNumInput('bond-filter-ytm-min'),
    yearsMin: bondListReadNumInput('bond-filter-years-min'),
    yearsMax: bondListReadNumInput('bond-filter-years-max'),
    selectedRatings: selectedRatings,
    selectedSafeties: selectedSafeties,
    histLow: Boolean((document.getElementById('bond-filter-hist-low') || {}).checked),
  };
}
function bondListCountActiveFilters(f) {
  if (!f) return 0;
  var c = 0;
  if (f.priceMin != null || f.priceMax != null) c++;
  if (f.remainMax != null) c++;
  if (f.capRatioMax != null) c++;
  if (f.debtRatioMax != null) c++;
  if (f.premiumMax != null) c++;
  if (f.ytmMin != null) c++;
  if (f.yearsMin != null || f.yearsMax != null) c++;
  if (f.selectedRatings != null) c++;
  if (f.selectedSafeties != null) c++;
  if (f.histLow) c++;
  return c;
}
function bondListMatchesCommittedFilters(row, f) {
  if (!f) return true;
  var num = function(v) { return (v === null || v === undefined || v === '') ? null : (Number.isFinite(Number(v)) ? Number(v) : null); };
  if (f.priceMin != null) { var p1 = num(row.price); if (p1 == null || p1 < f.priceMin) return false; }
  if (f.priceMax != null) { var p2 = num(row.price); if (p2 == null || p2 > f.priceMax) return false; }
  if (f.remainMax != null) { var rm = num(row.remain_size); if (rm == null || rm > f.remainMax) return false; }
  if (f.capRatioMax != null) { var cr = num(row.bond_market_cap_ratio); if (cr == null || cr * 100 > f.capRatioMax) return false; }
  if (f.debtRatioMax != null) { var dr = num(row.asset_liability_ratio); if (dr == null || dr * 100 > f.debtRatioMax) return false; }
  if (f.premiumMax != null) { var cp = num(row.conversion_premium); if (cp == null || cp * 100 > f.premiumMax) return false; }
  if (f.ytmMin != null) { var ym = num(row.maturity_yield_pre_tax); if (ym == null || ym * 100 < f.ytmMin) return false; }
  if (f.yearsMin != null) { var y1 = num(row.remaining_years); if (y1 == null || y1 < f.yearsMin) return false; }
  if (f.yearsMax != null) { var y2 = num(row.remaining_years); if (y2 == null || y2 > f.yearsMax) return false; }
  if (Array.isArray(f.selectedRatings)) {
    var r = row.rating ? String(row.rating) : '未评级';
    if (f.selectedRatings.indexOf(r) < 0) return false;
  }
  if (Array.isArray(f.selectedSafeties)) {
    var sf = row.safety ? String(row.safety) : '未评级';
    if (f.selectedSafeties.indexOf(sf) < 0) return false;
  }
  if (f.histLow && !row.is_historical_low) return false;
  return true;
}
function bondListHydrateSavedFilters(saved) {
  var src = saved && typeof saved === 'object' ? saved : null;
  BOND_LIST_NUM_FIELDS.forEach(function(pair) {
    var el = document.getElementById(pair[1]);
    if (!el) return;
    var v = src && src[pair[0]] != null && Number.isFinite(Number(src[pair[0]])) ? String(src[pair[0]]) : '';
    el.value = v;
  });
  var hl = document.getElementById('bond-filter-hist-low');
  if (hl) hl.checked = Boolean(src && src.histLow);
  if (src && Array.isArray(src.selectedRatings)) {
    var ratings = bondListAllRatings();
    var ratingMap = {};
    ratings.forEach(function(r) { ratingMap[r] = src.selectedRatings.indexOf(r) >= 0; });
    src.selectedRatings.forEach(function(r) { ratingMap[r] = true; });
    bondListState.draftRatings = ratingMap;
  } else {
    bondListState.draftRatings = null;
  }
  if (src && Array.isArray(src.selectedSafeties)) {
    var safeties = bondListAllSafeties();
    var safetyMap = {};
    safeties.forEach(function(s) { safetyMap[s] = src.selectedSafeties.indexOf(s) >= 0; });
    bondListState.draftSafeties = safetyMap;
  } else {
    bondListState.draftSafeties = null;
  }
  bondListSyncRatingMenu();
  bondListSyncSafetyMenu();
  if (!src) {
    bondListState.committedFilters = null;
  } else {
    var hydrated = {
      priceMin: src.priceMin != null && Number.isFinite(Number(src.priceMin)) ? Number(src.priceMin) : null,
      priceMax: src.priceMax != null && Number.isFinite(Number(src.priceMax)) ? Number(src.priceMax) : null,
      remainMax: src.remainMax != null && Number.isFinite(Number(src.remainMax)) ? Number(src.remainMax) : null,
      capRatioMax: src.capRatioMax != null && Number.isFinite(Number(src.capRatioMax)) ? Number(src.capRatioMax) : null,
      debtRatioMax: src.debtRatioMax != null && Number.isFinite(Number(src.debtRatioMax)) ? Number(src.debtRatioMax) : null,
      premiumMax: src.premiumMax != null && Number.isFinite(Number(src.premiumMax)) ? Number(src.premiumMax) : null,
      ytmMin: src.ytmMin != null && Number.isFinite(Number(src.ytmMin)) ? Number(src.ytmMin) : null,
      yearsMin: src.yearsMin != null && Number.isFinite(Number(src.yearsMin)) ? Number(src.yearsMin) : null,
      yearsMax: src.yearsMax != null && Number.isFinite(Number(src.yearsMax)) ? Number(src.yearsMax) : null,
      selectedRatings: Array.isArray(src.selectedRatings) ? src.selectedRatings.slice() : null,
      selectedSafeties: Array.isArray(src.selectedSafeties) ? src.selectedSafeties.slice() : null,
      histLow: Boolean(src.histLow),
    };
    bondListState.committedFilters = bondListCountActiveFilters(hydrated) > 0 ? hydrated : null;
  }
}
function bondListApplyCommittedFilters(options) {
  var next = bondListReadDraftFilters();
  bondListState.committedFilters = bondListCountActiveFilters(next) > 0 ? next : null;
  bondListCloseFilterMenus();
  bondListApplyFilters();
  if (!(options && options.skipPersist) && typeof saveBondListFiltersPreference === 'function') {
    saveBondListFiltersPreference(bondListState.committedFilters);
  }
}
// #255：点击导出 Excel 前同步当前界面全部筛选条件（含尚未点击蓝色「筛选」按钮的草稿条件），
// 确保导出内容与用户当前筛选条件完全一致，绝不误导全量。
function bondListSyncBeforeExport() {
  var next = bondListReadDraftFilters();
  var nextCommitted = bondListCountActiveFilters(next) > 0 ? next : null;
  if (JSON.stringify(nextCommitted) !== JSON.stringify(bondListState.committedFilters || null)) {
    bondListState.committedFilters = nextCommitted;
  }
  bondListApplyFilters();
}
function bondListResetFilters(options) {
  BOND_LIST_NUM_FIELDS.forEach(function(pair) {
    var el = document.getElementById(pair[1]);
    if (el) el.value = '';
  });
  var hl = document.getElementById('bond-filter-hist-low'); if (hl) hl.checked = false;
  bondListState.draftRatings = null;
  bondListState.draftSafeties = null;
  bondListState.committedFilters = null;
  bondListCloseFilterMenus();
  bondListSyncRatingMenu();
  bondListSyncSafetyMenu();
  bondListApplyFilters();
  if (!(options && options.skipPersist) && typeof saveBondListFiltersPreference === 'function') {
    saveBondListFiltersPreference(null);
  }
}
function bondListApplyFilters() {
  var search = String((document.getElementById('bond-list-search') || {}).value || '').trim().toLowerCase();
  var status = String((document.getElementById('bond-list-status') || {}).value || '');
  var committed = bondListState.committedFilters || null;
  bondListState.filtered = bondListState.rows.filter(function(row) {
    var hit = !search || [row.bond_code,row.bond_name,row.stock_name,row.stock_code].some(function(v) { return String(v || '').toLowerCase().indexOf(search) >= 0; });
    return hit && (!status || row.data_status === status) && bondListMatchesCommittedFilters(row, committed);
  }).sort(bondListSort);
  var toggleBtn = document.getElementById('bond-list-filter-toggle');
  if (toggleBtn) toggleBtn.textContent = '筛选条件 (' + bondListCountActiveFilters(committed) + ')';
  var hintEl = document.getElementById('bond-filter-status-hint');
  if (hintEl) {
    var baseHint = '当前结果为最后的筛选条件执行结果；如需显示默认结果请点击“重置”按钮';
    if (committed && committed.histLow) {
      var insuff = bondListState.rows.filter(function(r) { return r.historical_low_status === 'insufficient_history'; }).length;
      hintEl.textContent = baseHint + '（已排除 ' + insuff + ' 只历史覆盖不足转债）';
    } else {
      hintEl.textContent = baseHint;
    }
  }
  bondListRender();
}
function bondListRender() {
  var el = document.getElementById('bond-list-table'), visible = document.getElementById('bond-list-visible');
  if (visible) visible.textContent = bondListState.filtered.length + ' / ' + bondListState.rows.length + ' 条';
  if (!el) return;
  if (!bondListState.filtered.length) {
    el.innerHTML = '<div class="bond-list-empty">暂无符合条件的数据</div>';
    return;
  }
  var head = BOND_LIST_COLUMNS.map(function(col) {
    var selected = bondListState.sortKey === col[0];
    var direction = selected ? (bondListState.sortDir > 0 ? 'ascending' : 'descending') : 'none';
    var arrow = selected ? '<span class="biz-sort-indicator" aria-hidden="true">' + (bondListState.sortDir > 0 ? '▲' : '▼') + '</span>' : '';
    var cls = 'sortable' + (selected ? ' is-sorted sort-' + (bondListState.sortDir > 0 ? 'asc' : 'desc') : '');
    return '<th class="' + cls + '" data-key="' + escapeHtml(col[0]) + '" aria-sort="' + direction + '">' + escapeHtml(col[1]) + arrow + '</th>';
  }).join('');
  var body = bondListState.filtered.map(function(row) {
    var rowAttr = typeof bondHeldRowAttr === 'function' ? bondHeldRowAttr(row) : '';
    return '<tr' + rowAttr + '>' + BOND_LIST_COLUMNS.map(function(col) { return '<td>' + bondListCell(row, col[0]) + '</td>'; }).join('') + '</tr>';
  }).join('');
  el.innerHTML = '<div class="biz-table-scroll"><table class="biz-table"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  el.querySelectorAll('th[data-key]').forEach(function(th) {
    th.tabIndex = 0;
    th.onclick = function() { var key = th.dataset.key; if (bondListState.sortKey === key) bondListState.sortDir *= -1; else { bondListState.sortKey = key; bondListState.sortDir = 1; } bondListApplyFilters(); };
  });
  if (window.BusinessTable) window.BusinessTable.attach(el, { page: '#sub-bond-list', top: '#main-bond-safety > .bond-header' });
}
function bondListJump(code) { if (typeof openSecurityAnalysis === 'function') openSecurityAnalysis(code); else if (typeof switchMain === 'function') switchMain('stock-analysis'); }
function bondListSetRefreshButton(refreshing) {
  document.querySelectorAll('#bond-list-refresh, #bond-list-filter-refresh').forEach(function(button) {
    button.disabled = Boolean(refreshing);
    button.textContent = refreshing ? '刷新中...' : '刷新行情';
  });
}
function bondListSetExportButton(busy, text) {
  var button = document.getElementById('bond-list-export');
  if (!button) return;
  button.disabled = Boolean(busy);
  button.textContent = text || '导出 Excel';
}
// 只发送当前列表 30 列，不带 data_status/stock_code 等内部或非展示字段。
function bondListExportRow(row) {
  var projected = {};
  BOND_LIST_COLUMNS.forEach(function(col) {
    var value = row[col[0]];
    projected[col[0]] = value === undefined ? null : value;
  });
  return projected;
}
function bondListDownload(blob, tradeDate) {
  var url = URL.createObjectURL(blob);
  var link = document.createElement('a');
  link.href = url;
  link.download = '上市可转债_' + String(tradeDate || '').slice(0, 10) + '.xlsx';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
function bondListStartAutoRefresh() {
  if (bondListState.refreshTimer) return;
  bondListState.refreshTimer = setInterval(function() {
    var page = document.getElementById('sub-bond-list');
    // 定时器读取本地日线和报价缓存；外部采集由用户点击“刷新行情”触发。
    if (page && !page.hidden && !bondListState.loading) loadBondList(false, true);
  }, BOND_LIST_REFRESH_MS);
}
function bondListRefresh() { loadBondList(true); }
// View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
function bondListShowUpdated(data, _forceRefresh) {
  bondListSyncRatingMenu();
  bondListSyncSafetyMenu();
  var status = document.getElementById('bond-list-updated');
  var stale = document.getElementById('bond-list-stale');
  if (stale) { stale.classList.remove('js-hidden'); stale.style.display = data.stale ? '' : 'none'; }
  var quoteTime = data.quote_time ? new Date(data.quote_time).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16) : null;
  var totalCount = bondListState.rows.length;
  var fullTotal = Number(data.total || totalCount);
  var quoteCount = Number(data.bond_quote_count != null ? data.bond_quote_count : (data.quote_count || 0));
  var realtimeCount = data.quote_realtime_count != null ? Number(data.quote_realtime_count) : quoteCount;
  var lunchLastCount = Number(data.quote_lunch_last_count || 0);
  var closeCount = Number(data.quote_close_count || 0);
  var delayedCount = Number(data.quote_delayed_count || 0);
  var dailyFallbackCount = Number(data.quote_daily_count || 0);
  var missingCount = Number(data.quote_missing_count || 0);
  var absentCount = missingCount + dailyFallbackCount;
  var quoteText;
  var breakdownParts = [];
  if (realtimeCount > 0) breakdownParts.push('实时 ' + realtimeCount + ' 只');
  if (lunchLastCount > 0) breakdownParts.push('午休最后价 ' + lunchLastCount + ' 只');
  if (closeCount > 0) breakdownParts.push('收盘 ' + closeCount + ' 只');
  if (delayedCount > 0) breakdownParts.push('延迟 ' + delayedCount + ' 只');
  if (absentCount > 0) breakdownParts.push('暂缺 ' + absentCount + ' 只');
  if (data.quote_status === 'delayed' || (data.quote_status === 'partial' && (delayedCount > 0 || lunchLastCount > 0 || closeCount > 0))) {
    quoteText = '行情更新于 ' + (quoteTime || '--') + (breakdownParts.length ? '（' + breakdownParts.join('，') + '）' : '');
  } else if (data.quote_status === 'close' && quoteTime) {
    quoteText = '今日收盘行情：' + quoteTime + '（' + (closeCount + lunchLastCount) + '/' + fullTotal + ' 只）';
  } else if (data.quote_status === 'partial') {
    if (realtimeCount > 0) {
      quoteText = quoteTime
        ? '部分实时行情：' + quoteTime + '（仅 ' + realtimeCount + '/' + fullTotal + ' 条为实时，其余为收盘数据）'
        : '部分实时行情（仅 ' + realtimeCount + '/' + fullTotal + ' 条为实时，其余为收盘数据）';
    } else {
      quoteText = '行情更新于 ' + (quoteTime || '--') + (breakdownParts.length ? '（' + breakdownParts.join('，') + '）' : '（当前无实时报价）');
    }
  } else if (data.quote_status === 'fresh' && quoteTime) {
    quoteText = (realtimeCount === 0 && (lunchLastCount > 0 || closeCount > 0))
      ? '行情更新于 ' + quoteTime + (breakdownParts.length ? '（' + breakdownParts.join('，') + '）' : '')
      : '最新实时行情：' + quoteTime;
  } else {
    quoteText = '收盘数据（非实时，点击“刷新行情”获取最新）';
  }
  if (status) status.textContent = data.trade_date ? '数据日期：' + data.trade_date + ' · ' + quoteText + '（' + totalCount + ' 条）' : '暂无数据';
}

function bondListShowError(error) {
  var status = document.getElementById('bond-list-updated');
  var table = document.getElementById('bond-list-table');
  if (bondListState.rows.length) {
    bondListApplyFilters();
    if (status) status.textContent = '刷新失败，继续显示上次行情';
  } else if (table) table.innerHTML = '<div class="bond-list-empty">数据加载失败：' + escapeHtml(error.message || error) + '</div>';
  if (status && !bondListState.rows.length) status.textContent = '读取失败';
}

// shared/core-returns.js – 现金流/基金净值/收益对比图（原 core.js 拆分，全局作用域不变）
// ===================== 现金流管理（NAV 修正） =====================
var cashFlowInFlight = false;
var cashFlowPending = Object.create(null);

function cashFlowScopeKey() {
  return JSON.stringify([typeof username === 'string' ? username : '',
    typeof accountIdentity === 'string' ? accountIdentity : '', currentAccount]);
}

// 仅在当前标签页保存未确认请求；刷新后同一账户仍可用原 ID 安全重试。
function readPendingCashFlow(key) {
  if (cashFlowPending[key]) return cashFlowPending[key];
  try {
    var value = JSON.parse(sessionStorage.getItem('cash-flow-pending:' + key) || 'null');
    if (value && typeof value.id === 'string' && typeof value.date === 'string' &&
        Number.isFinite(value.amount) && typeof value.note === 'string') return cashFlowPending[key] = value;
  } catch (e) { /* 存储不可用时保留内存保护 */ }
  return null;
}
function savePendingCashFlow(key, pending) {
  cashFlowPending[key] = pending;
  try { sessionStorage.setItem('cash-flow-pending:' + key, JSON.stringify(pending)); } catch (e) {}
}
function clearPendingCashFlow(key) {
  delete cashFlowPending[key];
  try { sessionStorage.removeItem('cash-flow-pending:' + key); } catch (e) {}
}

/**
 * 显示入金/出金弹窗
 * 在收益走势区的"记录净值"按钮旁调用
 */
function showCashFlowModal() {
  var html =
    '<div class="modal-overlay show" id="modal-cashflow" data-style="z-index:1001;">' +
    '<div class="modal" data-style="width:400px;">' +
    '<button type="button" class="modal-close" data-act="closeCashFlowModal" aria-label="关闭">&times;</button>' +
    '<h2>资金转入 / 转出</h2>' +
    '<div data-style="display:flex;gap:10px;margin-bottom:14px;">' +
    '<button type="button" id="cf-btn-in" class="btn btn-primary u-flex-1"  data-act="setCfDir" data-arg1="in">💰 资金转入（入金）</button>' +
    '<button type="button" id="cf-btn-out" class="btn btn-outline u-flex-1"  data-act="setCfDir" data-arg1="out">📤 资金转出（出金）</button>' +
    '</div>' +
    '<div class="form-group u-mb-14" >' +
    '<label class="u-field-label">金额 (¥，填正数即可)</label>' +
    '<input type="number" id="cf-amount" step="0.01" placeholder="请输入金额" ' +
    ' class="u-input-lg">' +
    '</div>' +
    '<div class="form-group u-mb-14" >' +
    '<label class="u-field-label">备注 (可选)</label>' +
    '<input type="text" id="cf-note" placeholder="如: 工资入金、消费支出" ' +
    ' class="u-input-lg">' +
    '</div>' +
    '<div class="modal-actions">' +
    '<button class="btn btn-outline" data-act="closeCashFlowModal">取消</button>' +
    '<button class="btn btn-primary" id="cf-confirm" data-act="addCashFlow">确认</button>' +
    '</div>' +
    '</div>' +
    '</div>';
  // 插入到 body
  var div = document.createElement('div');
  div.id = 'cashflow-modal-container';
  div.innerHTML = html;
  document.body.appendChild(div);
  setCfDir('in');
  var pending = readPendingCashFlow(cashFlowScopeKey());
  if (pending) {
    setCfDir(pending.amount > 0 ? 'in' : 'out');
    document.getElementById('cf-amount').value = Math.abs(pending.amount);
    document.getElementById('cf-note').value = pending.note;
    showToast('上次提交结果待确认；请核对流水，或保持原内容重试');
  }
}

// 切换 入金/出金（不再用正负数，改用按钮）
function setCfDir(dir) {
  window.__cfDir = dir;
  var inBtn = document.getElementById('cf-btn-in');
  var outBtn = document.getElementById('cf-btn-out');
  if (inBtn && outBtn) {
    if (dir === 'in') {
      inBtn.className = 'btn btn-primary';
      outBtn.className = 'btn btn-outline';
    } else {
      inBtn.className = 'btn btn-outline';
      outBtn.className = 'btn btn-primary';
    }
  }
}

function closeCashFlowModal() {
  var container = document.getElementById('cashflow-modal-container');
  if (container) container.parentNode.removeChild(container);
}

async function addCashFlow() {
  if (cashFlowInFlight) return;
  var amountInput = document.getElementById('cf-amount');
  var noteInput = document.getElementById('cf-note');
  var abs = parseFloat(amountInput ? amountInput.value : 0);
  if (!Number.isFinite(abs) || abs <= 0) {
    showToast('请输入有效金额');
    return;
  }
  var dir = window.__cfDir || 'in';
  var cfAmount = dir === 'in' ? abs : -abs;
  var account = currentAccount;
  var accountData = data;
  var user = typeof username === 'string' ? username : '';
  var identity = typeof accountIdentity === 'string' ? accountIdentity : '';
  var scope = typeof captureSmartImportScope === 'function' ? captureSmartImportScope() : null;
  var key = cashFlowScopeKey();
  var isCurrent = function() {
    return currentAccount === account && data === accountData &&
      user === (typeof username === 'string' ? username : '') &&
      identity === (typeof accountIdentity === 'string' ? accountIdentity : '') &&
      (!scope || (typeof isSmartImportScopeCurrent === 'function' && isSmartImportScopeCurrent(scope)));
  };
  var note = noteInput ? noteInput.value.trim() : '';
  var pending = readPendingCashFlow(key);
  var retryingPending = !!pending;
  if (pending && (pending.amount !== cfAmount || pending.note !== note)) {
    showToast('上次提交结果待确认，请先核对流水；重试时保持原金额和备注');
    return;
  }
  if (!pending) {
    pending = { id: uid(), date: todayCN(), amount: cfAmount, note: note };
    savePendingCashFlow(key, pending);
  }
  cashFlowInFlight = true;
  var button = document.getElementById('cf-confirm');
  if (button) button.disabled = true;
  try {
    var result = await window.siteApi.requestRaw('/api/accounts/' + encodeURIComponent(account) + '/ledger/cash-flows?version=' + (dataVersion != null ? dataVersion : ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cashFlow: {
          id: pending.id,
          date: pending.date,
          amount: pending.amount,
          note: pending.note
        }
      }),
      timeoutMs: 0
    });
    if (!isCurrent()) return;
    if (!result.response) { showToast('提交结果待确认，请先核对流水；重试将使用原记录'); return; }
    var r = result.response;
    var j = await r.json().catch(function(){ return {}; });
    if (!isCurrent()) return;
    if (!r.ok) {
      if (!retryingPending && r.status >= 400 && r.status < 500) {
        clearPendingCashFlow(key);
        showToast(j.error || '记录失败');
      } else showToast('提交结果待确认，请先核对流水；重试将使用原记录');
      return;
    }
    if (j.ok !== true) { showToast('提交结果待确认，请先核对流水；重试将使用原记录'); return; }
    clearPendingCashFlow(key);
    try {
      if (!j.data) { showToast('流水已记录，请重新加载查看'); return; }
      refreshDataFromServer(j.data);
      closeCashFlowModal();
      renderAll();
      showToast((cfAmount > 0 ? '入金' : '出金') + ' ' + fmt(Math.abs(cfAmount)) + ' 已记录');
    } catch (e) { showToast('流水已记录，页面刷新失败，请重新加载'); }
  } catch(e) { if (isCurrent()) showToast('提交结果待确认，请先核对流水；重试将使用原记录'); }
  finally {
    cashFlowInFlight = false;
    var currentButton = document.getElementById('cf-confirm');
    if (currentButton) currentButton.disabled = false;
  }
}

// ===================== 基金净值法收益（已修正现金流） =====================

const chartMap = {};
let returnMode = '1y';
// 线上反馈 #131：收益走势对比增加「自定义区间」选项，手动选起止日期；
// 这是全站唯一的手动区间入口，盈亏概览的「可选期间盈亏」跟随这里的选择。
var returnsCustomRange = { start: '', end: '' };
let indexVisibility = {
  '沪深300': true,
  '上证指数': true,
  '中证全指': true,
  '恒生指数': true
};

/**
 * 记录净值（修正版）
 *
 * 原 bug：一直使用 data.navHistory[0].totalAsset 作为基准，
 * 当用户中途入金/出金时，NAV 会被错误地拉高或拉低。
 *
 * 修正：
 * - 新增 data.cashFlows 数组记录入金（正数）和出金（负数）
 * - 公式：adjustedNav = lastNav.nav * (currentTotal / (lastTotalAsset + periodCashFlow))
 *   其中 periodCashFlow 是「上次净值记录日之后、到今天为止」的累计净现金流
 *   （含今天、不含上次净值日，避免漏算未开 App 那几天的出入金，也不重复计入已结算日）
 * - 现金流的金额同时累加到 data.cash 上，确保总资产正确
 */
function _isFiniteNumber(value) {
  return typeof value === 'number' && isFinite(value);
}

// 12.3 C 精简回执应用：只把服务端确认的当日净值行合并进现有历史，并按日期重排（拒绝对 null/非正净值做 Number 转换）。
function applyNavReceiptRow(dataObj, row) {
  if (!dataObj || !row || !row.date || !hasPositiveFiniteNav(row.nav)) return false;
  var day = String(row.date).slice(0, 10);
  var hist = (Array.isArray(dataObj.navHistory) ? dataObj.navHistory : []).filter(function (n) {
    return String(n && n.date || '').slice(0, 10) !== day;
  });
  hist.push({
    date: day,
    nav: Number(row.nav),
    totalAsset: row.totalAsset != null ? Number(row.totalAsset) : null,
    invested: row.invested != null ? Number(row.invested) : null,
    hkRate: row.hkRate != null ? Number(row.hkRate) : null,
    snapshotSource: row.snapshotSource || undefined,
    snapshot_at: row.snapshot_at || undefined,
    isLocked: row.isLocked === true || row.isLocked === 't'
  });
  hist.sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
  dataObj.navHistory = hist;
  return true;
}

function hasPositiveFiniteNav(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  if (typeof value === 'string' && !/^\s*\d+(?:\.\d+)?\s*$/.test(value)) return false;
  var n = Number(value);
  return Number.isFinite(n) && n > 0;
}

function collectNavReceiptTokens(obj) {
  var tokens = [];
  var invalid = false;
  if (!obj || typeof obj !== 'object') return { tokens: tokens, invalid: false };
  if (obj.receiptToken !== undefined && obj.receiptToken !== null) {
    if (typeof obj.receiptToken !== 'string') {
      invalid = true;
    } else if (obj.receiptToken !== '') {
      tokens.push(obj.receiptToken);
    }
  }
  var d = obj.diagnostics;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { d = null; }
  }
  if (d && typeof d === 'object' && d.receiptToken !== undefined && d.receiptToken !== null) {
    if (typeof d.receiptToken !== 'string') {
      invalid = true;
    } else if (d.receiptToken !== '') {
      tokens.push(d.receiptToken);
    }
  }
  return { tokens: tokens, invalid: invalid };
}

function allNavReceiptTokensMatch(objs, expectedOpToken, requireAtLeastOne) {
  var all = [];
  for (var i = 0; i < objs.length; i++) {
    var collected = collectNavReceiptTokens(objs[i]);
    if (collected.invalid) return false;
    for (var j = 0; j < collected.tokens.length; j++) all.push(collected.tokens[j]);
  }
  if (all.length === 0) return !requireAtLeastOne;
  for (var k = 0; k < all.length; k++) {
    if (all[k] !== expectedOpToken) return false;
  }
  return true;
}

function hasOlderVersionIn(versionObjs) {
  var cur = currentPageDataVersions();
  if (typeof dataVersion === 'number' && (cur.version == null || dataVersion > cur.version)) cur.version = dataVersion;
  if (typeof dataNavVersion === 'number' && (cur.navVersion == null || dataNavVersion > cur.navVersion)) cur.navVersion = dataNavVersion;
  for (var i = 0; i < versionObjs.length; i++) {
    var v = versionObjs[i];
    if (!v || typeof v !== 'object') continue;
    if ((typeof v.version === 'number' && cur.version != null && v.version < cur.version)
      || (typeof v.navVersion === 'number' && cur.navVersion != null && v.navVersion < cur.navVersion)) {
      return true;
    }
  }
  return false;
}

// 2026-12-29 F-07 第五轮/第六轮/第七轮不变量：统一严格校验服务端确认回执（外层 ok、状态、目标日、
// 全部明确提供的操作标识一致性与归属、严格数值类型正有限净值），覆盖普通保存、保护跳过（skipped_protected）、
// 断网核对（present）与旧版完整响应；无法证明可信时零页面改动且禁止计 ok。
function validateNavReceiptConfirmation(rc, expectedDate, expectedOpToken, allowedStatuses, envelopeOk, envelope) {
  if (envelopeOk === false) return { ok: false, outcome: 'error', reason: 'envelope_not_ok' };
  if (!rc || typeof rc !== 'object') return { ok: false, outcome: 'error', reason: 'missing_receipt' };
  if (rc.date != null && String(rc.date).slice(0, 10) !== expectedDate) {
    return { ok: false, outcome: 'rejected', reason: 'receipt_date_mismatch' };
  }
  var status = String(rc.status || '');
  if (status === 'skipped_protected') {
    if (rc.row !== undefined && rc.row !== null && typeof rc.row !== 'object') {
      return { ok: false, outcome: 'error', reason: 'protected_invalid_row' };
    }
    if (rc.row && typeof rc.row === 'object') {
      var protDate = String(rc.row.date || '').slice(0, 10);
      if (protDate !== expectedDate) return { ok: false, outcome: 'rejected', reason: 'protected_date_mismatch' };
      if (!hasPositiveFiniteNav(rc.row.nav)) return { ok: false, outcome: 'error', reason: 'protected_invalid_nav' };
    }
    if (!allNavReceiptTokensMatch([envelope, rc, rc.row], expectedOpToken, false)) {
      return { ok: false, outcome: 'rejected', reason: 'token_mismatch' };
    }
    return { ok: false, outcome: 'rejected', protected: true, reason: 'skipped_protected' };
  }
  if (allowedStatuses.indexOf(status) < 0) {
    return { ok: false, outcome: 'error', reason: 'invalid_status' };
  }
  var row = rc.row;
  if (!row || typeof row !== 'object') {
    return { ok: false, outcome: 'error', reason: 'missing_row' };
  }
  var rowDate = String(row.date || '').slice(0, 10);
  if (rowDate !== expectedDate) {
    return { ok: false, outcome: 'rejected', reason: 'date_mismatch' };
  }
  if (!allNavReceiptTokensMatch([envelope, rc, row], expectedOpToken, true)) {
    return { ok: false, outcome: 'rejected', reason: 'token_mismatch' };
  }
  if (!hasPositiveFiniteNav(row.nav)) {
    return { ok: false, outcome: 'error', reason: 'invalid_nav' };
  }
  return { ok: true, outcome: 'ok', row: row };
}

function validateLegacyNavDataPayload(payload, expectedDate, expectedOpToken, envelopeOk, envelope) {
  if (envelopeOk === false) return { ok: false, outcome: 'error', reason: 'envelope_not_ok' };
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.navHistory)) {
    return { ok: false, outcome: 'error', reason: 'invalid_data_history' };
  }
  var todayRows = payload.navHistory.filter(function (r) {
    return r && String(r.date || '').slice(0, 10) === expectedDate;
  });
  if (!todayRows.length || todayRows.some(function (r) { return !hasPositiveFiniteNav(r.nav); })) {
    return { ok: false, outcome: 'error', reason: 'missing_today_nav' };
  }
  if (!allNavReceiptTokensMatch([envelope, payload].concat(todayRows), expectedOpToken, false)) {
    return { ok: false, outcome: 'rejected', reason: 'token_mismatch' };
  }
  return { ok: true, outcome: 'ok' };
}

// 第八轮：回执与当前页面状态的先后判断。
// olderVersion=页面已有更新的保存版本（回执完全过时，禁止回写）；stateStale=同版本下保存期间已有更新的读取落到页面
// （保存行是已确认历史事实，当前估值与派生业绩以较新读取为准，不能回退）。
function currentPageDataVersions() {
  var version = null;
  var navVersion = null;
  if (typeof data !== 'undefined' && data && typeof data === 'object') {
    if (typeof data.version === 'number') version = data.version;
    if (typeof data.navVersion === 'number') navVersion = data.navVersion;
  }
  if (version == null && typeof dataVersion === 'number') version = dataVersion;
  if (navVersion == null && typeof dataNavVersion === 'number') navVersion = dataNavVersion;
  return { version: version, navVersion: navVersion };
}

function navReceiptStaleness(versions, startStateSeq) {
  var hasVersions = !!(versions && typeof versions === 'object');
  if (hasVersions) {
    var cur = currentPageDataVersions();
    if ((typeof versions.version === 'number' && cur.version != null && versions.version < cur.version)
      || (typeof versions.navVersion === 'number' && cur.navVersion != null && versions.navVersion < cur.navVersion)) {
      return { stale: true, olderVersion: true };
    }
  }
  var stateChanged = typeof dataStateSeq === 'number' && typeof startStateSeq === 'number'
    && dataStateSeq !== startStateSeq;
  if (!stateChanged) return { stale: false, olderVersion: false };
  // 第九轮：代次变化不一定代表页面更“新”。若保存期间完成的读取发生在写入之前，页面版本仍落后于回执（或
  // 同总版本但净值版本更低），回执才是更新结果，必须正常采纳其净值/资产/业绩，不能判成过期回执。
  if (hasVersions) {
    var curVer = currentPageDataVersions();
    var newerByVersion = typeof versions.version === 'number' && curVer.version != null && curVer.version < versions.version;
    var sameVersionOrUnknown = !(typeof versions.version === 'number' && curVer.version != null) || curVer.version === versions.version;
    var newerByNav = typeof versions.navVersion === 'number' && curVer.navVersion != null && curVer.navVersion < versions.navVersion;
    if (newerByVersion || (sameVersionOrUnknown && newerByNav)) return { stale: false, olderVersion: false };
  }
  return { stale: true, olderVersion: false };
}

// 第九轮：区分“已取得新汇率”“已取得对应新估值”“已取得对应新业绩”。
// 只有真正由服务端读取落页的估值/业绩基准时间（loadData/持仓/摘要/刷新响应写入的 _*BasisFetchedAt）
// 晚于保存快照时间，才说明页面拥有比保存时更新的估值或业绩；仅汇率接口刷新了 hkRateFetchedAt 而配套读取失败，
// 不得据此忽略有效保存回执中的历史净值与业绩。
function receiptBasisFreshness(row) {
  if (!data || !row) return { comparable: false, valuationNewer: false, performanceNewer: false };
  var snapshotAt = Date.parse(row.snapshot_at || '');
  if (!Number.isFinite(snapshotAt)) return { comparable: false, valuationNewer: false, performanceNewer: false };
  var valAt = Date.parse(data._valuationBasisFetchedAt || '');
  var perfAt = Date.parse(data._performanceBasisFetchedAt || '');
  return {
    comparable: true,
    valuationNewer: Number.isFinite(valAt) && valAt > snapshotAt,
    performanceNewer: Number.isFinite(perfAt) && perfAt > snapshotAt
  };
}

// 精简回执只包含当天净值行；按本次操作应有的版本增量判断是否混入其他窗口的历史净值修改：
// 正常保存应增 1，受保护跳过不写入应增 0；增量不符说明历史净值被并发补录/改写，必须标记下一次刷新补读。
function markNavHistoryStaleIfVersionJump(previousNavVersion, nextNavVersion, expectedDelta) {
  if (!data || data._fullDataLoaded !== true) return;
  var next = Number(nextNavVersion);
  if (!Number.isFinite(next)) return;
  var prev = Number(previousNavVersion);
  if (!Number.isFinite(prev)) prev = 0;
  var expected = (typeof expectedDelta === 'number' && Number.isFinite(expectedDelta)) ? expectedDelta : 1;
  if (next !== prev + expected) data._navHistoryNeedsReload = true;
}

// 断网核对回执只带当天净值行，没有服务端业绩历史；无法立即重读完整账户时，至少把已确认的当天行补进业绩历史，
// 保证收益区能显示本次记录（标记待同步，下一次刷新会完整补读）。
// 第八轮：当天已有业绩行时不能因“已存在”直接返回；旧行可能来自更早的估值/汇率，必须用本次确认的字段覆盖，
// 并把依赖服务端重算的字段（日涨跌/基准明细）标为待同步，避免收益区继续显示过期净值。
function syncPerformanceHistoryFromReceipt(row) {
  if (!data || !row || !row.date) return;
  var day = String(row.date).slice(0, 10);
  if (!Array.isArray(data.performanceHistory)) {
    if (Array.isArray(data.navHistory) && data.navHistory.length > 1) {
      data._navHistoryNeedsReload = true;
      data._performanceHistoryStale = true;
      return;
    }
    data.performanceHistory = [];
  }
  var confirmed = {
    date: day,
    nav: row.nav != null ? Number(row.nav) : null,
    totalAsset: row.totalAsset != null ? Number(row.totalAsset) : null,
    invested: row.invested != null ? Number(row.invested) : null,
    hkRate: row.hkRate != null ? Number(row.hkRate) : null,
    dayChange: null,
    basis: null,
    basisStatus: 'nav_saved_refresh_pending',
    recordedNav: row.nav != null ? Number(row.nav) : null,
    recordedTotalAsset: row.totalAsset != null ? Number(row.totalAsset) : null,
    snapshotSource: row.snapshotSource || undefined,
    snapshot_at: row.snapshot_at || undefined
  };
  var index = -1;
  for (var i = 0; i < data.performanceHistory.length; i++) {
    var item = data.performanceHistory[i];
    if (String(item && item.date || '').slice(0, 10) === day) { index = i; break; }
  }
  if (index >= 0) data.performanceHistory[index] = Object.assign({}, data.performanceHistory[index], confirmed);
  else data.performanceHistory.push(confirmed);
  data.performanceHistory.sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
  data._performanceHistoryStale = true;
}

// 净值保存回执应用后重新绘制总资产等视图，保证页面卡片与服务端确认结果一致（保存可能基于更新的汇率/估值完成）。
// renderAll 内部已经包含 renderStats / renderReturnsChart，存在它时只调用一次，避免重复计算收益曲线。
function rerenderAfterNavReceipt() {
  try {
    if (typeof renderAll === 'function') { renderAll(); return; }
    if (typeof renderStats === 'function') renderStats();
    if (typeof renderReturnsChart === 'function') renderReturnsChart();
  } catch (_) {}
}

function navReceiptTokenOf(row) {
  var d = row && row.diagnostics;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (_) { d = null; } }
  if (d && typeof d === 'object' && typeof d.receiptToken === 'string' && d.receiptToken) return d.receiptToken;
  return row && typeof row.receiptToken === 'string' ? row.receiptToken : '';
}

// 2026-12-28 Item 01：单日净值提交按「身份+账户+日期」进程内单飞防重，重复点击合并为一次写请求
var _navRecordInFlight = new Map();

async function recordNav(retried, receiptToken, perfState) {
  const account = currentAccount;
  const user = typeof username === 'string' ? username : '';
  const identity = typeof accountIdentity === 'string' ? accountIdentity : '';
  const today = todayCN();
  const inflightKey = [user, identity, account, today].join('|');
  if (!retried && _navRecordInFlight.has(inflightKey)) {
    return _navRecordInFlight.get(inflightKey);
  }
  const sharedPerf = perfState || {
    start: (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(),
    reported: false,
  };
  const runPromise = _recordNavInner(retried, receiptToken, account, user, identity, today, sharedPerf);
  if (!retried) {
    _navRecordInFlight.set(inflightKey, runPromise);
    runPromise.finally(function () {
      if (_navRecordInFlight.get(inflightKey) === runPromise) _navRecordInFlight.delete(inflightKey);
    });
  }
  return runPromise;
}

async function _recordNavInner(retried, receiptToken, account, user, identity, today, perfState) {
  // F-11：每次保存生成一个操作标识并随请求提交；断网核对必须确认回执里保存的就是本次操作，不能只看“今天有记录”。
  var opToken = receiptToken || ((window.crypto && typeof window.crypto.randomUUID === 'function')
    ? window.crypto.randomUUID()
    : ('nav-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10)));
  const scope = typeof captureSmartImportScope === 'function' ? captureSmartImportScope() : null;
  // 同一轮刷新里汇率迟到补读/完整补读会按同账户整对象替换 data；保存请求只绑定账户与登录身份，
  // 不能因同账户数据对象已被刷新替换就丢弃回执/重试/失败提示。
  const isCurrent = () => currentAccount === account &&
    user === (typeof username === 'string' ? username : '') &&
    identity === (typeof accountIdentity === 'string' ? accountIdentity : '') &&
    (!scope || (typeof isSmartImportScopeCurrent === 'function' && isSmartImportScopeCurrent(scope)));
  // 第八轮：记录发起保存时的页面数据代次；保存期间若已有更新的账户/持仓/行情读取落到页面，回执不得回退当前估值。
  var startStateSeq = (typeof dataStateSeq === 'number') ? dataStateSeq : null;
  var sharedPerf = perfState || {
    start: (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(),
    reported: false,
  };
  var navSaveStart = sharedPerf.start;
  function emitNavSavePerf(respAt, outcome) {
    if (sharedPerf.reported) return;
    sharedPerf.reported = true;
    if (typeof window === 'undefined' || !window.SiteTelemetry || typeof window.SiteTelemetry.trackPerf !== 'function') return;
    var doneAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var resolvedOutcome = outcome || 'ok';
    var timings = resolvedOutcome === 'ok'
      ? {
        request_to_response: Math.max(0, (respAt || doneAt) - navSaveStart),
        render_to_confirm: Math.max(0, doneAt - (respAt || navSaveStart)),
        intent_to_confirmed: Math.max(0, doneAt - navSaveStart),
      }
      : {
        request_to_response: Math.max(0, (respAt || doneAt) - navSaveStart),
      };
    window.SiteTelemetry.trackPerf('nav_save', timings, {
      page_key: 'holdings.nav',
      module: 'holdings',
      entry: 'save',
      outcome: resolvedOutcome,
    });
  }
  const perfNowTs = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  // 自动净值只提交意图，由服务端在账户锁内按首页资产基准计算；浏览器不写自算NAV。
  try {
    const result = await window.siteApi.requestRaw('/api/nav/' + today + '?version=' + (dataVersion != null ? dataVersion : ''), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account,
        calculationMode: 'system',
        receipt: 'compact',
        receiptDelta: true,
        receiptCapabilities: { delta: true },
        receiptToken: opToken,
      }),
      timeoutMs: 0
    });
    if (!isCurrent()) {
      emitNavSavePerf(perfNowTs(), 'aborted');
      return;
    }
    if (!result.response) {
      // 网络断开禁止重放写请求：先查服务端版本与当日记录，确认已写入才更新本地，否则如实提示待核对。
      if (typeof window.siteApi.requestRaw === 'function') {
        try {
          const checkRaw = await window.siteApi.requestRaw('/api/accounts/' + encodeURIComponent(account) + '/nav/' + today, { timeoutMs: 8000 });
          const checkRes = checkRaw && checkRaw.response;
          const checkJson = checkRes && checkRes.ok ? await checkRes.json().catch(function () { return {}; }) : {};
          if (!isCurrent()) {
            emitNavSavePerf(perfNowTs(), 'aborted');
            return;
          }
          const rec = checkJson && checkJson.receipt;
          if (rec) {
            // 统一验证：外层 ok 不得为 false、必须为 status='present'、目标日为今天、操作标识匹配且净值为严格正有限数值
            var offlineCheck = validateNavReceiptConfirmation(rec, today, opToken, ['present'], checkJson ? checkJson.ok : undefined, checkJson);
            if (offlineCheck.ok) {
              var offlineStale = navReceiptStaleness(rec.versions || rec, startStateSeq);
              if (!offlineStale.olderVersion && !hasOlderVersionIn([rec, rec.versions, checkJson && checkJson.versions])) {
                var prevOfflineNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : 0;
                syncDataVersions(rec.versions || rec, { syncData: true, scope: 'nav' });
                applyNavReceiptRow(data, rec.row);
                if (rec.versions) markNavHistoryStaleIfVersionJump(prevOfflineNavVersion, rec.versions.navVersion, 1);
                // 保存期间页面已有更新的估值/业绩读取时，对应部分不能被保存时历史快照回退；未取得新业绩时仍采纳回执/补行。
                var offlineBasis = receiptBasisFreshness(rec.row);
                var protectOfflineValuation = offlineStale.stale || offlineBasis.valuationNewer;
                var protectOfflinePerformance = offlineBasis.performanceNewer || (!offlineBasis.comparable && offlineStale.stale);
                if (!protectOfflineValuation && data.totalAssetComplete !== false && rec.row.totalAsset != null) {
                  data.totalAsset = Number(rec.row.totalAsset);
                  if (typeof TOTAL_ASSET !== 'undefined') TOTAL_ASSET = data.totalAsset;
                }
                if ((protectOfflineValuation || protectOfflinePerformance) && data) {
                  data._navHistoryNeedsReload = true;
                  data._performanceHistoryStale = true;
                }
                // 断网核对回执只含当天净值行；收益区依赖服务端业绩历史，确认保存后按需重读一次完整账户，
                // 保证净值历史、业绩历史与总资产同时完整。重读失败则保留回执补行并标记下次刷新补读。
                // 但若核对期间页面已有更新的估值/业绩读取（过期核对回执），不得用保存时历史行覆盖当前收益区净值。
                var reloadedCanonical = false;
                if (typeof loadData === 'function') {
                  try {
                    await loadData(account, { strict: true });
                    if (!isCurrent()) {
                      emitNavSavePerf(perfNowTs(), 'aborted');
                      return;
                    }
                    reloadedCanonical = true;
                  } catch (offlineReloadError) {
                    if (!isCurrent()) {
                      emitNavSavePerf(perfNowTs(), 'aborted');
                      return;
                    }
                    if (data) {
                      data._navHistoryNeedsReload = true;
                      data._performanceHistoryStale = true;
                      if (data.navAttribution) data.navAttribution = { complete: false, reason: 'nav_saved_refresh_pending' };
                    }
                  }
                } else if (data) {
                  data._navHistoryNeedsReload = true;
                  data._performanceHistoryStale = true;
                }
                if (!reloadedCanonical && !protectOfflinePerformance) syncPerformanceHistoryFromReceipt(rec.row);
                rerenderAfterNavReceipt();
                emitNavSavePerf(perfNowTs(), 'ok');
                showToast('网络中断，已核对本次今日净值已保存');
              } else {
                emitNavSavePerf(perfNowTs(), 'stale');
                showToast('网络中断，页面已有更新数据，本次核对未覆盖当前显示');
              }
            } else {
              emitNavSavePerf(perfNowTs(), offlineCheck.outcome);
              showToast('网络中断，无法确认本次保存结果，请稍后刷新核对（当前显示不变）');
            }
            return;
          }
        } catch (eCheck) {}
      }
      if (isCurrent()) {
        emitNavSavePerf(perfNowTs(), 'error');
        showToast(result.error || '网络异常，结果待确认');
      } else {
        emitNavSavePerf(perfNowTs(), 'aborted');
      }
      return;
    }
    const response = result.response;
    let jsonParseError = false;
    const _j2 = await response.json().catch(function () { jsonParseError = true; return {}; });
    if (!isCurrent()) {
      emitNavSavePerf(perfNowTs(), 'aborted');
      return;
    }
    if (!response.ok) {
      const msg = _j2.error || '净值基准不完整，未保存';
      const code = String(_j2.code || '');
      // 基准不完整：展示缺口，不重试（行情补齐后再刷新即可）。
      if (code === 'NAV_BASIS_INCOMPLETE' || msg.indexOf('基准不完整') >= 0 || code === 'NAV_PROTECTED_LOCKED') {
        emitNavSavePerf(perfNowTs(), 'rejected');
        showToast(msg.indexOf('基准不完整') >= 0
          ? '今日净值未自动记录：' + msg + '（补齐初始净值或等持仓取得行情后，再点「刷新行情」即可补记）'
          : msg);
        return;
      }
      // 仅版本冲突同步版本并最多重试一次；并发冲突不盲目重放。
      if (response.status === 409 && (code === 'VERSION_CONFLICT' || msg.indexOf('其他窗口') >= 0)) {
        try {
          const rr = await window.siteApi.requestRaw('/api/data/' + encodeURIComponent(account) + '?scope=summary');
          const jj = rr && rr.response ? await rr.response.json().catch(function () { return {}; }) : {};
          if (!isCurrent()) {
            emitNavSavePerf(perfNowTs(), 'aborted');
            return;
          }
          // F-10（第四轮）：只同步总版本供本次净值重试使用；持仓/交易/现金流/净值数据集版本必须与页面已加载数据一致，
          // 若其他窗口改了交易或现金流，保留旧的数据集版本，下一次精简读取会检测到不一致并补读完整数据。
          if (jj && typeof jj.version === 'number') syncDataVersions({ version: jj.version });
        } catch (e2) {}
        if (!isCurrent()) {
          emitNavSavePerf(perfNowTs(), 'aborted');
          return;
        }
        if (!retried) return recordNav(true, opToken, sharedPerf);
      }
      emitNavSavePerf(
        perfNowTs(),
        response.status === 408 || response.status === 504 ? 'timeout' : (response.status === 401 || response.status === 403 || response.status === 409 ? 'rejected' : 'error')
      );
      showToast(msg);
      return;
    }
    if (jsonParseError || !_j2 || (!_j2.receipt && !_j2.data)) {
      // HTTP 200 但响应体损坏或缺少 receipt/data：按失败计入分母，绝不遗漏或误计成功
      emitNavSavePerf(perfNowTs(), 'error');
      showToast('保存响应异常，结果待确认，请刷新核对');
      return;
    }
    if (_j2.receipt) {
      const rc = _j2.receipt;
      // 2026-12-29 F-07 第五轮/第六轮：先统一验证外层 ok/状态/日期/操作归属/严格正有限净值，再修改任何页面状态或计为成功
      var normalCheck = validateNavReceiptConfirmation(rc, today, opToken, ['saved'], _j2.ok, _j2);
      if (!normalCheck.ok && !normalCheck.protected) {
        emitNavSavePerf(perfNowTs(), normalCheck.outcome);
        showToast(normalCheck.reason === 'token_mismatch'
          ? '保存结果待核对：回执不属于本次操作，请刷新核对（当前页面数据未改动）'
          : '保存结果待核对：回执结构、状态或净值无效，请刷新核对（当前页面数据未改动）');
        return;
      }
      // 第八轮：先判断本回执相对当前页面状态是否已过时，避免迟到的已提交回执把版本/金额/业绩改回旧值。
      var receiptStale = navReceiptStaleness(rc.versions || rc, startStateSeq);
      if (receiptStale.olderVersion || hasOlderVersionIn([rc, rc.versions, _j2.versions])) {
        emitNavSavePerf((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(), 'stale');
        return;
      }
      if (receiptStale.stale) {
        // 若保存期间刚落页的读取本身就是同版本的完整账户读取，且已带权威业绩历史，则当前页面数据已是更新结果，
        // 只需保留已保存历史行，不再重复整读一次完整账户（避免一次刷新两次完整读取）。
        var canonicalFullReadFresh = typeof lastFullReadStateSeq === 'number' && typeof dataStateSeq === 'number'
          && lastFullReadStateSeq === dataStateSeq && data && data._performanceHistoryStale !== true
          && Array.isArray(data.performanceHistory)
          && (!rc.versions || typeof rc.versions.version !== 'number' || (typeof data.version === 'number' && data.version === rc.versions.version))
          && (!rc.versions || typeof rc.versions.navVersion !== 'number' || (typeof data.navVersion === 'number' && data.navVersion === rc.versions.navVersion));
        if (canonicalFullReadFresh) {
          if (rc.versions) syncDataVersions(rc.versions, { syncData: true, scope: 'nav' });
          if (rc.row) applyNavReceiptRow(data, rc.row);
          if (rc.status === 'skipped_protected') showToast('券商导入快照已锁定，今日净值未被覆盖');
          rerenderAfterNavReceipt();
          emitNavSavePerf((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(), 'stale');
          return;
        }
        var prevStateNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : 0;
        if (rc.versions) {
          syncDataVersions(rc.versions, { syncData: true, scope: 'nav' });
          var stateExpectedDelta = rc.status === 'saved' ? 1 : (rc.status === 'skipped_protected' ? 0 : null);
          if (stateExpectedDelta != null) markNavHistoryStaleIfVersionJump(prevStateNavVersion, rc.versions.navVersion, stateExpectedDelta);
        }
        // 当日保存行是已确认的历史快照；当前总资产估值以保存期间已落到页面的更新读取为准，
        // 只有页面业绩本身已由更新的完整读取刷新时才保留，否则采纳回执携带的业绩（随后仍补读权威结果）。
        if (rc.row) applyNavReceiptRow(data, rc.row);
        if (rc.status === 'skipped_protected') showToast('券商导入快照已锁定，今日净值未被覆盖');
        var stateBasis = receiptBasisFreshness(rc.row);
        var protectStatePerformance = stateBasis.performanceNewer || (!stateBasis.comparable && receiptStale.stale);
        if (!protectStatePerformance) {
          if (Array.isArray(rc.performanceHistory)) data.performanceHistory = rc.performanceHistory;
          if (rc.navReturnTotals && typeof rc.navReturnTotals === 'object') data.navReturnTotals = rc.navReturnTotals;
        }
        if (data) {
          data._navHistoryNeedsReload = true;
          data._performanceHistoryStale = true;
          if (data.navAttribution) data.navAttribution = { complete: false, reason: 'nav_saved_refresh_pending' };
        }
        // 需要时重读权威业绩与最新详情，保证收益区与当前估值一致；失败则保留标记由下次刷新补读。
        if (typeof loadData === 'function') {
          try {
            await loadData(account, { strict: true });
            if (!isCurrent()) { emitNavSavePerf(perfNowTs(), 'aborted'); return; }
          } catch (staleReloadError) {
            if (!isCurrent()) { emitNavSavePerf(perfNowTs(), 'aborted'); return; }
          }
        }
        rerenderAfterNavReceipt();
        emitNavSavePerf(perfNowTs(), 'stale');
        return;
      }
      // 回执版本虽新，但页面已有由服务端读取落页且晚于保存快照的估值/业绩：
      // 对应较新部分保留页面结果；页面尚未取得新业绩时仍采纳回执携带的业绩，随后补读权威数据对齐。
      // 受保护跳过（skipped_protected）没有写入任何新快照，不走本保护分支，避免每次刷新重复完整读取。
      var normalBasis = receiptBasisFreshness(rc.row);
      var protectNormalValuation = rc.status !== 'skipped_protected' && normalBasis.valuationNewer;
      var protectNormalPerformance = rc.status !== 'skipped_protected' && normalBasis.performanceNewer;
      if (protectNormalValuation || protectNormalPerformance) {
        var prevNewerPageNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : 0;
        if (rc.versions) {
          syncDataVersions(rc.versions, { syncData: true, scope: 'nav' });
          var newerPageExpectedDelta = rc.status === 'saved' ? 1 : (rc.status === 'skipped_protected' ? 0 : null);
          if (newerPageExpectedDelta != null) markNavHistoryStaleIfVersionJump(prevNewerPageNavVersion, rc.versions.navVersion, newerPageExpectedDelta);
        }
        if (rc.row) applyNavReceiptRow(data, rc.row);
        if (!protectNormalValuation) {
          if (rc.valuationComplete != null && data.valuation && typeof data.valuation === 'object') {
            data.valuation = Object.assign({}, data.valuation, { complete: rc.valuationComplete !== false });
          }
          if (rc.totalAssetComplete != null) data.totalAssetComplete = rc.totalAssetComplete !== false;
          if (rc.totalAssetComplete !== false && rc.row && rc.row.totalAsset != null) {
            data.totalAsset = Number(rc.row.totalAsset);
            if (data.navAttribution) data.navAttribution = { complete: false, reason: 'nav_saved_refresh_pending' };
          }
        }
        if (!protectNormalPerformance) {
          if (Array.isArray(rc.performanceHistory)) data.performanceHistory = rc.performanceHistory;
          if (rc.navReturnTotals && typeof rc.navReturnTotals === 'object') data.navReturnTotals = rc.navReturnTotals;
        }
        if (data) {
          if (protectNormalValuation) data._navHistoryNeedsReload = true;
          data._performanceHistoryStale = true;
          if (data.navAttribution && protectNormalValuation) data.navAttribution = { complete: false, reason: 'nav_saved_refresh_pending' };
        }
        if (typeof TOTAL_ASSET !== 'undefined') {
          var _newerSyncTotal = data.totalAsset != null ? Number(data.totalAsset)
            : (data.totalAssetPartial != null ? Number(data.totalAssetPartial) : null);
          if (_isFiniteNumber(_newerSyncTotal)) TOTAL_ASSET = _newerSyncTotal;
        }
        if (typeof loadData === 'function') {
          try {
            await loadData(account, { strict: true });
            if (!isCurrent()) { emitNavSavePerf(perfNowTs(), 'aborted'); return; }
          } catch (newerPageReloadError) {
            if (!isCurrent()) { emitNavSavePerf(perfNowTs(), 'aborted'); return; }
          }
        }
        rerenderAfterNavReceipt();
        emitNavSavePerf(perfNowTs(), 'stale');
        return;
      }
      var prevCompactNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : 0;
      if (rc.versions) syncDataVersions(rc.versions, { syncData: true, scope: 'nav' });
      if (rc.versions) {
        // 正常保存版本应增 1；受保护跳过不写入应增 0；不符即说明其他窗口改了历史净值，需补读。
        var expectedNavDelta = rc.status === 'saved' ? 1 : (rc.status === 'skipped_protected' ? 0 : null);
        if (expectedNavDelta != null) {
          markNavHistoryStaleIfVersionJump(prevCompactNavVersion, rc.versions.navVersion, expectedNavDelta);
        }
      }
      if (Array.isArray(rc.performanceHistory)) data.performanceHistory = rc.performanceHistory;
      if (rc.navReturnTotals && typeof rc.navReturnTotals === 'object') data.navReturnTotals = rc.navReturnTotals;
      if (rc.row) applyNavReceiptRow(data, rc.row);
      if (rc.valuationComplete != null && data.valuation && typeof data.valuation === 'object') {
        data.valuation = Object.assign({}, data.valuation, { complete: rc.valuationComplete !== false });
      }
      if (rc.totalAssetComplete != null) data.totalAssetComplete = rc.totalAssetComplete !== false;
      if (rc.status === 'skipped_protected') {
        showToast('券商导入快照已锁定，今日净值未被覆盖');
      } else if (rc.totalAssetComplete !== false && rc.row && rc.row.totalAsset != null) {
        data.totalAsset = Number(rc.row.totalAsset);
        if (rc.navAttribution && typeof rc.navAttribution === 'object') {
          // #327：精简回执携带同事务计算的归因，直接更新，无需用户刷新页面。
          data.navAttribution = rc.navAttribution;
        } else {
          // 旧回执未带归因（含保存前 data.navAttribution 为空）时标记更新中，并补发一次受控只读归因请求（真实端点 /api/nav/attribution/:name）。
          data.navAttribution = { complete: false, reason: 'nav_saved_refresh_pending' };
          refreshNavAttributionAfterReceipt(account, isCurrent);
        }
      }
      if (typeof TOTAL_ASSET !== 'undefined') {
        var _syncReceipt = data.totalAsset != null ? Number(data.totalAsset)
          : (data.totalAssetPartial != null ? Number(data.totalAssetPartial) : null);
        if (_isFiniteNumber(_syncReceipt)) TOTAL_ASSET = _syncReceipt;
      }
      // 净值保存完成后的确认结果（含服务端按最新汇率计算的资产）必须立即反映到页面卡片。
      if (rc.status !== 'skipped_protected') {
        rerenderAfterNavReceipt();
        emitNavSavePerf((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(), 'ok');
      } else {
        emitNavSavePerf((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(), 'rejected');
      }
      return;
    }
    if (_j2.data) {
      var legacyCheck = validateLegacyNavDataPayload(_j2.data, today, opToken, _j2.ok, _j2);
      if (!legacyCheck.ok) {
        emitNavSavePerf(perfNowTs(), legacyCheck.outcome);
        showToast('保存结果待核对：响应缺少有效的当日净值历史或操作归属不符，请刷新核对（当前页面数据未改动）');
        return;
      }
      // 2026-12-29 F-07 第七轮：兼容完整响应在修改任何版本/历史/资产/业绩前必须先做版本与读取代次时序校验。
      var legacyStale = navReceiptStaleness(_j2.data.versions || _j2.data, startStateSeq);
      if (legacyStale.olderVersion || legacyStale.stale || hasOlderVersionIn([_j2.data, _j2.data.versions, _j2.versions])) {
        emitNavSavePerf(perfNowTs(), 'stale');
        return;
      }
      syncDataVersions(_j2.data, { syncData: true });
      data.navHistory = _j2.data.navHistory;
      if (Array.isArray(_j2.data.performanceHistory)) data.performanceHistory = _j2.data.performanceHistory;
      if (_j2.data.navReturnTotals && typeof _j2.data.navReturnTotals === 'object' && !Array.isArray(_j2.data.navReturnTotals)) {
        data.navReturnTotals = _j2.data.navReturnTotals;
      }
      // 只同步服务端确认的资产/现金标量，保留刚刷新的逐笔持仓报价。
      ['cash', 'hkRate', 'totalAsset', 'authoritativeTotalAsset', 'authoritativePositionValue', 'authoritativeCash',
        'authoritativeInvested', 'cashConfirmed', 'cashEstimatedDelta', 'cashIncludesEstimates', 'cashDataIncomplete',
        'cashIncomeState', 'cashIncomePolicy', 'valuation', 'totalAssetComplete', 'totalAssetPartial'].forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(_j2.data, key)) data[key] = _j2.data[key];
      });
      if (typeof TOTAL_ASSET !== 'undefined') {
        // 完整优先，其次部分金额（不完整时服务端把 totalAsset 置空）。
        var _syncTotal = _j2.data.totalAsset != null ? Number(_j2.data.totalAsset)
          : (_j2.data.totalAssetPartial != null ? Number(_j2.data.totalAssetPartial) : null);
        if (_isFiniteNumber(_syncTotal)) TOTAL_ASSET = _syncTotal;
      }
      if (_j2.data.navAttribution) data.navAttribution = _j2.data.navAttribution;
      if (_j2.data.totalAssetSource) data.totalAssetSource = _j2.data.totalAssetSource;
      rerenderAfterNavReceipt();
      emitNavSavePerf((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    }
  } catch (error) {
    var navErrMsg = String((error && error.message) || '').toLowerCase();
    var navErrOutcome = (error && (error.aborted || error.name === 'AbortError'))
      ? 'aborted'
      : (error && (error.code === 'TIMEOUT' || error.name === 'TimeoutError' || /timeout|超时/.test(navErrMsg)) ? 'timeout' : 'error');
    emitNavSavePerf((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(), navErrOutcome);
    console.warn('recordNav PUT failed:', error);
  }
}

// #327：精简回执未携带归因时的受控兜底补读，走真实只读端点 /api/nav/attribution/:name。
var _navAttrRefreshSeq = 0;
function refreshNavAttributionAfterReceipt(account, isCurrent) {
  if (typeof window === 'undefined' || !window.siteApi || typeof window.siteApi.requestRaw !== 'function') return;
  var seq = ++_navAttrRefreshSeq;
  window.siteApi.requestRaw('/api/nav/attribution/' + encodeURIComponent(account), { timeoutMs: 0 })
    .then(function (raw) {
      if (seq !== _navAttrRefreshSeq || (typeof isCurrent === 'function' && !isCurrent())) return null;
      if (!raw || !raw.response || !raw.response.ok) {
        if (data && data.navAttribution && data.navAttribution.reason === 'nav_saved_refresh_pending') {
          data.navAttribution = { complete: false, reason: 'attribution_refresh_failed' };
          rerenderAfterNavReceipt();
        }
        return null;
      }
      return raw.response.json().catch(function () { return null; });
    })
    .then(function (body) {
      if (!body || seq !== _navAttrRefreshSeq || (typeof isCurrent === 'function' && !isCurrent())) return;
      if (body.ok && body.attribution && typeof body.attribution === 'object' && data) {
        data.navAttribution = body.attribution;
        rerenderAfterNavReceipt();
      }
    })
    .catch(function () {
      if (seq !== _navAttrRefreshSeq || (typeof isCurrent === 'function' && !isCurrent())) return;
      if (data && data.navAttribution && data.navAttribution.reason === 'nav_saved_refresh_pending') {
        data.navAttribution = { complete: false, reason: 'attribution_refresh_failed' };
        rerenderAfterNavReceipt();
      }
    });
}

// 收益页当前区间（线上反馈 #130）：自定义区间用用户选的起止日期，其余模式按 periodStart 换算，结束日取今天。
function returnWindowRange() {
  // todayCN 由 core-date 提供；单独加载本文件的自检环境没有它时退化为空串（只影响统计数字，不影响绘图）
  var today = (typeof todayCN === 'function') ? todayCN() : '';
  if (returnMode === 'custom') {
    return { start: returnsCustomRange.start || '', end: returnsCustomRange.end || today };
  }
  return { start: periodStart(returnMode) || '', end: today };
}

function renderReturnsStats() {
  const container = document.getElementById('returns-section') || document.getElementById('page-dashboard');
  
  // 首次渲染生成结构
  if (document.getElementById('returns-section') && !document.querySelector('#returns-section .chart-box')) {
    document.getElementById('returns-section').innerHTML =
      '<div class="chart-box u-mb-20" >' +
        '<div class="chart-title">' +
          '<h3>收益走势对比</h3>' +
          '<div data-style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
            '<button class="period-btn" data-mode="mtd" data-act="switchReturnMode" data-arg1="mtd">本月</button>' +
            '<button class="period-btn" data-mode="q3" data-act="switchReturnMode" data-arg1="q3">近三个月</button>' +
            '<button class="period-btn" data-mode="ytd" data-act="switchReturnMode" data-arg1="ytd">今年</button>' +
            '<button class="period-btn active" data-mode="1y" data-act="switchReturnMode" data-arg1="1y">近一年</button>' +
            '<button class="period-btn" data-mode="2y" data-act="switchReturnMode" data-arg1="2y">近两年</button>' +
            '<button class="period-btn" data-mode="all" data-act="switchReturnMode" data-arg1="all">全部</button>' +
            '<button class="period-btn" data-mode="custom" data-act="switchReturnMode" data-arg1="custom">自定义区间</button>' +
          '</div>' +
          '<div id="returns-custom-range" class="returns-custom-range" data-style="display:none;margin-top:8px;">' +
            '<label>从 <input type="date" id="returns-range-start" aria-label="收益区间开始日期"></label>' +
            '<span>至</span>' +
            '<label><input type="date" id="returns-range-end" aria-label="收益区间结束日期"></label>' +
            '<button type="button" class="btn btn-outline btn-sm" data-act="applyReturnsCustomRange">查询</button>' +
            '<span class="u-c-muted u-fs-12">选好后点查询，走势图和盈亏概览的可选期间会一起刷新</span>' +
          '</div>' +
        '</div>' +
        '<div data-style="margin-bottom:10px;font-size:13px;">' +
          '<span id="ret-total-return" data-style="font-weight:700;font-size:16px;">¥0.00</span>' +
          '<span id="ret-total-return-pct" data-style="font-weight:600;margin-left:6px;"></span>' +
          '<span data-style="margin-left:14px;color:#6e6e6e;">📊 净值 <span id="ret-nav">1.0000</span></span>' +
          '<span class="u-ml-10 u-c-muted">📅 <span id="ret-nav-date">无记录</span></span>' +
          '<span class="u-ml-10 u-c-muted">记录 <span id="ret-days">0</span> 天</span>' +
        '</div>' +
        '<div data-style="margin-bottom:10px;font-size:12px;color:#6e6e6e;">对比指数:' +
          '<button class="period-btn index-toggle active" data-idx="沪深300" data-act="toggleIndex" data-arg1="沪深300" data-style="font-size:11px;padding:2px 10px;margin-left:4px;">沪深300</button>' +
          '<button class="period-btn index-toggle active u-badge-pill" data-idx="上证指数" data-act="toggleIndex" data-arg1="上证指数" >上证指数</button>' +
          '<button class="period-btn index-toggle active u-badge-pill" data-idx="中证全指" data-act="toggleIndex" data-arg1="中证全指" >中证全指</button>' +
          '<button class="period-btn index-toggle active u-badge-pill" data-idx="恒生指数" data-act="toggleIndex" data-arg1="恒生指数" >恒生指数</button>' +
        '</div>' +
        '<div class="chart-canvas-wrap" data-style="height:300px;"><canvas id="chart-returns"></canvas></div>' +
      '</div>';
  }
  
  // 更新数值
  var el = function(id) { return document.getElementById(id); };
  if (!el('ret-total-return')) return;
  
  const displayNavs = getPerformanceNavHistory();
  if (displayNavs.length === 0) {
    document.getElementById('ret-total-return').textContent = '¥0';
    document.getElementById('ret-total-return').style.color = '#999';
    document.getElementById('ret-total-return-pct').textContent = '无数据';
    document.getElementById('ret-nav').textContent = '1.0000';
    document.getElementById('ret-nav-date').textContent = '无记录';
    document.getElementById('ret-days').textContent = '0';
    return;
  }
  const last = displayNavs[displayNavs.length - 1];

  // 区间收益（线上反馈 #130）：与盈亏概览共用 computePeriodReturn，两处同区间必须给出同一个数。
  // 金额 = 期末总资产 − 基准总资产 − 区间净入金；收益率 = 期末净值 ÷ 基准净值 − 1（剔除出入金影响）。
  var range = returnWindowRange();
  var period = (typeof computePeriodReturn === 'function')
    ? computePeriodReturn(range.start, range.end)
    : null;
  var totalReturn = period && period.amount != null ? period.amount : null;
  var totalReturnPct = period && period.pct != null ? period.pct * 100 : null;

  var th = (typeof window !== 'undefined' && window.SiteChartTheme) ? window.SiteChartTheme.get() : { up: '#dc2626', down: '#059669', textMuted: '#6b7280' };
  var mutedColor = th.textMuted || '#6b7280';
  document.getElementById('ret-total-return').textContent = totalReturn == null ? '—' : (totalReturn < 0 ? '-' : '') + fmt(Math.abs(totalReturn));
  document.getElementById('ret-total-return').style.color = totalReturn == null ? mutedColor : (totalReturn >= 0 ? th.up : th.down);
  document.getElementById('ret-total-return').title = period && period.reason ? period.reason : '';
  document.getElementById('ret-total-return-pct').textContent = totalReturnPct == null ? '—' : (totalReturnPct >= 0 ? '+' : '') + totalReturnPct.toFixed(2) + '%';
  document.getElementById('ret-total-return-pct').style.color = totalReturn == null ? mutedColor : (totalReturn >= 0 ? th.up : th.down);

  var navEl = document.getElementById('ret-nav');
  navEl.textContent = last.nav == null ? '—' : Number(last.nav).toFixed(4);
  navEl.style.color = last.nav == null ? mutedColor : (last.nav >= 1 ? th.up : th.down);
  document.getElementById('ret-nav-date').textContent = last.date;
  document.getElementById('ret-days').textContent = data.navHistory.length;
}

// 基准日解析：净值首日若为非交易日(周末/节假日)，回退到最近的前一个交易日
// （含该周周五），保证指数归一化基准有对应收盘点位，避免整条指数线被丢弃
function resolveBaselineDate(navFirstDate, indexMap) {
  if (indexMap[navFirstDate] != null) return navFirstDate;
  const d = new Date(navFirstDate);
  for (let i = 0; i < 10; i++) {
    d.setDate(d.getDate() - 1);
    const ds = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    if (indexMap[ds] != null) return ds;
  }
  return null;
}

// 从指定日期往前（含当天）找第一个有值的交易日收盘，用于把指数对齐到净值（可能落在周末）的日期
function carryBackward(map, dateStr) {
  const d = new Date(dateStr);
  for (let i = 0; i < 14; i++) {
    const ds = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    if (map[ds] != null) return map[ds];
    d.setDate(d.getDate() - 1);
  }
  return null;
}

// 优先用本地快照构造指数序列（按净值日期对齐，周日/非交易日 carry-forward 到之前最近交易日收盘）
function getIndexSeries(name, navData) {
  if (!data.indexHistory || !data.indexHistory.length) return null;
  var map = {};
  data.indexHistory.forEach(function (h) { if (h[name] != null) map[h.date] = h[name]; });
  // 基准日：净值首日若为非交易日(周末/节假日)，回退到最近的前一个交易日(含该周周五)
  var baseDate = resolveBaselineDate(navData[0].date, map);
  if (baseDate == null) return null;
  var firstClose = map[baseDate];
  return navData.map(function (d) {
    var v = carryBackward(map, d.date);
    return { date: d.date, val: v == null ? null : v / firstClose };
  });
}

// 共享：净值 vs 宽基指数 走势对比图（总览页与收益页共用，改一处两处同步）
// 周期模式 → 起点日期(YYYY-MM-DD)：优先按上海业务日 todayCN() 计算，避免跨月/跨时区错配
function periodStart(mode) {
  var todayStr = (typeof todayCN === 'function') ? String(todayCN() || '') : '';
  var parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayStr);
  var y, m, d;
  if (parts) {
    y = parseInt(parts[1], 10);
    m = parseInt(parts[2], 10) - 1;
    d = parseInt(parts[3], 10);
  } else {
    var t = new Date();
    y = t.getFullYear();
    m = t.getMonth();
    d = t.getDate();
  }
  if (mode === 'mtd') return y + '-' + String(m + 1).padStart(2, '0') + '-01';
  if (mode === 'ytd') return y + '-01-01';
  var back = { q3: 90, '1y': 365, '2y': 730 }[mode];
  if (back) {
    var s = new Date(Date.UTC(y, m, d));
    s.setUTCDate(s.getUTCDate() - back);
    return s.getUTCFullYear() + '-' + String(s.getUTCMonth() + 1).padStart(2, '0') + '-' + String(s.getUTCDate()).padStart(2, '0');
  }
  return '';
}

// 生成 [start, end] 内所有周五(UTC 周五=5)的 ISO 日期（升序）—— 用于走势图「周五稀疏显示」
function genFridayLabels(startStr, endStr) {
  const labels = [];
  const d = new Date(startStr + 'T00:00:00Z');
  const diff = (5 - d.getUTCDay() + 7) % 7;
  d.setUTCDate(d.getUTCDate() + diff);
  const end = new Date(endStr + 'T00:00:00Z');
  while (d <= end) {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    labels.push(y + '-' + m + '-' + dd);
    d.setUTCDate(d.getUTCDate() + 7);
  }
  return labels;
}

// 从每日全量序列（升序 [{date, value}]，value 非空）中，对每个展示标签取「该日或之前最近有值日」的值
// —— 走势图按周五显示，但取值仍用每日全量真实数据（缺口向前补齐，避免凭空插值）
function carryForwardTo(entries, labels) {
  const res = [];
  let p = 0;
  const n = entries.length;
  labels.forEach(function (label) {
    while (p < n && entries[p].date <= label) p++;
    res.push(p > 0 ? entries[p - 1].value : null);
  });
  return res;
}

async function renderNavVsIndexChart(canvasId, opts) {
  opts = opts || {};
  const period = opts.period || 0;
  const mode = opts.mode || '';
  if (getPerformanceNavHistory().length < 2) {
    if (chartMap[canvasId]) { chartMap[canvasId].destroy(); chartMap[canvasId] = null; }
    return;
  }

  let navData = getPerformanceNavHistory();
  if (mode === 'custom') {
    var cStart = returnsCustomRange.start;
    var cEnd = returnsCustomRange.end;
    if (cStart) navData = navData.filter(function (d) { return d.date >= cStart; });
    if (cEnd) navData = navData.filter(function (d) { return d.date <= cEnd; });
  } else if (mode) {
    const start = periodStart(mode);
    if (start) navData = navData.filter(function (d) { return d.date >= start; });
  } else if (period > 0) {
    var baseStr = (typeof todayCN === 'function') ? String(todayCN() || '') : '';
    var bp = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseStr);
    var cutoffDate = bp
      ? new Date(Date.UTC(parseInt(bp[1], 10), parseInt(bp[2], 10) - 1, parseInt(bp[3], 10) - period))
      : new Date(Date.now() - period * 86400000);
    var cutoffStr = cutoffDate.getUTCFullYear() + '-' + String(cutoffDate.getUTCMonth() + 1).padStart(2, '0') + '-' + String(cutoffDate.getUTCDate()).padStart(2, '0');
    navData = navData.filter(function (d) { return d.date >= cutoffStr; });
  }
  if (navData.length < 2) return;

  // 每日全量显示（曲线细密真实），X 轴靠 maxTicksLimit:12 控制标签密度
  const labels = navData.map(function (d) { return d.date; });
  // 归一：首日净值 = 1.0
  var navBaseVal = navData[0].nav == null ? null : +(Number(navData[0].nav).toFixed(4));
  var navVals = navData.map(function (d) {
    return navBaseVal > 0 && d.nav != null ? +(Number(d.nav) / navBaseVal).toFixed(4) : null;
  });

  // 指数序列只使用本地快照；缺失时等待后台 index_recent 任务补齐，不在页面请求时访问外部源。
  var hs300Data = getIndexSeries('沪深300', navData) || [];
  var shData = getIndexSeries('上证指数', navData) || [];
  var zzData = getIndexSeries('中证500', navData) || [];
  var hsidata = getIndexSeries('恒生指数', navData) || [];

  var th = (typeof window !== 'undefined' && window.SiteChartTheme) ? window.SiteChartTheme.get() : { chart1: '#2563eb', chart2: '#0891b2', chart3: '#f59e0b', chart4: '#7c3aed', chart5: '#dc2626', grid: '#e2e8f0', axis: '#64748b' };
  var datasets = [{
    label: '持仓净值',
    data: navVals,
    borderColor: th.chart1,
    backgroundColor: 'rgba(37,99,235,.08)',
    fill: true,
    tension: 0.3,
    pointRadius: 0,
    borderWidth: 2.5,
    spanGaps: true
  }];

  // 沪深300
  if (hs300Data.length > 0) {
    var hs300Map = {};
    hs300Data.forEach(function (d) { hs300Map[d.date] = d.val; });
    var hs300Vals = navData.map(function (d) { return hs300Map[d.date] || null; });
    datasets.push({
      label: '沪深300', data: hs300Vals,
      borderColor: th.chart5, backgroundColor: 'transparent',
      tension: 0.3, pointRadius: 0, borderWidth: 1.5,
      spanGaps: true, hidden: !indexVisibility['沪深300']
    });
  }
  // 上证指数
  if (shData.length > 0) {
    var shMap = {};
    shData.forEach(function (d) { shMap[d.date] = d.val; });
    var shVals = navData.map(function (d) { return shMap[d.date] || null; });
    datasets.push({
      label: '上证指数', data: shVals,
      borderColor: th.chart3, backgroundColor: 'transparent',
      tension: 0.3, pointRadius: 0, borderWidth: 1.5,
      spanGaps: true, hidden: !indexVisibility['上证指数']
    });
  }
  // 中证全指
  if (zzData.length > 0) {
    var zzMap = {};
    zzData.forEach(function (d) { zzMap[d.date] = d.val; });
    var zzVals = navData.map(function (d) { return zzMap[d.date] || null; });
    datasets.push({
      label: '中证全指', data: zzVals,
      borderColor: th.chart4, backgroundColor: 'transparent',
      tension: 0.3, pointRadius: 0, borderWidth: 1.5,
      spanGaps: true, hidden: !indexVisibility['中证全指']
    });
  }
  // 恒生指数
  if (hsidata.length > 0) {
    var hsiMap = {};
    hsidata.forEach(function (d) { hsiMap[d.date] = d.val; });
    var hsiVals = navData.map(function (d) { return hsiMap[d.date] || null; });
    datasets.push({
      label: '恒生指数', data: hsiVals,
      borderColor: th.chart2, backgroundColor: 'transparent',
      tension: 0.3, pointRadius: 0, borderWidth: 1.5,
      spanGaps: true, hidden: !indexVisibility['恒生指数']
    });
  }

  const el = document.getElementById(canvasId);
  if (!el) return;
  const ctx = el.getContext('2d');
  if (chartMap[canvasId]) chartMap[canvasId].destroy();

  chartMap[canvasId] = new Chart(ctx, {
    type: 'line',
    data: { labels: labels, datasets: datasets },
    plugins: (window.ChartInteraction && window.ChartInteraction.chartJsExtremaPlugin) ? [window.ChartInteraction.chartJsExtremaPlugin] : [],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        chartJsExtrema: {
          enabled: true,
          datasetIndex: 0,
          format: function (v) {
            var p = (v - 1) * 100;
            return (p >= 0 ? '+' : '') + p.toFixed(2) + '%';
          }
        },
        legend: {
          position: 'top',
          labels: { padding: 16, font: { size: 12, weight: '500' }, usePointStyle: true }
        },
        tooltip: appChartTooltip({
          callbacks: {
            label: function (ctx) {
              if (ctx.raw == null) return '';
              var pct = ((ctx.raw - 1) * 100).toFixed(2);
              var prefix = parseFloat(pct) >= 0 ? '+' : '';
              return ' ' + ctx.dataset.label + ': ' + prefix + pct + '%';
            }
          }
        })
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: { maxTicksLimit: 12, font: { size: 11 }, color: th.axis }
        },
        y: {
          grid: { color: th.grid },
          ticks: {
            font: { size: 11 },
            color: th.axis,
            callback: function (v) {
              var pct = (v - 1) * 100;
              return pct >= 0 ? '+' + pct.toFixed(1) + '%' : pct.toFixed(1) + '%';
            }
          }
        }
      }
    }
  });
}

// 总览页包装：带统计数字 + 周期切换
function renderReturnsChart() {
  renderReturnsStats();
  renderNavVsIndexChart('chart-returns', { mode: returnMode });
}

function switchReturnMode(mode) {
  returnMode = mode;
  document.querySelectorAll('#returns-section [data-mode]').forEach(function (b) { b.classList.remove('active'); });
  var btn = document.querySelector('#returns-section [data-mode="' + mode + '"]');
  if (btn) btn.classList.add('active');
  renderReturnsChart();
  // 结构可能刚由 renderReturnsStats 生成，必须在渲染后再控制日期行显隐
  var rangeRow = document.getElementById('returns-custom-range');
  if (rangeRow) {
    rangeRow.style.display = mode === 'custom' ? 'flex' : 'none';
    if (mode === 'custom') {
      var startInput = document.getElementById('returns-range-start');
      var endInput = document.getElementById('returns-range-end');
      var today = (typeof todayCN === 'function') ? todayCN() : '';
      if (startInput && !startInput.value) startInput.value = returnsCustomRange.start || periodStart('1y');
      if (endInput && !endInput.value) endInput.value = returnsCustomRange.end || today;
    }
  }
}

// 自定义区间：写回全局状态后同时刷新总览页走势图、收益页走势图与盈亏概览的「可选期间盈亏」
function applyReturnsCustomRange() {
  var startInput = document.getElementById('returns-range-start');
  var endInput = document.getElementById('returns-range-end');
  var start = startInput ? String(startInput.value || '') : '';
  var end = endInput ? String(endInput.value || '') : '';
  if (!start || !end) { if (typeof showToast === 'function') showToast('请选择起止日期'); return; }
  if (start > end) { if (typeof showToast === 'function') showToast('开始日期不能晚于结束日期'); return; }
  returnsCustomRange = { start: start, end: end };
  if (typeof syncCustomRangeInputs === 'function') syncCustomRangeInputs(start, end);
  renderReturnsChart();
  if (typeof renderEarningsReturnsChart === 'function') renderEarningsReturnsChart();
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
}

function toggleIndex(name) {
  indexVisibility[name] = !indexVisibility[name];
  var btn = document.querySelector('.index-toggle[data-idx="' + name + '"]');
  if (btn) {
    btn.classList.toggle('active');
    btn.style.opacity = indexVisibility[name] ? '1' : '.35';
  }
  if (chartMap['chart-returns']) {
    var ds = chartMap['chart-returns'].data.datasets.find(function (d) { return d.label === name; });
    if (ds) ds.hidden = !indexVisibility[name];
    chartMap['chart-returns'].update();
  }
}

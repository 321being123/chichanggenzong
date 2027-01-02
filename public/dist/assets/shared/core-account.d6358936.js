// shared/core-account.js – 收益页渲染/全量渲染/自动刷新/账户管理（原 core.js 拆分，全局作用域不变）
// ===================== 历史净值记录 新增/编辑/删除（与持仓一致） =====================
let navEditIndex = -1;   // -1 表示新增；否则为 data.navHistory 中的索引

// U-15c：原内联多语句事件抽为具名函数
function adminAddAccountAndRender() { addAccount(); renderAccountForm(); }

function openNavEdit(date) {
  const t = document.getElementById('nav-edit-title');
  const d = document.getElementById('nav-edit-date');
  const v = document.getElementById('nav-edit-nav');
  const tt = document.getElementById('nav-edit-total');
  const iv = document.getElementById('nav-edit-invested');
  let rec = null;
  if (date != null && data.navHistory) rec = data.navHistory.find(function (n) { return n.date === date; });
  if (rec) {
    const displayed = (data.performanceHistory || []).find(function (n) { return n.date === rec.date; }) || rec;
    navEditIndex = data.navHistory.indexOf(rec);
    if (t) t.textContent = '编辑净值记录';
    if (d) d.value = rec.date || '';
    if (v) v.value = (displayed.nav != null ? displayed.nav : '');
    if (tt) tt.value = (displayed.totalAsset != null ? displayed.totalAsset : '');
    if (iv) iv.value = (rec.invested != null ? rec.invested : '');
  } else {
    navEditIndex = -1;
    if (t) t.textContent = '新增净值记录';
    if (d) d.value = ''; if (v) v.value = ''; if (tt) tt.value = ''; if (iv) iv.value = '';
  }
  document.getElementById('modal-nav-edit').classList.add('show');
}

async function saveNavEdit() {
  const date = normalizeDate(document.getElementById('nav-edit-date').value);
  const navRaw = document.getElementById('nav-edit-nav').value;
  const totalRaw = document.getElementById('nav-edit-total').value;
  const invRaw = document.getElementById('nav-edit-invested').value;
  if (!date) { showToast('请填写有效的日期（YYYY-MM-DD）'); return; }
  const nav = parseFloat(navRaw);
  if (isNaN(nav)) { showToast('请填写有效的净值'); return; }
  // 编辑场景：取编辑前的旧日期，改日期时服务端先删旧再写新（2026-08-04 阻断修复）
  const oldDate = (navEditIndex >= 0 && data.navHistory[navEditIndex]) ? data.navHistory[navEditIndex].date : null;
  try {
    var r = await window.accountNavApi.saveNav(date, dataVersion, {
        nav: nav,
        totalAsset: (totalRaw === '' || totalRaw == null) ? null : parseFloat(totalRaw),
        invested: (invRaw === '' || invRaw == null) ? null : parseFloat(invRaw),
        account: currentAccount,
        fromDate: (oldDate && oldDate !== date) ? oldDate : null
    });
    var j = r.payload;
    if (!r.ok) { showToast(j.error || '保存失败'); return; }
    if (j.data) refreshDataFromServer(j.data);
  } catch(e) { showToast('保存失败：' + (e.message || e)); return; }
  renderEarnings();
  closeModal('modal-nav-edit');
  showToast('已保存');
}

async function deleteNav(date) {
  if (!data.navHistory) return;
  if (!await projectConfirm('确定删除 ' + (date || '') + ' 这条净值记录？', {
    title: '删除净值记录', confirmText: '删除', danger: true
  })) return;
  try {
    var r = await window.accountNavApi.deleteNav(date, dataVersion, currentAccount);
    var j = r.payload;
    if (!r.ok) { showToast(j.error || '删除失败'); return; }
    if (j.data) refreshDataFromServer(j.data);
  } catch(e) { showToast('删除失败：' + (e.message || e)); return; }
  renderEarnings();
  showToast('已删除');
}

let earningsSorted = [];
let earningsPage = 1;
const EARNINGS_PAGE_SIZE = 20;

function renderEarnings() {
  const el = document.getElementById('earnings-stats');
  if (!el) return;
  const records = buildRealReturnsSeries();
  if (records.length === 0) {
    el.innerHTML = '<div class="empty-state" data-style="grid-column:1/-1;"><div class="icon">📊</div><p>暂无收益记录，请先在「总览」刷新一次行情以生成净值</p></div>';
    const tbl = document.getElementById('earnings-table');
    if (tbl) tbl.innerHTML = '';
    if (chartEarnings) { chartEarnings.destroy(); chartEarnings = null; }
    return;
  }

  // 按日期升序
  const sorted = records.slice().sort(function (a, b) { return (a.date || '').localeCompare(b.date || ''); });
  const last = sorted[sorted.length - 1];

  var th = (typeof window !== 'undefined' && window.SiteChartTheme) ? window.SiteChartTheme.get() : { up: '#dc2626', down: '#059669', textMuted: '#64748b', textPrimary: '#0f172a' };
  const pct = function (v) { return v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%'; };
  const col = function (v) { return v >= 0 ? th.up : th.down; };
  // 回撤是负向指标：按站内涨红跌绿着色，零和缺失保持中性，不能一律标红。
  const drawdownCol = function (v) {
    if (v == null || !Number.isFinite(Number(v)) || Number(v) === 0) return th.textMuted;
    return Number(v) > 0 ? th.up : th.down;
  };

  const cards = [
    { label: '当前总资产', value: last.totalMarketValue == null ? '—' : fmt(last.totalMarketValue), sub: '投入本金 ' + fmt(last.totalInvested || 0) },
    { label: '当前净值', value: last.nav == null ? '—' : last.nav.toFixed(4), sub: '基准 1.0000', color: col((last.nav || 1) - 1) },
    { label: '总收益率', value: pct(last.totalReturn), sub: '资金总收益 ' + pct(last.capitalGain), color: col(last.totalReturn || 0) },
    { label: '年化收益', value: pct(last.annualizedReturn), sub: '当年收益 ' + pct(last.yearReturn), color: col(last.annualizedReturn || 0) },
    { label: '今年收益', value: last.yearReturn == null ? '—' : pct(last.yearReturn), sub: '年初至今', color: last.yearReturn == null ? th.textMuted : col(last.yearReturn) },
    { label: '当前回撤', value: last.currentDrawdown == null ? '—' : (last.currentDrawdown * 100).toFixed(2) + '%', sub: '当日', color: drawdownCol(last.currentDrawdown) },
    { label: '最大回撤', value: last.maxDrawdown == null ? '—' : (last.maxDrawdown * 100).toFixed(2) + '%', sub: '历史', color: drawdownCol(last.maxDrawdown) }
  ];
  el.innerHTML = cards.map(function (c) {
    return '<div class="stat-card"><div class="stat-top"><div><div class="label">' + c.label + '</div>' +
      '<div class="value" data-style="color:' + (c.color || th.textPrimary) + '">' + c.value + '</div></div></div>' +
      '<div class="sub">' + (c.sub || '') + '</div></div>';
  }).join('');

  earningsPage = 1;
  renderEarningsReturnsChart();
  renderEarningsChart(sorted);
  renderEarningsTable(sorted);
}

function renderEarningsChart(sorted) {
  const ctx = document.getElementById('chart-earnings');
  if (!ctx) return;
  var th = (typeof window !== 'undefined' && window.SiteChartTheme) ? window.SiteChartTheme.get() : { chart1: '#2563eb', chart5: '#dc2626', grid: '#e2e8f0', axis: '#64748b' };
  const labels = sorted.map(function (r) { return (r.date || ''); });
  const mv = sorted.map(function (r) { return r.totalMarketValue == null ? null : r.totalMarketValue; });
  const inv = sorted.map(function (r) { return r.totalInvested || 0; });
  if (chartEarnings) chartEarnings.destroy();
  chartEarnings = new Chart(ctx.getContext('2d'), {
    type: 'line',
    data: {
      labels: labels,
      datasets: [
        { label: '总资产', data: mv, borderColor: th.chart1, backgroundColor: 'rgba(37,99,235,.08)', fill: true, tension: 0.3, pointRadius: 0, borderWidth: 2.5 },
        { label: '投入本金', data: inv, borderColor: th.chart5, backgroundColor: 'transparent', borderDash: [5, 3], tension: 0.3, pointRadius: 0, borderWidth: 1.5 }
      ]
    },
    plugins: (window.ChartInteraction && window.ChartInteraction.chartJsExtremaPlugin) ? [window.ChartInteraction.chartJsExtremaPlugin] : [],
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        chartJsExtrema: {
          enabled: true,
          datasetIndex: 0,
          format: function (v) { return '¥' + (v / 10000).toFixed(2) + '万'; }
        },
        legend: { position: 'top', labels: { padding: 16, font: { size: 12, weight: '500' }, usePointStyle: true } },
        tooltip: appChartTooltip({
          callbacks: { label: function (c) { return ' ' + c.dataset.label + ': ' + fmt(c.raw); } }
        })
      },
      scales: {
        x: { grid: { display: false }, ticks: { maxTicksLimit: 12, font: { size: 11 }, color: th.axis } },
        y: { grid: { color: th.grid }, ticks: { font: { size: 11 }, color: th.axis, callback: function (v) { return '¥' + (v / 10000).toFixed(0) + '万'; } } }
      }
    }
  });
}

// 收益页包装：复用总览页共享走势图（统一全量 + spanGaps，两页一致）
let earnReturnMode = '1y';

function syncCustomRangeInputs(start, end) {
  var pairs = [
    ['earnings-range-start', 'earnings-range-end'],
    ['returns-range-start', 'returns-range-end'],
  ];
  pairs.forEach(function (pair) {
    var sEl = document.getElementById(pair[0]);
    var eEl = document.getElementById(pair[1]);
    if (sEl && start) sEl.value = start;
    if (eEl && end) eEl.value = end;
  });
}

function switchEarnPeriod(mode) {
  earnReturnMode = mode;
  document.querySelectorAll('#earnings-returns-period [data-mode]').forEach(function (b) { b.classList.remove('active'); });
  var btn = document.querySelector('#earnings-returns-period [data-mode="' + mode + '"]');
  if (btn) btn.classList.add('active');
  var rangeRow = document.getElementById('earnings-custom-range');
  if (rangeRow) {
    rangeRow.hidden = mode !== 'custom';
    if (mode === 'custom') {
      var startInput = document.getElementById('earnings-range-start');
      var endInput = document.getElementById('earnings-range-end');
      var today = (typeof todayCN === 'function') ? todayCN() : '';
      var fallbackStart = (typeof periodStart === 'function') ? periodStart('1y') : '';
      if (startInput && !startInput.value) startInput.value = (typeof returnsCustomRange !== 'undefined' && returnsCustomRange.start) || fallbackStart;
      if (endInput && !endInput.value) endInput.value = (typeof returnsCustomRange !== 'undefined' && returnsCustomRange.end) || today;
    }
  }
  renderEarningsReturnsChart();
}

// 线上反馈 #141：收益页自定义区间与总览页共用 returnsCustomRange，提交后联动刷新两处图表与盈亏概览
function applyEarningsCustomRange() {
  var startInput = document.getElementById('earnings-range-start');
  var endInput = document.getElementById('earnings-range-end');
  var start = startInput ? String(startInput.value || '') : '';
  var end = endInput ? String(endInput.value || '') : '';
  if (!start || !end) { if (typeof showToast === 'function') showToast('请选择起止日期'); return; }
  if (start > end) { if (typeof showToast === 'function') showToast('开始日期不能晚于结束日期'); return; }
  if (typeof returnsCustomRange !== 'undefined') {
    returnsCustomRange = { start: start, end: end };
  }
  earnReturnMode = 'custom';
  syncCustomRangeInputs(start, end);
  renderEarningsReturnsChart();
  if (typeof renderReturnsChart === 'function') renderReturnsChart();
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
}

function renderEarningsReturnsChart() {
  renderNavVsIndexChart('chart-earnings-returns', { mode: earnReturnMode });
}

function renderEarningsTable(sorted) {
  const el = document.getElementById('earnings-table');
  if (!el) return;
  earningsSorted = sorted;
  var th = (typeof window !== 'undefined' && window.SiteChartTheme) ? window.SiteChartTheme.get() : { up: '#dc2626', down: '#059669', textMuted: '#64748b' };
  const wan = function (v) { return v == null ? '—' : (Number(v) / 10000).toFixed(2) + '万'; };
  const trendColor = function (v) { return v > 0 ? th.up : (v < 0 ? th.down : th.textMuted); };
  const trendClass = function (color) { return color === th.up ? 'positive' : (color === th.down ? 'negative' : ''); };
  const cols = [
    { t: '日期', get: function (r) {
        const references = Array.isArray(r.suspensionReferencePrices) ? r.suspensionReferencePrices : [];
        return escapeHtml(r.date || '-') + references.map(function (ref) {
          return '<br>停牌参考：' + escapeHtml(String(ref.code || '')) + '（成交 ' + escapeHtml(String(ref.tradeDate || '')) + '）';
        }).join('') + (Array.isArray(r.swapReferencePrices) ? r.swapReferencePrices : []).map(function (ref) {
          return '<br>换股估值（估算）：' + escapeHtml(String(ref.code || '')) + ' → ' + escapeHtml(String(ref.targetCode || '')) +
            '（行情 ' + escapeHtml(String(ref.tradeDate || '')) + '；记账 ' + escapeHtml(String(ref.executionDate || '')) + '）';
        }).join('');
      } },
    { t: '总资产(万元)', get: function (r) { return wan(r.totalMarketValue); } },
    { t: '投入本金(万元)', get: function (r) { return wan(r.totalInvested); } },
    { t: '净值', get: function (r) { return r.nav == null ? '—' : Number(r.nav).toFixed(4); } },
    { t: '总收益率', right: true, color: function (r) { return trendColor(r.totalReturn || 0); }, get: function (r) { return r.totalReturn == null ? '—' : (r.totalReturn >= 0 ? '+' : '') + (r.totalReturn * 100).toFixed(2) + '%'; } },
    { t: '本周涨跌', right: true, color: function (r) { return r.weekChange == null ? th.textMuted : trendColor(r.weekChange); }, get: function (r) { return r.weekChange == null ? '-' : ((r.weekChange >= 0) ? '+' : '') + (r.weekChange * 100).toFixed(2) + '%'; } },
    { t: '今日涨跌', right: true, color: function (r) { return (r.dayChange == null) ? th.textMuted : trendColor(r.dayChange); }, get: function (r) { return (r.dayChange == null) ? '-' : ((r.dayChange >= 0) ? '+' : '') + ((r.dayChange || 0) * 100).toFixed(2) + '%'; } },
    { t: '年化', right: true, color: function (r) { return trendColor(r.annualizedReturn || 0); }, get: function (r) { return r.annualizedReturn == null ? '—' : (r.annualizedReturn >= 0 ? '+' : '') + (r.annualizedReturn * 100).toFixed(2) + '%'; } },
    { t: '当前回撤', right: true, color: function (r) { return trendColor(r.currentDrawdown || 0); }, get: function (r) { return r.currentDrawdown == null ? '—' : (r.currentDrawdown * 100).toFixed(2) + '%'; } },
    { t: '今年收益', right: true, color: function (r) { return (r.yearReturn == null) ? th.textMuted : trendColor(r.yearReturn); }, get: function (r) { return (r.yearReturn == null) ? '-' : ((r.yearReturn >= 0 ? '+' : '') + ((r.yearReturn) * 100).toFixed(2) + '%'); } },
    { t: '操作', center: true,       get: function (r) {
        if (r.isLive) return '实时估值';
        return '<button class="btn btn-outline btn-sm" data-act="openNavEdit" data-date="' + escapeHtml(r.date) + '">编辑</button> ' +
               '<button class="btn btn-danger btn-sm" data-act="deleteNav" data-date="' + escapeHtml(r.date) + '">删除</button>';
      } }
  ];
  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(total / EARNINGS_PAGE_SIZE));
  if (earningsPage > totalPages) earningsPage = totalPages;
  if (earningsPage < 1) earningsPage = 1;
  const reversed = sorted.slice().reverse();
  const start = (earningsPage - 1) * EARNINGS_PAGE_SIZE;
  const pageRows = reversed.slice(start, start + EARNINGS_PAGE_SIZE);
  let html = '<div class="biz-table-scroll"><table class="biz-table"><thead><tr>';
  cols.forEach(function (c) {
    const cls = c.right ? ' class="text-right"' : (c.center ? ' class="text-center"' : '');
    html += '<th' + cls + '>' + c.t + '</th>';
  });
  html += '</tr></thead><tbody>';
  pageRows.forEach(function (r) {
    html += '<tr>' + cols.map(function (c) {
      if (c.right) {
        const color = c.color ? c.color(r) : '';
        return '<td class="text-right ' + trendClass(color) + '">' + c.get(r) + '</td>';
      }
      if (c.center) {
        return '<td class="text-center">' + c.get(r) + '</td>';
      }
      return '<td>' + c.get(r) + '</td>';
    }).join('') + '</tr>';
  });
  html += '</tbody></table></div>';
  html += '<div class="earnings-pager">' +
    '<button class="btn btn-sm btn-outline" data-act="earningsToPage" data-arg1="1"' + (earningsPage <= 1 ? ' disabled' : '') + '>首页</button>' +
    '<button class="btn btn-sm btn-outline" data-act="earningsGoPage" data-arg1="-1"' + (earningsPage <= 1 ? ' disabled' : '') + '>上一页</button>' +
    '<span class="pager-info">第 ' + earningsPage + ' / ' + totalPages + ' 页　共 ' + total + ' 条</span>' +
    '<button class="btn btn-sm btn-outline" data-act="earningsGoPage" data-arg1="1"' + (earningsPage >= totalPages ? ' disabled' : '') + '>下一页</button>' +
    '<button class="btn btn-sm btn-outline" data-act="earningsToPage" data-arg1="' + totalPages + '"' + (earningsPage >= totalPages ? ' disabled' : '') + '>尾页</button>' +
    '<span class="pager-jump">跳至 <input type="number" id="earnings-jump-input" min="1" max="' + totalPages + '" value="' + earningsPage + '" onkeydown="if(event.key===\'Enter\')earningsJump()"> 页 ' +
    '<button class="btn btn-sm btn-outline" data-act="earningsJump">跳转</button></span>' +
    '</div>';
  el.innerHTML = html;
  if (window.BusinessTable) window.BusinessTable.attach(el, { page: '#page-earnings', top: '#main-holdings > .holdings-header' });
}

function earningsGoPage(delta) {
  earningsPage += delta;
  renderEarningsTable(earningsSorted);
}

function earningsToPage(page) {
  earningsPage = page;
  renderEarningsTable(earningsSorted);
}

function earningsJump() {
  const inp = document.getElementById('earnings-jump-input');
  if (!inp) return;
  const p = parseInt(inp.value, 10);
  if (isNaN(p)) return;
  earningsPage = p;
  renderEarningsTable(earningsSorted);
}

// ===================== 全量渲染 =====================

function renderAll() {
  try { if (typeof renderHomeHoldings === 'function') renderHomeHoldings(); } catch(e) {}
  try { renderStats(); } catch(e) {}
  try { renderCharts(); } catch(e) {}
  try { renderPositionsTable('topn-table'); } catch(e) {}
  try { renderPositionsTable('positions-table'); } catch(e) {}
  try { renderTrades(); } catch(e) {}
  // 总览收益数字与曲线一起更新，首次进入和账户数据到齐不依赖周期按钮补绘。
  try { renderReturnsChart(); } catch(e) {}
  try { renderEarnings(); } catch(e) {}
  // 仓位对比控件（公开状态 + 对比按钮）：账户切换后同步刷新
  try { if (window.PositionComparison && typeof window.PositionComparison.initPositionControls === 'function') window.PositionComparison.initPositionControls(); } catch(e) {}
  // 反馈 #340：精简持仓首屏渲染后，后台异步补齐盈亏概览所需净值/现金流/归因数据（加载中与失败分别提示）。
  try {
    if (typeof window.primePnlOverviewAfterHoldings === 'function' && typeof currentAccount === 'string' && currentAccount) {
      window.primePnlOverviewAfterHoldings(currentAccount);
    }
  } catch(e) {}
}

// ===================== 自动刷新 =====================

var _autoRefreshTimer = null;

function initAutoRefresh() {
  if (_autoRefreshTimer) clearInterval(_autoRefreshTimer);
  // 交易时段每 5 分钟刷新；最终收盘后当天只刷新一次，周末/节假日不刷新。
  _autoRefreshTimer = setInterval(function () {
    if (data && data.positions && data.positions.length > 0) {
      doAutoRefresh();
    }
  }, 300000);
}

// ===================== 账户管理 =====================

/**
 * 账户选择下拉框渲染
 * 依赖全局 accounts 数组（由各 HTML 定义）
 */
function renderAccountSelect() {
  const sel = document.getElementById('account-select');
  if (!sel) return;
  sel.innerHTML = accounts.map(function (a) {
    return '<option value="' + escapeHtml(a) + '"' +
      (a === currentAccount ? ' selected' : '') + '>' + escapeHtml(a) + '</option>';
  }).join('');
}

async function switchAccount(name) {
  if (name === currentAccount) return;
  if (typeof window.invalidateSmartImportScope === 'function') window.invalidateSmartImportScope();
  currentAccount = name;
  window.currentAccount = name; // 同步全局（仓位对比等独立脚本经 window 读取）
  var scope = typeof captureSmartImportScope === 'function' ? captureSmartImportScope() : null;
  priceChangeMap = {};
  // 2026-12-28 Item 05：切换账户在持仓首屏优先读精简 holdings，仅当停留在收益/交易明细子页时按需读完整包
  var activeSubTab = document.querySelector('.nav-tab.active');
  var needFullNow = Boolean(activeSubTab && (activeSubTab.dataset.page === 'earnings' || activeSubTab.dataset.page === 'trades'));
  var loaded = (!needFullNow && typeof loadHoldingsData === 'function')
    ? await loadHoldingsData(name)
    : await loadData(name);
  if (scope && !isSmartImportScopeCurrent(scope)) return;
  if (loaded && loaded !== data) data = loaded;
  renderAccountSelect();
  renderAll();
  if (data && Array.isArray(data.positions) && data.positions.length > 0) doAutoRefresh();
  showToast('已切换到「' + currentAccount + '」');
}

let accountIsNew = false;
let accountActionTarget = null;

function addAccount() {
  accountIsNew = true;
  accountActionTarget = null;
  var modal = document.getElementById('modal-account');
  if (modal) modal.classList.add('show');
  renderAccountForm();
}

// 券商字典缓存（进程内只拉一次，避免每次开弹窗都请求）
var _brokerDictCache = null;
async function loadBrokerDict() {
  if (_brokerDictCache) return _brokerDictCache;
  try {
    var r = await window.accountNavApi.brokers();
    _brokerDictCache = r.ok && Array.isArray(r.payload) ? r.payload : [];
  } catch (e) { _brokerDictCache = []; }
  return _brokerDictCache;
}

// 用户在账户管理里为某账户选择券商 → 落库；若为当前账户则同步 data._broker，交易录入单位换算即时生效
async function saveAccountBroker(name, broker) {
  try {
    var r = await window.accountNavApi.setBroker(name, broker);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (name === currentAccount && data) data._broker = broker;
    showToast('已设置「' + name + '」券商');
  } catch (e) { showToast('券商保存失败，请重试'); }
}

// 根据当前状态（新建/重命名/空闲）动态渲染底部表单区
function renderAccountForm() {
  var el = document.getElementById('account-form-section');
  if (!el) return;

  // 空闲态：点 ⚙ 打开、尚未操作 → 显示虚线引导框
  if (!accountIsNew && !accountActionTarget) {
    el.innerHTML =
      '<div class="acct-idle" data-act="adminAddAccountAndRender">' +
        '<div class="acct-idle-icon">+</div>' +
        '<div class="acct-idle-text">点击新建账户</div>' +
      '</div>';
    return;
  }

  // 新建态
  if (accountIsNew) {
    var titleHtml = '新建账户';
    var placeHolder = '请输入新账户名称';
    var btnLabel = '创建';
    var btnClass = 'btn-primary';
    var val = '';
    el.innerHTML =
      '<div class="acct-section-title">' + titleHtml + '</div>' +
      '<div class="acct-add">' +
        '<input id="account-name-input" placeholder="' + placeHolder + '" value="' + escapeHtml(val) + '">' +
        '<button class="btn ' + btnClass + '" data-act="saveAccountName">' + btnLabel + '</button>' +
        '<button class="btn btn-outline" data-act="showAccountMenu">取消</button>' +
      '</div>';
    setTimeout(function () {
      var inp = document.getElementById('account-name-input');
      if (inp) { inp.focus(); inp.select(); }
    }, 50);
    return;
  }

  // 重命名态
  if (accountActionTarget) {
    var oldName = accountActionTarget || '';
    el.innerHTML =
      '<div class="acct-section-title">重命名「' + escapeHtml(oldName) + '」</div>' +
      '<div class="acct-add">' +
        '<input id="account-name-input" placeholder="请输入新名称" value="' + escapeHtml(oldName) + '">' +
        '<button class="btn btn-primary" data-act="saveAccountName">确认重命名</button>' +
        '<button class="btn btn-outline" data-act="showAccountMenu">取消</button>' +
      '</div>';
    setTimeout(function () {
      var inp = document.getElementById('account-name-input');
      if (inp) { inp.focus(); inp.select(); }
    }, 50);
    return;
  }
}

// 券商下拉的 change 事件委托（下拉动态生成，用委托统一处理）
(function initBrokerChangeDelegation() {
  if (window.__brokerChangeDelegated) return;
  window.__brokerChangeDelegated = true;
  document.addEventListener('change', function (e) {
    var sel = e.target.closest ? e.target.closest('[data-broker-account]') : null;
    if (!sel) return;
    saveAccountBroker(sel.getAttribute('data-broker-account'), sel.value);
  });
})();

// 账户卡片点击切换（点卡片 = 切换当前账户，蓝边框跟随移动）
(function initAccountSwitchDelegation() {
  if (window.__accountSwitchDelegated) return;
  window.__accountSwitchDelegated = true;
  document.addEventListener('click', function (e) {
    // 排除：点击按钮/下拉框时不触发切换（它们有自己的处理逻辑）
    if (e.target.closest('button, select, [data-act]')) return;
    var card = e.target.closest ? e.target.closest('[data-account-switch]') : null;
    if (!card) return;
    var name = card.getAttribute('data-account-switch');
    if (name && name !== currentAccount) {
      switchAccount(name);
      // 切换后重渲染卡片列表，让 is-current 蓝边框跟随更新
      showAccountMenu();
    }
  });
})();

async function showAccountMenu() {
  accountIsNew = false;
  accountActionTarget = null;

  // 券商字典 + 各账户当前券商（供每行下拉回填）
  var brokerDict = await loadBrokerDict();
  var acctBrokers = {};
  try {
    var rb = await window.accountNavApi.accountBrokers();
    if (rb.ok) acctBrokers = rb.payload;
  } catch (e) {}

  // 渲染账户列表，每个账户都显示券商下拉 + 操作按钮
  var listEl = document.getElementById('account-list');
  if (listEl) {
    listEl.innerHTML = accounts.map(function(a) {
      var isCurrent = a === currentAccount;
      var canDelete = accounts.length > 1;
      var cur = acctBrokers[a] || 'other';
      var initial = (a || '?').trim().charAt(0);
      var opts = brokerDict.map(function(b) {
        return '<option value="' + escapeHtml(b.code) + '"' + (b.code === cur ? ' selected' : '') + '>' + escapeHtml(b.name) + '</option>';
      }).join('');
      return '<div class="acct-card' + (isCurrent ? ' is-current' : '') + '" data-account-switch="' + escapeHtml(a) + '">' +
          '<div class="acct-avatar">' + escapeHtml(initial) + '</div>' +
          '<div class="acct-body">' +
            '<div class="acct-name-row">' +
              '<span class="acct-name">' + escapeHtml(a) + '</span>' +
              (isCurrent ? '<span class="acct-badge">当前</span>' : '') +
            '</div>' +
            '<div class="acct-broker">' +
              '<label>券商</label>' +
              '<select data-broker-account="' + escapeHtml(a) + '">' + opts + '</select>' +
            '</div>' +
          '</div>' +
          '<div class="acct-actions">' +
            '<button class="btn btn-outline btn-sm" data-act="editAccount" data-account="' + escapeHtml(a) + '">修改名称</button>' +
            (canDelete
              ? '<button class="btn btn-danger btn-sm" data-act="promptDeleteAccount" data-account="' + escapeHtml(a) + '">删除</button>'
              : '') +
          '</div>' +
        '</div>';
    }).join('') || '<div class="acct-empty">暂无账户，点左上角「+」新建一个吧</div>';
  }

  var modal = document.getElementById('modal-account');
  if (modal) modal.classList.add('show');
  renderAccountForm();
}

function editAccount(name) {
  accountIsNew = false;
  accountActionTarget = name;
  var modal = document.getElementById('modal-account');
  if (modal) modal.classList.add('show');
  renderAccountForm();
}

function promptDeleteAccount(name) {
  accountActionTarget = name;
  closeModal('modal-account'); // 先关管理弹框，避免确认框被挡在后面

  document.getElementById('delete-msg').textContent = '确定删除账户「' + name + '」及其所有持仓数据？此操作不可恢复！';
  document.getElementById('delete-confirm-btn').onclick = confirmDeleteAccount;

  // 取消按钮临时改为：关闭确认框后重新打开管理弹框
  var cancelBtn = document.querySelector('#modal-delete .btn-outline');
  cancelBtn.onclick = function cancelDel() {
    this.onclick = null; // 清理临时绑定，恢复 HTML 属性的 onClick
    closeModal('modal-delete');
    showAccountMenu();
  };

  document.getElementById('modal-delete').classList.add('show');
}

async function confirmDeleteAccount() {
  // 清理取消按钮的临时绑定
  var cancelBtn = document.querySelector('#modal-delete .btn-outline');
  if (cancelBtn) cancelBtn.onclick = null;

  var name = accountActionTarget;
  if (!name) { closeModal('modal-delete'); return; }
  if (accounts.length <= 1) { showToast('至少保留一个账户'); closeModal('modal-delete'); return; }
  
  closeModal('modal-delete');
  
  // 2026-08-03 整改（报告 3.6）：后端单事务删除该账户全部业务数据 + 兼容 JSON + 列表项，
  // 杜绝"删除后重建同名账户又看到旧数据"的孤立数据问题。删除失败则中止，不静默改列表。
  try {
    var dr = await window.accountNavApi.deleteAccount(name);
    if (!dr.ok) { var de = dr.payload; showToast('删除失败：' + (de.error || dr.status)); return; }
  } catch (e) { showToast('删除失败：' + e.message); return; }
  
  accounts = accounts.filter(function(a) { return a !== name; });
  saveAccounts();
  
  if (name === currentAccount) {
    if (typeof window.invalidateSmartImportScope === 'function') window.invalidateSmartImportScope();
    currentAccount = accounts[0];
  }
  window.currentAccount = currentAccount; // 删除账户后同步全局
  priceChangeMap = {};
  data = await loadData(currentAccount);
  // loadData() 已恢复 priceChangeMap
  renderAccountSelect();
  renderAll();
  showToast('已删除账户「' + name + '」');
}

async function saveAccountName() {
  const n = document.getElementById('account-name-input').value.trim();
  if (!n) { showToast('名称不能为空'); return; }

  if (accountIsNew) {
    if (accounts.includes(n)) { showToast('该账户已存在'); return; }
    accounts.push(n);
    saveAccounts();
    if (typeof window.invalidateSmartImportScope === 'function') window.invalidateSmartImportScope();
    currentAccount = n;
    window.currentAccount = n; // 新建后同步全局（仓位对比等独立脚本读取）
    data = await loadData(currentAccount);
    priceChangeMap = {};
    renderAccountSelect();
    renderAll();
    closeModal('modal-account');
    showToast('已创建账户「' + n + '」');
    return;
  }

  const targetName = accountActionTarget || currentAccount;
  if (n === targetName) { closeModal('modal-account'); return; }
  if (accounts.includes(n)) { showToast('该名称已被使用'); return; }

  // 2026-08-03 整改（报告 3.7）：重命名由后端单事务完成（所有业务表 + 兼容 JSON + 列表原子改名），
  // 不再"读旧名数据→存新名"（旧方案中途失败会留半完成状态、旧名数据残留、重名账户复活）。
  var wasCurrent = targetName === currentAccount;
  var oldIdx = accounts.indexOf(targetName);
  if (oldIdx === -1) { showToast('找不到该账户'); return; }

  try {
    var rn = await window.accountNavApi.renameAccount(targetName, n);
    var rnBody = rn.payload;
    if (!rn.ok) { showToast('重命名失败：' + (rnBody.error || rn.status)); return; }
  } catch (e) { showToast('重命名失败：' + e.message); return; }

  accounts[oldIdx] = n;
  if (wasCurrent) {
    if (typeof window.invalidateSmartImportScope === 'function') window.invalidateSmartImportScope();
    currentAccount = n;
  }
  window.currentAccount = currentAccount; // 重命名后同步全局（当前账户名可能已变化）
  saveAccounts();

  if (wasCurrent) {
    data = await loadData(n); // 从新名下重新加载（数据已由后端原子改名）
    priceChangeMap = {};
  }
  renderAccountSelect();
  if (wasCurrent) renderAll();
  closeModal('modal-account');
  showToast('已重命名为「' + n + '」');
}

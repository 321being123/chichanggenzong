// shared/core-tables.js – 统计卡片/饼图/持仓表/交易表（原 core.js 拆分，全局作用域不变）
// 表头排序键盘可达：回车/空格触发与点击一致（2026-10-21 审查 U-10，覆盖全部 th.sortable）
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('keydown', function (e) {
    var th = e.target;
    if (!th || !th.classList || !th.classList.contains('sortable')) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      th.click();
    }
  });
}
// ===================== 统计卡片渲染 =====================

// 2026-11-22（#42）：估值不完整必须给出可核实原因，而不是只报“不完整”。
// 已确认收盘价（或所属市场交易时段内的实时价）才构成完整估值；历史账户价、导入派生价
// 虽可显示，但资格不可信，按类别和证券代码说明。逐只证券使用自己的预期收盘日，
// 不拿其它市场的日期代替。长列表截断为少量对象并标注剩余数量。
var VALUATION_GROUP_LIMIT = 3;

function valuationEsc(value) {
  var text = String(value == null ? '' : value);
  if (typeof escapeHtml === 'function') return escapeHtml(text);
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function valuationCodeOf(value) {
  var text = String(value == null ? '' : value);
  var index = text.indexOf('|');
  return index >= 0 ? text.slice(index + 1) : text;
}
function valuationSafeDate(value) {
  var text = String(value == null ? '' : value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}
function valuationGroupText(label, items, totalCount) {
  var count = totalCount == null ? items.length : Number(totalCount);
  if (!(count > 0)) return '';
  var shown = items.slice(0, VALUATION_GROUP_LIMIT);
  var remaining = Math.max(0, count - shown.length);
  return label + ' ' + count + ' 只' + (shown.length ? '：' + shown.join('、') : '') +
    (remaining > 0 ? ' 等 ' + remaining + ' 只' : '');
}
function valuationOnlyCloseUpdates(valuation) {
  var v = valuation || {};
  var codes = Array.isArray(v.untrustedCodes) ? v.untrustedCodes : [];
  var prices = v.prices || {};
  if (!codes.length || Number(v.missingCount) > 0 || (v.missing || []).length || (v.conflicts || []).length) return false;
  if ((v.reasonCodes || []).some(function (reason) {
    return reason !== 'price_date_before_expected_close' &&
      reason !== 'price_not_confirmed' &&
      reason !== 'price_manual_delisted';
  })) return false;
  return codes.every(function (code) {
    var status = prices[code] && prices[code].closeConfirmationStatus;
    return status === 'intraday_quote_pending' || status === 'close_updating' || status === 'close_price_missing';
  });
}

// #225：仅处于正常收盘价/实时行情更新期时，生成备注图标浮框说明（不直接平铺写入卡片正文中）。
function valuationCloseNoteText(valuation) {
  if (!valuationOnlyCloseUpdates(valuation)) return '';
  var v = valuation || {};
  var codes = Array.isArray(v.untrustedCodes) ? v.untrustedCodes : [];
  var prices = v.prices || {};
  var hasMissingClose = false;
  var hasIntradayPending = false;
  codes.forEach(function (code) {
    var status = prices[code] && prices[code].closeConfirmationStatus;
    if (status === 'close_price_missing') hasMissingClose = true;
    else if (status === 'intraday_quote_pending') hasIntradayPending = true;
  });
  if (hasMissingClose) return '今日收盘价暂缺，暂按最近收盘价计算，仅供参考';
  if (hasIntradayPending) return '行情更新中，暂按最近收盘价计算，仅供参考';
  return '今日收盘价更新中，暂按最近收盘价计算，仅供参考';
}

function canUseCloseUpdateAttribution(liveAttribution, valuation) {
  var today = todayCN();
  if (!valuationOnlyCloseUpdates(valuation)) return false;
  if (!liveAttribution || liveAttribution.currentDate !== today) return false;
  if (liveAttribution.totalChange == null || !Number.isFinite(Number(liveAttribution.totalChange))) return false;
  if (Array.isArray(liveAttribution.missingCodes) && liveAttribution.missingCodes.length > 0) return false;
  if (Array.isArray(liveAttribution.unqualifiedBasisCodes) && liveAttribution.unqualifiedBasisCodes.length > 0) return false;
  if (Array.isArray(liveAttribution.reasonCodes)) {
    for (var i = 0; i < liveAttribution.reasonCodes.length; i++) {
      if (liveAttribution.reasonCodes[i] !== 'current_valuation_incomplete') return false;
    }
  }
  return true;
}

function valuationCloseNoteIconHtml(valuation) {
  var text = valuationCloseNoteText(valuation);
  if (!text) return '';
  var esc = valuationEsc(text);
  return '<button type="button" class="stat-note-tip app-help" data-help-title="估值说明" data-help="' + esc +
    '" aria-label="' + esc + '">i</button>';
}

function valuationIncompleteText(valuation) {
  var v = valuation || {};
  if (v.complete !== false) return '';
  var prices = v.prices && typeof v.prices === 'object' ? v.prices : {};
  var reasonCodes = Array.isArray(v.reasonCodes) ? v.reasonCodes : [];
  var groups = [];
  var seen = new Set();
  var priceMissing = [];
  var fxMissing = [];
  (Array.isArray(v.missing) ? v.missing : []).forEach(function (row) {
    var code = valuationCodeOf(row && row.code);
    if (!code) return;
    var key = (row.market || '') + '|' + code;
    var isFx = row.reason === 'position_fx_missing' || row.reason === 'fx_rate_fallback';
    var missingGroup = isFx ? fxMissing : priceMissing;
    if (seen.has(key) || (!row.market && missingGroup.includes(code))) return;
    seen.add(key);
    missingGroup.push(code);
  });
  groups.push(valuationGroupText('缺价', priceMissing));
  // 只给出 fx_rate_fallback 而没有逐只清单时，仍标明汇率来源未确认，不把它说成股票缺价。
  groups.push(fxMissing.length ? valuationGroupText('港币汇率未确认', fxMissing)
    : (reasonCodes.indexOf('fx_rate_fallback') >= 0 ? '港币汇率未确认' : ''));

  var conflicts = [];
  (Array.isArray(v.conflicts) ? v.conflicts : []).forEach(function (row) {
    var code = valuationCodeOf(row && row.code);
    if (!code) return;
    var key = (row.market || '') + '|' + code;
    if (seen.has(key)) return;
    seen.add(key);
    var date = valuationSafeDate(row.date);
    conflicts.push(code + (date ? ' ' + date : ''));
  });
  groups.push(conflicts.length ? valuationGroupText('跨账户价格冲突', conflicts)
    : (reasonCodes.indexOf('cross_account_price_conflict') >= 0 ? '跨账户价格冲突' : ''));

  var stale = [];
  var awaitingClose = [];
  var missingClose = [];
  var failedClose = [];
  var awaitingQuote = [];
  var unconfirmed = [];
  (Array.isArray(v.untrustedCodes) ? v.untrustedCodes : []).forEach(function (key) {
    var code = valuationCodeOf(key);
    if (!code) return;
    var row = prices[key] || {};
    if (seen.has(key)) return;
    var date = valuationSafeDate(row.tradeDate);
    var expected = valuationSafeDate(row.expectedCloseDate);
    var isStale = row.quality === 'stale_reference' || row.priceKind === 'stale_close';
    var item = code + (date ? ' ' + date : '') + (expected ? '（应为 ' + expected + '）' : '');
    if (row.closeConfirmationStatus === 'intraday_quote_pending') awaitingQuote.push(item);
    else if (row.closeConfirmationStatus === 'close_updating') awaitingClose.push(item);
    else if (row.closeConfirmationStatus === 'close_price_missing') missingClose.push(item);
    else if (row.closeConfirmationStatus === 'close_update_failed') failedClose.push(item);
    else (isStale ? stale : unconfirmed).push(item);
  });
  var unconfirmedCount = Array.isArray(v.untrustedCodes) ? unconfirmed.length : Number(v.untrustedCount) || 0;
  // 服务端只统计资格不可信的价格数；历史价之外的派生/未核实参考价必须单列，不能都叫“历史价”。
  if (valuationOnlyCloseUpdates(v)) {
    if (missingClose.length) return '今日收盘价暂缺，按最近收盘价估算';
    return awaitingQuote.length ? '行情更新中，按最近收盘价估算' : '今日收盘价更新中，按最近收盘价估算';
  }
  groups.push(valuationGroupText('实时行情更新中', awaitingQuote));
  groups.push(valuationGroupText('今日收盘价更新中', awaitingClose));
  groups.push(valuationGroupText('今日收盘价暂缺', missingClose));
  groups.push(valuationGroupText('更新失败，今日收盘价未确认', failedClose));
  groups.push(valuationGroupText('未确认历史价', stale, stale.length));
  groups.push(valuationGroupText('未确认参考价', unconfirmed, unconfirmedCount));

  var present = groups.filter(Boolean);
  if (!present.length) {
    var missingCount = Number(v.missingCount) > 0 ? Number(v.missingCount) : 0;
    if (missingCount > 0) {
      present.push(missingCount + ' 只证券缺价或价格未确认');
    } else {
      present.push(reasonCodes.indexOf('cross_account_price_conflict') >= 0 ? '跨账户价格不一致' : '存在未核实的价格来源');
    }
  }
  return '估值不完整（' + present.join('；') + '）';
}

// ===== #125 / Item 02 总资产与个人金额显隐偏好（按登录主体隔离，实时联动表格与图表浮层） =====
var STATS_PRIVACY_KEY = 'portfolio.statsHidden';
function statsHidden() {
  if (typeof readPrivacy === 'function') return readPrivacy();
  try { return localStorage.getItem(STATS_PRIVACY_KEY) === '1'; } catch (e) { return false; }
}
function closeActivePrivacyPopovers() {
  try {
    if (typeof chartCategory !== 'undefined' && chartCategory && chartCategory.tooltip && typeof chartCategory.tooltip.setActiveElements === 'function') {
      chartCategory.tooltip.setActiveElements([], { x: 0, y: 0 });
      chartCategory.update('none');
    }
    if (typeof chartSubtype !== 'undefined' && chartSubtype && chartSubtype.tooltip && typeof chartSubtype.tooltip.setActiveElements === 'function') {
      chartSubtype.tooltip.setActiveElements([], { x: 0, y: 0 });
      chartSubtype.update('none');
    }
  } catch (_) {}
  try {
    var tips = document.querySelectorAll('.change-tip-popover, .stat-tip-popover, .app-help-popover');
    tips.forEach(function (node) { if (node && node.parentNode) node.parentNode.removeChild(node); });
  } catch (_) {}
}
function refreshPrivacyMountedViews() {
  closeActivePrivacyPopovers();
  if (typeof renderStats === 'function') renderStats();
  if (typeof renderTable === 'function') { try { renderTable(); } catch (_) {} }
  if (typeof renderHomeHoldings === 'function' && document.getElementById('home-holdings-body')) {
    try { renderHomeHoldings(); } catch (_) {}
  }
}
function toggleStatsPrivacy() {
  var next = !statsHidden();
  if (typeof setPrivacy === 'function') {
    setPrivacy(undefined, next);
  } else {
    try { localStorage.setItem(STATS_PRIVACY_KEY, next ? '1' : '0'); } catch (e) {}
  }
  refreshPrivacyMountedViews();
}
function applyStatsPrivacy() {
  var hidden = statsHidden();
  var btn = document.getElementById('stats-privacy-toggle');
  if (btn) {
    btn.textContent = hidden ? '🙈' : '👁';
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
      btn.setAttribute('aria-label', hidden ? '显示金额' : '隐藏金额');
      btn.setAttribute('title', hidden ? '显示金额' : '隐藏金额');
    }
  }
  if (!hidden) return;
  ['stat-total', 'stat-equity', 'stat-debt', 'stat-cash', 'stat-total-sub',
    'pnl-today', 'pnl-month', 'pnl-year', 'pnl-custom'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) {
      el.textContent = '****';
      if (typeof el.removeAttribute === 'function') {
        el.removeAttribute('title');
        el.removeAttribute('aria-label');
      }
    }
  });
  var change = document.getElementById('stat-change');
  if (change) {
    change.innerHTML = '<span>****</span>';
    if (typeof change.removeAttribute === 'function') change.removeAttribute('title');
  }
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('site:privacy-changed', function (ev) {
    if (ev && ev.detail && ev.detail.crossTab) refreshPrivacyMountedViews();
  });
  window.addEventListener('site:auth-changed', function () {
    refreshPrivacyMountedViews();
  });
}

// ===== #124 今日/本月/本年/可选区间盈亏 =====
var pnlCustomRange = { start: '', end: '' };

function pnlRows() {
  var rows = (typeof getPerformanceNavHistory === 'function')
    ? getPerformanceNavHistory()
    : (data.performanceHistory || data.navHistory || []);
  return (rows || []).filter(function (r) {
    return r && r.date && r.totalAsset != null && Number.isFinite(Number(r.totalAsset));
  }).map(function (r) {
    return {
      date: String(r.date).slice(0, 10),
      totalAsset: Number(r.totalAsset),
      // 区间收益率按净值比例计算（时间加权、剔除现金流影响），净值缺失时回退金额口径
      nav: (r.nav == null || !Number.isFinite(Number(r.nav))) ? null : Number(r.nav)
    };
  }).sort(function (a, b) { return a.date.localeCompare(b.date); });
}

function pnlExternalFlow(startDate, endDate) {
  return (data.cashFlows || []).filter(function (cf) {
    if (typeof NavMath === 'undefined' || !NavMath.isExternalTransfer(cf)) return false;
    var d = String(cf.date || '').slice(0, 10);
    return d > startDate && d <= endDate;
  }).reduce(function (sum, cf) { return sum + (Number(cf.amount) || 0); }, 0);
}

// 区间收益统一口径（线上反馈 #130）：收益页「累计收益」与盈亏概览「本月/本年/可选期间」共用.
//   基准 = 区间起点之前的最后一条净值快照（没有则退回区间第一条，并标 partial），
//          这样区间第一天当天的涨跌也计入，和"本月/本年至今"的直觉一致；
//   金额 = 期末总资产 − 基准总资产 − 区间净入金；
//   收益率 = 期末净值 ÷ 基准净值 − 1（时间加权，剔除出入金影响），净值缺失时回退金额口径。
function computePeriodReturn(startDate, endDate) {
  var rows = pnlRows();
  if (!rows.length) return { amount: null, reason: '暂无净值记录' };
  var baseRow = null, endRow = null, firstAfter = null;
  rows.forEach(function (r) {
    if (r.date <= endDate) endRow = r;
    // 区间起点用“起点之前的最后一个快照”作基准，使起始日当天的变化也计入区间。
    if (r.date < startDate) baseRow = r;
    else if (!firstAfter) firstAfter = r;
  });
  if (!endRow) return { amount: null, reason: '区间内无净值记录' };
  // 请求到今天但当天完整估值/净值尚未生成时：若仅处于正常收盘更新窗口且已有部分估值，暂按最近收盘价估算并标注。
  var today = todayCN();
  var fallbackEndTotal = null;
  var closeUpdateEstimated = false;
  var effectiveEndDate = endRow.date;
  if (endDate >= today && endRow.date < today) {
    fallbackEndTotal = (data && typeof data.totalAsset === 'number' && Number.isFinite(data.totalAsset))
      ? Number(data.totalAsset)
      : ((data && valuationOnlyCloseUpdates(data.valuation) && typeof data.totalAssetPartial === 'number' && Number.isFinite(data.totalAssetPartial))
        ? Number(data.totalAssetPartial)
        : null);
    if (fallbackEndTotal == null) return { amount: null, reason: '今日净值未就绪' };
    closeUpdateEstimated = true;
    effectiveEndDate = today;
  }
  var partial = false;
  if (!baseRow) { baseRow = firstAfter; partial = true; }
  if (!baseRow) return { amount: null, reason: '区间内无净值记录' };
  if (baseRow.date === effectiveEndDate) {
    return { amount: null, baseDate: baseRow.date, endDate: effectiveEndDate, partial: partial, reason: '区间内仅一条净值记录' };
  }
  if (baseRow.date > effectiveEndDate) return { amount: null, reason: '区间起点晚于终点' };
  var flow = pnlExternalFlow(baseRow.date, effectiveEndDate);
  var effectiveEndTotal = closeUpdateEstimated ? fallbackEndTotal : endRow.totalAsset;
  var amount = effectiveEndTotal - baseRow.totalAsset - flow;
  var pct = null;
  if (closeUpdateEstimated) {
    if (baseRow.nav != null && endRow.nav != null && baseRow.nav > 0 && endRow.totalAsset > 0) {
      var postFlow = pnlExternalFlow(endRow.date, today);
      var stepNav = endRow.nav * ((fallbackEndTotal - postFlow) / endRow.totalAsset);
      pct = Number.isFinite(stepNav) && stepNav > 0 ? (stepNav / baseRow.nav - 1) : null;
    } else {
      var estDenom = baseRow.totalAsset + flow;
      pct = estDenom > 0 ? amount / estDenom : null;
    }
  } else if (baseRow.nav != null && endRow.nav != null && baseRow.nav > 0) {
    pct = endRow.nav / baseRow.nav - 1;
  } else {
    var denom = baseRow.totalAsset + flow;
    pct = denom > 0 ? amount / denom : null;
  }
  return {
    amount: amount,
    pct: pct,
    baseDate: baseRow.date,
    endDate: effectiveEndDate,
    netFlow: flow,
    partial: partial,
    estimated: closeUpdateEstimated
  };
}

// 兼容入口：盈亏概览与收益页都走 computePeriodReturn，避免两套口径再次漂移
function computePnlBetween(startDate, endDate) {
  return computePeriodReturn(startDate, endDate);
}

var ATTRIBUTION_REASON_TEXT = {
  nav_saved_refresh_pending: '正在更新今日盈亏',
  attribution_refresh_failed: '净值已保存，盈亏更新失败',
  attribution_unavailable: '今日盈亏计算暂不可用',
  missing_exact_price_or_fx: '部分持仓价格或汇率缺失',
  basis_price_not_confirmed: '部分持仓的基准价格尚未确认',
  missing_trade_currency_settlement: '港股交易缺少人民币结算金额',
  fx_rate_fallback: '港币汇率暂未确认',
  not_enough_snapshots: '暂无可比较的历史净值',
  missing_nav_basis: '暂无可比较的历史净值',
  intermediate_market_calendar_unknown: '中间交易日历未知，暂无法计算',
  current_valuation_incomplete: '当前估值尚未完整',
};

function attributionReasonText(reason) {
  return ATTRIBUTION_REASON_TEXT[reason] || '今日归因未就绪';
}

function computeTodayPnl() {
  var live = data.navAttribution;
  var today = todayCN();
  if (live && live.complete === true && live.currentDate === today &&
      live.totalChange != null && Number.isFinite(Number(live.totalChange))) {
    var base = Number(live.previousTotalAsset);
    return {
      amount: Number(live.totalChange),
      pct: base > 0 ? Number(live.totalChange) / base : null,
      baseDate: live.previousDate || '',
      endDate: today
    };
  }
  if (canUseCloseUpdateAttribution(live, data && data.valuation)) {
    var estBase = Number(live.previousTotalAsset);
    return {
      amount: Number(live.totalChange),
      pct: estBase > 0 ? Number(live.totalChange) / estBase : null,
      baseDate: live.previousDate || '',
      endDate: today,
      estimated: true
    };
  }
  return { amount: null, reason: attributionReasonText(live && live.reason) };
}

function pnlCardHtml(id, label) {
  return '<div class="pnl-card"><div class="label">' + label + '</div>' +
    '<div class="value" id="' + id + '">—</div><div class="sub" id="' + id + '-sub"></div></div>';
}

function pnlValueText(result) {
  if (result.amount == null || !Number.isFinite(Number(result.amount))) return '—';
  var amount = Number(result.amount);
  // 不足一分的浮点残值按 0 显示，避免出现“-¥0.00”（线上反馈 #130）
  if (Math.abs(amount) < 0.005) amount = 0;
  return (amount > 0 ? '+' : '') + fmt(amount);
}

function pnlPctText(result) {
  if (result.pct == null || !Number.isFinite(Number(result.pct))) return '';
  var pct = Number(result.pct) * 100;
  return (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
}

function pnlColor(result) {
  if (result.amount == null || !Number.isFinite(Number(result.amount))) return 'var(--text-muted)';
  if (Number(result.amount) > 0) return 'var(--up)';
  if (Number(result.amount) < 0) return 'var(--down)';
  return 'var(--text-primary)';
}

function pnlSubText(result) {
  if (result.amount == null) return result.reason || '数据不足';
  var text = '自 ' + result.baseDate + ' 至 ' + result.endDate;
  if (result.partial) text += '（记录起点）';
  var pct = pnlPctText(result);
  if (pct) text += ' · ' + pct;
  if (result.estimated) text += '（暂按最近收盘价）';
  return text;
}

function pnlTodaySubText(result) {
  if (result.amount == null) return result.reason || '数据不足';
  var text = result.baseDate ? '对比 ' + result.baseDate : '';
  var pct = pnlPctText(result);
  if (pct) text += (text ? ' · ' : '') + pct;
  if (result.estimated) text += '（暂按最近收盘价）';
  return text;
}

function renderPnlOverview() {
  var container = document.getElementById('pnl-overview');
  if (!container || typeof container.querySelector !== 'function') return;
  var today = todayCN();
  // 线上反馈 #131：手动区间查询统一放到「收益 → 收益走势对比 → 自定义区间」，
  // 盈亏概览不再自带日期控件，只跟着那边的选择显示「可选期间盈亏」。
  var manualRange = (typeof returnsCustomRange !== 'undefined' && returnsCustomRange.start && returnsCustomRange.end)
    ? returnsCustomRange : null;
  if (manualRange) pnlCustomRange = { start: manualRange.start, end: manualRange.end };
  if (!container.querySelector('.pnl-card')) {
    container.innerHTML =
      '<div class="pnl-overview">' +
        '<div class="pnl-head"><h3>盈亏概览</h3><span class="pnl-note">按净值记录与外部资金流水估算，缺记录时显示 —</span></div>' +
        '<div class="pnl-cards">' +
          pnlCardHtml('pnl-today', '今日盈亏') +
          pnlCardHtml('pnl-month', '本月盈亏') +
          pnlCardHtml('pnl-year', '本年盈亏') +
          pnlCardHtml('pnl-custom', '可选期间盈亏') +
        '</div>' +
      '</div>';
  }

  var todayResult = computeTodayPnl();
  var monthResult = computePnlBetween(today.slice(0, 7) + '-01', today);
  var yearResult = computePnlBetween(today.slice(0, 4) + '-01-01', today);
  var customResult = manualRange
    ? computePnlBetween(manualRange.start, manualRange.end)
    : { amount: null, pct: null };
  // 反馈 #340：精简持仓首屏没有净值/现金流，盈亏概览先显示「正在加载」；读取失败可重试；
  // 不行把「还没加载」误报成「暂无净值记录」。
  // 反馈 F-04（第二轮）：完整收益数据未加载完成前，既不能显示「暂无净值记录」，也不能无入口地停在空白；
  // 加载中显示加载中，加载结束仍未完整（失败或重试耗尽）一律给出可重试提示。
  var pnlIncomplete = !!(data && typeof data === 'object' && data._fullDataLoaded === false);
  // 反馈 F-04（第三轮）：仍在后台重试（存在有效在途补读）时必须按加载中显示，不能因 data 被精简读取替换而提前报失败。
  var pnlPrimeActive = !!(typeof window !== 'undefined' && typeof window.pnlPrimeInFlight === 'function' && window.pnlPrimeInFlight());
  var pnlPriming = pnlIncomplete && (data._pnlPrimeLoading === true || pnlPrimeActive);
  var pnlPrimeFailed = pnlIncomplete && !pnlPriming && data._pnlPrimeFailed === true;
  [
    ['pnl-today', todayResult, pnlTodaySubText(todayResult)],
    ['pnl-month', monthResult, pnlSubText(monthResult)],
    ['pnl-year', yearResult, pnlSubText(yearResult)],
    ['pnl-custom', customResult, manualRange ? pnlSubText(customResult) : '在「收益 → 收益走势对比」里选自定义区间后显示']
  ].forEach(function (item) {
    var valueEl = document.getElementById(item[0]);
    var subEl = document.getElementById(item[0] + '-sub');
    if (valueEl) {
      valueEl.textContent = pnlPriming && item[0] !== 'pnl-custom' ? '…' : pnlValueText(item[1]);
      valueEl.style.color = pnlPriming && item[0] !== 'pnl-custom' ? '' : pnlColor(item[1]);
    }
    if (subEl) {
      if (pnlPriming && item[0] !== 'pnl-custom') {
        subEl.textContent = '正在加载收益数据…';
      } else if (pnlPrimeFailed && item[0] !== 'pnl-custom') {
        subEl.innerHTML = '收益数据加载失败 <button type="button" class="btn btn-outline btn-xs" data-act="retryPnlOverview">重试</button>';
      } else if (item[0] === 'pnl-today' && data && data.navAttribution && data.navAttribution.reason === 'attribution_refresh_failed') {
        subEl.innerHTML = valuationEsc(item[2]) + ' <button type="button" class="btn btn-outline btn-xs" data-act="retryNavAttribution">重试</button>';
      } else {
        subEl.textContent = item[2];
      }
    }
  });
  if (typeof applyStatsPrivacy === 'function') applyStatsPrivacy();
}

function queryPnlRange() {
  var startInput = document.getElementById('pnl-start');
  var endInput = document.getElementById('pnl-end');
  var start = startInput ? String(startInput.value || '') : '';
  var end = endInput ? String(endInput.value || '') : '';
  if (!start || !end) { showToast('请选择盈亏区间起止日期'); return; }
  if (start > end) { showToast('开始日期不能晚于结束日期'); return; }
  pnlCustomRange = { start: start, end: end };
  renderPnlOverview();
  applyStatsPrivacy();
}

function renderStats() {
  if (!data) return;
  var s = calcSummary();
  var container = document.getElementById('stats-container');
  if (!container) return;
  
  // 按服务端核验完整的当日归因显示真实涨跌；正常收盘更新窗口内也按最近收盘价计算并备注。
  var liveAttribution = data && data.navAttribution;
  var valuationIncomplete = Boolean(data && data.valuation && data.valuation.complete === false);
  var closeUpdateOnly = valuationIncomplete && valuationOnlyCloseUpdates(data && data.valuation);
  var changeAmt = 0, changePct = 0, hasChange = false, changeEstimated = false;
  if (liveAttribution && liveAttribution.complete === true && liveAttribution.currentDate === todayCN() && liveAttribution.totalChange != null && Number.isFinite(Number(liveAttribution.totalChange))) {
    changeAmt = Number(liveAttribution.totalChange);
    var attributionBase = Number(liveAttribution.previousTotalAsset);
    changePct = attributionBase > 0 ? (changeAmt / attributionBase * 100) : 0;
    hasChange = true;
  } else if (closeUpdateOnly && canUseCloseUpdateAttribution(liveAttribution, data && data.valuation)) {
    changeAmt = Number(liveAttribution.totalChange);
    var estAttributionBase = Number(liveAttribution.previousTotalAsset);
    changePct = estAttributionBase > 0 ? (changeAmt / estAttributionBase * 100) : 0;
    hasChange = true;
    changeEstimated = true;
  }
  
  // 首次渲染生成卡片结构
  if (!container.querySelector('.stat-card')) {
    container.innerHTML = 
      '<div class="stat-card">' +
        '<div class="stat-top">' +
          '<div><div class="label">总资产 <button type="button" id="stats-privacy-toggle" class="stat-privacy-toggle" data-act="toggleStatsPrivacy" aria-pressed="false" aria-label="隐藏金额" title="隐藏金额">👁</button><span id="stat-total-note" class="stat-total-note"></span></div><div class="value" id="stat-total"></div><div class="sub" id="stat-total-sub"></div><div class="sub u-fs-13" id="stat-change" ></div></div>' +
          '<div class="stat-icon icon-bg-blue">💰</div>' +
        '</div>' +
        '<div class="bar-wrap"><div class="bar-fill" id="bar-total" data-style="width:100%;background:#1a73e8;"></div></div>' +
      '</div>' +
      '<div class="stat-card">' +
        '<div class="stat-top">' +
          '<div><div class="label">股权资产</div><div class="value" id="stat-equity"></div><div class="sub" id="stat-equity-pct"></div></div>' +
          '<div class="stat-icon icon-bg-red">📈</div>' +
        '</div>' +
        '<div class="bar-wrap"><div class="bar-fill" id="bar-equity" data-style="width:0%;background:#d93025;"></div></div>' +
      '</div>' +
      '<div class="stat-card">' +
        '<div class="stat-top">' +
          '<div><div class="label">债权资产</div><div class="value" id="stat-debt"></div><div class="sub" id="stat-debt-pct"></div></div>' +
          '<div class="stat-icon icon-bg-orange">📊</div>' +
        '</div>' +
        '<div class="bar-wrap"><div class="bar-fill" id="bar-debt" data-style="width:0%;background:#e37400;"></div></div>' +
      '</div>' +
      '<div class="stat-card">' +
        '<div class="stat-top">' +
          '<div><div class="label">现金余额</div><div class="value" id="stat-cash"></div><div class="sub" id="stat-cash-pct"></div></div>' +
          '<div class="stat-icon icon-bg-green">💵</div>' +
        '</div>' +
        '<div class="bar-wrap"><div class="bar-fill" id="bar-cash" data-style="width:0%;background:#137333;"></div></div>' +
      '</div>';
  }
  
  // 更新数值
  var el = function(id) { return document.getElementById(id); };
  // 总资产对外只显示服务端同一批估值的金额；估值不完整时在金额正下方直接标注，
  // 不依赖“今日涨跌”浮框（归因不完整时那个浮框根本不会绑定）。
  // 服务端只在估值完整时给出 totalAsset；不完整时该字段为空，另有 totalAssetPartial。
  // 页面因此必须显式区分“完整金额”与“部分金额”，不能把部分金额当完整值展示。
  var completeTotal = (data && typeof data.totalAsset === 'number' && Number.isFinite(data.totalAsset)) ? Number(data.totalAsset) : null;
  var partialTotal = (data && typeof data.totalAssetPartial === 'number' && Number.isFinite(data.totalAssetPartial)) ? Number(data.totalAssetPartial) : null;
  var displayTotal = completeTotal != null ? completeTotal : (partialTotal != null ? partialTotal : s.total);
  if (el('stat-total')) {
    el('stat-total').textContent = (valuationIncomplete && completeTotal == null ? '≈ ' : '') + fmt(displayTotal);
    // 涨跌颜色
    if (hasChange) {
      var isUp = changeAmt >= 0;
      el('stat-total').style.color = isUp ? '#d93025' : '#137333';
    }
  }
  if (el('stat-total-note')) {
    el('stat-total-note').innerHTML = closeUpdateOnly ? valuationCloseNoteIconHtml(data.valuation) : '';
  }
  if (el('stat-total-sub')) {
    el('stat-total-sub').textContent = '持仓市值 ' + fmt(displayTotal - s.cash) + ' + 现金 ' + fmt(s.cash) +
      (valuationIncomplete && !closeUpdateOnly ? ' · ⚠ ' + valuationIncompleteText(data.valuation) : '');
  }
  if (el('stat-change')) {
    var scEl = el('stat-change');
    if (hasChange) {
      var arrow = changeAmt >= 0 ? '▲' : '▼';
      var color = changeAmt >= 0 ? '#d93025' : '#137333';
      scEl.innerHTML = '<span data-style="color:' + color + ';">' + (changeAmt === 0 ? '0' : arrow + ' ' + fmt(Math.abs(changeAmt)) + ' (' + (changeAmt >= 0 ? '+' : '') + changePct.toFixed(2) + '%)') + '</span>' +
        (changeEstimated ? '<span class="u-muted">（暂按最近收盘价）</span>' : '');
      // 悬浮浮框：分解今日涨跌（股价影响 + 汇率影响 + 计算过程）；隐私模式下不绑定。
      if (!statsHidden()) bindChangeTip(scEl, changeAmt, changePct);
      else scEl.innerHTML = '<span>****</span>';
    } else {
      scEl.textContent = '-';
      scEl.style.color = '';
      scEl.style.cursor = '';
      scEl.removeAttribute('tabindex');
      scEl.onmouseenter = null;
      scEl.onmouseleave = null;
      scEl.onclick = null;
      scEl.onfocus = null;
      scEl.onblur = null;
    }
  }
  if (el('stat-equity')) el('stat-equity').textContent = fmt(s.equityVal);
  if (el('stat-equity-pct')) el('stat-equity-pct').textContent = '占比 ' + fmtPct(s.equityPct);
  if (el('stat-debt')) el('stat-debt').textContent = fmt(s.debtVal);
  if (el('stat-debt-pct')) el('stat-debt-pct').textContent = '占比 ' + fmtPct(s.debtPct);
  if (el('stat-cash')) el('stat-cash').textContent = fmt(s.cash);
  if (el('stat-cash-pct')) el('stat-cash-pct').textContent = '占比 ' + fmtPct(s.cashPct) +
    (statsHidden() ? '' :
      (data.cashIncludesEstimates ? ' · 含现金收益估算 ' + fmt(data.cashEstimatedDelta) + ' 元' : '') +
      (data.cashIncomeState && data.cashIncomeState.pending && data.cashIncomeState.pending.length ? ' · ' + data.cashIncomeState.pending.length + '项待核验' : ''));
  if (el('bar-equity')) el('bar-equity').style.width = (s.equityPct * 100) + '%';
  if (el('bar-debt')) el('bar-debt').style.width = (s.debtPct * 100) + '%';
  if (el('bar-cash')) el('bar-cash').style.width = (s.cashPct * 100) + '%';
  renderPnlOverview();
  applyStatsPrivacy();
}

// 只统计两个日期之间（不含首尾）的有效交易日，避免把周末/休市日误当成漏算日。
function countTradingDaysBetween(start, end) {
  var a = String(start || '').slice(0, 10).split('-').map(Number);
  var b = String(end || '').slice(0, 10).split('-').map(Number);
  if (a.length !== 3 || b.length !== 3 || a.some(isNaN) || b.some(isNaN)) return null;
  var cursor = new Date(Date.UTC(a[0], a[1] - 1, a[2]));
  var target = new Date(Date.UTC(b[0], b[1] - 1, b[2]));
  if (!Number.isFinite(cursor.getTime()) || !Number.isFinite(target.getTime()) || cursor >= target) return 0;
  var count = 0;
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  while (cursor < target) {
    var day = cursor.getUTCDay();
    var date = cursor.toISOString().slice(0, 10);
    if (day !== 0 && day !== 6 && !(typeof isCnHoliday === 'function' && isCnHoliday(date))) count++;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
}

// 总资产今日涨跌浮框：分解「股价影响 + 汇率影响」并写出计算过程
function bindChangeTip(el, changeAmt, changePct) {
  if (!el) return;
  // 归因只使用后端统一计算结果，避免前端现金端公式制造未归因项。
  var attribution = data.navAttribution || { complete: false };
  var priceImpact = Number.isFinite(Number(attribution.priceImpact)) ? Number(attribution.priceImpact) : null;
  var fxImpact = Number.isFinite(Number(attribution.fxImpact)) ? Number(attribution.fxImpact) : null;
  var otherChange = Number.isFinite(Number(attribution.tradeImpact)) ? Number(attribution.tradeImpact) :
    (Number.isFinite(Number(attribution.ledgerChange)) ? Number(attribution.ledgerChange) : null);
  if(otherChange != null) otherChange += Number(attribution.cashIncomeImpact) || 0;
  var importBasisAdjustment = attribution.importBasisAdjustment == null ? null : Number(attribution.importBasisAdjustment);
  var snapshotDrift = attribution.complete && Number.isFinite(Number(attribution.snapshotDrift)) ? Number(attribution.snapshotDrift) : null;
  var authorityMode = attribution.authorityMode ? (data.totalAssetSource || 'system_calculated') : null;

  var tip = document.getElementById('stat-change-tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'stat-change-tip';
    tip.style.cssText = 'position:fixed;z-index:9999;display:none;max-width:380px;background:#1f2329;color:#e8eaed;padding:12px 14px;border-radius:8px;font-size:12px;line-height:1.7;box-shadow:0 6px 20px rgba(0,0,0,.35);white-space:normal;pointer-events:none;';
    document.body.appendChild(tip);
  }
  el.style.cursor = 'help';
  el.onmouseenter = function () {
    tip.innerHTML = buildChangeTipHtml(changeAmt, changePct, priceImpact, fxImpact, otherChange, importBasisAdjustment, snapshotDrift, authorityMode, !attribution.complete, attribution.missingCodes, attribution.reason, data.valuation, attribution);
    tip.style.display = 'block';
    var r = el.getBoundingClientRect();
    var left = r.left;
    if (left + 388 > window.innerWidth) left = Math.max(8, window.innerWidth - 388);
    tip.style.left = left + 'px';
    tip.style.top = (r.bottom + 8) + 'px';
  };
  el.onmouseleave = function () { tip.style.display = 'none'; };
  el.tabIndex = 0;
  el.onclick = function (event) { el.onmouseenter(); if (window.ChartInteraction) ChartInteraction.place(tip, event); };
  el.onfocus = el.onmouseenter;
  el.onblur = el.onmouseleave;

}

function buildChangeTipHtml(changeAmt, changePct, priceImpact, fxImpact, otherChange, importBasisAdjustment, snapshotDrift, authorityMode, attributionIncomplete, missingCodes, incompleteReason, valuationStatus, attributionMeta) {
  var sign = function (v) { return (v >= 0 ? '+' : '-') + fmt(Math.abs(v)); };
  var arrow = function (v) { return v >= 0 ? '▲' : '▼'; };
  var col = function (v) { return v >= 0 ? '#f28b82' : '#81c995'; }; // 红涨绿跌
  var impact = function (v) { return v == null ? '<span class="u-c-silver">—</span>' : '<span data-style="color:' + col(v) + ';">' + arrow(v) + ' ' + sign(v) + '</span>'; };
  var total = (changeAmt >= 0 ? '+' : '-') + fmt(Math.abs(changeAmt)) + ' (' + (changeAmt >= 0 ? '+' : '') + changePct.toFixed(2) + '%)';
  // 低于分币级别的残差属于浮点/四舍五入误差，不在浮框中制造噪音。
  var visibleDrift = snapshotDrift != null && Math.abs(snapshotDrift) >= 0.005 ? snapshotDrift : null;
  // 统一估值后不再存在双价格校准项：当前资产与涨跌必须指向同一批价格。
  // 价格证据不足时显式说明缺什么，而不是用一个无来源的校准金额把等式凑平。
  var valuationIncomplete = valuationStatus && valuationStatus.complete === false;
  var html = '' +
    '<div data-style="font-weight:600;margin-bottom:6px;">总资产今日涨跌：<span data-style="color:' + col(changeAmt) + ';">' + arrow(changeAmt) + ' ' + total + '</span></div>' +
    '<div class="u-divider-dark">' +
      '<div>股价/债价涨跌影响：' + impact(priceImpact) + '</div>' +
      '<div class="u-badge-hint">各持仓（今价−昨价）×数量×基准汇率，仅反映价格变动</div>' +
      '<div>汇率影响：' + impact(fxImpact) + '</div>' +
      '<div class="u-badge-hint">港股今价 ×（当前汇率−基准汇率），反映港币兑人民币波动</div>';
  if (attributionMeta && Number(attributionMeta.previousRate) > 0 && Number(attributionMeta.currentRate) > 0) {
    var prevRate = Number(attributionMeta.previousRate);
    var curRate = Number(attributionMeta.currentRate);
    var rateDiffPct = (curRate / prevRate - 1) * 100;
    html += '<div class="u-badge-hint">基准汇率 ' + prevRate.toFixed(6) + ' · 当前汇率 ' + curRate.toFixed(6) +
      ' · 变化 ' + (rateDiffPct >= 0 ? '+' : '') + rateDiffPct.toFixed(4) + '%' +
      (attributionMeta.previousDate ? ' · 基准日期 ' + valuationEsc(attributionMeta.previousDate) : '') + '</div>';
  }
  if (otherChange != null) {
    html += '<div>其他变动：<span data-style="color:' + col(otherChange) + ';">' + arrow(otherChange) + ' ' + sign(otherChange) + '</span></div>' +
      '<div class="u-badge-hint">当日买卖、数量变化、外部入出金及分红/逆回购收益（可能含估算）</div>';
  }
  if (importBasisAdjustment != null && Number.isFinite(importBasisAdjustment)) {
    html += '<div>导入口径切换差异：<span data-style="color:#fbbc04;">' + sign(importBasisAdjustment) + '</span></div>' +
      '<div class="u-badge-hint">导入当天使用券商持仓总值；从本日开始改用系统价格、数量和汇率计算。该差异通常来自汇率或收盘价更新时间不同，仅在首次切换时说明，后续不再保留。</div>';
  }
  if (valuationIncomplete) {
    var closeUpdateOnly = valuationOnlyCloseUpdates(valuationStatus);
    html += '<div class="' + (closeUpdateOnly ? 'u-badge-hint' : 'u-badge-warn') + '">当前' +
      valuationEsc(valuationIncompleteText(valuationStatus)) +
      (closeUpdateOnly ? '。</div>' : '；总资产为可用部分金额，不是完整精确值。</div>') +
      '<div class="u-badge-hint">只有已确认收盘价，或所属市场交易时段内的实时价，才计入完整估值。</div>';
  }
  if (authorityMode) {
    html += '<div class="u-badge-warn">' + (authorityMode === 'broker_exact'
      ? '当前为导入日，账户总资产和现金采用券商导入值。'
      : '现金从最近券商导入余额续算；持仓市值已完全按系统价格、数量和汇率计算，不保留导入差额。') + '</div>';
  }
  var unqCodes = attributionMeta && Array.isArray(attributionMeta.unqualifiedBasisCodes) ? attributionMeta.unqualifiedBasisCodes : [];
  if (attributionIncomplete) {
    var reasonText = attributionReasonText(incompleteReason);
    html += '<div class="u-badge-warn">' + valuationEsc(reasonText) + '；以下仅显示已有完整数据的标的，合计暂不闭合。</div>';
    if (Array.isArray(missingCodes) && missingCodes.length) {
      html += '<div class="u-badge-warn">缺失标的：' + missingCodes.slice(0, 12).map(valuationEsc).join('、') + (missingCodes.length > 12 ? ' 等' : '') + '</div>';
    }
    if (unqCodes.length) {
      html += '<div class="u-badge-warn">基准待核对标的：' + unqCodes.slice(0, 12).map(valuationEsc).join('、') + (unqCodes.length > 12 ? ' 等' : '') + '</div>';
    }
  }
  if (attributionIncomplete) {
    html += '<div class="u-divider-dark">合计：<span data-style="color:' + col(changeAmt) + ';">' + sign(changeAmt) + '</span>（归因不完整，未进行明细加总）</div>';
  } else {
    html += '<div class="u-divider-dark">合计 = 股价影响 + 汇率影响' + (otherChange != null ? ' + 其他变动' : '') + (importBasisAdjustment != null ? ' + 导入口径切换差异' : '') + (visibleDrift != null ? ' + 未归因差额' : '') + ' = <span data-style="color:' + col(changeAmt) + ';">' + sign(changeAmt) + '</span></div>';
  }
  if (visibleDrift != null) {
    html += '<div class="u-badge-warn">未归因差额：' + sign(visibleDrift) + '（请检查行情、汇率或账本数据）</div>';
  }
  var groupHint = (typeof getAmountGroupSize === 'function' && Number(getAmountGroupSize()) === 4)
    ? '万分位（每4位分隔，如 1,2345.67）'
    : '千分位（每3位分隔，如 12,345.67）';
  html += '</div>' +
    '<div data-style="color:#9aa0a6;font-size:11px;margin-top:6px;">当前金额显示：' + valuationEsc(groupHint) + '，可在「个人中心 → 金额显示设置」调整。</div>' +
    '<div data-style="color:#9aa0a6;font-size:11px;margin-top:2px;">' + (attributionIncomplete
      ? '注：当前缺少上一基准日的完整行情或汇率，暂不拆分价格/汇率影响。'
      : '注：股价影响按基准汇率算、汇率影响按今价×汇率差算，两者相加正好等于港股市值变动，不再有交叉项残差。「基准汇率」指上一条已核验快照采用的港币汇率。') + '</div>';
  return html;
}

// ===================== 饼图渲染 =====================

let chartCategory = null;
let chartSubtype = null;

function renderCharts() {
  try {
    const s = calcSummary();
    const chartEl = document.getElementById('chart-category');
    if (!chartEl) return;
    if (typeof Chart === 'undefined') return;
    const ctx1 = chartEl.getContext('2d');
    if (chartCategory) chartCategory.destroy();
  // 类别饼图：动态聚合持仓类型 + 现金归入其类型
  var typeMap = {};
  data.positions.forEach(p => {
    var mv = getMarketValue(p);
    var key = p.type || '其他';
    typeMap[key] = (typeMap[key] || 0) + mv;
  });
  // 现金归入其类型
  var cashAmt = Number(data.cash) || 0;
  if (cashAmt > 0) {
    var ct = data.cashType || '现金';
    typeMap[ct] = (typeMap[ct] || 0) + cashAmt;
  }
  var typeLabels = Object.keys(typeMap);
  var typeValues = typeLabels.map(k => typeMap[k]);
  var th = (typeof window !== 'undefined' && window.SiteChartTheme) ? window.SiteChartTheme.get() : null;
  var typeColors = th
    ? [th.chart5, th.chart1, th.down, th.chart2, th.chart4, th.chart6]
    : ['#ef4444', '#2563eb', '#059669', '#f59e0b', '#8b5cf6', '#06b6d4'];

  chartCategory = new Chart(ctx1, {
    type: 'doughnut',
    data: {
      labels: typeLabels,
      datasets: [{
        data: typeValues,
        backgroundColor: typeColors.slice(0, typeLabels.length),
        borderWidth: 3,
        borderColor: '#fff',
        hoverOffset: 8
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '60%',
      plugins: {
        legend: {
          position: 'bottom',
          labels: {
            padding: 14,
            font: { size: 12, weight: '500' },
            usePointStyle: true,
            pointStyle: 'circle'
          }
        },
        tooltip: appChartTooltip({
          callbacks: {
            label: function (ctx) {
              var v = ctx.raw;
              var p = s.total > 0 ? (v / s.total * 100).toFixed(1) : 0;
              var amountText = statsHidden() ? '****' : fmt(v);
              return ' ' + ctx.label + ': ' + amountText + ' (' + p + '%)';
            }
          }
        })
      }
    }
  });

  // 细类饼图
  const subtypeMap = {};
  data.positions.forEach(p => {
    const mv = getMarketValue(p);
    const key = p.subtype || (p.type === '股权' ? '股权' : '债权');
    subtypeMap[key] = (subtypeMap[key] || 0) + mv;
  });
  // 现金归入其细类
  if (cashAmt > 0) {
    var cs = data.cashSubtype || '现金';
    subtypeMap[cs] = (subtypeMap[cs] || 0) + cashAmt;
  }
  const subtypeLabels = Object.keys(subtypeMap);
  const subtypeValues = subtypeLabels.map(k => subtypeMap[k]);
  const subtypeColors = th
    ? [th.chart5, th.chart1, th.down, th.chart2, th.chart4, th.chart6, th.up, th.primary]
    : ['#ef4444', '#2563eb', '#059669', '#f59e0b', '#8b5cf6', '#06b6d4', '#dc2626', '#1d4ed8'];

  const ctx2 = document.getElementById('chart-subtype').getContext('2d');
  if (chartSubtype) chartSubtype.destroy();
  chartSubtype = new Chart(ctx2, {
    type: 'doughnut',
    data: {
      labels: subtypeLabels,
      datasets: [{
        data: subtypeValues,
        backgroundColor: subtypeColors.slice(0, subtypeLabels.length),
        borderWidth: 3,
        borderColor: '#fff',
        hoverOffset: 8
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '60%',
      plugins: {
        legend: {
          position: 'bottom',
          labels: {
            padding: 14,
            font: { size: 12, weight: '500' },
            usePointStyle: true,
            pointStyle: 'circle'
          }
        },
        tooltip: appChartTooltip({
          callbacks: {
            label: function (ctx) {
              const p = s.total > 0 ? (ctx.raw / s.total * 100).toFixed(1) : 0;
              const amountText = statsHidden() ? '****' : fmt(ctx.raw);
              return ' ' + ctx.label + ': ' + amountText + ' (' + p + '%)';
            }
          }
        })
      }
    }
  });
  } catch(e) {}
}

// ===================== 持仓表格渲染 =====================

// 排序状态（全局）
let sortState = { col: null, dir: 'asc' };
// 筛选状态（全局）
let filterState = { type: '', market: '', subtype: '' };

function getPositionTodayChange(position) {
  // 休市显示零价格变动；不覆盖原报价，也不把盘前/午休/收盘当成休市日。
  var today = todayCN();
  var snapshot = typeof marketStateSnapshot !== 'undefined' ? marketStateSnapshot : null;
  var market = typeof marketForPosition === 'function' ? marketForPosition(position) : null;
  var state = snapshot && snapshot.businessDate === today && snapshot.markets && snapshot.markets[market];
  var isUs = (typeof classifyCode !== 'undefined' && classifyCode.isUsMarketOrSubtype)
    ? classifyCode.isUsMarketOrSubtype(position)
    : (position.market === '美股' || position.subtype === '美股');
  if (!isUs && state && state.businessDate === today && state.status === 'closed') return 0;
  return priceChangeMap[position.code];
}

function getTodayProfit(position, overrideRate) {
  // 持仓表的“今日盈亏”必须对应行情的今日涨跌；previousPriceMap 是净值归因基准价，
  // 可能是上一条净值快照日，不能拿来代替今日昨收价。
  var change = getPositionTodayChange(position);
  var price = Number(position.price);
  if (change == null || !(price > 0) || change <= -100) return null;
  var previousClose = price / (1 + change / 100);
  // 默认用今日汇率；浮框拆分「股价影响」时传入昨日快照汇率(overrideRate)，
  // 使「股价影响 + 汇率影响」精确等于港股市值变动，消除价格×汇率交叉项残差
  var isHk = (typeof classifyCode !== 'undefined' && classifyCode.isHkMarketOrSubtype)
    ? classifyCode.isHkMarketOrSubtype(position)
    : (position.market === '港股' || position.subtype === '港股');
  var exchangeRate = isHk
    ? (overrideRate != null ? overrideRate : (Number(data.hkRate) || 0.868))
    : 1;
  return (price - previousClose) * (Number(position.quantity) || 0) * exchangeRate;
}

// 估值列颜色（与可转债估值页一致，bond-valuation.css 已加载）
var POS_EVAL_CLASS = { '低估': 'val-low', '偏低估': 'val-low2', '合理': 'val-mid', '偏高估': 'val-high1', '高估': 'val-high', '风险折价': 'val-risk', '数据不足': 'val-none' };
var POS_SUBTYPE_CLASS = { '股票': 'pos-subtype-sh', '沪市': 'pos-subtype-sh', '深市': 'pos-subtype-sz', '京市': 'pos-subtype-bj', '港股': 'pos-subtype-hk', '美股': 'pos-subtype-us', '可转债': 'pos-subtype-cb', '信用债': 'pos-subtype-credit', 'ETF': 'pos-subtype-fund', 'LOF': 'pos-subtype-fund', '基金/ETF': 'pos-subtype-fund', '债券基金': 'pos-subtype-credit' };
var POSITION_PRICE_QUALITY_TEXT = { stale_reference: '历史价未确认', derived_reference: '导入派生价', unverified_reference: '未核实价', legacy_unverified: '遗留价未确认', manual_delisted: '退市固定价' };
function getPositionTrendClass(value, hasData, zeroIsPositive) {
  if (!hasData) return 'muted-cell';
  if (zeroIsPositive && Number(value) === 0) return 'positive';
  return Number(value) > 0 ? 'positive' : (Number(value) < 0 ? 'negative' : '');
}

// 点击持仓代码/名称 → 进入对应股票或可转债的证券分析
// U-15c：原内联多语句事件抽为具名函数
function resetPositionFilters() { filterState = { type: "", market: "", subtype: "" }; renderPositionsTable("positions-table"); renderPositionsTable("topn-table"); }

function openPositionAnalysis(code) {
  if (!code) return;
  switchMain('stock-analysis');
  setTimeout(function () {
    if (typeof securityAnalysisSelect === 'function') securityAnalysisSelect(code);
  }, 100);
}

// 点击估值标签 → 进入该可转债的估值详情页
function openPositionValuation(code) {
  if (!code) return;
  switchMain('bond-safety');
  if (typeof switchBondSub === 'function') switchBondSub('valuation');
  setTimeout(function () {
    if (typeof openBondValDetail === 'function') openBondValDetail(code);
  }, 120);
}

// 持仓代码转估值库格式（6位 → 带后缀，如 113050 → 113050.SH）；取不到市场就用原代码兜底
function positionCodeFull(code) {
  try {
    var info = classifyCode(code);
    if (info && info.market) return code + '.' + info.market.toUpperCase();
  } catch (e) {}
  return code;
}

// 可转债持仓显示估值标签 + 分位（可点击进详情）；其他持仓或查不到显示 —
function getValuationCell(position) {
  if (position.subtype !== '可转债') return '<td class="text-center muted-cell">—</td>';
  var vm = (data && data.valuation_map) || {};
  var v = vm[position.code];
  if (!v || !v.eval_class) return '<td class="text-center muted-cell">—</td>';
  var cls = POS_EVAL_CLASS[v.eval_class] || '';
  var pct = (v.percentile != null && Number.isFinite(Number(v.percentile))) ? ' ' + Number(v.percentile).toFixed(0) + '%' : '';
  return '<td class="text-center"><a href="javascript:void(0)" class="pos-link" title="查看估值详情" data-act="openPositionValuation" data-arg1="' + escapeHtml(positionCodeFull(position.code)) + '"><span class="' + cls + '">' + escapeHtml(v.eval_class) + pct + '</span></a></td>';
}

function setSort(col) {
  if (sortState.col === col) {
    sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
  } else {
    sortState.col = col;
    sortState.dir = 'asc';
  }
  renderPositionsTable('positions-table');
  renderPositionsTable('topn-table');
}

function setFilter(type, val) {
  if (val === undefined && this && typeof this.value === 'string') {
    val = this.value;
  }
  filterState[type] = val || '';
  renderPositionsTable('positions-table');
  renderPositionsTable('topn-table');
}

// 兼容旧页面调用名：持仓表的吸顶表头已统一交给 BusinessTable。
function positionListBuildFloatingHead() { if (window.BusinessTable) window.BusinessTable.sync(); }

function renderPositionsTable(targetId, limit) {
  const el = document.getElementById(targetId);
  if (!el) return;
  const activePositions = (data.positions || []).filter(function(p) { return Number(p.quantity) > 0; });
  let list = [...activePositions];

  // 筛选（仅全量表格，topN 不筛选）
  var posMarketOf = function (p) {
    return (typeof classifyCode !== 'undefined' && classifyCode.normalizeMarketLabel)
      ? classifyCode.normalizeMarketLabel(p.market, p.subtype, p.code)
      : (p.market || '');
  };
  var posSubtypeOf = function (p) {
    return (typeof classifyCode !== 'undefined' && classifyCode.normalizeSubtype)
      ? classifyCode.normalizeSubtype(p.subtype)
      : (p.subtype || '');
  };
  if (!limit) {
    if (filterState.type) list = list.filter(p => p.type === filterState.type);
    if (filterState.market) list = list.filter(p => posMarketOf(p) === filterState.market);
    if (filterState.subtype) list = list.filter(p => posSubtypeOf(p) === filterState.subtype);
  }

  // 排序
  if (sortState.col) {
    const col = sortState.col;
    list.sort((a, b) => {
      let va, vb;
      if (col === 'xh') { va = list.indexOf(a); vb = list.indexOf(b); }
      else if (col === 'code') { va = a.code || ''; vb = b.code || ''; }
      else if (col === 'name') { va = a.name || ''; vb = b.name || ''; }
      else if (col === 'price') { va = a.price || 0; vb = b.price || 0; }
      else if (col === 'qty') { va = a.quantity || 0; vb = b.quantity || 0; }
      else if (col === 'mv') {
        va = getMarketValue(a);
        vb = getMarketValue(b);
      }
      else if (col === 'pct') {
        const t = calcSummary().total;
        va = t > 0 ? getMarketValue(a) / t : 0;
        vb = t > 0 ? getMarketValue(b) / t : 0;
      }
      else if (col === 'type') { va = a.type || ''; vb = b.type || ''; }
      else if (col === 'market') { va = posMarketOf(a); vb = posMarketOf(b); }
      else if (col === 'subtype') { va = posSubtypeOf(a); vb = posSubtypeOf(b); }
      else if (col === 'chg') {
        va = getPositionTodayChange(a) != null ? getPositionTodayChange(a) : -999;
        vb = getPositionTodayChange(b) != null ? getPositionTodayChange(b) : -999;
      }
      else if (col === 'todayProfit') {
        va = getTodayProfit(a);
        vb = getTodayProfit(b);
        if (va == null || vb == null) {
          if (va == null && vb == null) return 0;
          return va == null ? 1 : -1;
        }
      }
      const cmp = typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb));
      return sortState.dir === 'asc' ? cmp : -cmp;
    });
  }

  // limit 截取（用于总览页 topN，只读展示）
  if (limit) list = list.slice(0, limit);

  var cashAmt = Number(data.cash) || 0;
  if (list.length === 0 && cashAmt <= 0) {
    el.innerHTML = '<div class="empty-state"><div class="icon">📭</div><p>暂无持仓数据' +
      (filterState.type || filterState.subtype ? '（筛选条件下无结果）' : '') +
      '</p></div>';
    return;
  }

  // 筛选栏（仅全量表格）
  let filterBar = '';
  if (!limit) {
    const types = [...new Set(activePositions.map(p => p.type).filter(Boolean))];
    const markets = [...new Set(activePositions.map(posMarketOf).filter(Boolean))];
    const subtypes = [...new Set(activePositions.map(posSubtypeOf).filter(Boolean))];
    filterBar = '<div class="filter-bar">' +
      '<span class="filter-label">筛选:</span>' +
      '<select data-act="setFilter" data-arg1="type">' +
      '<option value="">全部类型</option>' +
      types.map(t => '<option value="' + escapeHtml(t) + '"' + (filterState.type === t ? ' selected' : '') + '>' + escapeHtml(t) + '</option>').join('') +
      '</select>' +
      '<select data-act="setFilter" data-arg1="market">' +
      '<option value="">全部市场</option>' +
      markets.map(m => '<option value="' + escapeHtml(m) + '"' + (filterState.market === m ? ' selected' : '') + '>' + escapeHtml(m) + '</option>').join('') +
      '</select>' +
      '<select data-act="setFilter" data-arg1="subtype">' +
      '<option value="">全部细类</option>' +
      subtypes.map(s => '<option value="' + escapeHtml(s) + '"' + (filterState.subtype === s ? ' selected' : '') + '>' + escapeHtml(s) + '</option>').join('') +
      '</select>' +
      ((filterState.type || filterState.market || filterState.subtype)
        ? '<button class="btn btn-outline btn-sm" data-act="resetPositionFilters">清除筛选</button>'
        : '') +
      '<span class="u-c-muted">' + list.length + ' / ' + activePositions.length + ' 只</span>' +
      '<button class="btn btn-outline btn-sm filter-bar-btn u-ml-auto" data-act="exportToExcel">导出 Excel</button>' +
      '</div>';
  }

  var html = filterBar + '<div class="biz-table-scroll position-list-scroll"><table class="biz-table positions-data-table position-list-table"><thead><tr>' +
    '<th class="sortable pos-index-col" data-act="setSort" data-arg1="xh">序号' + sortArrow('xh') + '</th>' +
    '<th class="sortable" data-act="setSort" data-arg1="code">代码' + sortArrow('code') + '</th>' +
    '<th class="sortable" data-act="setSort" data-arg1="name">名称' + sortArrow('name') + '</th>' +
    '<th class="text-right sortable" data-act="setSort" data-arg1="price">现价' + sortArrow('price') + '</th>' +
    '<th class="text-right sortable pos-chg-col" data-act="setSort" data-arg1="chg">涨跌' + sortArrow('chg') + '</th>' +
    '<th class="sortable" data-act="setSort" data-arg1="todayProfit">今日盈亏（元）' + sortArrow('todayProfit') + '</th>' +
    '<th class="text-right sortable" data-act="setSort" data-arg1="qty">数量' + sortArrow('qty') + '</th>' +
    '<th class="text-right sortable" data-act="setSort" data-arg1="mv">市值' + sortArrow('mv') + '</th>' +
    '<th class="text-right sortable" data-act="setSort" data-arg1="pct">比例' + sortArrow('pct') + '</th>' +
    '<th class="sortable" data-act="setSort" data-arg1="type">类型' + sortArrow('type') + '</th>' +
    '<th class="sortable" data-act="setSort" data-arg1="market">市场' + sortArrow('market') + '</th>' +
    '<th class="sortable" data-act="setSort" data-arg1="subtype">细类' + sortArrow('subtype') + '</th>' +
    '<th class="text-center pos-valuation-col">估值</th>' +
    (limit ? '' : '<th class="text-center">操作</th>') +
    '</tr></thead><tbody>';

  const total = calcSummary().total;
  list.forEach((p, idx) => {
    const mv = getMarketValue(p);
    const pct = total > 0 ? (mv / total * 100).toFixed(2) : 0;
    const typeTag = getTypeTag(p.type);
    const marketLabel = posMarketOf(p);
    const marketTag = typeof getMarketTag === 'function' ? getMarketTag(marketLabel) : escapeHtml(marketLabel || '-');
    const subtypeLabel = posSubtypeOf(p);
    const subtypeTag = getSubtypeTag(subtypeLabel);

    // F-04/F-09：身份冲突优先级最高，且按具体原因区分文案（名称冲突 / 主档缺失 / 身份待确认）。
    var IDENTITY_MISSING_LABELS = {
      identity_conflict: { title: '持仓名称与主档不一致，请编辑核对名称', aria: '身份冲突，名称与主档不一致', note: '名称与主档不一致' },
      identity_master_missing: { title: '暂无对应市场证券主档资料，暂不计价', aria: '暂无对应市场证券资料', note: '暂无对应市场证券资料' },
      identity_ambiguous: { title: '存在多条候选证券，身份待确认', aria: '证券身份待确认', note: '证券身份待确认' },
    };
    var hasCachedPrice = p.price != null && p.price > 0;
    var identityMeta = !hasCachedPrice ? (IDENTITY_MISSING_LABELS[p.priceMissingReason] || null) : null;
    var isIdentityConflict = Boolean(identityMeta);
    var todayChange = isIdentityConflict ? null : getPositionTodayChange(p);
    var hasRealTime = !isIdentityConflict && todayChange !== undefined && todayChange !== null;

    var priceClass = isIdentityConflict ? 'muted-cell' : getPositionTrendClass(priceChangeMap[p.code], hasCachedPrice && hasRealTime);
    var chgClass = 'muted-cell';
    var chgText = '-';
    if (hasRealTime) {
      var chgVal = Number(todayChange.toFixed(2));
      chgClass = getPositionTrendClass(chgVal, true, true);
      chgText = chgVal != null
        ? (chgVal > 0 ? '+' : '') + chgVal.toFixed(2) + '%'
        : '--';
    }

    // 价格显示：有缓存价就显示，身份冲突给出明确核对提示，其余无任何数据才显示 ⟳（审查 U-6：状态不依赖悬停，补可见短文案）
    var priceCurrency = marketLabel === '港股' ? 'HK$' : (marketLabel === '美股' ? 'US$' : '¥');
    var priceDisplay = hasCachedPrice
      ? priceCurrency + Number(p.price).toFixed(3)
      : (isIdentityConflict
        ? '<span class="muted-cell pos-price-conflict" title="' + valuationEsc(identityMeta.title) + '" aria-label="' + valuationEsc(identityMeta.aria) + '">⚠ 待核对</span>'
        : '<span class="muted-cell" title="无价格数据" aria-label="无价格数据">⟳ 无价</span>');
    // 2026-11-22（#42）& #311：明确标识午间休市、收盘待确认、今日收盘、身份冲突与行情暂不可用。
    var priceNoteDate = hasCachedPrice ? valuationSafeDate(p.priceTradeDate) : '';
    var closeStatus = p.closeConfirmationStatus;
    var priceKind = p.priceKind;
    var closeNote = closeStatus === 'intraday_quote_pending' ? '昨收 · 行情更新中'
      : closeStatus === 'close_updating' ? (priceKind === 'after_close_pending' ? '收盘待确认' : '昨收 · 今日收盘价更新中')
      : closeStatus === 'close_price_missing' ? (priceKind === 'after_close_pending' ? '收盘待确认 · 正式价暂缺' : '昨收 · 今日收盘价暂缺')
      : closeStatus === 'close_update_failed' ? (priceKind === 'after_close_pending' ? '收盘待确认 · 更新失败' : '昨收 · 今日收盘价未确认') : '';
    var closeNoteClass = ['intraday_quote_pending', 'close_updating', 'close_price_missing'].includes(closeStatus) ? ' pos-price-note-neutral' : '';
    var stageNote = '';
    var stageNoteClass = ' pos-price-note-neutral';
    if (isIdentityConflict) {
      stageNote = identityMeta.note;
      stageNoteClass = '';
    } else if (hasCachedPrice) {
      if (priceKind === 'intraday_last') {
        stageNote = '午间休市';
      } else if (priceKind === 'after_close_pending') {
        stageNote = closeNote || '收盘待确认';
        stageNoteClass = closeStatus === 'close_update_failed' ? '' : ' pos-price-note-neutral';
      } else if (p.priceQuality && p.priceQuality !== 'confirmed' && p.priceQuality !== 'candidate') {
        if (p.priceQuality === 'manual_delisted') {
          var delistedConflict = Boolean(data && data.navAttribution && Array.isArray(data.navAttribution.unqualifiedBasisCodes) && data.navAttribution.unqualifiedBasisCodes.includes(p.code));
          stageNote = delistedConflict ? '固定价待核对' : '退市固定价';
          stageNoteClass = delistedConflict ? '' : ' pos-price-note-neutral';
          p._delistedTip = delistedConflict
            ? '该证券历史价格与当前固定价存在差异，收益计算基准待核对。'
            : '该证券已退市，当前按固定价格计入总资产，不提供实时涨跌和当日行情盈亏。';
        } else {
          stageNote = closeNote || (priceKind === 'stale_close' ? '行情暂不可用' : (POSITION_PRICE_QUALITY_TEXT[p.priceQuality] || '未确认价'));
          stageNoteClass = closeNoteClass;
        }
      }
    }
    var priceNote = stageNote
      ? '<small class="pos-price-note' + stageNoteClass + '"' + (p._delistedTip ? ' title="' + valuationEsc(p._delistedTip) + '" aria-label="' + valuationEsc(p._delistedTip) + '"' : '') + '>' + priceNoteDate +
        (priceNoteDate ? ' ' : '') + valuationEsc(stageNote) + '</small>'
      : '';
    var chgDisplay = isIdentityConflict
      ? '<span class="muted-cell">--</span>'
      : (hasRealTime
        ? chgText
        : (hasCachedPrice ? '<span class="muted-cell">--</span>' : '<span class="muted-cell data-pending" title="无涨跌数据" aria-label="无涨跌数据">⟳ 无跌</span>'));
    var todayProfit = isIdentityConflict ? null : getTodayProfit(p);
    var displayedProfit = todayProfit == null ? null : Number(todayProfit.toFixed(2));
    var todayProfitDisplay = todayProfit == null
      ? '<span class="muted-cell">--</span>'
      : (displayedProfit > 0 ? '+' : '') + fmt(displayedProfit);
    var todayProfitClass = isIdentityConflict ? 'muted-cell' : getPositionTrendClass(displayedProfit, todayProfit != null, true);
    var mvDisplay = isIdentityConflict ? '<span class="muted-cell">--</span>' : fmt(mv);
    var pctDisplay = isIdentityConflict ? '<span class="muted-cell">--</span>' : (pct + '%');

    html += '<tr>' +
      '<td class="pos-index-cell muted-cell">' + (idx + 1) + '</td>' +
      '<td class="pos-code-cell ' + (POS_SUBTYPE_CLASS[marketLabel] || POS_SUBTYPE_CLASS[subtypeLabel] || '') + '"><a href="javascript:void(0)" class="pos-link" title="查看证券分析" data-act="openPositionAnalysis" data-arg1="' + escapeHtml(p.code || '') + '">' + escapeHtml(p.code || '-') + '</a></td>' +
      '<td class="pos-name-cell"><strong><a href="javascript:void(0)" class="pos-link" title="查看证券分析" data-act="openPositionAnalysis" data-arg1="' + escapeHtml(p.code || '') + '">' + escapeHtml(p.name || '未知') + '</a></strong></td>' +
      '<td class="text-right ' + priceClass + '">' + priceDisplay + priceNote + '</td>' +
      '<td class="text-right ' + chgClass + '">' + chgDisplay + '</td>' +
      '<td class="' + todayProfitClass + '">' + todayProfitDisplay + '</td>' +
      '<td class="text-right">' + (p.quantity != null ? fmtQty(p.quantity) : 0) + '</td>' +
      '<td class="text-right num">' + mvDisplay + '</td>' +
      '<td class="text-right">' + pctDisplay + '</td>' +
      '<td>' + typeTag + '</td>' +
      '<td>' + marketTag + '</td>' +
      '<td>' + subtypeTag + '</td>' +
      getValuationCell(p) +
      (limit ? '' : '<td class="text-center">' +
        '<button class="btn btn-outline btn-sm" data-act="editPosition" data-id="' + escapeHtml(p.id) + '">编辑</button> ' +
        '<button class="btn btn-danger btn-sm" data-act="deletePosition" data-id="' + escapeHtml(p.id) + '">删除</button>' +
        '</td>') +
      '</tr>';
  });
  // 现金行
  if (cashAmt > 0) {
    var cashPct = total > 0 ? (cashAmt / total * 100).toFixed(2) : 0;
    var cashTypeTag = getTypeTagClass(data.cashType || '现金');
    html += '<tr class="cash-row">' +
      '<td class="muted-cell">-</td>' +
      '<td class="muted-cell">-</td>' +
      '<td><strong>现金</strong></td>' +
      '<td class="text-right muted-cell">-</td>' +
      '<td class="text-right muted-cell">-</td>' +
      '<td class="muted-cell">-</td>' +
      '<td class="text-right muted-cell">-</td>' +
      '<td class="text-right num">' + fmt(cashAmt) + '</td>' +
      '<td class="text-right">' + cashPct + '%</td>' +
      '<td><span class="tag ' + cashTypeTag + '">' + escapeHtml(data.cashType || '现金') + '</span></td>' +
      '<td class="muted-cell">-</td>' +
      '<td><span class="tag tag-cash">' + escapeHtml(data.cashSubtype || '现金') + '</span></td>' +
      '<td class="text-center muted-cell">—</td>' +
      (limit ? '' : '<td class="text-center">' +
        '<button class="btn btn-outline btn-sm" data-act="editCash">编辑</button>' +
        '</td>') +
      '</tr>';
  }
  html += '</tbody></table></div>';
  el.innerHTML = html;
  el.querySelectorAll('th.sortable').forEach(function(th) {
    th.setAttribute('tabindex', '0');
    var indicator = th.querySelector('.biz-sort-indicator');
    if (indicator) {
      th.classList.add('is-sorted');
      th.classList.add(indicator.textContent === '▲' ? 'sort-asc' : 'sort-desc');
      th.setAttribute('aria-sort', indicator.textContent === '▲' ? 'ascending' : 'descending');
    } else {
      th.setAttribute('aria-sort', 'none');
    }
  });
  if (window.BusinessTable) {
    window.BusinessTable.attach(el, {
      page: targetId === 'positions-table' ? '#page-positions' : '#page-dashboard',
      top: targetId === 'positions-table' ? '#main-holdings > .holdings-header' : '.nav'
    });
  }
  if (targetId === 'topn-table') {
    const sumEl = document.getElementById('topn-summary');
    if (sumEl) sumEl.textContent = '共 ' + data.positions.length + ' 只持仓';
  }
}

// ===================== 交易表格渲染 =====================

function getTradeRowCurrency(trade) {
  const code = String(trade && (trade.quote_currency || trade.quoteCurrency) || '').toUpperCase();
  if (code === 'HKD' || (trade && trade.subtype === '港股')) return { symbol: 'HK$' };
  if (code === 'USD' || (trade && trade.subtype === '美股')) return { symbol: 'US$' };
  return { symbol: '¥' };
}

function formatTradeMoney(value, currency) {
  return fmt(value).replace('¥', currency.symbol);
}

// 兼容已入库的旧说明，仅修正系统回购展示，不改流水金额或原始证据。
function getCashFlowDisplayNote(flow) {
  const note = flow.note || '';
  if (flow.origin !== 'system' || !['repo_interest', 'repo_fee'].includes(flow.flow_type)) return note;
  const legacyNotes = {
    '一天期逆回购市场日加权利率计算（含费用）': '一天期逆回购市场日加权利率计算',
    '一天期逆回购估算（年化1.3%，含费用）': '一天期逆回购估算（年化1.3%）'
  };
  if (!Object.prototype.hasOwnProperty.call(legacyNotes, note)) return note;
  return flow.flow_type === 'repo_interest'
    ? legacyNotes[note] + '；利息未扣费用，费用单列'
    : '一天期逆回购手续费；单独扣除';
}

const TRADES_PAGE_SIZE = 20;

function renderTrades() {
  const el = document.getElementById('trades-table');
  if (!el) return;
  if (data && data._tradesLoading === true) {
    el.innerHTML = '<div class="empty-state"><div class="icon">⏳</div><p>正在加载交易记录…</p></div>';
    return;
  }
  if (data && data._tradesLoadFailed === true && !(Array.isArray(data.trades) && data.trades.length)) {
    el.innerHTML = '<div class="empty-state"><div class="icon">⚠</div><p>交易记录读取失败</p><button type="button" class="btn btn-outline btn-sm" data-act="retryLoadTrades">点击重试</button></div>';
    return;
  }
  // 合并股票交易与现金流转出，按日期倒序展示
  const items = [];
  ((data && data.trades) || []).forEach(t => items.push({ kind: 'trade', created_at: String(t.created_at || t.date || ''), raw: t }));
  ((data && data.cashFlows) || []).forEach(c => items.push({ kind: 'flow', created_at: String((c.origin === 'system' ? c.date : c.created_at || c.date) || ''), raw: c }));
  items.sort((a, b) => b.created_at.localeCompare(a.created_at));

  if (items.length === 0) {
    if (data && data._fullDataLoaded === false) {
      el.innerHTML = '<div class="empty-state"><div class="icon">⏳</div><p>正在加载交易记录…</p></div>';
      return;
    }
    el.innerHTML = '<div class="empty-state"><div class="icon">📄</div><p>暂无交易记录</p></div>';
    return;
  }
  // 统一分页控件：每页 20 条，与收益明细一致
  const pg = window.UnifiedPager
    ? UnifiedPager.pageOf('trades', items.length, TRADES_PAGE_SIZE)
    : { page: 1, totalPages: 1 };
  const pageItems = items.slice((pg.page - 1) * TRADES_PAGE_SIZE, pg.page * TRADES_PAGE_SIZE);
  var html = '<div class="biz-table-scroll"><table class="biz-table"><thead><tr>' +
    '<th>时间</th><th>代码</th><th>名称</th><th>方向</th>' +
    '<th class="text-right">价格</th><th class="text-right">数量</th><th class="text-right">成交额</th><th class="text-right">费用</th>' +
    '<th>类型</th><th>备注</th><th class="text-center">操作</th>' +
    '</tr></thead><tbody>';
  pageItems.forEach(item => {
    if (item.kind === 'trade') {
      const t = item.raw;
      const currency = getTradeRowCurrency(t);
      const dirLabel = t.direction === 'buy'
        ? '<span class="tag tag-equity">买入</span>'
        : '<span class="tag tag-cash">卖出</span>';
      var displayName = t.name;
      if (!displayName || displayName === t.code) {
        var pos = data.positions.find(function(p) { return p.code === t.code; });
        if (pos && pos.name && pos.name !== t.code) displayName = pos.name;
      }
      html += '<tr>' +
        '<td>' + escapeHtml(t.created_at || t.date || '-') + '</td>' +
        '<td>' + escapeHtml(t.code || '-') + '</td>' +
        '<td>' + escapeHtml(displayName || '-') + '</td>' +
        '<td>' + dirLabel + '</td>' +
        '<td class="text-right">' + (t.price != null ? currency.symbol + Number(t.price).toFixed(3) : '-') + '</td>' +
        '<td class="text-right ' + (t.direction === 'buy' ? 'positive' : 'negative') + '">' +
          (t.direction === 'buy' ? '+' : '-') + fmtQty(t.quantity) + '</td>' +
        '<td class="text-right">' + (t.amount != null ? formatTradeMoney(t.amount, currency) : '-') + '</td>' +
        '<td class="text-right">' + (tradeFeeTotal(t) ? formatTradeMoney(tradeFeeTotal(t), currency) : '-') + '</td>' +
        '<td>' + escapeHtml(t.type || '-') + '</td>' +
        '<td>' + escapeHtml(t.note || '') + '</td>' +
        '<td class="text-center"><button class="btn btn-danger btn-sm" data-act="deleteTrade" data-id="' + escapeHtml(t.id) + '">删除</button></td>' +
        '</tr>';
    } else {
      const c = item.raw;
      const isIn = c.amount >= 0;
      const labels = {dividend:'股票分红',dividend_tax:'分红扣税',repo_interest:'逆回购利息',repo_fee:'逆回购费用'};
      const incomeLabel = c.flow_type==='dividend'&&c.evidence?.incomeKind==='bond_interest'?'可转债利息':labels[c.flow_type];
      const displayNote = getCashFlowDisplayNote(c);
      const dirLabel = incomeLabel ? escapeHtml(incomeLabel) : isIn
        ? '<span class="tag tag-cash">入金</span>'
        : '<span class="tag tag-equity">出金</span>';
      html += '<tr>' +
        '<td>' + escapeHtml(c.date || '-') + '</td>' +
        '<td>' + escapeHtml(incomeLabel ? c.code || '-' : '现金') + '</td>' +
        '<td>' + escapeHtml(incomeLabel ? c.name || '-' : '现金' + (c.note ? '·' + c.note : '')) + '</td>' +
        '<td>' + dirLabel + '</td>' +
        '<td class="text-right">-</td>' +
        '<td class="text-right">-</td>' +
        '<td class="text-right ' + (isIn ? 'positive' : 'negative') + '">' +
          (isIn ? '+' : '-') + fmt(Math.abs(c.amount)) + '</td>' +
        '<td class="text-right">-</td>' +
        '<td>现金</td>' +
        '<td>' + escapeHtml((c.status === 'estimated' ? '估算 · ' : c.status === 'revoked' ? '已撤销 · ' : '') +
          displayNote + (c.evidence && c.evidence.principal ? '；本金 ' + fmt(c.evidence.principal) + '，年化 ' +
            (Number(c.evidence.annualRate)*100).toFixed(2) + '%，计息 ' + c.evidence.interestDays + ' 天' : '')) + '</td>' +
        '<td class="text-center">' + (c.origin && c.origin !== 'manual' ? (c.origin === 'system' ? '系统计算' : '导入记录') + ' · 不可直接删除' : '<button class="btn btn-danger btn-sm" data-act="deleteCashFlow" data-id="' + escapeHtml(c.id) + '">删除</button>') + '</td>' +
        '</tr>';
    }
  });
  html += '</tbody></table></div>';
  if (window.UnifiedPager) {
    html += UnifiedPager.buildHtml('trades', { total: items.length, pageSize: TRADES_PAGE_SIZE });
    UnifiedPager.register('trades', renderTrades);
  }
  el.innerHTML = html;
  if (window.BusinessTable) window.BusinessTable.attach(el, { page: '#page-trades', top: '#main-holdings > .holdings-header' });
}

async function recalculateCashIncomeForAccount(button) {
  if(button) button.disabled=true;
  const scope = { account: currentAccount, user: typeof username === 'string' ? username : '', identity: typeof accountIdentity === 'string' ? accountIdentity : '' };
  try {
    const raw = await window.siteApi.requestRaw('/api/accounts/'+encodeURIComponent(scope.account)+'/cash-income/recalculate?version='+dataVersion,
      {method:'POST',headers:{'Content-Type': 'application/json'},body:JSON.stringify({enabled:true}),timeoutMs:0});
    if (!raw.response) throw new Error(raw.error || '网络异常');
    const response = raw.response;
    const result=await response.json();
    if(!response.ok) throw new Error(result.error || '现金收益计算失败');
    if(result.status==='missing_cash_anchor') {showToast('请先导入有效持仓现金基准');return;}
    try {
      const refreshed = await loadData(scope.account, { strict: true });
      if (scope.account === currentAccount && refreshed && typeof applyLedgerData === 'function') applyLedgerData(refreshed, scope);
      else if (scope.account === currentAccount && refreshed) data = refreshed;
    } catch (_) {
      if (scope.account === currentAccount && data) data._navHistoryNeedsReload = true;
      showToast('现金收益已计入，刷新页面数据失败，已保留当前记录');
      return;
    }
    renderAll();
    showToast('现金收益已计入；'+(result.pending?.length || 0)+'项仍待补充事实或核对');
  } catch(e) {showToast(e.message || '现金收益计算失败');}
  finally {if(button) button.disabled=false;}
}

async function deleteCashFlow(id) {
  if (!id) return;
  // 服务端统一账本：删除后重算现金并返回最新结果（方案阶段一第 5 条）
  const scope = { account: currentAccount, user: typeof username === 'string' ? username : '', identity: typeof accountIdentity === 'string' ? accountIdentity : '' };
  try {
    const raw = await window.siteApi.requestRaw('/api/accounts/' + encodeURIComponent(scope.account) + '/ledger/cash-flows/' + encodeURIComponent(id) + '?version=' + (dataVersion != null ? dataVersion : ''), {
      method: 'DELETE', timeoutMs: 0
    });
    if (!raw.response) { showToast(raw.error || '网络异常'); return; }
    const r = raw.response;
    const j = await r.json().catch(() => ({}));
    if (scope.account !== currentAccount) return;
    if (!r.ok) { showToast(j.error || '删除现金流失败'); return; }
    if (j.data) {
      if (typeof applyLedgerData === 'function') applyLedgerData(j.data, scope);
      else if (typeof window !== 'undefined' && typeof window.applyFullAccountData === 'function') window.applyFullAccountData(j.data, { account: scope.account, owner: scope.user, identity: scope.identity });
      else {
        data = j.data;
        dataVersion = j.data.version || dataVersion;
        if (typeof j.data.posVersion === 'number') dataPosVersion = j.data.posVersion;
        if (typeof j.data.tradeVersion === 'number') dataTradeVersion = j.data.tradeVersion;
        if (typeof j.data.navVersion === 'number') dataNavVersion = j.data.navVersion;
        if (typeof j.data.cashflowVersion === 'number') dataCashVersion = j.data.cashflowVersion;
        restorePriceChangeMap();
      }
    }
    renderAll();
    showToast('现金流记录已删除');
  } catch (e) {
    if (scope.account === currentAccount) showToast('删除失败：' + (e.message || e));
  }
}

async function retryLoadTrades() {
  var acct = typeof currentAccount === 'string' ? currentAccount : '';
  if (!acct || typeof loadData !== 'function') return;
  if (data) { data._tradesLoading = true; data._tradesLoadFailed = false; }
  renderTrades();
  try {
    var refreshed = await loadData(acct, { strict: true, keepExistingOnError: true });
    if (acct !== currentAccount) return;
    if (refreshed && typeof applyLedgerData === 'function') applyLedgerData(refreshed, { account: acct, user: typeof username === 'string' ? username : '', identity: typeof accountIdentity === 'string' ? accountIdentity : '' });
    if (typeof renderAll === 'function') renderAll();
    else renderTrades();
  } catch (e) {
    if (acct !== currentAccount) return;
    if (data) { data._tradesLoading = false; data._tradesLoadFailed = true; }
    renderTrades();
    if (typeof showToast === 'function') showToast('交易记录读取失败，请稍后重试');
  }
}

function retryNavAttribution() {
  var acct = typeof currentAccount === 'string' ? currentAccount : '';
  if (!acct || typeof refreshNavAttributionAfterReceipt !== 'function') return;
  if (data) data.navAttribution = { complete: false, reason: 'nav_saved_refresh_pending' };
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
  refreshNavAttributionAfterReceipt(acct, function () { return acct === currentAccount; });
}

// ===================== 事件委托：替代“把用户数据拼进内联 onclick” =====================
// 把账户名 / 记录 ID / 日期等用户可控数据通过 data-* 属性传递，点击时由委托统一分发，
// 避免将数据嵌入 JS 源码字符串导致持久型 XSS。
(function initActionDelegation() {
  if (window.__actionDelegated) return;
  window.__actionDelegated = true;
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var id = btn.getAttribute('data-id');
    var name = btn.getAttribute('data-account');
    var date = btn.getAttribute('data-date');
    if (act === 'editPosition') editPosition(id);
    else if (act === 'deletePosition') deletePosition(id);
    else if (act === 'deleteTrade') deleteTrade(id);
    else if (act === 'deleteCashFlow') deleteCashFlow(id);
    else if (act === 'editAccount') editAccount(name);
    else if (act === 'promptDeleteAccount') promptDeleteAccount(name);
    else if (act === 'openNavEdit') openNavEdit(date);
    else if (act === 'deleteNav') deleteNav(date);
    else if (act === 'retryPnlOverview') { if (typeof window.retryPnlOverview === 'function') window.retryPnlOverview(); }
  });
})();

// 反馈 #340：精简持仓首屏（scope=holdings）不含净值历史、现金流与完整归因，
// 盈亏概览首屏因此只显示 —。这里在首屏渲染后后台异步复用同一完整账户读取（与进入收益页同一口径）
// 补齐所需数据；切换账户/被更新请求取代时丢弃迟到响应，失败可重试。
var _pnlPrimeInflight = null;
var PN_PNL_PRIME_MAX_ATTEMPTS = 3;
function primePnlOverviewAfterHoldings(accountName) {
  var name = accountName || currentAccount;
  if (!name || name !== currentAccount) return Promise.resolve(data);
  if (data && data._fullDataLoaded === true && data._fullAccount === name) {
    if (typeof renderPnlOverview === 'function') renderPnlOverview();
    return Promise.resolve(data);
  }
  var ownerKey = (typeof username === 'string' ? username : '') + '|' + (typeof accountIdentity === 'string' ? accountIdentity : '');
  var hasLiveInflight = Boolean(_pnlPrimeInflight && _pnlPrimeInflight.account === name && _pnlPrimeInflight.owner === ownerKey);
  if (data && typeof data === 'object') {
    // 反馈 F-04：只有存在有效在途请求时才保留「加载中」；没有在途请求（上一次已被新请求取代）必须重新发起，
    // 不能永远停在「正在加载收益数据…」。
    if (!hasLiveInflight) {
      data._pnlPrimeLoading = true;
      data._pnlPrimeFailed = false;
    }
  }
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
  if (hasLiveInflight) return _pnlPrimeInflight.promise;
  var entry = { account: name, owner: ownerKey, promise: null };
  entry.promise = (async function () {
    var lastError = null;
    for (var attempt = 0; attempt < PN_PNL_PRIME_MAX_ATTEMPTS; attempt += 1) {
      if (name !== currentAccount) break;
      if (data && data._fullDataLoaded === true && data._fullAccount === name) { lastError = null; break; }
      // 反馈 F-04（第三轮）：精简持仓读取会替换 data 对象并丢失补读标志；每次尝试前在当前 data 上
      // 重新挂回「加载中」，避免还有在途重试时提前显示加载失败。
      if (data && typeof data === 'object' && data._fullDataLoaded !== true) {
        data._pnlPrimeLoading = true;
        data._pnlPrimeFailed = false;
      }
      try {
        await ensureFullAccountData(name);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (name !== currentAccount) break;
        // 被更新的精简持仓读取/账户切换等新请求取代：按当前请求代次重新拉起一次完整读取（有限次，防空转）。
        var superseded = Boolean(error && (error.staleAccountLoad || error.holdingsSuperseded));
        if (!superseded) break;
      }
    }
    if (_pnlPrimeInflight === entry) _pnlPrimeInflight = null;
    if (name !== currentAccount) return data;
    var fullReady = Boolean(data && data._fullDataLoaded === true && data._fullAccount === name);
    if (data && typeof data === 'object') {
      data._pnlPrimeLoading = false;
      // 反馈 F-04（第二轮）：重试耗尽仍没拿到完整数据（含连续被精简持仓刷新打断）时也必须进入可重试的失败态，
      // 不能退回「暂无净值记录」这种误导空态；只有完整读取确认无记录才算真的没有净值。
      data._pnlPrimeFailed = !fullReady;
    }
    if (typeof renderPnlOverview === 'function') renderPnlOverview();
    if (typeof renderStats === 'function') renderStats();
    return data;
  })();
  _pnlPrimeInflight = entry;
  return entry.promise;
}
window.primePnlOverviewAfterHoldings = primePnlOverviewAfterHoldings;
window.pnlPrimeInFlight = function () {
  if (!_pnlPrimeInflight) return false;
  if (typeof currentAccount === 'string' && _pnlPrimeInflight.account !== currentAccount) return false;
  var ownerKey = (typeof username === 'string' ? username : '') + '|' + (typeof accountIdentity === 'string' ? accountIdentity : '');
  return _pnlPrimeInflight.owner === ownerKey;
};
window.retryPnlOverview = function retryPnlOverview() {
  var name = (typeof currentAccount === 'string') ? currentAccount : '';
  if (!name) return;
  if (data && typeof data === 'object') { data._pnlPrimeFailed = false; data._pnlPrimeLoading = true; }
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
  primePnlOverviewAfterHoldings(name);
};

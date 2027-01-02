// 股票筛选 View：只渲染和上报用户操作，不直接发请求。
'use strict';

function ssEsc(value) {
  if (value === null || value === undefined) return '';
  var text = String(value);
  if (typeof escapeHtml === 'function') return escapeHtml(text);
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function ssSetStatus(text) { var node = document.getElementById('ss-status'); if (node) node.textContent = text || ''; }
function ssSetError(error) { var node = document.getElementById('ss-status'); if (node) node.textContent = '数据加载失败：' + ((error && error.message) || error); }
function ssShowToast(text) { if (typeof showToast === 'function') showToast(text); }
function ssEl(id) { return typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(id) : null; }
var ssMetricTooltipButton = null;
var ssMetricTooltipSequence = 0;
var ssMetricTooltipRestoringFocus = false;
var ssMetricTooltipHoveredButton = null;

function ssPositionMetricTooltip(button, tip) {
  if (!button || !tip || !document.contains(button) || !document.contains(tip)) {
    if (ssMetricTooltipButton === button || ssMetricTooltipButton && !document.contains(ssMetricTooltipButton)) ssCloseMetricTooltip(false);
    return;
  }
  var rect = button.getBoundingClientRect();
  var viewportWidth = Number(window.innerWidth) || 800;
  var viewportHeight = Number(window.innerHeight) || 600;
  var width = tip.offsetWidth || 0;
  var height = tip.offsetHeight || 0;
  var left = Math.max(8, Math.min(viewportWidth - width - 8, Number(rect.left) || 0));
  var rectTop = Number(rect.top);
  var rectBottom = Number(rect.bottom);
  if (!isFinite(rectTop)) rectTop = rectBottom;
  if (!isFinite(rectBottom)) rectBottom = rectTop;
  var top = rectBottom + 6;
  var above = rectTop - height - 6;
  if (top + height > viewportHeight - 8 && above >= 8) top = above;
  top = Math.max(8, Math.min(viewportHeight - height - 8, top));
  tip.style.left = left + 'px'; tip.style.top = top + 'px';
}
function ssCloseMetricTooltip(restoreFocus) {
  var button = ssMetricTooltipButton; var tip = document.querySelector ? document.querySelector('.ss-metric-tooltip') : null;
  if (tip) tip.remove();
  if (button) button.removeAttribute('aria-describedby');
  ssMetricTooltipButton = null;
  ssMetricTooltipHoveredButton = null;
  if (restoreFocus && button && document.contains(button) && typeof button.focus === 'function') {
    ssMetricTooltipRestoringFocus = true; button.focus(); ssMetricTooltipRestoringFocus = false;
  }
}
function ssOpenMetricTooltip(button) {
  if (!button) return;
  var existing = document.querySelector('.ss-metric-tooltip');
  if (existing && ssMetricTooltipButton === button) { ssPositionMetricTooltip(button, existing); return; }
  if (existing || ssMetricTooltipButton) ssCloseMetricTooltip(false);
  var tip = document.createElement('div');
  var tipId = 'ss-metric-tooltip-' + (++ssMetricTooltipSequence);
  tip.className = 'ss-metric-tooltip'; tip.id = tipId; tip.setAttribute('role', 'tooltip');
  tip.setAttribute('data-for', button.getAttribute('data-ss-metric-help') || '');
  var text = document.createElement('span'); text.textContent = button.getAttribute('data-ss-help-text') || '';
  var close = document.createElement('button'); close.type = 'button'; close.className = 'ss-metric-tooltip-close';
  close.setAttribute('data-ss-tooltip-close', '1'); close.setAttribute('aria-label', '关闭说明'); close.textContent = '×';
  tip.appendChild(text); tip.appendChild(close); document.body.appendChild(tip);
  button.setAttribute('aria-describedby', tipId); ssMetricTooltipButton = button;
  close.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); ssCloseMetricTooltip(true); });
  ssPositionMetricTooltip(button, tip);
}

function ssTargetFromNode(node) {
  return {
    code: node.getAttribute('data-ss-code') || '', name: node.getAttribute('data-ss-name') || '',
    instrumentId: Number(node.getAttribute('data-ss-instrument-id') || 0),
    industry: node.getAttribute('data-ss-industry-code') ? {
      code: node.getAttribute('data-ss-industry-code'), name: node.getAttribute('data-ss-industry-name') || null,
      system: node.getAttribute('data-ss-industry-system') || null, version: node.getAttribute('data-ss-industry-version') || null,
    } : null,
  };
}

// 模式切换：实时按日筛选（/screen）与历史归档快照（/runs）共用同一套表格和排除交互。
// 归档模式显式提示只展示入选组合与轻量化摘要，避免把陈旧快照误当最新全市场结果。
function ssRenderViewMode(state) {
  var mode = state && state.viewMode === 'realtime' ? 'realtime' : 'archive';
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('[data-ss-mode]').forEach(function (button) {
      var active = button.dataset && button.dataset.ssMode === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }
  var periodTabs = ssEl('ss-period-tabs'); if (periodTabs) periodTabs.hidden = mode === 'realtime';
  var runField = ssEl('ss-run-field'); if (runField) runField.hidden = mode === 'realtime';
  var runMore = ssEl('ss-run-load-more'); if (runMore) runMore.hidden = mode === 'realtime';
  var dateField = ssEl('ss-date-field'); if (dateField) dateField.hidden = mode !== 'realtime';
  var dateInput = ssEl('ss-asof-date'); if (dateInput && state && state.asOfDate) dateInput.value = state.asOfDate;
  var hint = ssEl('ss-archive-hint');
  if (hint) {
    if (mode === 'archive') {
      hint.hidden = false;
      hint.textContent = state && state.realtimeDisabled
        ? '实时按日筛选当前已停用，页面仅展示历史归档快照（仅展示入选组合与轻量化摘要）。'
        : '历史归档快照（仅展示入选组合与轻量化摘要；查看全市场明细请切换至实时按日筛选）';
    } else {
      hint.hidden = true; hint.textContent = '';
    }
  }
  var title = ssEl('ss-candidates-title');
  if (title) title.textContent = mode === 'realtime' ? '实时筛选结果（候选）' : '结果批次（候选）';
}

// 实时筛选计算时间按上海时区展示（避免直接截取 ISO UTC 字符串产生 -8 小时偏差）。
function ssFormatComputedAt(value) {
  if (!value) return '';
  var date = value instanceof Date ? value : new Date(value);
  if (isNaN(date.getTime())) return String(value).replace('T', ' ').slice(0, 19);
  try {
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(date);
    var map = Object.create(null);
    for (var i = 0; i < parts.length; i += 1) {
      map[parts[i].type] = parts[i].value;
    }
    var hour = map.hour === '24' ? '00' : map.hour;
    if (map.year && map.month && map.day && hour && map.minute && map.second) {
      return map.year + '-' + map.month + '-' + map.day + ' ' + hour + ':' + map.minute + ':' + map.second;
    }
  } catch (error) {
    // fallback below
  }
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

// 实时筛选结果头部：目标日、策略、质量/门槛和计算时刻；没有归档批次号。
function ssRenderRealtimeHeader(state) {
  var root = ssEl('ss-run-header'); if (!root) return; ssCloseMetricTooltip(false);
  var meta = state && state.realtimeMeta;
  if (!meta) { root.innerHTML = ''; return; }
  var strategy = state.scheme === 'graham_net_net' ? '格雷厄姆净流动资产' : (ssIsV2(state) ? '投资要义 V2' : '投资要义 V1');
  var gate = meta.gate && meta.gate.status ? (SS_GATE_TEXT[meta.gate.status] || meta.gate.status) : '';
  var computedAt = ssFormatComputedAt(meta.computedAt);
  var durationMs = meta.durationMs != null ? Number(meta.durationMs) : NaN;
  var durationText = isFinite(durationMs) && durationMs >= 0 ? '本次用时 ' + (durationMs / 1000).toFixed(1) + ' 秒。' : '';
  var summary = meta.summary || {};
  var quality = meta.quality || {};
  var universeCount = summary.universeCount != null ? Number(summary.universeCount)
    : (quality.universeCount != null ? Number(quality.universeCount) : Number(state.realtimeTotal || 0));
  // 反馈 #342 第二步：原始股票（目标日名单）/ 可评估（有近期行情、进入计算）/ 符合要求 / 入选 分开显示。
  // 反馈 F-02（第三轮）：覆盖查询失败/超时时数量未知，页面显示「暂无法获取」而不是 0 只。
  var rosterRaw = summary.rosterCount != null ? Number(summary.rosterCount)
    : (quality.rosterCount != null ? Number(quality.rosterCount) : (summary.coverageKnown === false ? null : universeCount));
  var rosterKnown = rosterRaw != null && isFinite(rosterRaw);
  var rosterCount = rosterKnown ? rosterRaw : null;
  var rosterText = rosterKnown ? (ssEsc(rosterCount) + ' 只') : '暂无法获取';
  var unavailableCount = rosterKnown && summary.unavailableCount != null ? Number(summary.unavailableCount)
    : (rosterKnown ? Math.max(rosterCount - universeCount, 0) : 0);
  var unavailableReasons = summary.unavailableReasons || quality.unavailableReasons || {};
  var passedCount = summary.passedCount != null ? Number(summary.passedCount)
    : (quality.passed != null ? Number(quality.passed) : (quality.poolSize != null ? Number(quality.poolSize) : null));
  var selectedCount = summary.selectedCount != null ? Number(summary.selectedCount)
    : (state.portfolio && Array.isArray(state.portfolio.members) ? state.portfolio.members.length : 0);
  var funnelSummary = '筛选原始股票 ' + rosterText + '，可评估 ' + ssEsc(universeCount) + ' 只'
    + (passedCount !== null && isFinite(passedCount) ? '，符合要求 ' + ssEsc(passedCount) + ' 只' : '')
    + '，入选 ' + ssEsc(selectedCount) + ' 只。';
  var unavailableNote = '';
  // 反馈 F-02（第二轮）：数据未就绪时按真实缺失域说明（行情未采全 / 估值未采全 / 分区未就绪），
  // 不再把「暂不可评估」一律解释成缺少近期行情；原始股票名单数照常保留。
  var missingDomains = meta.missingDomains || (meta.summary && meta.summary.missingDomains) || (meta.gate && meta.gate.missingDomains) || [];
  var blocked = meta.status === 'not_ready' || (meta.gate && meta.gate.status === 'data_not_ready') || missingDomains.length > 0;
  var domainLabels = { cn_daily_bars: '当日行情未采全', cn_daily_bars_drop: '当日行情比上一交易日异常减少', cn_valuation: '当日估值未采全', cn_required_datasets: '当日行情/估值/停牌分区未就绪', cn_coverage_unavailable: '数据完整性检查失败或超时，暂时无法确认行情覆盖', input_changed: '计算期间数据发生变化，本次结果已作废' };
  var blockedReason = missingDomains.map(function (code) { return domainLabels[code] || code; }).join('、');
  if (blocked) {
    unavailableNote = '<div class="ss-run-blocked">数据尚未就绪' + (blockedReason ? '：' + ssEsc(blockedReason) : '')
      + '，本次不生成组合与候选（原始股票 ' + rosterText + '）；补齐数据并重新发布或稍后重试后恢复。</div>';
  } else if (unavailableCount > 0) {
    var reasonParts = [];
    if (Number(unavailableReasons.no_recent_bars || 0) > 0) reasonParts.push('近 60 天没有行情 ' + Number(unavailableReasons.no_recent_bars) + ' 只');
    if (Number(unavailableReasons.never_had_market_data || 0) > 0) reasonParts.push('从未有过行情 ' + Number(unavailableReasons.never_had_market_data) + ' 只');
    var samples = (summary.unavailableSample || []).map(function (item) { return item && item.code ? item.code : ''; })
      .filter(Boolean).slice(0, 10);
    unavailableNote = '<details class="ss-unavailable-detail"><summary>另有 ' + ssEsc(unavailableCount) + ' 只暂不可评估，点击查看原因</summary>'
      + '<div class="ss-unavailable-body">'
      + (reasonParts.length ? reasonParts.join('、') + '；多为长期停牌、退市整理或从未有成交，暂不参与本次筛选。' : '多因缺少近期行情（长期停牌、退市整理或从未有成交），暂不参与本次筛选。')
      + (samples.length ? '样例：' + samples.map(ssEsc).join('、') : '')
      + '</div></details>';
  }
  root.innerHTML = '<div class="ss-run-meta"><span class="ss-tag ss-tag-ok">实时按日筛选</span>'
    + '<span>目标日 ' + ssEsc(meta.asOfDate || state.asOfDate) + '</span>'
    + '<span>策略 ' + ssEsc(strategy) + '</span>'
    + '<span>原始股票 ' + rosterText + '</span>'
    + '<span>可评估 ' + ssEsc(universeCount) + ' 只</span>'
    + (passedCount !== null && isFinite(passedCount) ? '<span>符合要求 ' + ssEsc(passedCount) + ' 只</span>' : '')
    + '<span>入选 ' + ssEsc(selectedCount) + ' 只</span>'
    + (gate ? '<span>' + ssEsc(gate) + '</span>' : '')
    + (computedAt ? '<span>计算于 ' + ssEsc(computedAt) + '</span>' : '')
    + '</div><div class="ss-run-note">' + funnelSummary + '按目标日实时计算全市场结果，只读数据库、不写入归档；组合与候选随日期、市场、策略和个人排除实时变化。'
    + durationText + '</div>' + unavailableNote;
}

function ssInitView() {
  if (window.__ssReady) return; window.__ssReady = true;
  var tabs = ssEl('ss-tabs');
  if (tabs) tabs.addEventListener('click', function (event) { var button = event.target.closest('[data-ss-market]'); if (button && window.StockSelectionPresenter) { if (window.SiteTelemetry && window.SiteTelemetry.trackAction) window.SiteTelemetry.trackAction('filter_apply', { page_key: 'stock.selection', filter_name: 'market' }); window.StockSelectionPresenter.switchMarket(button.dataset.ssMarket); } });
  var schemeTabs = ssEl('ss-scheme-tabs');
  if (schemeTabs) schemeTabs.addEventListener('click', function (event) { var button = event.target.closest('[data-ss-scheme]'); if (button && window.StockSelectionPresenter) { if (window.SiteTelemetry && window.SiteTelemetry.trackAction) window.SiteTelemetry.trackAction('filter_apply', { page_key: 'stock.selection', filter_name: 'scheme' }); window.StockSelectionPresenter.selectScheme(button.dataset.ssScheme); } });
  var viewMode = ssEl('ss-view-mode');
  if (viewMode) viewMode.addEventListener('click', function (event) { var button = event.target.closest('[data-ss-mode]'); if (button && window.StockSelectionPresenter) { if (window.SiteTelemetry && window.SiteTelemetry.trackAction) window.SiteTelemetry.trackAction('filter_apply', { page_key: 'stock.selection', filter_name: 'mode' }); window.StockSelectionPresenter.switchViewMode(button.dataset.ssMode); } });
  var asOfDate = ssEl('ss-asof-date');
  if (asOfDate) asOfDate.addEventListener('change', function (event) { if (window.StockSelectionPresenter) { if (window.SiteTelemetry && window.SiteTelemetry.trackAction) window.SiteTelemetry.trackAction('filter_apply', { page_key: 'stock.selection', filter_name: 'as_of_date' }); window.StockSelectionPresenter.setAsOfDate(event.target.value); } });
  var runSelect = ssEl('ss-run-select');
  if (runSelect) runSelect.addEventListener('change', function (event) { if (window.StockSelectionPresenter) window.StockSelectionPresenter.selectRun(event.target.value); });
  var runMore = ssEl('ss-run-load-more');
  if (runMore) runMore.addEventListener('click', function () { if (window.StockSelectionPresenter) window.StockSelectionPresenter.loadMoreRuns(); });
  var periodTabs = ssEl('ss-period-tabs');
  if (periodTabs) periodTabs.addEventListener('click', function (event) { var button = event.target.closest('[data-ss-period]'); if (button && window.StockSelectionPresenter) window.StockSelectionPresenter.switchPeriod(button.dataset.ssPeriod); });
  var exclusionToggle = ssEl('ss-exclusion-toggle');
  if (exclusionToggle) {
    exclusionToggle.addEventListener('click', function () {
      var panel = ssEl('ss-exclusions');
      if (!panel) return;
      var nextOpen = panel.hidden;
      panel.hidden = !nextOpen;
      exclusionToggle.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    });
  }
  ['ss-candidates', 'ss-portfolio', 'ss-exclusions'].forEach(function (id) {
    var root = ssEl(id); if (!root) return;
    root.addEventListener('click', function (event) {
      var action = event.target.closest('[data-ss-action]');
      if (action && window.StockSelectionPresenter) {
        // 反馈 F-07：触屏上第一次点按只显示操作说明，不执行排除/恢复；再次点按才落实动作，
        // 避免用户想看提示时误改个人排除偏好。鼠标环境保持原有一次点击生效。
        var actionHelp = action.getAttribute('data-help');
        // 反馈 F-07（第二轮）：按本次输入类型区分——明确 pointerType=mouse 时即使设备支持触摸也一次点击生效；
        // 只有触摸输入或未标明鼠标且主指针为 coarse 的环境才走「首次仅提示」。
        var pointerType = event.pointerType || '';
        var touchLike = pointerType === 'touch'
          || (pointerType !== 'mouse' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
        if (actionHelp && touchLike && action.getAttribute('data-ss-help-armed') !== '1') {
          action.setAttribute('data-ss-help-armed', '1');
          event.preventDefault(); event.stopPropagation();
          var helpRect = action.getBoundingClientRect ? action.getBoundingClientRect() : null;
          if (window.AppTooltip && typeof window.AppTooltip.show === 'function') {
            window.AppTooltip.show(action, helpRect ? helpRect.left : 12, helpRect ? helpRect.top : 12);
          }
          if (window.setTimeout) window.setTimeout(function () { action.removeAttribute('data-ss-help-armed'); }, 5000);
          return;
        }
        if (action.hasAttribute('data-ss-help-armed')) action.removeAttribute('data-ss-help-armed');
        event.preventDefault(); event.stopPropagation();
        var target = ssTargetFromNode(action); var kind = action.getAttribute('data-ss-action');
        if (kind === 'exclude-instrument') window.StockSelectionPresenter.excludeTarget('instrument', target);
        else if (kind === 'exclude-industry') window.StockSelectionPresenter.excludeTarget('industry', target);
        else if (kind === 'restore-instrument') window.StockSelectionPresenter.restoreExclusion('instrument', target);
        else if (kind === 'restore-industry') window.StockSelectionPresenter.restoreExclusion('industry', target);
        else if (kind === 'retry-settings') window.StockSelectionPresenter.retrySettings();
        return;
      }
      if (event.target.closest('.ss-row-actions')) return;
      var jump = event.target.closest('[data-ss-analysis]');
      if (jump && window.StockSelectionPresenter) {
        event.preventDefault(); event.stopPropagation();
        if (window.SiteTelemetry && window.SiteTelemetry.trackAction) window.SiteTelemetry.trackAction('selection_result_open', { page_key: 'stock.selection', target_type: 'stock' });
        window.StockSelectionPresenter.openInAnalysis(jump.getAttribute('data-ss-analysis')); return;
      }
      if (id === 'ss-candidates') {
        var row = event.target.closest('[data-ss-code]');
        if (row && window.StockSelectionPresenter) {
          if (window.SiteTelemetry && window.SiteTelemetry.trackAction) window.SiteTelemetry.trackAction('selection_result_open', { page_key: 'stock.selection', target_type: 'stock' });
          window.StockSelectionPresenter.openStock(row.dataset.ssCode);
        }
      }
    });
  });
  document.addEventListener('mouseover', function (event) {
    var button = event.target.closest('[data-ss-metric-help]');
    if (button && (!event.relatedTarget || !button.contains(event.relatedTarget))) {
      ssMetricTooltipHoveredButton = button; ssOpenMetricTooltip(button);
    }
  });
  document.addEventListener('mouseout', function (event) {
    var button = event.target.closest('[data-ss-metric-help]');
    if (button) {
      if (button.contains(event.relatedTarget)) return;
      ssMetricTooltipHoveredButton = null;
      var buttonTip = document.querySelector('.ss-metric-tooltip');
      if (buttonTip && event.relatedTarget && buttonTip.contains(event.relatedTarget)) return;
      if (document.activeElement !== button) ssCloseMetricTooltip(false);
      return;
    }
    var tip = event.target.closest('.ss-metric-tooltip');
    if (!tip || tip.contains(event.relatedTarget)) return;
    if (event.relatedTarget && ssMetricTooltipButton && ssMetricTooltipButton.contains(event.relatedTarget)) return;
    if (!tip.contains(document.activeElement)) ssCloseMetricTooltip(false);
  });
  document.addEventListener('focusin', function (event) {
    var button = event.target.closest('[data-ss-metric-help]'); if (button && !ssMetricTooltipRestoringFocus) ssOpenMetricTooltip(button);
  });
  document.addEventListener('focusout', function (event) {
    var button = event.target.closest('[data-ss-metric-help]');
    var tip = document.querySelector('.ss-metric-tooltip');
    var next = event.relatedTarget;
    if (button && ssMetricTooltipButton === button && next && (button.contains(next) || tip && tip.contains(next))) return;
    if (button && ssMetricTooltipButton === button && ssMetricTooltipHoveredButton === button) return;
    var fromTip = event.target.closest('.ss-metric-tooltip');
    if (fromTip && next && (next === ssMetricTooltipButton || ssMetricTooltipButton && ssMetricTooltipButton.contains(next) || fromTip.contains(next))) return;
    if (button === ssMetricTooltipButton || fromTip) ssCloseMetricTooltip(false);
  });
  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-ss-metric-help]');
    if (button && !button.hasAttribute('data-ss-scheme')) { event.preventDefault(); ssOpenMetricTooltip(button); return; }
    if (!event.target.closest('.ss-metric-tooltip')) {
      var focusable = event.target.closest('a,button,input,select,textarea,[tabindex]:not([tabindex="-1"])');
      ssCloseMetricTooltip(!focusable);
    }
  });
  document.addEventListener('keydown', function (event) {
    var help = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-ss-metric-help]') : null;
    // 原生 button 在真实浏览器会由 Enter/Space 产生 click；这里显式处理，确保 Escape
    // 关闭后仍保留焦点的标题可用同一按键重新打开，并让自动回归能验证真实表头节点。
    if (help && (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar')) {
      event.preventDefault();
      ssOpenMetricTooltip(help);
      return;
    }
    if (event.key === 'Escape' && document.querySelector('.ss-metric-tooltip')) { event.preventDefault(); ssCloseMetricTooltip(true); }
  });
  window.addEventListener('resize', function () { if (ssMetricTooltipButton) ssPositionMetricTooltip(ssMetricTooltipButton, document.querySelector('.ss-metric-tooltip')); });
  window.addEventListener('scroll', function () { if (ssMetricTooltipButton) ssPositionMetricTooltip(ssMetricTooltipButton, document.querySelector('.ss-metric-tooltip')); }, true);
}

function ssRenderMarketTabs(state) { document.querySelectorAll('[data-ss-market]').forEach(function (button) { button.classList.toggle('active', button.dataset.ssMarket === state.market); }); }
var SS_STATUS_TEXT = { execution: { succeeded: '执行成功', pending: '待执行', failed: '执行失败', blocked: '已阻断' }, quality: { passed: '数据完整', partial: '数据待补', failed: '质量未通过', pending: '未判定' }, business: { eligible: '可投资', market_closed: '市场暂不配置', insufficient_candidates: '合格股不足', no_eligible_member: '本期无合格股票（空仓）', insufficient_data: '数据不足以发布正式组合', market_data_missing: '市场估值缺失', personal_simulation: '个人组合' } };
var SS_GATE_TEXT = { eligible: '准入通过（指数 PB < 2）', market_closed: '本轮不配置（指数 PB ≥ 2）', data_missing: '指数 PB 缺失，数据故障', not_required: '指数仅参考（V2 不设门槛）', data_not_ready: '数据未就绪，暂不筛选' };
var SS_RUN_KIND_TEXT = { quarterly: '正式季度', daily: '每日动态', weekly: '每周正式', preview: '预览', personal: '个人组合' };
function ssRenderPeriodTabs(state) { document.querySelectorAll('[data-ss-period]').forEach(function (button) { button.classList.toggle('active', button.dataset.ssPeriod === state.periodType); }); }
function ssIsV2(state) {
  var selected = (state.runs || []).find(function (run) { return Number(run.runId) === Number(state.sourceRunId); });
  var sourceStrategy = state.run && (state.run.strategyCode || state.run.strategyVersion);
  if (!sourceStrategy && selected) sourceStrategy = selected.strategyCode || selected.strategyVersion;
  return String(sourceStrategy || state.strategyCode || '').indexOf('_v2') >= 0;
}
function ssIsGraham(state) {
  return (state && state.scheme === 'graham_net_net') || (state && state.strategyCode === 'graham_net_net_v1');
}
function ssEssentialsRuleHelpText(isV2) {
  return (isV2
    ? [
      '• 市场估值（V2）：中证全指/恒生指数 PB 只作市场参考，指数 PB 等于 2、高于 2 或缺失都不再停止配置。',
      '• R01 估值（V2）：0 < PB ≤ 1.5；或 PB > 1.5 且 PB×PE(TTM) 严格小于 22.5（等于 22.5 不通过）。',
      '• R02 十年 PB（V2）：最近十年（上市不足十年按上市以来）内 PB 曾严格大于 1，或有效正 PB 的最高值 ÷ 最低值 ≥ 3；窗口覆盖与观察年限随结果展示。',
    ]
    : [
      '• 准入（V1）：市场估值代理 PB 严格小于 2 才配置；PB 等于或高于 2 本轮不配置，PB 缺失按数据故障处理，不解释成便宜。',
      '• R01 当前 PB（V1）：0 < PB ≤ 1.5。',
      '• R02 十年 PB（V1）：最近十年内至少出现一次 PB 严格大于 1。',
    ]).concat([
    '• R04 股息率：近十二个月已实施、已除息的税前现金股息率严格大于 0。',
    '• R05 净资产：归母净资产折人民币不低于 100 亿元。',
    '• 排名：PB 升序、PE（TTM）升序、股息率降序，三项名次相加，越小越优；亏损与零利润按规则记分，不作为低估优先。',
    '• 组合：每市场 30 个等权席位，单一行业不超过该市场预算的 20%，合格股不足则留现金。',
  ]).join('\n');
}
function ssBuildEssentialsHelpText(state) {
  var rules = ssEssentialsRuleHelpText(ssIsV2(state));
  var item = (state && state.markets || []).find(function (entry) { return entry.market === state.market; });
  var lines = [
    '投资策略选股中心（页面只读数据库，不会触发外部采集）',
    '按低 PB、十年出现过高 PB、有现金分红、净资产达标四项条件筛股；A股与港股各自独立排名，每个市场最多 30 只等权席位。仅供研究参考，不构成投资建议。',
  ];
  if (item) {
    var isV2 = ssIsV2(state);
    var position = item.referencePosition === null || item.referencePosition === undefined
      ? (isV2 ? '不适用' : '本轮不配置')
      : Math.round(item.referencePosition * 100) + '%';
    var latest = item.latestRun || null;
    var latestText = latest
      ? (latest.period_key || latest.periodKey || latest.quarter || latest.as_of_date || latest.asOfDate || '') + '（' + (latest.selected_count === undefined ? latest.selectedCount : latest.selected_count) + ' 只）'
      : '尚未发布';
    var readiness = item.selectedPeriodStatus
      ? (item.selectedPeriodStatus.samePeriodPublished
        ? (item.activePeriodType === 'day' ? '今日已发布' : '本周已发布')
        : (item.activePeriodType === 'day' ? '今日待就绪' : '本周待就绪'))
      : '';
    var gateText = SS_GATE_TEXT[item.gate && item.gate.status] || (item.gate && item.gate.status) || '';
    lines.push('');
    lines.push('【' + item.label + (gateText ? ' · ' + gateText : '') + '】');
    lines.push('• ' + (item.proxyLabel || item.benchmarkLabel + ' PB（市场代理）') + '：' + (item.pb === null ? '--' : Number(item.pb).toFixed(3)) + ' ｜ ' + item.benchmarkLabel + ' PE（TTM）：' + (item.pe === null ? '--' : Number(item.pe).toFixed(2)));
    lines.push('• 估值日期：' + (item.asOfDate || '--') + ' ｜ PB 参考仓位：' + position);
    lines.push('• 所选周期最新来源：' + latestText + (readiness ? ' ｜ ' + (item.activePeriodType === 'day' ? '今日状态' : '本周状态') + '：' + readiness : ''));
    lines.push('• 口径：' + (item.valuationMethodLabel || '总市值加权') + (item.marketValuationRole === 'display_only' ? '；指数估值仅供参考，不决定是否配置。' : '；仅用于判断市场环境，不替代个股数据。'));
  }
  return lines.join('\n') + '\n\n' + rules;
}
function ssRenderRuleScope(state) {
  var isGraham = ssIsGraham(state);
  var scheme = isGraham ? 'graham_net_net' : 'essentials';
  document.querySelectorAll('[data-ss-scheme]').forEach(function (btn) {
    if (!btn || !btn.classList) return;
    var active = btn.dataset && btn.dataset.ssScheme === scheme;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    if (btn.dataset && btn.dataset.ssScheme === 'essentials') {
      btn.setAttribute('data-ss-help-text', ssBuildEssentialsHelpText(state));
    }
  });
  var heroDesc = ssEl('ss-hero-desc');
  if (heroDesc) {
    heroDesc.textContent = isGraham
      ? '格雷厄姆净流动资产法（G01）：筛选流动资产合计 − 流动负债合计 − 总市值 > 0 的深度低估标的，按净流动资产盈余占市值比降序排列。'
      : '按低 PB、十年出现过高 PB、有现金分红、净资产达标四项条件筛股；A股与港股各自独立排名，每个市场最多 30 只等权席位。仅供研究参考，不构成投资建议。';
  }
}

var ssDataGapSeq = 0;
var ssDataGapKey = '';

// 当日数据缺口提示（港股）：少数标的停牌无成交或本身没有 PB 时，不让整市场判成未就绪，
// 但必须在页面上如实列出"今天有几只缺数据"，避免把 686 只的结果误当成 690 只。
function ssRenderDataGap(payload) {
  var node = ssEl('ss-data-gap'); if (!node) return;
  if (payload && payload.market && String(payload.market).toUpperCase() !== 'HK') {
    node.hidden = true; node.textContent = ''; return;
  }
  var unpriced = (payload && payload.unpricedCodes) || [];
  var missingPb = (payload && payload.missingPbCodes) || [];
  if (!unpriced.length && !missingPb.length) { node.hidden = true; node.textContent = ''; return; }
  var parts = [];
  if (unpriced.length) parts.push('停牌/无成交 ' + unpriced.length + ' 只（' + unpriced.slice(0, 5).join('、') + (unpriced.length > 5 ? ' 等' : '') + '）');
  if (missingPb.length) parts.push('当日无估值 ' + missingPb.length + ' 只（' + missingPb.slice(0, 5).join('、') + (missingPb.length > 5 ? ' 等' : '') + '）');
  var target = Number((payload && payload.targetCount) || 0);
  var missVal = Number((payload && payload.missingValuationCount) || 0);
  var usable = target > 0 ? Math.max(target - missVal, 0) : 0;
  node.textContent = '港股 ' + (payload && payload.asOfDate ? payload.asOfDate : '') + ' 有 ' + (unpriced.length + missingPb.length)
    + ' 只缺数据：' + parts.join('；') + (usable ? '。选股按其余 ' + usable + ' 只计算。' : '。');
  node.hidden = false;
}

function ssRefreshDataGap(state) {
  var node = ssEl('ss-data-gap'); if (!node) return;
  if (!state || state.market !== 'HK') {
    ssDataGapSeq += 1;
    node.hidden = true; node.textContent = ''; ssDataGapKey = ''; return;
  }
  var asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(state.asOfDate || '')) ? String(state.asOfDate) : '';
  if (!asOf) {
    ssDataGapSeq += 1;
    node.hidden = true; node.textContent = ''; ssDataGapKey = ''; return;
  }
  var key = 'HK:' + asOf;
  if (key === ssDataGapKey) return;
  ssDataGapKey = key;
  var api = typeof window !== 'undefined' ? window.StockSelectionApi : null;
  if (!api || typeof api.getReadiness !== 'function') return;
  var seq = ++ssDataGapSeq;
  api.getReadiness('HK', asOf, 'day').then(function (payload) {
    var activeMarket = window.StockSelectionPresenter && window.StockSelectionPresenter.state
      ? window.StockSelectionPresenter.state.market : state.market;
    if (seq !== ssDataGapSeq || state.market !== 'HK' || activeMarket !== 'HK') return;
    ssRenderDataGap(payload);
  }).catch(function () {
    if (seq !== ssDataGapSeq) return;
    node.hidden = true; node.textContent = ''; ssDataGapKey = '';
  });
}

function ssRenderMarkets(state) {
  ssRefreshDataGap(state);
  var root = ssEl('ss-market-cards'); if (!root) return; ssCloseMetricTooltip(false); ssRenderMarketTabs(state);
  root.hidden = true;
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('[data-ss-scheme]').forEach(function (btn) {
      if (btn && btn.dataset && btn.dataset.ssScheme === 'essentials') {
        btn.setAttribute('data-ss-help-text', ssBuildEssentialsHelpText(state));
      }
    });
  }
  var item = (state.markets || []).find(function (entry) { return entry.market === state.market; });
  if (!item) { root.innerHTML = '<div class="ss-empty">当前市场暂无概览数据</div>'; return; }
  var isV2 = ssIsV2(state);
  // V2 不设指数门槛：没有参考仓位时显示“不适用”，V1 保持原有“本轮不配置”。
  var position = item.referencePosition === null || item.referencePosition === undefined
    ? (isV2 ? '不适用' : '本轮不配置')
    : Math.round(item.referencePosition * 100) + '%';
  var latest = item.latestRun || null; var latestText = latest ? (latest.period_key || latest.periodKey || latest.quarter || latest.as_of_date || latest.asOfDate || '') + '（' + (latest.selected_count === undefined ? latest.selectedCount : latest.selected_count) + ' 只）' : '尚未发布';
  var readiness = item.selectedPeriodStatus
    ? (item.selectedPeriodStatus.samePeriodPublished
      ? (item.activePeriodType === 'day' ? '今日已发布' : '本周已发布')
      : (item.activePeriodType === 'day' ? '今日待就绪' : '本周待就绪')) : '';
  // 2026-11-22（#41）：V2“指数仅参考”的说明就挂在状态标签本身，复用既有浮层的焦点/悬停/点按机制。
  var gateStatus = item.gate.status;
  var gateText = SS_GATE_TEXT[gateStatus] || gateStatus;
  var gateBadge = gateStatus === 'not_required'
    ? '<button type="button" class="ss-gate ss-gate-not_required ss-gate-help" data-ss-metric-help="指数仅参考" data-ss-help-text="中证全指/恒生指数的 PB、PE 仅作市场参考，不影响个股筛选、排名与组合发布。" aria-label="查看指数仅参考说明">' + ssEsc(gateText) + '</button>'
    : '<span class="ss-gate ss-gate-' + ssEsc(gateStatus) + '">' + ssEsc(gateText) + '</span>';
  root.innerHTML = '<div class="ss-card bond-feature-stat active"><div class="ss-card-head"><strong>' + ssEsc(item.label) + '</strong><span class="ss-gate-wrap">' + gateBadge + '</span></div><div class="ss-card-body">'
    + '<div><span>' + ssEsc(item.proxyLabel || item.benchmarkLabel + ' PB（市场代理）') + '</span><strong>' + (item.pb === null ? '--' : Number(item.pb).toFixed(3)) + '</strong></div>'
    + '<div><span>' + ssEsc(item.benchmarkLabel) + ' PE（TTM）</span><strong>' + (item.pe === null ? '--' : Number(item.pe).toFixed(2)) + '</strong></div>'
    + '<div><span>估值日期</span><strong>' + ssEsc(item.asOfDate || '--') + '</strong></div><div><span>PB 参考仓位</span><strong>' + ssEsc(position) + '</strong></div>'
    + '<div><span>所选周期最新来源</span><strong>' + ssEsc(latestText) + '</strong></div>' + (readiness ? '<div><span>' + (item.activePeriodType === 'day' ? '今日状态' : '本周状态') + '</span><strong>' + ssEsc(readiness) + '</strong></div>' : '')
    + '</div><div class="ss-card-note">口径：' + ssEsc(item.valuationMethodLabel || '总市值加权') + (item.marketValuationRole === 'display_only' ? '；指数估值仅供参考，不决定是否配置。' : '；仅用于判断市场环境，不替代个股数据。') + '</div></div>';
}

function ssRenderRuns(state) {
  var select = ssEl('ss-run-select'); if (!select) return; var runs = state.runs || [];
  if (!runs.length) { select.innerHTML = '<option value="">暂无已发布公共来源</option>'; select.disabled = true; } else {
    select.disabled = false; select.innerHTML = runs.map(function (run) {
      var period = run.periodKey || run.quarter || run.asOfDate; var label = period + ' · ' + (SS_RUN_KIND_TEXT[run.runKind] || run.runKind) + ' · ' + run.selectedCount + ' 只';
      return '<option value="' + ssEsc(run.runId) + '"' + (Number(run.runId) === Number(state.sourceRunId) ? ' selected' : '') + '>' + ssEsc(label) + '</option>';
    }).join('');
  }
  var more = ssEl('ss-run-load-more'); if (more) more.disabled = state.runs.length >= state.runTotal || !runs.length;
}
function ssRenderRunHeader(state) {
  var root = ssEl('ss-run-header'); if (!root) return; ssCloseMetricTooltip(false); var run = state.run;
  if (!run) { root.innerHTML = ''; return; }
  var quality = SS_STATUS_TEXT.quality[run.qualityStatus] || run.qualityStatus; var business = SS_STATUS_TEXT.business[run.businessStatus] || run.businessStatus; var execution = SS_STATUS_TEXT.execution[run.executionStatus] || run.executionStatus;
  var personal = run.runKind === 'personal' ? '<span class="ss-tag ss-tag-ok">个人组合</span> 来源 #' + ssEsc(run.sourceRunId || state.sourceRunId) + ' · 设置版本 ' + ssEsc(run.settingsRevision || '--') : '<span class="ss-tag">公共来源</span>';
  var runQuality = (run.inputManifest && run.inputManifest.quality) || (run.quality) || {};
  var runPassed = run.passedCount != null ? Number(run.passedCount)
    : (runQuality.passed != null ? Number(runQuality.passed) : (runQuality.poolSize != null ? Number(runQuality.poolSize) : null));
  root.innerHTML = '<div class="ss-run-meta">' + personal + '<span>批次 #' + ssEsc(run.runId) + '</span><span>周期 ' + ssEsc(run.periodKey || run.quarter || '--') + '</span><span>目标日 ' + ssEsc(run.asOfDate) + '</span><span>策略 ' + ssEsc(run.strategyVersion) + '</span><span>执行：' + ssEsc(execution) + '</span><span>质量：' + ssEsc(quality) + '</span><span>业务：' + ssEsc(business) + '</span></div>'
    + '<div class="ss-run-note">筛选原始股票 ' + ssEsc(run.universeCount) + ' 只'
    + (runPassed !== null && isFinite(runPassed) ? '，符合要求 ' + ssEsc(runPassed) + ' 只' : '')
    + '，入选 ' + ssEsc(run.selectedCount) + ' 只（待补 ' + ssEsc(run.pendingCount) + ' 只）。来源、周期和设置版本均绑定当前页面上下文。</div>'
    + (state.pendingSimulation && !state.simulationError ? '<div class="ss-run-note" role="status" aria-live="polite">个人组合更新中（设置版本 ' + ssEsc(state.pendingSimulation.settingsRevision) + '）；当前展示结果尚未更新，请等待组合与候选状态读取完成。</div>' : '')
    + (state.simulationError && state.pendingSimulation ? '<div class="ss-run-error">'
      + (state.simulationError.code === 'STOCK_SELECTION_POSITION_REQUIRED'
        ? '个人组合暂未生成：当前来源未记录有效仓位，请选择其他公共来源。'
        : state.simulationError.status === 403 || state.pendingSimulation.noRetry
          ? '当前账号无权生成个人组合，已停止重试写入。'
          : state.simulationError.code === 'STOCK_SELECTION_SETTINGS_REVISION_CONFLICT'
            ? '设置版本已变化，已刷新最新设置；重试时会合并本次排除操作。'
            : '个人组合更新失败，排除设置已保存。')
      + (state.simulationError.status === 403 || state.pendingSimulation.noRetry || state.simulationError.code === 'STOCK_SELECTION_POSITION_REQUIRED' ? '' : '<button type="button" class="btn btn-outline btn-sm" id="ss-retry-simulation">'
        + (state.simulationError.code === 'STOCK_SELECTION_POSITION_REQUIRED' ? '刷新设置并重试' : '重试更新个人组合') + '</button>')
      + '</div>' : '');
  var retry = ssEl('ss-retry-simulation');
  if (retry) retry.addEventListener('click', function () { if (window.StockSelectionPresenter && window.StockSelectionPresenter.retrySimulation) window.StockSelectionPresenter.retrySimulation(); });
}

// 表头说明由标题文字本身承载：不再另放圆形 ⓘ；使用原生 button 保留
// 悬停/聚焦/点按/Enter/Space 行为，视觉上仍只是可聚焦的标题文字。
function ssHelp(label, text, helpKey) {
  var key = helpKey || label;
  return '<button type="button" class="ss-metric-help" data-ss-metric-help="' + ssEsc(key) + '" data-ss-help-text="' + ssEsc(text) + '" aria-label="查看' + ssEsc(key) + '说明">' + ssEsc(label) + '</button>';
}
var SS_PERSONAL_REASON_TEXT = {
  user_excluded_instrument: '个人排除股票', user_excluded_industry: '个人排除行业',
  annual_anomaly: '年度财务异常', annual_anomaly_pending: '年度财务异常待核验',
  annual_anomaly_not_evaluable: '年度财务异常不可评估', risk_held: '风险暂缓',
  rule_or_data_pending: '规则或排名数据待补', rule_not_passed: '基础规则不符合',
  rule_not_evaluable: '基础规则不可评估', industry_unverified: '行业待核验',
  industry_limit: '行业上限', slots_full: '席位已满', zero_position: '本批次零仓位，保留观察',
  not_selected: '历史结果未记录具体原因',
};
function ssPersonalCandidateLabel(item) {
  if (item.personalSelected) return '<span class="ss-tag ss-tag-ok">个人入选</span>';
  var reasons = item.personalNonSelectionReasons || item.personalExclusionReasons || [];
  if (!item.personalExcluded && item.personalStatus !== 'not_selected' && !reasons.length) return '';
  if (!reasons.length) reasons = ['not_selected'];
  return '<span class="ss-tag ss-tag-warn">' + (item.personalExcluded ? '个人排除：' : '个人未入选：')
    + reasons.map(function (reason) { return ssEsc(SS_PERSONAL_REASON_TEXT[reason] || reason); }).join('、') + '</span>';
}
function ssRowActionIcon(kind) {
  if (kind === 'exclude-instrument') return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M4.2 11.8L11.8 4.2"/></svg>';
  if (kind === 'restore-instrument') return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.4-3.5L3 6"/><path d="M3 2.5V6h3.5"/></svg>';
  if (kind === 'exclude-industry') return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 13.5V4.5l4-2v11M6.5 6.5h7v7H2.5M9 9.5h2M9 11.5h2"/><path d="M2 14L14 2"/></svg>';
  return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 13.5V4.5l4-2v11M6.5 6.5h7v7H2.5"/><path d="M9.5 9.5l1.5 1.5 2.5-2.5"/></svg>';
}
// 2027-01-02（反馈 #341）：行操作按钮的公共浮框文案（走全站 .app-help + data-help 机制）。
var SS_ROW_ACTION_HELP = {
  'exclude-instrument': '排除该股票，后续个人筛选结果将不再包含它',
  'restore-instrument': '取消对该股票的排除',
  'exclude-industry': '排除该股票所属行业，后续个人筛选结果将排除该行业',
  'restore-industry': '取消对该行业的排除',
  'industry-missing': '暂无有效行业信息，无法按行业排除',
};
function ssIndustryAction(item) {  var industry = item.industry; var attrs = ' data-ss-code="' + ssEsc(item.code) + '" data-ss-name="' + ssEsc(item.name || '') + '" data-ss-instrument-id="' + ssEsc(item.instrumentId) + '"';
  var industryAttrs = industry ? attrs + ' data-ss-industry-code="' + ssEsc(industry.code) + '" data-ss-industry-name="' + ssEsc(industry.name || '') + '" data-ss-industry-system="' + ssEsc(industry.system || '') + '" data-ss-industry-version="' + ssEsc(industry.version || '') + '"' : attrs;
  var reasons = Array.isArray(item.personalExclusionReasons) ? item.personalExclusionReasons : [];
  var stockLabel = item.name || item.code || '该股票';
  var industryLabel = industry ? (industry.name || industry.code || '该行业') : '';
  // 2026-11-22（#39）/ 2026-12-22（#300）：操作列改为紧凑图标按钮，保留原有点击行为、无障碍标签及已排除高亮。
  // 2027-01-02（反馈 #341）：操作按钮提示改走全站公共浮框（.app-help + data-help），不再用浏览器原生 title。
  var instrumentAction = reasons.includes('user_excluded_instrument')
    ? '<button type="button" class="ss-row-action ss-row-action-icon app-help ss-row-action-on" data-ss-action="restore-instrument" aria-label="恢复股票 ' + ssEsc(stockLabel) + '" data-help="' + ssEsc(SS_ROW_ACTION_HELP['restore-instrument']) + '"' + attrs + '>' + ssRowActionIcon('restore-instrument') + '</button>'
    : '<button type="button" class="ss-row-action ss-row-action-icon app-help" data-ss-action="exclude-instrument" aria-label="排除股票 ' + ssEsc(stockLabel) + '" data-help="' + ssEsc(SS_ROW_ACTION_HELP['exclude-instrument']) + '"' + attrs + '>' + ssRowActionIcon('exclude-instrument') + '</button>';
  var industryAction = !industry
    ? '<span class="ss-disabled-note app-help" data-help="' + ssEsc(SS_ROW_ACTION_HELP['industry-missing']) + '" aria-label="行业信息缺失">—</span>'
    : reasons.includes('user_excluded_industry')
      ? '<button type="button" class="ss-row-action ss-row-action-icon app-help ss-row-action-on" data-ss-action="restore-industry" aria-label="恢复行业 ' + ssEsc(industryLabel) + '" data-help="' + ssEsc(SS_ROW_ACTION_HELP['restore-industry']) + '"' + industryAttrs + '>' + ssRowActionIcon('restore-industry') + '</button>'
      : '<button type="button" class="ss-row-action ss-row-action-icon app-help" data-ss-action="exclude-industry" aria-label="排除行业 ' + ssEsc(industryLabel) + '" data-help="' + ssEsc(SS_ROW_ACTION_HELP['exclude-industry']) + '"' + industryAttrs + '>' + ssRowActionIcon('exclude-industry') + '</button>';
  // 反馈 F-07：独立可触摸的操作说明入口（点它只看说明，不会触发排除/恢复）。
  var rowHelpText = '排除股票：' + SS_ROW_ACTION_HELP['exclude-instrument'] + '\n'
    + '排除行业：' + SS_ROW_ACTION_HELP['exclude-industry'] + '\n'
    + '修正/恢复：' + SS_ROW_ACTION_HELP['restore-instrument'] + '；' + SS_ROW_ACTION_HELP['restore-industry'];
  var rowHelp = '<button type="button" class="ss-row-help app-help" aria-label="查看操作说明" data-help="' + ssEsc(rowHelpText) + '">?</button>';
  return '<div class="ss-row-actions">' + instrumentAction + industryAction + rowHelp + '</div>';
}

function ssActionFamily(action) {
  return action && action.indexOf('instrument') >= 0 ? 'instrument' : action && action.indexOf('industry') >= 0 ? 'industry' : null;
}

function ssCloseRowActionMenus(root) {
  // 行操作已改为行内按钮，没有折叠菜单；保留入口兼容 Presenter 调用，并清理历史遗留的展开节点。
  var scope = root || document;
  if (!scope || !scope.querySelectorAll) return;
  scope.querySelectorAll('details.ss-row-actions[open]').forEach(function (details) { details.open = false; });
}

function ssRestoreRowFocus(root, focusedCode, focusedAction, focusedActionFamily, fallback) {
  if (!focusedCode) return false;
  var focusedNodes = root.querySelectorAll('[data-ss-code]');
  for (var index = 0; index < focusedNodes.length; index += 1) {
    if (focusedNodes[index].getAttribute('data-ss-code') !== focusedCode) continue;
    var target = null;
    var actionNodes = focusedNodes[index].querySelectorAll('[data-ss-action]');
    if (focusedAction) {
      for (var actionIndex = 0; actionIndex < actionNodes.length; actionIndex += 1) {
        var actionKind = actionNodes[actionIndex].getAttribute('data-ss-action');
        if (actionKind === focusedAction || focusedActionFamily && actionKind.indexOf(focusedActionFamily) >= 0) { target = actionNodes[actionIndex]; break; }
      }
    } else target = focusedNodes[index];
    if (target && typeof target.focus === 'function') target.focus();
    return !!target;
  }
  var targetFallback = fallback || root;
  if (targetFallback && typeof targetFallback.focus === 'function') {
    if (!targetFallback.hasAttribute('tabindex')) targetFallback.setAttribute('tabindex', '-1');
    targetFallback.focus();
  }
  return false;
}

function ssExtraPrice(item) {
  var value = item && item.currentPrice;
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--';
  var currency = String((item && item.priceCurrency) || '').toUpperCase();
  if (typeof fmtMoney === 'function' && currency) return escapeHtml(fmtMoney(Number(value), currency));
  return escapeHtml(Number(value).toFixed(2));
}
function ssExtraPercent(value) {
  if (value === null || value === undefined || value === '') return '--';
  var n = Number(value);
  return Number.isFinite(n) ? escapeHtml(n.toFixed(2) + '%') : '--';
}
function ssExtraPbPercentile(value) {
  if (value === null || value === undefined || value === '') return '--';
  var n = Number(value);
  return Number.isFinite(n) ? escapeHtml(n.toFixed(1) + '%') : '--';
}
// #300：总市值按市场原币种（A 股人民币亿元 / 港股亿港元）展示，避免与「净资产（人民币）」混看。
function ssExtraMarketCap(item) {
  var raw = item && item.totalMarketCap;
  if (raw === null || raw === undefined || raw === '') return '—';
  var n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '—';
  var currency = String((item && item.totalMarketCapCurrency) || (item && item.priceCurrency) || '').trim().toUpperCase();
  var unit = currency === 'HKD' ? ' 亿港元' : currency === 'CNY' ? ' 亿元' : ' 亿';
  return escapeHtml((n / 1e8).toFixed(2) + unit);
}
function ssRenderCandidates(state) {
  var root = ssEl('ss-candidates'); if (!root) return; ssCloseMetricTooltip(false); var list = state.candidates || [];
  var oldViewport = root.querySelector('.biz-table-scroll');
  var oldScrollLeft = oldViewport ? oldViewport.scrollLeft : null;
  var active = document.activeElement; var focusedRow = active && root.contains(active) ? active.closest('tr[data-ss-code]') : null;
  var focusedCode = focusedRow ? focusedRow.getAttribute('data-ss-code') : null;
  var focusedAction = active && focusedRow ? active.getAttribute('data-ss-action') : null;
  var focusedActionFamily = ssActionFamily(focusedAction);
  if (!list.length) {
    root.innerHTML = '<div class="ss-empty">' + (state.viewMode === 'realtime' ? '当前市场 / 目标日 / 策略暂无候选结果' : '当前市场 / 周期 / 来源暂无候选结果') + '</div>';
    if (focusedRow) ssRestoreRowFocus(root, focusedCode, focusedAction, focusedActionFamily, ssEl('ss-exclusions') || ssEl('ss-run-header') || root);
    return;
  }
  var isGraham = ssIsGraham(state);
  var fmtYi = function (val) {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return '--';
    return (Number(val) / 1e8).toFixed(2) + ' 亿';
  };
  var rows = list.map(function (item) {
    var order = item.selectionOrder === null || item.selectionOrder === undefined ? '--' : item.selectionOrder;
    var status = item.filterStatus === 'PASS' ? (isGraham ? '<span class="ss-tag ss-tag-ok">G01通过</span>' : '<span class="ss-tag ss-tag-ok">四项通过</span>') : item.filterStatus === 'FAIL' ? '<span class="ss-tag ss-tag-bad">不符合</span>' : (item.filterStatus === 'NOT_APPLICABLE' ? '<span class="ss-tag">不适用</span>' : '<span class="ss-tag ss-tag-warn">数据待补</span>');
    var personal = ssPersonalCandidateLabel(item);
    var reasons = (item.exclusionReasons || []).filter(function (reason) { return reason && reason.rule; }).map(function (reason) { return ssEsc(reason.code); }).join('、');
    var industry = item.industry ? ssEsc(item.industry.name || item.industry.code) : '分类待核验';
    if (isGraham) {
      var gm = (item.detail && item.detail.graham) || {};
      var mcToNcav = gm.mcToNcav === null || gm.mcToNcav === undefined ? '--' : Number(gm.mcToNcav).toFixed(2) + '×';
      var surplusPct = gm.surplusRatio === null || gm.surplusRatio === undefined ? '' : '<div class="ss-sub">' + (Number(gm.surplusRatio) * 100).toFixed(1) + '%</div>';
      return '<tr data-ss-code="' + ssEsc(item.code) + '" tabindex="0"><td class="text-right">' + ssEsc(order) + '</td><td><button type="button" class="ss-stock-link" data-ss-analysis="' + ssEsc(item.code) + '">' + ssEsc(item.name || item.code) + '</button><div class="ss-sub">' + ssEsc(item.code) + '</div></td><td>' + industry + '</td>'
        + '<td>' + ssEsc(gm.periodEnd || (item.detail && item.detail.periodEnd) || '--') + '</td>'
        + '<td class="text-right">' + ssExtraPrice(item) + '</td>'
        + '<td class="text-right">' + ssExtraPercent(item.roe) + '</td>'
        + '<td class="text-right">' + ssExtraPercent(item.roa) + '</td>'
        + '<td class="text-right">' + fmtYi(gm.currentAssets) + '</td>'
        + '<td class="text-right">' + fmtYi(gm.currentLiabilities) + '</td>'
        + '<td class="text-right">' + fmtYi(gm.ncav) + '</td>'
        + '<td class="text-right">' + fmtYi(gm.totalMarketCap) + '</td>'
        + '<td class="text-right">' + fmtYi(gm.netNetSurplus) + surplusPct + '</td>'
        + '<td class="text-right">' + mcToNcav + '</td>'
        + '<td class="text-right">' + (item.currentPb === null ? '--' : Number(item.currentPb).toFixed(3)) + '</td>'
        + '<td class="text-right">' + ssExtraPbPercentile(item.pbPercentile) + '</td>'
        + '<td class="text-right">' + (item.currentPe === null ? '--' : Number(item.currentPe).toFixed(2)) + '</td>'
        + '<td class="text-right">' + (item.dividendYield === null ? '--' : (Number(item.dividendYield) * 100).toFixed(2) + '%') + '</td>'
        + '<td>' + status + (personal ? '<div class="ss-sub">' + personal + '</div>' : '') + ' ' + ssIndustryAction(item) + '</td></tr>';
    }
    var ratio = item.pbPositiveExtremaRatio === null || item.pbPositiveExtremaRatio === undefined ? '--' : Number(item.pbPositiveExtremaRatio).toFixed(2) + '×';
    var product = item.pbPeProduct === null || item.pbPeProduct === undefined ? '--' : Number(item.pbPeProduct).toFixed(2);
    return '<tr data-ss-code="' + ssEsc(item.code) + '" tabindex="0"><td class="text-right">' + ssEsc(order) + '</td><td><button type="button" class="ss-stock-link" data-ss-analysis="' + ssEsc(item.code) + '">' + ssEsc(item.name || item.code) + '</button><div class="ss-sub">' + ssEsc(item.code) + '</div></td><td>' + industry + '</td>'
      + '<td class="text-right">' + ssExtraPrice(item) + '</td><td class="text-right">' + ssExtraMarketCap(item) + '</td><td class="text-right">' + ssExtraPercent(item.roe) + '</td><td class="text-right">' + ssExtraPercent(item.roa) + '</td>'
      + '<td class="text-right">' + (item.currentPb === null ? '--' : Number(item.currentPb).toFixed(3)) + '</td><td class="text-right">' + (item.historicalPbMin === null || item.historicalPbMin === undefined ? '--' : Number(item.historicalPbMin).toFixed(3) + ' ~ ' + (item.historicalPbMax === null ? '--' : Number(item.historicalPbMax).toFixed(3))) + '</td><td class="text-right">' + ratio + '</td><td class="text-right">' + ssExtraPbPercentile(item.pbPercentile) + '</td><td class="text-right">' + (item.currentPe === null ? '--' : Number(item.currentPe).toFixed(2)) + '</td><td class="text-right">' + product + '</td><td class="text-right">' + (item.dividendYield === null ? '--' : (Number(item.dividendYield) * 100).toFixed(2) + '%') + '</td><td class="text-right">' + (item.equityCny === null ? '--' : (Number(item.equityCny) / 1e8).toFixed(1) + ' 亿') + '</td><td class="text-right">' + [item.pbRank, item.peRank, item.dividendRank].map(function (v) { return v === null || v === undefined ? '--' : v; }).join(' / ') + '</td><td class="text-right">' + (item.totalScore === null || item.totalScore === undefined ? '--' : item.totalScore) + '</td><td>' + status + (personal ? '<div class="ss-sub">' + personal + '</div>' : '') + (reasons ? '<div class="ss-sub">' + reasons + '</div>' : '') + '</td><td class="ss-col-actions">' + ssIndustryAction(item) + '</td></tr>';
  }).join('');
  var theadHtml = isGraham
    ? '<tr><th class="text-right">排名</th><th>代码/名称</th><th>行业</th><th class="text-right">' + ssHelp('当前股价', '目标日收盘价；港股按港元显示，A股按人民币显示。') + '</th><th class="text-right">' + ssHelp('ROE', '最新完整年度净资产收益率（归母净利润 ÷ 平均归母净资产，财务指标表口径）；缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('ROA', '最新完整年度总资产收益率（归母净利润 ÷ 平均总资产，财务指标表口径）；缺失显示“—”。') + '</th><th>财报期</th><th class="text-right">流动资产合计</th><th class="text-right">流动负债合计</th><th class="text-right">净流动资产(NCAV)</th><th class="text-right">总市值</th><th class="text-right">净流动资产盈余</th><th class="text-right">市值/净流动资产</th><th class="text-right">PB</th><th class="text-right">' + ssHelp('当前PB近十年百分位', '近十年有效正PB交易日中，PB不高于当前值的交易日占比；越低表示当前PB越接近十年低位。') + '</th><th class="text-right">PE(TTM)</th><th class="text-right">股息率</th><th class="ss-col-actions">状态/操作</th></tr>'
    : '<tr><th class="text-right">名次</th><th>证券</th><th>' + ssHelp('行业', '按来源批次冻结的分类体系、版本和行业代码识别；缺失时不能按行业排除。') + '</th><th class="text-right">' + ssHelp('当前股价', '目标日收盘价；港股按港元显示，A股按人民币显示。') + '</th><th class="text-right">' + ssHelp('总市值', '目标日收盘总市值（非实时，与当前股价同日），A股按亿元人民币、港股按亿港元显示，缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('ROE', '最新完整年度净资产收益率（归母净利润 ÷ 平均归母净资产，财务指标表口径）；缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('ROA', '最新完整年度总资产收益率（归母净利润 ÷ 平均总资产，财务指标表口径）；缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('PB', '当前来源批次的市净率；缺值显示“—”，不当作 0。') + '</th><th class="text-right">十年 PB 区间</th><th class="text-right">' + ssHelp('正极值比', '最近十年有效正 PB 的最高值 ÷ 最低值；覆盖不足或无有效正值时不评估。') + '</th><th class="text-right">' + ssHelp('当前PB近十年百分位', '近十年有效正PB交易日中，PB不高于当前值的交易日占比；越低表示当前PB越接近十年低位。') + '</th><th class="text-right">' + ssHelp('PE（TTM）', '滚动十二个月市盈率，按来源批次的财务可见性冻结；亏损/零利润不伪造为低 PE。') + '</th><th class="text-right">' + ssHelp('PB×PE', '仅当 PB 超过阈值且 PE（TTM）为正时计算；直接 PB 阈值通过、PE 缺失、非正或口径不一致时显示“—”，不表示读取失败。') + '</th><th class="text-right">' + ssHelp('股息率', '按来源批次冻结的股息率；缺失显示“—”，不混入另行估算值。') + '</th><th class="text-right">净资产（人民币）</th><th class="text-right">三项名次</th><th class="text-right">总分</th><th>结论</th><th class="ss-col-actions">操作</th></tr>';
  root.innerHTML = '<div class="biz-table-scroll"><table class="biz-table"><thead>' + theadHtml + '</thead><tbody>' + rows + '</tbody></table></div><div class="ss-list-foot">已显示 ' + list.length + ' / ' + state.candidateTotal + ' 只<button class="btn btn-outline btn-sm" id="ss-load-more"' + (list.length >= state.candidateTotal ? ' disabled' : '') + '>加载更多</button></div>';
  var newViewport = root.querySelector('.biz-table-scroll'); if (newViewport && oldScrollLeft !== null) newViewport.scrollLeft = oldScrollLeft;
  if (focusedCode) ssRestoreRowFocus(root, focusedCode, focusedAction, focusedActionFamily, root.querySelector('.ss-list-foot') || ssEl('ss-exclusions') || root);
  var more = ssEl('ss-load-more'); if (more) more.addEventListener('click', function () { if (window.StockSelectionPresenter) window.StockSelectionPresenter.loadMore(); });
  if (window.BusinessTable) window.BusinessTable.attach(root, { page: '#main-stock-selection' });
  if (state.viewMode === 'realtime') ssRenderRealtimeHeader(state); else ssRenderRunHeader(state);
}

function ssRenderPortfolio(state) {
  var root = ssEl('ss-portfolio'); if (!root) return; ssCloseMetricTooltip(false);
  var active = document.activeElement;
  var focusedRow = active && root.contains(active) ? active.closest('tr[data-ss-code]') : null;
  var focusedCode = focusedRow ? focusedRow.getAttribute('data-ss-code') : null;
  var focusedAction = active && focusedRow ? active.getAttribute('data-ss-action') : null;
  var focusedActionFamily = ssActionFamily(focusedAction);
  var portfolio = state.portfolio;
  if (!portfolio) { root.innerHTML = '<div class="ss-empty">' + (state.viewMode === 'realtime' ? '当前市场 / 目标日 / 策略暂无目标组合' : '当前市场 / 周期 / 来源暂无目标组合') + '</div>'; return; }
  var rows = (portfolio.members || []).map(function (member) {
    var industry = member.industryCode ? { code: member.industryCode, name: member.industryName, system: member.industrySystem, version: member.industryVersion } : null;
    var item = { code: member.code, name: member.name, instrumentId: member.instrumentId, industry: industry };
    // 2026-11-22（#39）：权重只在组合摘要和行业分布里说明，成员行改成四项基本面指标。
    var pe = member.currentPe === null || member.currentPe === undefined ? '--' : Number(member.currentPe).toFixed(2);
    var dividend = member.dividendYield === null || member.dividendYield === undefined ? '--' : (Number(member.dividendYield) * 100).toFixed(2) + '%';
    var debtRatio = member.debtToAssetRatio === null || member.debtToAssetRatio === undefined ? '--' : (Number(member.debtToAssetRatio) * 100).toFixed(2) + '%';
    var profitYoy = member.latestProfitYoy === null || member.latestProfitYoy === undefined ? '--'
      : (Number(member.latestProfitYoy) > 0 ? '+' : '') + (Number(member.latestProfitYoy) * 100).toFixed(2) + '%';
    var profitPeriod = member.latestProfitPeriodEnd ? '<div class="ss-sub">报告期 ' + ssEsc(member.latestProfitPeriodEnd) + '</div>' : '';
    return '<tr data-ss-code="' + ssEsc(member.code) + '"><td class="text-right">' + ssEsc(member.slotNo) + '</td><td><button type="button" class="ss-stock-link" data-ss-analysis="' + ssEsc(member.code) + '">' + ssEsc(member.name || member.code) + '</button><div class="ss-sub">' + ssEsc(member.code) + '</div></td><td>' + ssEsc(member.industryName || '分类待核验') + '</td>'
      + '<td class="text-right">' + ssExtraPrice(member) + '</td><td class="text-right">' + ssExtraMarketCap(member) + '</td><td class="text-right">' + ssExtraPercent(member.roe) + '</td><td class="text-right">' + ssExtraPercent(member.roa) + '</td>'
      + '<td class="text-right">' + (member.currentPb === null || member.currentPb === undefined ? '--' : Number(member.currentPb).toFixed(3)) + '</td><td class="text-right">' + ssExtraPbPercentile(member.pbPercentile) + '</td><td class="text-right">' + pe + '</td><td class="text-right">' + dividend + '</td><td class="text-right">' + debtRatio + '</td><td class="text-right">' + profitYoy + profitPeriod + '</td><td>' + (member.issuerDuplicate ? '<span class="ss-tag ss-tag-warn">A/H 重复暴露</span>' : '') + '</td><td class="ss-col-actions">' + ssIndustryAction(item) + '</td></tr>';
  }).join('');
  var empty = portfolio.members.length ? '' : '<div class="ss-empty">本来源没有可买入席位；空席和剩余仓位保留现金，不放大单只权重。</div>';
   var industries = (portfolio.industryBreakdown || []).map(function (item) { var marketWeight = item.weightInMarketBudget === null || item.weightInMarketBudget === undefined ? '--' : (Number(item.weightInMarketBudget) * 100).toFixed(2) + '%'; var limit = item.limitRatio === null || item.limitRatio === undefined ? '--' : (Number(item.limitRatio) * 100).toFixed(0) + '%'; return '<li>' + ssEsc(item.industryName || item.industryCode) + '：' + ssEsc(item.count) + ' 只，占市场预算 ' + marketWeight + '（上限 ' + limit + '）</li>'; }).join('');
  root.innerHTML = empty + (rows ? '<div class="biz-table-scroll"><table class="biz-table"><thead><tr><th class="text-right">' + ssHelp('席位', '来源批次按原始排名和席位规则冻结的目标位置；空席保留现金。') + '</th><th>证券</th><th>行业</th><th class="text-right">' + ssHelp('当前股价', '目标日收盘价；港股按港元显示，A股按人民币显示。') + '</th><th class="text-right">' + ssHelp('总市值', '目标日收盘总市值（非实时，与当前股价同日），A股按亿元人民币、港股按亿港元显示，缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('ROE', '最新完整年度净资产收益率（归母净利润 ÷ 平均归母净资产，财务指标表口径）；缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('ROA', '最新完整年度总资产收益率（归母净利润 ÷ 平均总资产，财务指标表口径）；缺失显示“—”。') + '</th><th class="text-right">' + ssHelp('PB', '当前来源批次冻结的市净率；缺失显示“—”，不当作 0。') + '</th><th class="text-right">' + ssHelp('当前PB近十年百分位', '近十年有效正PB交易日中，PB不高于当前值的交易日占比；越低表示当前PB越接近十年低位。') + '</th><th class="text-right">' + ssHelp('PE（TTM）', '滚动十二个月市盈率，按来源批次的财务可见性冻结；亏损/零利润不伪造为低 PE。') + '</th><th class="text-right">' + ssHelp('股息率', '按来源批次冻结的股息率；缺失显示“—”，不混入另行估算值。') + '</th><th class="text-right">' + ssHelp('资产负债率', '最新已公告合并资产负债表的负债合计 ÷ 资产合计；资产合计非正或币种不可比时显示“—”。') + '</th><th class="text-right">' + ssHelp('最近财报利润同比', '最新已公告合并利润表（含一季报/半年报/三季报/年报）归母净利润相对上年同报告期的变化；缺同期数据或上年同期为 0 时显示“—”。') + '</th><th>提示</th><th class="ss-col-actions">操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '')
    + '<div class="ss-portfolio-summary">实际仓位 ' + (portfolio.positionRatio === null ? '—' : (Number(portfolio.positionRatio) * 100).toFixed(0) + '%') + '；已填 ' + portfolio.selectedCount + '/' + portfolio.slots + ' 席，空席 ' + portfolio.unfilledSlots + '；股票占市场预算 ' + (portfolio.equityWeightInMarketBudget === null ? '—' : (Number(portfolio.equityWeightInMarketBudget) * 100).toFixed(2) + '%') + '，现金 ' + (portfolio.cashWeightInMarketBudget === null ? '—' : (Number(portfolio.cashWeightInMarketBudget) * 100).toFixed(2) + '%') + '。</div>'
    + ssRenderChanges(portfolio.changes) + (industries ? '<ul class="ss-industry">' + industries + '</ul>' : '');
  if (focusedCode) ssRestoreRowFocus(root, focusedCode, focusedAction, focusedActionFamily,
    root.querySelector('.ss-portfolio-summary') || ssEl('ss-exclusions') || ssEl('ss-run-header') || root);
  if (window.BusinessTable) window.BusinessTable.attach(root, { page: '#main-stock-selection' });
}
function ssRenderChanges(changes) {
  if (!changes) return ''; if (!changes.comparable) return '<div class="ss-portfolio-summary">变动：没有同渠道可比较的上一份来源。</div>';
  var added = (changes.added || []).map(function (item) { return ssEsc(item.code + ' ' + (item.name || '')); }).join('、'); var removed = (changes.removed || []).map(function (item) { return ssEsc(item.code + ' ' + (item.name || '')); }).join('、');
  return '<div class="ss-portfolio-summary">变动（基线 ' + ssEsc(changes.previousPeriodKey || changes.previousQuarter || changes.previousAsOfDate || '来源') + '，保留 ' + ssEsc(changes.kept) + ' 只）：<br>调入：' + (added || '无') + '<br>调出：' + (removed || '无') + '</div>';
}

function ssIndustryIdentity(item) {
  if (typeof item === 'string') item = { code: item };
  return item && item.code ? [item.system || '', item.version || '', item.code].join('::') : '';
}
function ssIndustryMapping(state, item) {
  var source = state.portfolio && Array.isArray(state.portfolio.sourceIndustryIdentityCounts)
    ? state.portfolio.sourceIndustryIdentityCounts : [];
  var hasCode = !!(item && item.code);
  var identityComplete = !!(hasCode && item.system && item.version);
  var exact = hasCode ? source.find(function (row) { return ssIndustryIdentity(row) === ssIndustryIdentity(item); }) : null;
  if (exact) return { mapped: true, identityComplete: identityComplete, affectedCount: Number(exact.affectedCount || 0) };
  var sameCode = source.some(function (row) { return row && row.code === item.code; });
  return { mapped: false, identityComplete: identityComplete, affectedCount: null, reason: !identityComplete ? '配置缺少体系或版本' : sameCode ? '源批次存在同代码但分类身份不同' : '源批次没有同身份证据' };
}

function ssRenderExclusions(state) {
  var root = ssEl('ss-exclusions'); if (!root) return; ssCloseMetricTooltip(false);
  var toggle = ssEl('ss-exclusion-toggle');
  if (state.settingsError) {
    if (toggle) { toggle.textContent = '排除管理'; toggle.setAttribute('aria-expanded', 'true'); }
    root.hidden = false;
    root.innerHTML = '<div class="ss-exclusion-head"><strong>排除管理</strong><span class="ss-disabled-note">设置读取失败，排除与恢复已禁用，请刷新重试。</span></div>';
    return;
  }
  var settings = state.settings || {}; var industries = ((settings.industryFilters && settings.industryFilters[state.market]) || []).filter(Boolean).map(function (item) { return typeof item === 'string' ? { code: item, system: null, version: null, name: null } : item; }); var stocks = (settings.excludedInstruments || []).filter(function (item) { return item && String(item.market).toUpperCase() === state.market; });
  var count = industries.length + stocks.length;
  if (toggle) toggle.textContent = '排除管理（' + count + '）';
  if (state.settingsSaveError) {
    root.hidden = false;
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
  }
  var industryRows = industries.map(function (item) {
    var attrs = ' data-ss-industry-code="' + ssEsc(item.code) + '" data-ss-industry-name="' + ssEsc(item.name || '') + '" data-ss-industry-system="' + ssEsc(item.system || '') + '" data-ss-industry-version="' + ssEsc(item.version || '') + '"';
    var mapping = ssIndustryMapping(state, item);
    var identity = '体系 ' + (item.system || '未知') + ' · 版本 ' + (item.version || '未知') + ' · 代码 ' + (item.code || '--');
    var status = mapping.mapped
      ? (mapping.identityComplete ? '<span class="ss-tag ss-tag-ok">已映射</span> 当前来源受影响 ' + ssEsc(mapping.affectedCount) + ' 只' : '<span class="ss-tag ss-tag-warn">已精确命中（身份含未知字段）</span> 当前来源受影响 ' + ssEsc(mapping.affectedCount) + ' 只；不按未知版本通配')
      : '<span class="ss-tag ss-tag-warn">待映射</span> ' + ssEsc(mapping.reason) + '，影响数未知';
    return '<li><span>行业：' + ssEsc(item.name || item.code) + '（' + ssEsc(item.code) + '）<span class="ss-sub">' + ssEsc(identity) + '；' + status + '</span></span><button type="button" class="btn btn-outline btn-sm" data-ss-action="restore-industry"' + attrs + '>恢复</button></li>';
  }).join('');
  var stockRows = stocks.map(function (item) { return '<li><span>股票：' + ssEsc(item.name || item.code) + '（' + ssEsc(item.code) + '）</span><button type="button" class="btn btn-outline btn-sm" data-ss-action="restore-instrument" data-ss-code="' + ssEsc(item.code) + '" data-ss-name="' + ssEsc(item.name || '') + '" data-ss-instrument-id="' + ssEsc(item.instrumentId || '') + '">恢复</button></li>'; }).join('');
  var saveError = state.settingsSaveError ? '<div class="ss-run-error">' + ssEsc(state.settingsSaveError) + (state.pendingSettingsOperation ? '<button type="button" class="btn btn-outline btn-sm" data-ss-action="retry-settings">重试保存排除</button>' : '') + '</div>' : '';
  root.innerHTML = saveError + '<div class="ss-exclusion-head"><strong>排除管理（' + count + '）</strong><span>跨日、周期和来源生效；恢复后会从同一公共来源重新派生。</span></div>' + (count ? '<div class="ss-exclusion-groups">' + (industryRows ? '<div><strong>行业</strong><ul>' + industryRows + '</ul></div>' : '') + (stockRows ? '<div><strong>股票</strong><ul>' + stockRows + '</ul></div>' : '') + '</div>' : '<div class="ss-empty">当前市场没有个人排除项</div>');
}

function ssRenderDetail(state) {
  var root = ssEl('ss-detail'); if (!root) return; ssCloseMetricTooltip(false); var detail = state.detail; if (!detail) { root.hidden = true; root.innerHTML = ''; return; }
  var candidate = detail.candidate; var rules = (candidate.detail && candidate.detail.rules) || {};
  var isGraham = (typeof ssIsGrahamScheme === 'function' && ssIsGrahamScheme(state)) ||
    Boolean(state && (state.scheme === 'graham_net_net' || state.strategyCode === 'graham_net_net_v1')) ||
    Boolean(rules.G01 && !rules.R01);
  var rows;
  if (isGraham) {
    var g01 = rules.G01 || {};
    var ncav = candidate.ncav != null ? candidate.ncav : (candidate.detail && candidate.detail.ncav);
    var surplusRatio = candidate.ncavSurplusRatio != null ? candidate.ncavSurplusRatio : (g01.value != null ? g01.value : null);
    rows = '<tr><td>G01 净流动资产（NCAV）</td><td>' + ssEsc(g01.status || candidate.filterStatus || '--') + '</td><td>' + ssEsc(g01.reason || '流动资产合计 − 流动负债合计 − 总市值 > 0') + '</td><td class="text-right">' + (surplusRatio === null || surplusRatio === undefined ? '--' : (Number(surplusRatio) * 100).toFixed(2) + '%') + '</td></tr>' +
      (ncav != null ? '<tr><td>净流动资产值</td><td>参考</td><td>流动资产合计 − 流动负债合计</td><td class="text-right">' + Number(ncav).toFixed(2) + '</td></tr>' : '');
  } else {
    var labels = { R01: '当前 PB', R02: '十年 PB', R04: '股息率', R05: '净资产' };
    rows = ['R01', 'R02', 'R04', 'R05'].map(function (code) { var rule = rules[code] || {}; return '<tr><td>' + ssEsc(labels[code]) + '</td><td>' + ssEsc(rule.status || '--') + '</td><td>' + ssEsc(rule.reason || '') + '</td><td class="text-right">' + (rule.value === null || rule.value === undefined ? '--' : Number(rule.value).toFixed(4)) + '</td></tr>'; }).join('');
  }
  var batchLabel = detail.runId === null || detail.runId === undefined ? '实时筛选' : '批次 #' + ssEsc(detail.runId);
  root.hidden = false; root.innerHTML = '<div class="ss-detail-head"><h3>' + ssEsc(candidate.name || candidate.code) + '（' + ssEsc(candidate.code) + '）</h3><button class="btn btn-outline btn-sm" id="ss-detail-close">关闭</button></div><div class="ss-detail-meta">' + batchLabel + ' · 目标日 ' + ssEsc(detail.asOfDate) + ' · 行业 ' + ssEsc(candidate.industry ? candidate.industry.name : '待核验') + ' · PB ' + (candidate.currentPb === null || candidate.currentPb === undefined ? '--' : Number(candidate.currentPb).toFixed(3)) + ' · PE（TTM） ' + (candidate.currentPe === null || candidate.currentPe === undefined ? '--' : Number(candidate.currentPe).toFixed(2)) + ' · 股息率 ' + (candidate.dividendYield === null || candidate.dividendYield === undefined ? '--' : (Number(candidate.dividendYield) * 100).toFixed(2) + '%') + '</div><div class="biz-table-scroll"><table class="biz-table"><thead><tr><th>规则</th><th>结论</th><th>原因</th><th class="text-right">取值</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  var personalLabel = ssPersonalCandidateLabel(candidate);
  if (personalLabel) {
    var selectionNote = document.createElement('div'); selectionNote.className = 'ss-detail-note';
    selectionNote.innerHTML = personalLabel;
    root.appendChild(selectionNote);
  }
  var close = ssEl('ss-detail-close'); if (close) close.addEventListener('click', function () { state.detail = null; ssRenderDetail(state); });
}

window.StockSelectionView = { init: ssInitView, setStatus: ssSetStatus, setError: ssSetError, renderMarkets: ssRenderMarkets, renderRuns: ssRenderRuns, renderPeriodTabs: ssRenderPeriodTabs, renderRuleScope: ssRenderRuleScope, renderViewMode: ssRenderViewMode, renderRealtimeHeader: ssRenderRealtimeHeader, renderRunHeader: ssRenderRunHeader, renderCandidates: ssRenderCandidates, renderPortfolio: ssRenderPortfolio, renderExclusions: ssRenderExclusions, renderDetail: ssRenderDetail };

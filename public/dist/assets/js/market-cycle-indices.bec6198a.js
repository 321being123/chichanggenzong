// 市场周期「常见指数」View（View / Presenter 分离：本文件只做渲染与事件绑定，不直接发请求）。
(function () {
  function esc(v) {
    return typeof escapeHtml === 'function' ? escapeHtml(String(v == null ? '' : v)) : String(v == null ? '' : v);
  }

  function fmtNum(v, digits) {
    var n = Number(v);
    return Number.isFinite(n) ? n.toFixed(digits == null ? 2 : digits) : '--';
  }

  function fmtPct(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '--';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }

  function fmtBp(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '--';
    var rounded = Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1);
    return (n > 0 ? '+' : '') + rounded + 'bp';
  }

  function isSovereignYieldItem(item) {
    return Boolean(item && (item.assetKind === 'sovereign_yield' || item.indexCode === 'CN10Y'));
  }

  function formatCompactDate(dateText) {
    if (!dateText) return '';
    var s = String(dateText);
    return s.length >= 10 ? s.slice(5, 10) : s;
  }

  // #246：指数分位点算法与股债分析（stock-analysis-valuation-chart.js）保持完全一致：
  // 1) PE 模式支持负值且按「正数升序在前、负数排后」排序；其余模式仅取正值升序；
  // 2) 分位值统一使用 Math.floor((n - 1) * ratio) 索引口径；
  // 3) 区间分位排名采用 rank / (n - 1)（n=1 时为 0）；
  // 4) 20% / 50% / 80% 参考线采用截至当日累加样本的动态演进分位曲线（evolvingBands），避免未来函数水平直线；
  // 5) 纵轴采用 IQR ± 3×IQR 抑制极端异常值，超界值与负值分别以橙/红边界线标注。
  function rowMetricValue(row, mode) {
    var raw = row && row[mode];
    if (raw === null || raw === undefined || raw === '') return null;
    var n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function compareValue(mode) {
    return mode === 'pe'
      ? function (a, b) {
        var an = a < 0, bn = b < 0;
        return an !== bn ? (an ? 1 : -1) : a - b;
      }
      : function (a, b) { return a - b; };
  }

  function samples(values, mode) {
    return values
      .filter(Number.isFinite)
      .filter(function (v) { return mode === 'pe' ? v !== 0 : v > 0; })
      .sort(compareValue(mode));
  }

  function sortedQuantile(sorted, ratio) {
    if (!sorted.length) return null;
    return sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio)))];
  }

  function numericQuantile(values, ratio) {
    var sorted = values.filter(Number.isFinite).sort(function (x, y) { return x - y; });
    return sortedQuantile(sorted, ratio);
  }

  function computeStatistics(rows, mode, current) {
    var valid = samples(rows.map(function (r) { return rowMetricValue(r, mode); }), mode);
    var bands = [0.2, 0.5, 0.8].map(function (q) { return sortedQuantile(valid, q); });
    var c = current === null || current === undefined ? null : Number(current);
    var currentValid = Number.isFinite(c) && (mode === 'pe' ? c !== 0 : c > 0);
    var cmp = compareValue(mode);
    var rank = currentValid ? valid.filter(function (v) { return cmp(v, c) < 0; }).length : 0;
    var percentile = currentValid && valid.length
      ? (valid.length === 1 ? 0 : Math.max(0, Math.min(1, rank / (valid.length - 1))))
      : null;
    return { positive: valid, bands: bands, percentile: percentile };
  }

  function evolvingBands(rows, mode) {
    var history = [];
    var cmp = compareValue(mode);
    return rows.map(function (r) {
      var v = rowMetricValue(r, mode);
      if (v !== null && (mode === 'pe' ? v !== 0 : v > 0)) history.push(v);
      var sorted = history.slice().sort(cmp);
      return [0.2, 0.5, 0.8].map(function (q) { return sortedQuantile(sorted, q); });
    });
  }

  function chartDate(value) {
    var s = String(value == null ? '' : value).replace(/-/g, '').slice(0, 8);
    if (!/^\d{8}$/.test(s)) return String(value == null ? '' : value);
    return s.slice(0, 4) + '/' + Number(s.slice(4, 6)) + '/' + Number(s.slice(6, 8));
  }

  window.MviPercentileLogic = {
    rowMetricValue: rowMetricValue,
    compareValue: compareValue,
    samples: samples,
    sortedQuantile: sortedQuantile,
    computeStatistics: computeStatistics,
    evolvingBands: evolvingBands,
  };

  function buildSparklineSvg(sparkline, baseClose, tone) {
    var pts = Array.isArray(sparkline) ? sparkline.filter(function (v) { return Number.isFinite(Number(v)); }).map(Number) : [];
    if (pts.length < 2) {
      return '<svg class="mvi-sparkline" viewBox="0 0 88 36" aria-hidden="true"></svg>';
    }
    var min = Math.min.apply(null, pts);
    var max = Math.max.apply(null, pts);
    var base = Number(baseClose);
    if (Number.isFinite(base) && base > 0) {
      min = Math.min(min, base);
      max = Math.max(max, base);
    }
    if (max === min) {
      max += 1;
      min -= 1;
    }
    var W = 88;
    var H = 36;
    var pad = 3;
    var x = function (i) { return pad + i * (W - pad * 2) / Math.max(1, pts.length - 1); };
    var y = function (v) { return pad + (max - v) * (H - pad * 2) / (max - min); };
    var strokeColor = tone === 'up' ? 'var(--up)' : (tone === 'down' ? 'var(--down)' : 'var(--text-secondary)');
    var parts = [];
    if (Number.isFinite(base) && base > 0) {
      var by = y(base).toFixed(2);
      parts.push('<line x1="' + pad + '" y1="' + by + '" x2="' + (W - pad) + '" y2="' + by + '" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3 2"/>');
    }
    var d = pts.map(function (v, i) {
      return (i === 0 ? 'M' : 'L') + x(i).toFixed(2) + ' ' + y(v).toFixed(2);
    }).join(' ');
    parts.push('<path d="' + d + '" fill="none" stroke="' + strokeColor + '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>');
    return '<svg class="mvi-sparkline" viewBox="0 0 88 36" aria-hidden="true">' + parts.join('') + '</svg>';
  }

  window.mviNotify = function (message) {
    if (!message) return;
    if (typeof showToast === 'function') showToast(message);
  };

  window.mviSetStatus = function (text) {
    ['mvi-status', 'home-mvi-status'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) {
        el.textContent = text || '';
        el.hidden = !text;
      }
    });
  };

  window.mviSetLoadError = function (error) {
    window.mviSetStatus('常见指数加载失败：' + ((error && error.message) || error || '未知错误'));
    ['mvi-cards', 'home-mvi-cards'].forEach(function (id) {
      var cards = document.getElementById(id);
      if (cards) cards.innerHTML = '';
    });
  };

  window.mviSetChartError = function (error) {
    var chartWrap = document.getElementById('mvi-chart-box');
    if (chartWrap) {
      chartWrap.innerHTML = '<div class="stock-analysis-chart-empty">指数历史曲线加载失败：' + esc((error && error.message) || error) + '</div>';
    }
  };

  window.mviInit = function () {
    document.querySelectorAll('[data-mvi-period]').forEach(function (btn) {
      if (btn.__mviBound) return;
      btn.__mviBound = true;
      btn.onclick = function () {
        if (typeof mviSelectPeriod === 'function') mviSelectPeriod(btn.getAttribute('data-mvi-period'));
      };
    });
    document.querySelectorAll('[data-mvi-mode]').forEach(function (btn) {
      if (btn.__mviBound) return;
      btn.__mviBound = true;
      btn.onclick = function () {
        if (typeof mviSelectMode === 'function') mviSelectMode(btn.getAttribute('data-mvi-mode'));
      };
    });
    ['mvi-refresh-btn', 'home-mvi-refresh-btn'].forEach(function (id) {
      var refreshBtn = document.getElementById(id);
      if (refreshBtn && !refreshBtn.__mviBound) {
        refreshBtn.__mviBound = true;
        refreshBtn.onclick = function () {
          if (typeof mviRefreshRealtime === 'function') mviRefreshRealtime();
        };
      }
    });
  };

  window.mviSetRefreshBusy = function (busy) {
    ['mvi-refresh-btn', 'home-mvi-refresh-btn'].forEach(function (id) {
      var refreshBtn = document.getElementById(id);
      if (!refreshBtn) return;
      refreshBtn.disabled = !!busy;
      refreshBtn.textContent = busy ? '刷新中...' : '刷新行情';
    });
  };

  function formatShortHolidayDate(isoDate) {
    var parts = String(isoDate || '').split('-');
    if (parts.length !== 3) return String(isoDate || '');
    return Number(parts[1]) + '月' + Number(parts[2]) + '日';
  }

  function renderUpcomingHolidays(holidays) {
    var host = document.getElementById('home-mvi-holidays');
    if (!host) return;
    if (!holidays || !holidays.hasNotice) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    var summaries = [];
    if (holidays.cn && holidays.cn.summary) summaries.push(holidays.cn.summary);
    if (holidays.hk && holidays.hk.summary) summaries.push(holidays.hk.summary);
    if (!summaries.length) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    var details = [];
    (holidays.schedule || []).forEach(function (ev) {
      if (ev.kind === 'closed_range') {
        var span = ev.startDate === ev.endDate
          ? formatShortHolidayDate(ev.startDate)
          : (formatShortHolidayDate(ev.startDate) + '至' + formatShortHolidayDate(ev.endDate));
        details.push('<li><strong>' + esc(ev.label) + '</strong>：' + esc(span) + '休市' + (ev.reopenDate ? ('，' + esc(formatShortHolidayDate(ev.reopenDate)) + '恢复开市') : '') + '</li>');
      } else if (ev.kind === 'half_day') {
        details.push('<li><strong>' + esc(ev.label) + '</strong>：' + esc(formatShortHolidayDate(ev.date)) + '半日市' + (ev.closeTime ? ('（' + esc(ev.closeTime) + '收市）') : '') + '</li>');
      }
    });
    if ((holidays.cn && holidays.cn.calendarMissing) || (holidays.hk && holidays.hk.calendarMissing)) {
      var missingLabels = [];
      if (holidays.cn && holidays.cn.calendarMissing) missingLabels.push('A 股');
      if (holidays.hk && holidays.hk.calendarMissing) missingLabels.push('港股');
      details.push('<li><strong>' + esc(missingLabels.join('、')) + '</strong>：部分交易日历待更新，请以交易所公告为准</li>');
    }
    var summaryHtml = summaries.map(function (s) { return '<span class="mvi-holidays-text">' + esc(s) + '</span>'; }).join('<span class="mvi-holidays-sep" aria-hidden="true">｜</span>');
    var detailId = 'home-mvi-holidays-detail';
    host.hidden = false;
    host.innerHTML =
      '<div class="mvi-holidays-row">' +
        '<span class="mvi-holidays-label">近期休市</span>' +
        summaryHtml +
        (details.length ? '<button type="button" class="mvi-holidays-toggle" id="home-mvi-holidays-toggle" aria-expanded="false" aria-controls="' + detailId + '">查看日历</button>' : '') +
      '</div>' +
      (details.length ? '<div class="mvi-holidays-detail" id="' + detailId + '" hidden><ul class="mvi-holidays-detail-list">' + details.join('') + '</ul></div>' : '');
    var toggle = document.getElementById('home-mvi-holidays-toggle');
    var panel = document.getElementById(detailId);
    if (toggle && panel) {
      toggle.onclick = function () {
        var expanded = toggle.getAttribute('aria-expanded') === 'true';
        toggle.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        toggle.textContent = expanded ? '查看日历' : '收起日历';
        panel.hidden = expanded;
      };
    }
  }

  function formatCompactQuoteTime(displayTime) {
    if (!displayTime) return '';
    var s = String(displayTime);
    if (s.length >= 16) return s.slice(5, 16); // MM-DD HH:mm
    return s;
  }

  window.mviRender = function () {
    var overview = (typeof mviState === 'object' && mviState.overview) || {};
    var period = (typeof mviState === 'object' && mviState.period) || '1d';
    var asOfDate = overview.asOfDate || null;
    var hasRealtime = !!(period === '1d' && overview.hasRealtime && overview.lastDataTime);
    var timeLabel = hasRealtime
      ? ('最后数据时间：' + overview.lastDataTime + '（实时）')
      : (asOfDate ? ('最后数据时间：' + asOfDate + '（收盘）') : '');
    var updatedEl = document.getElementById('mv-updated');
    if (updatedEl) {
      updatedEl.textContent = timeLabel || '暂无可用数据';
    }
    ['mvi-last-time', 'home-mvi-last-time'].forEach(function (id) {
      var lastTimeEl = document.getElementById(id);
      if (lastTimeEl) lastTimeEl.textContent = timeLabel;
    });
    renderUpcomingHolidays(overview.upcomingHolidays || null);
    if (!asOfDate) {
      window.mviSetStatus('常见指数尚未完成首次数据回填，请先运行同步或回填脚本。');
    } else {
      window.mviSetStatus('');
    }
    window.mviRenderCards();
  };

  function buildCardsHtml(indices, period, selectedCode, highlightSelected) {
    return indices.map(function (item) {
      var pm = (item.periods && item.periods[period]) || {};
      var isYield = isSovereignYieldItem(item);
      var pct = pm.pct;
      var hasPct = pct !== null && pct !== undefined && Number.isFinite(Number(pct));
      var numPct = hasPct ? Number(pct) : null;
      var hasDiffBp = pm.diffBp !== null && pm.diffBp !== undefined && Number.isFinite(Number(pm.diffBp));
      var numDiffBp = hasDiffBp ? Number(pm.diffBp) : null;
      var metricVal = isYield ? (hasDiffBp ? numDiffBp : numPct) : numPct;
      var tone = metricVal == null || metricVal === 0 ? 'flat' : (period === 'ytd_mdd' || metricVal < 0 ? 'down' : 'up');
      var isSelected = highlightSelected && item.indexCode === selectedCode;
      var useRealtime = !!(period === '1d' && item.isRealtime && item.displayClose != null);
      var displayClose = useRealtime ? item.displayClose : item.latestClose;
      var valueText = displayClose == null ? '--' : (fmtNum(displayClose, 2) + (isYield ? '%' : ''));
      var changeText = isYield
        ? (hasDiffBp ? fmtBp(numDiffBp) : (hasPct ? fmtPct(numPct) : '--'))
        : (hasPct ? fmtPct(numPct) : '--');
      var subText = '';
      if (pm.insufficientYears) {
        subText = '不足' + pm.insufficientYears + '年';
      } else if (period === 'ytd_mdd' && pm.peakDate && pm.troughDate) {
        subText = formatCompactDate(pm.peakDate) + '→' + formatCompactDate(pm.troughDate);
      } else if (useRealtime && item.displayTime) {
        subText = formatCompactQuoteTime(item.displayTime) + ' 实时';
      } else if (item.latestDate) {
        subText = period === '1d' ? (formatCompactDate(item.latestDate) + ' 收盘') : formatCompactDate(item.latestDate);
      }
      var titleParts = [item.name + '（' + item.indexCode + '）'];
      if (period === 'ytd_mdd' && pm.peakDate && pm.troughDate) {
        titleParts.push('回撤区间：' + pm.peakDate + ' 至 ' + pm.troughDate);
      } else if (useRealtime && item.displayTime) {
        titleParts.push('实时报价时间：' + item.displayTime);
      } else if (item.latestDate) {
        titleParts.push('数据日期：' + item.latestDate + (period === '1d' ? ' 收盘' : ''));
      }
      var titleAttr = ' title="' + esc(titleParts.join(' · ')) + '"';
      return '<button type="button" class="mvi-card mvi-card--' + tone + (isSelected ? ' is-selected' : '') + '" data-mvi-index="' + esc(item.indexCode) + '"' + titleAttr + '>' +
        '<div class="mvi-card-head">' +
          '<span class="mvi-card-name">' + esc(item.name) + '</span>' +
          (subText ? '<span class="mvi-card-sub">' + esc(subText) + '</span>' : '') +
        '</div>' +
        '<div class="mvi-card-body">' +
          '<div class="mvi-card-metrics">' +
            '<div class="mvi-card-close">' + valueText + '</div>' +
            '<div class="mvi-card-pct">' + changeText + '</div>' +
          '</div>' +
          buildSparklineSvg(pm.sparkline, pm.baseClose, tone) +
        '</div>' +
      '</button>';
    }).join('');
  }

  window.mviRenderCards = function () {
    var period = (typeof mviState === 'object' && mviState.period) || '1d';
    var selectedCode = (typeof mviState === 'object' && mviState.selectedCode) || '000300.SH';

    document.querySelectorAll('[data-mvi-period]').forEach(function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-mvi-period') === period);
    });

    var indices = (mviState.overview && mviState.overview.indices) || [];
    var targets = [
      { id: 'mvi-cards', fromHome: false },
      { id: 'home-mvi-cards', fromHome: true },
    ];
    targets.forEach(function (target) {
      var container = document.getElementById(target.id);
      if (!container) return;
      if (!indices.length) {
        container.innerHTML = '';
        return;
      }
      container.innerHTML = buildCardsHtml(indices, period, selectedCode, !target.fromHome);
      container.querySelectorAll('[data-mvi-index]').forEach(function (card) {
        card.onclick = function () {
          if (typeof mviSelectIndex === 'function') {
            mviSelectIndex(card.getAttribute('data-mvi-index'), { fromHome: target.fromHome });
          }
        };
      });
    });
  };

  window.mviRenderChartSection = function () {
    var selectedCode = (typeof mviState === 'object' && mviState.selectedCode) || '000300.SH';
    var payload = mviState.historyCache && mviState.historyCache[selectedCode];
    var titleEl = document.getElementById('mvi-chart-title');
    var summaryEl = document.getElementById('mvi-summary');
    var rangeEl = document.getElementById('mvi-date-range');
    var chartBox = document.getElementById('mvi-chart-box');
    var meta = ((mviState.overview && mviState.overview.indices) || []).find(function (x) { return x.indexCode === selectedCode; }) || (payload && payload.index);
    var isYield = isSovereignYieldItem(meta) || selectedCode === 'CN10Y';
    var hasValuation = meta ? (meta.hasValuation !== false && !isYield) : !isYield;
    var mode = hasValuation ? ((typeof mviState === 'object' && mviState.mode) || 'close') : 'close';
    document.querySelectorAll('[data-mvi-mode]').forEach(function (btn) {
      var btnMode = btn.getAttribute('data-mvi-mode');
      var hideBtn = !hasValuation && btnMode !== 'close';
      btn.hidden = hideBtn;
      btn.classList.toggle('active', !hideBtn && btnMode === mode);
    });
    if (!chartBox) return;

    if (titleEl && meta) {
      titleEl.textContent = meta.name + '（' + meta.indexCode + '）' + (isYield ? '历史走势与分位' : '历史走势与估值分位');
    }

    if (mviState.historyLoading && !payload) {
      chartBox.innerHTML = '<div class="stock-analysis-chart-empty">正在加载历史序列...</div>';
      if (summaryEl) summaryEl.innerHTML = '';
      return;
    }

    var history = (payload && payload.history) || [];
    if (!history.length) {
      chartBox.innerHTML = '<div class="stock-analysis-chart-empty">暂无该指数的历史数据</div>';
      if (summaryEl) summaryEl.innerHTML = '';
      return;
    }

    var lastDate = history[history.length - 1].date;
    var end = mviState.customEnd || lastDate;
    var activeYears = mviState.range === 'all' ? null : (Number(String(mviState.range || '10y').replace('y', '')) || 10);
    var start = mviState.customStart || (activeYears && window.CoreDate ? CoreDate.subtractYears(end, activeYears) : history[0].date);

    if (rangeEl && window.DateRangeControl) {
      rangeEl.innerHTML = DateRangeControl.render({
        id: 'mvi-history-range',
        label: '历史区间',
        start: start,
        end: end,
        activeYears: mviState.customStart || mviState.customEnd ? null : activeYears,
        presets: [30, 20, 10, 5, 3, 1],
      });
      DateRangeControl.bind(rangeEl, {
        id: 'mvi-history-range',
        onChange: function (next) {
          if (next && next.activeYears) {
            mviSelectRange(next.activeYears + 'y', null, null);
          } else {
            mviSelectRange('custom', next && next.start, next && next.end);
          }
        },
      });
    }

    var rows = history.filter(function (r) {
      if (r.date < start || r.date > end) return false;
      var v = rowMetricValue(r, mode);
      return v !== null && (mode === 'pe' ? true : v > 0);
    });

    if (!rows.length) {
      chartBox.innerHTML = '<div class="stock-analysis-chart-empty">所选区间内暂无有效数据</div>';
      if (summaryEl) summaryEl.innerHTML = '';
      return;
    }

    var currentVal = rowMetricValue(rows[rows.length - 1], mode);
    var firstVal = rowMetricValue(rows[0], mode);
    var stats = computeStatistics(rows, mode, currentVal);
    var bandSeries = evolvingBands(rows, mode);
    var p20 = stats.bands[0];
    var p50 = stats.bands[1];
    var p80 = stats.bands[2];
    var pctRank = stats.percentile == null ? null : stats.percentile * 100;
    var rangePct = firstVal > 0 && currentVal != null ? ((currentVal / firstVal) - 1) * 100 : null;
    var rangeBp = firstVal != null && currentVal != null ? Number(((currentVal - firstVal) * 100).toFixed(1)) : null;
    var unitLabel = isYield ? '收益率' : (mode === 'close' ? '点位' : (mode === 'pe' ? 'PE-TTM' : 'PB'));
    var valSuffix = isYield ? '%' : '';
    var fmtVal = function (v) { return v == null ? '--' : (fmtNum(v, 2) + valSuffix); };

    if (summaryEl) {
      summaryEl.innerHTML =
        '<div><span>当前' + esc(unitLabel) + '</span><strong>' + fmtVal(currentVal) + '</strong></div>' +
        '<div><span>区间分位</span><strong>' + (pctRank == null ? '--' : (fmtNum(pctRank, 2) + '%')) + '</strong></div>' +
        '<div><span>20%分位（机会区）</span><strong>' + fmtVal(p20) + '</strong></div>' +
        '<div><span>50%分位（中位数）</span><strong>' + fmtVal(p50) + '</strong></div>' +
        '<div><span>80%分位（危险区）</span><strong>' + fmtVal(p80) + '</strong></div>' +
        '<div><span>' + (isYield ? '区间变动' : '区间涨跌幅') + '</span><strong>' + (isYield ? fmtBp(rangeBp) : fmtPct(rangePct)) + '</strong></div>' +
        '<div><span>有效样本数</span><strong>' + stats.positive.length + '</strong></div>';
    }

    var normalValues = stats.positive.filter(function (v) { return v > 0; });
    var axisValues = normalValues.length ? normalValues : stats.positive;
    var q1 = numericQuantile(axisValues, 0.25);
    var q3 = numericQuantile(axisValues, 0.75);
    var iqr = (q3 == null || q1 == null) ? 0 : (q3 - q1);
    var lower = normalValues.length ? Math.max(0, q1 - 3 * iqr) : (q1 - 3 * iqr);
    var upper = q3 == null ? 1 : (q3 + 3 * iqr);
    var normals = axisValues.filter(function (v) { return v >= lower && v <= upper; });
    if (!normals.length) normals = axisValues;

    var includeNegativeAxis = mode === 'pe' && normals.some(function (v) { return v < 0; });
    var W = window.ChartInteraction ? ChartInteraction.width(chartBox, 1100) : 1100;
    var H = window.innerWidth <= 760 ? 260 : 340;
    var R = 28, T = 35, B = 45;
    var min = Math.min.apply(null, normals);
    var max = Math.max.apply(null, normals);
    if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 1; }
    if (max === min) { max += 1; min = includeNegativeAxis ? min - 1 : Math.max(0, min - 1); }
    var pad = (max - min) * 0.08;
    min = includeNegativeAxis ? min - pad : Math.max(0, min - pad);
    max += pad;

    var yLabels = [];
    var maxYLabelLen = 0;
    for (var yi = 0; yi < 5; yi++) {
      var yLbl = fmtNum(max - yi * (max - min) / 4, 2) + valSuffix;
      yLabels.push(yLbl);
      if (yLbl.length > maxYLabelLen) maxYLabelLen = yLbl.length;
    }
    var L = Math.max(58, Math.ceil(maxYLabelLen * 7.5) + 18);

    function x(i) { return L + i * (W - L - R) / Math.max(1, rows.length - 1); }
    function y(v) { return T + (max - Math.max(min, Math.min(max, v))) * (H - T - B) / (max - min); }

    var svg = [];
    for (var i = 0; i < 5; i++) {
      var yy = T + i * (H - T - B) / 4;
      svg.push('<line class="valuation-grid" x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '"/>');
      svg.push('<text x="' + (L - 8) + '" y="' + (yy + 4) + '" text-anchor="end">' + yLabels[i] + '</text>');
    }

    [{ i: 0, c: 'band20', pct: 20 }, { i: 1, c: 'band50', pct: 50 }, { i: 2, c: 'band80', pct: 80 }].forEach(function (band) {
      var bandPath = '';
      var drawing = false;
      bandSeries.forEach(function (vals, idx) {
        var v = Number(vals[band.i]);
        if (!Number.isFinite(v)) { drawing = false; return; }
        bandPath += (drawing ? 'L' : 'M') + x(idx).toFixed(2) + ' ' + y(v).toFixed(2) + ' ';
        drawing = true;
      });
      if (bandPath) svg.push('<path class="' + band.c + '" d="' + bandPath.trim() + '"/>');
      var latest = bandSeries.length ? Number(bandSeries[bandSeries.length - 1][band.i]) : null;
      if (Number.isFinite(latest)) {
        var labelY = Math.max(T + 12, Math.min(H - B - 4, y(latest) - 5));
        svg.push('<text x="' + (W - R - 4) + '" y="' + labelY.toFixed(2) + '" text-anchor="end">' + band.pct + '% ' + fmtVal(latest) + '</text>');
      }
    });

    var mainPath = rows.map(function (r, idx) {
      return (idx ? 'L' : 'M') + x(idx).toFixed(2) + ' ' + y(rowMetricValue(r, mode)).toFixed(2);
    }).join(' ');
    svg.push('<path class="valuation-line" d="' + mainPath + '"/>');
    if (window.ChartInteraction && ChartInteraction.findExtrema && ChartInteraction.renderSvgExtremaLabels) {
      var mviExtrema = ChartInteraction.findExtrema(rows.map(function (r, idx) {
        var v = rowMetricValue(r, mode);
        return { x: x(idx), y: y(v), value: v, index: idx };
      }));
      if (mviExtrema) {
        svg.push(ChartInteraction.renderSvgExtremaLabels(mviExtrema, { left: L, right: W - R, top: T, bottom: H - B }, {
          format: function (v) { return fmtNum(v, 2) + valSuffix; }
        }));
      }
    }

    function markerRuns(test, lineClass, boundaryY) {
      var groups = [];
      var group = [];
      rows.forEach(function (r, idx) {
        if (test(rowMetricValue(r, mode))) { group.push(idx); return; }
        if (group.length) { groups.push(group); group = []; }
      });
      if (group.length) groups.push(group);
      groups.forEach(function (indexes) {
        var first = x(indexes[0]);
        var last = x(indexes[indexes.length - 1]);
        if (indexes.length === 1) {
          first = Math.max(L, first - 3);
          last = Math.min(W - R, last + 3);
        }
        svg.push('<path class="' + lineClass + '" d="M' + first.toFixed(2) + ' ' + boundaryY + ' L' + last.toFixed(2) + ' ' + boundaryY + '"/>');
      });
    }
    markerRuns(function (v) { return v > max; }, 'valuation-outlier-line', T);
    markerRuns(function (v) { return v <= 0; }, 'valuation-negative-line', H - B);

    var maxTicksByWidth = Math.max(1, Math.floor((W - L - R) / 88));
    var ticks = rows.length <= 1 ? 0 : Math.min(W < 600 ? 3 : 10, maxTicksByWidth, rows.length - 1);
    for (var t = 0; t <= ticks; t++) {
      var idx = ticks === 0 ? 0 : Math.round(t * (rows.length - 1) / ticks);
      var anchor = ticks === 0 ? 'middle' : (t === 0 ? 'start' : (t === ticks ? 'end' : 'middle'));
      svg.push('<text x="' + x(idx).toFixed(2) + '" y="' + (H - 18) + '" text-anchor="' + anchor + '">' + esc(chartDate(rows[idx].date)) + '</text>');
    }
    svg.push('<rect class="valuation-hit" x="' + L + '" y="' + T + '" width="' + (W - L - R) + '" height="' + (H - T - B) + '"/>');

    chartBox.innerHTML =
      '<div class="stock-analysis-valuation-legend"><span class="line"></span>' + esc(unitLabel) +
      ' <span class="outlier"></span>异常高值 <span class="negative"></span>负值' +
      ' <span class="b20"></span>20%分位 <span class="b50"></span>50%分位 <span class="b80"></span>80%分位</div>' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(unitLabel) + '历史分位图">' + svg.join('') + '</svg>' +
      '<div class="stock-analysis-valuation-tip app-tooltip"></div>';

    var hit = chartBox.querySelector('.valuation-hit');
    var tip = chartBox.querySelector('.stock-analysis-valuation-tip');
    var chartSvg = chartBox.querySelector('svg');
    if (hit && tip && chartSvg) {
      hit.onmousemove = function (e) {
        var box = chartSvg.getBoundingClientRect();
        var ratio = Math.max(0, Math.min(1, (e.clientX - box.left - L / W * box.width) / ((W - L - R) / W * box.width)));
        var idx = Math.round(ratio * (rows.length - 1));
        var r = rows[idx];
        var v = rowMetricValue(r, mode);
        var mark = v <= 0
          ? (mode === 'pe' ? '负PE，按负数从小到大参与分位' : '负值，不参与分位')
          : (v > max ? '异常高值，超出纵坐标范围' : '');
        tip.innerHTML = isYield
          ? ('<strong>' + esc(chartDate(r.date)) + '</strong>' +
            '<span>十年期国债收益率：' + fmtVal(r.close) + '</span>' +
            (mark ? '<span>' + esc(mark) + '</span>' : ''))
          : ('<strong>' + esc(chartDate(r.date)) + '</strong>' +
            '<span>收盘点位：' + fmtNum(r.close, 2) + '</span>' +
            '<span>PE-TTM：' + fmtNum(r.pe, 2) + '</span>' +
            '<span>PB：' + fmtNum(r.pb, 2) + '</span>' +
            (mark ? '<span>' + esc(mark) + '</span>' : ''));
        tip.style.display = 'block';
        tip.style.left = Math.max(8, Math.min(e.clientX - box.left + 12, box.width - tip.offsetWidth - 8)) + 'px';
        tip.style.top = '72px';
      };
      hit.onmouseleave = function () { tip.style.display = 'none'; };
      if (window.ChartInteraction) {
        ChartInteraction.adapt(hit, tip);
        ChartInteraction.watch(chartBox, function () { window.mviRenderChartSection(); });
      }
    }
  };
})();

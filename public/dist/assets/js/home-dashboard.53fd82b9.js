// 首页仪表盘 View（批次4：View／Presenter 分离）。
// 职责：只做渲染、SVG 图表与悬浮提示；取数、加载状态与 fetchHomeJson 在 presenters/home-dashboard-presenter.js。
// 约定：本文件不直接发请求（静态门禁 frontend_api_client 校验），也不决定何时采集。
// View 对外入口（批次4）：Presenter 只调 window.home* 这些函数改界面，自己不碰 DOM。
var homeMarketCycleMetric = 'pe';

function homeSetText(id, value) {
  var el = document.getElementById(id);
  if (el) el.textContent = value;
}

function homeEventRows(calendar) {
  var rows = [];
  (calendar || []).forEach(function(day) {
    [['apply_stocks','新股申购'],['apply_bonds','新债申购'],['list_stocks','新股上市'],['list_bonds','新债上市']].forEach(function(group) {
      (day[group[0]] || []).forEach(function(item) { rows.push({ date:day.date, name:item.name, code:item.code, type:group[1] }); });
    });
  });
  return rows.sort(function(a,b) { return String(a.date).localeCompare(String(b.date)); });
}

function renderHomeHoldings() {
  if (!document.getElementById('home-total-asset')) return;
  if (!username) {
    homeSetText('home-total-asset', '登录后查看');
    homeSetText('home-position-count', '个人持仓数据');
    homeSetText('home-cash-value', '点击进入登录');
    return;
  }
  if (!data || !Array.isArray(data.positions)) return;
  // 首页必须与持仓页消费同一批服务端估值：总额取服务端金额，缺价/未确认时就地标注，
  // 不再用前端按 positions.price 自行累加，避免两个页面显示不同总额。
  var summary = calcSummary();
  // 与持仓页同口径：totalAsset 只在估值完整时有值，不完整时改显示 totalAssetPartial 并加“≈”。
  var valuationIncomplete = Boolean(data.valuation && data.valuation.complete === false);
  var completeTotal = typeof data.totalAsset === 'number' && Number.isFinite(data.totalAsset) ? Number(data.totalAsset) : null;
  var partialTotal = typeof data.totalAssetPartial === 'number' && Number.isFinite(data.totalAssetPartial) ? Number(data.totalAssetPartial) : null;
  var displayTotal = completeTotal != null ? completeTotal : (partialTotal != null ? partialTotal : summary.total);
  var valuationMissing = data.valuation && Number(data.valuation.missingCount) > 0 ? Number(data.valuation.missingCount) : 0;
  var hidden = typeof statsHidden === 'function' && statsHidden();
  homeSetText('home-total-asset', hidden ? '****' : ((valuationIncomplete && completeTotal == null ? '≈ ' : '') + fmt(displayTotal)));
  var closeUpdateOnly = valuationIncomplete && typeof valuationOnlyCloseUpdates === 'function' && valuationOnlyCloseUpdates(data.valuation);
  var homePosEl = document.getElementById('home-position-count');
  if (closeUpdateOnly && homePosEl && typeof valuationCloseNoteIconHtml === 'function') {
    homePosEl.innerHTML = escapeHtml(data.positions.length + ' 项持仓') + ' ' + valuationCloseNoteIconHtml(data.valuation);
  } else {
    homeSetText('home-position-count', data.positions.length + ' 项持仓' +
      (valuationIncomplete && !closeUpdateOnly ? ' · ⚠ ' + (typeof valuationIncompleteText === 'function'
        ? valuationIncompleteText(data.valuation)
        : '估值不完整' + (valuationMissing > 0 ? '（' + valuationMissing + ' 只缺价或未确认）' : '')) : ''));
  }
  homeSetText('home-cash-value', hidden ? '现金 ****' : ('现金 ' + fmt(summary.cash)));
}

function renderHomeIpo(calendar) {
  var rows = homeEventRows(calendar);
  var el = document.getElementById('home-ipo-list');
  if (!el) return;
  if (!rows.length) { el.innerHTML = '<div class="home-overview-empty">暂无已排期的申购或上市</div>'; return; }
  el.innerHTML = rows.slice(0, 5).map(function(row) {
    return '<div class="home-overview-row"><span class="home-date">' + escapeHtml(row.date) + '</span><span class="home-event-name">' + escapeHtml(row.name || '-') + ' <small>' + escapeHtml(row.code || '') + '</small></span><span class="home-event-tag">' + escapeHtml(row.type) + '</span></div>';
  }).join('');
}

function renderHomeBonds(payload) {
  var rows = payload && (payload.data || payload.rows) || [];
  var counts = payload && payload.safety_counts ? payload.safety_counts : { '安全':0, '低风险':0, '中风险':0, '高风险':0, '未评级':0 };
  if (!payload || !payload.safety_counts) rows.forEach(function(row) {
    var key = Object.prototype.hasOwnProperty.call(counts, row.safety) ? row.safety : '未评级';
    counts[key]++;
  });
  var totalCount = payload && Number.isFinite(Number(payload.total)) ? Number(payload.total) : rows.length;
  var tk = window.SiteChartTheme ? window.SiteChartTheme.token : function (_, f) { return f; };
  var colors = {
    '安全': tk('--rating-safe', '#059669'),
    '低风险': tk('--rating-low', '#16a34a'),
    '中风险': tk('--rating-mid', '#d97706'),
    '高风险': tk('--rating-high', '#dc2626'),
    '未评级': tk('--text-faint', '#94a3b8')
  };
  var total = totalCount || 1, el = document.getElementById('home-bond-distribution');
  if (!el) return;
  el.innerHTML = Object.keys(counts).map(function(key) {
    var pct = Number(counts[key] || 0) / total * 100;
    return '<div class="home-risk-row"><span>' + key + '</span><div class="home-risk-track"><div class="home-risk-fill" data-style="width:' + pct.toFixed(1) + '%;background:' + (colors[key] || colors['未评级']) + '"></div></div><b>' + (counts[key] || 0) + '</b></div>';
  }).join('');
}

function homeCycleNumber(value, digits) {
  if (value === null || value === undefined || value === '') return '--';
  return Number.isFinite(Number(value)) ? Number(value).toFixed(digits == null ? 2 : digits) : '--';
}

function homeCycleRange(values, fixedMin, fixedMax) {
  var nums = values.filter(function(value) {
    return value !== null && value !== undefined && value !== '';
  }).map(Number).filter(Number.isFinite);
  var min = fixedMin == null ? Math.min.apply(null, nums) : fixedMin;
  var max = fixedMax == null ? Math.max.apply(null, nums) : fixedMax;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (fixedMin == null || fixedMax == null) {
    var pad = Math.max((max - min) * .08, .1);
    if (fixedMin == null) min -= pad;
    if (fixedMax == null) max += pad;
  }
  return { min:min, max:max };
}

function homeCyclePath(rows, field, xAt, yAt) {
  var path = '', drawing = false;
  rows.forEach(function(row, index) {
    var raw = row[field];
    if (raw === null || raw === undefined || raw === '') { drawing = false; return; }
    var value = Number(raw);
    if (!Number.isFinite(value)) { drawing = false; return; }
    path += (drawing ? ' L' : 'M') + xAt(index).toFixed(1) + ' ' + yAt(value).toFixed(1);
    drawing = true;
  });
  return path;
}

function homeCycleAxisLabels(rows, xAt, height) {
  var out = [], last = Math.max(rows.length - 1, 0);
  (window.innerWidth <= 760 ? [0, .5, 1] : [0, .25, .5, .75, 1]).forEach(function(ratio) {
    var index = Math.round(last * ratio);
    if (!rows[index]) return;
    out.push('<text class="home-cycle-axis" x="' + xAt(index) + '" y="' + (height - 9) + '" text-anchor="middle">' +
      escapeHtml(String(rows[index].date || '').slice(0, 7)) + '</text>');
  });
  return out.join('');
}

function homeBindCycleTooltip(root, rows, left, right, width, formatter) {
  var svg = root.querySelector('svg');
  var hit = root.querySelector('.home-cycle-hit');
  var tip = root.querySelector('.home-cycle-tooltip');
  if (!svg || !hit || !tip || !rows.length) return;
  hit.onmousemove = function(event) {
    var box = svg.getBoundingClientRect();
    var svgX = (event.clientX - box.left) * width / box.width;
    var ratio = Math.max(0, Math.min(1, (svgX - left) / (width - left - right)));
    var row = rows[Math.round(ratio * (rows.length - 1))];
    if (!row) return;
    tip.innerHTML = formatter(row);
    tip.hidden = false;
    tip.style.left = Math.min(Math.max(event.clientX - box.left + 12, 8), box.width - 205) + 'px';
    tip.style.top = Math.max(event.clientY - box.top + 12, 8) + 'px';
  };
  hit.onmouseleave = function() { tip.hidden = true; };
  if (window.ChartInteraction) ChartInteraction.adapt(hit, tip);
}

function renderHomeBondCycle(payload) {
  var root = document.getElementById('home-bond-cycle-chart');
  var rows = payload && payload.history || [];
  if (!root || !rows.length) {
    if (root) root.innerHTML = '<div class="home-overview-empty">暂无可转债周期数据</div>';
    homeSetText('home-bond-cycle-summary', '暂无可用数据');
    return;
  }
  if (window.ChartInteraction) ChartInteraction.watch(root, function () { renderHomeBondCycle(payload); });
  var latest = payload.latest || rows[rows.length - 1];
  homeSetText('home-bond-cycle-summary', String(payload.source_trade_date || rows[rows.length - 1].date).slice(0, 10) +
    ' · 周期分位 ' + homeCycleNumber(latest.rolling_percentile, 1) + '% · 综合估值 ' + homeCycleNumber(latest.composite_value, 2) +
    (payload.stale ? ' · 数据待更新' : ''));

  var W=window.ChartInteraction ? ChartInteraction.width(root,1100) : 1100,H=window.innerWidth<=760?260:300,L=58,R=58,T=26,B=42,plotH=H-T-B;
  var compositeRange = homeCycleRange(rows.map(function(row) { return row.composite_value; }));
  var percentileRange = { min:0, max:100 };
  var yPad = Math.max(plotH * 0.14, 24), innerTop = T + yPad, innerH = Math.max(plotH - yPad * 2, 40);
  if (!compositeRange) { root.innerHTML = '<div class="home-overview-empty">暂无可用数据</div>'; return; }
  function xAt(index) { return L + index * (W-L-R) / Math.max(rows.length-1, 1); }
  function yComposite(value) { return innerTop + (compositeRange.max-value) * innerH / (compositeRange.max-compositeRange.min); }
  function yPercentile(value) { return innerTop + (percentileRange.max-value) * innerH / 100; }
  var th = window.SiteChartTheme ? window.SiteChartTheme.get() : { chart1: '#2563eb', chart5: '#dc2626', primaryLight: '#3b82f6' };
  var svg = [];
  for (var i=0;i<=4;i++) {
    var y=innerTop+i*innerH/4;
    svg.push('<line class="home-cycle-grid-line" x1="'+L+'" y1="'+y+'" x2="'+(W-R)+'" y2="'+y+'"/>');
    svg.push('<text class="home-cycle-axis" x="'+(L-8)+'" y="'+(y+4)+'" text-anchor="end" data-style="fill:'+th.chart1+'">'+
      homeCycleNumber(compositeRange.max-i*(compositeRange.max-compositeRange.min)/4,0)+'</text>');
    svg.push('<text class="home-cycle-axis" x="'+(W-R+8)+'" y="'+(y+4)+'" data-style="fill:'+th.chart5+'">'+(100-i*25)+'%</text>');
  }
  svg.push('<path class="home-cycle-path" stroke="'+th.chart1+'" d="'+homeCyclePath(rows,'composite_value',xAt,yComposite)+'"/>');
  svg.push('<path class="home-cycle-path" stroke="'+th.chart5+'" d="'+homeCyclePath(rows,'rolling_percentile',xAt,yPercentile)+'"/>');
  if (window.ChartInteraction && ChartInteraction.renderSvgExtremaLabels) {
    var compPts = rows.map(function(row, index) {
      var raw = row.composite_value;
      if (raw === null || raw === undefined || raw === '') return null;
      var v = Number(raw);
      return Number.isFinite(v) ? { x: xAt(index), y: yComposite(v), value: v, index: index } : null;
    });
    var pctPts = rows.map(function(row, index) {
      var raw = row.rolling_percentile;
      if (raw === null || raw === undefined || raw === '') return null;
      var v = Number(raw);
      return Number.isFinite(v) ? { x: xAt(index), y: yPercentile(v), value: v, index: index } : null;
    });
    svg.push(ChartInteraction.renderSvgExtremaLabels([
      { pts: compPts, color: th.chart1, options: { digits: 2 } },
      { pts: pctPts, color: th.chart5, options: { digits: 1, suffix: '%' } }
    ], { left: L, right: W - R, top: 4, bottom: H - 22 }, {}));
  }
  svg.push(homeCycleAxisLabels(rows,xAt,H));
  svg.push('<rect class="home-cycle-hit" x="'+L+'" y="'+T+'" width="'+(W-L-R)+'" height="'+plotH+'"/>');
  root.innerHTML = '<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="可转债周期历史图">'+svg.join('')+'</svg><div class="home-cycle-tooltip" hidden></div>';
  homeBindCycleTooltip(root, rows, L, R, W, function(row) {
    return '<strong>'+escapeHtml(String(row.date).slice(0,10))+'</strong><br>' +
      '<span data-style="color:'+th.primaryLight+'">综合估值：'+homeCycleNumber(row.composite_value,2)+'</span><br>' +
      '<span data-style="color:'+th.chart5+'">周期分位：'+homeCycleNumber(row.rolling_percentile,1)+'%</span>';
  });
}

function openHomeMarketCycleDetail() {
  // U-5：市场周期脚本按栏目懒加载，等 switchMain（含脚本就绪）完成后再切指标
  switchMain('market-volatility').then(function () {
    switchMarketCycleMetric(homeMarketCycleMetric);
  });
}

function renderHomeMarketCycle(payload) {
  var root = document.getElementById('home-market-chart');
  var rows = payload && payload.history || [];
  var overview = payload && payload.overview || {};
  var current = overview && overview.current;
  var setting = overview && overview.setting;
  var metric = payload && payload.metric || 'pe';
  var meta = {
    graham: { title:'格雷厄姆指数', legend:'格雷厄姆指数', suffix:'%', currentField:'graham_index_pct' },
    pe: { title:'市盈率（PE）', legend:'PE', suffix:'倍', currentField:'value' },
    pb: { title:'市净率（PB）', legend:'PB', suffix:'倍', currentField:'value' },
    m2_market_cap: { title:'M2与股市市值比', legend:'M2与股市市值比', suffix:'%', currentField:'value' }
  }[metric];
  homeMarketCycleMetric = metric;
  homeSetText('home-market-title', '股市周期 · ' + meta.title);
  homeSetText('home-market-legend', meta.legend);
  if (!root || !current || !rows.length || !setting) {
    if (root) root.innerHTML = '<div class="home-overview-empty">暂无管理员保存的首页边界或历史数据</div>';
    homeSetText('home-market-summary', '暂无可用数据');
    return;
  }
  if (window.ChartInteraction) ChartInteraction.watch(root, function () { renderHomeMarketCycle(payload); });
  var currentDate = metric === 'graham' ? current.trade_date : current.date;
  var currentValue = Number(current[meta.currentField]);
  var recommended = overview.recommendedPosition;
  var summary = '截至 ' + String(currentDate || '').slice(0,10) + ' · ' + homeCycleNumber(currentValue,2) + meta.suffix;
  if (metric !== 'graham') summary += ' · 历史分位 ' + homeCycleNumber(overview.stats&&overview.stats.percentile,1) + '%';
  summary += ' · 参考仓位 ' + homeCycleNumber(recommended,0) + '%';
  homeSetText('home-market-summary', summary);

  var ladder = setting.ladder || [];
  var values = rows.map(function(row) { return row.value; }).concat(ladder.map(function(row) { return row.value; }));
  var range = homeCycleRange(values);
  if (!range) { root.innerHTML = '<div class="home-overview-empty">暂无可用数据</div>'; return; }
  var W=window.ChartInteraction ? ChartInteraction.width(root,1100) : 1100,H=window.innerWidth<=760?260:300,L=58,R=58,T=18,B=36,plotH=H-T-B;
  function xAt(index) { return L + index * (W-L-R) / Math.max(rows.length-1, 1); }
  function yAt(value) { return T + (range.max-value) * plotH / (range.max-range.min); }
  var svg = [];
  for (var i=0;i<=4;i++) {
    var y=T+i*plotH/4;
    svg.push('<line class="home-cycle-grid-line" x1="'+L+'" y1="'+y+'" x2="'+(W-R)+'" y2="'+y+'"/>');
    svg.push('<text class="home-cycle-axis" x="'+(L-8)+'" y="'+(y+4)+'" text-anchor="end">'+
      homeCycleNumber(range.max-i*(range.max-range.min)/4,2)+meta.suffix+'</text>');
  }
  var th = window.SiteChartTheme ? window.SiteChartTheme.get() : { chart1: '#2563eb', up: '#dc2626', textFaint: '#94a3b8' };
  ladder.forEach(function(row,index) {
    var y=yAt(Number(row.value));
    var edge=index===0 || index===ladder.length-1;
    svg.push('<line class="home-cycle-boundary" x1="'+L+'" y1="'+y+'" x2="'+(W-R)+'" y2="'+y+'" data-style="stroke:'+(edge?th.up:th.textFaint)+'"/>');
    svg.push('<text class="home-cycle-axis" x="'+(W-R-4)+'" y="'+(y-5)+'" text-anchor="end">'+row.position+'%</text>');
  });
  svg.push('<path class="home-cycle-path" stroke="'+th.chart1+'" d="'+homeCyclePath(rows,'value',xAt,yAt)+'"/>');
  if (window.ChartInteraction && ChartInteraction.findExtrema && ChartInteraction.renderSvgExtremaLabels) {
    var mktExt = ChartInteraction.findExtrema(rows.map(function(row, index) {
      var raw = row.value;
      if (raw === null || raw === undefined || raw === '') return null;
      var v = Number(raw);
      return Number.isFinite(v) ? { x: xAt(index), y: yAt(v), value: v, index: index } : null;
    }));
    if (mktExt) svg.push(ChartInteraction.renderSvgExtremaLabels(mktExt, { left: L, right: W - R, top: 4, bottom: H - 22 }, { digits: 2, suffix: meta.suffix }));
  }
  svg.push(homeCycleAxisLabels(rows,xAt,H));
  svg.push('<rect class="home-cycle-hit" x="'+L+'" y="'+T+'" width="'+(W-L-R)+'" height="'+plotH+'"/>');
  root.innerHTML = '<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="'+escapeHtml(meta.title)+'历史图">'+svg.join('')+'</svg><div class="home-cycle-tooltip" hidden></div>';
  homeBindCycleTooltip(root, rows, L, R, W, function(row) {
    var detail = '<strong>'+escapeHtml(String(row.date).slice(0,10))+'</strong><br>'+escapeHtml(meta.title)+'：'+homeCycleNumber(row.value,2)+meta.suffix;
    if (metric === 'graham') detail += '<br>指数 PE：'+homeCycleNumber(row.pe,2)+'倍';
    else if (metric === 'm2_market_cap') detail += '<br>M2：'+(row.m2_100m_yuan==null||!Number.isFinite(Number(row.m2_100m_yuan))?'—':homeCycleNumber(row.m2_100m_yuan,2)+'亿元')+'<br>A股总市值：'+(row.total_market_cap_100m_yuan==null||!Number.isFinite(Number(row.total_market_cap_100m_yuan))?'—':homeCycleNumber(row.total_market_cap_100m_yuan,2)+'亿元');
    else detail += '<br>指数点位：'+homeCycleNumber(row.close,2);
    return detail;
  });
}

// HOME-01 + #244 + #317：常见指数卡片置于首页最上方，移除能力概览后游客与登录用户共用顺序。
var HOME_ORDER_GUEST = ['home-section-indices', 'home-section-cycle', 'home-section-articles', 'home-section-secondary'];
var HOME_ORDER_LOGGED = ['home-section-indices', 'home-section-cycle', 'home-section-articles', 'home-section-secondary'];

function applyHomeOrder(root, isLoggedIn) {
  var shell = root && root.querySelector ? root.querySelector('.home-dashboard-shell') : null;
  if (!shell) return;
  var order = isLoggedIn ? HOME_ORDER_LOGGED : HOME_ORDER_GUEST;
  order.forEach(function (id) {
    var el = root.getElementById(id);
    if (el && el.parentNode === shell) shell.appendChild(el);
  });
}

// 单卡失败态：只让失败的卡片显示原因与重试，不拖累其他卡片（2026-10-21 审查 U-1/U-19）
function homeCardError(el, message, retry) {
  if (!el) return;
  el.innerHTML = '<div class="home-overview-empty">' + escapeHtml(message) + ' <button type="button" class="btn btn-outline btn-xs" data-home-retry>重试</button></div>';
  var btn = el.querySelector('[data-home-retry]');
  if (btn && retry) btn.addEventListener('click', retry);
}

// U-15c：原内联多语句事件抽为具名函数；等待知识库懒加载段就绪后再打开文章
async function homeOpenArticleById(id) {
  await switchMain('knowledge');
  if (typeof ksOpenArticle === 'function') ksOpenArticle(id, null, { returnTarget: { type: 'home', label: '返回首页' } });
}

// ---------- 批次4：Presenter 取数后的 DOM 段下沉入口（presenters/home-dashboard-presenter.js 经 window 调用） ----------
function homeArticlesReady() {
  return !!document.getElementById('home-hero-articles');
}

function homePaintArticles(list) {
  var heroBox = document.getElementById('home-hero-articles');
  if (!heroBox) return;
  if (!list.length) {
    heroBox.innerHTML = '<span class="home-hero-article-loading">暂无已发布文章</span>';
    return;
  }
  heroBox.innerHTML = list.slice(0, 5).map(function (a) {
    var date = (a.published_at || '').toString().slice(0, 10);
    var summary = String(a.summary || '').replace(/```[\s\S]*?```/g, ' ').replace(/^\s*\|?[\s:|-]+\|[\s:|-]+\|?\s*$/gm, ' ').replace(/\|/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[#*_`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
    return '<button type="button" class="home-hero-article" data-act="homeOpenArticleById" data-arg="' + (a.id || 0) + '">' +
      '<span>' + escapeHtml(a.category_name || '未分类') + '</span>' +
      '<strong>' + escapeHtml(a.title || '无标题') + '</strong>' +
      '<small>' + escapeHtml(summary || '点击阅读文章详情') + '</small>' +
      '<em>' + date + ' · ' + (a.view_count || 0) + ' 次阅读</em>' +
    '</button>';
  }).join('');
}

function homePaintArticlesError(e, model) {
  var heroBox = document.getElementById('home-hero-articles');
  var msg = (model && model.errorMessage) || (e && e.message) || String(e || '加载失败');
  homeCardError(heroBox, '最新文章加载失败：' + msg, function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('articles');
    else renderHomeArticles();
  });
}

function homeApplyDashboardOrder() {
  // HOME-01：按登录态重排首页区块顺序
  applyHomeOrder(document, !!username);
}

function homeStaleBannerHtml(model, cardKey) {
  if (!model || model.state !== 'stale') return '';
  var dateText = model.asOfDate ? ('（快照日 ' + escapeHtml(String(model.asOfDate).slice(0, 10)) + '）') : '';
  var reasonText = model.errorMessage ? (' · ' + escapeHtml(model.errorMessage)) : '';
  return '<div class="home-stale-banner" data-state="stale">当前展示旧快照' + dateText + reasonText +
    ' <button type="button" class="btn btn-outline btn-xs" data-act="retryHomeCard" data-arg="' + escapeHtml(cardKey) + '">刷新</button></div>';
}

function homePaintIpo(model) {
  var el = document.getElementById('home-ipo-list');
  if (!el) return;
  if (!model || model.state === 'unavailable') {
    homeCardError(el, '近期打新安排暂不可用：' + ((model && model.errorMessage) || '数据异常'), function () {
      if (typeof window.retryHomeCard === 'function') window.retryHomeCard('ipo');
    });
    return;
  }
  renderHomeIpo((model.value && model.value.calendar) || []);
  if (model.state === 'stale') {
    el.insertAdjacentHTML('afterbegin', homeStaleBannerHtml(model, 'ipo'));
  }
}

function homePaintBondRisk(model) {
  var el = document.getElementById('home-bond-distribution');
  if (!el) return;
  if (!model || model.state === 'unavailable') {
    var msg = (model && model.reasonCode === 'NO_SNAPSHOT')
      ? '暂无可用快照'
      : ('可转债风险分布暂不可用：' + ((model && model.errorMessage) || '数据异常'));
    homeCardError(el, msg, function () {
      if (typeof window.retryHomeCard === 'function') window.retryHomeCard('bondRisk');
    });
    return;
  }
  renderHomeBonds(model.value);
  if (model.state === 'stale') {
    el.insertAdjacentHTML('afterbegin', homeStaleBannerHtml(model, 'bondRisk'));
  }
}

function homePaintBondCycle(model) {
  var el = document.getElementById('home-bond-cycle-chart');
  if (!el) return;
  if (!model || model.state === 'unavailable') {
    homeSetText('home-bond-cycle-summary', '数据暂不可用');
    homeCardError(el, '可转债周期加载失败：' + ((model && model.errorMessage) || ''), function () {
      if (typeof window.retryHomeCard === 'function') window.retryHomeCard('bondCycle');
    });
    return;
  }
  renderHomeBondCycle(model.value);
}

function homePaintMarketCycle(model) {
  var el = document.getElementById('home-market-chart');
  if (!el) return;
  if (!model || model.state === 'unavailable') {
    homeSetText('home-market-summary', '数据暂不可用');
    homeCardError(el, '市场周期加载失败：' + ((model && model.errorMessage) || ''), function () {
      if (typeof window.retryHomeCard === 'function') window.retryHomeCard('marketCycle');
    });
    return;
  }
  renderHomeMarketCycle(model.value);
}

// 兼容既有成组绘制包装入口
function homePaintDashboardResults(results) {
  if (results[0].ok) renderHomeIpo(results[0].data.calendar || []);
  else homeCardError(document.getElementById('home-ipo-list'), '近期打新安排加载失败：' + (results[0].error.message || ''), function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('ipo');
    else loadHomeDashboard();
  });
  if (results[1].ok) renderHomeBonds(results[1].data);
  else homeCardError(document.getElementById('home-bond-distribution'), '可转债风险分布加载失败：' + (results[1].error.message || ''), function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('bondRisk');
    else loadHomeDashboard();
  });
}

function homePaintMarketCycles(responses) {
  if (responses[0].ok) renderHomeBondCycle(responses[0].data);
  else homeCardError(document.getElementById('home-bond-cycle-chart'), '可转债周期加载失败：' + (responses[0].error.message || ''), function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('bondCycle');
    else loadHomeMarketCycles();
  });
  if (responses[1].ok) renderHomeMarketCycle(responses[1].data);
  else homeCardError(document.getElementById('home-market-chart'), '市场周期加载失败：' + (responses[1].error.message || ''), function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('marketCycle');
    else loadHomeMarketCycles();
  });
}

function homePaintMarketCyclesError(error) {
  homeCardError(document.getElementById('home-bond-cycle-chart'), '数据加载失败：' + (error.message || String(error)), function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('bondCycle');
    else loadHomeMarketCycles();
  });
  homeCardError(document.getElementById('home-market-chart'), '数据加载失败：' + (error.message || String(error)), function () {
    if (typeof window.retryHomeCard === 'function') window.retryHomeCard('marketCycle');
    else loadHomeMarketCycles();
  });
}

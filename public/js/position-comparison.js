// ============== 仓位对比（公开状态 / 标杆列表 / 对比 / 复制测算） ==============
// 对应 docs/仓位对比功能_开发文档.md 5 节
// 依赖：window.api / showToast / projectConfirm / escapeHtml / fmt 等全局函数（utils.js / core-quote.js / dialog.js）
// 批次4 View／Presenter 分离：取数、提交与状态（state）在 presenters/position-comparison-presenter.js，
// 本文件只做 DOM/HTML 渲染与事件可达，取数经 window.positionComparisonPresenter 转调。
(function () {
  if (window.PositionComparison) return;
  // 2026-11-30 权限二期 §9.2：统一从 SiteAuth.hasAction 读取仓位对比与标杆发布权限
  function canCompareBenchmark() {
    if (window.SiteAuth && typeof window.SiteAuth.hasAction === 'function') {
      return window.SiteAuth.hasAction('benchmark.view');
    }
    return !!(typeof myProfile === 'object' && myProfile && myProfile.actions && myProfile.actions['benchmark.view']);
  }

  function canPublishBenchmark() {
    if (window.SiteAuth && typeof window.SiteAuth.hasAction === 'function') {
      return window.SiteAuth.hasAction('benchmark.publish');
    }
    if (typeof myProfile === 'undefined' || !myProfile) return false;
    if (myProfile.actions && typeof myProfile.actions['benchmark.publish'] === 'boolean') {
      return myProfile.actions['benchmark.publish'];
    }
    var caps = myProfile.capabilities;
    return !!(caps && caps.benchmark_publish);
  }

  // ========== 公开状态控件 ==========
  // 持仓页标题区：发布下拉（有 benchmark.publish 时可选公开/半公开/不发布；无发布权但本人已公开时仅显示撤回提示）+ 对比按钮（仅 benchmark.view）
  function initPositionControls() {
    var wrap = document.getElementById('position-comp-controls');
    if (!wrap) return;
    var current = window.positionComparisonPresenter.getAccount();
    var showPublish = canPublishBenchmark();
    var showCompare = canCompareBenchmark();
    var visibilityHtml = showPublish
      ? '<span class="pc-label">官方标杆发布：</span>' +
        '<select id="position-visibility-select" class="pc-select">' +
          '<option value="private">不发布</option>' +
          '<option value="semi_public">脱敏标杆</option>' +
          '<option value="public">完整标杆</option>' +
        '</select>'
      : '';
    var compareHtml = showCompare
      ? '<button type="button" class="btn btn-outline btn-sm pc-compare-btn" id="pc-open-btn" data-act="PositionComparison.openBenchmarkPicker">仓位对比</button>'
      : '';
    wrap.innerHTML = visibilityHtml + compareHtml;
    if (showPublish) {
      document.getElementById('position-visibility-select').addEventListener('change', function (event) {
        window.positionComparisonPresenter.changeVisibility(event.target.value);
      });
      window.positionComparisonPresenter.loadVisibility(current);
    }
    if (showCompare) {
      window.positionComparisonPresenter.refreshBenchmarkButton();
    } else {
      renderHoldingsTabView();
    }
  }

  // ========== 标杆选择弹窗（5.2） ==========
  function onPageEnter() {
    var body = document.getElementById('position-compare-page-body');
    if (!body) return;
    if (!canCompareBenchmark()) {
      body.innerHTML = '<div class="pc-page-empty">当前账号暂未开通「仓位对比」权限，如需使用请联系站点管理员授权。</div>';
      return;
    }
    var compareData = window.positionComparisonPresenter.getCompareData();
    if (compareData) renderCompare(compareData);
    else body.textContent = '请先选择标杆进行对比';
  }

  function onAccessRevoked(reason) {
    if (window.positionComparisonPresenter && typeof window.positionComparisonPresenter.clearState === 'function') {
      window.positionComparisonPresenter.clearState();
    }
    initPositionControls();
    var body = document.getElementById('position-compare-page-body');
    if (body && !canCompareBenchmark()) {
      body.innerHTML = '<div class="pc-page-empty">' +
        (reason === 'account_switched' ? '已切换账号，请重新选择标杆。' : '当前账号已失去「仓位对比」权限，已清空对比结果。') +
        '</div>';
    }
  }

  window.addEventListener('site:permission-refreshed', function () {
    if (!canCompareBenchmark()) onAccessRevoked('permission_revoked');
    else initPositionControls();
  });
  window.addEventListener('site:permissions-updated', function () {
    if (!canCompareBenchmark()) onAccessRevoked('permission_revoked');
    else initPositionControls();
  });

  // 返回持仓页
  function goBackHoldings() {
    if (typeof window.switchMain === 'function') window.switchMain('holdings');
  }

  // ========== 对比结果渲染（5.3） ==========
  // 缺行情证券提示（反馈 #18）：无有效行情的持仓不参与对比表，不提示会被误读成“对方没有这只”。
  function missingQuoteNotice(d) {
    function line(label, list) {
      if (!list || !list.length) return '';
      return label + '：' + list.map(function (m) {
        return escapeHtml(m.code) + (m.name ? ' ' + escapeHtml(m.name) : '');
      }).join('、');
    }
    var my = line('我的账户', (d.myAccount && d.myAccount.missingQuotes) || []);
    var bench = line('标杆账户', (d.benchmarkAccount && d.benchmarkAccount.missingQuotes) || []);
    if (!my && !bench) return '';
    return '<div class="pc-meta u-fs-11 u-c-muted">以下证券缺少有效行情，暂不可参与对比 — ' +
      [my, bench].filter(Boolean).join('；') + '</div>';
  }

  var _compareStatusFilter = 'all';
  var _replicateStatusFilter = 'all';
  var _lastReplicateData = null;

  function setStatusFilter(status) {
    var next = status || 'all';
    _compareStatusFilter = (_compareStatusFilter === next && next !== 'all') ? 'all' : next;
    var state = window.positionComparisonPresenter && window.positionComparisonPresenter.state;
    if (state && state.compareData) renderCompare(state.compareData, { keepFilter: true });
  }

  function setReplicateStatusFilter(status) {
    var next = status || 'all';
    _replicateStatusFilter = (_replicateStatusFilter === next && next !== 'all') ? 'all' : next;
    if (_lastReplicateData) renderReplicate(_lastReplicateData, { keepFilter: true });
  }

  function renderCompare(d, opts) {
    if (!opts || !opts.keepFilter) _compareStatusFilter = 'all';
    var state = window.positionComparisonPresenter.state;
    var benchName = (state.benchmarks.find(function (b) { return b.accountId === state.currentBenchmark; }) || {}).displayName || '标杆账户';
    var semi = d.benchmarkAccount.visibility === 'semi_public';
    var sim = fmtPct(d.overview.similarity / 100);
    var allSecurities = Array.isArray(d.securities) ? d.securities : [];
    var filteredSecurities = _compareStatusFilter === 'all'
      ? allSecurities
      : allSecurities.filter(function (s) { return s.status === _compareStatusFilter; });

    var secRows = filteredSecurities.length ? filteredSecurities.map(function (s) {
      var statusText = s.status === 'both' ? '双方持有' : (s.status === 'benchmark_only' ? '我未持有' : '仅我持有');
      var diffCls = s.diff >= 0 ? 'pc-up' : 'pc-down';
      var priceText = s.price != null ? fmt(s.price) : '--';
      var changeText = s.change != null ? (s.change >= 0 ? '+' : '') + s.change.toFixed(2) + '%' : '--';
      return '<tr>' +
        '<td>' + escapeHtml(s.code) + '<br><span class="u-fs-11 u-c-muted">' + escapeHtml(s.name) + '</span></td>' +
        '<td>' + statusText + '</td>' +
        '<td class="pc-col-mine">' + fmtPct(s.myRatio) + '</td>' +
        '<td class="pc-col-bench">' + fmtPct(s.benchmarkRatio) + '</td>' +
        '<td class="' + diffCls + '">' + (s.diff >= 0 ? '+' : '') + fmtPct(s.diff) + '</td>' +
        '<td>' + priceText + '<br><span class="u-fs-11 u-c-muted">' + changeText + '</span></td>' +
        '<td class="pc-col-mine">' + fmtQty(s.myQuantity) + '</td><td class="pc-col-mine">' + fmt(s.myMarketValue) + '</td>' +
        // 标杆数量/市值仅公开仓位展示；半公开时服务端已删除这些字段
        (s.benchmarkQuantity === undefined ? '' : '<td class="pc-col-bench">' + fmtQty(s.benchmarkQuantity) + '</td><td class="pc-col-bench">' + fmt(s.benchmarkMarketValue) + '</td>') +
      '</tr>';
    }).join('') : '<tr><td colspan="' + (semi ? 8 : 10) + '" class="u-c-muted" style="text-align:center;padding:20px;">当前状态下暂无证券记录</td></tr>';

    var typeRows = d.typeGroups.map(function (g) {
      return '<tr><td>' + escapeHtml(g.name) + '</td><td class="pc-col-mine">' + fmtPct(g.myRatio) + '</td><td class="pc-col-bench">' + fmtPct(g.benchmarkRatio) + '</td><td>' + (g.diff >= 0 ? '+' : '') + fmtPct(g.diff) + '</td></tr>';
    }).join('');
    var subtypeRows = d.subtypeGroups.map(function (g) {
      return '<tr><td>' + escapeHtml(g.name) + '</td><td class="pc-col-mine">' + fmtPct(g.myRatio) + '</td><td class="pc-col-bench">' + fmtPct(g.benchmarkRatio) + '</td><td>' + (g.diff >= 0 ? '+' : '') + fmtPct(g.diff) + '</td></tr>';
    }).join('');

    var statusCounts = {
      all: allSecurities.length,
      both: d.overview.commonCount || 0,
      benchmark_only: d.overview.mineMissingCount || 0,
      mine_only: d.overview.mineOnlyCount || 0,
    };
    var statusChips = [
      { key: 'all', label: '全部' },
      { key: 'both', label: '双方持有' },
      { key: 'benchmark_only', label: '我未持有' },
      { key: 'mine_only', label: '仅我持有' },
    ].map(function (opt) {
      var active = _compareStatusFilter === opt.key ? ' is-active' : '';
      return '<button type="button" class="pc-filter-chip' + active + '" data-pc-status="' + opt.key + '" aria-pressed="' + (_compareStatusFilter === opt.key ? 'true' : 'false') + '">' +
        opt.label + ' (' + statusCounts[opt.key] + ')</button>';
    }).join('');

    var html =
      '<div class="pc-meta">标杆：<b>' + escapeHtml(benchName) + '</b>（' + (semi ? '脱敏标杆' : '完整标杆') + '）<br>' +
      '<span class="u-fs-11 u-c-muted">我的持仓更新：' + escapeHtml(d.overview.myUpdatedAt || '--') + '　标杆持仓更新：' + escapeHtml(d.overview.benchmarkUpdatedAt || '--') + '<br>' +
      '本次估值时间：' + escapeHtml(d.overview.valuationTime || '--') + '　港币汇率：' + (d.overview.hkRate || '--') + '</span></div>' +
      missingQuoteNotice(d) +
      '<div class="pc-overview">' +
        '<div class="pc-ov-item"><span>仓位相似度</span><b>' + sim + '</b></div>' +
        '<button type="button" class="pc-ov-item is-clickable' + (_compareStatusFilter === 'both' ? ' is-active' : '') + '" data-pc-status="both"><span>共同持有</span><b>' + d.overview.commonCount + ' 只</b></button>' +
        '<button type="button" class="pc-ov-item is-clickable' + (_compareStatusFilter === 'benchmark_only' ? ' is-active' : '') + '" data-pc-status="benchmark_only"><span>我未持有</span><b>' + d.overview.mineMissingCount + ' 只</b></button>' +
        '<button type="button" class="pc-ov-item is-clickable' + (_compareStatusFilter === 'mine_only' ? ' is-active' : '') + '" data-pc-status="mine_only"><span>仅我持有</span><b>' + d.overview.mineOnlyCount + ' 只</b></button>' +
        '<div class="pc-ov-item"><span>最大类型差异</span><b>' + fmtPct(d.overview.maxTypeDiff) + '</b></div>' +
        '<div class="pc-ov-item"><span>最大细类差异</span><b>' + fmtPct(d.overview.maxSubtypeDiff) + '</b></div>' +
      '</div>' +
      '<div class="table-wrap"><div class="table-header pc-table-header-filter"><h3>证券持仓对比</h3><div class="pc-filter-bar" role="group" aria-label="按持仓状态筛选">' + statusChips + '</div></div>' +
        '<div class="biz-table-scroll"><table class="biz-table pc-table"><thead><tr>' +
          '<th>证券</th><th>状态</th><th class="pc-col-mine">我的占比</th><th class="pc-col-bench">标杆占比</th><th>占比差异</th><th>最新价格/涨跌幅</th>' +
          '<th class="pc-col-mine">我的数量</th><th class="pc-col-mine">我的市值</th>' +
          (semi ? '' : '<th class="pc-col-bench">标杆数量</th><th class="pc-col-bench">标杆市值</th>') +
        '</tr></thead><tbody>' + secRows + '</tbody></table></div></div>' +
      '<div class="table-wrap"><div class="table-header"><h3>资产类型对比</h3></div>' +
        '<div class="biz-table-scroll"><table class="biz-table biz-table--compact pc-table"><thead><tr><th>资产类型</th><th class="pc-col-mine">我的占比</th><th class="pc-col-bench">标杆占比</th><th>占比差异</th></tr></thead>' +
        '<tbody>' + typeRows + '</tbody></table></div></div>' +
      '<div class="table-wrap"><div class="table-header"><h3>持仓细类对比</h3></div>' +
        '<div class="biz-table-scroll"><table class="biz-table biz-table--compact pc-table"><thead><tr><th>持仓细类</th><th class="pc-col-mine">我的占比</th><th class="pc-col-bench">标杆占比</th><th>占比差异</th></tr></thead>' +
        '<tbody>' + subtypeRows + '</tbody></table></div></div>' +
      '<div class="pc-page-actions">' +
        '<button type="button" class="btn btn-outline btn-sm" data-act="PositionComparison.openBenchmarkPicker">切换标杆</button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-act="PositionComparison.openReplicatePanel">模拟复制仓位</button>' +
      '</div>';
    var body = document.getElementById('position-compare-page-body');
    if (body) {
      body.innerHTML = html;
      if (!body.__pcFilterBound) {
        body.__pcFilterBound = true;
        body.addEventListener('click', function (e) {
          var statusBtn = e.target.closest('[data-pc-status]');
          if (statusBtn) { setStatusFilter(statusBtn.getAttribute('data-pc-status')); return; }
          var repBtn = e.target.closest('[data-pc-rep-status]');
          if (repBtn) { setReplicateStatusFilter(repBtn.getAttribute('data-pc-rep-status')); return; }
        });
      }
      if (window.BusinessTable) {
        window.BusinessTable.attachAll(body, { page: '#main-position-compare', top: '.nav' });
      }
    } else {
      openBox('position-comp-modal', html, true);
    }
  }

  // ========== 复制测算（7 节，页面内联，不用弹框） ==========
  function openReplicatePanel() {
    var state = window.positionComparisonPresenter.state;
    if (!state.compareData) { showToast('请先完成对比'); return; }
    var body = document.getElementById('position-compare-page-body');
    if (!body) return;
    // 在对比结果后追加测算区（避免重复追加：先移除旧测算区）
    var old = document.getElementById('pc-replicate-section');
    if (old) old.remove();
    var html =
      '<div id="pc-replicate-section" class="table-wrap u-mt-18" >' +
        '<div class="table-header"><h3>模拟复制仓位</h3>' +
          '<button type="button" class="btn btn-outline btn-sm" data-act="PositionComparison.closeReplicate">收起</button></div>' +
        '<div class="u-pad-18">' +
          '<p class="u-fs-12 u-c-muted u-mb-12">按标杆仓位比例，在不卖出现有持仓的前提下，用指定新增资金买入。仅模拟测算，不会发起真实交易。</p>' +
          '<div class="form-group"><label>计划新增资金（元）</label>' +
            '<input id="pc-available-cash" type="number" step="100" min="100" placeholder="如 100000" data-style="width:260px;padding:8px 10px;border:1px solid #ddd;border-radius:8px;"></div>' +
          '<div class="u-mt-10">' +
            '<button type="button" class="btn btn-primary" data-act="PositionComparison.doReplicate">开始测算</button>' +
          '</div>' +
          '<div id="pc-replicate-result" class="u-mt-14"></div>' +
        '</div>' +
      '</div>';
    body.insertAdjacentHTML('beforeend', html);
    var input = document.getElementById('pc-available-cash');
    if (input) input.focus();
  }

  function closeReplicate() {
    var old = document.getElementById('pc-replicate-section');
    if (old) old.remove();
  }

  function renderReplicate(d, opts) {
    _lastReplicateData = d;
    if (!opts || !opts.keepFilter) _replicateStatusFilter = 'all';
    var STATUS_TEXT = {
      suggest: '建议买入', over_weighted: '当前已超配', insufficient_cash: '资金不足',
      no_lot_data: '缺少每手数据', no_quote: '缺少行情'
    };
    var hkRate = (d.hkRate != null && d.hkRate > 0) ? d.hkRate : 0.868;
    // 每手数据来源映射（code → {source, sourceUpdatedAt, cached}）
    var ruleMap = {};
    (d.tradeRuleSources || []).forEach(function (r) { ruleMap[r.code] = r; });
    var allItems = Array.isArray(d.items) ? d.items : [];
    var statusCountMap = {};
    allItems.forEach(function (it) { statusCountMap[it.status] = (statusCountMap[it.status] || 0) + 1; });
    var repChips = [{ key: 'all', label: '全部', count: allItems.length }]
      .concat(Object.keys(STATUS_TEXT).filter(function (k) { return statusCountMap[k] > 0; }).map(function (k) {
        return { key: k, label: STATUS_TEXT[k], count: statusCountMap[k] };
      }))
      .map(function (opt) {
        var active = _replicateStatusFilter === opt.key ? ' is-active' : '';
        return '<button type="button" class="pc-filter-chip' + active + '" data-pc-rep-status="' + opt.key + '" aria-pressed="' + (_replicateStatusFilter === opt.key ? 'true' : 'false') + '">' +
          opt.label + ' (' + opt.count + ')</button>';
      }).join('');
    var filteredItems = _replicateStatusFilter === 'all'
      ? allItems
      : allItems.filter(function (it) { return it.status === _replicateStatusFilter; });
    var rows = filteredItems.length ? filteredItems.map(function (it) {
      var amountText;
      if (it.market === 'HK') {
        var hkAmount = it.suggestedAmount / hkRate; // 人民币 ÷ 真实汇率 = 港币
        var fmtCur = typeof fmtCurrency === 'function' ? fmtCurrency : function (v, s) { return (s || '¥') + Number(v || 0).toFixed(2); };
        amountText = fmtCur(hkAmount, 'HK$') + '<br><span class="u-fs-11 u-c-muted">' + fmtCur(it.suggestedAmount, '¥') + '</span>';
      } else {
        amountText = typeof fmtCurrency === 'function' ? fmtCurrency(it.suggestedAmount, '¥') : fmt(it.suggestedAmount);
      }
      var rule = ruleMap[it.code] || {};
      var lotSourceText = rule.source === 'tushare:hk_basic'
        ? 'Tushare hk_basic' + (rule.cached ? '（缓存）' : '')
        : '市场规则';
      var lotTime = rule.sourceUpdatedAt ? String(rule.sourceUpdatedAt).replace('T', ' ').slice(0, 19) : '--';
      var quoteTime = it.quoteTime ? String(it.quoteTime).replace('T', ' ').slice(0, 19) : '--';
      return '<tr>' +
        '<td>' + escapeHtml(it.code) + '<br><span class="u-fs-11 u-c-muted">' + escapeHtml(it.name) + '</span></td>' +
        '<td>' + (it.market === 'HK' ? '港股' : 'A股') + '</td>' +
        '<td>' + fmtPct(it.benchmarkRatio) + '</td>' +
        '<td>' + fmtQty(it.myQuantity) + '</td>' +
        '<td>' + fmtQty(it.theoreticalShares) + '</td>' +
        '<td>' + (it.lotSize || '--') + '<br><span class="u-fs-11 u-c-muted">' + escapeHtml(lotSourceText) + '</span></td>' +
        '<td><b>' + fmtQty(it.suggestedShares) + '</b></td>' +
        '<td>' + amountText + '</td>' +
        '<td>' + fmtPct(it.afterRatio) + '</td>' +
        '<td>' + (it.diff >= 0 ? '+' : '') + fmtPct(it.diff) + '</td>' +
        '<td>' + (STATUS_TEXT[it.status] || it.status) + '</td>' +
      '</tr>' +
      '<tr class="pc-replicate-meta-row"><td colspan="11" class="pc-replicate-meta-cell">' +
        '行情时间：' + quoteTime + '　每手数据更新：' + lotTime + '　汇率：' + hkRate.toFixed(4) +
      '</td></tr>';
    }).join('') : '<tr><td colspan="11" class="u-c-muted" style="text-align:center;padding:20px;">当前状态下暂无明细</td></tr>';
    var summary = d.summary;
    var html =
      '<div class="pc-summary">' +
        '<div class="pc-ov-item"><span>预计使用资金</span><b>¥' + fmt(summary.usedCash) + '</b></div>' +
        '<div class="pc-ov-item"><span>剩余现金</span><b>¥' + fmt(summary.remainingCash) + '</b></div>' +
        '<div class="pc-ov-item"><span>复制前总误差</span><b>' + (summary.errorBefore * 100).toFixed(2) + '%</b></div>' +
        '<div class="pc-ov-item"><span>复制后总误差</span><b>' + (summary.errorAfter * 100).toFixed(2) + '%</b></div>' +
        '<div class="pc-ov-item"><span>误差改善</span><b>' + (summary.improvement * 100).toFixed(2) + '%</b></div>' +
      '</div>' +
      '<div class="table-wrap"><div class="table-header pc-table-header-filter"><h3>建议买入明细</h3><div class="pc-filter-bar" role="group" aria-label="按建议状态筛选">' + repChips + '</div></div>' +
        '<div class="biz-table-scroll"><table class="biz-table pc-table"><thead><tr>' +
          '<th>证券</th><th>市场</th><th>标杆占比</th><th>我的当前股数</th><th>理论股数</th><th>每手（来源）</th><th>建议买入</th><th>预计金额</th><th>复制后占比</th><th>占比误差</th><th>状态</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div></div>' +
      '<p data-style="font-size:11px;color:#6e6e6e;margin-top:10px;">本结果仅根据当前持仓比例、参考价格和交易单位进行模拟，不构成投资建议，也不会自动发起交易。实际成交价格和数量以交易结果为准。</p>';
    var resultEl = document.getElementById('pc-replicate-result');
    if (resultEl) {
      resultEl.innerHTML = html;
      if (window.BusinessTable) {
        window.BusinessTable.attachAll(resultEl, { page: '#main-position-compare', top: '.nav' });
      }
    } else {
      var body = document.getElementById('position-compare-page-body');
      if (body) {
        body.insertAdjacentHTML('beforeend', '<div class="table-wrap u-mt-18" >' + html + '</div>');
        if (window.BusinessTable) window.BusinessTable.attachAll(body, { page: '#main-position-compare', top: '.nav' });
      }
    }
  }

  // ========== 弹窗通用 ==========
  function openBox(id, innerHTML, wide) {
    var existing = document.getElementById(id);
    if (!existing) {
      existing = document.createElement('div');
      existing.id = id;
      existing.className = 'modal-overlay';
      document.body.appendChild(existing);
    }
    existing.className = 'modal-overlay show';
    existing.innerHTML = '<div class="modal" data-style="width:' + (wide ? '860px' : '620px') + ';max-width:95vw;">' + innerHTML + '</div>';
  }

  function closeSelf() {
    var el = document.getElementById('position-comp-modal');
    if (el) el.classList.remove('show');
  }

  // ========== 批次4：Presenter 取数后的 DOM 段下沉入口（presenters/position-comparison-presenter.js 经 window 调用） ==========
  function pcVisibilitySelectReady() {
    return !!document.getElementById('position-visibility-select');
  }

  function pcApplyVisibility(visibility) {
    var sel = document.getElementById('position-visibility-select');
    if (sel) sel.value = visibility;
  }

  function pcCompareButtonReady() {
    return !!document.getElementById('pc-open-btn');
  }

  function pcApplyCompareButton() {
    var state = window.positionComparisonPresenter.state;
    var btn = document.getElementById('pc-open-btn');
    if (btn) {
      btn.classList.remove('js-hidden');
      btn.style.display = state.benchmarks.length ? '' : 'none';
    }
    renderHoldingsTabView();
  }

  function pcFailCompareButton() {
    var btn = document.getElementById('pc-open-btn');
    if (btn) btn.style.display = 'none';
    renderHoldingsTabView();
  }

  // ========== 持仓页「我的持仓 / 标杆持仓」Tab 与下拉切换（#190） ==========
  function renderHoldingsTabView() {
    var tabsEl = document.getElementById('positions-benchmark-tabs');
    var myTable = document.getElementById('positions-table');
    var benchTable = document.getElementById('benchmark-positions-table');
    if (!tabsEl || !myTable || !benchTable) return;

    var state = window.positionComparisonPresenter && window.positionComparisonPresenter.state;
    var benchmarks = (state && Array.isArray(state.benchmarks)) ? state.benchmarks : [];
    if (!canCompareBenchmark() || !benchmarks.length) {
      tabsEl.hidden = true;
      tabsEl.innerHTML = '';
      benchTable.hidden = true;
      benchTable.innerHTML = '';
      myTable.hidden = false;
      return;
    }

    var activeTab = state.holdingsTab === 'benchmark' ? 'benchmark' : 'mine';
    var selectedId = Number(state.selectedHoldingsBenchmark || benchmarks[0].accountId);
    if (!benchmarks.some(function (b) { return Number(b.accountId) === selectedId; })) {
      selectedId = Number(benchmarks[0].accountId);
    }

    var optionsHtml = benchmarks.map(function (b) {
      var visLabel = b.visibility === 'public' ? '完整标杆' : '脱敏标杆';
      return '<option value="' + escapeHtml(String(b.accountId)) + '"' + (Number(b.accountId) === selectedId ? ' selected' : '') + '>' +
        escapeHtml(b.displayName) + '（' + visLabel + '）</option>';
    }).join('');

    tabsEl.hidden = false;
    tabsEl.innerHTML =
      '<div class="pc-holdings-tab-group" role="tablist" aria-label="持仓视图切换">' +
        '<button type="button" role="tab" class="pc-holdings-tab' + (activeTab === 'mine' ? ' is-active' : '') + '" data-pc-holdings-tab="mine" aria-selected="' + (activeTab === 'mine' ? 'true' : 'false') + '">我的持仓</button>' +
        '<button type="button" role="tab" class="pc-holdings-tab' + (activeTab === 'benchmark' ? ' is-active' : '') + '" data-pc-holdings-tab="benchmark" aria-selected="' + (activeTab === 'benchmark' ? 'true' : 'false') + '">标杆持仓</button>' +
      '</div>' +
      (activeTab === 'benchmark'
        ? '<div class="pc-holdings-bench-picker"><label for="pc-holdings-bench-select" class="u-fs-12 u-c-muted">切换标杆：</label>' +
          '<select id="pc-holdings-bench-select">' + optionsHtml + '</select></div>'
        : '');

    if (!tabsEl.__pcHoldingsBound) {
      tabsEl.__pcHoldingsBound = true;
      tabsEl.addEventListener('click', function (e) {
        var tabBtn = e.target.closest('[data-pc-holdings-tab]');
        if (!tabBtn) return;
        var nextTab = tabBtn.getAttribute('data-pc-holdings-tab');
        window.positionComparisonPresenter.switchHoldingsTab(nextTab);
      });
      tabsEl.addEventListener('change', function (e) {
        if (e.target && e.target.id === 'pc-holdings-bench-select') {
          window.positionComparisonPresenter.switchHoldingsTab('benchmark', Number(e.target.value));
        }
      });
    }

    if (activeTab === 'mine') {
      myTable.hidden = false;
      benchTable.hidden = true;
      return;
    }

    myTable.hidden = true;
    benchTable.hidden = false;
    if (state.benchmarkHoldingsLoading) {
      benchTable.innerHTML = '<div class="empty-state"><p>正在加载标杆持仓…</p></div>';
      return;
    }
    var d = state.benchmarkHoldingsData;
    if (!d || d.error) {
      benchTable.innerHTML = '<div class="empty-state"><p>' + escapeHtml((d && d.error) || '暂无标杆持仓数据') + '</p></div>';
      return;
    }
    var isSemi = d.visibility === 'semi_public';
    var rows = (d.positions || []).map(function (p, idx) {
      var marketLabel = (typeof classifyCode !== 'undefined' && classifyCode.normalizeMarketLabel)
        ? classifyCode.normalizeMarketLabel(p.market, p.subtype, p.code)
        : (p.market || '');
      var priceCurrency = marketLabel === '港股' ? 'HK$' : (marketLabel === '美股' ? 'US$' : '¥');
      var priceText = p.price != null ? priceCurrency + Number(p.price).toFixed(3) : '--';
      var chgText = p.change != null ? ((p.change > 0 ? '+' : '') + Number(p.change).toFixed(2) + '%') : '--';
      var chgCls = p.change > 0 ? 'positive' : (p.change < 0 ? 'negative' : 'muted-cell');
      var typeTag = typeof getTypeTag === 'function' ? getTypeTag(p.type) : escapeHtml(p.type || '-');
      var marketTag = typeof getMarketTag === 'function' ? getMarketTag(marketLabel) : escapeHtml(marketLabel || '-');
      var subtypeTag = typeof getSubtypeTag === 'function' ? getSubtypeTag(p.subtype) : escapeHtml(p.subtype || '-');
      return '<tr>' +
        '<td class="muted-cell">' + (idx + 1) + '</td>' +
        '<td><a href="javascript:void(0)" class="pos-link" data-act="openPositionAnalysis" data-arg1="' + escapeHtml(p.code || '') + '">' + escapeHtml(p.code || '-') + '</a></td>' +
        '<td><strong><a href="javascript:void(0)" class="pos-link" data-act="openPositionAnalysis" data-arg1="' + escapeHtml(p.code || '') + '">' + escapeHtml(p.name || '-') + '</a></strong></td>' +
        '<td class="text-right">' + priceText + '</td>' +
        '<td class="text-right ' + chgCls + '">' + chgText + '</td>' +
        (isSemi ? '' : '<td class="text-right">' + fmtQty(p.quantity) + '</td><td class="text-right num">' + fmt(p.marketValue) + '</td>') +
        '<td class="text-right">' + fmtPct(p.ratio) + '</td>' +
        '<td>' + typeTag + '</td>' +
        '<td>' + marketTag + '</td>' +
        '<td>' + subtypeTag + '</td>' +
      '</tr>';
    }).join('');
    var cashRow = '';
    if ((isSemi && Number(d.cashRatio) > 0) || (!isSemi && Number(d.cash) > 0)) {
      cashRow = '<tr class="cash-row">' +
        '<td class="muted-cell">-</td><td class="muted-cell">-</td><td><strong>现金</strong></td>' +
        '<td class="text-right muted-cell">-</td><td class="text-right muted-cell">-</td>' +
        (isSemi ? '' : '<td class="text-right muted-cell">-</td><td class="text-right num">' + fmt(d.cash) + '</td>') +
        '<td class="text-right">' + fmtPct(d.cashRatio) + '</td>' +
        '<td><span class="tag tag-cash">现金</span></td><td class="muted-cell">-</td><td><span class="tag tag-cash">现金</span></td>' +
      '</tr>';
    }
    var summaryRight = isSemi
      ? '<span>脱敏标杆（只读 · 隐藏数量与金额）</span>'
      : '<span>完整标杆（只读） · 总资产：<b>¥' + fmt(d.totalAsset) + '</b> · 现金：<b>¥' + fmt(d.cash) + '</b></span>';
    var missingNotice = (d.missingQuotes && d.missingQuotes.length)
      ? '<div class="pc-meta u-fs-11 u-c-muted">以下标杆持仓暂缺行情：' + d.missingQuotes.map(function (m) { return escapeHtml(m.code) + (m.name ? ' ' + escapeHtml(m.name) : ''); }).join('、') + '</div>'
      : '';
    benchTable.innerHTML =
      '<div class="pc-bench-banner">' +
        '<div><b>' + escapeHtml(d.displayName || '标杆账户') + '</b> · 持仓更新：' + escapeHtml(d.updatedAt || '--') + '</div>' +
        '<div>' + summaryRight + '</div>' +
      '</div>' +
      missingNotice +
      '<div class="biz-table-scroll position-list-scroll"><table class="biz-table positions-data-table position-list-table"><thead><tr>' +
        '<th>序号</th><th>代码</th><th>名称</th><th class="text-right">现价</th><th class="text-right">涨跌</th>' +
        (isSemi ? '' : '<th class="text-right">数量</th><th class="text-right">市值</th>') +
        '<th class="text-right">比例</th><th>类型</th><th>市场</th><th>细类</th>' +
      '</tr></thead><tbody>' +
      (rows || cashRow ? (rows + cashRow) : '<tr><td colspan="' + (isSemi ? 9 : 11) + '" class="u-c-muted" style="text-align:center;padding:20px;">该标杆账户当前无持仓</td></tr>') +
      '</tbody></table></div>';
    if (window.BusinessTable) {
      window.BusinessTable.attachAll(benchTable, { page: '#page-positions', top: '.nav' });
    }
  }

  function pcShowBenchmarkPicker() {
    var state = window.positionComparisonPresenter.state;
    var rows = state.benchmarks.map(function (b) {
      return '<tr class="pc-bench-row" data-act="PositionComparison.startCompare" data-arg1="' + b.accountId + '">' +
        '<td>' + escapeHtml(b.displayName) + '</td>' +
        '<td>' + (b.visibility === 'public' ? '完整标杆' : '脱敏标杆') + '</td>' +
        '<td>' + escapeHtml(b.positionUpdatedAt || '--') + '</td>' +
        '<td>' + b.securityCount + '</td>' +
        '<td><button type="button" class="btn btn-primary btn-sm">开始对比</button></td>' +
      '</tr>';
    }).join('');
    var html =
      '<h2>选择对比标杆</h2><button type="button" class="modal-close" aria-label="关闭" data-act="PositionComparison.closeSelf">&times;</button>' +
      '<p class="u-fs-12 u-c-muted u-mb-12">选择其他用户的完整标杆或脱敏标杆账户，进行仓位对比与复制测算。</p>' +
      '<div class="table-wrap u-mb-0" ><div class="biz-table-scroll"><table class="biz-table biz-table--compact pc-bench-table">' +
        '<thead><tr><th>账户</th><th>公开类型</th><th>持仓更新时间</th><th>证券只数</th><th>操作</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div></div>' +
        '<div class="modal-actions"><button type="button" class="btn btn-outline" data-act="PositionComparison.closeSelf">关闭</button></div>';
    openBox('position-comp-modal', html);
    if (window.BusinessTable) window.BusinessTable.attach(document.getElementById('position-comp-modal-box') || document.getElementById('position-comp-modal'), { sticky: false });
  }

  function pcReadAvailableCash() {
    var cashInput = document.getElementById('pc-available-cash');
    return cashInput ? Number(cashInput.value) : NaN;
  }

  // View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
  window.positionComparisonView = {
    visibilitySelectReady: pcVisibilitySelectReady,
    applyVisibility: pcApplyVisibility,
    initPositionControls: initPositionControls,
    compareButtonReady: pcCompareButtonReady,
    applyCompareButton: pcApplyCompareButton,
    failCompareButton: pcFailCompareButton,
    showBenchmarkPicker: pcShowBenchmarkPicker,
    closeSelf: closeSelf,
    renderCompare: renderCompare,
    renderReplicate: renderReplicate,
    renderHoldingsTabView: renderHoldingsTabView,
    readAvailableCash: pcReadAvailableCash,
  };

  // 暴露给全局（HTML 内联事件调用）
  // 批次4：changeVisibility / openBenchmarkPicker / startCompare / doReplicate 为取数入口，
  // 实现在 Presenter；对外 API 键名一字不变（data-act="PositionComparison.*" 仍按原名解析）。
  window.PositionComparison = {
    initPositionControls: initPositionControls,
    changeVisibility: window.positionComparisonPresenter.changeVisibility,
    openBenchmarkPicker: window.positionComparisonPresenter.openBenchmarkPicker,
    startCompare: window.positionComparisonPresenter.startCompare,
    onPageEnter: onPageEnter,
    onAccessRevoked: onAccessRevoked,
    goBackHoldings: goBackHoldings,
    openReplicatePanel: openReplicatePanel,
    closeReplicate: closeReplicate,
    doReplicate: window.positionComparisonPresenter.doReplicate,
    switchHoldingsTab: window.positionComparisonPresenter.switchHoldingsTab,
    setStatusFilter: setStatusFilter,
    setReplicateStatusFilter: setReplicateStatusFilter,
    closeSelf: closeSelf,
  };

  // 脚本按栏目懒加载：注入完成即主动渲染一次持仓页控件。
  // renderAll() 可能在脚本注入前就执行过（账户数据先到、或停留在持仓页），没有这层兜底按钮会一直空白。
  function bootstrapControls() {
    var wrap = document.getElementById('position-comp-controls');
    if (!wrap || wrap.childElementCount) return; // 已渲染过则不重复请求
    try { initPositionControls(); } catch (e) { /* 等下一次 renderAll 再渲染 */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrapControls);
  else bootstrapControls();
})();

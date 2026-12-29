// ============== 一级页面切换与导航状态（FRONT-01 拆分，第一期） ==============
// 从 index.html 内联脚本抽取：switchMain / 主导航绑定 / 下拉 / URL 同步(pushState + popstate)。
// 依赖全局：username（session.js）、ACCESS_POLICY（access-policy.js）、各页面 load* 入口。
// 加载入口（loadHomeDashboard / loadProfile / loadIpo ...）仍由各页面/内联脚本定义，
// 此处只做分发，保持 DOM ID / API / 业务结果兼容。

// Item 09：单一显示分组配置（桌面端与移动端共用 ACCESS_POLICY，分组只决定组织归类，不创造新权限）
var NAV_DISPLAY_GROUPS = Object.freeze([
  { id: 'home', label: '首页', pages: ['home'] },
  { id: 'research', label: '投资研究', pages: ['stock-analysis', 'stock-selection', 'bond-safety'] },
  { id: 'opportunities', label: '市场机会', pages: ['market-volatility', 'ipo', 'arbitrage'] },
  { id: 'portfolio', label: '我的投资', pages: ['holdings', 'position-compare', 'holdings-review'] },
  { id: 'learning', label: '学习中心', pages: ['knowledge', 'courses'] },
  { id: 'personal', label: '个人中心', pages: ['profile', 'notifications', 'feedback'] },
]);

function getVisibleNavGroups() {
  return NAV_DISPLAY_GROUPS.map(function (group) {
    var visiblePages = group.pages.filter(function (pageKey) {
      if (typeof ACCESS_POLICY === 'undefined' || !ACCESS_POLICY.requiredAction) return true;
      var needed = ACCESS_POLICY.requiredAction(pageKey);
      if (!needed) return true;
      return typeof ACCESS_POLICY.hasRequiredAction === 'function' && ACCESS_POLICY.hasRequiredAction(pageKey);
    });
    return { id: group.id, label: group.label, pages: visiblePages };
  }).filter(function (group) { return group.pages.length > 0; });
}

// Item 24：跨页进入证券全景时保留来源页面键、筛选上下文与滚动位置（按当前身份作用域隔离）
var _securityReturnStack = [];
function openSecurityAnalysisWithContext(code, options) {
  var opts = options || {};
  var ownerIdentity = (window.SiteAuth && typeof window.SiteAuth.getAccountIdentity === 'function')
    ? String(window.SiteAuth.getAccountIdentity() || '') : '';
  if (opts.fromMain) {
    _securityReturnStack.push({
      ownerIdentity: ownerIdentity,
      fromMain: String(opts.fromMain),
      querySummary: opts.querySummary || null,
      scrollY: typeof window.scrollY === 'number' ? window.scrollY : 0,
      savedAt: Date.now(),
    });
    if (_securityReturnStack.length > 10) _securityReturnStack.shift();
  }
  if (typeof window.openSecurityAnalysis === 'function') {
    return window.openSecurityAnalysis(code, opts);
  }
  return switchMain('stock-analysis');
}

function popSecurityReturnContext() {
  var ownerIdentity = (window.SiteAuth && typeof window.SiteAuth.getAccountIdentity === 'function')
    ? String(window.SiteAuth.getAccountIdentity() || '') : '';
  while (_securityReturnStack.length) {
    var ctx = _securityReturnStack.pop();
    if (ctx && ctx.ownerIdentity === ownerIdentity) return ctx;
  }
  return null;
}

window.NAV_DISPLAY_GROUPS = NAV_DISPLAY_GROUPS;
window.getVisibleNavGroups = getVisibleNavGroups;
window.openSecurityAnalysisWithContext = openSecurityAnalysisWithContext;
window.popSecurityReturnContext = popSecurityReturnContext;

// 一级页面切换（首页 / 持仓管理 / 个人中心 / 版本记录）
// U-5：栏目脚本按栏目懒加载——分发页面入口前先确保该栏目脚本就绪；返回 Promise 供启动段深链后置动作使用。
function switchMain(main, noPushState, bondSub) {
  // 旧键兼容：原「版本记录」一级页已并入「反馈 → 版本更新」
  if (main === 'changelog') { main = 'feedback'; bondSub = 'versions'; }
  if (!username && ACCESS_POLICY.requiresLogin(main)) {
    window.location.href = api('/login.html?redirect=' + encodeURIComponent('/?main=' + main));
    return Promise.resolve();
  }
  var holdingsPage = document.getElementById('main-holdings');
  var tradesPage = document.getElementById('page-trades');
  if (main !== 'holdings' && holdingsPage && holdingsPage.classList.contains('active') && tradesPage && tradesPage.classList.contains('active') && typeof window.invalidateSmartImportScope === 'function') window.invalidateSmartImportScope();
  // 同步地址栏：首页清掉参数，其他页面带上 ?main=，可转债保留 sub，反馈保留 sub 与详情编号
  if (!noPushState) {
    var params = new URLSearchParams(window.location.search);
    if (main === 'home') { while (params.toString()) { params.delete(params.keys().next().value); } }
    else {
      params.set('main', main);
      if (main !== 'bond-safety' && main !== 'feedback' && main !== 'courses') params.delete('sub');
      else if (bondSub) params.set('sub', bondSub);
      if (main !== 'feedback') params.delete('feedback');
      if (main !== 'holdings-review') params.delete('request');
      if (main !== 'courses') {
        params.delete('course');
        params.delete('lesson');
        params.delete('homework');
        params.delete('tab');
        params.delete('attempt');
      }
      if (main !== 'notifications' && main !== 'holdings-review' && main !== 'courses') params.delete('notification');
      if (main !== 'notifications') params.delete('unread');
      if (main !== 'stock-analysis' && main !== 'bond-safety') params.delete('code');
    }
    if (main !== 'arbitrage') { params.delete('case'); params.delete('arb_type'); }
    var newUrl = params.toString() ? '/?' + params.toString() : '/';
    if (window.location.pathname + window.location.search !== newUrl) {
      history.pushState(null, '', newUrl);
    }
  }
  document.querySelectorAll('.main-tab').forEach(function (t) { t.classList.toggle('active', t.dataset.main === main); });
  document.querySelectorAll('.main-page').forEach(function (p) { p.classList.remove('active'); });
  const mp = document.getElementById('main-' + main);
  if (mp) mp.classList.add('active');
  if (window.MobileUI) { window.MobileUI.closeMenus(); window.MobileUI.syncNavigation(); }
  if (window.SiteTelemetry && main !== 'bond-safety') {
    var navParams = new URLSearchParams(window.location.search);
    var telemetryPageMap = {
      home: 'home', profile: 'profile',
      feedback: navParams.get('feedback') ? 'feedback.detail' : 'feedback.list',
      notifications: 'notifications.inbox',
      ipo: 'ipo.calendar',
      'stock-selection': 'stock.selection',
      'stock-analysis': 'stock.analysis',
      'market-volatility': 'market.volatility',
      'position-compare': 'position.compare',
      'holdings-review': 'holdings.review',
      arbitrage: navParams.get('case') ? 'arbitrage.detail' : 'arbitrage.list',
      knowledge: 'knowledge.list',
      courses: navParams.get('homework') ? 'courses.homework' : (navParams.get('lesson') ? 'courses.lesson' : 'courses.list')
    };
    var telemetryPage = main === 'holdings'
      ? ({ positions: 'holdings.positions', earnings: 'holdings.nav', trades: 'holdings.trades' }[navParams.get('sub')] || 'holdings.dashboard')
      : telemetryPageMap[main];
    if (telemetryPage) window.SiteTelemetry.trackPage(telemetryPage, main, 'nav');
  }
  var lazySection = { 'bond-safety': 'bond-safety', 'stock-analysis': 'stock-analysis',
    'stock-selection': 'stock-selection',
    'market-volatility': 'market-volatility', knowledge: 'knowledge', courses: 'courses', ipo: 'ipo',
    feedback: 'feedback', arbitrage: 'arbitrage', profile: 'profile',
    'position-compare': 'position-compare',
    'holdings-review': 'holdings-review', holdings: 'holdings' }[main];
  var ready = (lazySection && window.LazySections) ? LazySections.ensureSection(lazySection) : Promise.resolve();
  return ready.then(function () {
    if (main === 'profile') loadProfile();
    if (main === 'notifications' && window.AppNotifications && typeof window.AppNotifications.load === 'function') {
      window.AppNotifications.load();
    }
    if (main === 'feedback' && typeof loadFeedbackPage === 'function') loadFeedbackPage();
    if (main === 'ipo') loadIpo();
    if (main === 'bond-safety') {
      // initBondCycleSub 会按 URL 子页只加载当前内容，避免进入上市列表时额外加载整张安全性表。
      if (typeof initBondCycleSub === 'function') initBondCycleSub();
      else loadBondSafety();
    }
    if (main === 'stock-analysis') loadStockAnalysis();
    if (main === 'stock-selection') loadStockSelection();
    if (main === 'market-volatility') {
      var mvMetric = new URLSearchParams(window.location.search).get('metric') || 'indices';
      if (typeof switchMarketCycleMetric === 'function') switchMarketCycleMetric(mvMetric);
      else loadMarketVolatility();
    }
    if (main === 'arbitrage') loadArbitrage();
    if (main === 'knowledge') {
      if (typeof initKnowledgeEvents === 'function' && !window.__knowledgeEventsReady) {
        window.__knowledgeEventsReady = true;
        initKnowledgeEvents();
      }
      loadKnowledge();
    }
    if (main === 'courses') {
      if (ACCESS_POLICY.requiredAction && ACCESS_POLICY.requiredAction('courses') && !ACCESS_POLICY.hasRequiredAction('courses')) {
        var crsBody = document.getElementById('courses-page-body');
        if (crsBody) crsBody.innerHTML = '<div class="crs-card"><div class="crs-empty">当前账号暂未开通「在线课程」灰度测试权限，如需体验请联系站点管理员授权。</div></div>';
      } else if (typeof loadCoursesPage === 'function') {
        loadCoursesPage();
      }
    }
    if (main === 'home') loadHomeDashboard();
    if (main === 'holdings' && typeof initNav === 'function' && !window.__holdingsNavBound) {
      window.__holdingsNavBound = true;
      initNav();
    }
    if (main === 'holdings' && typeof renderAccountSelect === 'function') {
      renderAccountSelect();
    }
    if (main === 'holdings' && username && typeof initAutoRefresh === 'function' && !window.__holdingsAutoRefreshBound) {
      window.__holdingsAutoRefreshBound = true;
      initAutoRefresh();
    }
    if (main === 'holdings' && username && typeof doAutoRefresh === 'function') {
      var holdingsEnterStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      if (window.HoldingsReview && typeof window.HoldingsReview.initHoldingsEntry === 'function') {
        window.HoldingsReview.initHoldingsEntry();
      }
      // 2026-12-28 Item 05：持仓首屏优先接通精简 scope=holdings，不再强依赖整包 ensureFullAccountData
      var ready2 = (typeof window.loadHoldingsData === 'function' && typeof currentAccount === 'string' && currentAccount)
        ? window.loadHoldingsData(currentAccount)
        : (typeof window.ensureFullAccountData === 'function'
          ? window.ensureFullAccountData()
          : (window.accountDataReady || Promise.resolve()));
      ready2.then(function () {
        if (typeof renderAll === 'function') renderAll();
        if (window.SiteTelemetry && typeof window.SiteTelemetry.trackPerf === 'function') {
          var trustedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
          window.SiteTelemetry.trackPerf('holdings_enter', {
            intent_to_trusted: Math.max(0, trustedAt - holdingsEnterStart),
          }, { page_key: 'holdings.dashboard', module: 'holdings', entry: 'nav' });
        }
        return doAutoRefresh();
      }).catch(function (e) { showToast('行情刷新失败: ' + (e.message || e)); });
    }
    if (main === 'holdings-review' && window.HoldingsReview && typeof window.HoldingsReview.onPageEnter === 'function') {
      window.HoldingsReview.onPageEnter();
    }
    // 仓位对比页：统一由 ACCESS_POLICY 校验 benchmark.view；无权限时显示提示，不发标杆请求
    if (main === 'position-compare') {
      if (ACCESS_POLICY.requiredAction && ACCESS_POLICY.requiredAction('position-compare') && !ACCESS_POLICY.hasRequiredAction('position-compare')) {
        var pcBody = document.getElementById('position-compare-page-body');
        if (pcBody) pcBody.innerHTML = '<div class="pc-page-empty">当前账号暂未开通「仓位对比」权限，如需使用请联系站点管理员授权。</div>';
      } else if (window.PositionComparison && typeof window.PositionComparison.onPageEnter === 'function') {
        window.PositionComparison.onPageEnter();
      }
    }
  }).catch(function (e) {
    showToast('页面模块加载失败，请刷新重试: ' + (e.message || e));
  });
}

function syncNavPermissions() {
  if (typeof ACCESS_POLICY === 'undefined' || !ACCESS_POLICY.requiredAction) return;
  document.querySelectorAll('.main-tab[data-main]').forEach(function (tab) {
    var main = tab.dataset.main;
    if (!main || !ACCESS_POLICY.requiredAction(main)) return;
    tab.hidden = !ACCESS_POLICY.hasRequiredAction(main);
  });
  if (window.MobileUI && typeof window.MobileUI.syncNavigation === 'function') {
    window.MobileUI.syncNavigation();
  }
}

window.syncNavPermissions = syncNavPermissions;

function setupMainNav() {
  syncNavPermissions();
  if (!window.__navPermEventsBound) {
    window.__navPermEventsBound = true;
    window.addEventListener('site:auth-changed', syncNavPermissions);
    window.addEventListener('site:permissions-updated', syncNavPermissions);
    window.addEventListener('site:permission-refreshed', syncNavPermissions);
  }
  document.querySelectorAll('.main-tab').forEach(function (tab) {
    tab.addEventListener('click', function () { switchMain(tab.dataset.main); });
  });
  window.addEventListener('popstate', function () {
    var params = new URLSearchParams(window.location.search);
    var main = params.get('main') || 'home';
    // 前进/后退回到评论通知深链或证券分析深链时，按地址栏重新恢复目标
    switchMain(main, true).then(function () {
      if (main === 'stock-analysis') {
        var code = params.get('code');
        if (code && typeof securityAnalysisSelect === 'function') {
          securityAnalysisSelect(code);
        }
        return;
      }
      if (main !== 'knowledge') return;
      var article = parseInt(params.get('article'), 10);
      if (article > 0 && typeof ksOpenArticle === 'function') {
        ksOpenArticle(article, params.get('comment'));
      }
    });
  });
}

// 统一跨模块证券分析跳转：先确保懒加载栏目就绪再执行查询，彻底消除 setTimeout(..., 150) 竞态，并同步地址栏
function openSecurityAnalysis(code, options) {
  var targetCode = String(code || '').trim().toUpperCase();
  if (!targetCode) return Promise.resolve();
  var opts = options || {};
  return Promise.resolve(switchMain('stock-analysis', true)).then(function () {
    if (opts.pushUrl !== false) {
      var params = new URLSearchParams(window.location.search);
      params.set('main', 'stock-analysis');
      params.set('code', targetCode);
      params.delete('sub');
      params.delete('case');
      params.delete('arb_type');
      params.delete('feedback');
      params.delete('notification');
      params.delete('unread');
      var newUrl = '/?' + params.toString();
      if (window.location.pathname + window.location.search !== newUrl) {
        history.pushState(null, '', newUrl);
      }
    }
    var selectPromise = typeof securityAnalysisSelect === 'function'
      ? Promise.resolve(securityAnalysisSelect(targetCode))
      : (typeof securityAnalysisSubmit === 'function' ? Promise.resolve(securityAnalysisSubmit(targetCode)) : Promise.resolve());
    return selectPromise.then(function () {
      if (!opts.view) return;
      var kind = typeof securityAnalysisKind === 'function' ? securityAnalysisKind(targetCode) : 'stock';
      if (kind === 'bond' && typeof bondAnalysisSwitchView === 'function') {
        bondAnalysisSwitchView(opts.view);
      } else if (typeof stockAnalysisSwitchView === 'function') {
        stockAnalysisSwitchView(opts.view);
      }
    });
  });
}

// 从首页功能卡跳转到持仓管理指定二级页
function goHoldings(page) {
  return Promise.resolve(switchMain('holdings')).then(function () {
    const tab = document.querySelector('.sub-nav .nav-tab[data-page="' + page + '"]');
    if (tab) tab.click();
  });
}

window.openSecurityAnalysis = openSecurityAnalysis;
window.AppNav = { switchMain: switchMain, goHoldings: goHoldings, openSecurityAnalysis: openSecurityAnalysis };

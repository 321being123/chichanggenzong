// 统一游客 / 会员 / 权限动作页面级访问矩阵（单一事实来源）
// switchMain()、首次 URL 解析、导航显示共用本配置。
// 口径见《产品功能架构分析整改报告_20260804.md》ACCESS-01 与《后台功能权限研发方案_20261129.md》§9.2。
(function () {
  // 游客可只读的页面（无需登录）
  var publicPages = [
    'home',             // 首页
    'knowledge',        // 已发布投资笔记
    'stock-analysis',   // 个券分析已有快照
    'bond-safety',      // 可转债安全性 / 周期 / 估值
    'market-volatility',// 市场周期
    'ipo',              // 打新日历
    'arbitrage',        // 套利机会
    'feedback',         // 反馈中心（全部反馈 / 反馈排名 / 版本更新）
    'changelog'         // 旧「版本记录」公开别名，前端归一化到 feedback/sub=versions
  ];

  // 需要登录的页面（本人资产 / 个人中心 / 仓位对比 / 站内通知 / 股票筛选 / 在线课程灰度）
  var protectedPages = [
    'courses',
    'holdings',
    'profile',
    'position-compare',
    'holdings-review',
    'notifications',
    'stock-selection'
  ];

  // 页面级附加动作权限：仓位对比由 benchmark.view 授权；在线课程灰度期由 course.access（或 course.admin_all）授权
  var pagePermissions = {
    'position-compare': 'benchmark.view',
    'courses': ['course.access', 'course.admin_all']
  };

  // 所有可作为 ?main= 的页面（公开 + 受限的并集）
  var allowedPages = publicPages.concat(protectedPages);

  function isCoursesPublic() {
    return !!(typeof window !== 'undefined' && window.SiteAuth
      && typeof window.SiteAuth.hasSiteFeature === 'function'
      && window.SiteAuth.hasSiteFeature('coursesPublic'));
  }

  function requiredAction(page) {
    return Object.prototype.hasOwnProperty.call(pagePermissions, page) ? pagePermissions[page] : null;
  }

  function hasRequiredAction(page) {
    if (page === 'courses' && isCoursesPublic()) return true;
    var action = requiredAction(page);
    if (!action) return true;
    if (typeof window !== 'undefined' && window.SiteAuth) {
      if (Array.isArray(action)) {
        if (typeof window.SiteAuth.hasAnyAction === 'function') return window.SiteAuth.hasAnyAction(action);
        if (typeof window.SiteAuth.hasAction === 'function') return action.some(function (a) { return window.SiteAuth.hasAction(a); });
      } else if (typeof window.SiteAuth.hasAction === 'function') {
        return window.SiteAuth.hasAction(action);
      }
    }
    return false;
  }

  window.ACCESS_POLICY = {
    publicPages: publicPages,
    protectedPages: protectedPages,
    pagePermissions: pagePermissions,
    allowedPages: allowedPages,
    isPublic: function (page) { return (page === 'courses' && isCoursesPublic()) || publicPages.indexOf(page) >= 0; },
    requiresLogin: function (page) { return (page === 'courses' && isCoursesPublic()) ? false : protectedPages.indexOf(page) >= 0; },
    requiredAction: requiredAction,
    hasRequiredAction: hasRequiredAction,
    isAllowed: function (page) { return allowedPages.indexOf(page) >= 0; }
  };
})();

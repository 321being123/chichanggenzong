// 统一游客 / 会员 / 权限动作页面级访问矩阵（单一事实来源）
// switchMain()、首次 URL 解析、导航显示共用本配置。
// 口径见《产品功能架构分析整改报告_20260804.md》ACCESS-01 与《后台功能权限研发方案_20261129.md》§9.2。
(function () {
  // 游客可只读的页面（无需登录）
  var publicPages = [
    'home',             // 首页
    'knowledge',        // 已发布投资笔记
    'courses',          // 在线课程大厅与公开/试看课时
    'stock-analysis',   // 个券分析已有快照
    'bond-safety',      // 可转债安全性 / 周期 / 估值
    'market-volatility',// 市场周期
    'ipo',              // 打新日历
    'arbitrage',        // 套利机会
    'feedback',         // 反馈中心（全部反馈 / 反馈排名 / 版本更新）
    'changelog'         // 旧「版本记录」公开别名，前端归一化到 feedback/sub=versions
  ];

  // 需要登录的页面（本人资产 / 个人中心 / 仓位对比 / 站内通知 / 股票筛选）
  var protectedPages = [
    'holdings',
    'profile',
    'position-compare',
    'holdings-review',
    'notifications',
    'stock-selection'
  ];

  // 页面级附加动作权限（2026-11-30 权限二期 §9.2）：仓位对比整项由 benchmark.view 授权
  var pagePermissions = {
    'position-compare': 'benchmark.view'
  };

  // 所有可作为 ?main= 的页面（公开 + 受限的并集）
  var allowedPages = publicPages.concat(protectedPages);

  function requiredAction(page) {
    return Object.prototype.hasOwnProperty.call(pagePermissions, page) ? pagePermissions[page] : null;
  }

  function hasRequiredAction(page) {
    var action = requiredAction(page);
    if (!action) return true;
    if (typeof window !== 'undefined' && window.SiteAuth && typeof window.SiteAuth.hasAction === 'function') {
      return window.SiteAuth.hasAction(action);
    }
    return false;
  }

  window.ACCESS_POLICY = {
    publicPages: publicPages,
    protectedPages: protectedPages,
    pagePermissions: pagePermissions,
    allowedPages: allowedPages,
    isPublic: function (page) { return publicPages.indexOf(page) >= 0; },
    requiresLogin: function (page) { return protectedPages.indexOf(page) >= 0; },
    requiredAction: requiredAction,
    hasRequiredAction: hasRequiredAction,
    isAllowed: function (page) { return allowedPages.indexOf(page) >= 0; }
  };
})();

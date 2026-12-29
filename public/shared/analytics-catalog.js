/* 存在小站概览与运营分析 2.0：前后端共用的版本化功能目录与中文词典（0 SQL / 0 网络 / 0 DOM）。 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.SiteAnalyticsCatalog = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var CATALOG_VERSION = 2;
  var WHO_SITE_FEATURE_KEY = '__all__';

  var FEATURES = Object.freeze({
    home: { key: 'home', label: '小站首页', category: 'entry', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '首页概览与快速入口' },
    auth: { key: 'auth', label: '注册与登录', category: 'account', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '普通注册与登录认证' },
    profile: { key: 'profile', label: '个人中心', category: 'account', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '个人资料、偏好与统计隐私设置' },
    stock_selection: { key: 'stock_selection', label: '股票筛选', category: 'research', firstAvailableDate: '2026-12-15', sinceVersion: 2, description: 'A股与港股实时筛选及策略组合' },
    stock_analysis: { key: 'stock_analysis', label: '股票分析', category: 'research', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '个股分析、估值图、财报三表与自选' },
    convertible_bond: { key: 'convertible_bond', label: '可转债', category: 'research', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '转债列表、强赎、下修、安全性、周期、估值与分析' },
    security_hub: { key: 'security_hub', label: '证券全景', category: 'research', firstAvailableDate: '2026-12-15', sinceVersion: 2, description: '公司谱系与多工具联动全景' },
    holdings: { key: 'holdings', label: '持仓与净值', category: 'portfolio', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '账户、持仓、交易、净值管理、导入与仓位对比' },
    knowledge: { key: 'knowledge', label: '投资笔记与研究', category: 'learning', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '投资笔记阅读、研究文章与公开分享' },
    courses: { key: 'courses', label: '在线课程', category: 'learning', firstAvailableDate: '2026-12-15', sinceVersion: 2, description: '课程目录、课时学习、练习与作业提交' },
    membership_review: { key: 'membership_review', label: '社群与持仓分析', category: 'service', firstAvailableDate: '2026-12-15', sinceVersion: 2, description: '社群登记、续期与持仓分析服务' },
    ipo: { key: 'ipo', label: '打新日历与报告', category: 'opportunity', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '打新日历、新股历史与打新报告' },
    arbitrage: { key: 'arbitrage', label: '套利机会', category: 'opportunity', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: 'A股与港股套利列表与案件详情' },
    market_volatility: { key: 'market_volatility', label: '市场周期', category: 'opportunity', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '常见指数、格雷厄姆指数与仓位纪律' },
    classroom: { key: 'classroom', label: '模拟沙盘', category: 'learning', firstAvailableDate: '2026-12-15', sinceVersion: 2, description: '股市模拟沙盘入场、推演与结算报告' },
    feedback: { key: 'feedback', label: '反馈与版本', category: 'community', firstAvailableDate: '2026-09-06', sinceVersion: 1, description: '意见反馈、排名与版本更新记录' },
    notifications: { key: 'notifications', label: '站内通知', category: 'account', firstAvailableDate: '2026-12-15', sinceVersion: 2, description: '站内收件箱与关注证券订阅' },
  });

  var PAGES = Object.freeze({
    home: { key: 'home', label: '首页', featureKey: 'home', module: 'home', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    login: { key: 'login', label: '登录页', featureKey: 'auth', module: 'auth', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    register: { key: 'register', label: '注册页', featureKey: 'auth', module: 'auth', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    profile: { key: 'profile', label: '个人中心', featureKey: 'profile', module: 'profile', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    changelog: { key: 'changelog', label: '版本记录', featureKey: 'feedback', module: 'feedback', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'membership.join': { key: 'membership.join', label: '社群登记', featureKey: 'membership_review', module: 'membership', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'notifications.inbox': { key: 'notifications.inbox', label: '站内通知', featureKey: 'notifications', module: 'notifications', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'feedback.list': { key: 'feedback.list', label: '反馈中心', featureKey: 'feedback', module: 'feedback', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'holdings.dashboard': { key: 'holdings.dashboard', label: '持仓总览', featureKey: 'holdings', module: 'holdings', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'holdings.positions': { key: 'holdings.positions', label: '持仓明细', featureKey: 'holdings', module: 'holdings', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'holdings.trades': { key: 'holdings.trades', label: '交易记录', featureKey: 'holdings', module: 'holdings', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'holdings.nav': { key: 'holdings.nav', label: '净值管理', featureKey: 'holdings', module: 'holdings', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'holdings.comparison': { key: 'holdings.comparison', label: '仓位对比', featureKey: 'holdings', module: 'holdings', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'holdings.review': { key: 'holdings.review', label: '持仓分析服务', featureKey: 'membership_review', module: 'membership', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'ipo.calendar': { key: 'ipo.calendar', label: '打新日历', featureKey: 'ipo', module: 'ipo', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'ipo.report': { key: 'ipo.report', label: '打新报告', featureKey: 'ipo', module: 'ipo', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.safety': { key: 'bond.safety', label: '可转债安全性', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.cycle': { key: 'bond.cycle', label: '可转债周期', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.valuation': { key: 'bond.valuation', label: '可转债估值', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.list': { key: 'bond.list', label: '可转债列表', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.redemption': { key: 'bond.redemption', label: '强赎管理', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.revision': { key: 'bond.revision', label: '下修管理', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'bond.analysis': { key: 'bond.analysis', label: '可转债分析', featureKey: 'convertible_bond', module: 'bond', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'stock.analysis': { key: 'stock.analysis', label: '股票分析', featureKey: 'stock_analysis', module: 'stock', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'stock.selection': { key: 'stock.selection', label: '股票筛选', featureKey: 'stock_selection', module: 'stock', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'security.hub': { key: 'security.hub', label: '证券全景', featureKey: 'security_hub', module: 'security', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'market.volatility': { key: 'market.volatility', label: '股市周期', featureKey: 'market_volatility', module: 'market', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'knowledge.list': { key: 'knowledge.list', label: '投资笔记', featureKey: 'knowledge', module: 'knowledge', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'knowledge.detail': { key: 'knowledge.detail', label: '笔记详情', featureKey: 'knowledge', module: 'knowledge', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'knowledge.share': { key: 'knowledge.share', label: '公开分享', featureKey: 'knowledge', module: 'knowledge', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'arbitrage.list': { key: 'arbitrage.list', label: '套利列表', featureKey: 'arbitrage', module: 'arbitrage', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'arbitrage.detail': { key: 'arbitrage.detail', label: '套利详情', featureKey: 'arbitrage', module: 'arbitrage', sinceVersion: 1, firstAvailableDate: '2026-09-06' },
    'courses.list': { key: 'courses.list', label: '在线课程', featureKey: 'courses', module: 'courses', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'courses.detail': { key: 'courses.detail', label: '课程目录', featureKey: 'courses', module: 'courses', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'courses.lesson': { key: 'courses.lesson', label: '课时学习', featureKey: 'courses', module: 'courses', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
    'classroom.play': { key: 'classroom.play', label: '模拟沙盘', featureKey: 'classroom', module: 'classroom', sinceVersion: 2, firstAvailableDate: '2026-12-15' },
  });

  // 兼容旧客户端或历史调用点的合法别名（带版本生效范围）
  var PAGE_ALIASES = Object.freeze({
    membership_join: { canonical: 'membership.join', minVersion: 1, maxVersion: 2 },
    join: { canonical: 'membership.join', minVersion: 1, maxVersion: 2 },
    notifications: { canonical: 'notifications.inbox', minVersion: 1, maxVersion: 2 },
    feedback: { canonical: 'feedback.list', minVersion: 1, maxVersion: 2 },
    classroom: { canonical: 'classroom.play', minVersion: 1, maxVersion: 2 },
    courses: { canonical: 'courses.list', minVersion: 1, maxVersion: 2 },
    'holdings.compare': { canonical: 'holdings.comparison', minVersion: 1, maxVersion: 2 },
    'bond.motive': { canonical: 'bond.revision', minVersion: 1, maxVersion: 2 },
  });

  var EVENTS = Object.freeze({
    page_view: { name: 'page_view', label: '打开页面', clientAllowed: true, serverOnly: false, isEffectiveActive: false, isKeySuccess: false },
    engagement: { name: 'engagement', label: '有效停留', clientAllowed: true, serverOnly: false, isEffectiveActive: false, isKeySuccess: false },
    detail_open: { name: 'detail_open', label: '查看详情', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false },
    filter_apply: { name: 'filter_apply', label: '应用筛选条件', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false },
    register_view: { name: 'register_view', label: '进入注册页', clientAllowed: true, serverOnly: false, isEffectiveActive: false, isKeySuccess: false },
    register_submit: { name: 'register_submit', label: '提交注册', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false },
    register_success: { name: 'register_success', label: '建号成功', clientAllowed: false, serverOnly: true, isEffectiveActive: false, isKeySuccess: true },
    watchlist_add_success: { name: 'watchlist_add_success', label: '加入自选成功', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true },
    import_result: { name: 'import_result', label: '净值导入结果', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true },
    telemetry_init: { name: 'telemetry_init', label: '统计初始化', clientAllowed: true, serverOnly: false, isEffectiveActive: false, isKeySuccess: false },
    feature_action: { name: 'feature_action', label: '功能交互动作', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false },
    feature_result: { name: 'feature_result', label: '业务结果确认', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true },
    // 12.2 客户端相对耗时：仅上报分档（档位白名单见服务端 sanitizeProperties），不参与有效活跃或成功统计。
    perf_timing: { name: 'perf_timing', label: '页面操作分档耗时', clientAllowed: true, serverOnly: false, isEffectiveActive: false, isKeySuccess: false },
  });

  var ACTIONS = Object.freeze({
    // 股票筛选与分析
    filter_apply: { key: 'filter_apply', label: '应用筛选条件', featureKey: 'stock_selection', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    selection_result_open: { key: 'selection_result_open', label: '从筛选结果打开分析', featureKey: 'stock_selection', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    stock_detail_open: { key: 'stock_detail_open', label: '打开个股分析', featureKey: 'stock_analysis', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    valuation_chart_view: { key: 'valuation_chart_view', label: '查看估值图', featureKey: 'stock_analysis', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    indicator_switch: { key: 'indicator_switch', label: '切换研究指标', featureKey: 'stock_analysis', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    watchlist_add: { key: 'watchlist_add', label: '加入自选', featureKey: 'stock_analysis', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: false },

    // 可转债
    bond_filter_apply: { key: 'bond_filter_apply', label: '筛选可转债列表', featureKey: 'convertible_bond', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    bond_detail_open: { key: 'bond_detail_open', label: '打开可转债分析', featureKey: 'convertible_bond', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    bond_watchlist_add: { key: 'bond_watchlist_add', label: '可转债加入自选', featureKey: 'convertible_bond', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: false },

    // 持仓与净值
    holdings_view_switch: { key: 'holdings_view_switch', label: '切换持仓视图', featureKey: 'holdings', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    account_create: { key: 'account_create', label: '建立投资账户', featureKey: 'holdings', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: true },
    position_add: { key: 'position_add', label: '添加持仓记录', featureKey: 'holdings', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: true },
    nav_view_return: { key: 'nav_view_return', label: '查看收益与净值', featureKey: 'holdings', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    nav_import_page: { key: 'nav_import_page', label: '打开净值导入页', featureKey: 'holdings', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    nav_import_submit: { key: 'nav_import_submit', label: '提交净值导入', featureKey: 'holdings', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    nav_import_save: { key: 'nav_import_save', label: '保存净值导入结果', featureKey: 'holdings', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: false },
    position_compare_run: { key: 'position_compare_run', label: '运行仓位对比', featureKey: 'holdings', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },

    // 投资笔记与研究
    article_open: { key: 'article_open', label: '打开文章', featureKey: 'knowledge', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    article_read_30s: { key: 'article_read_30s', label: '有效阅读文章满 30 秒', featureKey: 'knowledge', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    article_related_open: { key: 'article_related_open', label: '打开文章关联分析', featureKey: 'knowledge', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    article_save: { key: 'article_save', label: '保存研究或笔记', featureKey: 'knowledge', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: true },

    // 在线课程
    course_open: { key: 'course_open', label: '打开在线课程', featureKey: 'courses', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    course_lesson_open: { key: 'course_lesson_open', label: '打开课时学习', featureKey: 'courses', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    course_lesson_browse: { key: 'course_lesson_browse', label: '课时页有效浏览', featureKey: 'courses', clientAllowed: true, serverOnly: false, isEffectiveActive: false, isKeySuccess: false, isUsageStart: false },
    course_practice_start: { key: 'course_practice_start', label: '开始课中或课后练习', featureKey: 'courses', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: false },
    course_homework_submit: { key: 'course_homework_submit', label: '提交课程作业', featureKey: 'courses', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: false },
    course_homework_grade: { key: 'course_homework_grade', label: '作业批改完成', featureKey: 'courses', clientAllowed: false, serverOnly: true, isEffectiveActive: false, isKeySuccess: false, isUsageStart: false },

    // 社群与持仓分析
    membership_claim_submit: { key: 'membership_claim_submit', label: '提交社群会员登记', featureKey: 'membership_review', clientAllowed: false, serverOnly: true, isEffectiveActive: false, isKeySuccess: true, isUsageStart: true },
    membership_claim_approve: { key: 'membership_claim_approve', label: '核对通过社群会员', featureKey: 'membership_review', clientAllowed: false, serverOnly: true, isEffectiveActive: false, isKeySuccess: false, isUsageStart: false },
    holdings_review_view: { key: 'holdings_review_view', label: '查看持仓分析服务详情', featureKey: 'membership_review', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    holdings_review_submit: { key: 'holdings_review_submit', label: '提交持仓分析申请', featureKey: 'membership_review', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: false },
    holdings_review_deliver: { key: 'holdings_review_deliver', label: '持仓分析服务已交付', featureKey: 'membership_review', clientAllowed: false, serverOnly: true, isEffectiveActive: false, isKeySuccess: false, isUsageStart: false },

    // 其他入口
    ipo_filter_switch: { key: 'ipo_filter_switch', label: '切换打新筛选', featureKey: 'ipo', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    ipo_report_open: { key: 'ipo_report_open', label: '打开打新报告', featureKey: 'ipo', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    arbitrage_detail_open: { key: 'arbitrage_detail_open', label: '打开套利详情', featureKey: 'arbitrage', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    arbitrage_seen: { key: 'arbitrage_seen', label: '标记套利已看', featureKey: 'arbitrage', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    market_metric_switch: { key: 'market_metric_switch', label: '切换市场周期指标', featureKey: 'market_volatility', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    market_discipline_save: { key: 'market_discipline_save', label: '保存仓位纪律边界', featureKey: 'market_volatility', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: true },
    classroom_join: { key: 'classroom_join', label: '加入模拟沙盘', featureKey: 'classroom', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    classroom_round_submit: { key: 'classroom_round_submit', label: '提交模拟沙盘决策', featureKey: 'classroom', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: false },
    feedback_submit: { key: 'feedback_submit', label: '提交意见反馈', featureKey: 'feedback', clientAllowed: false, serverOnly: true, isEffectiveActive: true, isKeySuccess: true, isUsageStart: true },
    security_hub_open: { key: 'security_hub_open', label: '查看证券全景', featureKey: 'security_hub', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    notification_inbox_open: { key: 'notification_inbox_open', label: '查看站内通知', featureKey: 'notifications', clientAllowed: true, serverOnly: false, isEffectiveActive: true, isKeySuccess: false, isUsageStart: true },
    register_complete: { key: 'register_complete', label: '注册建号成功', featureKey: 'auth', clientAllowed: false, serverOnly: true, isEffectiveActive: false, isKeySuccess: true, isUsageStart: true },
  });

  // 漏斗定义（第五节）：严格区分「业务流精确单号关联」与「浏览顺序估算」
  var FUNNELS = Object.freeze({
    stock_selection_to_watchlist: {
      key: 'stock_selection_to_watchlist',
      label: '股票筛选到自选（浏览顺序估算）',
      evidenceType: 'browse_sequence',
      windowMode: 'same_visit',
      maxSpanMs: 24 * 60 * 60 * 1000,
      allowCrossTabSameVisit: true,
      note: '按同主体、同一次访问内的先后顺序估算（随后加入自选），不断言加入自选的标的与所看标的完全一致。',
      steps: [
        { key: 'filter', label: '主动应用筛选条件', featureKey: 'stock_selection', match: { eventNames: ['filter_apply', 'feature_action'], actionKeys: ['filter_apply'] } },
        { key: 'open_analysis', label: '从筛选打开分析', featureKey: 'stock_analysis', match: { eventNames: ['detail_open', 'feature_action'], actionKeys: ['selection_result_open', 'stock_detail_open'], requiredEntries: ['selection', 'card', 'list', 'analysis', 'search'] } },
        { key: 'watchlist', label: '随后加入自选成功', featureKey: 'stock_analysis', match: { eventNames: ['watchlist_add_success', 'feature_result'], actionKeys: ['watchlist_add'], targetTypes: ['stock', ''], requireSuccess: true } },
      ],
    },
    stock_analysis_to_valuation_watchlist: {
      key: 'stock_analysis_to_valuation_watchlist',
      label: '个股分析到自选（浏览顺序估算）',
      evidenceType: 'browse_sequence',
      windowMode: 'same_visit',
      maxSpanMs: 24 * 60 * 60 * 1000,
      allowCrossTabSameVisit: true,
      note: '按同主体、同一次访问内的先后顺序估算（随后加入自选）。',
      steps: [
        { key: 'open', label: '主动打开个股分析', featureKey: 'stock_analysis', match: { eventNames: ['detail_open', 'feature_action'], actionKeys: ['stock_detail_open'], targetTypes: ['stock', ''] } },
        { key: 'valuation', label: '查看估值图', featureKey: 'stock_analysis', match: { eventNames: ['feature_action'], actionKeys: ['valuation_chart_view'] } },
        { key: 'watchlist', label: '随后加入自选成功', featureKey: 'stock_analysis', match: { eventNames: ['watchlist_add_success', 'feature_result'], actionKeys: ['watchlist_add'], targetTypes: ['stock', ''], requireSuccess: true } },
      ],
    },
    bond_to_watchlist: {
      key: 'bond_to_watchlist',
      label: '可转债研究到自选（浏览顺序估算）',
      evidenceType: 'browse_sequence',
      windowMode: 'same_visit',
      maxSpanMs: 24 * 60 * 60 * 1000,
      allowCrossTabSameVisit: true,
      note: '可转债链路与股票严格隔离；按同一次访问内行为顺序估算。',
      steps: [
        { key: 'bond_entry', label: '筛选转债列表或打开转债页面', featureKey: 'convertible_bond', match: { eventNames: ['filter_apply', 'feature_action', 'page_view'], actionKeys: ['bond_filter_apply', 'bond_detail_open'], pagePrefix: 'bond.' } },
        { key: 'bond_detail', label: '打开个债分析', featureKey: 'convertible_bond', match: { eventNames: ['detail_open', 'feature_action'], actionKeys: ['bond_detail_open'], pageKeys: ['bond.analysis', 'bond.revision'], targetTypes: ['bond', ''] } },
        { key: 'bond_watchlist', label: '随后转债加入自选成功', featureKey: 'convertible_bond', match: { eventNames: ['watchlist_add_success', 'feature_result'], actionKeys: ['bond_watchlist_add', 'watchlist_add'], targetTypes: ['bond'], requireSuccess: true } },
      ],
    },
    holdings_setup: {
      key: 'holdings_setup',
      label: '持仓建账与查看收益（7 日跨访问）',
      evidenceType: 'subject_cross_visit',
      windowMode: 'cross_visit_7d',
      maxSpanMs: 7 * 24 * 60 * 60 * 1000,
      allowCrossTabSameVisit: true,
      note: '允许 7 个自然日内跨访问完成建账、加仓与查看收益。',
      steps: [
        { key: 'account_create', label: '建立账户', featureKey: 'holdings', match: { eventNames: ['feature_result'], actionKeys: ['account_create'], requireSuccess: true } },
        { key: 'position_add', label: '添加持仓', featureKey: 'holdings', match: { eventNames: ['feature_result'], actionKeys: ['position_add'], requireSuccess: true } },
        { key: 'view_return', label: '查看收益', featureKey: 'holdings', match: { eventNames: ['feature_action', 'page_view'], actionKeys: ['nav_view_return'], pageKeys: ['holdings.nav'] } },
      ],
    },
    nav_import_flow: {
      key: 'nav_import_flow',
      label: '净值导入流程（精确业务对象关联）',
      evidenceType: 'exact_flow_ref',
      windowMode: 'cross_visit_7d',
      maxSpanMs: 7 * 24 * 60 * 60 * 1000,
      requireFlowRefOnLink: true,
      note: '按服务端业务单号摘要精确关联导入提交与保存结果，重试保留失败记录。',
      steps: [
        { key: 'open_import', label: '打开导入页', featureKey: 'holdings', match: { eventNames: ['feature_action', 'page_view'], actionKeys: ['nav_import_page'], pageKeys: ['holdings.nav'] } },
        { key: 'submit_import', label: '提交导入', featureKey: 'holdings', match: { eventNames: ['feature_result', 'import_result'], actionKeys: ['nav_import_submit', 'nav_import_save'] } },
        { key: 'save_import', label: '保存结果成功', featureKey: 'holdings', match: { eventNames: ['import_result', 'feature_result'], actionKeys: ['nav_import_save'], requireSuccess: true } },
      ],
    },
    knowledge_reading: {
      key: 'knowledge_reading',
      label: '文章阅读与关联分析（浏览顺序估算）',
      evidenceType: 'browse_sequence',
      windowMode: 'same_visit',
      maxSpanMs: 24 * 60 * 60 * 1000,
      allowCrossTabSameVisit: true,
      note: '仅记“打开文章”与“有效阅读满 30 秒”，不推断是否读完。',
      steps: [
        { key: 'open_article', label: '打开文章', featureKey: 'knowledge', match: { eventNames: ['detail_open', 'feature_action'], actionKeys: ['article_open'], pageKeys: ['knowledge.detail', 'knowledge.share'] } },
        { key: 'read_30s', label: '该文有效阅读满 30 秒', featureKey: 'knowledge', match: { eventNames: ['feature_action'], actionKeys: ['article_read_30s'] } },
        { key: 'related_analysis', label: '打开关联分析', featureKey: 'knowledge', match: { eventNames: ['feature_action', 'detail_open'], actionKeys: ['article_related_open'] } },
      ],
    },
    course_learning: {
      key: 'course_learning',
      label: '在线课程学习与作业提交（7 日跨访问）',
      evidenceType: 'subject_cross_visit',
      windowMode: 'cross_visit_7d',
      maxSpanMs: 7 * 24 * 60 * 60 * 1000,
      allowCrossTabSameVisit: true,
      note: '允许 7 个自然日内跨访问完成练习与提交作业；未观测到播放器精确进度时仅标课时有效浏览。',
      steps: [
        { key: 'open_lesson', label: '打开课时', featureKey: 'courses', match: { eventNames: ['feature_action', 'page_view'], actionKeys: ['course_lesson_open'], pageKeys: ['courses.lesson'] } },
        { key: 'start_practice', label: '开始练习', featureKey: 'courses', match: { eventNames: ['feature_action'], actionKeys: ['course_practice_start'] } },
        { key: 'submit_homework', label: '作业提交成功', featureKey: 'courses', match: { eventNames: ['feature_result'], actionKeys: ['course_homework_submit'], requireSuccess: true } },
      ],
    },
    holdings_review_flow: {
      key: 'holdings_review_flow',
      label: '持仓分析申请与交付（30 日精确单号关联）',
      evidenceType: 'exact_flow_ref',
      windowMode: 'cross_visit_30d',
      maxSpanMs: 30 * 24 * 60 * 60 * 1000,
      requireFlowRefOnLink: true,
      note: '申请与交付按同一申请单号摘要在 30 日内精确判定；后台交付不计入会员自身活跃时间。',
      steps: [
        { key: 'view_service', label: '查看服务详情', featureKey: 'membership_review', match: { eventNames: ['feature_action', 'page_view'], actionKeys: ['holdings_review_view'], pageKeys: ['holdings.review'] } },
        { key: 'submit_request', label: '提交持仓分析申请', featureKey: 'membership_review', match: { eventNames: ['feature_result'], actionKeys: ['holdings_review_submit'], requireSuccess: true } },
        { key: 'delivered', label: '服务已交付', featureKey: 'membership_review', match: { eventNames: ['feature_result'], actionKeys: ['holdings_review_deliver'], requireDelivered: true } },
      ],
    },
  });

  var LABELS = Object.freeze({
    events: {
      page_view: '打开页面',
      engagement: '有效使用计时',
      detail_open: '查看详情',
      filter_apply: '已应用筛选条件',
      register_view: '浏览注册页',
      register_submit: '提交注册',
      register_success: '建号成功',
      watchlist_add_success: '已加入自选',
      import_result: '净值导入结果',
      telemetry_init: '统计初始化',
      feature_action: '功能操作',
      feature_result: '业务结果确认',
    },
    devices: { desktop: '电脑端', mobile: '手机端', tablet: '平板端', unknown: '未知设备' },
    layers: { app: '应用服务层', nginx: '网关层' },
    coverage: {
      complete: '数据完整',
      partial: '部分缺失',
      no_sample: '暂无样本',
      no_data: '暂无数据',
      not_collected: '尚未采集',
      observing: '观察中',
      insufficient: '记录不足',
      query_failed: '查询失败',
      sampled: '抽样数据',
      unknown: '未知',
    },
    segments: {
      new_registered: '新注册（7日内）',
      high_freq: '高频活跃（近7天5–7天）',
      steady: '稳定活跃（近7天2–4天）',
      occasional: '偶尔活跃（近7天1天）',
      gradually_silent: '逐渐沉默',
      registered_unused: '注册后未使用',
      long_inactive: '长期未活跃',
      record_insufficient: '记录不足',
    },
    membership: {
      all: '全部注册用户',
      member: '社群会员',
      non_member: '非会员',
      ordinary: '普通注册用户',
      unknown: '身份未知',
    },
    learner: {
      all: '不限学员',
      learner: '课程学员',
      non_learner: '非学员',
      unknown: '学员身份未知',
    },
    entries: {
      direct: '直接打开',
      boot: '启动加载',
      active: '连续使用',
      switch: '页面切换',
      submit: '表单提交',
      list: '列表进入',
      analysis: '分析入口',
      report: '报告入口',
      share: '分享直达',
      history: '历史筛选',
      article: '文章阅读',
      'motive-detail': '动机详情',
      card: '卡片点击',
      search: '搜索直达',
      nav: '顶部导航',
      subnav: '二级页签',
      bell: '消息铃铛',
      selection: '股票筛选入口',
      link: '站内跳转',
    },
    failureCategories: {
      validation_error: '格式或参数不符合要求',
      permission_denied: '当前账号无权执行该操作',
      conflict: '记录版本冲突，需刷新重试',
      not_found: '目标记录不存在或已下架',
      rate_limited: '访问过于频繁，已触发限流',
      timeout: '处理超时，请稍后重试',
      upstream_unavailable: '外部服务暂不可用',
      data_incomplete: '基础行情或数据尚未就绪',
      unknown_failure: '这次操作未完成，原因待核对',
    },
    statuses: {
      ok: '正常', success: '成功', completed: '已完成', running: '运行中', pending: '等待中',
      waiting_quota: '等待额度', waiting_external: '等待外部服务', failed: '失败', error: '异常',
      warning: '警告', succeeded: '成功', degraded: '部分成功', blocked: '已阻断', skipped: '已跳过',
      sending: '发送中', sent: '已发送', send_failed: '发送失败', loading: '加载中', published: '已发布',
      rejected: '已拒绝', open: '已熔断', half_open: '恢复探测中', closed: '正常', stale: '已过期',
      not_seen: '未发现', not_configured: '未配置', disabled: '未启用', resolved: '已解决',
      acknowledged: '已确认', suppressed: '已抑制', delivered: '服务已交付', failure: '未完成',
    },
    qualityStatuses: { open: '待处理', resolved: '已解决', acknowledged: '已确认', suppressed: '已抑制' },
    severities: { critical: '严重', high: '高', medium: '中', low: '低', info: '提示', warning: '警告' },
    errors: {
      QUOTA_EXHAUSTED: '额度已用尽', RATE_LIMIT: '访问频率过高', CIRCUIT_OPEN: '熔断拦截',
      AUTH_ERROR: '认证失败', PERMISSION_DENIED: '权限不足', NETWORK_ERROR: '网络错误',
      TIMEOUT: '请求超时', BUDGET_WAIT: '预算等待',
    },
    datasets: {
      account_cash_income: '账户现金收益（分红与逆回购）',
      account_daily_prices: '账户每日持仓价格',
      account_positions: '账户持仓数据',
      arbitrage_cases: '套利机会案例',
      arbitrage_documents: '套利公告原文',
      bond_analysis_inputs: '可转债分析基础资料',
      bond_analysis_snapshot: '可转债深度分析快照',
      bond_announcement_documents: '可转债公告原文',
      bond_announcement_facts: '可转债公告关键条款',
      bond_daily: '可转债日行情',
      bond_issuance_events: '可转债发行上市事件',
      bond_listing_liquidity: '可转债上市流通信息',
      bond_master: '可转债基础档案',
      bond_motive_inputs: '可转债下修动机资料',
      bond_motive_scores: '可转债下修动机评分',
      bond_redemption_events: '可转债强赎事件',
      bond_revision_motive: '可转债下修动机',
      bond_redemption: '可转债强赎进度',
      bond_safety_snapshot: '可转债安全性快照',
      bond_valuation: '可转债估值数据',
      financial_disclosure_schedule: '财报预约披露日历',
      hk_fx_rate: '港币兑人民币汇率',
      hk_ipo_facts: '港股打新基础事实',
      hk_ipo_grey_market_signals: '港股打新暗盘信号',
      hk_ipo_listing_status_notice: '港股新股上市状态公告',
      hk_ipo_subscription_signals: '港股打新申购信号',
      hk_trade_calendar: '港交所交易日历',
      hk_trade_rules: '港股每手交易规则',
      index_daily: '主要指数日行情',
      ipo_calendar: 'A股打新日历',
      ipo_history: 'A股新股发行历史',
      market_volatility: '市场周期与波动指标',
      nav_snapshot: '账户净值汇总快照',
      nav_snapshot_account: '单账户净值快照',
      pb_projection: '市净率月度预测汇总',
      hk_pb_projection: '港股市净率月度汇总',
      position_close_bars_cn: 'A股持仓收盘行情',
      position_close_bars_hk: '港股持仓收盘行情',
      repo_daily_rates: '国债逆回购日利率',
      site_events: '网站访问事件',
      site_runtime_minute: '网站运行分钟统计',
      stock_adj_factor: '股票复权因子',
      stock_analysis_snapshot: '个股分析结果',
      stock_cash_dividend_facts: '股票现金分红记录',
      stock_daily: 'A股日行情',
      stock_financial_reports: '股票财务报表',
      stock_master: '股票基础档案',
      stock_selection_daily_cn: 'A股每日选股结果',
      stock_selection_daily_hk: '港股每日选股结果',
      stock_selection_inputs_cn: 'A股选股基础数据',
      stock_selection_inputs_hk: '港股选股基础数据',
      stock_selection_shadow_cn: 'A股选股对照分析结果',
      stock_selection_shadow_hk: '港股选股对照分析结果',
      stock_selection_snapshot_cn: 'A股选股归档结果',
      stock_selection_snapshot_hk: '港股选股归档结果',
      stock_selection_weekly_cn: 'A股每周选股结果',
      stock_selection_weekly_hk: '港股每周选股结果',
      stock_suspend_calendar: 'A股停复牌日历',
      stock_swap_settlements: '换股吸收合并结算',
      stock_valuation: 'A股估值指标',
      trade_calendar: 'A股交易日历',
      daily_basic: '股票每日指标',
      hk_stock_daily: '港股日行情',
      hk_stock_valuation: '港股估值指标',
      hk_financial_statements: '港股财务报表',
      hk_ipo: '港股新股数据',
      financial: '财务数据',
      financial_statements: '财务报表',
      company_events: '公司事件',
      cb_basic: '可转债基础资料',
      cb_daily: '可转债日行情',
      conversion_price_announcements: '转股价公告',
      arbitrage: '套利数据',
      positions: '持仓数据',
    },
    scopes: {
      global: '全局', CN: 'A股', HK: '港股', US: '美股', A: 'A股', H: '港股',
      site_analytics: '网站统计', convertible_bond_valuation: '可转债估值', stock_analysis: '股票分析',
      bond_daily: '可转债行情', stock_daily: '股票行情', selection: '股票筛选',
    },
    sources: {
      tushare: '外部主行情源', tushare_backup: '外部备用行情源', tencent: '实时行情源', cninfo: '巨潮公告源',
      hkex: '港交所披露易', lixinger: '理杏仁估值源', lixinger_official: '理杏仁官方源',
      szse: '深交所', sse: '上交所', 'exchange-rate': '汇率接口', 'stock-analysis': '股票分析数据',
    },
    apis: {
      '*': '全部接口', daily_basic: '股票每日指标接口', pro_bar: '历史行情接口', rt_min: '实时行情接口',
      trade_cal: '交易日历接口', hk_basic: '港股基础资料接口', hk_daily: '港股日行情接口',
      cb_daily: '可转债行情接口', cb_basic: '可转债主档接口', new_share: '新股发行接口',
      us_tycr: '美债收益率接口', exchange_announcements: '交易所公告接口',
    },
    credentials: { primary: '主密钥', backup: '备用密钥', anonymous: '公共通道', legacy: '旧版凭据' },
    windows: { minute: '分钟', day: '日' },
    routes: { '__event_loop__': '主程序响应流畅度', '__static__': '静态资源' },
    actorClasses: {
      external: '普通外部用户',
      internal_staff: '内部后台员工',
      internal_list: '内部测试名单',
      unknown: '归属待核实',
    },
  });

  function resolvePageKey(rawKey, options) {
    var key = String(rawKey == null ? '' : rawKey).trim();
    if (!key) return { ok: false, pageKey: '', aliasUsed: false, error: '缺少页面标识' };
    if (Object.prototype.hasOwnProperty.call(PAGES, key)) {
      return { ok: true, pageKey: key, page: PAGES[key], featureKey: PAGES[key].featureKey, aliasUsed: false };
    }
    if (Object.prototype.hasOwnProperty.call(PAGE_ALIASES, key)) {
      var alias = PAGE_ALIASES[key];
      var clientVer = Number(options && options.clientVersion || 2);
      if (Number.isFinite(clientVer) && clientVer >= alias.minVersion && clientVer <= alias.maxVersion) {
        var target = PAGES[alias.canonical];
        if (target) {
          return { ok: true, pageKey: target.key, page: target, featureKey: target.featureKey, aliasUsed: true, rawKey: key };
        }
      }
      return { ok: false, pageKey: '', aliasUsed: true, error: '页面别名不在支持版本范围内' };
    }
    return { ok: false, pageKey: '', aliasUsed: false, error: '页面标识不允许' };
  }

  function resolveFeatureForPage(pageKey, explicitFeatureKey) {
    if (explicitFeatureKey && Object.prototype.hasOwnProperty.call(FEATURES, explicitFeatureKey)) {
      return explicitFeatureKey;
    }
    var resolved = resolvePageKey(pageKey);
    if (resolved.ok) return resolved.featureKey;
    return '';
  }

  function resolveAction(actionKey) {
    var key = String(actionKey == null ? '' : actionKey).trim();
    if (!key) return null;
    return Object.prototype.hasOwnProperty.call(ACTIONS, key) ? ACTIONS[key] : null;
  }

  function isEffectiveActiveEvent(eventName, actionKey, resultStatus) {
    if (eventName === 'detail_open' || eventName === 'filter_apply' || eventName === 'register_submit' || eventName === 'watchlist_add_success') {
      return true;
    }
    if (eventName === 'import_result') return true;
    if (eventName === 'feature_action') {
      var act = resolveAction(actionKey);
      return Boolean(act && act.isEffectiveActive);
    }
    if (eventName === 'feature_result') {
      var resAct = resolveAction(actionKey);
      if (!resAct) return false;
      if (resultStatus === 'delivered') return false;
      return Boolean(resAct.isEffectiveActive);
    }
    return false;
  }

  function isKeySuccessEvent(eventName, actionKey, resultStatus, properties) {
    if (eventName === 'register_success') return true;
    if (eventName === 'watchlist_add_success') return true;
    if (eventName === 'import_result') {
      return properties && properties.result === 'success';
    }
    if (eventName === 'feature_result') {
      var act = resolveAction(actionKey);
      return Boolean(act && act.isKeySuccess && resultStatus === 'success');
    }
    return false;
  }

  function formatLabel(category, value, fallback) {
    var text = String(value == null ? '' : value).trim();
    if (!text) return fallback || '--';
    if (category === 'pages') {
      var p = resolvePageKey(text);
      if (p.ok && p.page) return p.page.label;
    }
    if (category === 'features') {
      if (text === WHO_SITE_FEATURE_KEY) return '全站汇总';
      if (Object.prototype.hasOwnProperty.call(FEATURES, text)) return FEATURES[text].label;
    }
    if (category === 'actions') {
      if (Object.prototype.hasOwnProperty.call(ACTIONS, text)) return ACTIONS[text].label;
    }
    var map = LABELS[category] || {};
    if (Object.prototype.hasOwnProperty.call(map, text)) return map[text];
    var upper = text.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(map, upper)) return map[upper];
    if (/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(text)) return fallback || '其他项';
    return text;
  }

  function validateCatalogConsistency() {
    var errors = [];
    Object.keys(PAGES).forEach(function (k) {
      var page = PAGES[k];
      if (!page.label || !page.featureKey) errors.push('页面缺少标签或所属功能: ' + k);
      if (!Object.prototype.hasOwnProperty.call(FEATURES, page.featureKey)) {
        errors.push('页面归属未知功能: ' + k + ' -> ' + page.featureKey);
      }
    });
    Object.keys(ACTIONS).forEach(function (k) {
      var act = ACTIONS[k];
      if (!act.label || !act.featureKey) errors.push('动作缺少标签或所属功能: ' + k);
      if (!Object.prototype.hasOwnProperty.call(FEATURES, act.featureKey)) {
        errors.push('动作归属未知功能: ' + k + ' -> ' + act.featureKey);
      }
    });
    Object.keys(PAGE_ALIASES).forEach(function (alias) {
      var target = PAGE_ALIASES[alias] && PAGE_ALIASES[alias].canonical;
      if (!Object.prototype.hasOwnProperty.call(PAGES, target)) {
        errors.push('页面别名指向未知页面: ' + alias + ' -> ' + target);
      }
    });
    Object.keys(FUNNELS).forEach(function (fk) {
      var funnel = FUNNELS[fk];
      if (!funnel.label || !Array.isArray(funnel.steps) || funnel.steps.length < 2) {
        errors.push('漏斗定义不完整: ' + fk);
      }
    });
    return { ok: errors.length === 0, errors: errors };
  }

  // 2026-12-28 Item 12：前后端共用的分档性能遥测白名单（仅允许登记流程、阶段与分档，禁止原始毫秒/PII/账户与标的）
  var PERF_TIMING = Object.freeze({
    flows: Object.freeze([
      'feedback_submit',
      'holdings_refresh',
      'holdings_enter',
      'nav_save',
      'bond_list_load',
      'indices_overview_load',
      'stock_selection_screen',
      'deeplink_open',
    ]),
    stages: Object.freeze([
      'click_to_request',
      'request_to_response',
      'response_to_render',
      'render_to_confirm',
      'intent_to_trusted',
      'intent_to_fresh',
      'intent_to_confirmed',
    ]),
    buckets: Object.freeze([
      '0_100',
      '100_300',
      '300_1000',
      '1000_3000',
      '3000_10000',
      '10000_plus',
    ]),
    outcomes: Object.freeze([
      'ok',
      'stale',
      'error',
      'timeout',
      'aborted',
      'rejected',
    ]),
    flowLabels: Object.freeze({
      feedback_submit: '提交意见反馈',
      holdings_refresh: '持仓行情刷新',
      holdings_enter: '进入持仓首屏',
      nav_save: '净值保存确认',
      bond_list_load: '可转债列表加载',
      indices_overview_load: '常见指数加载',
      stock_selection_screen: '股票筛选查询',
      deeplink_open: '深链直达首屏',
    }),
    stageLabels: Object.freeze({
      click_to_request: '点击到发请求',
      request_to_response: '请求到响应',
      response_to_render: '响应到渲染',
      render_to_confirm: '渲染到确认',
      intent_to_trusted: '意图到首份可信结果',
      intent_to_fresh: '意图到本轮新估值',
      intent_to_confirmed: '意图到净值提交确认',
    }),
  });

  return {
    CATALOG_VERSION: CATALOG_VERSION,
    WHO_SITE_FEATURE_KEY: WHO_SITE_FEATURE_KEY,
    FEATURES: FEATURES,
    PAGES: PAGES,
    PAGE_ALIASES: PAGE_ALIASES,
    EVENTS: EVENTS,
    ACTIONS: ACTIONS,
    FUNNELS: FUNNELS,
    LABELS: LABELS,
    PERF_TIMING: PERF_TIMING,
    resolvePageKey: resolvePageKey,
    resolveFeatureForPage: resolveFeatureForPage,
    resolveAction: resolveAction,
    isEffectiveActiveEvent: isEffectiveActiveEvent,
    isKeySuccessEvent: isKeySuccessEvent,
    formatLabel: formatLabel,
    validateCatalogConsistency: validateCatalogConsistency,
  };
});

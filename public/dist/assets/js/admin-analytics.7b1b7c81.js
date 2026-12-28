// 数据分析与系统健康前端视图（View／Presenter 分离）：
// - 所有取数与状态管理归 presenters/admin-analytics-presenter.js；
// - 本文件仅做 DOM 渲染与用户操作转发，口径与权限边界以服务端为准。
var analyticsPollTimer = 0;

var ANALYTICS_EVENT_LABELS = {
  page_view: '打开页面', engagement: '有效使用计时', detail_open: '查看详情', filter_apply: '应用筛选',
  register_view: '浏览注册页', register_submit: '提交注册', register_success: '建号成功',
  watchlist_add_success: '加入自选成功', import_result: '净值导入结果', telemetry_init: '统计初始化',
  feature_action: '功能操作', feature_result: '业务结果确认'
};
var ANALYTICS_PAGE_LABELS = {
  home: '首页', login: '登录页', register: '注册页', profile: '个人中心', changelog: '版本更新',
  'membership.join': '社群会员登记', join: '加入社群', notifications: '消息通知', 'notifications.inbox': '消息通知',
  'feedback.list': '意见反馈', 'feedback.detail': '反馈详情',
  'holdings.dashboard': '持仓概览', 'holdings.positions': '持仓明细', 'holdings.trades': '交易记录', 'holdings.nav': '净值管理',
  'position.compare': '仓位对比', 'holdings.comparison': '仓位对比', 'holdings.review': '持仓分析服务',
  'ipo.calendar': '打新日历', 'ipo.report': '打新报告', 'bond.safety': '可转债安全性', 'bond.cycle': '可转债周期',
  'bond.valuation': '可转债估值', 'bond.list': '上市可转债列表', 'bond.redemption': '强赎管理', 'bond.revision': '下修监控',
  'bond.analysis': '可转债分析', 'stock.analysis': '个股深度分析', 'stock.selection': '股票筛选',
  'market.volatility': '股市周期', 'knowledge.list': '投资笔记', 'knowledge.detail': '笔记详情',
  'knowledge.share': '公开笔记分享', 'arbitrage.list': '套利机会列表', 'arbitrage.detail': '套利事件详情',
  'courses.list': '在线课程', 'courses.lesson': '课时学习', 'courses.homework': '课后作业',
  classroom: '模拟沙盘', 'classroom.play': '模拟沙盘'
};
var ANALYTICS_MODULE_LABELS = {
  telemetry: '统计系统', auth: '账号', holdings: '持仓管理', ipo: '新股打新', bond: '可转债', stock: '个股分析',
  stock_selection: '股票筛选', convertible_bond: '可转债', market_cycle: '市场周期', knowledge: '投资笔记',
  arbitrage: '套利监控', market: '市场', profile: '个人中心', feedback: '意见反馈', notifications: '消息通知',
  courses: '在线课程', classroom: '模拟沙盘', membership: '社群会员', membership_review: '持仓分析', home: '首页'
};
var ANALYTICS_ENTRY_LABELS = {
  direct: '直接打开', boot: '启动加载', active: '持续使用', switch: '页面切换', submit: '业务提交',
  list: '列表进入', analysis: '分析页', report: '报告页', share: '公开分享', article: '文章页',
  nav: '导航切换', action: '功能操作', detail: '查看详情', blur: '切出页面', hide: '隐藏页面',
  idle: '静置截断', leave: '离开页面', course: '课程目录'
};
var ANALYTICS_DEVICE_LABELS = { desktop: '电脑端', mobile: '手机端', tablet: '平板端', unknown: '未知设备' };
var ANALYTICS_LAYER_LABELS = { app: '应用服务层', nginx: '网关层' };
var ANALYTICS_COVERAGE_LABELS = {
  complete: '数据完整', partial: '部分缺失', no_sample: '暂无样本', no_data: '暂无数据',
  not_collected: '尚未采集', observing: '观察中', insufficient: '记录不足',
  query_failed: '查询失败', sampled: '抽样数据', purged: '明细已清理', gap: '存在缺口', unknown: '未知'
};
var ANALYTICS_STATUS_LABELS = {
  ok: '正常', success: '成功', completed: '已完成', running: '运行中', pending: '等待中',
  waiting_quota: '等待额度', waiting_external: '等待外部服务', failed: '失败', error: '异常',
  warning: '警告', succeeded: '成功', degraded: '部分成功', blocked: '已阻断', skipped: '已跳过',
  sending: '发送中', sent: '已发送', send_failed: '发送失败', loading: '加载中', published: '已发布',
  rejected: '已拒绝', open: '已熔断', half_open: '恢复探测中', closed: '正常', stale: '已过期',
  not_seen: '未发现', not_configured: '未配置', disabled: '未启用', resolved: '已解决', acknowledged: '已确认', suppressed: '已抑制'
};
var ANALYTICS_QUALITY_STATUS_LABELS = { open: '待处理', resolved: '已解决', acknowledged: '已确认', suppressed: '已抑制' };
var ANALYTICS_SEVERITY_LABELS = { critical: '严重', high: '高', medium: '中', low: '低', info: '提示', warning: '警告' };
var ANALYTICS_ERROR_LABELS = {
  QUOTA_EXHAUSTED: '额度已用尽', RATE_LIMIT: '访问频率过高', CIRCUIT_OPEN: '熔断拦截',
  AUTH_ERROR: '认证失败', PERMISSION_DENIED: '权限不足', NETWORK_ERROR: '网络错误',
  TIMEOUT: '请求超时', BUDGET_WAIT: '预算等待'
};
var ANALYTICS_DATASET_LABELS = {
  account_cash_income: '账户分红与现金收益',
  account_daily_prices: '账户持仓每日行情',
  account_snapshot: '账户持仓估值快照',
  arbitrage: '套利数据',
  arbitrage_cases: '套利机会案件',
  bond_analysis_inputs: '可转债分析输入资料',
  bond_analysis_snapshot: '可转债分析快照',
  bond_announcement_facts: '可转债公告事实',
  bond_daily: '可转债日行情',
  bond_issuance_events: '可转债发行与上市事件',
  bond_listing_liquidity: '可转债上市流动性',
  bond_master: '可转债主档',
  bond_motive_inputs: '可转债下修动机输入',
  bond_motive_scores: '可转债下修动机评分',
  bond_redemption: '可转债强赎进度',
  bond_redemption_events: '可转债强赎事件',
  bond_revision_motive: '可转债下修动机',
  bond_safety_snapshot: '可转债安全性快照',
  bond_valuation: '可转债估值',
  cb_basic: '可转债基础资料',
  cb_daily: '可转债日行情',
  company_events: '公司事件',
  conversion_price_announcements: '转股价公告',
  daily_basic: '股票每日指标',
  financial: '财务数据',
  financial_statements: '财务报表',
  hk_financial_statements: '港股财务报表',
  hk_fx_rate: '港币兑人民币汇率',
  hk_ipo: '港股新股数据',
  hk_ipo_facts: '港股打新基础事实',
  hk_ipo_subscription_signals: '港股打新申购信号',
  hk_pb_projection: '港股市净率月度汇总',
  hk_stock_daily: '港股日行情',
  hk_stock_valuation: '港股估值指标',
  hk_trade_calendar: '港交所交易日历',
  hk_trade_rules: '港股每手交易规则',
  index_daily: '市场指数行情',
  ipo_calendar: '打新日历',
  ipo_history: '新股发行历史',
  market_volatility: '股市周期指标',
  nav_snapshot: '账户净值汇总快照',
  nav_snapshot_account: '单账户净值快照',
  pb_projection: '市净率月度汇总',
  position_close_bars_cn: 'A股持仓收盘行情',
  position_close_bars_hk: '港股持仓收盘行情',
  positions: '持仓数据',
  repo_daily_rates: '国债逆回购日利率',
  stock_adj_factor: '股票复权因子',
  stock_analysis_snapshot: '个股深度分析快照',
  stock_basic: '上市公司基础信息',
  stock_cash_dividend_facts: '股票现金分红事实',
  stock_daily: 'A股日行情',
  stock_financial_reports: 'A股财务报表',
  stock_selection_daily_cn: 'A股日度选股',
  stock_selection_daily_hk: '港股日度选股',
  stock_selection_inputs_cn: 'A股选股输入数据',
  stock_selection_snapshot_hk: '港股选股快照',
  stock_selection_weekly_cn: 'A股周度选股',
  stock_selection_weekly_hk: '港股周度选股',
  stock_suspend_calendar: 'A股停复牌日历',
  stock_swap_settlements: '吸收合并换股结算',
  stock_valuation: 'A股估值指标',
  trade_calendar: '交易所交易日历',
};
if (typeof window !== 'undefined' && window.SiteAnalyticsCatalog && window.SiteAnalyticsCatalog.LABELS && window.SiteAnalyticsCatalog.LABELS.datasets) {
  Object.assign(ANALYTICS_DATASET_LABELS, window.SiteAnalyticsCatalog.LABELS.datasets);
}
var ANALYTICS_SCOPE_LABELS = {
  global: '全市场/全站', GLOBAL: '全市场/全站',
  CN: 'A股', HK: '港股', US: '美股', A: 'A股', H: '港股',
  site_analytics: '网站统计', convertible_bond_valuation: '可转债估值', stock_analysis: '股票分析',
  bond_daily: '可转债行情', stock_daily: '股票行情', selection: '股票筛选',
  arbitrage_hkex: '港交所套利公告', arbitrage_sse: '上交所套利公告', arbitrage_szse: '深交所套利公告',
  convertible_bond_announcement_history: '可转债公告历史', convertible_bond_universe: '可转债主档与日线',
};
var ANALYTICS_SOURCE_LABELS = {
  tushare: '外部主行情源', tushare_backup: '外部备用行情源', tencent: '实时行情源', cninfo: '巨潮公告源',
  hkex: '港交所披露易', lixinger: '理杏仁估值源', lixinger_official: '理杏仁官方源',
  szse: '深交所', sse: '上交所', bse: '北交所', chinabond: '中债估值源', hsi_official: '恒生指数官网',
  eastmoney: '东方财富行情源', sina: '新浪行情源', calculated: '站内计算派生',
  'exchange-rate': '汇率接口', 'stock-analysis': '股票分析数据'
};
var ANALYTICS_API_LABELS = {
  '*': '全部接口', daily_basic: '股票每日指标接口', pro_bar: '历史行情接口', rt_min: '实时行情接口',
  trade_cal: '交易日历接口', hk_basic: '港股基础资料接口', hk_daily: '港股日行情接口',
  cb_daily: '可转债行情接口', cb_basic: '可转债主档接口', new_share: '新股发行接口',
  us_tycr: '美债收益率接口', exchange_announcements: '交易所公告接口'
};
var ANALYTICS_LIXINGER_ENDPOINT_LABELS = {
  'cn.company.candlestick': 'A股公司K线（股价）',
  'hk.company.candlestick': '港股公司K线（股价）',
  'cn.company.fundamental.non_financial': 'A股非金融公司财务指标',
  'cn.company.fs.non_financial': 'A股非金融公司三大报表',
  'cn.company.dividend': 'A股公司分红',
  'macro.money-supply': '宏观货币供应'
};
var ANALYTICS_SOURCE_PREFIX_LABELS = {
  lixinger_official: '理杏仁官方源',
  lixinger: '理杏仁估值源',
  tushare: '外部主行情源',
  tushare_backup: '外部备用行情源'
};

function analyticsLixingerEndpointLabel(endpoint) {
  var key = String(endpoint || '').trim();
  if (!key) return '';
  if (Object.prototype.hasOwnProperty.call(ANALYTICS_LIXINGER_ENDPOINT_LABELS, key)) return ANALYTICS_LIXINGER_ENDPOINT_LABELS[key];
  if (/\.candlestick$/i.test(key)) return '公司K线（股价）行情';
  if (/\.dividend$/i.test(key)) return '公司分红数据';
  if (/\.fs\./i.test(key)) return '公司财务报表';
  if (/\.fundamental\./i.test(key)) return '公司财务指标';
  if (/^macro\./i.test(key)) return '宏观经济数据';
  return '理杏仁官方接口';
}

// 接口保护的来源与接口：来源可能带「lixinger_official:具体接口」后缀，
// 拆成中文来源 + 具体接口，不再统一落成「其他来源 / 全部接口」。
function analyticsCircuitSourceAndApi(row) {
  var rawSource = String(row && row.source || '').trim();
  if (!rawSource) return ['--', '--'];
  if (rawSource.indexOf('lixinger_official:') === 0) {
    var endpoint = rawSource.slice('lixinger_official:'.length);
    return ['理杏仁官方源', analyticsLixingerEndpointLabel(endpoint)];
  }
  var colon = rawSource.indexOf(':');
  if (colon > 0) {
    var prefix = rawSource.slice(0, colon);
    var rest = rawSource.slice(colon + 1);
    if (ANALYTICS_SOURCE_PREFIX_LABELS[prefix]) {
      return [ANALYTICS_SOURCE_PREFIX_LABELS[prefix], rest ? analyticsLixingerEndpointLabel(rest) : '全部接口'];
    }
  }
  var sourceText = analyticsLabel(ANALYTICS_SOURCE_LABELS, rawSource,
    rawSource && /^(test|debug)_guard_/.test(rawSource) ? '测试记录' : '其他来源');
  var apiRaw = String(row && row.api_name || '').trim();
  var apiText = (apiRaw && apiRaw !== '*')
    ? analyticsLabel(ANALYTICS_API_LABELS, apiRaw, '其他接口')
    : '全部接口';
  return [sourceText, apiText];
}

var ANALYTICS_CREDENTIAL_LABELS = { primary: '主密钥', backup: '备用密钥', anonymous: '公共通道', legacy: '旧版凭据' };
var ANALYTICS_WINDOW_LABELS = { minute: '分钟', day: '日' };
var ANALYTICS_ROUTE_LABELS = {
  '__event_loop__': '主程序响应流畅度',
  '__static__': '静态资源',
  '__not_found__': '未匹配页面（404 探测）',
  '/': '主站首页',
  '/login.html': '登录与注册页',
  '/join.html': '邀请注册页',
  '/share-knowledge.html': '投资笔记公开分享页',
  '/ipo-report.html': '打新日报详情页',
  '/bond-revision-motive.html': '可转债下修动机研究页',
  '/changelog.json': '站点更新日志',
  '/robots.txt': '爬虫访问规则文件',
  '/auth.html': '旧版认证页（历史访问）',
};

var ANALYTICS_ENDPOINT_LABELS = {
  '/market-state': '交易时段状态接口',
  '/unread-count': '消息与套利未读数接口',
  '/hkrate': '港币汇率接口',
  '/quotes': '持仓实时行情接口',
  '/me': '当前登录用户信息接口',
  '/config': '站点公共配置接口',
  '/accounts': '投资账户列表接口',
  '/events': '事件埋点上报接口',
  '/position-comparisons/visibility': '持仓对比可见性接口',
  '/bonds': '可转债列表与行情接口',
  '/calendar': '打新日历接口',
  '/history': '打新历史记录接口',
  '/report': '打新日报接口',
  '/overview': '概览数据接口',
  '/requests': '用户反馈请求列表接口',
  '/home-cycle': '首页市场周期概览接口',
  '/indices/overview': '常见指数行情概览接口',
  '/indices/history': '常见指数历史走势接口',
  '/latest': '最新投资笔记接口',
  '/articles': '投资笔记文章列表接口',
  '/categories': '投资笔记分类接口',
  '/homeworks': '在线课程作业接口',
  '/todo-count': '反馈待办数量接口',
  '/audit': '后台审计日志接口',
  '/jobs/overview': '后台任务总览接口',
  '/jobs/slots': '后台任务计划槽位接口',
  '/membership/batches': '会员批次管理接口',
  '/analytics/overview': '后台运营分析 · 全站概览',
  '/analytics/traffic': '后台运营分析 · 流量统计',
  '/analytics/behavior': '后台运营分析 · 行为轨迹',
  '/analytics/features': '后台运营分析 · 功能使用',
  '/analytics/retention': '后台运营分析 · 留存分析',
  '/analytics/funnels': '后台运营分析 · 转化漏斗',
  '/analytics/activity': '后台运营分析 · 活跃度明细',
  '/analytics/runtime': '系统健康 · 运行状态指标',
  '/analytics/people/query': '后台运营分析 · 用户检索',
  '/analytics/people/journey': '后台运营分析 · 用户旅程',
  '/telemetry/events': '页面行为埋点上报接口',
  '/bond-analysis/bonds': '可转债安全与行情列表接口',
  '/bond-analysis/list/securities': '持仓与自选证券下拉接口',
  '/bond-analysis/search/securities': '证券名称代码联想接口',
  '/ipo/calendar': '打新日历接口',
  '/ipo/history': '打新历史记录接口',
  '/ipo/report': '打新日报接口',
  '/knowledge/articles': '投资笔记文章列表接口',
  '/knowledge/categories': '投资笔记分类接口',
  '/stock-selection/screen': '投资策略选股接口',
  '/market-volatility/indices/overview': '常见指数行情概览接口',
  '/market-volatility/indices/history': '常见指数历史走势接口',
};

function analyticsCatalog() {
  return (typeof window !== 'undefined' && window.SiteAnalyticsCatalog) ? window.SiteAnalyticsCatalog : null;
}

function analyticsLabel(map, value, fallback) {
  var text = String(value == null ? '' : value).trim();
  if (!text) return fallback || '--';
  if (Object.prototype.hasOwnProperty.call(map, text)) return map[text];
  var upper = text.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(map, upper)) return map[upper];
  if (/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(text)) return fallback || '其他项';
  return text;
}

function analyticsCatalogLabel(category, value, fallbackMap, fallback) {
  var cat = analyticsCatalog();
  if (cat && typeof cat.formatLabel === 'function') {
    var mapped = cat.formatLabel(category, value, '');
    if (mapped && mapped !== '其他项' && mapped !== '--') return mapped;
  }
  return analyticsLabel(fallbackMap || {}, value, fallback || '其他项');
}

function analyticsDecodeText(value) {
  var text = String(value == null ? '' : value).trim();
  if (!text) return '';
  if (text.indexOf('%') >= 0) {
    try { return decodeURIComponent(text); } catch (_) {}
  }
  return text;
}

function analyticsScopeLabel(value) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return '--';
  if (Object.prototype.hasOwnProperty.call(ANALYTICS_SCOPE_LABELS, raw)) return ANALYTICS_SCOPE_LABELS[raw];
  var upper = raw.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(ANALYTICS_SCOPE_LABELS, upper)) return ANALYTICS_SCOPE_LABELS[upper];
  if (raw.indexOf('account:') === 0) {
    var rest = raw.slice('account:'.length);
    var colonIdx = rest.indexOf(':');
    if (colonIdx > 0) {
      var owner = analyticsDecodeText(rest.slice(0, colonIdx));
      var accountName = analyticsDecodeText(rest.slice(colonIdx + 1));
      if (accountName) return '账户：' + accountName + (owner ? '（' + owner + '）' : '');
    }
    if (/^[0-9a-f]{16,}$/i.test(rest)) return '单账户（编号 ' + rest.slice(0, 8) + '）';
    return '账户：' + analyticsDecodeText(rest);
  }
  if (raw.indexOf('source:') === 0) {
    var src = raw.slice('source:'.length);
    return '数据源：' + analyticsLabel(ANALYTICS_SOURCE_LABELS, src, src);
  }
  if (raw.indexOf('cash_dividend:') === 0) return '标的分红（' + raw.slice('cash_dividend:'.length) + '）';
  if (/^(?:stock|bond|instrument):/i.test(raw)) return '单只标的（' + analyticsDecodeText(raw.split(':').slice(1).join(':')) + '）';
  return analyticsDecodeText(raw);
}

function analyticsRangeLabel(value) {
  return analyticsLabel({ today: '今天', yesterday: '昨天', '7d': '近7天', '30d': '近30天', '90d': '近90天', custom: '自定义区间' }, value, '当前范围');
}

// 路由列只展示中文业务含义，不把 /api/... 原始路径暴露给页面（线上反馈 #293）。
function analyticsRouteLabel(value) {
  var route = String(value == null ? '' : value).trim();
  if (!route) return '--';
  if (Object.prototype.hasOwnProperty.call(ANALYTICS_ROUTE_LABELS, route)) return ANALYTICS_ROUTE_LABELS[route];
  if (/^\/s\/security\//.test(route)) return '证券分析公开分享页';
  var stripped = route.indexOf('/api/admin/') === 0 ? route.slice('/api/admin'.length)
    : (route.indexOf('/api/') === 0 ? route.slice('/api'.length) : route);
  if (Object.prototype.hasOwnProperty.call(ANALYTICS_ENDPOINT_LABELS, stripped)) {
    return ANALYTICS_ENDPOINT_LABELS[stripped];
  }
  if (/^\/notifications\/unread-count$/.test(stripped)) return '消息未读数接口';
  if (/^\/notifications\/[^/]+\/read$/.test(stripped)) return '消息标记已读接口';
  if (/^\/arbitrage\/unread-count$/.test(stripped)) return '套利机会未读数接口';
  if (/^\/feedback\/attachments\/[^/]+/.test(stripped)) return '反馈截图读取接口';
  if (/^\/feedback\/[^/]+\/attachments/.test(stripped)) return '反馈截图管理接口';
  if (/^\/feedback\/[^/]+\/verify$/.test(stripped)) return '反馈完成确认接口';
  if (/^\/feedback\/[^/]+\/events$/.test(stripped)) return '反馈处理记录接口';
  if (/^\/feedback\/[^/]+\/comments$/.test(stripped)) return '反馈回复接口';
  if (/^\/feedback\/[^/]+$/.test(stripped)) return '反馈详情接口';
  if (/^\/profile\/display$/.test(stripped)) return '个人显示设置接口';
  if (/^\/research\/entries/.test(stripped)) return '私人研究记录接口';
  if (/^\/courses\/my-homeworks/.test(stripped)) return '我的课程作业接口';
  if (/^\/knowledge\/attachments\/[^/]+/.test(stripped)) return '受控附件读取接口';
  if (/^\/knowledge\/link-targets$/.test(stripped)) return '投资笔记链接目标接口';
  if (/^\/knowledge\/my-readonly-drafts$/.test(stripped)) return '我的只读草稿接口';
  if (/^\/nav\/(?::date|\d{4}-\d{2}-\d{2}|import)/.test(stripped)) return '账户净值记录接口';
  if (/^\/data\//.test(stripped)) return '账户持仓与交易数据接口';
  if (/^\/articles\/[^/]+\/comments/.test(stripped)) return '投资笔记评论接口';
  if (/^\/articles\/[^/]+/.test(stripped)) return '投资笔记文章详情接口';
  if (/^\/attachments\/[^/]+/.test(stripped)) return '受控附件读取接口';
  if (/^\/knowledge\/share\//.test(stripped)) return '投资笔记公开分享数据接口';
  if (/^\/stock-selection\/runs\/[^/]+\/candidates/.test(stripped)) return '选股批次候选列表接口';
  if (/^\/stock-selection\/runs\/[^/]+/.test(stripped)) return '选股批次详情接口';
  if (/^\/stock-selection\/screen\/stocks\//.test(stripped)) return '单只股票选股详情接口';
  if (/^\/(?:stock-analysis|bond-analysis|security-hub)\//.test(stripped) || /^\/(?::code|\d{5}\.HK|\d{6}(?:\.(?:SH|SZ|BJ))?)(?:\/|$)/i.test(stripped)) {
    return '证券分析与财报数据接口';
  }
  if (/^\/analytics\//.test(stripped)) return '后台运营分析接口';
  if (/^\/jobs\//.test(stripped)) return '后台任务调度接口';
  if (/^\/membership\//.test(stripped)) return '会员管理接口';
  if (route.indexOf('/api/admin/') === 0) return '后台管理接口';
  if (route.indexOf('/api/') === 0) return '业务接口';
  if (/\.(?:php|sql|env|zip|tar|gz|bak|yml|yaml|ini|log|msi)$/i.test(route) || /^\/(?:\.env|\.git|wp-|actuator\/|vendor\/|xampp\/)/.test(route)) {
    return '无效扫描探测请求';
  }
  return '其他页面或路径';
}
function analyticsBudgetRisk(value) {
  var percent = Number(value);
  if (!Number.isFinite(percent)) return '未知';
  if (percent >= 100) return '已用尽';
  if (percent >= 90) return '高风险';
  return '接近上限';
}
function analyticsCircuitStatus(row) {
  var recoverAt = row && row.recover_at ? new Date(row.recover_at).getTime() : NaN;
  return Number.isFinite(recoverAt) && recoverAt <= Date.now() ? '待恢复探测' : '已熔断（暂停请求）';
}
function analyticsCircuitRecovery(row) {
  var recoverAt = row && row.recover_at ? new Date(row.recover_at).getTime() : NaN;
  if (Number.isFinite(recoverAt) && recoverAt <= Date.now()) return '已到期，等待探测';
  return analyticsDate(row && row.recover_at);
}
function analyticsEsc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
// 系统健康里的计数跟随个人中心「金额显示设置」（千分位/万分位），不写死分组位数（线上反馈 #295）。
function analyticsNum(value) {
  var n = Number(value);
  if (!Number.isFinite(n)) return '--';
  if (typeof fmtGroupedNumber === 'function') return fmtGroupedNumber(n, 2, { trimZeros: true });
  return String(Math.round(n * 100) / 100);
}
function analyticsDurationText(sec) {
  var n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '--';
  if (n < 60) return Math.round(n) + ' 秒';
  var min = Math.floor(n / 60);
  var rem = Math.round(n % 60);
  return min + ' 分' + (rem ? ' ' + rem + ' 秒' : '');
}
function analyticsDate(value) {
  if (!value) return '--';
  var text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  var date = new Date(value);
  if (!Number.isFinite(date.getTime())) return analyticsEsc(text);
  var parts = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(date);
  var map = {}; parts.forEach(function (part) { map[part.type] = part.value; });
  return map.year + '-' + map.month + '-' + map.day + ' ' + map.hour + ':' + map.minute;
}
function analyticsCoverage(data) {
  var cov = data && data.coverage ? data.coverage : {};
  var status = cov.status || 'unknown';
  var extra = cov.rollupPublishedThrough ? ('（汇总截至 ' + analyticsDate(cov.rollupPublishedThrough) + '）') : '';
  return '<span class="analytics-coverage analytics-coverage-' + analyticsEsc(status) + '">' +
    analyticsEsc(analyticsLabel(ANALYTICS_COVERAGE_LABELS, status, '未知状态')) + analyticsEsc(extra) + '</span>';
}
function analyticsTable(headers, rows, empty) {
  if (!rows || !rows.length) return '<div class="analytics-empty">' + analyticsEsc(empty || '暂无数据') + '</div>';
  return '<div class="analytics-table-wrap"><table class="biz-table analytics-table"><thead><tr>' + headers.map(function (h) { return '<th>' + analyticsEsc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
    rows.map(function (row) { return '<tr>' + row.map(function (cell) { return '<td>' + (cell == null ? '--' : cell) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>';
}
function analyticsBars(rows, labelKey, valueKey) {
  if (!rows || !rows.length) return '<div class="analytics-empty">暂无数据</div>';
  var max = Math.max.apply(null, rows.map(function (r) { return Number(r[valueKey]) || 0; }).concat([1]));
  return '<div class="analytics-bars">' + rows.map(function (r) {
    var value = Number(r[valueKey]) || 0;
    return '<div class="analytics-bar-row"><span>' + analyticsEsc(r[labelKey]) + '</span><div class="analytics-bar-track"><i data-style="width:' + Math.max(2, value / max * 100) + '%"></i></div><b>' + analyticsNum(value) + '</b></div>';
  }).join('') + '</div>';
}
function analyticsSection(title, body, rightHtml) {
  return '<section class="analytics-card">' +
    '<div class="admin-panel-head"><h3>' + title + '</h3>' + (rightHtml ? '<div>' + rightHtml + '</div>' : '') + '</div>' +
    body +
  '</section>';
}

function analyticsFeatureOptionsHtml(selected) {
  var cat = analyticsCatalog();
  var feats = cat && cat.FEATURES ? cat.FEATURES : {};
  var html = '<option value="all"' + (selected === 'all' ? ' selected' : '') + '>全部功能模块</option>';
  Object.keys(feats).forEach(function (fk) {
    html += '<option value="' + analyticsEsc(fk) + '"' + (selected === fk ? ' selected' : '') + '>' + analyticsEsc(feats[fk].label) + '</option>';
  });
  return html;
}

function analyticsSegmentOptionsHtml(selected) {
  var cat = analyticsCatalog();
  var segs = (cat && cat.LABELS && cat.LABELS.segments) ? cat.LABELS.segments : {};
  var html = '<option value="all"' + (selected === 'all' ? ' selected' : '') + '>全部分层</option>';
  Object.keys(segs).forEach(function (sk) {
    html += '<option value="' + analyticsEsc(sk) + '"' + (selected === sk ? ' selected' : '') + '>' + analyticsEsc(segs[sk]) + '</option>';
  });
  return html;
}

function analyticsToolbarHtml() {
  var canJourney = typeof window.analyticsIsOwnerWithJourney === 'function' && window.analyticsIsOwnerWithJourney();
  var canAccess = typeof window.analyticsHasPerm === 'function' && window.analyticsHasPerm('access.manage');
  var canCourse = typeof window.analyticsHasPerm === 'function' && window.analyticsHasPerm('course.admin_all');

  var tabsDef = [
    ['cockpit', '运营驾驶舱'],
    ['users', '注册用户'],
    canJourney ? ['journey', '用户行为轨迹'] : null,
    ['features', '功能使用'],
    ['retention', '用户留存'],
    ['funnels', '用户转化'],
    ['visitors', '访客与来源'],
  ].filter(Boolean);

  var tabHtml = tabsDef.map(function (item) {
    return '<button type="button" class="analytics-tab' + (analyticsState.tab === item[0] ? ' active' : '') + '" data-analytics-tab="' + item[0] + '">' + item[1] + '</button>';
  }).join('');

  var customDatesHidden = analyticsState.range === 'custom' ? '' : ' hidden';
  var backBtn = (analyticsState.drilldownStack && analyticsState.drilldownStack.length)
    ? '<button type="button" class="btn btn-outline btn-sm" id="analytics-back-btn">← 返回上一视图</button>'
    : '';

  return '<div class="analytics-toolbar">' +
    '<div class="analytics-tabs" role="tablist" aria-label="运营分析子视图">' + tabHtml + '</div>' +
    '<div class="analytics-controls">' +
      backBtn +
      '<label><input type="checkbox" id="analytics-internal"' + (analyticsState.internal ? ' checked' : '') + '>包含内部人员测试流量</label>' +
      '<button type="button" class="btn btn-outline btn-sm" id="analytics-reset">重置筛选</button>' +
      '<button type="button" class="btn btn-outline btn-sm" id="analytics-refresh">刷新</button>' +
    '</div>' +
  '</div>' +
  '<div class="analytics-filter-bar">' +
    '<select id="analytics-range" aria-label="时间范围">' +
      '<option value="today"' + (analyticsState.range === 'today' ? ' selected' : '') + '>今天</option>' +
      '<option value="yesterday"' + (analyticsState.range === 'yesterday' ? ' selected' : '') + '>昨天</option>' +
      '<option value="7d"' + (analyticsState.range === '7d' ? ' selected' : '') + '>近7天</option>' +
      '<option value="30d"' + (analyticsState.range === '30d' ? ' selected' : '') + '>近30天</option>' +
      '<option value="90d"' + (analyticsState.range === '90d' ? ' selected' : '') + '>近90天</option>' +
      '<option value="custom"' + (analyticsState.range === 'custom' ? ' selected' : '') + '>自定义区间</option>' +
    '</select>' +
    '<span id="analytics-custom-dates"' + customDatesHidden + '>' +
      '<input type="date" id="analytics-from" value="' + analyticsEsc(analyticsState.from || '') + '" aria-label="开始日期"> 至 ' +
      '<input type="date" id="analytics-to" value="' + analyticsEsc(analyticsState.to || '') + '" aria-label="结束日期">' +
    '</span>' +
    '<select id="analytics-feature" aria-label="按功能筛选">' + analyticsFeatureOptionsHtml(analyticsState.feature) + '</select>' +
    '<select id="analytics-segment" aria-label="按用户分层筛选">' + analyticsSegmentOptionsHtml(analyticsState.segment) + '</select>' +
    (canAccess ? '<select id="analytics-membership" aria-label="按社群身份筛选"><option value="all"' + (analyticsState.membership === 'all' ? ' selected' : '') + '>全部注册用户</option><option value="member"' + (analyticsState.membership === 'member' ? ' selected' : '') + '>社群会员</option><option value="non_member"' + (analyticsState.membership === 'non_member' ? ' selected' : '') + '>普通注册用户</option></select>' : '') +
    (canCourse ? '<select id="analytics-learner" aria-label="按学员身份筛选"><option value="all"' + (analyticsState.learner === 'all' ? ' selected' : '') + '>不限学员</option><option value="learner"' + (analyticsState.learner === 'learner' ? ' selected' : '') + '>课程学员</option><option value="non_learner"' + (analyticsState.learner === 'non_learner' ? ' selected' : '') + '>非学员</option></select>' : '') +
  '</div>';
}

function analyticsBindToolbar(el) {
  var backBtn = document.getElementById('analytics-back-btn');
  if (backBtn) backBtn.onclick = function () { window.adminAnalyticsPopDrilldown(); };
  el.querySelectorAll('[data-analytics-tab]').forEach(function (btn) {
    btn.onclick = function () {
      analyticsState.tab = btn.dataset.analyticsTab;
      analyticsState.activeHighlight = null;
      renderAnalytics();
    };
  });
  var rangeSel = document.getElementById('analytics-range');
  if (rangeSel) rangeSel.onchange = function () {
    analyticsState.range = rangeSel.value;
    var wrap = document.getElementById('analytics-custom-dates');
    if (wrap) wrap.hidden = analyticsState.range !== 'custom';
    if (analyticsState.range !== 'custom' || (analyticsState.from && analyticsState.to)) analyticsLoad();
  };
  ['analytics-from', 'analytics-to'].forEach(function (id) {
    var inp = document.getElementById(id);
    if (inp) inp.onchange = function () {
      analyticsState.from = (document.getElementById('analytics-from') || {}).value || '';
      analyticsState.to = (document.getElementById('analytics-to') || {}).value || '';
      if (analyticsState.range === 'custom' && analyticsState.from && analyticsState.to) analyticsLoad();
    };
  });
  var featSel = document.getElementById('analytics-feature');
  if (featSel) featSel.onchange = function () { analyticsState.feature = featSel.value; analyticsState.peopleOffset = 0; analyticsLoad(); };
  var segSel = document.getElementById('analytics-segment');
  if (segSel) segSel.onchange = function () { analyticsState.segment = segSel.value; analyticsState.peopleOffset = 0; analyticsLoad(); };
  var memSel = document.getElementById('analytics-membership');
  if (memSel) memSel.onchange = function () { analyticsState.membership = memSel.value; analyticsState.peopleOffset = 0; analyticsLoad(); };
  var lrnSel = document.getElementById('analytics-learner');
  if (lrnSel) lrnSel.onchange = function () { analyticsState.learner = lrnSel.value; analyticsState.peopleOffset = 0; analyticsLoad(); };
  var internal = document.getElementById('analytics-internal');
  if (internal) internal.onchange = function () { analyticsState.internal = internal.checked; analyticsState.peopleOffset = 0; analyticsLoad(); };
  var refresh = document.getElementById('analytics-refresh');
  if (refresh) refresh.onclick = function () { analyticsLoad(); };
  var reset = document.getElementById('analytics-reset');
  if (reset) reset.onclick = function () {
    analyticsState.range = '30d'; analyticsState.from = ''; analyticsState.to = '';
    analyticsState.feature = 'all'; analyticsState.segment = 'all';
    analyticsState.membership = 'all'; analyticsState.learner = 'all';
    analyticsState.peopleSearch = ''; analyticsState.peopleOffset = 0;
    analyticsState.internal = false; analyticsState.activeHighlight = null;
    renderAnalytics();
  };
}

function renderAnalytics() {
  var el = document.getElementById('view-analytics');
  if (!el) return;
  analyticsState.viewMode = 'analytics';
  var canJourney = typeof window.analyticsIsOwnerWithJourney === 'function' && window.analyticsIsOwnerWithJourney();
  if (analyticsState.tab === 'journey' && !canJourney) {
    analyticsState.tab = 'cockpit';
  }
  el.innerHTML = analyticsToolbarHtml() + '<div id="analytics-panel"></div>';
  analyticsBindToolbar(el);
  if (!analyticsPollTimer) {
    analyticsPollTimer = setInterval(function () {
      var aEl = document.getElementById('view-analytics');
      var hEl = document.getElementById('view-system-health');
      if (!document.hidden && ((aEl && aEl.classList.contains('active')) || (hEl && hEl.classList.contains('active')))) {
        analyticsLoad();
      }
    }, 60000);
  }
  analyticsLoad();
}

function renderSystemHealth() {
  var el = document.getElementById('view-system-health');
  if (!el) return;
  analyticsState.viewMode = 'system-health';
  var canJobs = typeof window.analyticsHasPerm === 'function' && window.analyticsHasPerm('jobs.read');
  el.innerHTML = '<div class="analytics-toolbar">' +
    '<div class="analytics-tabs">' +
      '<button type="button" class="analytics-tab' + (analyticsState.healthTab === 'runtime' ? ' active' : '') + '" data-health-tab="runtime">运行状态</button>' +
      '<button type="button" class="analytics-tab' + (analyticsState.healthTab === 'data-health' ? ' active' : '') + '" data-health-tab="data-health">数据健康</button>' +
    '</div>' +
    '<div class="analytics-controls">' +
      '<select id="health-range"><option value="today"' + (analyticsState.range === 'today' ? ' selected' : '') + '>今天</option><option value="7d"' + (analyticsState.range === '7d' ? ' selected' : '') + '>近7天</option><option value="30d"' + (analyticsState.range === '30d' ? ' selected' : '') + '>近30天</option></select>' +
      (canJobs ? '<button type="button" class="btn btn-outline btn-sm" data-act="adminSwitchViewAct" data-arg1="jobs">自动任务排程</button>' : '') +
      '<button type="button" class="btn btn-outline btn-sm" id="health-refresh">刷新</button>' +
    '</div>' +
  '</div><div id="analytics-health-panel"></div>';
  el.querySelectorAll('[data-health-tab]').forEach(function (btn) {
    btn.onclick = function () {
      analyticsState.healthTab = btn.dataset.healthTab;
      renderSystemHealth();
    };
  });
  var rSel = document.getElementById('health-range');
  if (rSel) rSel.onchange = function () { analyticsState.range = rSel.value; analyticsLoad(); };
  var rBtn = document.getElementById('health-refresh');
  if (rBtn) rBtn.onclick = function () { analyticsLoad(); };
  analyticsLoad();
}

function analyticsActivePanel() {
  if (analyticsState.viewMode === 'system-health') {
    return document.getElementById('analytics-health-panel');
  }
  return document.getElementById('analytics-panel');
}

function analyticsPaintLoading() {
  var panel = analyticsActivePanel();
  if (!panel) return false;
  panel.innerHTML = '<div class="admin-placeholder"><div class="spinner u-mx-auto-12"></div>加载中...</div>';
  return true;
}

function analyticsPaintError() {
  var panel = analyticsActivePanel();
  if (!panel) return;
  panel.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>网络错误，请点击右上角刷新重试</div>';
}

function analyticsPaintResult(result, opts) {
  var panel = analyticsActivePanel();
  if (!panel) return;
  if (!result || !result.ok || (result.data && result.data.ok === false)) {
    var msg = (result && result.data && result.data.error) || '看板暂不可用';
    panel.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>' + analyticsEsc(msg) + '</div>';
    return;
  }

  if (analyticsState.viewMode === 'system-health') {
    panel.innerHTML = analyticsState.healthTab === 'data-health'
      ? analyticsHealthHtml(result.data)
      : analyticsRuntimeHtml(result.data);
    return;
  }

  var tab = analyticsState.tab || 'cockpit';
  if (tab === 'cockpit') panel.innerHTML = analyticsCockpitHtml(result);
  else if (tab === 'users') panel.innerHTML = analyticsUsersTabHtml(result);
  else if (tab === 'journey') panel.innerHTML = analyticsJourneyTabHtml(result);
  else if (tab === 'features') panel.innerHTML = analyticsFeaturesTabHtml(result.data);
  else if (tab === 'retention') panel.innerHTML = analyticsRetentionTabHtml(result.data);
  else if (tab === 'funnels') panel.innerHTML = analyticsFunnelsTabHtml(result.data);
  else panel.innerHTML = analyticsVisitorsTabHtml(result);

  analyticsBindPanelEvents(panel);
  if (opts && Number.isFinite(opts.restoreScrollY) && typeof window.scrollTo === 'function') {
    window.scrollTo(0, opts.restoreScrollY);
  }
}

function analyticsDeltaBadge(delta, compLabel) {
  var n = Number(delta || 0);
  var cls = n > 0 ? ' is-up' : (n < 0 ? ' is-down' : '');
  var sign = n > 0 ? '+' : '';
  return '<div class="analytics-delta' + cls + '">较' + analyticsEsc(compLabel || '上期') + '：' + sign + analyticsNum(n) + '</div>';
}

function analyticsCockpitHtml(pack) {
  var d = pack.data || {};
  var ms = d.metrics || {};
  var featTop = (pack.featuresData && Array.isArray(pack.featuresData.features)) ? pack.featuresData.features.slice(0, 8) : [];
  var retD7 = pack.retentionData && pack.retentionData.summaryOffsets ? pack.retentionData.summaryOffsets.d7 : null;

  var cards = [
    { label: '有效使用登录用户', val: ms.registeredUsersActive ? ms.registeredUsersActive.value : 0, extra: analyticsDeltaBadge(ms.registeredUsersActive && ms.registeredUsersActive.delta, d.comparisonLabel) },
    { label: '新增注册用户', val: ms.registeredUsersNew ? ms.registeredUsersNew.value : 0, extra: analyticsDeltaBadge(ms.registeredUsersNew && ms.registeredUsersNew.delta, d.comparisonLabel) },
    { label: '独立访客（估计）', val: ms.visitorUv ? ms.visitorUv.value : 0, extra: analyticsDeltaBadge(ms.visitorUv && ms.visitorUv.delta, d.comparisonLabel) },
    { label: '人均有效停留（中位数）', val: analyticsDurationText(ms.effectiveDurationSec && ms.effectiveDurationSec.medianSec), extra: '<div class="analytics-delta">均值 ' + analyticsDurationText(ms.effectiveDurationSec && ms.effectiveDurationSec.avgSec) + '</div>' },
    { label: '关键成功人数', val: ms.featureKeyCompletions ? ms.featureKeyCompletions.users : 0, extra: '<div class="analytics-delta">累计成功 ' + analyticsNum(ms.featureKeyCompletions && ms.featureKeyCompletions.count) + ' 次</div>' },
    { label: '近5分钟活跃访客（估计）', val: ms.recent5mVisitors ? ms.recent5mVisitors.value : 0, extra: '<div class="analytics-delta">已登录 ' + analyticsNum(ms.recent5mVisitors && ms.recent5mVisitors.registeredUsers) + ' 人</div>' },
  ];

  var summaryItems = (d.summary || []).map(function (item) {
    var f = item.filter || {};
    return '<button type="button" class="analytics-summary-btn" data-drill-tab="' + analyticsEsc(f.tab || 'cockpit') + '" data-drill-feature="' + analyticsEsc(f.feature || '') + '" data-drill-segment="' + analyticsEsc(f.segment || '') + '">' +
      '<span>' + analyticsEsc(item.text || '') + '</span><span class="sub">下钻查看 →</span></button>';
  }).join('') || '<div class="analytics-empty">当前窗口暂无异常或亮点摘要</div>';

  var dailyRows = (d.dailySeries || []).map(function (r) {
    return [analyticsEsc(r.bizDate), analyticsNum(r.activeRegisteredUsers), analyticsNum(r.visitors), analyticsNum(r.pv), analyticsNum(r.successCount), analyticsDurationText(r.avgDurationSec)];
  });
  var hourlyBars = (d.hourly || []).map(function (h) {
    return { label: h.label, value: Number(h.visitors || h.pageViews || 0) };
  });
  var segRows = (d.segments || []).map(function (s) {
    return [
      '<button type="button" class="btn btn-ghost btn-xs" data-drill-tab="users" data-drill-segment="' + analyticsEsc(s.segment) + '">' + analyticsEsc(s.label) + '</button>',
      analyticsNum(s.users),
    ];
  });
  var verRows = (d.versions || []).map(function (v) {
    return [analyticsEsc(v.version), analyticsEsc(v.date), analyticsEsc((v.highlights || []).join('；') || '--')];
  });
  var featRows = featTop.map(function (f) {
    return [
      '<button type="button" class="btn btn-ghost btn-xs" data-drill-tab="features" data-drill-feature="' + analyticsEsc(f.featureKey) + '">' + analyticsEsc(f.label) + '</button>',
      analyticsNum(f.activeUsers),
      analyticsDurationText(f.medianDurationSec),
      analyticsEsc(f.completionRate ? f.completionRate.display : '--'),
    ];
  });

  var scopeDesc = analyticsState.internal ? '口径：已包含内部人员测试流量（非生产环境与后台访问仍严格排除）' : '口径：已排除内部员工、测试名单、后台页面与非生产环境';
  var liveDesc = d.recentPublishedThrough ? (' · 最近活动截至 ' + analyticsDate(d.recentPublishedThrough)) : '';

  return '<div class="analytics-meta">统计区间：' + analyticsEsc(d.fromDate || '') + ' 至 ' + analyticsEsc(d.toDate || '') + '（亚洲/上海） · ' + analyticsCoverage(d) + liveDesc + ' · ' + analyticsEsc(scopeDesc) + '</div>' +
    '<div class="stats analytics-stats">' + cards.map(function (c) {
      return '<div class="stat-card"><div class="label">' + analyticsEsc(c.label) + '</div><div class="value">' + analyticsEsc(String(c.val)) + '</div>' + c.extra + '</div>';
    }).join('') + '</div>' +
    '<div class="analytics-grid-2">' +
      analyticsSection('今日运营关键结论（点击可下钻）', '<div class="analytics-summary-pills">' + summaryItems + '</div>') +
      analyticsSection('用户分层概览', analyticsTable(['分层', '注册用户数'], segRows, '暂无分层记录') +
        (retD7 ? '<div class="analytics-meta u-mt-8">第 7 日留存（全站最新可用组）：<b>' + analyticsEsc(retD7.display || '观察中') + '</b></div>' : '')) +
    '</div>' +
    '<div class="analytics-grid-2">' +
      analyticsSection('按日趋势（已发布日汇总）', analyticsTable(['日期', '活跃登录用户', '独立访客', '浏览量', '成功次数', '人均有效停留'], dailyRows)) +
      analyticsSection('24 小时活跃分布（上海时区）', analyticsBars(hourlyBars.filter(function (x, i) { return x.value > 0 || (i >= 7 && i <= 23); }), 'label', 'value')) +
    '</div>' +
    '<div class="analytics-grid-2">' +
      analyticsSection('功能模块热度（点击查看明细）', analyticsTable(['功能', '活跃用户', '中位停留', '关键完成率'], featRows)) +
      analyticsSection('近期版本更新记录', analyticsTable(['版本', '发布日期', '变更摘要'], verRows, '暂无版本记录')) +
    '</div>';
}

function analyticsUsersTabHtml(pack) {
  var d = pack.data || {};
  var segRows = (d.segments || []).map(function (s) {
    return [analyticsEsc(s.label), analyticsNum(s.users)];
  });
  var html = '<div class="analytics-meta">注册用户统计口径：仅基于服务端核验的不可复用账号主体 · ' + analyticsCoverage(d) + '</div>' +
    analyticsSection('活跃分层构成（按近 7 日 / 近 30 日实证）', analyticsTable(['分层', '注册用户数'], segRows));

  if (pack.peopleDenied) {
    html += analyticsSection('个人明细与轨迹权限说明', '<div class="u-tip-box">当前账号仅可查看注册用户整体分层构成；按人查看账号名单与单人行为轨迹，仅限「网站所有者」且同时持有「查看个人行为轨迹」与「查看网站数据看板」权限时开放。</div>');
    return html;
  }

  var ppl = pack.peopleData || {};
  var canSearch = typeof window.analyticsHasPerm === 'function' && window.analyticsHasPerm('users.read');
  var canOverride = typeof window.analyticsHasPerm === 'function' && window.analyticsHasPerm('access.manage');
  var items = Array.isArray(ppl.items) ? ppl.items : [];
  var rows = items.map(function (u) {
    return [
      analyticsEsc(u.displayName || u.username),
      analyticsEsc(u.segmentLabel || '--'),
      analyticsNum(u.activeDays),
      analyticsDurationText(u.effectiveDurationSec),
      analyticsNum(u.actionCount),
      analyticsNum(u.successCount),
      analyticsDate(u.lastEventAt),
      (u.analyticsOptOut ? '<span class="tag tag-over">已退出统计</span> ' : '') +
      '<button type="button" class="btn btn-sm btn-primary" data-open-journey="' + analyticsEsc(u.subjectRef) + '" data-person-label="' + analyticsEsc(u.displayName || u.username) + '">查看轨迹</button>',
    ];
  });

  var toolbar = '<div class="analytics-filter-bar">' +
    (canSearch ? '<input type="text" id="people-search-input" placeholder="按用户名或昵称搜索（不记审计词）" value="' + analyticsEsc(analyticsState.peopleSearch || '') + '"><button type="button" class="btn btn-sm btn-primary" id="people-search-btn">搜索</button>' : '') +
    '<select id="people-sort-select"><option value="last_active_at"' + (analyticsState.peopleSortBy === 'last_active_at' ? ' selected' : '') + '>按最近活跃排序</option><option value="active_ms"' + (analyticsState.peopleSortBy === 'active_ms' ? ' selected' : '') + '>按有效停留排序</option><option value="active_days"' + (analyticsState.peopleSortBy === 'active_days' ? ' selected' : '') + '>按活跃天数排序</option><option value="action_count"' + (analyticsState.peopleSortBy === 'action_count' ? ' selected' : '') + '>按操作次数排序</option></select>' +
    (canOverride ? '<button type="button" class="btn btn-sm btn-outline" id="analytics-override-open">修正内部流量分类</button>' : '') +
  '</div>';

  var pager = '<div class="earnings-pager">' +
    '<span>共 ' + analyticsNum(ppl.total || 0) + ' 人 · 当前显示第 ' + ((ppl.offset || 0) + (items.length ? 1 : 0)) + '–' + ((ppl.offset || 0) + items.length) + ' 条</span>' +
    '<button type="button" class="btn btn-sm btn-outline" id="people-prev-btn"' + ((ppl.offset || 0) <= 0 ? ' disabled' : '') + '>上一页</button>' +
    '<button type="button" class="btn btn-sm btn-outline" id="people-next-btn"' + (!ppl.hasMore ? ' disabled' : '') + '>下一页</button>' +
  '</div>';

  return html + analyticsSection('注册用户行为明细名单（快照截至 ' + analyticsDate(ppl.asOf) + '）', toolbar + analyticsTable(['用户', '当前分层', '活跃天数', '累计有效停留', '有效操作次数', '关键成功次数', '最近事件', '操作'], rows, '暂无符合筛选的账号记录') + pager);
}

function analyticsJourneyTabHtml(pack) {
  var listData = pack.data || {};
  var j = pack.journeyData || null;
  var items = Array.isArray(listData.items) ? listData.items : [];

  var listHtml = items.length ? items.map(function (u) {
    var selected = u.subjectRef === analyticsState.selectedSubjectRef;
    return '<div class="analytics-summary-btn' + (selected ? ' is-selected' : '') + ' u-mb-8" data-pick-person="' + analyticsEsc(u.subjectRef) + '" data-person-label="' + analyticsEsc(u.displayName || u.username) + '">' +
      '<div><strong>' + analyticsEsc(u.displayName || u.username) + '</strong><div class="sub">' + analyticsEsc(u.segmentLabel) + ' · ' + analyticsNum(u.activeDays) + ' 天 · ' + analyticsDurationText(u.effectiveDurationSec) + '</div></div>' +
      '<span>' + (selected ? '当前选中' : '切换 →') + '</span></div>';
  }).join('') : '<div class="analytics-empty">暂无可查看的名单</div>';

  var rightHtml = '';
  if (pack.journeyError) {
    rightHtml = '<div class="analytics-empty">' + analyticsEsc(pack.journeyError) + '</div>';
  } else if (!j) {
    rightHtml = '<div class="analytics-empty">请在左侧选择一位注册用户以加载 30 日行为轨迹。</div>';
  } else {
    var calHtml = '<div class="analytics-calendar-grid">' + (j.calendar || []).map(function (c) {
      var cls = 'analytics-cal-cell' +
        (c.active ? ' is-active' : '') +
        (c.bizDate === j.selectedDate ? ' is-selected' : '') +
        (c.coverageStatus === 'purged' ? ' is-purged' : c.coverageStatus === 'gap' ? ' is-gap' : '');
      var hint = c.coverageStatus === 'purged' ? '明细已清理' : (c.coverageStatus === 'gap' ? '缺口' : (c.active ? analyticsDurationText(c.effectiveDurationSec) : '未活跃'));
      return '<button type="button" class="' + cls + '" data-pick-date="' + analyticsEsc(c.bizDate) + '" title="' + analyticsEsc(c.bizDate + ' ' + hint) + '">' +
        '<span>' + analyticsEsc(c.bizDate.slice(5)) + '</span><small>' + analyticsEsc(c.active ? analyticsDurationText(c.effectiveDurationSec) : (c.coverageStatus === 'purged' ? '已清理' : '--')) + '</small></button>';
    }).join('') + '</div>';

    var visits = Array.isArray(j.visits) ? j.visits : [];
    var visitsHtml = visits.length ? visits.map(function (v, idx) {
      var stepsHtml = (v.steps || []).map(function (s) {
        var hl = analyticsState.activeHighlight && (s.featureKey === analyticsState.activeHighlight || s.actionKey === analyticsState.activeHighlight);
        return '<li class="analytics-step-item' + (hl ? ' is-highlighted' : '') + '">' +
          '<div><span class="sub">' + analyticsEsc(String(s.occurredAtLabel || '').slice(11, 19)) + '</span> · ' +
          '<strong>' + analyticsEsc(s.actionLabel || s.eventLabel || '交互') + '</strong>（' + analyticsEsc(s.featureLabel) + ' · ' + analyticsEsc(s.pageLabel) + '）' +
          (s.collapsedCount > 1 ? ' <span class="tag">已折叠 ' + s.collapsedCount + ' 条</span>' : '') +
          (s.resultLabel ? ' <span class="tag ' + (s.resultStatus === 'success' || s.resultStatus === 'delivered' ? 'tag-ok' : 'tag-over') + '">' + analyticsEsc(s.resultLabel) + '</span>' : '') +
          '</div><div>' +
          (s.durationSec ? '<span class="sub">' + analyticsDurationText(s.durationSec) + (s.estimated ? '（估计）' : '') + '</span> · ' : '') +
          '<span class="sub">' + analyticsEsc(s.deviceLabel) + '</span></div></li>';
      }).join('');
      return '<div class="analytics-visit-card"><div class="analytics-visit-head">' +
        '<span>' + (v.sessionMissing ? '未关联访问的业务确认' : ('第 ' + (idx + 1) + ' 次访问（' + analyticsEsc(v.startedAtLabel) + ' – ' + analyticsEsc(String(v.endedAtLabel || '').slice(11)) + '）')) + '</span>' +
        '<span>有效时长 ' + analyticsDurationText(v.effectiveDurationSec) + ' · ' + analyticsNum(v.stepCount) + ' 步</span></div>' +
        '<ul class="analytics-step-list">' + stepsHtml + '</ul></div>';
    }).join('') : '<div class="analytics-empty">' + (j.dayCoverageStatus === 'purged' ? '该日行为明细已按保留期清理（日汇总仍保留）。' : '选定日期暂无该账号的行为轨迹记录。') + '</div>';

    rightHtml = analyticsSection((analyticsState.selectedSubjectLabel || '选定账号') + ' · 近 30 个上海自然日活跃日历', calHtml) +
      analyticsSection(analyticsEsc(j.selectedDate) + ' 访问与事件轨迹（快照截至 ' + analyticsDate(j.snapshotAsOf) + '）', visitsHtml);
  }

  return '<div class="analytics-journey-split">' +
    analyticsSection('人员列表（' + analyticsNum(listData.total || 0) + '）', listHtml) +
    '<div>' + rightHtml + '</div></div>';
}

function analyticsFeaturesTabHtml(d) {
  var features = Array.isArray(d.features) ? d.features : [];
  var q = d.quadrant || {};
  var actions = Array.isArray(d.actions) ? d.actions : [];

  var featRows = features.map(function (f) {
    return [
      '<button type="button" class="btn btn-ghost btn-xs" data-drill-tab="funnels" data-drill-feature="' + analyticsEsc(f.featureKey) + '">' + analyticsEsc(f.label) + '</button>',
      '<span class="tag">' + analyticsEsc(f.statusLabel || '--') + '</span>',
      analyticsNum(f.activeUsers),
      analyticsNum(f.visitorCount),
      analyticsNum(f.actionCount),
      analyticsDurationText(f.medianDurationSec),
      analyticsNum(f.completedUsers),
      analyticsEsc(f.completionRate ? f.completionRate.display : '--'),
    ];
  });

  var qBody = !q.ready
    ? '<div class="u-tip-box">' + analyticsEsc(q.reason || '样本功能不足 4 个，暂不划分四象限。') + '</div>'
    : analyticsTable(['功能', '象限归属', '使用人数', '人均中位停留', '成功次数'], (q.items || []).map(function (it) {
      return [analyticsEsc(it.featureLabel), '<span class="tag">' + analyticsEsc(it.quadrantLabel) + '</span>', analyticsNum(it.users), analyticsDurationText(it.medianDurationSec), analyticsNum(it.completions)];
    }));

  var actRows = actions.map(function (a) {
    return [analyticsEsc(a.actionLabel), analyticsEsc(a.featureLabel), analyticsNum(a.uniqueSubjects), analyticsNum(a.totalCount), analyticsNum(a.successCount), analyticsNum(a.failureCount)];
  });

  return '<div class="analytics-meta">' + analyticsCoverage(d) + ' · 单功能时长按各功能自身有效区间去重，全站时长独立并集，不直接相加。</div>' +
    analyticsSection('功能价值四象限（中位数锚点）', qBody) +
    analyticsSection('各功能模块使用明细', analyticsTable(['功能模块', '采集状态', '有效登录用户', '独立访客', '有效操作次', '中位停留', '成功人数', '关键完成率'], featRows)) +
    analyticsSection('高频功能动作排行（均已转写为中文名称）', analyticsTable(['动作名称', '所属功能', '参与主体', '总次数', '成功', '失败'], actRows));
}

function analyticsRetentionTabHtml(d) {
  var sum = d.summaryOffsets || {};
  var offsets = ['d1', 'd3', 'd7', 'd14', 'd30'].map(function (k) {
    var x = sum[k] || {};
    var label = { d1: '次日留存', d3: '3 日留存', d7: '7 日留存', d14: '14 日留存', d30: '30 日留存' }[k];
    return [label, analyticsEsc(x.display || '观察中'), analyticsNum(x.numerator), analyticsNum(x.denominator), analyticsNum(x.pendingCohort || 0)];
  });
  var cohorts = (d.cohorts || []).map(function (c) {
    return [
      analyticsEsc(c.cohortDate),
      analyticsNum(c.cohortSize),
      analyticsEsc((c.offsets.d1 && c.offsets.d1.display) || '--'),
      analyticsEsc((c.offsets.d3 && c.offsets.d3.display) || '--'),
      analyticsEsc((c.offsets.d7 && c.offsets.d7.display) || '--'),
      analyticsEsc((c.offsets.d14 && c.offsets.d14.display) || '--'),
      analyticsEsc((c.offsets.d30 && c.offsets.d30.display) || '--'),
    ];
  });
  var compRows = (d.comparisons || []).map(function (g) {
    return [
      analyticsEsc(g.label),
      analyticsNum(g.cohortSize),
      analyticsEsc((g.offsets.d1 && g.offsets.d1.display) || '--'),
      analyticsEsc((g.offsets.d7 && g.offsets.d7.display) || '--'),
      analyticsEsc((g.offsets.d30 && g.offsets.d30.display) || '--'),
    ];
  });
  var nux = d.newUserActivation || {};
  var nuxHtml = '<div class="admin-job-health-bar">' +
    '<span>期间注册账号 <b>' + analyticsNum(nux.registeredUsers) + '</b> 人</span>' +
    '<span>7 日内首次有效使用 <b>' + analyticsNum(nux.activatedWithin7d) + '</b> 人（' + analyticsEsc((nux.activationRate && nux.activationRate.display) || '--') + '）</span>' +
    '<span>后续不同自然日再活跃 <b>' + analyticsNum(nux.revisitedAfterActivation) + '</b> 人</span>' +
  '</div>';

  return '<div class="analytics-meta">' + analyticsEsc(d.cohortDefinition || '') + ' · ' + analyticsCoverage(d) + '</div>' +
    analyticsSection('新注册激活转化（7 日首用）', nuxHtml) +
    analyticsSection('总体留存概览（<10 人小样本自动标为样本不足，未满期标为观察中）', analyticsTable(['留存周期', '留存率', '回访人数', '已到期入组数', '尚在观察中'], offsets)) +
    analyticsSection('按首次有效活跃日分群留存表', analyticsTable(['入组日期', '入组人数', '次日', '3 日', '7 日', '14 日', '30 日'], cohorts, '暂无符合条件的留存群组')) +
    (compRows.length ? analyticsSection('已授权群体留存对比（按事件入组时身份快照）', analyticsTable(['群组', '入组人数', '次日', '7 日', '30 日'], compRows)) : '');
}

function analyticsFunnelsTabHtml(d) {
  var funnels = Array.isArray(d.funnels) ? d.funnels : [];
  var flows = Array.isArray(d.flows) ? d.flows : (Array.isArray(d.flows && d.flows.edges) ? d.flows.edges : []);
  var cat = analyticsCatalog();
  var fDefs = (cat && cat.FUNNELS) ? cat.FUNNELS : {};

  var selector = '<div class="analytics-filter-bar"><label>选择转化漏斗：</label><select id="analytics-funnel-select">' +
    Object.keys(fDefs).map(function (fk) {
      return '<option value="' + analyticsEsc(fk) + '"' + (analyticsState.funnel === fk ? ' selected' : '') + '>' + analyticsEsc(fDefs[fk].label) + '</option>';
    }).join('') +
  '</select></div>';

  var blocks = funnels.map(function (fn) {
    var rows = (fn.steps || []).map(function (st, idx) {
      var stepDisp = st.stepRateDisplay || (st.stepRate && st.stepRate.display) || '--';
      var totalDisp = st.totalRateDisplay || (st.overallRate && st.overallRate.display) || '--';
      var notCont = st.notYetContinued != null ? st.notYetContinued : st.notContinuedUsers;
      return [
        (idx + 1) + '. ' + analyticsEsc(st.label),
        analyticsNum(st.users),
        idx === 0 ? '基准 100%' : analyticsEsc(stepDisp),
        idx === 0 ? '基准 100%' : analyticsEsc(totalDisp),
        analyticsNum(notCont),
      ];
    });
    var titleRight = '<span class="tag">' + analyticsEsc(fn.evidenceLabel || '行为顺序估算') + '</span>';
    return analyticsSection(analyticsEsc(fn.label),
      (fn.note ? '<div class="u-tip-box u-mb-8">' + analyticsEsc(fn.note) + (fn.medianDurationSec != null ? ' · 完整流程中位耗时 ' + analyticsDurationText(fn.medianDurationSec) : '') + '</div>' : '') +
      analyticsTable(['步骤', '到达人数', '上步转化率', '总转化率', '尚未继续'], rows),
      titleRight);
  }).join('');

  var flowRows = flows.map(function (fl) {
    return [analyticsEsc(fl.fromLabel), '→', analyticsEsc(fl.toLabel), analyticsNum(fl.users), analyticsNum(fl.transitions)];
  });

  return '<div class="analytics-meta">' + analyticsCoverage(d) + '</div>' +
    selector + blocks +
    analyticsSection('访问内相邻功能流向转移（已合并同功能连续驻留，不含心跳与初始化）', analyticsTable(['来源功能', '', '去向功能', '独立主体数', '转移次数'], flowRows, '暂无足够流向证据'));
}

function analyticsVisitorsTabHtml(pack) {
  return analyticsOverviewHtml(pack.data || {}) +
    (pack.trafficData ? analyticsTrafficHtml(pack.trafficData) : '') +
    (pack.behaviorData ? analyticsBehaviorHtml(pack.behaviorData) : '');
}

function analyticsOverviewHtml(data) {
  var s = data.summary || {};
  var cards = [['页面浏览次数', s.pv], ['独立访客人数（估计）', s.uv], ['近5分钟活跃访客（估计）', s.active_visitors], ['访问会话', s.sessions], ['活跃登录用户', s.logged_users], ['真实新增注册', s.new_registrations], ['待处理异常', s.pending_exceptions], ['自选股添加成功', s.watchlist_adds]];
  var trend = data.daily || [];
  return '<div class="analytics-meta">统计范围：' + analyticsEsc(analyticsRangeLabel(data.range)) + ' · ' + analyticsCoverage(data) + '</div><div class="stats analytics-stats">' + cards.map(function (c) { return '<div class="stat-card"><div class="label">' + analyticsEsc(c[0]) + '</div><div class="value">' + analyticsNum(c[1]) + '</div></div>'; }).join('') + '</div>' +
    '<div class="analytics-grid-2">' + analyticsSection('页面浏览趋势（今天按小时）', analyticsBars(trend.map(function (r) { return { label: r.day, value: r.pv }; }), 'label', 'value')) +
    analyticsSection('独立访客趋势', analyticsBars(trend.map(function (r) { return { label: r.day, value: r.uv }; }), 'label', 'value')) + '</div>' +
    '<div class="analytics-grid-2">' + analyticsSection('热门页面', analyticsTable(['页面', '页面浏览次数', '独立访客人数', '入口次数', '平均停留秒数'], (data.topPages || []).map(function (r) { return [analyticsEsc(analyticsCatalogLabel('pages', r.page_key, ANALYTICS_PAGE_LABELS, '其他页面')), analyticsNum(r.pv), analyticsNum(r.uv), analyticsNum(r.entries), r.avg_duration_sec == null ? '--' : analyticsNum(r.avg_duration_sec)]; }))) +
    analyticsSection('设备分布', analyticsBars((data.devices || []).map(function (r) { return { label: analyticsLabel(ANALYTICS_DEVICE_LABELS, r.device_type, '其他设备'), value: r.pv }; }), 'label', 'value')) + '</div>';
}

function analyticsTrafficHtml(data) {
  var sources = Array.isArray(data.sources) ? data.sources : [];
  var entries = Array.isArray(data.entries) ? data.entries : [];
  var sessions = Array.isArray(data.sessions) ? data.sessions : [];
  var pages = Array.isArray(data.pages) ? data.pages : [];
  return '<div class="analytics-grid-2">' +
    analyticsSection('来源域名', analyticsTable(['来源', '页面浏览次数', '独立访客人数'], sources.map(function (r) { return [analyticsEsc(r.source_domain), analyticsNum(r.pv), analyticsNum(r.uv)]; }))) +
    analyticsSection('入口标记', analyticsTable(['入口', '页面浏览次数', '独立访客人数'], entries.map(function (r) { return [analyticsEsc(analyticsLabel(ANALYTICS_ENTRY_LABELS, r.entry, '其他入口')), analyticsNum(r.pv), analyticsNum(r.uv)]; }))) + '</div>' +
    analyticsSection('会话趋势', analyticsTable(['日期', '会话', '登录用户'], sessions.map(function (r) { return [analyticsEsc(r.day), analyticsNum(r.sessions), analyticsNum(r.logged_users)]; }))) +
    analyticsSection('页面访问质量', analyticsTable(['页面', '页面浏览次数', '独立访客人数', '入口次数', '平均停留秒数'], pages.map(function (r) { return [analyticsEsc(analyticsCatalogLabel('pages', r.page_key, ANALYTICS_PAGE_LABELS, '其他页面')), analyticsNum(r.pv), analyticsNum(r.uv), analyticsNum(r.entry_count), r.avg_duration_sec == null ? '--' : analyticsNum(r.avg_duration_sec)]; })));
}

function analyticsBehaviorHtml(data) {
  var recentList = Array.isArray(data.recent) ? data.recent : [];
  var aggList = Array.isArray(data.recentAggregated) ? data.recentAggregated : [];
  var eventsList = Array.isArray(data.events) ? data.events : [];
  var recentBlock = recentList.length
    ? analyticsSection('最近 30 分钟行为（仅网站所有者授权明细，最多 50 条）', analyticsTable(['时间', '事件', '页面', '模块', '入口', '访客', '登录'], recentList.map(function (r) {
      return [analyticsDate(r.occurred_at), analyticsEsc(analyticsCatalogLabel('events', r.event_name, ANALYTICS_EVENT_LABELS, '交互事件')), analyticsEsc(analyticsCatalogLabel('pages', r.page_key, ANALYTICS_PAGE_LABELS, '其他页面')), analyticsEsc(analyticsLabel(ANALYTICS_MODULE_LABELS, r.module, '其他模块')), analyticsEsc(analyticsLabel(ANALYTICS_ENTRY_LABELS, r.entry, '其他入口')), analyticsEsc(r.visitor_label), r.logged_in ? '是' : '否'];
    })))
    : analyticsSection('最近 30 分钟聚合行为分布（按功能与事件脱敏汇总）', analyticsTable(['事件', '页面', '次数', '涉及访客'], aggList.map(function (r) {
      return [analyticsEsc(analyticsCatalogLabel('events', r.event_name, ANALYTICS_EVENT_LABELS, '交互事件')), analyticsEsc(analyticsCatalogLabel('pages', r.page_key, ANALYTICS_PAGE_LABELS, '其他页面')), analyticsNum(r.count), analyticsNum(r.visitors)];
    }), '近 30 分钟暂无聚合事件'));

  return analyticsSection('全站功能事件排行', analyticsTable(['事件', '用户数', '次数'], eventsList.map(function (r) {
    return [analyticsEsc(analyticsCatalogLabel('events', r.event_name, ANALYTICS_EVENT_LABELS, '其他事件')), analyticsNum(r.users), analyticsNum(r.count)];
  }))) + recentBlock;
}

function analyticsBindPanelEvents(panel) {
  panel.querySelectorAll('[data-drill-tab]').forEach(function (btn) {
    btn.onclick = function () {
      window.adminAnalyticsPrepareContext({
        pushHistory: true,
        scrollY: typeof window.scrollY === 'number' ? window.scrollY : 0,
        tab: btn.dataset.drillTab,
        feature: btn.dataset.drillFeature || 'all',
        segment: btn.dataset.drillSegment || 'all',
        highlight: btn.dataset.drillFeature || btn.dataset.drillSegment || null,
      });
      renderAnalytics();
    };
  });
  panel.querySelectorAll('[data-open-journey]').forEach(function (btn) {
    btn.onclick = function () {
      window.adminAnalyticsPrepareContext({
        pushHistory: true,
        scrollY: typeof window.scrollY === 'number' ? window.scrollY : 0,
        tab: 'journey',
      });
      analyticsState.selectedSubjectRef = btn.dataset.openJourney;
      analyticsState.selectedSubjectLabel = btn.dataset.personLabel || '';
      renderAnalytics();
    };
  });
  panel.querySelectorAll('[data-pick-person]').forEach(function (btn) {
    btn.onclick = function () {
      window.analyticsSelectPerson(btn.dataset.pickPerson, btn.dataset.personLabel || '');
    };
  });
  panel.querySelectorAll('[data-pick-date]').forEach(function (btn) {
    btn.onclick = function () {
      analyticsState.selectedDate = btn.dataset.pickDate;
      analyticsLoad();
    };
  });
  var searchBtn = document.getElementById('people-search-btn');
  var searchInp = document.getElementById('people-search-input');
  if (searchBtn && searchInp) {
    var runSearch = function () {
      analyticsState.peopleSearch = searchInp.value.trim();
      analyticsState.peopleOffset = 0;
      analyticsLoad();
    };
    searchBtn.onclick = runSearch;
    searchInp.onkeydown = function (e) { if (e.key === 'Enter') runSearch(); };
  }
  var sortSel = document.getElementById('people-sort-select');
  if (sortSel) sortSel.onchange = function () {
    analyticsState.peopleSortBy = sortSel.value;
    analyticsState.peopleOffset = 0;
    analyticsLoad();
  };
  var prevBtn = document.getElementById('people-prev-btn');
  if (prevBtn) prevBtn.onclick = function () {
    analyticsState.peopleOffset = Math.max(0, (analyticsState.peopleOffset || 0) - (analyticsState.peopleLimit || 20));
    analyticsLoad();
  };
  var nextBtn = document.getElementById('people-next-btn');
  if (nextBtn) nextBtn.onclick = function () {
    analyticsState.peopleOffset = (analyticsState.peopleOffset || 0) + (analyticsState.peopleLimit || 20);
    analyticsLoad();
  };
  var funnelSel = document.getElementById('analytics-funnel-select');
  if (funnelSel) funnelSel.onchange = function () {
    analyticsState.funnel = funnelSel.value;
    analyticsLoad();
  };
  var ovBtn = document.getElementById('analytics-override-open');
  if (ovBtn && typeof openAdminModal === 'function') {
    ovBtn.onclick = function () {
      var bodyHtml = '<div class="form-row"><label>目标账号用户名</label><input id="ov-username" type="text" placeholder="请输入用户名"></div>' +
        '<div class="form-row"><label>修正为类别</label><select id="ov-class"><option value="internal_list">内部测试名单</option><option value="internal_staff">内部工作人员</option><option value="external">外部正常用户</option></select></div>' +
        '<div class="form-row"><label>生效开始时间</label><input id="ov-from" type="datetime-local"></div>' +
        '<div class="form-row"><label>修正原因（必填摘要）</label><input id="ov-reason" type="text" placeholder="例如：补充标记历史内部测试账号"></div>';
      var actHtml = '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
        '<button type="button" class="btn btn-primary" id="ov-submit-btn">保存并重算受影响日汇总</button>';
      openAdminModal('修正内部流量分类（操作记入审计）', bodyHtml, actHtml);
      var subBtn = document.getElementById('ov-submit-btn');
      if (subBtn) subBtn.onclick = async function () {
        var un = (document.getElementById('ov-username') || {}).value || '';
        var cls = (document.getElementById('ov-class') || {}).value || 'internal_list';
        var vf = (document.getElementById('ov-from') || {}).value || '';
        var rs = (document.getElementById('ov-reason') || {}).value || '';
        if (!un.trim() || !vf) { if (typeof showToast === 'function') showToast('请填写账号名与生效时间'); return; }
        var res = await window.analyticsSubmitOverride({
          username: un.trim(),
          actorClass: cls,
          validFrom: new Date(vf).toISOString(),
          reason: rs.trim(),
        });
        if (!res || !res.ok) {
          if (typeof showToast === 'function') showToast((res && res.data && res.data.error) || '修正失败');
          return;
        }
        if (typeof closeAdminModal === 'function') closeAdminModal();
        if (typeof showToast === 'function') showToast('分类已修正，并已重算受影响自然日汇总');
        analyticsLoad();
      };
    };
  }
}

function analyticsSlowBucketText(buckets) {
  var b = buckets || {};
  var parts = [
    '1–2秒 ' + analyticsNum(b.ms1000_1999),
    '2–3秒 ' + analyticsNum(b.ms2000_2999),
    '3–5秒 ' + analyticsNum(b.ms3000_4999),
    '5–10秒 ' + analyticsNum(b.ms5000_9999),
    '10–30秒 ' + analyticsNum(b.ms10000_29999),
    '30秒以上 ' + analyticsNum(b.gte30000)
  ];
  if (Number(b.gte1000) > 0) parts.push('历史粗桶（≥1秒，不可细分）' + analyticsNum(b.gte1000));
  return parts.join('；');
}

function analyticsRuntimeHtml(data) {
  var dependency = data.dependency || {}, db = dependency.database || {}, dep = dependency.redis || {}, worker = dependency.worker || {};
  var versionText = data.process && data.process.version ? '；服务版本：' + analyticsEsc(data.process.version) : '';
  var depText = (db.status === 'ok' ? '数据库正常' : '数据库异常：' + (db.reason || '未知')) + '；' + (dep.status === 'ok' ? '高速缓存服务正常' : dep.status === 'not_configured' ? '高速缓存服务未启用（可选）' : '高速缓存服务异常：' + (dep.reason || '未知')) + '；后台任务进程：' + (worker.reason || analyticsLabel(ANALYTICS_STATUS_LABELS, worker.status, '未知'));
  var rows = (data.rows || []).slice(0, 200).map(function (r) {
    return [analyticsDate(r.bucket_start), analyticsEsc(analyticsLabel(ANALYTICS_LAYER_LABELS, r.layer, '其他层')), analyticsEsc(analyticsRouteLabel(r.route_key)), analyticsNum(r.request_count), analyticsNum(r.status_429), analyticsNum(r.status_5xx), r.p50_ms == null ? '--' : analyticsNum(r.p50_ms), r.p95_ms == null ? '--' : analyticsNum(r.p95_ms), analyticsNum(r.slow_requests), analyticsEsc(analyticsLabel(ANALYTICS_COVERAGE_LABELS, r.coverage_status, '未知'))];
  });
  var summary = (data.summary || []).map(function (r) {
    var sampleRows = Number(r.sample_rows) || 0;
    var missingRate = sampleRows ? ((Number(r.partial_rows) || 0) * 100 / sampleRows).toFixed(1) + '%' : '--';
    return [analyticsEsc(analyticsLabel(ANALYTICS_LAYER_LABELS, r.layer, '其他层')), analyticsNum(r.request_count), analyticsNum(r.status_429), analyticsNum(r.status_5xx), r.p50_ms == null ? '--' : analyticsNum(r.p50_ms), r.p95_ms == null ? '--' : analyticsNum(r.p95_ms), analyticsNum(r.slow_requests), analyticsSlowBucketText(r.duration_buckets), analyticsNum(sampleRows), missingRate];
  });
  // 服务报错按接口汇总（线上反馈 #295）：直接回答"为什么有报错、集中在哪个接口/什么时间"。
  var errorRouteRows = (data.errorRoutes || []).map(function (r) {
    return [analyticsEsc(analyticsLabel(ANALYTICS_LAYER_LABELS, r.layer, '其他层')), analyticsEsc(analyticsRouteLabel(r.route_key)), analyticsNum(r.status_5xx), analyticsDate(r.first_at), analyticsDate(r.last_at)];
  });
  return '<div class="analytics-meta">统计范围：' + analyticsEsc(analyticsRangeLabel(data.range)) + ' · ' + analyticsCoverage(data) + ' · <span class="analytics-dependency">' + analyticsEsc(depText) + '；主程序内存：' + analyticsNum(data.process && data.process.rss_mb) + ' 兆' + versionText + '</span></div>' +
    analyticsSection('区间运行汇总（应用层与网关层分开列示，不合并相加）', analyticsTable(['服务层', '请求数', '访问过快拦截', '服务报错', '常规耗时（中位数，毫秒）', '慢请求耗时线（95%内，毫秒）', '慢请求数（≥1秒）', '慢请求分布（互斥，上界1/2/3/5/10/30秒）', '样本行数', '样本缺失率'], summary, '暂无运行采样')) +
    analyticsSection('服务报错按接口汇总', analyticsTable(['服务层', '路由描述', '服务报错数', '最早发生', '最近发生'], errorRouteRows, '当前范围内没有服务报错')) +
    analyticsSection('分钟运行采样', analyticsTable(['时间', '服务层', '路由描述', '请求数', '访问过快拦截', '服务报错', '常规耗时（中位数，毫秒）', '慢请求耗时线（95%内，毫秒）', '慢请求数', '覆盖状态'], rows, '暂无运行采样'));
}

// 网关日志采集覆盖缺口（12.2）：未配置、不可读、首次从尾部开始、轮转/截断、解析不完整都要能直接看出，而不是只显示“已建立”。
function analyticsNginxCollectStateText(config, cursor) {
  if (!config || !config.nginxConfigured) return '未配置：应用未设置网关日志路径，本层暂无采样';
  if (!cursor) return '未建立：尚未读取过网关日志';
  var payload = cursor.cursor_payload || {};
  var labels = {
    ok: '正常读取',
    partial: '部分日志行无法解析（覆盖不完整）',
    rotated_gap: '日志已轮转或被截断，旧文件尾部未核对',
    initialized_at_tail: '首次从文件尾部开始，历史日志未采集',
    waiting_for_line: '等待完整日志行',
    unavailable: '日志不可读：' + (payload.statusError || cursor.last_error || '原因未知'),
    not_configured: '未配置'
  };
  var key = payload.status || '';
  var text = labels[key] || (cursor.last_error ? '异常：' + cursor.last_error : '已建立（状态未知）');
  if (key !== 'unavailable' && cursor.last_error) text += '；提示：' + cursor.last_error;
  return text;
}

function analyticsNginxProgressText(cursor) {
  if (!cursor) return '—';
  var payload = cursor.cursor_payload || {};
  var parts = [];
  if (payload.generation != null) parts.push('轮转代数 ' + Number(payload.generation));
  if (payload.offset != null) parts.push('已读字节 ' + analyticsNum(payload.offset));
  if (payload.lastReadAt) parts.push('最近读取 ' + analyticsDate(payload.lastReadAt));
  if (payload.statusAt) parts.push('状态更新 ' + analyticsDate(payload.statusAt));
  if (payload.lastParseFailures) parts.push('上次无法解析 ' + Number(payload.lastParseFailures) + ' 行');
  return parts.length ? parts.join(' · ') : '—';
}

function analyticsHealthHtml(data) {
  var e = data.events || {}, r = data.runtime || {}, c = data.config || {};
  var configRows = [['统计开关', c.enabled ? '开启' : '关闭'], ['匿名密钥', c.secretConfigured ? '已配置' : '未配置'], ['保留天数', c.retentionDays + ' 天'], ['网关日志采集', c.nginxConfigured ? '已配置' : '未配置'], ['启用时间', analyticsDate(c.enabledAt)]];
  var eventRows = [['事件数', analyticsNum(e.count)], ['最早接收', analyticsDate(e.first_received_at)], ['最近接收', analyticsDate(e.last_received_at)], ['无访客标识', analyticsNum(e.no_visitor_key)], ['游客事件', analyticsNum(e.guest_events)], ['内部事件', analyticsNum(e.internal_events)]];
  var dep = data.dependency || {};
  var dependencyRows = [['数据库', dep.database && analyticsLabel(ANALYTICS_STATUS_LABELS, dep.database.status, '未知'), dep.database && dep.database.reason], ['高速缓存服务', dep.redis && analyticsLabel(ANALYTICS_STATUS_LABELS, dep.redis.status, '未知'), dep.redis && dep.redis.reason], ['后台任务进程', dep.worker && analyticsLabel(ANALYTICS_STATUS_LABELS, dep.worker.status, '未知'), dep.worker && dep.worker.reason]];
  var nginxCursor = data.nginxCursor;
  var nginxStatus = analyticsNginxCollectStateText(c, nginxCursor);
  var coverageRows = [
    ['采样行数', analyticsNum(r.row_count)],
    ['最近分钟', analyticsDate(r.last_bucket)],
    ['网关日志采集配置', c.nginxConfigured ? '已配置' : '未配置（本层无采样，不能据此判断网关耗时）'],
    ['网关日志读取状态', analyticsEsc(nginxStatus)],
    ['网关日志读取进度', analyticsEsc(analyticsNginxProgressText(nginxCursor))]
  ].concat(dependencyRows.map(function (x) { return [x[0], analyticsEsc(x[1] || '--') + (x[2] ? ('（' + analyticsEsc(x[2]) + '）') : '')]; }));
  var budgetRows = (data.budgets || []).map(function (x) {
    var percent = x.usage_percent == null ? Number(x.budget_limit) ? Number(x.call_count || 0) * 100 / Number(x.budget_limit) : NaN : Number(x.usage_percent);
    var remaining = x.remaining == null ? Math.max(Number(x.budget_limit || 0) - Number(x.call_count || 0), 0) : x.remaining;
    var sourceApi = analyticsCircuitSourceAndApi(x);
    return [analyticsEsc(sourceApi[0]), analyticsEsc(sourceApi[1]), analyticsEsc(analyticsLabel(ANALYTICS_CREDENTIAL_LABELS, x.credential_profile, '其他凭据')), analyticsEsc(analyticsLabel(ANALYTICS_WINDOW_LABELS, x.window_type, '其他周期') + '/' + x.window_key), analyticsNum(x.budget_limit), analyticsNum(x.call_count), analyticsNum(remaining), Number.isFinite(percent) ? percent.toFixed(1) + '%' : '--', analyticsBudgetRisk(percent)];
  });
  var circuitRows = (data.circuits || []).map(function (x) {
    var sourceApi = analyticsCircuitSourceAndApi(x);
    var scope = String(x.api_name || '') === '*'
      ? '该来源的全部接口曾暂停请求；到达恢复时间后，下次调用会自动探测，成功即恢复'
      : '仅影响这个具体接口；到达恢复时间后，下次调用会自动探测，成功即恢复';
    var detail = String(x.detail == null ? '' : x.detail).trim();
    return [analyticsEsc(sourceApi[0]), analyticsEsc(sourceApi[1]), analyticsCircuitStatus(x), analyticsDate(x.opened_at), analyticsCircuitRecovery(x), analyticsEsc(analyticsLabel(ANALYTICS_ERROR_LABELS, x.error_code, '上游接口异常')), analyticsEsc(detail || '--'), analyticsEsc(scope)];
  });
  return '<div class="analytics-meta">统计范围：' + analyticsEsc(analyticsRangeLabel(data.range)) + ' · ' + analyticsCoverage(data) + '</div><div class="analytics-grid-2">' + analyticsSection('采集配置', analyticsTable(['项目', '状态'], configRows)) + analyticsSection('事件数据', analyticsTable(['项目', '数值'], eventRows)) + '</div>' +
    analyticsSection('运行采样覆盖与依赖', analyticsTable(['项目', '数值'], coverageRows)) +
    analyticsSection('金融数据分区', analyticsTable(['数据集', '范围', '最早日期', '最新日期', '状态', '最新分区行数'], (data.datasets || []).map(function (x) { return [analyticsEsc(analyticsLabel(ANALYTICS_DATASET_LABELS, x.dataset_code, '其他数据集')), analyticsEsc(analyticsScopeLabel(x.scope_key)), analyticsEsc(x.earliest_data_as_of || '--'), analyticsEsc(x.latest_data_as_of || x.data_as_of || x.partition_key || '--'), x.is_stale ? '陈旧：' + analyticsEsc(x.stale_reason) : '正常', analyticsNum(x.row_count)]; }))) +
    '<div class="analytics-grid-2">' + analyticsSection('质量问题', analyticsTable(['数据集', '状态', '级别', '数量'], (data.quality || []).map(function (x) { return [analyticsEsc(analyticsLabel(ANALYTICS_DATASET_LABELS, x.dataset_code, '其他数据集')), analyticsEsc(analyticsLabel(ANALYTICS_QUALITY_STATUS_LABELS, x.status, analyticsLabel(ANALYTICS_STATUS_LABELS, x.status, '其他状态'))), analyticsEsc(analyticsLabel(ANALYTICS_SEVERITY_LABELS, x.severity, '其他级别')), analyticsNum(x.count)]; }))) + analyticsSection('任务槽位', analyticsTable(['状态', '数量'], (data.jobs || []).map(function (x) { return [analyticsEsc(analyticsLabel(ANALYTICS_STATUS_LABELS, x.status, '其他状态')), analyticsNum(x.count)]; }))) + '</div>' +
    '<div class="analytics-grid-2">' + analyticsSection('待处理告警', analyticsTable(['状态', '级别', '数量'], (data.alerts || []).map(function (x) { return [analyticsEsc(analyticsLabel(ANALYTICS_STATUS_LABELS, x.status, '其他状态')), analyticsEsc(analyticsLabel(ANALYTICS_SEVERITY_LABELS, x.severity, '其他级别')), analyticsNum(x.count)]; }))) + analyticsSection('预算预警（当前窗口，使用率≥80%）', analyticsTable(['来源', '接口', '凭据', '窗口', '预算上限', '已消耗', '剩余', '使用率', '风险'], budgetRows, '当前没有达到预警阈值的预算')) + '</div>' +
    analyticsSection('当前已触发的接口保护（暂停请求）', analyticsTable(['来源', '接口', '状态', '触发时间', '预计恢复', '触发原因', '触发详情', '影响范围'], circuitRows, '当前没有触发接口保护')) +
    '<details class="analytics-legend-details"><summary>查看指标口径与预算保护说明</summary><div class="analytics-legend-body">' +
    analyticsSection('预算与接口保护指标说明', analyticsTable(['指标', '含义'], [
      ['预算上限', '当前来源、接口、凭据在该分钟或当天允许的最大外部调用次数。'],
      ['已消耗', '当前预算窗口已经使用的外部调用次数。'],
      ['剩余', '预算上限减去已消耗，最低显示为 0；为 0 表示当前窗口已用尽。'],
      ['使用率/风险', '达到 80% 列入预警，达到 90% 标记高风险，达到 100% 表示已用尽。'],
      ['接口保护（熔断）', '某个外部接口连续报错（限流、额度用尽、参数或权限异常）时，系统暂时停止再请求它，避免拖慢全站；表中只列出还没恢复的记录。'],
      ['触发时间 / 预计恢复', '触发时间是系统第一次暂停该接口的时间；预计恢复是允许再次试探的时间。到达时间后，下次真正调用该接口会自动试一次，成功就自动解除保护；如果此后一直没有调用，记录会一直留到下次调用。'],
      ['触发原因', '额度已用尽 = 上游明确提示该接口当前周期额度用完；访问频率过高 = 上游限流；认证失败/权限不足 = 凭据或接口权限异常；网络错误/请求超时 = 上游没有正常响应。'],
      ['触发详情 / 影响范围', '触发详情是上游返回的原始说明；影响范围只限这一行写明的来源和接口，其他来源和接口不受影响，也不会让全站停摆。']
    ])) +
    analyticsSection('数据健康指标说明', analyticsTable(['指标', '含义'], [
      ['事件数', '选定时间范围内收到的匿名统计事件总量，不等于访问人数。'],
      ['无访客标识', '没有有效匿名访客标识的事件数量，数值较高通常表示统计身份未成功建立。'],
      ['游客事件', '未登录用户产生的统计事件数量；登录用户另按登录身份统计。'],
      ['内部事件', '被系统识别为管理员、测试或内部访问的事件数量。'],
      ['采样行数', '选定时间范围内保存的应用服务层和网关层分钟运行采样行数。'],
      ['最早日期/最新日期', '表示该数据集已发布数据分区覆盖的时间范围；最新日期不是今天日期。'],
      ['最新分区行数', '对应数据集最新发布分区中的记录数量，不代表全库总行数。'],
      ['可转债主档只数', '与「上市可转债列表」同一口径：该交易日有行情、仍在市、公募、生命周期可判定的转债只数；不含定向/私募、已退市老债，也不含行情源给已摘牌债返回的冻结行（成交量 0）。'],
      ['质量问题/告警数量', '当前仍记录的异常或待处理事项数量，不是访问量。'],
      ['预算调用/上限', '当前周期已使用的外部接口调用次数与保护上限。'],
      ['常规耗时 / 慢请求耗时线', '常规耗时是一半请求不超过的响应时间；慢请求耗时线是 95% 请求不超过的响应时间，单位为毫秒。'],
      ['慢请求数（≥1秒）/ 慢请求分布', '慢请求数把 1 秒及以上的请求合并计数；慢请求分布再把它们按 1–2、2–3、3–5、5–10、10–30、30 秒以上互斥区间分别计数，区间上界就是每段的最大耗时。旧采样只有“≥1秒”粗桶，无法再细分，单列显示，不和新细桶混算。'],
      ['样本行数 / 样本缺失率', '样本行数是该服务层在统计范围内实际落库的分钟采样行数；样本缺失率是其中解析不完整（漏行）的占比，数值越高说明该层采样有缺口，耗时结论要打折看。'],
      ['访问过快拦截 / 服务报错', '访问过快拦截是因请求过密被限流拦截（HTTP 429）的请求数；服务报错是服务器异常响应（HTTP 5xx）的请求数，不等于用户数，也不代表当前仍在出错。'],
      ['服务报错按接口汇总', '把选定时间内（含已修复的历史记录）的 5xx 按接口归到一行，给出次数、最早和最近发生时间；常见来源为接口查询超时、非法地址探测或数据缺失导致的代码异常，可据此逐项定位。']
    ])) +
    '</div></details>';
}

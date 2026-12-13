// ============================================================
// utils.js – 纯工具函数（无 DOM 依赖）
// 注意: recognizeCode 委托全局 classifyCode（见 /js/code-classify.js），
//       该脚本须在 utils.js 之前加载（见 index.html）。
// ============================================================

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function appChartTooltip(options) {
  return Object.assign({
    backgroundColor: 'rgba(31,35,41,.96)',
    titleColor: '#ffffff',
    bodyColor: '#e5e7eb',
    borderColor: '#4b5563',
    borderWidth: 1,
    cornerRadius: 8,
    padding: 12,
    titleFont: { size: 13, weight: '600' },
    bodyFont: { size: 12 },
  }, options || {});
}

// ===== 金额/数量分组位数（线上反馈 #130）=====
// 个人中心「金额显示设置」可选千分位（3，默认）或万分位（4），影响全站金额与数量展示。
// 只决定整数部分怎么打逗号，不改变任何数值、计算或接口返回。
var AMOUNT_GROUP_STORAGE_KEY = 'portfolio.amountGroupSize';
var amountGroupSize = 3;
(function initAmountGroupSize() {
  try {
    var saved = Number(window.localStorage.getItem(AMOUNT_GROUP_STORAGE_KEY));
    if (saved === 3 || saved === 4) amountGroupSize = saved;
  } catch (e) { /* 隐私模式等读不到 localStorage 时保持默认千分位 */ }
})();

function getAmountGroupSize() { return amountGroupSize === 4 ? 4 : 3; }

// 设置分组位数：只写本地缓存，服务端保存由调用方负责；返回实际生效值
function setAmountGroupSize(size) {
  var next = Number(size) === 4 ? 4 : 3;
  amountGroupSize = next;
  try { window.localStorage.setItem(AMOUNT_GROUP_STORAGE_KEY, String(next)); } catch (e) {}
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('site:display-pref-changed', { detail: { amountGroupSize: next } }));
    }
  } catch (e) {}
  return next;
}

// 整数串按当前设置分组（3=千分位 1,234,567；4=万分位 123,4567）
function groupDigits(intStr) {
  var size = getAmountGroupSize();
  var out = '';
  for (var i = 0; i < intStr.length; i++) {
    if (i > 0 && (intStr.length - i) % size === 0) out += ',';
    out += intStr[i];
  }
  return out;
}

// 通用金额/数量格式化：保留 digits 位小数并按当前设置分组（返回纯文本，不带货币符号）
// opts.trimZeros=true 时去掉小数尾随零，用于替代原来的 toLocaleString 行为，避免顺带改变显示位数
function fmtGroupedNumber(value, digits, opts) {
  var num = Number(value);
  if (!Number.isFinite(num)) return '—';
  var d = digits == null ? 2 : Math.max(0, Math.min(6, Number(digits) || 0));
  var negative = num < 0;
  var fixed = Math.abs(num).toFixed(d);
  if (opts && opts.trimZeros && d > 0) fixed = fixed.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  var parts = fixed.split('.');
  var text = groupDigits(parts[0]) + (parts.length > 1 ? '.' + parts[1] : '');
  return (negative ? '-' : '') + text;
}

var CURRENCY_SYMBOLS = {
  CNY: '¥',
  RMB: '¥',
  HKD: 'HK$',
  USD: 'US$',
};

function currencySymbolOf(code) {
  if (!code) return '¥';
  var key = String(code).trim().toUpperCase();
  return CURRENCY_SYMBOLS[key] || (key === '¥' || key === 'HK$' || key === 'US$' ? key : '¥');
}

function fmtCurrency(n, symbol) {
  if (n === null || n === undefined || n === '') return '—';
  var sym = symbol == null ? '¥' : String(symbol);
  var num = Number(n);
  if (!Number.isFinite(num)) return '—';
  var sign = num < 0 ? '-' : '';
  var abs = Math.abs(num);
  var totalCents = Math.round(abs * 100);
  var intPart = Math.floor(totalCents / 100);
  var decPart = totalCents % 100;
  return sign + sym + groupDigits(String(intPart)) + '.' + (decPart < 10 ? '0' : '') + decPart;
}

function fmtMoney(n, currencyCode) {
  if (n === null || n === undefined || n === '') return '—';
  return fmtCurrency(n, currencySymbolOf(currencyCode));
}

function fmt(n) {
  if (n === null || n === undefined || n === '') return '—';
  var num = Number(n);
  if (!Number.isFinite(num)) return '—';
  var sign = num < 0 ? '-' : '';
  var abs = Math.abs(num);
  // 精确到分，避免浮点精度问题（如 17.15*14000 → 240099.99999999997）
  var totalCents = Math.round(abs * 100);
  var intPart = Math.floor(totalCents / 100);
  var decPart = totalCents % 100;
  var intStr = String(intPart);
  // 分组位数跟随个人中心「金额显示设置」（默认千分位，可选万分位）
  return sign + '¥' + groupDigits(intStr) + '.' + String(decPart).padStart(2, '0');
}

// ===== Item 02：按登录主体隔离的个人资产隐私状态与统一格式化 =====
var PRIVACY_LEGACY_KEY = 'portfolio.statsHidden';
var PRIVACY_PREFIX = 'portfolio.statsHidden:';
var _privacySessionFallback = Object.create(null);

function resolvePrivacyIdentity(explicitIdentity) {
  if (explicitIdentity !== undefined && explicitIdentity !== null && String(explicitIdentity).trim() !== '') {
    return String(explicitIdentity).trim();
  }
  if (typeof window !== 'undefined') {
    if (window.SiteAuth && typeof window.SiteAuth.getAccountIdentity === 'function') {
      var id = window.SiteAuth.getAccountIdentity();
      if (id) return String(id).trim();
    }
    if (typeof window.accountIdentity === 'string' && window.accountIdentity.trim()) {
      return window.accountIdentity.trim();
    }
  }
  return '';
}

function privacyStorageKey(identity) {
  var id = resolvePrivacyIdentity(identity);
  return id ? (PRIVACY_PREFIX + id) : '';
}

function readPrivacy(identity) {
  var key = privacyStorageKey(identity);
  if (!key) {
    // 未确认身份时默认遵循旧键保守隐藏（仅当旧键为 '1'）
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(PRIVACY_LEGACY_KEY) === '1') return true;
    } catch (_) {}
    return _privacySessionFallback.__anon === true;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      var scoped = localStorage.getItem(key);
      if (scoped === '1') return true;
      if (scoped === '0') return false;
      // 首次进入该主体时仅保守继承旧键 '1'；旧键 '0' 不覆盖已有或默认策略
      if (localStorage.getItem(PRIVACY_LEGACY_KEY) === '1') return true;
      return false;
    }
  } catch (_) {}
  return _privacySessionFallback[key] === true;
}

function setPrivacy(identity, hidden) {
  var flag = Boolean(hidden);
  var id = resolvePrivacyIdentity(identity);
  var key = id ? (PRIVACY_PREFIX + id) : '';
  if (key) {
    _privacySessionFallback[key] = flag;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, flag ? '1' : '0');
    } catch (_) {}
  } else {
    _privacySessionFallback.__anon = flag;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(PRIVACY_LEGACY_KEY, flag ? '1' : '0');
    } catch (_) {}
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('site:privacy-changed', { detail: { identity: id, hidden: flag } }));
    }
  } catch (_) {}
  return flag;
}

function formatPersonalValue(value, options) {
  var opts = options || {};
  var isPersonal = opts.personal !== false;
  if (isPersonal && readPrivacy(opts.identity)) {
    return opts.mask || '****';
  }
  if (value === null || value === undefined || value === '') return opts.emptyText || '—';
  var kind = opts.kind || 'currency';
  if (kind === 'qty' || kind === 'quantity') {
    var digits = opts.digits !== undefined ? opts.digits : null;
    if (digits !== null) return fmtGroupedNumber(value, digits, { trimZeros: opts.trimZeros !== false });
    return fmtQty(value);
  }
  if (kind === 'number') {
    return fmtGroupedNumber(value, opts.digits != null ? opts.digits : 2, opts);
  }
  var symbol = opts.symbol !== undefined ? opts.symbol : currencySymbolOf(opts.currency);
  return fmtCurrency(value, symbol);
}

// 跨标签页监听同一主体的隐私开关同步
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', function (ev) {
    if (!ev || !ev.key) return;
    var curKey = privacyStorageKey();
    if (curKey && ev.key === curKey) {
      try {
        window.dispatchEvent(new CustomEvent('site:privacy-changed', {
          detail: { identity: resolvePrivacyIdentity(), hidden: ev.newValue === '1', crossTab: true },
        }));
      } catch (_) {}
    }
  });
}

// ===== Item 11：统一数据状态模型与展示组件 =====
var DATA_STATUS_LABELS = {
  ready: '已核验',
  realtime: '实时',
  close: '收盘',
  estimated: '估算',
  partial: '部分数据',
  stale: '旧快照',
  unavailable: '暂不可用',
};

function renderDataStatusBar(model, options) {
  var m = model || {};
  var opts = options || {};
  var state = String(m.state || 'ready');
  var badgeLabel = opts.label || DATA_STATUS_LABELS[state] || '已核验';
  var parts = [];
  if (m.asOfDate) parts.push('业务日 ' + escapeHtml(String(m.asOfDate).slice(0, 10)));
  if (m.source) parts.push('来源 ' + escapeHtml(String(m.source)));
  if (state === 'partial' && Array.isArray(m.missing) && m.missing.length) {
    parts.push('缺 ' + m.missing.length + ' 项');
  }
  if (state === 'stale' && m.reasonCode) {
    parts.push('原因 ' + escapeHtml(String(m.reasonCode)));
  }
  var detailLines = [];
  if (m.asOfDate) detailLines.push('数据所属日：' + escapeHtml(String(m.asOfDate)));
  if (m.publishedAt) detailLines.push('发布时间：' + escapeHtml(String(m.publishedAt)));
  if (m.updatedAt && m.updatedAt !== m.asOfDate) detailLines.push('更新时间：' + escapeHtml(String(m.updatedAt)));
  if (m.source) detailLines.push('数据来源：' + escapeHtml(String(m.source)));
  if (m.methodology) detailLines.push('口径说明：' + escapeHtml(String(m.methodology)));
  if (Array.isArray(m.missing) && m.missing.length && !readPrivacy()) {
    detailLines.push('缺失范围：' + escapeHtml(m.missing.slice(0, 10).join('、')));
  } else if (Array.isArray(m.missing) && m.missing.length) {
    detailLines.push('缺失范围：共 ' + m.missing.length + ' 项（隐私模式已隐藏明细）');
  }
  var summaryText = parts.join(' · ');
  var detailHtml = detailLines.length
    ? '<details class="data-status-details"><summary>口径与来源</summary><div class="data-status-meta">' + detailLines.join('<br>') + '</div></details>'
    : '';
  return '<div class="data-status-bar data-status-' + escapeHtml(state) + '" data-state="' + escapeHtml(state) + '">' +
    '<span class="data-status-badge">' + escapeHtml(badgeLabel) + '</span>' +
    (summaryText ? '<span class="data-status-summary">' + summaryText + '</span>' : '') +
    detailHtml +
    '</div>';
}

if (typeof window !== 'undefined') {
  window.SitePrivacy = {
    resolveIdentity: resolvePrivacyIdentity,
    readPrivacy: readPrivacy,
    setPrivacy: setPrivacy,
    formatPersonalValue: formatPersonalValue,
  };
  window.SiteDataStatus = {
    LABELS: DATA_STATUS_LABELS,
    renderBar: renderDataStatusBar,
  };
}

function fmtQty(n) {
  var num = Number(n);
  if (isNaN(num) || num === 0) return '0';
  var intStr = String(Math.floor(Math.abs(num)));
  return (num < 0 ? '-' : '') + groupDigits(intStr);
}

function fmtPct(n) {
  return (n * 100).toFixed(2) + '%';
}

// 全局数字/百分比格式器唯一定义（2026-10-21 审查 R-17：bond-cycle/bond-valuation/arbitrage
// 曾各自覆盖全局 num/pctv，页面格式取决于脚本加载顺序，且 d=0 会被 d||2 误当成 2 位小数）
function num(v, d) {
  if (v == null || !isFinite(v)) return '—';
  return Number(v).toFixed(d == null ? 2 : d);
}

function pctv(v, d) {
  if (v == null || !isFinite(v)) return '—';
  return num(Number(v), d == null ? 2 : d) + '%';
}

function recognizeCode(code, name) {
  // 委托单一分类函数（public/js/code-classify.js，前后端共用）
  var c = classifyCode(code, name);
  return c ? { type: c.type, market: c.marketLabel || '', subtype: c.subtype } : null;
}

function getMarketValue(pos) {
  var mv = (pos.price || 0) * (pos.quantity || 0);
  var isHk = (typeof classifyCode !== 'undefined' && classifyCode.isHkMarketOrSubtype)
    ? classifyCode.isHkMarketOrSubtype(pos)
    : (pos.market === '港股' || pos.subtype === '港股');
  if (isHk) { var rate = data.hkRate || 0.868; mv = mv * rate; }
  return mv;
}

function getSystemPositionValue() {
  return (data.positions || []).reduce(function(total, pos) {
    return total + getMarketValue(pos);
  }, 0);
}

// 券商导入锚点只保存账户级持仓总值。导入日按行情增量更新；次日起使用系统绝对持仓市值，
// 避免页面继续使用加载时的旧 authoritativeTotalAsset 或长期保留导入口径差异。
function applyAuthoritativeMarketDelta(previousSystemPositionValue) {
  if (data.authoritativePositionValue == null) return;
  var previous = Number(previousSystemPositionValue);
  var current = getSystemPositionValue();
  var authoritativePosition = Number(data.authoritativePositionValue);
  if (!Number.isFinite(previous) || !Number.isFinite(current) || !Number.isFinite(authoritativePosition)) return;
  // 导入日保持券商总值并叠加当日行情变化；次日起直接采用系统绝对持仓市值，不延续导入差额。
  data.authoritativePositionValue = data.totalAssetSource === 'broker_exact'
    ? authoritativePosition + current - previous
    : current;
  var authoritativeCash = data.authoritativeCash != null ? Number(data.authoritativeCash) : Number(data.cash);
  if (!Number.isFinite(authoritativeCash)) authoritativeCash = 0;
  data.authoritativeTotalAsset = data.authoritativePositionValue + authoritativeCash;
}

function calcSummary() {
  if (!data || !Array.isArray(data.positions)) {
    return { total: 0, equityVal: 0, debtVal: 0, cash: 0, equityPct: 0, debtPct: 0, cashPct: 0 };
  }
  var equityVal = 0, debtVal = 0, cashPosVal = 0;
  data.positions.forEach(function(p) {
    var mv = getMarketValue(p);
    if (p.type === '股权') equityVal += mv;
    else if (p.type === '现金') cashPosVal += mv;
    else debtVal += mv;
  });
  var cash = (Number(data.cash) || 0) + cashPosVal;
  // 权威券商导入后：导入日使用券商账户级持仓总值，次日起使用系统绝对持仓市值；
  // 现金始终从最近导入余额按后续账本续算。
  var total = (data.authoritativeTotalAsset != null)
    ? (Number(data.authoritativeTotalAsset) || 0)
    : ((data.authoritativePositionValue != null)
      ? (Number(data.authoritativePositionValue) || 0) + cash - cashPosVal
      : equityVal + debtVal + cash);
  return { total: total, equityVal: equityVal, debtVal: debtVal, cash: cash,
    equityPct: total > 0 ? equityVal / total : 0,
    debtPct: total > 0 ? debtVal / total : 0,
    cashPct: total > 0 ? cash / total : 0 };
}

function getMarketTag(mk) {
  var m = String(mk || '').trim();
  if (!m) return '<span class="u-c-muted">-</span>';
  var map = {
    '沪市': '<span class="tag tag-a">沪市</span>',
    '深市': '<span class="tag tag-a">深市</span>',
    '京市': '<span class="tag tag-a">京市</span>',
    '港股': '<span class="tag tag-hk">港股</span>',
    '美股': '<span class="tag tag-us">美股</span>',
  };
  return map[m] || '<span class="tag">' + escapeHtml(m) + '</span>';
}

function getSubtypeTag(st) {
  var norm = (typeof classifyCode !== 'undefined' && classifyCode.normalizeSubtype) ? classifyCode.normalizeSubtype(st) : st;
  var map = {
    '股票': '<span class="tag tag-a">股票</span>',
    '可转债': '<span class="tag tag-cb">可转债</span>',
    '信用债': '<span class="tag tag-bond">信用债</span>',
    'ETF': '<span class="tag tag-etf">ETF</span>',
    'LOF': '<span class="tag tag-etf">LOF</span>',
    '债券基金': '<span class="tag tag-bond">债券基金</span>',
    '场外基金': '<span class="tag tag-etf">场外基金</span>',
    '现金': '<span class="tag tag-cash">现金</span>',
  };
  return map[norm] || '<span class="tag">' + escapeHtml(norm || '-') + '</span>';
}

function getTypeTag(type) {
  if (type === '股权') return '<span class="tag tag-equity">股权</span>';
  if (type === '现金') return '<span class="tag tag-cash">现金</span>';
  return '<span class="tag tag-debt">债权</span>';
}

function getTypeTagClass(type) {
  if (type === '股权') return 'tag-equity';
  if (type === '现金') return 'tag-cash';
  return 'tag-debt';
}

function getSubtypeColor(st) {
  var norm = (typeof classifyCode !== 'undefined' && classifyCode.normalizeSubtype) ? classifyCode.normalizeSubtype(st) : st;
  var map = { '股票': '#d93025', '沪市': '#d93025', '深市': '#ef6c00', '京市': '#2e7d32', '港股': '#7b1fa2', '美股': '#283593', '可转债': '#00838f', '信用债': '#3f51b5', 'ETF': '#c62828', 'LOF': '#ad1457', '债券基金': '#3f51b5', '场外基金': '#6a1b9a', '现金': '#2e7d32' };
  return map[norm] || map[st] || '#666';
}

function sortArrow(col) {
  if (sortState.col !== col) return '';
  return '<span class="biz-sort-indicator" aria-hidden="true">' + (sortState.dir === 'asc' ? '▲' : '▼') + '</span>';
}

// ===================== 交易时间判断 =====================
// A股/可转债: 周一至五 9:30-11:30, 13:00-15:00
// 港股: 周一至五 9:30-12:00, 13:00-16:00

// 法定节假日（A股休市，来源：上交所2026全年休市安排公告）。
// ⚠️ 每年需更新：把下一年的休市日期补进对应集合（周末已自动处理，这里只列法定假日）。
// 格式 YYYY-MM-DD。2026 已按官方公告录入；同步覆盖沪港通/深港通下的港股通休市日。
var CN_HOLIDAYS = (function () {
  var list = [
    // 元旦 1/1-1/3（1/4 周日周末）
    '2026-01-01', '2026-01-02', '2026-01-03',
    // 春节 2/15-2/23（2/14、2/28 周六周末）
    '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
    '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
    // 清明节 4/4-4/6（4/4 周六）
    '2026-04-04', '2026-04-05', '2026-04-06',
    // 劳动节 5/1-5/5（5/9 周六周末）
    '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
    // 端午节 6/19-6/21
    '2026-06-19', '2026-06-20', '2026-06-21',
    // 中秋节 9/25-9/27（9/20 周日周末）
    '2026-09-25', '2026-09-26', '2026-09-27',
    // 国庆节 10/1-10/7（10/10 周六周末）
    '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05',
    '2026-10-06', '2026-10-07'
  ];
  return new Set(list);
})();

// 是否为 A股法定休市日（与周末并列，供 isMarketOpen 判断）
function isCnHoliday(dateStr) {
  if (!dateStr) return false;
  return CN_HOLIDAYS.has(dateStr);
}

var marketStateSnapshot = null;

// 刷新入口已迁至 js/presenters/utils-presenter.js（refreshMarketStateSnapshot，批次4 View／Presenter 分离）

function marketForPosition(position) {
  if (!position) return 'CN';
  var isHk = (typeof classifyCode !== 'undefined' && classifyCode.isHkMarketOrSubtype)
    ? classifyCode.isHkMarketOrSubtype(position)
    : (position.market === '港股' || position.subtype === '港股');
  return (isHk || String(position.quoteCurrency || '').toUpperCase() === 'HKD') ? 'HK' : 'CN';
}

function holdingMarketStates() {
  var markets = {};
  var positions = typeof data !== 'undefined' && data && Array.isArray(data.positions) ? data.positions : [];
  positions.filter(function (position) { return Number(position.quantity) !== 0; }).forEach(function (position) {
    markets[marketForPosition(position)] = marketStateSnapshot && marketStateSnapshot.markets
      ? marketStateSnapshot.markets[marketForPosition(position)] : null;
  });
  return markets;
}

function isHkMarketTradingNow() {
  var hk = marketStateSnapshot && marketStateSnapshot.businessDate === todayCN() && marketStateSnapshot.markets && marketStateSnapshot.markets.HK;
  return hk ? hk.isTradingNow === true : false;
}

function isHkRealtimeRefreshAllowed() {
  var hk = marketStateSnapshot && marketStateSnapshot.businessDate === todayCN() && marketStateSnapshot.markets && marketStateSnapshot.markets.HK;
  return Boolean(hk && (hk.status === 'unknown' || (hk.status === 'open' && hk.isTradingNow === true)));
}

function isMarketOpen() {
  var states = holdingMarketStates();
  var known = Object.keys(states);
  if (known.length && known.every(function (market) { return states[market] && states[market].businessDate === todayCN(); })) {
    return known.some(function (market) { return states[market].isTradingNow === true; });
  }
  var now = new Date();
  var day = new Date(todayCN() + 'T00:00:00Z').getUTCDay();
  if (day === 0 || day === 6) return false; // 周末休市
  if (isCnHoliday(todayCN())) return false; // 法定节假日休市
  var parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  var clock = {};
  parts.forEach(function (item) { clock[item.type] = item.value; });
  var t = Number(clock.hour) * 100 + Number(clock.minute);
  var aShareOpen = (t >= 930 && t < 1130) || (t >= 1300 && t < 1500);
  var hkOpen = (t >= 930 && t < 1200) || (t >= 1300 && t < 1600);
  // 根据持仓判断需要何种市场
  if (typeof data !== 'undefined' && data && data.positions) {
    var hasHK = data.positions.some(function(p) { return p.subtype === '港股'; });
    var hasAShare = data.positions.some(function(p) { return p.subtype !== '港股'; });
    if (hasHK && hasAShare) return aShareOpen || hkOpen;
    if (hasHK) return hkOpen;
  }
  return aShareOpen;
}

// ===================== 部署相关（子目录 + 时区） =====================

// 子目录部署：在 index.html / login.html 的 <meta name="base-url" content="/sub"> 设置前缀
// 留空表示部署在域名根目录（默认）
var BASE_URL = (function () {
  var m = document.querySelector('meta[name="base-url"]');
  return (m && m.content) ? m.content : '';
})();

// 给接口路径加上部署前缀（如 /sub/api/me）
function api(path) { return BASE_URL + path; }

// 东八区（北京时间）日期 YYYY-MM-DD
// 避免服务器时区非东八区时，净值日期 / 交易日期差一天（尤其凌晨）
function todayCN() {
  return CoreDate.todayInZone('Asia/Shanghai');
}

// 行情时间统一换算为北京时间日期，收盘价只能写入它实际所属的交易日。
function quoteDateCN(value) {
  if (!value) return null;
  var date = new Date(value);
  if (isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function isTradingDateCN(dateStr) {
  var match = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  var year = Number(match[1]), month = Number(match[2]), dayOfMonth = Number(match[3]);
  var date = new Date(Date.UTC(year, month - 1, dayOfMonth));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== dayOfMonth) return false;
  var weekday = date.getUTCDay();
  return weekday >= 1 && weekday <= 5 && !isCnHoliday(dateStr);
}

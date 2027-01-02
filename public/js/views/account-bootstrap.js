// 主站账户会话引导、摘要/持仓状态机与深链初始化（2026-12-28 Items 07 & 11 拆分自 public/index.html）
// ============== 数据层（服务端API） ==============
let data = null;
let accounts = [];
let currentAccount = '默认账户';
// 暴露当前账户给其他脚本（顶层 let 不在 window 上，position-comparison.js 等独立文件需经 window 读取）
window.currentAccount = currentAccount;
let priceChangeMap = {};
let previousPriceMap = {};  // 真实昨收价（来自 daily_prices），用于精确拆分股价影响
const PRICE_CACHE = {};
let indexData = {};
let returnsPeriod = 30;
// username / myProfile 已迁至 js/session.js（保留全局 var，供其他脚本直接引用）

// 登录态与认证已迁至 js/session.js（checkAuth / renderTopUser / logout）

// 顶部右侧头像渲染已迁至 js/session.js（renderTopUser）

// 一级页面切换 switchMain 已迁至 js/navigation.js（FRONT-01 拆分，第一期）

function mergeChangelogByDate(list) {
  var merged = [];
  var byDate = {};
  (list || []).forEach(function(item) {
    var date = item.date || '';
    if (!byDate[date]) {
      byDate[date] = { date: date, version: item.version || '', items: [] };
      merged.push(byDate[date]);
    }
    (item.items || []).forEach(function(text) {
      if (byDate[date].items.indexOf(text) === -1) byDate[date].items.push(text);
    });
  });
  merged.forEach(function(day) {
    day.items.sort(function(a, b) {
      var ma = /^(新增|优化|修复)[:：]/.exec(a || '');
      var mb = /^(新增|优化|修复)[:：]/.exec(b || '');
      var ra = ma ? (ma[1] === '新增' ? 0 : ma[1] === '优化' ? 1 : 2) : 1;
      var rb = mb ? (mb[1] === '新增' ? 0 : mb[1] === '优化' ? 1 : 2) : 1;
      return ra - rb;
    });
  });
  return merged;
}

// 版本记录正文读取已迁至 js/feedback.js（反馈 → 版本更新）；本文件保留 mergeChangelogByDate 供其复用。

// 修改密码折叠/展开
function togglePwdCard() {
  const body = document.getElementById('pwd-body');
  const arrow = document.getElementById('pwd-arrow');
  if (!body || !arrow) return;
  const isOpen = body.style.display !== 'none';
  body.style.display = isOpen ? 'none' : 'block';
  arrow.textContent = isOpen ? '▶' : '▼';
}

// 主导航绑定 / 页面切换 / URL 同步 已迁至 js/navigation.js（FRONT-01 拆分，第一期）
// setupMainNav / switchMain / goHoldings 同处，调用入口保持不变

// 加载个人中心资料
async function loadProfile() {
  try {
    const r = await window.siteApi.fetchResponse(api('/api/profile'));
    if (!r.ok) return;
    const p = await r.json();
    myProfile = Object.assign({}, myProfile, p);
    const av = document.getElementById('profile-avatar');
    if (av) av.src = p.avatar || '';
    const nick = document.getElementById('profile-nickname');
    if (nick) nick.value = p.nickname || '';
    const bio = document.getElementById('profile-bio');
    if (bio) bio.value = p.bio || '';
    const email = document.getElementById('profile-email');
    if (email) email.value = p.email || '';
    const pu = document.getElementById('profile-username');
    if (pu) pu.textContent = '@' + p.username;
    const iu = document.getElementById('info-username');
    if (iu) iu.textContent = p.username;
    const ip = document.getElementById('info-phone');
    if (ip) ip.textContent = p.phone || '未登记';
    const im = document.getElementById('info-membership');
    if (im) {
      const exps = (myProfile && myProfile.roleExpirations) || {};
      const roles = (myProfile && myProfile.roles) || [];
      if (roles.indexOf('custom.paid_member') >= 0) {
        const expTs = exps['custom.paid_member'];
        if (expTs) {
          const expDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(expTs));
          im.textContent = '付费会员（有效期至 ' + expDay + '）';
        } else {
          im.textContent = '付费会员（长期有效）';
        }
      } else {
        im.textContent = '普通用户';
      }
    }
    const il = document.getElementById('info-lastlogin');
    if (il) il.textContent = p.last_login ? String(p.last_login).replace('T', ' ').slice(0, 19) : '—';
    const list = document.getElementById('profile-accounts');
    if (list) {
      const accts = (p.accounts || []);
      list.innerHTML = accts.length
        ? accts.map(function (a) { return '<div class="profile-acct">' + escapeHtml(a) + '</div>'; }).join('')
        : '<div class="acct-empty">暂无账户</div>';
    }
    loadAmountGroupPreference();
    loadAnalyticsPreference();
    if (typeof loadProfileApiTokens === 'function') loadProfileApiTokens();
  } catch (e) {}
}

// 金额显示设置（线上反馈 #130）：先用本地缓存决定首屏分组，登录后用服务端值校准
function paintAmountGroupChoice() {
  const size = String(getAmountGroupSize());
  document.querySelectorAll('input[name="amount-group"]').forEach(function (el) {
    el.checked = el.value === size;
  });
  const state = document.getElementById('display-group-state');
  if (state) state.textContent = size === '4' ? '当前：万分位' : '当前：千分位';
  const liveSample = document.getElementById('display-group-live-sample');
  if (liveSample) {
    liveSample.textContent = size === '4'
      ? '当前实时示例：¥1,2345.67（12345.67 元，每 4 位分隔） · ¥123,4567.89'
      : '当前实时示例：¥12,345.67（12345.67 元，每 3 位分隔） · ¥1,234,567.89';
  }
}

async function loadAmountGroupPreference() {
  paintAmountGroupChoice();
  try {
    const r = await window.siteApi.get('/api/profile/display', { cache: 'no-store' });
    const size = r && r.ok && r.payload ? Number(r.payload.amountGroupSize) : NaN;
    if (size === 3 || size === 4) setAmountGroupSize(size);
  } catch (e) { /* 读不到就沿用本地缓存或默认千分位 */ }
  paintAmountGroupChoice();
}

async function changeAmountGroupSize(size) {
  const next = setAmountGroupSize(size);
  paintAmountGroupChoice();
  // 立即按新格式重绘当前页；其他栏目切过去时同样按新设置渲染
  try { if (typeof renderAll === 'function') renderAll(); } catch (e) {}
  try {
    const r = await window.siteApi.put('/api/profile/display', { amountGroupSize: next });
    if (!r || !r.ok) {
      showToast((r && r.payload && r.payload.error) || '保存失败，请稍后重试');
      return;
    }
    showToast(next === 4 ? '已切换为万分位' : '已切换为千分位');
  } catch (e) {
    showToast('保存失败：' + (e.message || e));
  }
}

document.addEventListener('change', function (event) {
  const input = event.target;
  if (!input) return;
  if (input.name === 'amount-group') {
    const size = Number(input.value);
    if (size === 3 || size === 4) changeAmountGroupSize(size);
  } else if (input.id === 'analytics-account-opt-out') {
    updateAccountAnalyticsOptOut(Boolean(input.checked));
  } else if (input.id === 'analytics-browser-opt-out') {
    updateBrowserAnalyticsOptOut(Boolean(input.checked));
  }
});

async function loadAnalyticsPreference() {
  const accBox = document.getElementById('analytics-account-opt-out');
  const broBox = document.getElementById('analytics-browser-opt-out');
  const stateEl = document.getElementById('analytics-pref-state');
  const browserOut = window.SiteTelemetry && typeof window.SiteTelemetry.isBrowserOptedOut === 'function'
    ? window.SiteTelemetry.isBrowserOptedOut() : false;
  if (broBox) broBox.checked = browserOut;
  try {
    const r = await window.siteApi.get('/api/profile/analytics-preference', { cache: 'no-store' });
    if (r && r.ok && r.payload) {
      const accountOut = Boolean(r.payload.analyticsOptOut);
      if (accBox) accBox.checked = accountOut;
      if (window.SiteTelemetry && typeof window.SiteTelemetry.applyAccountOptOut === 'function') {
        window.SiteTelemetry.applyAccountOptOut(accountOut, r.payload.analyticsPrefVersion);
      }
      if (stateEl) {
        stateEl.textContent = (accountOut || browserOut) ? '当前：已关闭非必要使用分析' : '当前：已启用';
      }
    }
  } catch (_) {
    if (stateEl) stateEl.textContent = browserOut ? '当前：本浏览器已关闭' : '当前：未读取到账号偏好';
  }
}

async function updateAccountAnalyticsOptOut(optOut) {
  const stateEl = document.getElementById('analytics-pref-state');
  try {
    const r = await window.siteApi.put('/api/profile/analytics-preference', { analyticsOptOut: Boolean(optOut) });
    if (!r || !r.ok) {
      showToast((r && r.payload && r.payload.error) || '更新统计设置失败');
      loadAnalyticsPreference();
      return;
    }
    const nextOut = Boolean(r.payload && r.payload.analyticsOptOut);
    if (window.SiteTelemetry && typeof window.SiteTelemetry.applyAccountOptOut === 'function') {
      window.SiteTelemetry.applyAccountOptOut(nextOut, r.payload && r.payload.analyticsPrefVersion);
    }
    if (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function') {
      window.SiteAuth.refreshProfile({ forceNew: true, reason: 'analytics_opt_out' });
    }
    if (stateEl) {
      const broOut = window.SiteTelemetry && window.SiteTelemetry.isBrowserOptedOut ? window.SiteTelemetry.isBrowserOptedOut() : false;
      stateEl.textContent = (nextOut || broOut) ? '当前：已关闭非必要使用分析' : '当前：已启用';
    }
    showToast(nextOut ? '已关闭账号级使用分析统计' : '已重新开启使用分析统计（自新访问起生效）');
  } catch (e) {
    showToast('更新统计设置失败：' + (e.message || e));
    loadAnalyticsPreference();
  }
}

function updateBrowserAnalyticsOptOut(optOut) {
  const stateEl = document.getElementById('analytics-pref-state');
  if (window.SiteTelemetry) {
    if (optOut && typeof window.SiteTelemetry.disable === 'function') window.SiteTelemetry.disable();
    else if (!optOut && typeof window.SiteTelemetry.enable === 'function') window.SiteTelemetry.enable();
  }
  const accOut = window.SiteTelemetry && window.SiteTelemetry.isAccountOptedOut ? window.SiteTelemetry.isAccountOptedOut() : false;
  if (stateEl) stateEl.textContent = (optOut || accOut) ? '当前：已关闭非必要使用分析' : '当前：已启用';
  showToast(optOut ? '已仅在本浏览器关闭使用分析' : '已在本浏览器重新开启使用分析');
}

// 保存个人资料（头像取当前 myProfile.avatar，未上传则保留服务端值）
async function saveProfile() {
  const nextEmail = (document.getElementById('profile-email').value || '').trim();
  const oldEmail = (myProfile && myProfile.email || '').trim();
  let currentPassword;
  if (nextEmail.toLowerCase() !== oldEmail.toLowerCase()) {
    currentPassword = await projectPrompt('修改邮箱需要输入当前密码：');
    if (currentPassword === null) return;
  }
  const payload = {
    nickname: (document.getElementById('profile-nickname').value || '').trim(),
    bio: document.getElementById('profile-bio').value,
    avatar: (myProfile && myProfile.avatar) || '',
    email: nextEmail,
    ...(currentPassword ? { currentPassword } : {})
  };
  try {
    const r = await window.siteApi.fetchResponse(api('/api/profile'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const d = await r.json();
    if (!r.ok) { showToast(d.error || '保存失败'); return; }
    showToast('资料已保存');
    const nu1 = document.getElementById('nav-user');
    if (nu1 && payload.nickname) nu1.textContent = payload.nickname;
    renderTopUser({ username: username, nickname: payload.nickname, avatar: payload.avatar });
  } catch (e) { showToast('保存失败，请重试'); }
}

// 修改密码
async function changePwd() {
  const oldP = document.getElementById('pwd-old').value;
  const newP = document.getElementById('pwd-new').value;
  const newP2 = document.getElementById('pwd-new2').value;
  if (!oldP || !newP) { showToast('请填写旧密码和新密码'); return; }
  if (newP.length < 6) { showToast('新密码至少 6 位'); return; }
  if (newP !== newP2) { showToast('两次新密码不一致'); return; }
  try {
    const r = await window.siteApi.fetchResponse(api('/api/profile/password'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPassword: oldP, newPassword: newP })
    });
    const d = await r.json();
    if (!r.ok) { showToast(d.error || '修改失败'); return; }
    showToast('密码已更新');
    document.getElementById('pwd-old').value = '';
    document.getElementById('pwd-new').value = '';
    document.getElementById('pwd-new2').value = '';
  } catch (e) { showToast('修改失败，请重试'); }
}

// 头像上传：canvas 居中裁剪为 256×256 正方形，导出 JPEG(0.82) 存 myProfile.avatar
function onAvatarChange(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function () {
    const img = new Image();
    img.onload = function () {
      const size = 256;
      const canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext('2d');
      const min = Math.min(img.width, img.height);
      const sx = (img.width - min) / 2, sy = (img.height - min) / 2;
      ctx.drawImage(img, sx, sy, min, min, 0, 0, size, size);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      if (myProfile) myProfile.avatar = dataUrl;
      const av = document.getElementById('profile-avatar');
      if (av) av.src = dataUrl;
      renderTopUser({ username: username, nickname: (myProfile && myProfile.nickname) || '', avatar: dataUrl });
      // 上传完成后立即自动保存到数据库，无需再点「保存资料」，避免「上传了却没存住」的困惑
      autoSaveAvatar(dataUrl);
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

// 仅保存头像（上传即落库）；失败提示用户手动点「保存资料」兜底
async function autoSaveAvatar(dataUrl) {
  try {
    const r = await window.siteApi.fetchResponse(api('/api/profile'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: dataUrl })
    });
    const d = await r.json().catch(function () { return {}; });
    if (!r.ok) { showToast(d.error || '头像保存失败，请点「保存资料」'); return; }
    showToast('头像已保存');
  } catch (e) { showToast('头像保存失败，请点「保存资料」'); }
}

async function logout() {
  if (typeof window.invalidateSmartImportScope === 'function') window.invalidateSmartImportScope();
  if (typeof window.securityAnalysisResetAccount === 'function') window.securityAnalysisResetAccount();
  await window.siteApi.fetchResponse(api('/api/logout'), { method: 'POST' });
  window.location.href = api('/');
}

async function fetchAccounts() {
  try {
    const r = await window.siteApi.fetchResponse(api('/api/accounts'));
    accounts = await r.json();
    if (!Array.isArray(accounts) || accounts.length === 0) accounts = ['默认账户'];
  } catch(e) { accounts = ['默认账户']; }
}

// 首页轻量账户摘要：先展示持仓数量/资产卡，完整交易与净值历史按需加载（进入持仓/交易/收益等页面时）。
var _fullDataAccount = null;
var _fullDataOwner = null;
var _fullDataPromise = null;
var _fullDataInflight = null;
var _holdingsInflight = null;
// 页面数据状态代次：每次新的账户/摘要/持仓读取真正落到 data 后递增。
// 在途的净值保存回执若发现代次已变化，说明其保存时快照早于当前估值，不得回退当前资产或业绩。
var dataStateSeq = 0;
// 最近一次完整账户读取落页后的状态代次：用于判断当前页面数据是否已由完整读取刷新过（含权威业绩历史）。
var lastFullReadStateSeq = -1;
function markDataStateAdvanced() {
  dataStateSeq = (Number(dataStateSeq) || 0) + 1;
  return dataStateSeq;
}
var summaryLoadSequence = 0;
async function loadAccountSummary(accountName) {
  var summarySeq = ++summaryLoadSequence;
  var owner = typeof username === 'string' ? username : '';
  var identity = typeof accountIdentity === 'string' ? accountIdentity : '';
  var loadSeqAtStart = accountLoadSequence;
  function summaryStillCurrent() {
    return summarySeq === summaryLoadSequence && accountName === currentAccount
      && owner === (typeof username === 'string' ? username : '')
      && identity === (typeof accountIdentity === 'string' ? accountIdentity : '')
      && loadSeqAtStart === accountLoadSequence;
  }
  try {
    var r = await window.siteApi.fetchResponse(api(`/api/data/${encodeURIComponent(accountName)}?scope=summary`));
    if (!r.ok) throw new Error('账户摘要读取失败');
    var summary = await r.json();
    if (!summary || !Array.isArray(summary.positions)) throw new Error('账户摘要格式错误');
    var summaryBasisAt = summary.hkRateFetchedAt || null;
    // F-10：账户已切换或已发起完整读取时，旧摘要响应不得覆盖当前数据。
    if (!summaryStillCurrent()) return data;
    data = summary;
    data._fullDataLoaded = false;
    _fullDataAccount = null;
    _fullDataOwner = null;
    _fullDataPromise = null;
    _fullDataInflight = null;
    data.trades = [];
    data.navHistory = [];
    data.cashFlows = [];
    data.indexHistory = [];
    data.positions.forEach(function (p) {
      if (p.price != null) p.price = Number(p.price);
      if (p.quantity != null) p.quantity = Number(p.quantity);
      if (p.cost != null) p.cost = Number(p.cost);
      if (p.subtype === 'A股') {
        var positionClass = classifyCode(p.code, p.name);
        if (positionClass) p.subtype = positionClass.subtype;
      }
    });
    if (typeof adoptServerHkSnapshot === 'function') adoptServerHkSnapshot(data);
    if (!data.hkRate) data.hkRate = 0.868;
    data._valuationBasisFetchedAt = summaryBasisAt;
    markDataStateAdvanced();
    return data;
  } catch (e) {
    if (!summaryStillCurrent()) return data;
    data = { positions: [], trades: [], cash: 0, navHistory: [], cashFlows: [], hkRate: 0.868, _fullDataLoaded: false };
    _fullDataAccount = null;
    _fullDataOwner = null;
    _fullDataPromise = null;
    _fullDataInflight = null;
    return data;
  }
}

function saveAccounts() {
  window.siteApi.fetchResponse(api('/api/accounts'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(accounts)
  }).catch(() => {});
}

var accountLoadSequence = 0;
function applyFullAccountData(received, options) {
  options = options || {};
  if (!received || typeof received !== 'object' || !Array.isArray(received.positions)) {
    throw new Error('账户数据格式错误');
  }
  var accountName = options.account || currentAccount;
  var owner = options.owner != null ? String(options.owner) : (typeof username === 'string' ? username : '');
  var identity = options.identity != null ? String(options.identity) : (typeof accountIdentity === 'string' ? accountIdentity : '');
  var dataOwner = owner + '|' + identity;
  var hasNavHistory = Array.isArray(received.navHistory);
  var hasPerformanceHistory = Array.isArray(received.performanceHistory);
  var receivedBasisAt = received.hkRateFetchedAt || (options.basisAt || null);
  var next = Object.assign({}, received);
  if (hasNavHistory) {
    next.navHistory.forEach(function (n) {
      if (n.nav != null) n.nav = Number(n.nav);
      if (n.totalAsset != null) n.totalAsset = Number(n.totalAsset);
      if (n.invested != null) n.invested = Number(n.invested);
    });
  }
  next.positions.forEach(function (p) {
    if (p.price != null) p.price = Number(p.price);
    if (p.quantity != null) p.quantity = Number(p.quantity);
    if (p.cost != null) p.cost = Number(p.cost);
    if (p.subtype === 'A股' && typeof classifyCode === 'function') {
      var positionClass = classifyCode(p.code, p.name);
      if (positionClass) p.subtype = positionClass.subtype;
    }
  });
  if (Array.isArray(next.trades)) {
    next.trades.forEach(function (t) {
      if (t.price != null) t.price = Number(t.price);
      if (t.quantity != null) t.quantity = Number(t.quantity);
      if (t.amount != null) t.amount = Number(t.amount);
      if (t.commission != null) t.commission = Number(t.commission);
      if (t.stamp_tax != null) t.stamp_tax = Number(t.stamp_tax);
      if (t.transfer_fee != null) t.transfer_fee = Number(t.transfer_fee);
      if (t.other_fee != null) t.other_fee = Number(t.other_fee);
      if (t.subtype === 'A股' && typeof classifyCode === 'function') {
        var tradeClass = classifyCode(t.code, t.name);
        if (tradeClass) t.subtype = tradeClass.subtype;
      }
    });
  }
  if (Array.isArray(next.cashFlows)) {
    next.cashFlows.forEach(function (c) {
      if (c.amount != null) c.amount = Number(c.amount);
    });
  } else {
    next.cashFlows = [];
  }
  var hasCompleteTrades = Array.isArray(next.trades);
  var isFullLedger = hasCompleteTrades && hasNavHistory && received.summary !== true;
  if (options.preserveExistingNav && data && typeof data === 'object') {
    if (!hasNavHistory && Array.isArray(data.navHistory)) next.navHistory = data.navHistory;
    if (!hasPerformanceHistory && Array.isArray(data.performanceHistory)) next.performanceHistory = data.performanceHistory;
    if (next.navReturnTotals == null && data.navReturnTotals != null) next.navReturnTotals = data.navReturnTotals;
    if (next.navAttribution == null && data.navAttribution != null) next.navAttribution = data.navAttribution;
  }
  data = next;
  delete data.summary;
  dataVersion = (data && typeof data.version === 'number') ? data.version : (typeof dataVersion === 'number' ? dataVersion : 0);
  dataPosVersion = (data && typeof data.posVersion === 'number') ? data.posVersion : (typeof dataPosVersion === 'number' ? dataPosVersion : 0);
  dataTradeVersion = (data && typeof data.tradeVersion === 'number') ? data.tradeVersion : (typeof dataTradeVersion === 'number' ? dataTradeVersion : 0);
  dataNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : (typeof dataNavVersion === 'number' ? dataNavVersion : 0);
  dataCashVersion = (data && typeof data.cashflowVersion === 'number') ? data.cashflowVersion : (typeof dataCashVersion === 'number' ? dataCashVersion : 0);
  if (typeof adoptServerHkSnapshot === 'function') {
    adoptServerHkSnapshot(data);
  }
  if (!data.hkRate) data.hkRate = 0.868;
  if (!data.cashType) data.cashType = '现金';
  if (!data.cashSubtype) data.cashSubtype = '现金';
  if (!data.valuation_map) data.valuation_map = {};
  var _serverTotal = data.totalAsset != null ? Number(data.totalAsset)
    : (data.totalAssetPartial != null ? Number(data.totalAssetPartial) : null);
  if (_serverTotal > 0 && typeof TOTAL_ASSET !== 'undefined') TOTAL_ASSET = _serverTotal;
  if (data.changes) {
    priceChangeMap = {};
    Object.keys(data.changes).forEach(function (k) { priceChangeMap[k] = data.changes[k]; });
  }
  previousPriceMap = {};
  if (data.previousPrices) {
    Object.keys(data.previousPrices).forEach(function (k) { previousPriceMap[k] = data.previousPrices[k]; });
  }
  if (data.positions) {
    data.positions.forEach(function (p) {
      if (p.code && p.price != null && p.price > 0 && priceChangeMap[p.code] === undefined) {
        priceChangeMap[p.code] = null;
      }
    });
  }
  if (isFullLedger) {
    data._fullDataLoaded = true;
    data._fullAccount = accountName;
    data._fullOwner = dataOwner;
    _fullDataAccount = accountName;
    _fullDataOwner = dataOwner;
    data._tradesLoading = false;
    data._tradesLoadFailed = false;
    if (hasNavHistory) delete data._navHistoryNeedsReload;
    if (hasPerformanceHistory) delete data._performanceHistoryStale;
  } else {
    data._fullDataLoaded = false;
    delete data._fullAccount;
    delete data._fullOwner;
    _fullDataAccount = null;
    _fullDataOwner = null;
  }
  markDataStateAdvanced();
  if (isFullLedger) lastFullReadStateSeq = dataStateSeq;
  data._valuationBasisFetchedAt = receivedBasisAt;
  if (hasPerformanceHistory) data._performanceBasisFetchedAt = receivedBasisAt;
  return data;
}
window.applyFullAccountData = applyFullAccountData;

async function loadData(accountName, options) {
  var strict = !!(options && options.strict === true);
  var sequence = ++accountLoadSequence;
  summaryLoadSequence++;
  var owner = typeof username === 'string' ? username : '';
  var identity = typeof accountIdentity === 'string' ? accountIdentity : '';
  function currentLoad() {
    return sequence === accountLoadSequence && accountName === currentAccount &&
      owner === (typeof username === 'string' ? username : '') &&
      identity === (typeof accountIdentity === 'string' ? accountIdentity : '');
  }
  var loadSucceeded = false;
  var receivedBasisAt = null;
  try {
    const r = await window.siteApi.fetchResponse(api(`/api/data/${encodeURIComponent(accountName)}`));
    if (!r || !r.ok) throw new Error('账户数据读取失败（' + (r && r.status) + '）');
    const received = await r.json();
    if (!received || typeof received !== 'object' || !Array.isArray(received.positions)) {
      throw new Error('账户数据格式错误');
    }
    receivedBasisAt = received.hkRateFetchedAt || null;
    if (!currentLoad()) {
      // 严格模式调用方（按需完整加载/持仓回退）必须收到“已被取代”的错误，不能把旧账户数据当成新结果。
      if (strict) { var staleLoad = new Error('账户数据读取已被更新的请求取代'); staleLoad.staleAccountLoad = true; throw staleLoad; }
      return data;
    }
    applyFullAccountData(received, { account: accountName, owner: owner, identity: identity, basisAt: receivedBasisAt });
    loadSucceeded = true;
    if (typeof adoptServerHkSnapshot !== 'function' && typeof fetchUnifiedHKRate === 'function') {
      try {
        var sharedRateFallback = await fetchUnifiedHKRate();
        if (!currentLoad()) {
          if (strict) { var staleRateLoad = new Error('账户数据读取已被更新的请求取代'); staleRateLoad.staleAccountLoad = true; throw staleRateLoad; }
          return data;
        }
        if (sharedRateFallback != null && sharedRateFallback > 0 && !(Number(received.hkRate) > 0) && data) data.hkRate = sharedRateFallback;
      } catch (rateErr) {
        if (rateErr && rateErr.staleAccountLoad) throw rateErr;
        if (!currentLoad()) {
          if (strict) { var staleRateErr = new Error('账户数据读取已被更新的请求取代'); staleRateErr.staleAccountLoad = true; throw staleRateErr; }
          return data;
        }
      }
    }
    return data;
  } catch(e) {
    // F-10：严格模式始终向调用方报错（包括被更新请求取代），不得把旧数据当成读取成功返回。
    if (strict) {
      if (!currentLoad()) { var staleLoadError = new Error('账户数据读取已被更新的请求取代'); staleLoadError.staleAccountLoad = true; throw staleLoadError; }
      throw e;
    }
    if (!currentLoad()) return data;
    // F-10：读取失败不得把空数据当成已加载完整数据；如果已有当前账户的有效数据且调用方要求保留，绝不清空。
    if (options && options.keepExistingOnError && data && data._fullDataLoaded === true && data._fullAccount === accountName) {
      data._tradesLoadFailed = true;
      return data;
    }
    data = null;
  }
  if (!data) {
    data = { positions: [], trades: [], cash: 0, navHistory: [], cashFlows: [], _fullDataLoaded: false, _tradesLoadFailed: true };
  }
  dataVersion = (data && typeof data.version === 'number') ? data.version : 0;
  // 数据集级版本（2026-08-03 整改）：保存时带回去做逐数据集校验，防止旧快照覆盖后台新数据
  dataPosVersion = (data && typeof data.posVersion === 'number') ? data.posVersion : 0;
  dataTradeVersion = (data && typeof data.tradeVersion === 'number') ? data.tradeVersion : 0;
  dataNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : 0;
  dataCashVersion = (data && typeof data.cashflowVersion === 'number') ? data.cashflowVersion : 0;
  if (!data.cashFlows) data.cashFlows = [];
  if (typeof adoptServerHkSnapshot === 'function') {
    // F-03（第四轮）：完整账户响应自带服务端汇率快照（数值/日期/抓取时间/来源/确认状态），
    // 必须整体比较采纳，绝不能让旧的统一汇率缓存覆盖服务端已用于计算总资产的新汇率。
    adoptServerHkSnapshot(data);
  } else {
    try {
      var sharedHkRate = await fetchUnifiedHKRate();
      if (!currentLoad()) {
        if (strict) { var staleAfterRate = new Error('账户数据读取已被更新的请求取代'); staleAfterRate.staleAccountLoad = true; throw staleAfterRate; }
        return data;
      }
      // 测试替身缺少服务端快照采纳入口时才走旧缓存，且不得覆盖服务端已返回的有效汇率。
      if (sharedHkRate != null && sharedHkRate > 0 && !(Number(data.hkRate) > 0)) data.hkRate = sharedHkRate;
    } catch (e) {
      if (e && e.staleAccountLoad) throw e;
      if (!currentLoad()) {
        if (strict) { var staleAfterRateErr = new Error('账户数据读取已被更新的请求取代'); staleAfterRateErr.staleAccountLoad = true; throw staleAfterRateErr; }
        return data;
      }
    }
  }
  if (!data.hkRate) data.hkRate = 0.868; // 默认汇率（须在共享汇率回退之后，避免占位默认值挡住回退结果）
  if (!data.cashType) data.cashType = '现金';
  if (!data.cashSubtype) data.cashSubtype = '现金';
  if (!data.valuation_map) data.valuation_map = {}; // 可转债估值对照表（缺失则渲染为 —）
  // 服务端只在估值完整时给 totalAsset；不完整时用 totalAssetPartial（页面另标注不完整），
  // 不能因为字段为空就继续沿用旧的总资产。
  var _serverTotal = data.totalAsset != null ? Number(data.totalAsset)
    : (data.totalAssetPartial != null ? Number(data.totalAssetPartial) : null);
  if (_serverTotal > 0) TOTAL_ASSET = _serverTotal; // 更新总资产
  // 恢复上次的涨跌幅缓存
  if (data.changes) {
    priceChangeMap = {};
    Object.keys(data.changes).forEach(function(k) { priceChangeMap[k] = data.changes[k]; });
  }
  // 恢复真实昨收价（来自 daily_prices），优先用它算股价影响，避免行情涨跌幅反推产生精度误差
  previousPriceMap = {};
  if (data.previousPrices) {
    Object.keys(data.previousPrices).forEach(function(k) { previousPriceMap[k] = data.previousPrices[k]; });
  }
  // 对于有缓存现价但无涨跌幅记录的持仓，用null占位
  // 这样渲染时能显示缓存价格和 "--"（灰色），而不是转圈 ⟳
  if (data.positions) {
    data.positions.forEach(function(p) {
      if (p.code && p.price != null && p.price > 0 && priceChangeMap[p.code] === undefined) {
        priceChangeMap[p.code] = null;
      }
    });
  }
  if (data) {
    data._fullDataLoaded = loadSucceeded === true;
    if (loadSucceeded) {
      var dataOwner = owner + '|' + identity;
      data._fullAccount = accountName;
      data._fullOwner = dataOwner;
      _fullDataAccount = accountName;
      _fullDataOwner = dataOwner;
    } else {
      delete data._fullAccount;
      delete data._fullOwner;
      _fullDataAccount = null;
      _fullDataOwner = null;
    }
  }
  markDataStateAdvanced();
  lastFullReadStateSeq = dataStateSeq;
  if (data) {
    data._valuationBasisFetchedAt = receivedBasisAt;
    if (Array.isArray(data.performanceHistory)) data._performanceBasisFetchedAt = receivedBasisAt;
  }
  return data;
}

// 12.3 B 持仓精简数据：进入持仓或刷新行情时只读取持仓、统一估值、现金、参考价与涨跌，
// 不重读交易明细/完整净值历史/归因；已有完整数据时把持仓字段合并回现有对象，保留历史数组。
async function loadHoldingsData(accountName, options) {
  options = options || {};
  var owner = typeof username === 'string' ? username : '';
  var identity = typeof accountIdentity === 'string' ? accountIdentity : '';
  var inflightKey = owner + '|' + identity;
  // F-12（第四轮）：同一账户、同一登录身份的重叠持仓读取（主刷新 + 汇率迟到补读）合并为同一次在途请求。
  // 否则后发请求会让先发请求变成“过期”，过期失败被误当成功返回、或成功被误当过期丢弃，导致双失败仍保存净值。
  if (_holdingsInflight && _holdingsInflight.account === accountName && _holdingsInflight.owner === inflightKey) {
    return _holdingsInflight.promise;
  }
  var entry = { account: accountName, owner: inflightKey, promise: null, settled: false };
  entry.promise = (async function () {
    var sequence = ++accountLoadSequence;
    function currentLoad() {
      return sequence === accountLoadSequence && accountName === currentAccount &&
        owner === (typeof username === 'string' ? username : '') &&
        identity === (typeof accountIdentity === 'string' ? accountIdentity : '');
    }
    function supersededError() {
      var err = new Error('持仓数据读取已被更新的请求取代');
      err.holdingsSuperseded = true;
      return err;
    }
    try {
      var holdingsUrl = '/api/data/' + encodeURIComponent(accountName) + '?scope=holdings' + (options.cacheOnly ? '&cacheOnly=1' : '');
      var r = await window.siteApi.fetchResponse(api(holdingsUrl));
      if (!r || !r.ok) throw new Error('持仓数据读取失败');
      var received = await r.json();
      if (!currentLoad()) throw supersededError();
      if (!received || !Array.isArray(received.positions)) throw new Error('持仓数据格式错误');
      var holdingsBasisAt = received.hkRateFetchedAt || null;
      received.positions.forEach(function (p) {
        if (p.price != null) p.price = Number(p.price);
        if (p.quantity != null) p.quantity = Number(p.quantity);
        if (p.cost != null) p.cost = Number(p.cost);
        if (p.subtype === 'A股') {
          var positionClass = classifyCode(p.code, p.name);
          if (positionClass) p.subtype = positionClass.subtype;
        }
      });
      delete received.summary;
      if (data && data._fullDataLoaded === true) {
        // F-10：已加载完整明细且版本号或业绩新鲜度与服务端不一致时，不得把新版本配旧明细，
        // 必须严格回退完整读取保证一致性；失败保留原数据并抛 holdingsFallbackFailed（首次进入持仓 _fullDataLoaded=false 时全程只走精简 scope=holdings）。
        var sameSnapshot = data._navHistoryNeedsReload !== true
          && data._performanceHistoryStale !== true
          && data.version === received.version && data.posVersion === received.posVersion
          && data.tradeVersion === received.tradeVersion && data.navVersion === received.navVersion
          && data.cashflowVersion === received.cashflowVersion;
        if (!sameSnapshot) {
          try {
            return await loadData(accountName, { strict: true });
          } catch (fallbackError) {
            var stillSameAccount = accountName === currentAccount
              && owner === (typeof username === 'string' ? username : '')
              && identity === (typeof accountIdentity === 'string' ? accountIdentity : '');
            if (!stillSameAccount) throw supersededError();
            var fallbackWrapped = fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError));
            fallbackWrapped.holdingsFallbackFailed = true;
            throw fallbackWrapped;
          }
        }
        var preserved = {
          trades: data.trades, navHistory: data.navHistory, cashFlows: data.cashFlows,
          positionSnapshots: data.positionSnapshots, indexHistory: data.indexHistory,
          navAttribution: data.navAttribution, navReturnTotals: data.navReturnTotals,
          performanceHistory: data.performanceHistory, feeSettings: data.feeSettings,
          _fullDataLoaded: true, _fullAccount: data._fullAccount, _fullOwner: data._fullOwner
        };
        data = Object.assign({}, data, received, preserved);
      } else {
        var carriedLoading = !!(data && data._pnlPrimeLoading === true);
        var carriedFailed = !!(data && data._pnlPrimeFailed === true);
        data = Object.assign({ trades: [], navHistory: [], cashFlows: [], positionSnapshots: [], indexHistory: [], _fullDataLoaded: false,
          _pnlPrimeLoading: carriedLoading, _pnlPrimeFailed: carriedFailed }, received);
      }
      dataVersion = (data && typeof data.version === 'number') ? data.version : 0;
      dataPosVersion = (data && typeof data.posVersion === 'number') ? data.posVersion : 0;
      dataTradeVersion = (data && typeof data.tradeVersion === 'number') ? data.tradeVersion : 0;
      dataNavVersion = (data && typeof data.navVersion === 'number') ? data.navVersion : 0;
      dataCashVersion = (data && typeof data.cashflowVersion === 'number') ? data.cashflowVersion : 0;
      if (typeof adoptServerHkSnapshot === 'function') adoptServerHkSnapshot(data);
      data._valuationBasisFetchedAt = holdingsBasisAt;
      if (!data.hkRate) data.hkRate = 0.868;
      if (!data.cashType) data.cashType = '现金';
      if (!data.cashSubtype) data.cashSubtype = '现金';
      if (!data.valuation_map) data.valuation_map = {};
      var _hTotal = data.totalAsset != null ? Number(data.totalAsset)
        : (data.totalAssetPartial != null ? Number(data.totalAssetPartial) : null);
      if (_hTotal > 0) TOTAL_ASSET = _hTotal;
      if (data.changes) {
        priceChangeMap = {};
        Object.keys(data.changes).forEach(function (k) { priceChangeMap[k] = data.changes[k]; });
      }
      previousPriceMap = {};
      if (data.previousPrices) {
        Object.keys(data.previousPrices).forEach(function (k) { previousPriceMap[k] = data.previousPrices[k]; });
      }
      if (data.positions) {
        data.positions.forEach(function (p) {
          if (p.code && p.price != null && p.price > 0 && priceChangeMap[p.code] === undefined) priceChangeMap[p.code] = null;
        });
      }
      markDataStateAdvanced();
      // F-05：若服务端行情预热超时，仅发一次只读本地缓存补读（cacheOnly=1，零外部请求），
      // 补读成功后立即重绘持仓表格与资产统计，避免页面停留在旧价。
      if (received.quotePrewarmTimedOut === true && !options._quoteRetryAttempted) {
        var retryKey = owner + '|' + identity + '|' + accountName;
        if (window._holdingsPrewarmRetryKey !== retryKey) {
          window._holdingsPrewarmRetryKey = retryKey;
          if (window._holdingsPrewarmRetryTimer) clearTimeout(window._holdingsPrewarmRetryTimer);
          window._holdingsPrewarmRetryTimer = setTimeout(function () {
            window._holdingsPrewarmRetryTimer = null;
            if (!currentLoad()) return;
            loadHoldingsData(accountName, Object.assign({}, options, { cacheOnly: true, _quoteRetryAttempted: true }))
              .then(function () {
                if (typeof renderAll === 'function') renderAll();
                else {
                  if (typeof renderPositions === 'function') renderPositions();
                  if (typeof renderStats === 'function') renderStats();
                }
              })
              .catch(function () {});
          }, 1200);
        }
      } else if (!received.quotePrewarmTimedOut) {
        window._holdingsPrewarmRetryKey = '';
      }
      return data;
    } catch (e) {
      // F-12：任何失败（包括被更新请求取代）都必须让调用方知道，绝不能再返回旧数据当作读取成功。
      if (e && (e.holdingsFallbackFailed || e.holdingsSuperseded)) throw e;
      if (!currentLoad()) throw supersededError();
      throw e;
    } finally {
      entry.settled = true;
      if (_holdingsInflight === entry) _holdingsInflight = null;
    }
  })();
  _holdingsInflight = entry;
  if (entry.settled && _holdingsInflight === entry) _holdingsInflight = null;
  return entry.promise;
}

// 12.3 B 完整账户按需读取：只有进入持仓、交易、收益、导出等需要明细的入口才请求完整数据；
// 同一账户并发调用合并为一个请求，摘要绝不覆盖已加载的完整对象。
async function ensureFullAccountData(accountName) {
  // F-09：只等待“摘要初始化”本身，且摘要初始化内部绝不回头等完整数据；两者不形成循环等待。
  if (window.accountSummaryReady && !(data && data._fullDataLoaded === true)) {
    try { await window.accountSummaryReady; } catch (e) {}
  }
  var name = accountName || currentAccount;
  if (!name) return data;
  var who = (typeof username === 'string' ? username : '') + '|' + (typeof accountIdentity === 'string' ? accountIdentity : '');
  // 只有“当前 data 对象确实是该账户该身份已完整加载的数据”才可直接复用。
  if (data && data._fullDataLoaded === true && data._fullAccount === name && data._fullOwner === who && currentAccount === name) return data;
  // 并发合并仅限同一账户、同一登录身份、仍在途的请求；请求结束后立即释放，绝不复用已完成的旧结果。
  if (_fullDataInflight && _fullDataInflight.account === name && _fullDataInflight.owner === who) return _fullDataInflight.promise;
  var entry = { account: name, owner: who, promise: null };
  entry.promise = loadData(name, { strict: true }).then(function (loaded) {
    if (_fullDataInflight === entry) _fullDataInflight = null;
    if (loaded && loaded === data && loaded._fullDataLoaded === true
        && loaded._fullAccount === name && loaded._fullOwner === who
        && currentAccount === name) return loaded;
    throw new Error('账户数据读取失败');
  }, function (error) {
    if (_fullDataInflight === entry) _fullDataInflight = null;
    throw error;
  });
  _fullDataInflight = entry;
  return entry.promise;
}
window.ensureFullAccountData = ensureFullAccountData;
window.loadHoldingsData = loadHoldingsData;

// 反馈 #340：精简持仓首屏（scope=holdings）不含净值历史、现金流与完整归因，
// 盈亏概览首屏因此只显示 —。这里在首屏渲染后后台异步复用同一完整账户读取（与进入收益页同一口径）
// 补齐所需数据；切换账户/被更新请求取代时丢弃迟到响应，失败可重试。
var _pnlPrimeInflight = null;
var PN_PNL_PRIME_MAX_ATTEMPTS = 3;
function primePnlOverviewAfterHoldings(accountName) {
  var name = accountName || currentAccount;
  if (!name || name !== currentAccount) return Promise.resolve(data);
  if (data && data._fullDataLoaded === true && data._fullAccount === name) {
    if (typeof renderPnlOverview === 'function') renderPnlOverview();
    return Promise.resolve(data);
  }
  var ownerKey = (typeof username === 'string' ? username : '') + '|' + (typeof accountIdentity === 'string' ? accountIdentity : '');
  var hasLiveInflight = Boolean(_pnlPrimeInflight && _pnlPrimeInflight.account === name && _pnlPrimeInflight.owner === ownerKey);
  if (data && typeof data === 'object') {
    // 反馈 F-04：只有存在有效在途请求时才保留「加载中」；没有在途请求（上一次已被新请求取代）必须重新发起，
    // 不能永远停在「正在加载收益数据…」。
    if (!hasLiveInflight) {
      data._pnlPrimeLoading = true;
      data._pnlPrimeFailed = false;
    }
  }
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
  if (hasLiveInflight) return _pnlPrimeInflight.promise;
  var entry = { account: name, owner: ownerKey, promise: null };
  entry.promise = (async function () {
    var lastError = null;
    for (var attempt = 0; attempt < PN_PNL_PRIME_MAX_ATTEMPTS; attempt += 1) {
      if (name !== currentAccount) break;
      if (data && data._fullDataLoaded === true && data._fullAccount === name) { lastError = null; break; }
      // 反馈 F-04（第三轮）：精简持仓读取会替换 data 对象并丢失补读标志；每次尝试前在当前 data 上
      // 重新挂回「加载中」，避免还有在途重试时提前显示加载失败。
      if (data && typeof data === 'object' && data._fullDataLoaded !== true) {
        data._pnlPrimeLoading = true;
        data._pnlPrimeFailed = false;
      }
      try {
        await ensureFullAccountData(name);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (name !== currentAccount) break;
        // 被更新的精简持仓读取/账户切换等新请求取代：按当前请求代次重新拉起一次完整读取（有限次，防空转）。
        var superseded = Boolean(error && (error.staleAccountLoad || error.holdingsSuperseded));
        if (!superseded) break;
      }
    }
    if (_pnlPrimeInflight === entry) _pnlPrimeInflight = null;
    if (name !== currentAccount) return data;
    var fullReady = Boolean(data && data._fullDataLoaded === true && data._fullAccount === name);
    if (data && typeof data === 'object') {
      data._pnlPrimeLoading = false;
      // 反馈 F-04（第二轮）：重试耗尽仍没拿到完整数据（含连续被精简持仓刷新打断）时也必须进入可重试的失败态，
      // 不能退回「暂无净值记录」这种误导空态；只有完整读取确认无记录才算真的没有净值。
      data._pnlPrimeFailed = !fullReady;
    }
    if (typeof renderPnlOverview === 'function') renderPnlOverview();
    if (typeof renderStats === 'function') renderStats();
    return data;
  })();
  _pnlPrimeInflight = entry;
  return entry.promise;
}
window.primePnlOverviewAfterHoldings = primePnlOverviewAfterHoldings;
window.pnlPrimeInFlight = function () {
  if (!_pnlPrimeInflight) return false;
  if (typeof currentAccount === 'string' && _pnlPrimeInflight.account !== currentAccount) return false;
  var ownerKey = (typeof username === 'string' ? username : '') + '|' + (typeof accountIdentity === 'string' ? accountIdentity : '');
  return _pnlPrimeInflight.owner === ownerKey;
};
window.retryPnlOverview = function retryPnlOverview() {
  var name = (typeof currentAccount === 'string') ? currentAccount : '';
  if (!name) return;
  if (data && typeof data === 'object') { data._pnlPrimeFailed = false; data._pnlPrimeLoading = true; }
  if (typeof renderPnlOverview === 'function') renderPnlOverview();
  primePnlOverviewAfterHoldings(name);
};

var dataVersion = 0; // 乐观锁：加载时记下的账户版本号，保存时带回供服务端冲突检测
var dataPosVersion = 0, dataTradeVersion = 0, dataNavVersion = 0, dataCashVersion = 0; // 数据集级版本（8.2 并发验收）

// 阶段二局部接口公用：从 API 返回的 data 对象同步版本号（保持内存数据不变，仅更新版本）
function syncDataVersions(respData, options) {
  if (!respData) return;
  // 全局版本与当前账户数据对象必须同步更新：只改全局会让下一次持仓精简比对误判为“版本变化”，退化为完整账户读取。
  // scope：'all'=完整账户数据（全部数据集都已加载）；'nav'=仅净值保存回执（只同步 total 与 nav 版本），
  // 其余数据集版本不得伪装成已同步，否则其他窗口改了交易/现金流/持仓后页面会一直用旧数组却以为版本一致。
  var syncData = !!(options && options.syncData === true) && data && typeof data === 'object';
  var scope = options && options.scope === 'nav' ? 'nav' : 'all';
  // 版本号只增不减：迟到的旧回执/旧响应不得把页面已前进的版本号退回旧值。
  var maxVersion = function (current, incoming) {
    if (typeof incoming !== 'number' || !Number.isFinite(incoming)) return current;
    var cur = Number(current);
    if (!Number.isFinite(cur)) return incoming;
    return Math.max(cur, incoming);
  };
  if (typeof respData.version === 'number') {
    var nextVersion = maxVersion(dataVersion, respData.version);
    if (syncData && typeof data.version === 'number') nextVersion = Math.max(nextVersion, data.version);
    dataVersion = nextVersion;
    if (syncData) data.version = nextVersion;
  }
  if (typeof respData.navVersion === 'number') {
    var nextNavVersion = maxVersion(dataNavVersion, respData.navVersion);
    if (syncData && typeof data.navVersion === 'number') nextNavVersion = Math.max(nextNavVersion, data.navVersion);
    dataNavVersion = nextNavVersion;
    if (syncData) data.navVersion = nextNavVersion;
  }
  if (scope === 'all') {
    if (typeof respData.posVersion === 'number') {
      var nextPosVersion = maxVersion(dataPosVersion, respData.posVersion);
      if (syncData && typeof data.posVersion === 'number') nextPosVersion = Math.max(nextPosVersion, data.posVersion);
      dataPosVersion = nextPosVersion; if (syncData) data.posVersion = nextPosVersion;
    }
    if (typeof respData.tradeVersion === 'number') {
      var nextTradeVersion = maxVersion(dataTradeVersion, respData.tradeVersion);
      if (syncData && typeof data.tradeVersion === 'number') nextTradeVersion = Math.max(nextTradeVersion, data.tradeVersion);
      dataTradeVersion = nextTradeVersion; if (syncData) data.tradeVersion = nextTradeVersion;
    }
    if (typeof respData.cashflowVersion === 'number') {
      var nextCashVersion = maxVersion(dataCashVersion, respData.cashflowVersion);
      if (syncData && typeof data.cashflowVersion === 'number') nextCashVersion = Math.max(nextCashVersion, data.cashflowVersion);
      dataCashVersion = nextCashVersion; if (syncData) data.cashflowVersion = nextCashVersion;
    }
  }
}

// 阶段二局部接口公用：从 API 返回的 data 对象刷新内存数据（全量替换 data 并恢复涨跌幅）
function refreshDataFromServer(respData, options) {
  if (!respData) return;
  if (Array.isArray(respData.positions) && typeof applyFullAccountData === 'function') {
    applyFullAccountData(respData, options);
    return;
  }
  data = Object.assign({}, respData);
  syncDataVersions(respData);
  restorePriceChangeMap();
  data._valuationBasisFetchedAt = respData.hkRateFetchedAt || null;
  if (Array.isArray(respData.performanceHistory)) data._performanceBasisFetchedAt = respData.hkRateFetchedAt || null;
  markDataStateAdvanced();
  lastFullReadStateSeq = -1;
}

// ============== 启动 ==============
var TOTAL_ASSET = 0; // 当前账户实时总资产，由账户数据和行情计算更新

document.addEventListener('DOMContentLoaded', function () { (async function init() {
  var loggedIn = await checkAuth();
  // 金额显示设置必须在首屏渲染前就位，否则会先按默认千分位画一遍再跳变（线上反馈 #130）
  if (loggedIn) await loadAmountGroupPreference();
  if (typeof initArbUnreadBadge === 'function') initArbUnreadBadge();
  var accountDataReady = Promise.resolve();
  if (loggedIn) {
    // 首页先用空账户状态完成首屏和公开模块，只加载轻量摘要；完整交易/净值历史按需读取。
    data = { positions: [], trades: [], cash: 0, navHistory: [], cashFlows: [], hkRate: 0.868, _fullDataLoaded: false };
    accountDataReady = (async function () {
      await fetchAccounts();
      currentAccount = accounts[0] || '默认账户';
      window.currentAccount = currentAccount;
      await loadAccountSummary(currentAccount);
      if (typeof renderAccountSelect === 'function') renderAccountSelect();
      renderHomeHoldings();
      // 恢复 _dailyPricesSaved（阶段一：改用 localStorage 持久化页面状态）
      try { var dps = localStorage.getItem('_dailyPricesSaved_' + currentAccount); if (dps) data._dailyPricesSaved = dps; } catch(e) {}
      if (data) {
        var _reloadTotal = data.totalAsset != null ? Number(data.totalAsset)
          : (data.totalAssetPartial != null ? Number(data.totalAssetPartial) : null);
        if (_reloadTotal > 0) TOTAL_ASSET = _reloadTotal;
      }
      if (typeof renderAccountSelect === 'function') renderAccountSelect();
      // 摘要初始化只负责摘要本身；持仓页加载由导航/启动入口调用 ensureFullAccountData，禁止在此回头等待完整数据。
      renderHomeHoldings();
    })().catch(function (e) {
      console.warn('账户数据后台加载失败', e);
      if (typeof renderAccountSelect === 'function') renderAccountSelect();
      if (typeof renderHomeHoldings === 'function') renderHomeHoldings();
    });
    window.accountDataReady = accountDataReady;
    window.accountSummaryReady = accountDataReady;
  } else {
    data = { positions: [], trades: [], cash: 0, navHistory: [], cashFlows: [], hkRate: 0.868, _fullDataLoaded: false };
  }
  // 先绑定 tab 切换事件，再异步刷新行情，
  // 避免 doRefresh() 同步阻塞期间用户点 tab 按钮没反应（holdings 栏目按需懒加载时由 switchMain 补绑）
  if (typeof initNav === 'function' && !window.__holdingsNavBound) {
    window.__holdingsNavBound = true;
    initNav();
  }
  // 一级导航（首页/持仓管理/个人中心）绑定，默认显示首页
  setupMainNav();
  if (typeof initKnowledgeEvents === 'function') initKnowledgeEvents(); // U-5：知识脚本按栏目懒加载，未到过知识页时未定义
  var startParams = new URLSearchParams(window.location.search);
  var requestedMain = startParams.get('main');
  var requestedMetric = startParams.get('metric');
  var requestedSub = startParams.get('sub');
  // 旧链接兼容（2026-10-23）：原「版本记录」一级页并入「反馈 → 版本更新」。
  // 在白名单判断之前归一化地址，这样详情、刷新、前进后退都能定位到同一子页。
  if (requestedMain === 'changelog') {
    requestedMain = 'feedback';
    requestedSub = 'versions';
    var compatParams = new URLSearchParams(window.location.search);
    compatParams.set('main', 'feedback');
    compatParams.set('sub', 'versions');
    history.replaceState(null, '', '/?' + compatParams.toString());
  }
  // 证券分析页已内置可转债分析内容区：深链统一保留在 stock-analysis，
  // 不再把 main=stock-analysis&code=转债 改写到 bond-safety（该子页已无独立分析容器）。
  // 下方 bond-safety 分支仅保留旧参数解析，不再扩大兼容范围。
  var allowedMain = ACCESS_POLICY.allowedPages;
  var initialMain = 'home';
  if (allowedMain.includes(requestedMain)) {
    if (loggedIn || ACCESS_POLICY.isPublic(requestedMain)) {
      initialMain = requestedMain;
    } else if (requestedMain !== 'home') {
      // 未登录访问非公开页面 → 跳转登录，登录后回来
      window.location.href = api('/login.html?redirect=' + encodeURIComponent(window.location.pathname + window.location.search));
      return;
    }
  }
  // 2026-12-28 Item 05：直接打开持仓页先等摘要，再走精简 scope=holdings 迅速呈现持仓首屏，
  // 完整交易/曲线明细留到切入对应子页时按需加载，不再阻断首屏。
  if (loggedIn && initialMain === 'holdings') {
    await accountDataReady;
    if (window.LazySections) await window.LazySections.ensureSection('holdings');
    try {
      if (typeof loadHoldingsData === 'function') await loadHoldingsData(currentAccount);
      else await ensureFullAccountData(currentAccount);
    } catch (e) {
      if (typeof showToast === 'function') showToast('账户数据读取失败，请稍后重试');
    }
  }
  // U-5：switchMain 返回 Promise（懒加载栏目脚本就绪后才分发页面入口），后置动作在其后执行
  var deeplinkPerfStart = (initialMain !== 'home' && typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  switchMain(initialMain, true).then(function () {
    if (initialMain !== 'home' && window.SiteTelemetry && typeof window.SiteTelemetry.trackPerf === 'function') {
      var deeplinkDoneAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      window.SiteTelemetry.trackPerf('deeplink_open', {
        intent_to_trusted: Math.max(0, deeplinkDoneAt - deeplinkPerfStart),
      }, { module: initialMain, entry: 'deeplink' });
    }
    if (initialMain === 'market-volatility' && ['graham','pe','pb','m2_market_cap'].includes(requestedMetric)) {
      switchMarketCycleMetric(requestedMetric);
    }
    // initBondCycleSub 已按当前 URL 恢复可转债子页；这里只处理旧个券分析深链。
    if (initialMain === 'bond-safety' && ['safety','cycle','valuation','list','redemption','revision','analysis'].includes(requestedSub)) {
      if (requestedSub === 'analysis') {
        var reqCode = startParams.get('code');
        if (reqCode) setTimeout(function(){ securityAnalysisSubmit(reqCode, 'bond'); }, 200);
      }
    }
    // 股票/可转债分析深链恢复：直接打开、刷新或从历史记录进入时，按 URL 的 code 重新加载分析。
    // 统一走 securityAnalysisSelect：证券分析页内置可转债内容区，不能再以 type!=='bond' 拦截，
    // 否则 openSecurityAnalysis('110081.SH') 生成的 /?main=stock-analysis&code=110081.SH 刷新后为空。
    if (initialMain === 'stock-analysis') {
      var stockReqCode = startParams.get('code');
      if (stockReqCode) {
        setTimeout(function(){
          if (typeof securityAnalysisSelect === 'function') securityAnalysisSelect(stockReqCode);
          else if (typeof securityAnalysisSubmit === 'function') securityAnalysisSubmit(stockReqCode);
        }, 200);
      }
    }
    // 评论通知深链：/?main=knowledge&article=<id>&comment=<id>&notification=<id>
    // 打开文章并定位评论；只有定位成功才回标该通知已读，失败保持未读可重试。
    if (initialMain === 'knowledge') {
      var deepArticle = parseInt(startParams.get('article'), 10);
      var deepComment = startParams.get('comment');
      var deepNotice = startParams.get('notification');
      if (deepArticle > 0 && typeof ksOpenArticle === 'function') {
        setTimeout(function () {
          Promise.resolve(ksOpenArticle(deepArticle, deepComment)).then(function (ok) {
            if (!ok || !deepNotice) return;
            window.siteApi.post('/api/notifications/' + encodeURIComponent(deepNotice) + '/read', {})
              .then(function () {
                if (typeof refreshUnreadCount === 'function') refreshUnreadCount();
              })
              .catch(function () {});
          });
        }, 200);
      }
    }
  });
  if (loggedIn) {
    // 首次直接进入持仓页时，switchMain() 已触发完整刷新，避免紧接着重复刷新和重绘圆环图。
    if (initialMain !== 'holdings' && typeof doAutoRefresh === 'function') {
      accountDataReady.then(function () {
        return doAutoRefresh();
      }).catch(function(e) { showToast('行情刷新失败: ' + (e.message || e)); });
    }
    if (typeof initAutoRefresh === 'function' && !window.__holdingsAutoRefreshBound) {
      window.__holdingsAutoRefreshBound = true;
      initAutoRefresh();
    }
  }
})(); });

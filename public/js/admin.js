// ========== 管理后台前端逻辑 ==========
var jobsPollTimer = null;
var jobsVisibilityBound = false;
var jobsActiveTab = 'slots';
var jobsPendingSlotStatusFilter = null;
var adminPermSyncScheduled = false;
var adminLastSyncedPermSig = null;

const VIEW_TITLES = {
  overview: '小站概览',
  analytics: '数据分析',
  'system-health': '系统健康',
  users: '账号与权限',
  jobs: '自动任务',
  settings: '系统设置',
  audit: '操作日志',
  ops: '数据运维',
  knowledge: '文章与评论',
  feedback: '反馈管理',
  notifications: '群发通知',
  arbitrage: '套利审核',
  access: '账号与权限',
  membership: '社群会员',
  'holdings-review': '持仓分析工作台',
  courses: '在线课程与作业批改'
};

const VIEW_GROUPS = {
  overview: '总览与看板',
  analytics: '总览与看板',
  'system-health': '总览与看板',
  membership: '会员与服务',
  'holdings-review': '会员与服务',
  courses: '会员与服务',
  feedback: '会员与服务',
  knowledge: '内容与投研',
  arbitrage: '内容与投研',
  notifications: '内容与投研',
  jobs: '数据与系统',
  ops: '数据与系统',
  access: '数据与系统',
  users: '数据与系统',
  settings: '数据与系统',
  audit: '数据与系统'
};

const VIEW_ICONS = {
  overview: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>',
  analytics: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 13.5h12"/><path d="M4.5 11V7.5"/><path d="M8 11V4"/><path d="M11.5 11V6"/></svg>',
  'system-health': '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8h2.5l1.5-3.5 2.5 7 1.8-4.5L12 8h2"/></svg>',
  membership: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5.5" r="2.5"/><path d="M2 13c0-2.1 1.8-3.5 4-3.5s4 1.4 4 3.5"/><path d="M11 6.5l1.3 1.3 2.5-2.6"/></svg>',
  'holdings-review': '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5v5.5h5.5"/><circle cx="8" cy="8" r="5.5"/></svg>',
  courses: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h4.5a1.5 1.5 0 0 1 1.5 1.5v8a1 1 0 0 0-1-1H2.5z"/><path d="M13.5 3.5H9A1.5 1.5 0 0 0 7.5 5v8a1 1 0 0 1 1-1h5z"/></svg>',
  feedback: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h11v7.5h-6l-3.2 2.5V11H2.5z"/></svg>',
  knowledge: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2" width="10" height="12" rx="1.5"/><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"/></svg>',
  arbitrage: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h9l-2-2"/><path d="M13 11H4l2 2"/></svg>',
  notifications: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5a3.5 3.5 0 0 1 3.5 3.5v2.7l1.3 1.8H3.2l1.3-1.8V6A3.5 3.5 0 0 1 8 2.5z"/><path d="M6.6 12.5a1.5 1.5 0 0 0 2.8 0"/></svg>',
  jobs: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/></svg>',
  ops: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v4c0 1.1 2.2 2 5 2s5-.9 5-2V4"/><path d="M3 8v4c0 1.1 2.2 2 5 2s5-.9 5-2V8"/></svg>',
  access: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l5 2v3.6c0 3.1-2.1 5.4-5 6.4-2.9-1-5-3.3-5-6.4V4z"/></svg>',
  settings: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><line x1="2.5" y1="4.5" x2="13.5" y2="4.5"/><circle cx="5.5" cy="4.5" r="1.5"/><line x1="2.5" y1="11.5" x2="13.5" y2="11.5"/><circle cx="10.5" cy="11.5" r="1.5"/></svg>',
  audit: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 3.5h8M4 8h8M4 12.5h5"/><circle cx="2.3" cy="3.5" r=".6" fill="currentColor"/><circle cx="2.3" cy="8" r=".6" fill="currentColor"/><circle cx="2.3" cy="12.5" r=".6" fill="currentColor"/></svg>'
};

// 后台视图所需动作权限（数组内任一成立即可见；2026-11-30 二期切换为细分后台权限，合并用户与权限）
const VIEW_PERMISSION = {
  overview: ['system.overview_read'],
  audit: ['audit.read'],
  access: ['access.manage', 'users.read', 'users.status', 'users.reset_password', 'users.delete'],
  membership: ['access.manage'],
  'holdings-review': ['holdings_review.handle', 'holdings_review.assign'],
  courses: ['course.admin_all', 'course.manage', 'course.grade'],
  users: ['users.read', 'users.status', 'users.reset_password', 'users.delete'],
  knowledge: ['articles.moderate'],
  feedback: ['feedback.read'],
  notifications: ['notifications.broadcast'],
  analytics: ['analytics.read'],
  'system-health': ['analytics.read'],
  jobs: ['jobs.read', 'jobs.run', 'jobs.backfill', 'jobs.alerts'],
  settings: ['settings.read', 'settings.write', 'integrations.read', 'integrations.write', 'brokers.read', 'brokers.write'],
  ops: ['jobs.read', 'jobs.run', 'jobs.backfill'],
  arbitrage: ['arbitrage.read', 'arbitrage.review', 'arbitrage.sync'],
};

// 当前账号的有效动作权限（优先从共享轻量会话模块 SiteAuth 读取）
function adminPermissions() {
  if (window.SiteAuth && typeof window.SiteAuth.getPermissions === 'function') {
    const list = window.SiteAuth.getPermissions();
    if (list.length || !adminProfile) return list;
  }
  if (!adminProfile) return [];
  return Array.isArray(adminProfile.permissions) ? adminProfile.permissions : [];
}
function adminCanPermission(perm) {
  if (window.SiteAuth && typeof window.SiteAuth.hasAction === 'function') {
    return window.SiteAuth.hasAction(perm);
  }
  return adminPermissions().indexOf(perm) >= 0;
}
function adminCanAny(perms) {
  return (perms || []).some(function (p) { return adminCanPermission(p); });
}
function adminCanView(view) {
  const key = view === 'users' ? 'access' : String(view || '');
  if (!key) return false;
  const perms = VIEW_PERMISSION[key];
  if (perms && perms.length && !adminCanAny(perms)) return false;
  const item = document.querySelector('.admin-menu-item[data-view="' + key.replace(/"/g, '') + '"]');
  if (item && item.dataset.permission && !adminCanPermission(item.dataset.permission)) return false;
  return Boolean(perms);
}
function adminCanTodoCard(view) {
  if (view === 'membership') return adminCanPermission('access.manage');
  if (view === 'holdings-review') return adminCanAny(['holdings_review.handle', 'holdings_review.assign']);
  if (view === 'courses') return adminCanPermission('course.grade');
  if (view === 'feedback') return adminCanPermission('feedback.read');
  // 线上反馈 #229：套利已全自动审核，不展示人工待审角标与速办卡
  if (view === 'arbitrage') return false;
  if (view === 'jobs') return adminCanPermission('jobs.read');
  return adminCanView(view);
}

// Toast（复用风格，utils.js 未提供）
function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3000);
}

// ====== 通用弹窗 ======
// options.wide：内容密集的弹窗（如反馈处理）用更宽的容器，其余弹窗保持默认宽度
function openAdminModal(title, bodyHtml, actionsHtml, options) {
  const m = document.getElementById('admin-modal');
  if (!m) return;
  const box = document.getElementById('admin-modal-box');
  if (box) box.classList.toggle('admin-modal--wide', !!(options && options.wide));
  document.getElementById('admin-modal-title').textContent = title;
  document.getElementById('admin-modal-body').innerHTML = bodyHtml;
  document.getElementById('admin-modal-actions').innerHTML = actionsHtml || '';
  m.classList.add('show');
}
function closeAdminModal() {
  const m = document.getElementById('admin-modal');
  if (m) m.classList.remove('show');
}

// ====== 鉴权 ======
function adminShowIdentity(profile) {
  if (profile && profile.username) {
    window.username = profile.username;
    window.myProfile = profile;
  }
  const user = document.getElementById('admin-user');
  if (user) {
    const displayName = (profile && (profile.nickname || profile.username)) || '';
    user.textContent = displayName;
    user.title = displayName ? ('当前登录账号：' + displayName) : '';
  }
}
function adminNavigateLogin() { window.location.href = api('/login.html?redirect=' + encodeURIComponent('/admin.html')); }
function adminNavigateHome() { window.location.href = api('/'); }
function adminNavigateLoggedOut() { window.location.href = api('/login.html'); }

// ====== 菜单修饰、折叠、角标与切换 ======
function ensureMenuDecorated() {
  document.querySelectorAll('.admin-menu-item').forEach(function (item) {
    if (item.dataset.decorated === '1') return;
    const view = item.dataset.view || '';
    const label = (item.textContent || '').trim();
    item.dataset.decorated = '1';
    item.title = label;
    const icon = VIEW_ICONS[view] || '';
    item.innerHTML =
      (icon ? '<span class="admin-menu-icon" aria-hidden="true">' + icon + '</span>' : '') +
      '<span class="admin-menu-text">' + escapeHtml(label) + '</span>' +
      '<span class="admin-menu-badge' + (view === 'jobs' ? ' admin-menu-badge--danger' : '') + '" data-menu-badge="' + escapeHtml(view) + '" hidden></span>';
  });
}

function applyAdminSidebarCollapsed(collapsed) {
  const shell = document.getElementById('admin-shell');
  const btn = document.getElementById('admin-sidebar-toggle');
  if (shell) shell.classList.toggle('is-sidebar-collapsed', Boolean(collapsed));
  if (btn) {
    btn.textContent = collapsed ? '»' : '«';
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    btn.title = collapsed ? '展开左侧导航' : '折叠左侧导航';
  }
}

function toggleAdminSidebar() {
  const shell = document.getElementById('admin-shell');
  if (!shell) return;
  const next = !shell.classList.contains('is-sidebar-collapsed');
  applyAdminSidebarCollapsed(next);
  try { window.localStorage.setItem('admin.sidebarCollapsed', next ? '1' : '0'); } catch (_) {}
}

function formatWorkerStatusLabel(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return {
    online: '运行正常', active: '运行正常', ok: '运行正常', healthy: '运行正常',
    running: '正在执行', idle: '空闲待命', offline: '未响应', stale: '响应超时',
    stopped: '已停止', down: '已停止', unknown: '状态未知'
  }[key] || '状态未知';
}

function resolveWorkerHealth(workers) {
  const list = Array.isArray(workers) ? workers.filter(Boolean) : [];
  const hasExplicitRole = list.some(function (w) { return Boolean(w && w.role); });
  const workerCandidates = (hasExplicitRole
    ? list.filter(function (w) { return String(w.role || '').trim().toLowerCase() === 'worker'; })
    : list.slice()
  ).sort(function (a, b) {
    const ta = a && a.last_seen_at ? new Date(a.last_seen_at).getTime() : 0;
    const tb = b && b.last_seen_at ? new Date(b.last_seen_at).getTime() : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
  if (!workerCandidates.length) {
    return {
      healthy: false,
      shortLabel: '未响应',
      detailStatus: '未响应',
      fullText: '未检测到后台任务进程响应',
    };
  }
  const primary = workerCandidates[0];
  const key = String(primary.status || '').trim().toLowerCase();
  const detailStatus = formatWorkerStatusLabel(key);
  let healthy = false;
  let shortLabel = detailStatus;
  if (key === 'online' || key === 'running' || key === 'active' || key === 'ok' || key === 'healthy' || key === 'idle') {
    healthy = true;
    shortLabel = '正常';
  }
  return {
    healthy: healthy,
    shortLabel: shortLabel,
    detailStatus: detailStatus,
    fullText: '后台任务进程：' + detailStatus + '（最近响应 ' + fmtTime(primary.last_seen_at) + '）',
  };
}

function formatWorkerHealthText(workers) {
  return resolveWorkerHealth(workers).fullText;
}

function adminSyncTopbarWorkerStatus(jobsOverview) {
  const statusEl = document.getElementById('admin-topbar-status');
  if (!statusEl) return;
  if (!jobsOverview || !adminCanPermission('jobs.read')) {
    statusEl.innerHTML = '';
    statusEl.hidden = true;
    return;
  }
  const health = resolveWorkerHealth(jobsOverview.workers);
  statusEl.innerHTML =
    '<span class="admin-status-dot' + (health.healthy ? '' : ' admin-status-dot--danger') + '"></span>' +
    '<span>后台任务进程：' + escapeHtml(health.shortLabel) + '</span>';
  statusEl.hidden = false;
}

function adminPaintSidebarBadges(badges, jobsOverview) {
  const safeJobsOverview = adminCanPermission('jobs.read') ? (jobsOverview || null) : null;
  window.__adminLastBadges = { badges: badges || {}, jobsOverview: safeJobsOverview };
  ensureMenuDecorated();
  const map = badges || {};
  document.querySelectorAll('[data-menu-badge]').forEach(function (el) {
    const view = el.getAttribute('data-menu-badge') || '';
    const allowed = adminCanTodoCard(view);
    const n = allowed ? Number(map[view] || 0) : 0;
    if (n > 0) {
      el.textContent = n > 99 ? '99+' : String(n);
      el.hidden = false;
    } else {
      el.textContent = '';
      el.hidden = true;
    }
  });
  adminSyncTopbarWorkerStatus(safeJobsOverview);
}

function setupMenu() {
  ensureMenuDecorated();
  try {
    if (window.localStorage.getItem('admin.sidebarCollapsed') === '1') applyAdminSidebarCollapsed(true);
  } catch (_) {}
  if (window.__adminLastBadges) {
    adminPaintSidebarBadges(window.__adminLastBadges.badges, window.__adminLastBadges.jobsOverview);
  }
  document.querySelectorAll('.admin-menu-item').forEach(function (item) {
    if (item.dataset.menuBound === '1') return;
    item.dataset.menuBound = '1';
    item.addEventListener('click', function () { switchView(item.dataset.view); });
  });
}

// 按动作权限隐藏无权访问的菜单（后端已独立校验，此处仅避免误点）
// 显示态每次重算：撤权后刷新权限即可收起菜单，不需要重新登录；某分组全部无权时自动整组隐藏
function applyMenuPermissions() {
  let firstVisible = null;
  const menuItems = document.querySelectorAll('.admin-menu-item');
  menuItems.forEach(function (item) {
    const perms = VIEW_PERMISSION[item.dataset.view];
    let visible = !perms || !perms.length || adminCanAny(perms);
    if (visible && item.dataset.permission && !adminCanPermission(item.dataset.permission)) visible = false;
    item.style.display = visible ? '' : 'none';
    if (visible && !firstVisible) firstVisible = item;
  });
  document.querySelectorAll('.admin-menu-group').forEach(function (group) {
    const anyVisible = Array.prototype.some.call(
      group.querySelectorAll('.admin-menu-item'),
      function (item) { return item.style.display !== 'none'; }
    );
    group.hidden = !anyVisible;
    group.style.display = anyVisible ? '' : 'none';
  });
  // 当前视图被撤权后落到首个仍有权限的模块，避免停在无权页面
  if (!adminCanPermission('jobs.read') && jobsPollTimer) {
    clearInterval(jobsPollTimer);
    jobsPollTimer = null;
  }
  const active = document.querySelector('.admin-menu-item.active');
  if (menuItems.length > 0 && !firstVisible) {
    adminNavigateHome();
    return;
  }
  if (active && active.style.display === 'none' && firstVisible) {
    switchView(firstVisible.dataset.view);
  }
}

function adminCurrentPermSig() {
  return adminPermissions().slice().sort().join(',');
}

function adminHandlePermissionsChanged() {
  if (!window.__adminBootReady) return;
  applyMenuPermissions();
  const prev = window.__adminLastBadges || { badges: {}, jobsOverview: null };
  adminPaintSidebarBadges(prev.badges, adminCanPermission('jobs.read') ? prev.jobsOverview : null);
  if (window.__adminCurrentView === 'overview' && adminCanView('overview') && window.__adminLastOverviewPayload) {
    adminPaintOverview(window.__adminLastOverviewPayload.d, window.__adminLastOverviewPayload.extra);
  }
  const nextSig = adminCurrentPermSig();
  if (nextSig === adminLastSyncedPermSig || adminPermSyncScheduled) return;
  adminPermSyncScheduled = true;
  Promise.resolve().then(function () {
    adminPermSyncScheduled = false;
    const settledSig = adminCurrentPermSig();
    if (settledSig === adminLastSyncedPermSig) return;
    adminLastSyncedPermSig = settledSig;
    if (typeof window.adminLoadWorkbenchBadges === 'function') {
      window.adminLoadWorkbenchBadges();
    }
    if (window.__adminCurrentView === 'overview' && adminCanView('overview') && typeof window.adminLoadOverview === 'function') {
      window.adminLoadOverview();
    }
  });
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('site:permissions-updated', adminHandlePermissionsChanged);
  window.addEventListener('site:permission-refreshed', adminHandlePermissionsChanged);
}

function adminSwitchViewAct(view) {
  if (view) switchView(String(view));
}
function adminOpenAnalyticsFilter(tab, filterArg) {
  if (!adminCanView('analytics')) return;
  const parts = String(filterArg || '').split('|');
  const feature = parts[0] || '';
  const segment = parts[1] || '';
  if (typeof window.adminAnalyticsPrepareContext === 'function') {
    window.adminAnalyticsPrepareContext({
      tab: String(tab || 'cockpit'),
      feature: feature || 'all',
      segment: segment || 'all',
    });
  }
  switchView('analytics');
}
window.adminOpenAnalyticsFilter = adminOpenAnalyticsFilter;

function adminOpenTodoAct(view, filter) {
  const targetView = String(view || '');
  const targetFilter = String(filter || '');
  if (!targetView || !adminCanView(targetView)) return;
  if (targetView === 'membership' && typeof window.adminMembershipPreparePendingFilter === 'function') {
    window.adminMembershipPreparePendingFilter();
  } else if (targetView === 'holdings-review' && typeof window.adminHoldingsReviewPreparePendingFilter === 'function') {
    window.adminHoldingsReviewPreparePendingFilter(targetFilter);
  } else if (targetView === 'courses' && window.AdminCoursesPresenter && typeof window.AdminCoursesPresenter.preparePendingGrading === 'function') {
    window.AdminCoursesPresenter.preparePendingGrading();
  } else if (targetView === 'feedback' && window.adminFeedbackPresenter && typeof window.adminFeedbackPresenter.preparePendingFilter === 'function') {
    window.adminFeedbackPresenter.preparePendingFilter(targetFilter);
  } else if (targetView === 'arbitrage' && typeof window.adminArbPreparePendingFilter === 'function') {
    window.adminArbPreparePendingFilter();
  } else if (targetView === 'jobs') {
    if (targetFilter.indexOf('slots:') === 0) {
      jobsActiveTab = 'slots';
      jobsPendingSlotStatusFilter = targetFilter.slice(6);
    } else {
      jobsActiveTab = 'alerts';
      jobsPendingSlotStatusFilter = '';
    }
  }
  switchView(targetView, { keepSubQuery: targetView === 'courses', subQuery: targetView === 'courses' ? 'grading' : '' });
}

function adminRefreshCurrentView() {
  const view = window.__adminCurrentView || 'overview';
  if (typeof window.adminLoadWorkbenchBadges === 'function') window.adminLoadWorkbenchBadges();
  switchView(view, { preserveQuery: true });
}

function switchView(view, navOpts) {
  const opts = navOpts || {};
  // 旧链接兼容：原「用户管理」导向合并后的「账号与权限 → 用户」子页
  if (view === 'users') {
    view = 'access';
    if (typeof accessState === 'object' && accessState) accessState.tab = 'users';
  }
  const menuItems = document.querySelectorAll('.admin-menu-item');
  if (menuItems.length > 0 && !adminCanView(view)) {
    const fallbackItem = Array.prototype.find.call(
      menuItems,
      function (item) { return item.style.display !== 'none' && adminCanView(item.dataset.view); }
    );
    if (!fallbackItem) return;
    view = fallbackItem.dataset.view;
  }
  if (view !== 'jobs' && jobsPollTimer) { clearInterval(jobsPollTimer); jobsPollTimer = null; }
  document.querySelectorAll('.admin-menu-item').forEach(function (i) {
    i.classList.toggle('active', i.dataset.view === view);
  });
  document.querySelectorAll('.admin-view').forEach(function (v) {
    v.classList.remove('active');
  });
  const sec = document.getElementById('view-' + view);
  if (sec) sec.classList.add('active');
  const title = document.getElementById('admin-title');
  if (title) title.textContent = VIEW_TITLES[view] || '管理后台';
  const groupTitle = document.getElementById('admin-group-title');
  if (groupTitle) groupTitle.textContent = VIEW_GROUPS[view] || '后台管理';
  const prevView = window.__adminCurrentView;
  window.__adminCurrentView = view;
  try {
    const url = new URL(window.location.href);
    const switchingModule = Boolean(prevView && prevView !== view);
    if (!opts.preserveQuery && switchingModule) {
      ['sub', 'homework', 'attempt', 'request', 'notification'].forEach(function (k) {
        url.searchParams.delete(k);
      });
    }
    if (opts.keepSubQuery && opts.subQuery) {
      url.searchParams.set('sub', opts.subQuery);
    } else if (!opts.preserveQuery && !switchingModule && view === 'holdings-review' && !opts.keepRequestQuery) {
      // 从速办卡进入持仓分析列表时清理可能残留的单据详情参数
      if (url.searchParams.has('request') && prevView === 'overview') {
        url.searchParams.delete('request');
        url.searchParams.delete('notification');
      }
    }
    url.searchParams.set('view', view);
    const nextHref = url.pathname + '?' + url.searchParams.toString();
    if ((window.location.pathname + window.location.search) !== nextHref) {
      window.history.replaceState(null, '', nextHref);
    }
  } catch (_) {}
  if (view === 'overview') renderOverview();
  else if (view === 'analytics') renderAnalytics();
  else if (view === 'system-health' && typeof renderSystemHealth === 'function') renderSystemHealth();
  else if (view === 'users') renderUsers();
  else if (view === 'jobs') renderJobs();
  else if (view === 'settings') renderSettings();
  else if (view === 'access' && typeof renderAccess === 'function') renderAccess();
  else if (view === 'membership' && typeof renderAdminMembership === 'function') renderAdminMembership();
  else if (view === 'holdings-review' && typeof renderAdminHoldingsReview === 'function') renderAdminHoldingsReview();
  else if (view === 'courses' && typeof renderAdminCourses === 'function') renderAdminCourses();
  else if (view === 'audit') renderAudit();
  else if (view === 'ops') renderOps();
  else if (view === 'knowledge') renderKnowledge();
  else if (view === 'feedback') renderAdminFeedback();
  else if (view === 'notifications') renderAdminNotifications();
  else if (view === 'arbitrage') renderArbitrage();
  else renderPlaceholder(view);
}


// ===== U-15c：原内联多语句事件抽为具名函数（data-act 委托调用） =====
function adminUsersSearch() { window.adminUsersSearchApply(document.getElementById('users-search').value); }
// adminUsersReset/adminUsersPrev/adminUsersNext 已迁 admin-presenter.js（搜索/分页状态＋加载编排归 Presenter）
function adminBrokersSearch() { window.adminBrokersSearchApply(document.getElementById('brokers-search').value); }
function adminArbReviewApproved(id) { adminArbReview(id, 'approved'); }
function adminArbReviewRejected(id) { adminArbReview(id, 'rejected'); }

// ====== 工作台总览（三层高密度运营台：核心指标横条 + 获权待办速办卡 + 今日任务/最近操作双栏） ======
function renderOverview() {
  const el = document.getElementById('view-overview');
  if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="spinner u-mx-auto-12" ></div>加载中...</div>';
  window.adminLoadOverview();
}
function adminPaintOverview(d, extra) {
  const el = document.getElementById('view-overview'); if (!el) return;
  window.__adminLastOverviewPayload = { d: d || {}, extra: extra || null };
  const metrics = [
    { label: '平台总用户', value: d.totalUsers ?? 0, sub: '全部注册账号' },
    { label: '今日新增用户', value: d.todayNewUsers ?? 0, sub: '今日新注册' },
    { label: '后台管理人员', value: d.adminUsers ?? 0, sub: '拥有后台管理权限' },
    { label: '已停用账号', value: d.disabledUsers ?? 0, sub: '禁止登录状态' },
    { label: '券商账户', value: d.totalAccounts ?? 0, sub: '全站用户登记合计' },
    { label: '全平台总资产', value: fmt(d.totalAsset || 0), sub: '各账户最新市值合计' }
  ];
  let html = '<div class="admin-metric-strip">' + metrics.map(function (c) {
    return '<div class="admin-metric-cell">' +
      '<div class="admin-metric-label">' + escapeHtml(c.label) + '</div>' +
      '<div class="admin-metric-val">' + escapeHtml(String(c.value)) + '</div>' +
      '<div class="admin-metric-sub">' + escapeHtml(c.sub) + '</div>' +
    '</div>';
  }).join('') + '</div>';

  const rawTodos = extra && Array.isArray(extra.todos) ? extra.todos : [];
  const todos = rawTodos.filter(function (t) { return t && adminCanTodoCard(t.view); });
  if (todos.length) {
    const pendingSum = todos.reduce(function (s, t) { return s + Number(t.count || 0); }, 0);
    html += '<div class="admin-panel-card">' +
      '<div class="admin-panel-head">' +
        '<h3 class="admin-panel-title">待办与异常速办</h3>' +
        '<span class="admin-panel-meta">' + (pendingSum > 0 ? ('当前共 ' + pendingSum + ' 项待处理，点击卡片直达处理页') : '当前各项业务均已处理完毕') + '</span>' +
      '</div>' +
      '<div class="admin-todo-grid">' + todos.map(function (t) {
        const n = Number(t.count || 0);
        const cls = 'admin-todo-card' + (t.isAlert && n > 0 ? ' has-alert' : (n > 0 ? ' has-pending' : ''));
        return '<button type="button" class="' + cls + '" data-act="adminOpenTodoAct" data-arg1="' + escapeHtml(t.view) + '" data-arg2="' + escapeHtml(t.filter || '') + '">' +
          '<span class="admin-todo-top">' +
            '<span class="admin-todo-name">' + escapeHtml(t.title) + '</span>' +
            '<span class="admin-todo-num">' + n + '</span>' +
          '</span>' +
          '<span class="admin-todo-desc">' + escapeHtml(t.desc || '') + '</span>' +
        '</button>';
      }).join('') + '</div>' +
    '</div>';
  }

  const hasSlots = adminCanPermission('jobs.read') && extra && (Array.isArray(extra.jobSlots) || Boolean(extra.jobsOverview));
  const hasAudits = adminCanPermission('audit.read') && extra && Array.isArray(extra.recentAudits);
  if (hasSlots || hasAudits) {
    html += '<div class="admin-overview-split">';
    if (hasSlots) {
      const allSlots = Array.isArray(extra.jobSlots) ? extra.jobSlots : [];
      const ovCounts = (extra.jobsOverview && Array.isArray(extra.jobsOverview.counts))
        ? extra.jobsOverview.counts.reduce(function (m, i) { m[i.status] = Number(i.count || 0); return m; }, {})
        : {};
      const countSum = Object.keys(ovCounts).reduce(function (s, k) { return s + Number(ovCounts[k] || 0); }, 0);
      const plannedTotal = Math.max(countSum, allSlots.length);
      const succeededTotal = ovCounts.succeeded != null
        ? Number(ovCounts.succeeded)
        : allSlots.filter(function (s) { return s.status === 'succeeded' || s.status === 'done'; }).length;
      const waitingPendingExtra = allSlots.filter(function (s) {
        return s.status === 'pending' && Boolean(s.waiting_state && s.waiting_state.waiting);
      }).length;
      const waitingTotal = (ovCounts.waiting_readiness != null
        ? Number(ovCounts.waiting_readiness)
        : allSlots.filter(function (s) { return s.status === 'waiting_readiness'; }).length) + waitingPendingExtra;
      const abnormalTotal = (ovCounts.failed != null || ovCounts.blocked != null || ovCounts.degraded != null)
        ? (Number(ovCounts.failed || 0) + Number(ovCounts.blocked || 0) + Number(ovCounts.degraded || 0))
        : allSlots.filter(function (s) { return s.status === 'failed' || s.status === 'blocked' || s.status === 'degraded'; }).length;

      const sortedSlots = allSlots.slice().sort(function (a, b) {
        const rank = function (s) {
          if (s.status === 'failed' || s.status === 'blocked' || s.status === 'degraded') return 0;
          if (s.status === 'running' || (s.is_late && s.status === 'pending')) return 1;
          if (s.status === 'waiting_readiness' || (s.waiting_state && s.waiting_state.waiting)) return 2;
          if (s.status === 'succeeded' || s.status === 'done') return 3;
          return 4;
        };
        const dr = rank(a) - rank(b);
        if (dr !== 0) return dr;
        const ta = new Date(a.updated_at || a.scheduled_for || 0).getTime() || 0;
        const tb = new Date(b.updated_at || b.scheduled_for || 0).getTime() || 0;
        return tb - ta;
      }).slice(0, 5);
      const slotRows = sortedSlots.length ? sortedSlots.map(function (slot) {
        const waiting = Boolean(slot.waiting_state && slot.waiting_state.waiting);
        const detailBtn = slot.slot_id != null
          ? '<button type="button" class="btn btn-outline btn-xs" data-act="openJobSlotDetail" data-arg1="' + Number(slot.slot_id) + '">详情</button>'
          : '—';
        return '<tr>' +
          '<td>' + escapeHtml(formatSlotDisplayName(slot)) + '</td>' +
          '<td>' + fmtTime(slot.scheduled_for) + '</td>' +
          '<td>' + jobSlotStatusTag(slot.status, slot.is_late, waiting) + '</td>' +
          '<td>' + escapeHtml(slot.data_as_of ? String(slot.data_as_of).slice(0, 10) : '—') + '</td>' +
          '<td class="biz-table-nowrap">' + detailBtn + '</td>' +
        '</tr>';
      }).join('') : '<tr><td colspan="5" class="biz-table-state-cell">今日暂无任务计划</td></tr>';
      html += '<div class="admin-panel-card">' +
        '<div class="admin-panel-head">' +
          '<h3 class="admin-panel-title">今日自动任务动态</h3>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="jobs">查看全部</button>' +
        '</div>' +
        '<div class="admin-job-health-bar">' +
          '<span>计划总数 <b>' + plannedTotal + '</b></span>' +
          '<span>已成功 <b class="u-c-good">' + succeededTotal + '</b></span>' +
          '<span>等待复查 <b>' + waitingTotal + '</b></span>' +
          '<span>异常 <b' + (abnormalTotal > 0 ? ' class="u-c-danger"' : '') + '>' + abnormalTotal + '</b></span>' +
        '</div>' +
        '<div class="biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>计划时间</th><th>状态</th><th>数据日期</th><th>操作</th></tr></thead><tbody>' + slotRows + '</tbody></table></div>' +
      '</div>';
    }
    if (hasAudits) {
      const auditRows = extra.recentAudits.slice(0, 8).map(function (x) {
        const actText = adminAuditActionLabel(x.action);
        const isFail = x && x.result === 'failure';
        const tagCls = isFail ? 'tag tag-over' : 'tag';
        const suffix = isFail ? '（失败）' : '';
        return '<tr>' +
          '<td>' + escapeHtml(String(x.created_at || '').slice(5, 19)) + '</td>' +
          '<td>' + escapeHtml(x.actor || '—') + '</td>' +
          '<td><span class="' + tagCls + '" title="' + escapeHtml(x.action || '') + '">' + escapeHtml(actText + suffix) + '</span></td>' +
          '<td>' + escapeHtml(x.target || '—') + '</td>' +
        '</tr>';
      }).join('') || '<tr><td colspan="4" class="biz-table-state-cell">暂无操作记录</td></tr>';
      html += '<div class="admin-panel-card">' +
        '<div class="admin-panel-head">' +
          '<h3 class="admin-panel-title">最近后台操作记录</h3>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="audit">查看全部</button>' +
        '</div>' +
        '<div class="biz-table-scroll"><table class="biz-table"><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th></tr></thead><tbody>' + auditRows + '</tbody></table></div>' +
      '</div>';
    }
    html += '</div>';
  }
  if (adminCanPermission('analytics.read') && extra && extra.analyticsActivity) {
    const act = extra.analyticsActivity;
    const ms = act.metrics || {};
    const cov = act.coverage || {};
    const sumList = Array.isArray(act.summary) ? act.summary : [];
    const activeVal = ms.registeredUsersActive ? Number(ms.registeredUsersActive.value || 0) : 0;
    const uvVal = ms.visitorUv ? Number(ms.visitorUv.value || 0) : 0;
    const liveVal = ms.recent5mVisitors ? Number(ms.recent5mVisitors.value || 0) : 0;
    const durVal = ms.effectiveDurationSec ? Number(ms.effectiveDurationSec.medianSec || 0) : 0;
    html += '<div class="admin-panel-card">' +
      '<div class="admin-panel-head">' +
        '<h3 class="admin-panel-title">今日运营摘要</h3>' +
        '<span class="admin-panel-meta">口径：' + escapeHtml(cov.statusLabel || '数据完整') +
          (cov.rollupPublishedThrough ? ' · 汇总截至 ' + fmtTime(cov.rollupPublishedThrough) : '') +
          ' <button type="button" class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="analytics">进入数据分析</button></span>' +
      '</div>' +
      '<div class="admin-job-health-bar">' +
        '<span>有效活跃用户 <b>' + activeVal + '</b> 人</span>' +
        '<span>独立访客(估计) <b>' + uvVal + '</b></span>' +
        '<span>人均中位停留 <b>' + durVal + '</b> 秒</span>' +
        '<span>近 5 分钟活跃(估计) <b>' + liveVal + '</b></span>' +
      '</div>' +
      (sumList.length ? '<div class="u-mt-8">' + sumList.map(function (item) {
        const fTab = (item.filter && item.filter.tab) || 'cockpit';
        const fFeat = (item.filter && item.filter.feature) || '';
        const fSeg = (item.filter && item.filter.segment) || '';
        return '<div class="u-mb-8"><button type="button" class="btn btn-ghost btn-sm" data-act="adminOpenAnalyticsFilter" data-arg1="' + escapeHtml(fTab) + '" data-arg2="' + escapeHtml(fFeat + '|' + fSeg) + '">' + escapeHtml(item.text || '') + ' →</button></div>';
      }).join('') + '</div>' : '') +
    '</div>';
  }
  el.innerHTML = html;
}
function adminPaintOverviewError(network) {
  const el = document.getElementById('view-overview'); if (!el) return;
  el.innerHTML = '<div class="admin-placeholder">' + (network ? '加载失败，请点击右上角刷新重试' : '无权限或加载失败') + '</div>';
}

// ====== 用户管理 ======
function renderUsers() {
  const el = document.getElementById('view-users');
  if (!el) return;
  el.innerHTML =
    '<div class="filter-bar">' +
      '<input id="users-search" placeholder="搜索账号" value="' + escapeHtml(window.adminUsersState.search) + '" class="u-input-sm">' +
      '<button class="btn btn-primary btn-sm" data-act="adminUsersSearch">搜索</button>' +
      '<button class="btn btn-outline btn-sm" data-act="adminUsersReset">重置</button>' +
    '</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>账号</th><th>角色</th><th>状态</th><th>账户数</th><th>注册时间</th><th>操作</th></tr></thead>' +
      '<tbody id="users-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody>' +
    '</table></div>' +
    '<div class="earnings-pager" id="users-pager"></div>';
  const searchInput = document.getElementById('users-search');
  if (searchInput) searchInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') window.adminUsersSearchApply(searchInput.value);
  });

  // 事件委托：操作按钮
  document.getElementById('users-tbody').addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const u = btn.dataset.username;
    const action = btn.dataset.action;
    if (action === 'status') adminToggleStatus(u, btn.dataset.cur);
    else if (action === 'role') adminToggleRole(u, btn.dataset.cur);
    else if (action === 'pwd') adminResetPwd(u);
    else if (action === 'del') adminDeleteUser(u);
    else if (action === 'detail') adminShowDetail(u);
  });

  loadUsersData();
}

function adminSetUsersSearch(value) {
  const input = document.getElementById('users-search'); if (input) input.value = value;
}

// 用户列表渲染（View）：加载编排与搜索/分页状态在 admin-presenter.js，本入口只做展示。
function adminPaintUsers(d, offset) {
  const limit = window.adminUsersState.limit;
  const tbody = document.getElementById('users-tbody');
  const pager = document.getElementById('users-pager');
  if (!d.list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无用户</td></tr>';
  } else {
    tbody.innerHTML = d.list.map(function (u) {
      const isAdmin = u.role === 'admin';
      const disabled = u.status && u.status !== 'active';
      const roleTag = isAdmin ? '<span class="tag tag-a">管理员</span>' : '<span class="tag">普通用户</span>';
      const statusTag = disabled ? '<span class="tag tag-over">已禁用</span>' : '<span class="tag tag-ok">正常</span>';
      const created = u.created_at ? String(u.created_at).replace('T', ' ').slice(0, 19) : '—';
      const self = u.username === (adminProfile && adminProfile.username);
      return '<tr>' +
        '<td>' + escapeHtml(u.username) + (self ? ' <span class="tag tag-ok">我</span>' : '') + '</td>' +
        '<td>' + roleTag + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td>' + (u.account_count || 0) + '</td>' +
        '<td>' + created + '</td>' +
        '<td class="biz-table-nowrap">' +
          '<button class="btn btn-sm btn-outline" data-action="detail" data-username="' + escapeHtml(u.username) + '">详情</button> ' +
          '<button class="btn btn-sm ' + (disabled ? 'btn-success' : 'btn-warning') + '" data-action="status" data-username="' + escapeHtml(u.username) + '" data-cur="' + (disabled ? 'disabled' : 'active') + '">' + (disabled ? '启用' : '禁用') + '</button> ' +
          '<button class="btn btn-sm btn-ghost" data-action="pwd" data-username="' + escapeHtml(u.username) + '">重置密码</button> ' +
          '<button class="btn btn-sm btn-danger" data-action="del" data-username="' + escapeHtml(u.username) + '"' + (self ? ' disabled title="不能删除自己"' : '') + '>删除</button> ' +
        '</td>' +
      '</tr>';
    }).join('');
  }
  // 分页
  const start = d.total === 0 ? 0 : offset + 1;
  const end = Math.min(offset + limit, d.total);
  pager.innerHTML =
    '<span class="pager-info">共 ' + d.total + ' 条，当前 ' + start + '-' + end + '</span>' +
    '<button class="btn btn-sm btn-outline" ' + (offset <= 0 ? 'disabled' : 'data-act="adminUsersPrev"') + '>上一页</button>' +
    '<button class="btn btn-sm btn-outline" ' + (end >= d.total ? 'disabled' : 'data-act="adminUsersNext"') + '>下一页</button>';
}
function adminPaintUsersError(network) {
  const tbody = document.getElementById('users-tbody');
  tbody.innerHTML = network
    ? '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">网络错误，请重试</td></tr>'
    : '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}


function adminResetPwd(username) {
  openAdminModal('重置密码 - ' + username,
    '<div class="form-group"><label>新密码（至少6位）</label><input id="admin-pwd-input" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="输入新密码" class="u-input ui-secret-input"></div>',
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-primary" data-act="doAdminResetPwd" data-arg1="' + escapeHtml(username) + '">确定重置</button>'
  );
}
function doAdminResetPwd(username) {
  const input = document.getElementById('admin-pwd-input');
  return window.adminResetUserPassword(username, input ? input.value : '');
}

function adminDeleteUser(username) {
  openAdminModal('删除用户 - ' + username,
    '<p class="u-note-14">确定删除该用户吗？将<b>同时删除其全部持仓、交易、账户与净值数据</b>，且不可恢复。</p>',
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-danger" data-act="doAdminDeleteUser" data-arg1="' + escapeHtml(username) + '">确认删除</button>'
  );
}
function adminPaintUserDetail(username, d) {
    const brokerDisplay = function (b) {
      const raw = String(b || '').trim();
      if (!raw || raw.toLowerCase() === 'other') return '其他券商';
      return raw;
    };
    const accts = (d.accounts || []).map(function (a) {
      return '<div class="profile-acct">' + escapeHtml(a.account_name) + ' <span class="tag">' + escapeHtml(brokerDisplay(a.broker)) + '</span></div>';
    }).join('') || '<div class="acct-empty">暂无账户</div>';
    const created = d.created_at ? String(d.created_at).replace('T', ' ').slice(0, 19) : '—';
    const last = d.last_login ? String(d.last_login).replace('T', ' ').slice(0, 19) : '—';
    openAdminModal('用户详情 - ' + username,
      '<div class="info-row"><span>账号</span><span>' + escapeHtml(d.username) + '</span></div>' +
      '<div class="info-row"><span>角色</span><span>' + (d.role === 'admin' ? '管理员' : '普通用户') + '</span></div>' +
      '<div class="info-row"><span>状态</span><span>' + (d.status === 'active' ? '正常' : '已禁用') + '</span></div>' +
      '<div class="info-row"><span>邮箱</span><span>' + escapeHtml(d.email || '—') + '</span></div>' +
      '<div class="info-row"><span>注册时间</span><span>' + created + '</span></div>' +
      '<div class="info-row"><span>最后登录</span><span>' + last + '</span></div>' +
      '<div class="acct-section-title u-mt-16" >券商账户</div>' + accts
    );
}

// ====== 占位（模块后续任务填充）======
function renderPlaceholder(view) {
  const el = document.getElementById('view-' + view);
  if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="icon">🚧</div>' +
    (VIEW_TITLES[view] || '该模块') + ' · 建设中</div>';
}

// ====== 券商管理 ======
const MARKET_TEXT = { A: '中国A股', H: '中国港股', U: '美股' };
const MARKET_OPTS = '<option value="A">中国A股</option><option value="H">中国港股</option><option value="U">美股</option>';

function renderBrokers() {
  const el = document.getElementById('view-brokers');
  if (!el) return;
  el.innerHTML =
    '<div class="filter-bar">' +
      '<input id="brokers-search" placeholder="搜索券商名/代码" value="' + escapeHtml(brokersSearch) + '" class="u-input-sm">' +
      '<select id="brokers-market" data-act="adminBrokersMarketChange" data-use-value class="u-input-sm">' +
        '<option value="">全部市场</option>' + MARKET_OPTS + '</select>' +
      '<button class="btn btn-primary btn-sm" data-act="adminBrokersSearch">搜索</button>' +
      '<button class="btn btn-outline btn-sm" data-act="adminBrokersReset">重置</button>' +
      '<button class="btn btn-success btn-sm u-ml-auto"  data-act="openBrokerForm">+ 新增券商</button>' +
    '</div>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>代码</th><th>名称</th><th>市场</th><th>导入单位</th><th>排序</th><th>操作</th></tr></thead>' +
      '<tbody id="brokers-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody>' +
    '</table></div>';
  const brokerSearchInput = document.getElementById('brokers-search');
  if (brokerSearchInput) brokerSearchInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') adminBrokersSearch();
  });
  const msel = document.getElementById('brokers-market');
  if (msel) msel.value = brokersMarket;
  document.getElementById('brokers-tbody').addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const code = btn.dataset.code;
    if (btn.dataset.action === 'edit') openBrokerForm(code);
    else if (btn.dataset.action === 'del') deleteBrokerConfirm(code);
  });
  loadBrokersData();
}

function adminPaintBrokers(d) {
  const tbody = document.getElementById('brokers-tbody'); if (!tbody) return;
    if (!d.list.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无券商</td></tr>';
    } else {
      tbody.innerHTML = d.list.map(function (b) {
        return '<tr>' +
          '<td>' + escapeHtml(b.code) + '</td>' +
          '<td>' + escapeHtml(b.name) + '</td>' +
          '<td><span class="tag">' + (MARKET_TEXT[b.market] || escapeHtml(b.market || '')) + '</span></td>' +
          '<td>' + (b.import_unit === 'lot' ? '<span class="tag tag-a">手</span>' : '<span class="tag">张</span>') + '</td>' +
          '<td>' + (b.sort_order || 0) + '</td>' +
          '<td class="biz-table-nowrap">' +
            '<button class="btn btn-sm btn-outline" data-action="edit" data-code="' + escapeHtml(b.code) + '">编辑</button> ' +
            '<button class="btn btn-sm btn-danger" data-action="del" data-code="' + escapeHtml(b.code) + '">删除</button>' +
          '</td>' +
        '</tr>';
      }).join('');
    }
}
function adminPaintBrokersError(network) {
  const tbody = document.getElementById('brokers-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误，请重试' : '加载失败') + '</td></tr>';
}

function openBrokerForm(code) {
  window.adminInvalidateBrokerDetail();
  const isEdit = !!code;
  let body = '<input type="hidden" id="broker-code-old" value="' + (isEdit ? escapeHtml(code) : '') + '">' +
    '<div class="form-group"><label>券商代码（唯一，如 huatai）</label><input id="broker-code" ' + (isEdit ? 'value="' + escapeHtml(code) + '" disabled' : '') + ' placeholder="英文代码" class="u-input"></div>' +
    '<div class="form-group"><label>券商名称</label><input id="broker-name" placeholder="如 华泰证券" class="u-input"></div>' +
    '<div class="form-group"><label>市场</label><select id="broker-market" class="u-input">' + MARKET_OPTS + '</select></div>' +
    '<div class="form-group"><label>导入数量单位（持仓导入时，「手」券商的上交所债券按 1手=10张 自动换算）</label><select id="broker-unit" class="u-input"><option value="sheet">张（默认，无需换算）</option><option value="lot">手（如华泰上交所债券）</option></select></div>' +
    '<div class="form-group"><label>排序（数字越小越靠前）</label><input id="broker-sort" type="number" value="0" class="u-input"></div>';
  openAdminModal(isEdit ? '编辑券商' : '新增券商', body,
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-primary" data-act="submitBroker">保存</button>'
  );
  if (isEdit) window.adminLoadBrokerDetail(code);
}
function adminPaintBrokerDetail(b) {
  const n = document.getElementById('broker-name'); if (n) n.value = b.name || '';
  const m = document.getElementById('broker-market'); if (m) m.value = b.market || 'A';
  const u = document.getElementById('broker-unit'); if (u) u.value = b.import_unit || 'sheet';
  const order = document.getElementById('broker-sort'); if (order) order.value = b.sort_order || 0;

}

async function submitBroker() {
  const old = document.getElementById('broker-code-old').value;
  const isEdit = !!old;
  const code = isEdit ? old : (document.getElementById('broker-code').value || '').trim();
  const name = (document.getElementById('broker-name').value || '').trim();
  const market = document.getElementById('broker-market').value;
  const import_unit = document.getElementById('broker-unit').value || 'sheet';
  const sort_order = parseInt(document.getElementById('broker-sort').value, 10) || 0;
  return window.adminSubmitBroker({ isEdit, code, name, market, import_unit, sort_order });
}

function deleteBrokerConfirm(code) {
  openAdminModal('删除券商 - ' + code,
    '<p class="u-note-14">确定删除该券商吗？删除后，历史账户中曾选择此券商的将不再能在下拉中找到该选项（账户数据不会丢失）。</p>',
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-danger" data-act="doDeleteBroker" data-arg1="' + escapeHtml(code) + '">确认删除</button>'
  );
}

// ====== 操作日志（审计） ======
const AUDIT_MODULE_LABELS = {
  user: '账号管理',
  access: '角色与权限',
  membership: '社群会员',
  holdings_review: '持仓分析',
  course: '在线课程',
  classroom: '模拟沙盘',
  broker: '券商管理',
  job: '任务调度',
  holiday: '休市日历',
  model: '大模型配置',
  settings: '系统设置',
  circuit: '接口保护',
  knowledge: '文章与评论',
  feedback: '用户反馈',
  notification: '群发通知',
  arbitrage: '套利审核',
  bond: '可转债数据',
  stock_selection: '股票筛选',
  market: '市场指标',
  benchmark: '标杆组合',
  analytics: '运营分析'
};

const ADMIN_AUDIT_ACTION_LABELS = {
  user_status: '启用/停用账号',
  user_role: '调整管理员身份',
  user_password: '重置用户密码',
  user_password_reset: '重置用户密码',
  user_delete: '删除用户账号',
  access_member_roles: '调整成员角色',
  access_member_overrides: '调整个人权限微调',
  access_role_create: '新建角色',
  access_role_update: '修改角色配置',
  access_role_clone: '复制创建自定义角色',
  access_role_toggle: '启用/停用自定义角色',
  access_role_delete: '删除角色',
  access_role_permissions: '调整角色权限',
  access_routing_update: '修改反馈通知收件人',
  access_backfill: '初始化历史角色权限',
  access_classroom_close: '强制关闭沙盘课堂',
  membership_batch_create: '创建会员登记批次',
  membership_batch_update: '更新会员登记批次',
  membership_claim_approve: '通过会员加入申请',
  membership_claim_reject: '驳回会员加入申请',
  membership_claim_revoke: '撤回已开通会员资格',
  membership_verify_phones: '批量核对会员手机号',
  membership_member_grant: '手动开通社群会员',
  membership_member_revoke: '取消社群会员资格',
  holdings_review_claim: '领取持仓分析单据',
  holdings_review_assign: '指派持仓分析处理人',
  holdings_review_reassign: '改派持仓分析处理人',
  holdings_review_reply: '发布持仓分析报告',
  holdings_review_status: '更新持仓分析状态',
  holdings_review_default_handler: '修改默认接单处理人',
  holdings_review_default_handler_update: '修改默认接单处理人',
  holdings_review_period_grant: '发放持仓分析年度额度',
  course_create: '新建在线课程',
  course_update: '编辑在线课程',
  course_publish: '发布/下架课程',
  course_delete: '删除在线课程',
  course_staff_upsert: '添加课程负责人或助教',
  course_staff_remove: '移除课程负责人或助教',
  course_chapter_create: '新增课程章节',
  course_chapter_delete: '删除课程章节',
  course_lesson_create: '新建课程课时',
  course_lesson_update: '编辑课程课时',
  course_lesson_delete: '删除课程课时',
  course_lesson_submission_state: '开关课后作业收件',
  course_lesson_peer_share: '切换作业公开互看',
  course_enrollment_add: '加入课程白名单',
  course_enrollment_upsert: '更新课程白名单',
  course_enrollment_remove: '移除课程白名单',
  course_homework_grade: '批改课程作业',
  course_homework_moderation: '调整作业互看管控',
  classroom_create: '创建模拟沙盘课堂',
  classroom_handover: '移交沙盘课堂负责教师',
  classroom_close: '结束模拟沙盘课堂',
  broker_create: '新增券商',
  broker_update: '编辑券商',
  broker_delete: '删除券商',
  job_backfill: '手动补漏收盘数据',
  job_holiday_sync: '同步交易所休市日',
  job_retry: '人工补跑自动任务',
  job_validate: '重新校验任务数据',
  job_acknowledge: '确认任务异常',
  job_alert_resend: '重发任务告警邮件',
  job_alert_acknowledge: '确认任务告警',
  job_alert_test: '发送测试告警邮件',
  job_alert_resolution_failed: '任务告警恢复邮件异常',
  job_alert_legacy_alias_resolved: '旧任务别名告警归并恢复',
  job_alert_history_reconciled: '历史任务告警状态对账',
  alert_disposition_correct: '修正告警归并状态',
  job_classroom_window_backfill: '排队补齐沙盘历史行情',
  holiday_update: '保存休市日历',
  model_create: '新增识别模型',
  model_update: '编辑识别模型',
  model_delete: '删除识别模型',
  model_test: '测试识别模型',
  model_default: '设为默认识别模型',
  model_move: '调整识别模型顺序',
  settings_update: '修改站点全局参数',
  settings_external_api: '保存外部数据源密钥',
  settings_external_api_switch: '切换数据源主备模式',
  settings_external_api_test: '测试外部数据源连通性',
  settings_external_api_policies: '保存接口限流策略',
  external_circuit_open: '触发外部接口保护',
  external_circuit_reset: '解除外部接口保护',
  ks_category_create: '新建文章分类',
  ks_category_update: '编辑文章分类',
  ks_category_move: '调整文章分类顺序',
  ks_category_delete: '删除文章分类',
  ks_article_create: '新建投资笔记',
  ks_article_reorder: '调整分类内文章顺序',
  ks_article_update: '编辑投资笔记',
  ks_article_delete: '删除投资笔记',
  ks_article_publish: '发布投资笔记',
  ks_article_unpublish: '撤回投资笔记',
  ks_comment_delete: '删除文章评论',
  ks_import_url: '通过链接导入文章',
  ks_import_file: '通过文件导入文章',
  knowledge_article_status: '发布/撤回投资笔记',
  knowledge_article_delete: '删除投资笔记',
  knowledge_comment_delete: '删除文章评论',
  knowledge_user_permission: '调整笔记写作权限',
  feedback_update: '处理用户反馈',
  feedback_assign: '指派反馈负责人',
  feedback_comment: '回复用户反馈',
  feedback_delete: '删除用户反馈',
  notification_batch_create: '创建群发通知草稿',
  notification_batch_update: '编辑群发通知内容',
  notification_batch_confirm: '确认并投递群发通知',
  notification_batch_cancel: '取消群发通知批次',
  notification_batch_retry: '重发失败通知',
  arbitrage_sync: '手动同步套利公告',
  arbitrage_reparse: '重新解析套利公告',
  arbitrage_review: '审核套利机会',
  arbitrage_update: '编辑套利事件条款',
  arbitrage_edit: '编辑套利事件条款',
  bond_safety_refresh: '手动刷新可转债安全评分',
  bond_valuation_refresh: '手动刷新可转债估值',
  stock_selection_settings: '修改选股策略参数',
  stock_selection_simulation: '执行选股模拟试算',
  stock_selection_queue: '排队执行选股归档任务',
  stock_selection_backfill_queue: '排队补跑历史选股归档',
  stock_selection_backtest: '运行选股历史回测',
  market_cycle_horizon: '调整市场周期展示区间',
  market_rate_import: '导入市场利率数据',
  market_fed_import: '导入美联储利率数据',
  benchmark_publish: '发布标杆持仓组合',
  benchmark_privatize: '撤回公开标杆持仓',
  benchmark_update: '更新标杆持仓组合',
  'analytics.people_query': '查询个人行为名单',
  'analytics.people_journey': '查看个人行为轨迹',
  'analytics.internal_override': '修正内部流量归类'
};

function adminAuditActionLabel(action) {
  const raw = String(action || '').trim();
  if (!raw) return '—';
  if (ADMIN_AUDIT_ACTION_LABELS[raw]) return ADMIN_AUDIT_ACTION_LABELS[raw];
  // 若含中文则已是白话标签
  if (/[\u4e00-\u9fa5]/.test(raw)) return raw;
  const prefixMap = [
    ['holdings_review_', '持仓分析'],
    ['external_circuit_', '接口保护'],
    ['stock_selection_', '股票筛选'],
    ['notification_', '群发通知'],
    ['membership_', '社群会员'],
    ['arbitrage_', '套利审核'],
    ['knowledge_', '文章与评论'],
    ['ks_', '文章与评论'],
    ['classroom_', '模拟沙盘'],
    ['benchmark_', '标杆组合'],
    ['feedback_', '用户反馈'],
    ['settings_', '系统设置'],
    ['access_', '角色与权限'],
    ['course_', '在线课程'],
    ['broker_', '券商管理'],
    ['holiday_', '休市日历'],
    ['market_', '市场指标'],
    ['model_', '大模型配置'],
    ['user_', '账号管理'],
    ['bond_', '可转债数据'],
    ['job_', '任务调度']
  ];
  const verbMap = {
    create: '新建', add: '添加', update: '修改', edit: '编辑', delete: '删除', remove: '移除',
    approve: '审核通过', reject: '审核驳回', review: '审核', sync: '同步', refresh: '刷新',
    reset: '重置', retry: '重试', confirm: '确认', cancel: '取消', close: '关闭',
    publish: '发布', assign: '指派', claim: '认领', grade: '批改', test: '测试',
    status: '状态变更', grant: '授权', revoke: '撤权', reparse: '重新解析'
  };
  for (let i = 0; i < prefixMap.length; i++) {
    if (raw.indexOf(prefixMap[i][0]) === 0) {
      const rest = raw.slice(prefixMap[i][0].length);
      const parts = rest.split('_');
      const lastVerb = verbMap[parts[parts.length - 1]] || verbMap[parts[0]] || '操作';
      return prefixMap[i][1] + ' · ' + lastVerb;
    }
  }
  return '后台管理操作';
}
window.adminAuditActionLabel = adminAuditActionLabel;

function renderAudit() {
  const el = document.getElementById('view-audit'); if (!el) return;
  el.innerHTML =
    '<div class="filter-bar">' +
      '<select id="audit-filter-module" class="u-input-sm"><option value="">全部模块</option></select>' +
      '<input id="audit-filter-actor" placeholder="操作人账号" class="u-input-sm" />' +
      '<select id="audit-filter-result" class="u-input-sm"><option value="">全部结果</option><option value="success">成功</option><option value="failure">失败</option></select>' +
      '<button class="btn btn-primary btn-sm" data-act="loadAuditData">筛选</button>' +
      '<button class="btn btn-outline btn-sm u-ml-auto" data-act="loadAuditData">刷新</button>' +
    '</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>结果</th><th>详情</th></tr></thead>' +
    '<tbody id="audit-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  const actorInput = document.getElementById('audit-filter-actor');
  if (actorInput) actorInput.addEventListener('keydown', function (event) { if (event.key === 'Enter') loadAuditData(); });
  loadAuditData();
}
function loadAuditData() {
  if (!document.getElementById('audit-tbody')) return;
  const moduleSel = document.getElementById('audit-filter-module');
  const actorInp = document.getElementById('audit-filter-actor');
  const resultSel = document.getElementById('audit-filter-result');
  return window.adminLoadAuditData({ module: moduleSel ? moduleSel.value : '', actor: actorInp ? actorInp.value.trim() : '', result: resultSel ? resultSel.value : '' });
}
function adminPaintAudit(d) {
  const tb = document.getElementById('audit-tbody'); if (!tb) return;
  const moduleSel = document.getElementById('audit-filter-module');
    if (moduleSel && d.modules) {
      d.modules.forEach(function (k) {
        if (!moduleSel.querySelector('option[value="' + k + '"]')) {
          const o = document.createElement('option'); o.value = k; o.textContent = AUDIT_MODULE_LABELS[k] || '其他模块'; moduleSel.appendChild(o);
        }
      });
    }
    if (!d.list.length) { tb.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无操作记录</td></tr>'; return; }
    tb.innerHTML = d.list.map(function (x) {
      const isFail = x.result === 'failure';
      const rc = isFail ? 'tag-over' : 'tag-ok';
      const rt = isFail ? '失败' : '成功';
      const actionLabel = adminAuditActionLabel(x.action);
      return '<tr><td>' + escapeHtml(x.created_at || '') + '</td><td>' + escapeHtml(x.actor || '') + '</td><td><span class="tag" title="' + escapeHtml(x.action || '') + '">' + escapeHtml(actionLabel) + '</span></td><td>' + escapeHtml(x.target || '') + '</td><td><span class="tag ' + rc + '">' + rt + '</span></td><td class="biz-table-note-cell biz-table-note-cell--360 biz-table-break-all">' + escapeHtml(translateJobText(x.detail || '')) + '</td></tr>';
    }).join('');
}
function adminPaintAuditError(network) {
  const tb = document.getElementById('audit-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误' : '加载失败') + '</td></tr>';
}

// ====== 启动 ======
async function initAdminApp() {
  const ok = await checkAuth();
  if (!ok) return;
  setupMenu();
  applyMenuPermissions();
  adminLastSyncedPermSig = adminCurrentPermSig();
  window.__adminBootReady = true;
  // 从首个已授权的后台模块进入：没有概览权限的账号不会被留在无权页面；兼容旧 ?view=users 导向账号与权限「用户」子页
  const rawRequestedView = new URLSearchParams(window.location.search).get('view');
  const isLegacyUsersRequest = rawRequestedView === 'users';
  const lookupView = isLegacyUsersRequest ? 'access' : rawRequestedView;
  const requestedItem = lookupView
    ? document.querySelector('.admin-menu-item[data-view="' + lookupView.replace(/"/g, '') + '"]')
    : null;
  const active = document.querySelector('.admin-menu-item.active');
  const firstVisible = Array.prototype.find.call(
    document.querySelectorAll('.admin-menu-item'),
    function (item) { return item.style.display !== 'none'; }
  );
  const startView = (requestedItem && requestedItem.style.display !== 'none')
    ? (isLegacyUsersRequest ? 'users' : requestedItem.dataset.view)
    : ((active && active.style.display !== 'none')
      ? active.dataset.view
      : (firstVisible ? firstVisible.dataset.view : 'overview'));
  switchView(startView, { preserveQuery: true });
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () { initAdminApp(); });
} else {
  Promise.resolve().then(function () { initAdminApp(); });
}

// ========== 管理后台前端逻辑 ==========
let jobsPollTimer = null;
let jobsVisibilityBound = false;
let jobsActiveTab = 'slots';
let jobsPendingSlotStatusFilter = null;
let adminPermSyncScheduled = false;
let adminLastSyncedPermSig = null;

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

// ====== 定时任务监控 ======
const JOB_LABELS = {
  company_financial_incremental_sync: '公司财务增量同步',
  index_baseline: '指数基线补齐',
  index_recent: '指数每日补齐',
  nav_snapshot: '净值快照',
  hk_rate: '港币汇率更新',
  bond_safety_refresh: '可转债安全评分',
  convertible_bond_universe_refresh: '可转债行情同步',
  convertible_bond_redemption_announcement_sync: '可转债强赎公告同步',
  convertible_bond_revision_motive_inputs_sync: '下修动机输入增量同步',
  convertible_bond_revision_motive_calculate: '下修动机评分计算',
  convertible_bond_announcement_history_sync: '可转债下修与转股价公告事实同步',
  convertible_bond_announcement_reparse: '可转债旧公告重新解析',
  convertible_bond_valuation_refresh: '可转债估值预警',
  stock_analysis_refresh: '个股分析刷新',
  stock_selection_daily_cn: 'A股日度选股',
  stock_selection_daily_hk: '港股日度选股',
  stock_selection_weekly_cn: 'A股周度选股',
  stock_selection_weekly_hk: '港股周度选股',
  ipo_calendar_refresh: '打新日历与日报',
  ipo_history_sync: 'IPO事实同步',
  market_volatility_sync: '股市波动指标同步',
  hk_trade_rules_sync: '港股每手股数同步',
  hk_trade_calendar_sync: '港交所交易日历同步',
  hk_ipo_preopen: '港股IPO盘前事实同步',
  hk_ipo_postclose: '港股IPO盘后事实同步',
  hk_ipo_enrichment: '港股IPO官方文件补全',
  arbitrage_sync: '套利公告同步',
  arbitrage_reparse: '套利公告重新解析',
  holiday_sync: '休市日历同步',
  site_analytics_retention: '网站统计数据保留清理',
  site_analytics_rollup: '网站统计日级汇总',
  convertible_bond_quotes_refresh: '可转债盘中共享行情刷新（已停排）',
  storage_retention: '数据库存储保留清理',
  notification_dispatch: '站内通知投递',
  account_price_backfill: '账户补齐行情与持仓基准',
  classroom_window_backfill: '沙盘历史窗口补齐',
  // 波次二凌晨收敛任务（阶段 2/3）：同一批既有业务执行函数在凌晨按序串行，中文名称与旧任务保持可区分。
  cn_stock_eod_sync: 'A股日终与财报指数波动同步',
  hk_stock_eod_sync: '港股日终与财报同步',
  convertible_bond_eod_sync: '可转债主档日线与持有人同步',
  exchange_announcements_sync: '交易所公告统一采集与分发',
  bond_analytics_refresh: '可转债估值与安全评分刷新',
  stock_analytics_refresh: '个股分析与选股轻量归档刷新',
  system_retention: '系统数据保留与投影对账清理',
  manual_backfill: '手动补漏收盘数据',
  manual_holiday_sync: '手动核对休市日历',
  worker_health: '后台任务进程健康监控',
};
const JOB_FIELD_LABELS = {
  reason: '执行原因', executable: '执行程序', retryOf: '关联重试', ok: '执行结果', source: '数据来源', bootstrap: '是否首次初始化',
  window_start: '开始日期', window_end: '结束日期', fetched: '获取数量', inserted: '新增数量', refreshed: '更新数量', completed_fields: '已补全字段数',
  first_day: '首日表现', quality: '数据质量', missing_records: '缺少记录数', missing_fields: '缺少字段数', calendar_diff: '日历差异数',
  enrichment: '数据补充', attempted: '尝试处理数', updated: '更新数量', pending: '待处理数量', failed: '失败数量', remaining: '剩余数量',
  cycleMetrics: '波动指标', cnYield: '中债收益率', csi300Pe: '沪深300市盈率', csiAllPe: '中证全指市盈率', hsiPe: '恒生指数市盈率',
  usTreasuryYield: '美国十年期国债收益率', csi300Valuation: '沪深300估值', moneySupply: '货币供应', aShareMarketCap: 'A股市值', m2MarketCap: 'M2市值',
  trade_date: '交易日期', tradeDate: '交易日期', data_as_of: '数据日期', dataAsOf: '数据日期', runId: '执行编号', detail: '说明', error: '错误',
  count: '数量', total: '总数', saved: '写入数量', synced: '同步数量', skipped: '跳过数量', errors: '错误数量', message: '说明', output: '执行日志',
  recorded: '记录数量', accounts: '账户数量', missingDates: '缺少日期', rate: '汇率', expected: '目标日期', last: '最新日期', previous: '上次执行',
  days: '交易日数量', recovered: '恢复数量', result: '同步结果', label: '任务类别', modelVersion: '模型版本', incomplete: '数据是否不完整',
  status: '状态', caseId: '事件编号', parse_pending: '待解析数量', parse_exhausted: '解析失败数量', unsupported: '是否支持',
  // 任务/选股类结果（#101）：避免未登记字段一律显示「任务信息」。
  job: '任务', jobCode: '任务', job_code: '任务', mode: '任务模式', market: '市场',
  periodType: '报告周期', periodKey: '报告期', periodStart: '周期开始', periodEnd: '周期结束',
  asOfDate: '数据日期', shadow: '影子批次', qualityStatus: '数据质量', businessStatus: '业务状态',
  pendingCount: '待补数量', qualityReasons: '影响质量的原因', readinessStatus: '就绪状态',
  publishDatasets: '是否发布数据集', publishDatasetCodes: '本次更新的数据', publish_dataset_codes: '本次更新的数据', stageComplete: '阶段是否完成',
  stageCompletedKind: '阶段结果', continuationRequired: '是否需要续批', nextCheckAt: '下次复查时间',
  pendingStages: '待完成步骤', waitReason: '等待原因', waitReasons: '等待原因', missingDatasets: '缺少的数据',
  selectionRunId: '选股批次编号', published: '是否已发布', targetDate: '目标日期', target_trade_date: '目标日期',
  continuationCount: '已续批次数', continuationMaxBatches: '续批次数上限', noProgressCount: '连续无进展次数',
  slotExternalCallsTotal: '本槽位外部请求数', slotExternalCallsLimit: '本槽位请求上限',
  lastRemaining: '剩余数量', datasetDiagnostics: '数据集明细', failedDatasets: '失败的数据集',
  waitContext: '等待范围', pendingObjects: '待补对象', queryStatus: '查询状态', coverageStatus: '覆盖状态',
  partition_row_count: '分区行数', quality_status: '数据质量状态', query_status: '查询状态', coverage_status: '覆盖状态',
  run_id: '执行编号', period_type: '报告周期', period_key: '报告期', is_shadow: '是否影子批次',
  stage_completed_kind: '阶段结果', zeroSelection: '是否零入选', selectionPending: '选股待补数量',
  membershipPending: '成分待补数量', publishedFormal: '是否正式发布', publicationFailed: '发布是否失败',
  nextSelectionRecheckAt: '选股下次复查时间', datasetCode: '数据集代码', businessDate: '业务日期',
  // 后台结果中常见的内部子结构（字段名/分区名）也必须有中文名，不能裸露在业务列表。
  repoDailyRates: '逆回购日利率', analysis_inputs: '可转债资料输入',
  stock_selection_daily_cn: 'A股日度选股分区', stock_selection_daily_hk: '港股日度选股分区',
  stock_selection_weekly_cn: 'A股周度选股分区', stock_selection_weekly_hk: '港股周度选股分区',
  selection_daily_cn: 'A股日度选股', selection_daily_hk: '港股日度选股',
  selection_weekly_cn: 'A股周度选股', selection_weekly_hk: '港股周度选股',
};
// 生产后台任务高频返回的状态/原因码 → 直白中文（F-05）。
// 同一份映射同时供精确值匹配（JOB_VALUE_LABELS）与自由文本整词替换
// （JOB_TEXT_CODE_LABELS）复用，避免 non_trading_day、verified_no_change、
// circuit_open 等内部码裸露在业务列表。
const JOB_REASON_CODE_LABELS = {
  non_trading_day: '非交易日跳过', skipped_non_trading_day: '非交易日跳过',
  market_closed: '未开市或已休市', market_closed_or_unknown: '未开市或休市状态未知', market_not_closed: '尚未收盘',
  verified_no_change: '已核验无新增变化', no_new_data: '无新增数据',
  no_change: '无变化', no_changes: '无变化',
  circuit_open: '数据源接口临时熔断', source_circuit_open: '数据源接口临时熔断',
  rate_limited: '触发上游限流，等待恢复', rate_limit: '触发上游限流，等待恢复',
  timeout: '执行超时', slot_timeout: '执行超时',
  not_run: '本阶段未执行', no_missing_data: '没有缺失数据', coverage_ok: '数据覆盖已满足',
  no_market_data: '没有行情数据', no_verified_rows: '没有可核验数据',
  historical_target_unsupported: '不支持历史目标日期', future_target_unsupported: '不支持未来目标日期',
  invalid_target_date: '目标日期无效', invalid_target_codes: '目标代码无效', target_records_not_found: '未找到目标记录',
  missing_scope: '缺少账户或对象范围', invalid_trade_date: '交易日期无效',
  today_close_flow: '当日收盘流程处理中', expected_close_date_unknown: '预计收盘日期未知',
  shared_close_conflict: '共享收盘数据冲突', local_close_not_final: '本地收盘尚未确认',
  shared_close_write_rejected: '共享收盘写入被拒绝', local_close_conflict: '本地收盘数据冲突',
  close_price_check_failed: '收盘价校验失败', settlement_failed: '结算失败', version_conflict: '版本冲突',
  script_missing: '任务脚本缺失', no_pending_candidates: '没有待处理候选', not_requested: '本次未请求',
  source_missing: '数据源未登记', invalid_range: '日期范围无效', empty_rows: '返回数据为空',
  invalid_bond_code: '转债代码无效', invalid_code: '代码无效', publish_error: '发布失败', not_published: '尚未发布',
  insufficient_candidates: '候选标的不足', market_data_missing: '行情数据缺失',
  market_pb_not_below_threshold: '市场PB未低于阈值', selection_market_required: '缺少选股市场',
  selection_quarter_unresolved: '选股季度未确定', confirmed_delisted: '已确认退市',
  not_current_listed_bond_underlying: '非当前上市转债正股', upstream_row_limit_reached: '上游返回行数达到上限',
  premium_fields_missing: '缺少溢价率字段', insufficient_bond_count: '转债数量不足', insufficient_coverage: '数据覆盖率不足',
  not_registered: '数据集未登记', partition_key_required: '缺少分区键', dynamic_signal_degraded: '动态信号降级',
  empty_or_no_date: '数据为空或缺少日期', slot_not_running: '任务槽位未运行', batch_not_running: '批次未运行',
  stale: '数据已过期', exhausted: '已达最大尝试次数', validated: '校验通过', permission_denied: '权限不足',
};
const JOB_VALUE_LABELS = {
  scheduled: '定时执行', startup_catchup: '启动补跑', manual_retry: '人工补跑', auto_retry: '自动重试', locked: '已有同类任务运行', already_running: '已有同类任务运行',
  already_initialized: '已经完成初始化', cached: '使用已缓存结果', not_configured: '未配置，已跳过', in_process: '已有进程运行', fresh: '数据已是最新',
  'retry-after-failure': '失败后重试', no_missing: '没有缺失数据', no_nav: '没有净值记录', not_due: '尚未到执行时间', job_runs: '任务执行记录',
  'tushare.new_share': 'Tushare 新股接口', tushare: 'Tushare 数据接口', tencent: '腾讯行情接口', tushare_close: 'Tushare 收盘数据',
  // 市场、周期、状态与内部原因码 → 直白中文
  CN: 'A股', HK: '港股', US: '美股', CN_A: 'A股', HK_STOCK: '港股',
  selection_daily: '日度选股', selection_weekly: '周度选股', selection_quarterly: '季度选股',
  selection_inputs: '选股输入数据核对', selection_shadow: '选股影子评估',
  stock_selection_daily_cn: 'A股日度选股', stock_selection_daily_hk: '港股日度选股',
  stock_selection_weekly_cn: 'A股周度选股', stock_selection_weekly_hk: '港股周度选股',
  repoDailyRates: '逆回购日利率', analysis_inputs: '可转债资料输入',
  daily_recorded: '日度结果已记录', weekly_published: '周度结果已发布', shadow_evaluated: '影子结果已评估',
  no_eligible_member: '没有符合条件的标的', zero_selection: '零入选',
  partial: '部分完成', succeeded: '成功', failed: '失败', blocked: '已阻塞', running: '运行中', pending: '待运行',
  degraded: '降级', skipped: '已跳过', waiting_external: '等待外部数据', waiting_readiness: '等待数据就绪',
  passed: '通过', not_required: '不需要校验', verified: '已核验', gaps_pending: '仍有缺口',
  insufficient_data: '数据不足', not_ready: '数据尚未就绪', ready: '数据已就绪', unknown: '未知',
  selection_not_ready: '选股数据尚未就绪', selection_not_publishable: '选股结果暂不可发布',
  pending_objects_in_ranking_pool: '排名池中仍有待补对象',
  selection_period_computation: '报告期选股计算',
  week: '周度', day: '日度', quarter: '季度',
  released: '已正式发布', preview_only: '仅预览（未发布）', shadow_only: '仅影子结果',
  target_date_required: '缺少目标日期',
  local_derived: '本地推算', lixinger_native: '理杏仁原生',
  success: '成功', available: '可用', source_not_disclosed: '来源未披露',
};
Object.assign(JOB_VALUE_LABELS, JOB_REASON_CODE_LABELS);
// 线上反馈 #126：任务详情要用大白话说清「这个任务干什么」和「服务哪个模块」，
// 不能再出现「其他后台任务」这种看不出用途的占位文案。
const JOB_PURPOSE = {
  company_financial_incremental_sync: ['个股分析与选股', '给个股补齐最新财报数据，供财务三表、估值和选股使用'],
  index_baseline: ['市场基准', '补齐历史指数点位，作为收益对比和估值的分母'],
  index_recent: ['市场基准', '每个交易日补最新指数点位，供收益对比使用'],
  nav_snapshot: ['持仓与收益', '收盘后记录账户净值和总资产，收益曲线和盈亏概览都按它计算'],
  hk_rate: ['持仓与收益', '更新港币汇率，港股持仓折算成人民币时使用'],
  bond_safety_refresh: ['可转债安全性', '重算全部可转债的安全性评级和风险标签'],
  convertible_bond_universe_refresh: ['可转债行情', '同步可转债主档和每日行情价格'],
  convertible_bond_redemption_announcement_sync: ['强赎监控', '抓取强赎公告并更新强赎进度'],
  convertible_bond_revision_motive_inputs_sync: ['下修监控', '收集下修动机判断所需的输入数据'],
  convertible_bond_revision_motive_calculate: ['下修监控', '计算下修动机评分'],
  convertible_bond_announcement_history_sync: ['下修监控', '同步下修和转股价调整的公告事实'],
  convertible_bond_announcement_reparse: ['下修监控', '重新解析旧的转债公告，修正历史结论'],
  convertible_bond_valuation_refresh: ['可转债估值', '刷新可转债估值和估值预警'],
  stock_analysis_refresh: ['个股分析', '刷新单只股票的分析数据和快照'],
  stock_selection_daily_cn: ['A股选股', '按当日数据生成 A股候选组合'],
  stock_selection_daily_hk: ['港股选股', '按当日数据生成港股候选组合'],
  stock_selection_weekly_cn: ['A股选股', '生成 A股周度正式组合'],
  stock_selection_weekly_hk: ['港股选股', '生成港股周度正式组合'],
  ipo_calendar_refresh: ['打新日历', '更新新股申购日历和打新日报'],
  ipo_history_sync: ['打新', '同步 IPO 历史事实数据'],
  market_volatility_sync: ['市场周期', '同步市场波动率等周期指标'],
  hk_trade_rules_sync: ['港股交易规则', '同步港股每手股数等交易规则'],
  hk_trade_calendar_sync: ['交易日历', '同步港交所交易日历'],
  hk_ipo_preopen: ['港股打新', '盘前同步港股新股申购事实'],
  hk_ipo_postclose: ['港股打新', '盘后同步港股新股配发和上市结果'],
  hk_ipo_enrichment: ['港股打新', '补全港股新股的官方招股文件信息'],
  arbitrage_sync: ['套利机会', '同步港交所和巨潮的套利相关公告'],
  arbitrage_reparse: ['套利机会', '重新解析套利公告条款'],
  holiday_sync: ['交易日历', '同步每年的休市日'],
  site_analytics_retention: ['站点统计', '清理过期的网站访问统计'],
  site_analytics_rollup: ['站点统计', '把每小时访问统计汇总成按日记录，方便查看长期趋势'],
  convertible_bond_quotes_refresh: ['可转债行情（已停排历史任务）', '原盘中定时刷新任务，已停排；现改为打开上市可转债列表时按需自动刷新'],
  classroom_window_backfill: ['模拟沙盘', '补齐模拟沙盘历史行情窗口，供练习回放使用'],
  storage_retention: ['系统维护', '清理过期的数据库存储数据'],
  notification_dispatch: ['站内通知', '把产生的通知投递给对应账号'],
  account_price_backfill: ['持仓与收益', '补账户缺失的行情和持仓基准数据'],
  cn_stock_eod_sync: ['A股日终与市场周期', '交易日次日 01:00 同步 A股全市场日线与 PE/PB 估值、公司财报、主要指数及市场周期波动指标'],
  hk_stock_eod_sync: ['港股日终与选股估值', '港股交易日次日 01:15 同步港股全市场当日 K 线与 PB 估值、财报、交易日历及每手规则'],
  convertible_bond_eod_sync: ['可转债日终', '交易日次日 01:30 同步可转债主档、日线与下修持有人/质押数据'],
  exchange_announcements_sync: ['公告中心（含套利/打新）', '交易日次日 01:45 同步转债/IPO/套利公告与分红换股；周一/节后首日 01:45 补扫周末套利公告；交易日 17:30/19:30 供打新日报前置分区'],
  bond_analytics_refresh: ['可转债分析', '交易日次日 02:30 刷新可转债估值和安全评分'],
  stock_analytics_refresh: ['个股分析与选股归档', '交易日次日 02:30 刷新 A股与港股个股分析并生成选股轻量归档'],
  system_retention: ['系统维护', '每日 04:00 清理过期数据并抽样核对市净率月度汇总'],
  manual_backfill: ['手动操作', '人工触发补漏收盘数据'],
  manual_holiday_sync: ['手动操作', '人工核对并更新休市日历'],
  worker_health: ['后台任务进程', '监控独立后台任务进程心跳是否按时更新'],
};
function jobPurpose(job) {
  if (!job) return null;
  if (JOB_PURPOSE[job]) return JOB_PURPOSE[job];
  if (job.indexOf('market_close:') === 0) {
    return ['收盘数据', '收盘后补齐' + job.slice('market_close:'.length) + '的当日收盘价'];
  }
  return null;
}
function jobLabel(job) {
  if (!job) return '—';
  if (JOB_LABELS[job]) return JOB_LABELS[job];
  if (job.indexOf('market_close:') === 0) return job.slice('market_close:'.length) + '收盘数据';
  // 未登记中文名时显示原始任务代码，避免用「其他后台任务」掩盖真实身份
  return job;
}
// 同名任务一天会按子模式裂出多个槽位（方案 5.5）：只显示 jobLabel 无法分辨用途。
// 槽位名称显式拼接中文子模式与市场，不改任何 job_code 与排程时刻。
const JOB_MODE_LABELS = {
  core: '', selection_archive_light: '选股轻量归档', selection_periodic: '选股周期归档',
  selection_daily: '日度选股', selection_weekly: '周度选股', selection_quarterly: '季度选股',
  selection_preview: '预览试算', selection_backtest: '历史回测', selection_inputs: '选股输入核对',
  stock_analysis_hk: '港股', calendar: '公告日历', analysis_inputs: '可转债资料输入',
  cash_dividends: '现金分红', stock_swap_settle: '换股结算', enrichment: '资料补全',
  prediction_ready: '上市前预测', subscription_midday: '午间申购', subscription_close: '收盘申购',
  weekend_arbitrage: '周末套利公告', ipo_evening: '打新傍晚前置', ipo_evening_enrichment: '打新首日资料补全',
};
const JOB_MODE_MARKETS = { CN: 'A股', HK: '港股' };
function formatSlotDisplayName(slot) {
  if (!slot) return '—';
  if (typeof slot === 'string') return jobLabel(slot);
  const jobCode = slot.job_code || slot.job || '';
  const base = jobLabel(jobCode);
  const payload = slot.request_payload || slot.payload || {};
  const mode = String(payload.mode || slot.mode || '').trim();
  const market = String(payload.market || slot.market || '').trim().toUpperCase();
  const modeLabel = JOB_MODE_LABELS[mode] || '';
  const marketLabel = JOB_MODE_MARKETS[market] || '';
  const parts = [];
  if (modeLabel) parts.push(modeLabel);
  if (marketLabel && marketLabel !== modeLabel) parts.push(marketLabel);
  if (!parts.length) return base;
  return base + '（' + parts.join(' · ') + '）';
}
function jobTriggerLabel(trigger) { return JOB_VALUE_LABELS[trigger] || (trigger ? '系统触发' : '—'); }
function jobActionLabel(action) {
  return { job_validate: '重新校验', job_retry: '人工补跑', job_acknowledge: '确认任务异常', job_alert_resend: '重发告警', job_alert_acknowledge: '确认告警' }[action] || (action ? '系统操作' : '—');
}
function jobStatusLabel(status) {
  if (status === null || status === undefined || status === '') return '—';
  return { done: '成功', succeeded: '成功', auto_retry_succeeded: '已自动重试成功', partial: '部分完成', failed: '失败', running: '运行中', pending: '待运行', blocked: '已阻塞', degraded: '降级', skipped: '已跳过', sent: '已发送', resolved: '已恢复', acknowledged: '已确认', sending: '发送中', send_failed: '发送失败', waiting_external: '等待外部数据', waiting_readiness: '等待数据就绪', waiting_lock: '等待共享行情', waiting_retry: '等待自动重试' }[status]
    || JOB_VALUE_LABELS[status]
    || (typeof status === 'string' ? translateJobText(status) : String(status));
}
function jobFieldLabel(field) { return JOB_FIELD_LABELS[field] || ''; }
const JOB_TEXT_CODE_LABELS = {
  pending_objects_in_ranking_pool: '排名池中仍有待补对象',
  selection_period_computation: '报告期选股计算',
  selection_not_publishable: '选股结果暂不可发布',
  selection_not_ready: '选股数据尚未就绪',
  selection_inputs: '选股输入数据核对',
  selection_daily: '日度选股',
  selection_weekly: '周度选股',
  selection_quarterly: '季度选股',
  insufficient_data: '数据不足',
  waiting_readiness: '等待数据就绪',
  waiting_external: '等待外部数据',
  waiting_lock: '等待共享行情',
  waiting_retry: '等待自动重试',
  auto_retry_succeeded: '已自动重试成功',
  target_date_required: '缺少目标日期',
  source_not_disclosed: '来源未披露',
  gaps_pending: '仍有缺口',
  preview_only: '仅预览（未发布）',
  shadow_only: '仅影子结果',
  shadow_evaluated: '影子结果已评估',
  daily_recorded: '日度结果已记录',
  weekly_published: '周度结果已发布',
  no_eligible_member: '没有符合条件的标的',
  stage_completed_kind: '阶段结果',
  publish_dataset_codes: '本次更新的数据',
  stock_selection_daily_cn: 'A股每日选股结果', stock_selection_daily_hk: '港股每日选股结果',
  stock_selection_weekly_cn: 'A股每周选股结果', stock_selection_weekly_hk: '港股每周选股结果',
  repoDailyRates: '逆回购日利率', analysis_inputs: '可转债资料输入',
  prediction_ready: '上市前预测准备',
  listing_reminders: '新股上市盘前提醒',
  enrichment: '资料补全',
  core: '核心数据同步',
  non_trading_window: '当前不在交易时段，已跳过本次执行',
  DATASET_LOCKED: '同一数据集正在被其他后台任务使用',
  DATASET_INCOMPLETE: '数据尚未补齐，本阶段未完成',
  JOB_FAILED: '任务执行失败',
  skipDatasetPublication: '跳过数据发布标记',
};
  if (typeof window !== 'undefined' && window.SiteAnalyticsCatalog && window.SiteAnalyticsCatalog.LABELS && window.SiteAnalyticsCatalog.LABELS.datasets) {
    Object.assign(JOB_VALUE_LABELS, window.SiteAnalyticsCatalog.LABELS.datasets);
    Object.assign(JOB_TEXT_CODE_LABELS, window.SiteAnalyticsCatalog.LABELS.datasets);
  }
Object.assign(JOB_TEXT_CODE_LABELS, JOB_REASON_CODE_LABELS);
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// 只替换完整词边界内的内部码；禁止把 stock_selection_daily_hk 的中间子串
// selection_daily 单独替换成「日度选股」，也不得破坏 SQL 表名如 core.instruments（F-03/F-05）。
function replaceWholeCode(text, code, label) {
  const matcher = new RegExp('(^|[^A-Za-z0-9_.])' + escapeRegExp(code) + '(?![A-Za-z0-9_.])', 'g');
  return text.replace(matcher, function (all, prefix) { return prefix + label; });
}
// 后台任务常见技术错误 → 中文大白话（反馈 #108/#315）。这里只处理可稳定识别的
// 完整句式/错误码；未命中的原文继续原样保留，并可在折叠的原始技术详情中查看。
function replaceTechnicalErrorText(text) {
  return String(text || '')
    .replace(/(^|[\s:：;；，,（(])(market_close:LOF\/ETF|market_close:[^/\s#、，,]+|[a-z0-9_:]+)\/([a-z0-9_]+)\s*未登记可跳过发布，不能以\s*skipDatasetPublication\s*绕过发布门禁/gi, function (all, prefix, job, stage) {
      const jobText = JOB_LABELS[job] || (job.indexOf('market_close:') === 0 ? jobLabel(job) : '该后台任务');
      const stageText = (stage === 'core' ? '核心数据同步' : '') || JOB_MODE_LABELS[stage] || JOB_TEXT_CODE_LABELS[stage] || stage;
      return prefix + '「' + jobText + '」（' + stageText + '）未允许跳过数据发布，已阻止绕过发布检查';
    })
    .replace(/\bskipDatasetPublication\b/g, '跳过数据发布标记')
    .replace(/\bnon_trading_window\b/gi, '当前不在交易时段，已跳过本次执行')
    .replace(/\bDATASET_LOCKED\b/g, '同一数据集正在被其他后台任务使用')
    .replace(/\bDATASET_INCOMPLETE\b/g, '数据尚未补齐，本阶段未完成')
    .replace(/\bJOB_FAILED\b/g, '任务执行失败')
    .replace(/\bprediction_ready\s*阶段未完成/g, '上市前预测准备阶段未完成')
    .replace(/job child process exited (?:null|undefined) without result/gi, '后台任务子进程异常退出，没有返回执行结果')
    .replace(/job child process exited (-?\d+) without result/gi, function (all, code) {
      return '后台任务子进程异常退出（退出码 ' + code + '），没有返回执行结果';
    })
    .replace(/child process exited with code (-?\d+)/gi, function (all, code) {
      return '子进程异常退出（退出码 ' + code + '）';
    })
    .replace(/spawn\s+([^\s]+)\s+ENOENT/gi, '启动任务程序失败：找不到可执行文件')
    .replace(/spawn\s+([^\s]+)\s+EACCES/gi, '启动任务程序失败：没有执行权限')
    .replace(/Cannot find module ['"]([^'"]+)['"]/gi, '缺少运行依赖：$1')
    .replace(/\bENOENT\b/gi, '文件或目录不存在')
    .replace(/\bEACCES\b/gi, '没有文件访问权限')
    .replace(/ENOSPC: no space left on device/gi, '磁盘空间不足，无法继续写入')
    .replace(/JavaScript heap out of memory|FATAL ERROR: Reached heap limit|out of memory/gi, '内存不足，程序被中止')
    .replace(/(?:connect\s+)?ETIMEDOUT/gi, '连接上游服务超时')
    .replace(/(?:connect\s+)?ECONNREFUSED/gi, '连接被拒绝，目标服务可能未启动')
    .replace(/(?:connect\s+)?ECONNRESET|socket hang up/gi, '网络连接被中断')
    .replace(/getaddrinfo ENOTFOUND\s*([^\s]*)/gi, '域名解析失败，请检查网络')
    .replace(/\bfetch failed\b/gi, '网络请求失败')
    .replace(/timeout of (\d+)ms exceeded/gi, function (all, ms) {
      return '请求超时（超过 ' + Math.max(1, Math.round(Number(ms) / 1000)) + ' 秒）';
    })
    .replace(/Task timed out after ([\d.]+) seconds?/gi, function (all, seconds) {
      return '任务执行超时（超过 ' + seconds + ' 秒）';
    })
    .replace(/canceling statement due to statement timeout/gi, '数据库查询超时')
    .replace(/duplicate key value violates unique constraint/gi, '写入重复数据（唯一约束冲突）')
    .replace(/null value in column "[^"]+" violates not-null constraint/gi, '必填字段缺失，无法写入数据库')
    .replace(/violates check constraint "[^"]+"/gi, '数据不符合数据库校验规则')
    .replace(/deadlock detected/gi, '数据库死锁，本次执行已中断')
    .replace(/too many clients already/gi, '数据库连接数已满，请稍后重试')
    .replace(/Connection terminated unexpectedly/gi, '数据库连接意外中断')
    .replace(/password authentication failed/gi, '数据库账号或密码不正确')
    .replace(/relation "[^"]+" does not exist/gi, '数据库表不存在，可能尚未完成迁移')
    .replace(/column "[^"]+" does not exist/gi, '数据库字段不存在，可能尚未完成迁移')
    .replace(/invalid input syntax for type/gi, '数据格式不正确，无法写入数据库')
    .replace(/Unexpected token .* in JSON|Unexpected end of JSON input/gi, '返回内容不是有效 JSON（可能收到错误页面）')
    .replace(/Cannot read propert(?:y|ies) of (?:undefined|null)/gi, '程序读取到空数据（内部字段缺失）')
    .replace(/Cannot set propert(?:y|ies) of (?:undefined|null)/gi, '程序写入空对象失败（内部字段缺失）')
    .replace(/is not a function/gi, '程序内部调用异常')
    .replace(/is not defined/gi, '程序内部变量未定义')
    .replace(/Invalid login|535 Authentication failed|535 5\.7\.8/gi, '邮箱登录失败，SMTP 授权码可能已失效')
    .replace(/\bHTTP (50[0234])\b/gi, function (all, code) { return '上游服务暂时不可用（HTTP ' + code + '）'; })
    .replace(/Request failed with status code (\d{3})/gi, function (all, code) {
      return '上游接口返回错误（HTTP ' + code + '）';
    });
}
function jobErrorTypeLabel(type) {
  const key = String(type || '').trim();
  if (!key) return '';
  const labels = {
    Error: '程序异常', TypeError: '数据类型异常', ReferenceError: '程序引用异常',
    RangeError: '数值范围异常', SyntaxError: '数据格式异常', URIError: '地址格式异常',
    TimeoutError: '执行超时', JobTimeout: '执行超时', AbortError: '执行被中止',
    HTTPError: '上游接口错误', FetchError: '网络请求失败', DatabaseError: '数据库操作失败',
    QueryError: '数据库查询失败', ValidationError: '数据校验失败',
  };
  if (labels[key]) return labels[key];
  const lower = key.toLowerCase();
  if (/timeout|timedout/.test(lower)) return '执行超时';
  if (/network|fetch|socket|econn/.test(lower)) return '网络请求失败';
  if (/database|sql|query|postgres/.test(lower)) return '数据库操作失败';
  if (/validation|invalid/.test(lower)) return '数据校验失败';
  return '程序异常';
}
function jobErrorHtml(value, limit) {
  const raw = value == null ? '' : String(value).trim();
  if (!raw) return '无';
  const translated = jobDisplayText(raw, limit);
  return escapeHtml(translated)
    + '<details class="job-result-raw job-error-raw"><summary>查看原始技术详情</summary><pre>'
    + escapeHtml(raw) + '</pre></details>';
}
function translateJobText(value) {
  let text = replaceTechnicalErrorText(String(value || ''))
    .replace(/\bmarket_close:LOF\/ETF#(\d+)/g, function (all, id) { return jobLabel('market_close:LOF/ETF') + '#' + id; })
    .replace(/\bmarket_close:LOF\/ETF(?![A-Za-z0-9_])/g, function () { return jobLabel('market_close:LOF/ETF'); })
    .replace(/\bmarket_close:([^#、，\s/]+)#(\d+)/g, function (all, market, id) { return jobLabel('market_close:' + market) + '#' + id; })
    .replace(/\bmarket_close:([^#、，\s/]+)/g, function (all, market) { return jobLabel('market_close:' + market); });
  Object.keys(JOB_LABELS).forEach(function (code) {
    text = text.split(code + '#').join(JOB_LABELS[code] + '#');
    text = replaceWholeCode(text, code, JOB_LABELS[code]);
  });
  Object.keys(JOB_TEXT_CODE_LABELS)
    .sort(function (a, b) { return b.length - a.length; })
    .forEach(function (code) {
      text = replaceWholeCode(text, code, JOB_TEXT_CODE_LABELS[code]);
    });
  return text
    .replace(/\bparse_pending\b/g, '待解析数量')
    .replace(/\bparse_exhausted\b/g, '解析失败数量')
    .replace(/\bscheduled\b/g, '定时执行')
    .replace(/\bacceptance_recheck_2\b/g, '验收复核第2次')
    .replace(/\bacceptance_recheck\b/g, '验收复核')
    .replace(/\bhkex\b/g, '港交所')
    .replace(/\bcninfo\b/g, '巨潮资讯')
    .replace(/\berrors\b/g, '错误数量')
    .replace(/\bmodel=/g, '模型版本：')
    .replace(/\breason=/g, '执行原因：')
    .replace(/\btrade_date=/g, '交易日期：')
    .replace(/\bwindow_start=/g, '开始日期：')
    .replace(/\bwindow_end=/g, '结束日期：')
    .replace(/\/opt\/portfolio\/[^\s|]+/g, 'Python 任务程序')
    .replace(/\balready_running\b/g, '已有同类任务运行')
    .replace(/\bnot_configured\b/g, '未配置，已跳过')
    .replace(/\bPermission denied\b/gi, '权限不足');
}
function jobValueLabel(value, field) {
  if (value === null || value === undefined || value === '') return '';
  if (field === 'ok') return value ? '成功' : '失败';
  if (field === 'bootstrap') return value ? '是' : '否';
  if (field === 'executable') return 'Python 数据同步程序';
  if (field === 'output') return '程序执行日志已完成（详细日志不在页面展开）';
  if (field === 'status') return jobStatusLabel(String(value));
  if (field === 'qualityStatus' || field === 'quality_status') {
    return { passed: '通过', partial: '部分可用', failed: '未通过', unknown: '未知' }[value] || jobValueLabel(value, '');
  }
  if (field === 'businessStatus') {
    return { sufficient: '数据充足', partial: '部分可用', insufficient_data: '数据不足' }[value] || jobValueLabel(value, '');
  }
  if (field === 'readinessStatus') {
    return { ready: '数据已就绪', not_ready: '数据尚未就绪' }[value] || jobValueLabel(value, '');
  }
  if (field === 'queryStatus' || field === 'query_status') {
    return { success: '成功', failed: '失败', partial: '部分完成', not_run: '本阶段未执行', verified_no_change: '已核验无新增变化' }[value] || translateJobText(String(value));
  }
  if (field === 'coverageStatus' || field === 'coverage_status') {
    return {
      released: '已正式发布', preview_only: '仅预览（未发布）', shadow_only: '仅影子结果',
      verified: '已核验', gaps_pending: '仍有缺口', verified_no_change: '已核验无新增变化',
      market_closed: '未开市或已休市', complete: '数据完整', incomplete: '数据不完整',
      verified_no_member: '已核验无符合标的', targeted_scoped: '按目标范围覆盖',
    }[value] || translateJobText(String(value));
  }
  if (field === 'stageCompletedKind' || field === 'stage_completed_kind') return JOB_VALUE_LABELS[value] || translateJobText(String(value));
  if (typeof value === 'boolean') return value ? '是' : '否';
  return JOB_VALUE_LABELS[value] || (typeof value === 'string' ? translateJobText(value) : String(value));
}
function formatJobObject(value) {
  if (!value || typeof value !== 'object') return '';
  const seen = Object.create(null);
  return Object.keys(value).reduce(function (parts, field) {
    const item = value[field];
    if (item === null || item === undefined || item === '') return parts;
    const label = jobFieldLabel(field);
    if (!label) return parts; // 未登记的内部字段只在「查看原始技术详情」中展示
    if (Array.isArray(item)) {
      const text = item.map(function (entry) { return typeof entry === 'object' ? formatJobObject(entry) : jobValueLabel(entry, field); }).filter(Boolean).join('、');
      if (text && !seen[label + '|' + text]) {
        seen[label + '|' + text] = true;
        parts.push(label + '：' + text);
      }
      return parts;
    }
    if (typeof item === 'object') {
      const nested = formatJobObject(item);
      if (nested && !seen[label + '|' + nested]) {
        seen[label + '|' + nested] = true;
        parts.push(label + '（' + nested + '）');
      }
      return parts;
    }
    const text = jobValueLabel(item, field);
    if (text && !seen[label + '|' + text]) {
      seen[label + '|' + text] = true;
      parts.push(label + '：' + text);
    }
    return parts;
  }, []).join('；');
}
function formatJobDetail(value, limit) {
  let parsed = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
  }
  const formatted = parsed && typeof parsed === 'object'
    ? (formatJobObject(parsed) || translateJobText(JSON.stringify(parsed)))
    : translateJobText(String(parsed || ''));
  const max = Number(limit) || 500;
  return formatted.length > max ? formatted.slice(0, max) + '…' : formatted;
}

// 业务执行结果逐项拆行，避免把内部 JSON 平铺成一长串「任务信息：…」；
// 未登记的技术字段不再猜测标签，统一收进「查看原始技术详情」。
function jobResultRows(value) {
  const rows = [];
  const seen = Object.create(null);
  const walk = function (obj, prefix) {
    Object.keys(obj).forEach(function (field) {
      const item = obj[field];
      if (item === null || item === undefined || item === '') return;
      const label = jobFieldLabel(field);
      // 未登记字段本身不能借父级标签进入业务列表；对象/数组继续下钻，
      // 只有其中已登记的子字段才会显示，未登记的内部值统一留在「查看原始技术详情」（F-05）。
      if (!label) {
        if (Array.isArray(item)) {
          item.forEach(function (entry) {
            if (entry && typeof entry === 'object') walk(entry, prefix);
          });
        } else if (item && typeof item === 'object') {
          walk(item, prefix);
        }
        return;
      }
      const fullLabel = prefix ? prefix + ' · ' + label : label;
      if (Array.isArray(item)) {
        if (fullLabel) {
          const text = item.map(function (entry) {
            return entry && typeof entry === 'object' ? '' : jobValueLabel(entry, field);
          }).filter(Boolean).join('、');
          if (text) {
            const key = fullLabel + '|' + text;
            if (!seen[key]) { seen[key] = true; rows.push({ label: fullLabel, text: text }); }
          }
        }
        item.forEach(function (entry) {
          if (entry && typeof entry === 'object') walk(entry, fullLabel || prefix);
        });
        return;
      }
      if (typeof item === 'object') {
        walk(item, fullLabel || prefix);
        return;
      }
      if (!fullLabel) return;
      const text = jobValueLabel(item, field);
      if (!text) return;
      const key = fullLabel + '|' + text;
      if (seen[key]) return;
      seen[key] = true;
      rows.push({ label: fullLabel, text: text });
    });
  };
  walk(value, '');
  return rows;
}

function jobResultRawText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try { return JSON.stringify(value, null, 2); } catch (e) { return ''; }
  }
  const text = String(value).trim();
  if (!text) return '';
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return text; }
}

function renderJobResultHtml(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch (e) { parsed = { message: value }; }
  }
  const rows = parsed && typeof parsed === 'object' ? jobResultRows(parsed) : [];
  const listHtml = rows.length
    ? '<ul class="job-result-list">' + rows.map(function (row) {
      return '<li><span class="job-result-label">' + escapeHtml(row.label) + '：</span>' + escapeHtml(row.text) + '</li>';
    }).join('') + '</ul>'
    : '<p class="job-result-empty">本次执行没有可读的业务结果。</p>';
  const raw = jobResultRawText(value);
  const details = raw
    ? '<details class="job-result-raw"><summary>查看原始技术详情</summary><pre>' + escapeHtml(raw) + '</pre></details>'
    : '';
  return listHtml + details;
}
function jobDescription(job) {
  if (!job) return '';
  if (job.indexOf('market_close:') === 0) {
    const market = job.slice('market_close:'.length);
    return '每个交易日收盘后，自动抓取' + market + '持仓的当日收盘价与市值并落库，用于计算收益与净值。';
  }
  const map = {
    bond_safety_refresh: '每日 08:30 刷新可转债安全评分快照，供转债筛选与风险面板使用。',
    convertible_bond_universe_refresh: '每日 08:00 按上一交易日同步可转债全量数据（含价格、条款、评级、正股等）；目标日数据不完整时有限回看并自动重试。',
    hk_rate: '港股交易时段按 5 分钟缓存抓取实时汇率；收盘后强制抓取一次最终值并写入所有账户。',
    index_baseline: '首次启动或新增账户时，自动补齐净值起点之前的沪深300/上证/中证500/恒生等指数基准点位。',
    index_recent: '每日补齐最近交易日的指数点位，确保收益对比图数据连续。',
    nav_snapshot: '收盘后根据当日收盘价自动计算并补齐每个账户的总资产与历史净值记录。',
    stock_analysis_refresh: '每日 08:20 刷新 A 股关注个股深度分析；18:40 由单一选股轻量归档槽串行归档双市场×双策略（含影子），18:55 按港交所日历刷新港股个股分析。',
    ipo_calendar_refresh: '工作日 18:05 自动更新 IPO/打新日历与每日打新日报数据，19:45 再刷新一次。',
    ipo_history_sync: '每日 18:00 起增量同步新股历史、发行详情与首日表现；16:30/19:30/19:35 分别检查预测缺口与补齐资料。',
    market_volatility_sync: '每日 18:45 同步中债收益率、沪深指数估值、恒指市盈率等数据，并计算股市波动指标。',
    convertible_bond_valuation_refresh: '在可转债行情同步后自动刷新估值、预警与模型结果。',
    hk_trade_rules_sync: '每日同步港股证券的每手股数和交易规则，供港股持仓测算使用。',
    arbitrage_sync: '每日同步港交所和巨潮资讯的套利公告，并更新事件状态。',
    arbitrage_reparse: '按指定事件重新解析已入库公告，补齐套利条款和风险字段。',
    holiday_sync: '每月自动核对交易所法定休市日，确保「是否交易日」判断准确。',
    site_analytics_retention: '每天凌晨清理超过保留期限的网站匿名统计和运行采样。',
    storage_retention: '每天凌晨分批清理超期未引用的原始报文与过期未发布的日/周选股试算记录。',
    notification_dispatch: '按后台确认的通知批次向站内收件人投递，只处理未完成项。',
    account_price_backfill: '导入账户后补齐该日缺失的持仓基准与行情；一批最多处理 80 只，剩余自动续跑到补齐为止。',
    cn_stock_eod_sync: '交易日次日凌晨 01:00 串行执行 A 股日终行情/估值/复权/停牌、公司财务增量、指数补齐与股市波动指标，成功后同步市净率月度汇总；子阶段失败只记录失败数据集，不阻断其余子阶段。',
    hk_stock_eod_sync: '交易日次日凌晨 01:15 按港交所日历串行执行港股交易日历、每手股数与港股财务/日线/估值缺口补齐，成功后同步港股市净率月度汇总；港股开市而 A 股休市仍需运行。',
    convertible_bond_eod_sync: '交易日次日凌晨 01:30 检查可转债主档与日线分区，缺失时才复用共享采集，随后补下修动机持有人与质押输入，不重复联网。',
    exchange_announcements_sync: '交易日次日凌晨 01:45 按固定顺序采集并分发可转债公告、IPO 历史与套利公告；现金分红失败不得阻断换股结算，各子阶段失败隔离。',
    bond_analytics_refresh: '交易日次日凌晨 02:30 先刷新可转债估值快照、再计算安全评分；安全评分失败不回滚已发布的估值分区，超时窗口 360 分钟。',
    stock_analytics_refresh: '交易日次日凌晨 02:30 刷新 A 股个股分析、按港交所日历刷新港股个股分析并串行完成选股 ≤30 席轻量归档；A股/港股与选股互不回滚，超时窗口 60 分钟。',
    system_retention: '每天 04:00 清理超期网站统计与存储原始报文，并执行每周市净率月度汇总抽样对账；不访问任何外部接口。',
    manual_backfill: '手动触发：查询每个账户已落库日期范围内缺失的交易日，再重新抓取补齐。',
    manual_holiday_sync: '手动触发：立即从交易所日历重新拉取并校正当年休市日。'
  };
  return map[job] || '系统自动后台任务。';
}
function jobStatusTag(status) {
  if (status === 'done') return '<span class="tag tag-ok">成功</span>';
  if (status === 'failed') return '<span class="tag tag-over">失败</span>';
  if (status === 'running') return '<span class="tag tag-a">运行中</span>';
  return '<span class="tag">' + escapeHtml(jobStatusLabel(status)) + '</span>';
}
function fmtTime(t) {
  if (!t) return '—';
  const date = new Date(t);
  if (Number.isNaN(date.getTime())) return String(t).replace('T', ' ').slice(0, 19);
  return date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function renderJobsLegacy() {
  const el = document.getElementById('view-jobs');
  if (!el) return;
  el.innerHTML =
    '<div class="job-help">' +
      '<div class="job-help-title">📋 任务说明</div>' +
      '<div class="job-help-sub">以下自动任务由系统按周期执行；手动任务可随时点击触发，用于补救或立即生效。</div>' +
      '<div class="job-help-group"><b>自动任务</b>' +
        '<div class="job-help-item"><span class="job-help-name">A 股 / 可转债 / LOF·ETF 收盘数据（15:30）</span><span>每个交易日收盘后读取持仓的同日腾讯报价，报价时间晚于收市即用于收盘估值。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">港股收盘数据（16:30）</span><span>抓取港股持仓收盘价；随后由净值快照和港币汇率收盘任务使用当天最终数据。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">净值快照</span><span>根据已落库的收盘价，补齐每个账户的总资产和净值记录。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">指数基线与每日补齐</span><span>启动时补齐净值起点以来的指数基线；每个交易日收盘后补齐沪深300、上证、中证500、恒生等最新点位。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">港币汇率</span><span>港股交易时段实时刷新，收盘后再抓一次最终汇率，用于港股持仓人民币估值。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">可转债安全评分（08:30）</span><span>每日刷新可转债安全评分快照，供转债筛选与风险面板使用。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">可转债行情、估值与预警（08:00 / 08:15）</span><span>08:00 按上一交易日同步可转债行情、条款、评级与正股信息，随后刷新估值和预警结果；目标日数据不完整时有限回看并自动重试。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">打新日历与日报（工作日 18:05 / 19:45）</span><span>自动生成并更新 IPO/打新日历和每日打新日报。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">股市波动指标（18:45）</span><span>同步中债收益率、沪深指数估值、恒指市盈率等数据，并重新计算股市波动指标。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">个股分析与选股轻量归档（08:20 / 18:40 / 18:55）</span><span>08:20 刷新 A 股关注个股深度分析；18:40 单一槽串行归档双市场×双策略（仅落入选组合与轻量化摘要），18:55 按港交所日历刷新港股个股分析。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">休市日历同步（启动时及每月）</span><span>从交易所日历校正当年法定休市日，确保「交易日判断」准确。</span></div>' +
      '</div>' +
      '<div class="job-help-group"><b>手动任务（下方按钮）</b>' +
        '<div class="job-help-item"><span class="job-help-name">手动补漏收盘数据</span><span>先查询每个账户已落库日期范围内缺失的交易日，再逐日从行情源抓取并补写（已存在的数据不会被覆盖）。<i>适用：收盘任务因网络抖动/接口超时漏抓，导致某天收益图断点。</i></span></div>' +
      '</div>' +
    '</div>' +
    '<div class="filter-bar">' +
      '<button class="btn btn-primary btn-sm" id="job-btn-backfill" data-act="runJobBackfill">手动补漏收盘数据</button>' +
      '<button class="btn btn-outline btn-sm" data-act="loadJobsData">刷新</button>' +
    '</div>' +
     '<div id="jobs-summary" class="u-mb-14"></div>' +
    '<div class="acct-section-title">最近执行记录</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>任务</th><th>说明</th><th>状态</th><th>开始时间</th><th>结束时间</th><th>详情</th></tr></thead>' +
      '<tbody id="jobs-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody>' +
    '</table></div>';
  loadJobsData();
}

function importFederalFunds() {
  const input = document.getElementById('set-fed-file'), file = input && input.files && input.files[0];
  const button = document.getElementById('set-btn-fed');
  const form = file ? new FormData() : null;
  if (form) { form.append('file', file); if (button) button.disabled = true; }
  return window.adminImportFederalFunds(form);
}
function adminFinishFederalFunds(success) {
  const input = document.getElementById('set-fed-file'), button = document.getElementById('set-btn-fed');
  if (success && input) input.value = '';
  if (button) button.disabled = false;
}

function adminPaintJobsLegacy(d) {
  const tbody = document.getElementById('jobs-tbody'), summary = document.getElementById('jobs-summary');
  if (!tbody) return;
    // 各任务最近状态卡片
    if (summary) {
      summary.innerHTML = (d.summary && d.summary.length)
        ? '<div class="stats">' + d.summary.map(function (s) {
            const desc = escapeHtml(jobDescription(s.job));
            return '<div class="stat-card" title="' + desc + '"><div class="stat-top"><div>' +
              '<div class="label">' + escapeHtml(jobLabel(s.job)) + '</div>' +
              '<div class="u-mt-6">' + jobStatusTag(s.status) + '</div></div></div>' +
              '<div class="sub">最近：' + fmtTime(s.finished_at || s.started_at) + '</div></div>';
          }).join('') + '</div>'
        : '<div class="admin-placeholder u-pad-16" >暂无任务记录</div>';
    }
    // 执行记录表
    if (!d.recent || !d.recent.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无执行记录</td></tr>';
    } else {
      const slotDoneSet = new Set();
      d.recent.forEach(function (j) {
        if (j.slot_id && (j.status === 'done' || j.status === 'succeeded')) slotDoneSet.add(String(j.slot_id));
      });
      tbody.innerHTML = d.recent.map(function (j) {
        const displayStatus = (j.status === 'waiting_lock' && j.slot_id && slotDoneSet.has(String(j.slot_id)))
          ? 'waiting_lock'
          : ((j.status === 'done' || j.status === 'succeeded') && Number(j.attempt_no) > 1 ? 'auto_retry_succeeded' : j.status);
        const batchHint = j.slot_id ? ' · 批次#' + Number(j.slot_id) + (j.attempt_no ? '（第' + Number(j.attempt_no) + '次）' : '') : '';
        return '<tr>' +
          '<td>' + escapeHtml(jobLabel(j.job)) + (batchHint ? '<small class="muted-cell" data-style="display:block">' + escapeHtml(batchHint) + '</small>' : '') + '</td>' +
          '<td class="biz-table-note-cell biz-table-note-cell--260">' + escapeHtml(jobDescription(j.job)) + '</td>' +
          '<td>' + jobStatusTag(displayStatus) + '</td>' +
          '<td>' + fmtTime(j.started_at) + '</td>' +
          '<td>' + fmtTime(j.finished_at) + '</td>' +
          '<td class="biz-table-note-cell biz-table-note-cell--260 biz-table-break-all">' + escapeHtml(jobDisplayText(j.detail || '', 500)) + '</td>' +
        '</tr>';
      }).join('');
    }
}
function adminPaintJobsLegacyError(network) {
  const tbody = document.getElementById('jobs-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误，请重试' : '加载失败') + '</td></tr>';
}

function jobSlotStatusTag(status, late, waiting) {
  if (status === 'waiting_readiness') return '<span class="tag tag-a">等待复查</span>';
  if (status === 'waiting_lock') return '<span class="tag tag-a">等待共享行情</span>';
  if (status === 'waiting_retry') return '<span class="tag tag-a">等待自动重试</span>';
  if (status === 'auto_retry_succeeded') return '<span class="tag tag-ok">已自动重试成功</span>';
  if (waiting && status === 'pending') return '<span class="tag tag-a">等待复查</span>';
  if (late && status === 'pending') return '<span class="tag tag-over">超时待处理</span>';
  if (status === 'succeeded' || status === 'done') return '<span class="tag tag-ok">成功</span>';
  if (status === 'running') return '<span class="tag tag-a">运行中</span>';
  if (status === 'failed' || status === 'blocked') return '<span class="tag tag-over">' + (status === 'blocked' ? '已阻塞' : '失败') + '</span>';
  if (status === 'degraded') return '<span class="tag tag-warn">降级</span>';
  return '<span class="tag">待运行</span>';
}

function renderGroupedAlertSummary(alert) {
  const items = Array.isArray(alert.group_items) ? alert.group_items : [];
  const count = Number(alert.group_count || items.length || 1);
  if (count <= 1 && items.length <= 1) return escapeHtml(jobDisplayText(alert.summary || alert.subject || '', 300));
  const detailItems = (items.length ? items : [alert]).map(function (item) {
    const scope = [item.scopeType || item.scope_type, item.businessDate || item.business_date].filter(Boolean).join(' / ');
    const text = jobDisplayText(item.summary || item.subject || '', 500);
    return '<li>' + escapeHtml((scope ? scope + '：' : '') + text) + '</li>';
  }).join('');
  return '<div>' + escapeHtml(jobDisplayText(alert.summary || alert.subject || '', 300)) +
    '</div><details class="job-alert-group"><summary>归并 ' + count + ' 条告警，展开明细</summary><ul>' + detailItems + '</ul></details>';
}

function switchJobsTab(tab) {
  jobsActiveTab = tab || 'slots';
  document.querySelectorAll('[data-jobs-tab]').forEach(function (btn) {
    const active = btn.dataset.jobsTab === jobsActiveTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-jobs-panel]').forEach(function (panel) {
    panel.hidden = panel.dataset.jobsPanel !== jobsActiveTab;
  });
}

function renderJobs() {
  const el = document.getElementById('view-jobs');
  if (!el) return;
  el.innerHTML =
    '<div class="job-help">' +
      '<div class="job-help-sub">展示每日排程计划、实际执行结果与邮件告警。失败或漏跑时可直接点击补跑，所有补跑与确认操作均会记入操作日志。</div>' +
      '<details class="job-schedule-guide">' +
        '<summary>查看完整排程时段与各业务数据归属说明（周一/凌晨无任务原因）</summary>' +
        '<div class="job-schedule-guide-body">' +
          '<p><strong>波次一（每个交易日盘后 15:30–19:45）</strong>：A股/可转债/LOF·ETF 收盘数据（15:30）、港币汇率（16:15）、港股收盘数据（16:30）、净值快照（16:20/18:30）、交易所公告（17:30 打新傍晚前置、19:30 首日资料补全）、打新日历与日报（18:05/19:45）。</p>' +
          '<p><strong>波次二（交易日次日凌晨 01:00–04:00）</strong>：周五数据在<strong>周六凌晨</strong>执行，周日休市故<strong>周一凌晨不排全量日终</strong>（周一/节后首日 01:45 仅跑周末套利公告补扫）：</p>' +
          '<ul>' +
            '<li><strong>01:00 A股日终与财报指数波动同步</strong>：负责<strong>股票筛选 A股 PE/PB 估值</strong>（市盈率/市净率）、全市场日线/财报、主要指数及<strong>市场周期指标</strong>。</li>' +
            '<li><strong>01:15 港股日终与财报同步</strong>：负责<strong>股票筛选 港股当日 K 线与市净率估值</strong>、港股财报与日历规则。</li>' +
            '<li><strong>01:30 可转债主档日线与持有人同步</strong>：负责可转债主档/日线与下修持有人/质押输入。</li>' +
            '<li><strong>01:45 交易所公告统一采集与分发</strong>：负责<strong>套利公告机会识别</strong>、现金分红、换股结算、可转债公告与 IPO 历史（周一/节后首日 01:45 自动补扫周末套利公告）。</li>' +
            '<li><strong>02:30 可转债估值与安全评分刷新 / 个股分析与选股轻量归档刷新</strong>：只读库内事实刷新分析快照与选股组合。</li>' +
            '<li><strong>04:00 系统数据保留与对账清理</strong>（每日）及<strong>休市日历月度同步</strong>（每月 1 日 04:30）。</li>' +
          '</ul>' +
        '</div>' +
      '</details>' +
    '</div>' +
    '<div class="filter-bar">' +
      '<button class="btn btn-primary btn-sm" id="job-btn-backfill" data-act="runJobBackfill">手动补漏收盘数据</button>' +
      '<button class="btn btn-outline btn-sm" data-act="loadJobsData">刷新</button>' +
      '<button class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="ops">前往手工数据运维 →</button>' +
      '<span id="job-worker-status" class="job-worker-status">正在检查后台任务进程…</span>' +
    '</div>' +
    '<div id="jobs-summary" class="u-mb-10"></div>' +
    '<div class="admin-toolbar-row admin-jobs-tabbar">' +
      '<div class="admin-segmented admin-segmented--prominent" role="tablist" aria-label="自动任务分类视图">' +
        '<button type="button" class="admin-seg-btn active" role="tab" aria-selected="true" data-jobs-tab="slots" data-act="switchJobsTab" data-arg1="slots">今日计划与运行 <span class="admin-seg-count" id="jobs-tab-count-slots">0</span></button>' +
        '<button type="button" class="admin-seg-btn" role="tab" aria-selected="false" data-jobs-tab="alerts" data-act="switchJobsTab" data-arg1="alerts">待处理告警 <span class="admin-seg-count" id="jobs-tab-count-alerts">0</span></button>' +
        '<button type="button" class="admin-seg-btn" role="tab" aria-selected="false" data-jobs-tab="history" data-act="switchJobsTab" data-arg1="history">已恢复/已确认告警 <span class="admin-seg-count" id="jobs-tab-count-history">0</span></button>' +
        '<button type="button" class="admin-seg-btn" role="tab" aria-selected="false" data-jobs-tab="runs" data-act="switchJobsTab" data-arg1="runs">最近运行记录 <span class="admin-seg-count" id="jobs-tab-count-runs">0</span></button>' +
      '</div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="slots">' +
      '<div id="jobs-slots-filters"></div>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>计划时间</th><th>状态</th><th>尝试次数</th><th>数据日期</th><th>最近结果</th><th>操作</th></tr></thead>' +
        '<tbody id="jobs-slots-tbody"><tr><td colspan="7" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="alerts" hidden>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>时间</th><th>任务</th><th>告警</th><th>状态</th><th>操作</th></tr></thead>' +
        '<tbody id="jobs-alerts-tbody"><tr><td colspan="5" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="history" hidden>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>时间</th><th>任务</th><th>告警</th><th>状态</th></tr></thead>' +
        '<tbody id="jobs-alert-history-tbody"><tr><td colspan="4" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="runs" hidden>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>状态</th><th>开始时间</th><th>结束时间</th><th>触发方式</th><th>详情</th></tr></thead>' +
        '<tbody id="jobs-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<details class="job-lowfreq-tools" id="job-lowfreq-tools">' +
      '<summary>更多运维工具（低频操作）</summary>' +
      '<div class="job-lowfreq-tools-body">' +
        '<span class="sub">仅在核验管理员邮件通道连通性时使用，点击后需二次确认，避免日常巡检误触。</span>' +
        '<button type="button" class="btn btn-outline btn-sm" id="job-btn-test-alert-email" data-act="testJobAlertEmail">测试告警邮件</button>' +
      '</div>' +
    '</details>';
  switchJobsTab(jobsActiveTab);
  loadJobsData();
  if (jobsPollTimer) clearInterval(jobsPollTimer);
  jobsPollTimer = setInterval(function () {
    if (document.visibilityState === 'visible' && document.getElementById('view-jobs')?.classList.contains('active')) loadJobsData();
  }, 30000);
  if (!jobsVisibilityBound) {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && document.getElementById('view-jobs')?.classList.contains('active')) loadJobsData();
    });
    jobsVisibilityBound = true;
  }
}

function adminConfirmJobRetry(label, targetDate, source, cost) {
  return projectConfirm('确认补跑“' + label + '”？\n目标业务日期：' + targetDate + '\n访问数据源：' + source + '\n成本提示：' + cost + '。', { danger: true, title: '确认补跑' });
}

function adminConfirmTestAlertEmail() {
  return projectConfirm('确认立即向管理员告警邮箱发送一封测试告警邮件？', { title: '发送测试告警邮件', confirmText: '确认发送' });
}

function loadJobsData() {
  ensureJobMonitorControls();
  ensureJobMonitorAdvancedControls();
  return window.adminLoadJobsData(jobSlotQuery());
}
function adminPaintJobs(data) {
  const slotBody = document.getElementById('jobs-slots-tbody');
  const runBody = document.getElementById('jobs-tbody');
  const alertBody = document.getElementById('jobs-alerts-tbody');
  const alertHistoryBody = document.getElementById('jobs-alert-history-tbody');
  const summary = document.getElementById('jobs-summary');
    const overview = data[0], slots = data[1].list || [], runs = data[2], alerts = data[3].list || [], alertHistory = data[4].list || [];
    if (summary) {
      const counts = (overview.counts || []).reduce((map, item) => { map[item.status] = item.count; return map; }, {});
      const alertCounts = (overview.alerts || []).reduce((map, item) => { map[item.status] = Number(item.count || 0); return map; }, {});
      const emailConfigured = Boolean(overview.health && overview.health.emailConfigured);
      const emailStatus = !emailConfigured ? '未配置' : (alertCounts.send_failed ? '投递失败' : '正常');
      const emailColor = !emailConfigured || alertCounts.send_failed ? '#d93025' : '#188038';
      // 告警组数取总览的归并组计数合计，不用告警列表长度：列表最多 30 组，
      // 超过就少算，且运营分析按同一归并口径统计，两处必须同快照对得上。
      const alertGroupTotal = Object.keys(alertCounts)
        .reduce(function (sum, key) { return sum + Number(alertCounts[key] || 0); }, 0);
      summary.innerHTML = '<div class="stats">' +
        '<div class="stat-card"><div class="label">今日计划</div><div class="value">' + slots.length + '</div><div class="sub">今日排定自动任务</div></div>' +
        '<div class="stat-card"><div class="label">已成功</div><div class="value u-c-good" >' + (counts.succeeded || 0) + '</div><div class="sub">可继续观察数据日期</div></div>' +
        '<div class="stat-card"><div class="label">待处理异常</div><div class="value u-c-danger" >' + ((counts.failed || 0) + (counts.blocked || 0) + (counts.degraded || 0)) + '</div><div class="sub">失败、阻塞或降级</div></div>' +
        '<div class="stat-card"><div class="label">告警组数</div><div class="value">' + alertGroupTotal + '</div><div class="sub">待处理告警按根因归并</div></div>' +
        '<div class="stat-card"><div class="label">邮件告警</div><div class="value" data-style="color:' + emailColor + '">' + emailStatus + '</div><div class="sub">异常自动触发邮件通知</div></div>' +
      '</div>';
    }
    const workerText = formatWorkerHealthText(overview.workers || []);
    const workerEl = document.getElementById('job-worker-status'); if (workerEl) workerEl.textContent = workerText;
    adminSyncTopbarWorkerStatus(overview);
    const statusFilterVal = (document.getElementById('job-status-filter') || {}).value || '';
    const visibleSlots = statusFilterVal === 'abnormal'
      ? slots.filter(function (s) { return s.status === 'failed' || s.status === 'blocked' || s.status === 'degraded'; })
      : slots;
    const setTabCount = function (id, val, danger) {
      const cEl = document.getElementById(id);
      if (!cEl) return;
      cEl.textContent = String(val);
      cEl.classList.toggle('admin-seg-count--danger', Boolean(danger && val > 0));
    };
    setTabCount('jobs-tab-count-slots', visibleSlots.length, statusFilterVal === 'abnormal');
    setTabCount('jobs-tab-count-alerts', alerts.length, true);
    setTabCount('jobs-tab-count-history', alertHistory.length, false);
    setTabCount('jobs-tab-count-runs', (runs.recent && runs.recent.length) || 0, false);
    if (slotBody) slotBody.innerHTML = visibleSlots.length ? visibleSlots.map(renderJobSlotRow).join('') : '<tr><td colspan="7" class="biz-table-state-cell">暂无计划</td></tr>';
    const freshness = document.getElementById('jobs-freshness');
    if (freshness) freshness.innerHTML = '<div class="job-help-sub">数据日期：' + escapeHtml(slots.filter(function (slot) { return slot.data_as_of; }).map(function (slot) { return formatSlotDisplayName(slot) + ' ' + String(slot.data_as_of).slice(0, 10); }).join(' ｜ ') || '暂无可确认数据日期') + '</div>';
    if (runBody) {
      if (runs.recent && runs.recent.length) {
        const slotDoneSet = new Set();
        runs.recent.forEach(function (j) {
          if (j.slot_id && (j.status === 'done' || j.status === 'succeeded')) slotDoneSet.add(String(j.slot_id));
        });
        runBody.innerHTML = runs.recent.map(function (j) {
          const collapsedNote = Number(j.collapsed_count) > 1
            ? ' <span class="job-collapsed-tag">（' + escapeHtml(j.collapsed_date || '') + ' 合并 ' + Number(j.collapsed_count) + ' 次）</span>'
            : '';
          const slotKey = j.slot_id ? String(j.slot_id) : '';
          const resolvedLater = j.status === 'waiting_lock' && slotKey && slotDoneSet.has(slotKey);
          const displayStatus = ((j.status === 'done' || j.status === 'succeeded') && Number(j.attempt_no) > 1)
            ? 'auto_retry_succeeded'
            : j.status;
          const batchHint = j.slot_id
            ? '<small class="muted-cell" data-style="display:block">批次#' + Number(j.slot_id) + (j.attempt_no ? '（第' + Number(j.attempt_no) + '次）' : '') + (resolvedLater ? ' · 同批已重试成功' : '') + '</small>'
            : '';
          return '<tr><td>' + escapeHtml(jobLabel(j.job)) + collapsedNote + batchHint + '</td><td>' + jobStatusTag(displayStatus) + '</td><td>' + fmtTime(j.started_at) + '</td><td>' + fmtTime(j.finished_at) + '</td><td>' + escapeHtml(jobTriggerLabel(j.trigger_type || 'scheduled')) + '</td><td class="biz-table-note-cell biz-table-note-cell--300 biz-table-break-all">' + escapeHtml(jobDisplayText(j.detail || '', 500)) + '</td></tr>';
        }).join('');
      } else {
        runBody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无运行记录</td></tr>';
      }
    }
    if (alertBody) alertBody.innerHTML = alerts.length ? alerts.map(function (alert) {
       return '<tr><td>' + fmtTime(alert.last_seen_at) + '</td><td>' + escapeHtml(jobLabel(alert.job_code)) + '</td><td class="biz-table-note-cell biz-table-note-cell--320 biz-table-break-word">' + renderGroupedAlertSummary(alert) + '</td><td>' + escapeHtml(jobStatusLabel(alert.status)) + '</td><td><button class="btn btn-outline btn-xs" data-act="resendJobAlert" data-arg1="' + Number(alert.alert_id) + '">重发</button> <button class="btn btn-outline btn-xs" data-act="acknowledgeJobAlert" data-arg1="' + Number(alert.alert_id) + '">确认</button></td></tr>';
    }).join('') : '<tr><td colspan="5" class="biz-table-state-cell">暂无待处理告警</td></tr>';
    if (alertHistoryBody) alertHistoryBody.innerHTML = alertHistory.length ? alertHistory.map(function (alert) {
       return '<tr><td>' + fmtTime(alert.last_seen_at) + '</td><td>' + escapeHtml(jobLabel(alert.job_code)) + '</td><td class="biz-table-note-cell biz-table-note-cell--320 biz-table-break-word">' + renderGroupedAlertSummary(alert) + '</td><td>' + escapeHtml(jobStatusLabel(alert.status)) + '</td></tr>';
    }).join('') : '<tr><td colspan="4" class="biz-table-state-cell">暂无历史告警</td></tr>';
}
function adminPaintJobsError() {
  const slotBody = document.getElementById('jobs-slots-tbody');
  const runBody = document.getElementById('jobs-tbody');
  const alertBody = document.getElementById('jobs-alerts-tbody');
  const alertHistoryBody = document.getElementById('jobs-alert-history-tbody');
  const summary = document.getElementById('jobs-summary');

    if (slotBody) slotBody.innerHTML = '<tr><td colspan="7" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
    if (runBody) runBody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
    if (alertBody) alertBody.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
    if (alertHistoryBody) alertHistoryBody.innerHTML = '<tr><td colspan="4" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
}

function ensureJobMonitorControls() {
  const host = document.getElementById('jobs-slots-filters') || document.getElementById('jobs-summary');
  if (!host) return;
  if (!document.getElementById('job-status-filter')) {
    const barHtml =
      '<div class="filter-bar">' +
        '<label>日期 <input id="job-date-filter" type="date" data-act="loadJobsData"></label>' +
        '<label>任务状态 <select id="job-status-filter" data-act="loadJobsData">' +
          '<option value="">全部</option><option value="abnormal">待处理异常</option><option value="pending">待执行</option><option value="running">运行中</option>' +
          '<option value="failed">失败</option><option value="blocked">阻塞</option><option value="degraded">降级</option>' +
          '<option value="succeeded">成功</option></select></label>' +
        '<label>分类 <select id="job-category-filter" data-act="loadJobsData"><option value="">全部分类</option><option value="data_sync">数据同步</option><option value="system">系统任务</option></select></label>' +
        '<label>触发方式 <select id="job-trigger-filter" data-act="loadJobsData"><option value="">全部触发</option><option value="scheduled">定时</option><option value="manual_retry">人工补跑</option><option value="auto_retry">自动重试</option></select></label>' +
        '<label>关键词 <input id="job-keyword-filter" type="search" placeholder="任务或错误内容"></label>' +
      '</div>' +
      '<div id="jobs-freshness" class="u-mb-10"></div>';
    if (host.id === 'jobs-slots-filters') host.innerHTML = barHtml;
    else host.insertAdjacentHTML('afterend', barHtml);
    const kw = document.getElementById('job-keyword-filter');
    if (kw) kw.addEventListener('keydown', function (event) { if (event.key === 'Enter') loadJobsData(); });
  }
  if (jobsPendingSlotStatusFilter !== null) {
    const stEl = document.getElementById('job-status-filter');
    if (stEl) stEl.value = jobsPendingSlotStatusFilter;
    ['job-date-filter', 'job-category-filter', 'job-trigger-filter', 'job-keyword-filter'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    jobsPendingSlotStatusFilter = null;
  }
}

function jobSlotQuery() {
  const fields = [
    ['date', 'job-date-filter'], ['status', 'job-status-filter'],
    ['category', 'job-category-filter'], ['trigger', 'job-trigger-filter'],
    ['keyword', 'job-keyword-filter'],
  ];
  return fields.reduce(function (query, item) {
    const el = document.getElementById(item[1]);
    const value = el && el.value ? String(el.value).trim() : '';
    if (!value || (item[0] === 'status' && value === 'abnormal')) return query;
    return query + '&' + item[0] + '=' + encodeURIComponent(value);
  }, '');
}

function jobDisplayText(value, limit) {
  const text = formatJobDetail(value, limit).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/(Permission denied|权限不足)/i.test(text) && /ipo_xgb_model\.json/i.test(text)) {
    return 'XGBoost 模型文件写入失败：ipo_xgb_model.json 权限不足，请重新部署修复目录归属。';
  }
  if ((text.match(/\uFFFD/g) || []).length >= 3) {
    return '历史运行输出编码异常，原内容无法完整还原；重新执行后将以 UTF-8 正常显示。';
  }
  const max = Number(limit) || 300;
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function ensureJobMonitorAdvancedControls() {
  // 筛选栏已在 ensureJobMonitorControls 合并为单行工具条，此处仅保持表头契约
  const table = document.getElementById('jobs-slots-tbody')?.closest('table');
  if (table) {
    const headers = table.querySelectorAll('thead th');
    ['任务', '计划时间', '状态', '尝试次数', '数据日期', '最近结果', '操作'].forEach(function (text, index) {
      if (headers[index]) headers[index].textContent = text;
    });
  }
}

function renderJobSlotRow(slot) {
  const detail = '<button class="btn btn-outline btn-xs" data-act="openJobSlotDetail" data-arg1="' + Number(slot.slot_id) + '">详情</button>';
  const validate = (slot.status === 'succeeded' || slot.status === 'degraded')
    ? ' <button class="btn btn-outline btn-xs" data-act="validateJobSlotFromUi" data-arg1="' + Number(slot.slot_id) + '">重新校验</button>' : '';
  const retry = (slot.status === 'failed' || slot.status === 'degraded' || slot.status === 'blocked')
    ? ' <button class="btn btn-outline btn-xs" data-act="retryJobSlotFromUi" data-arg1="' + Number(slot.slot_id) + '">立即补跑</button> <button class="btn btn-outline btn-xs" data-act="acknowledgeJobSlot" data-arg1="' + Number(slot.slot_id) + '">确认</button>' : '';
  const watermark = slot.data_as_of ? String(slot.data_as_of).slice(0, 10) : '-';
  // 正常等待（官方待披露/字段复查冷却/续批）必须显式说明复查时间和剩余项，
  // 不能只用“待运行”表示，也不能把它标成超时待处理。
  const waitingState = slot.waiting_state && slot.waiting_state.waiting ? slot.waiting_state : null;
  const waitingNote = waitingState && waitingState.label ? waitingState.label + '；' : '';
  const collapsedNote = Number(slot.collapsed_count) > 1
    ? '当日合并 ' + Number(slot.collapsed_count) + ' 次计划（成功 ' + Number(slot.collapsed_succeeded || 0) + '，待执行 ' + Number(slot.collapsed_pending || 0) + '）；'
    : '';
  const resultText = collapsedNote + waitingNote + (slot.last_error || (slot.result_summary ? formatJobDetail(slot.result_summary, 300) : ''));
  const titleBadge = Number(slot.collapsed_count) > 1
    ? ' <span class="job-collapsed-tag">（合并 ' + Number(slot.collapsed_count) + ' 条）</span>'
    : '';
  return '<tr><td>' + escapeHtml(formatSlotDisplayName(slot)) + titleBadge + '</td><td>' + fmtTime(slot.scheduled_for) + '</td><td>' + jobSlotStatusTag(slot.status, slot.is_late, Boolean(waitingState)) + '</td><td>' + Number(slot.attempt_count || 0) + '/' + Number(slot.max_attempts || 4) + '</td><td>' + escapeHtml(watermark) + '</td><td class="biz-table-note-cell biz-table-note-cell--260 biz-table-break-word">' + escapeHtml(jobDisplayText(resultText, 300)) + '</td><td>' + detail + validate + retry + '</td></tr>';
}


function adminPaintJobSlotDetailLegacy(d) {
    openAdminModal('任务详情', '<div class="job-detail"><p><b>任务：</b>' + escapeHtml(formatSlotDisplayName(d)) + '</p><p><b>状态：</b>' + jobSlotStatusTag(d.status) + '</p><p><b>计划时间：</b>' + fmtTime(d.scheduled_for) + '</p><p><b>最近错误：</b>' + escapeHtml(jobDisplayText(d.last_error || '无', 1000)) + '</p><p><b>结果：</b><br>' + escapeHtml(jobDisplayText(d.result_summary || {}, 4000)) + '</p></div>', '<button class="btn btn-outline" data-act="closeAdminModal">关闭</button>');
}

// 任务详情包含执行尝试、数据水位、依赖、邮件告警和人工审计，便于直接定位异常。
function adminPaintJobSlotDetail(d) {
    const list = function (items, mapper, empty) {
      return (items || []).map(mapper).join('') || '<li>' + empty + '</li>';
    };
    const runs = list(d.runs, function (run) {
      const rawRun = [
        run.error_type ? 'error_type: ' + run.error_type : '',
        run.detail ? 'detail: ' + (typeof run.detail === 'object' ? jobResultRawText(run.detail) : run.detail) : '',
      ].filter(Boolean).join('\n');
      const translatedRun = jobDisplayText(run.detail || '', 1000);
      const runRaw = rawRun
        ? '<details class="job-result-raw job-error-raw"><summary>查看原始技术详情</summary><pre>' + escapeHtml(rawRun) + '</pre></details>'
        : '';
      return '<li>' + escapeHtml(jobStatusLabel(run.status)) + ' / ' + fmtTime(run.started_at) + ' / ' + escapeHtml(jobTriggerLabel(run.trigger_type)) + ' / 外部请求 ' + Number(run.external_call_count || 0) + ' 次 / ' + escapeHtml(jobErrorTypeLabel(run.error_type) || '-') + ' / ' + escapeHtml(translatedRun || '-') + runRaw + '</li>';
    }, '暂无执行记录');
    const deps = list(d.dependencies, function (dep) { return '<li>' + escapeHtml(jobLabel(dep.job_code)) + '：' + escapeHtml(jobStatusLabel(dep.status)) + '，数据日期 ' + escapeHtml(dep.data_as_of ? String(dep.data_as_of).slice(0, 10) : '-') + '</li>'; }, '无前置依赖');
    const alerts = list(d.alerts, function (alert) { return '<li>' + escapeHtml(jobStatusLabel(alert.status)) + ' / 尝试 ' + Number(alert.send_attempts || 0) + ' / ' + (alert.last_send_error ? jobErrorHtml(alert.last_send_error, 1000) : escapeHtml(alert.subject || '')) + '</li>'; }, '无告警记录');
    const audits = list(d.audits, function (audit) { return '<li>' + escapeHtml(audit.actor || '-') + ' / ' + escapeHtml(jobActionLabel(audit.action)) + ' / ' + escapeHtml(audit.created_at || '') + '</li>'; }, '无审计记录');
    const freshness = d.freshness_validation || {};
    const summary = d.result_summary || {};
    const pendingStages = (summary.pendingStages || [])
      .map(function (code) { return jobValueLabel(code, 'pendingStages'); })
      .filter(Boolean);
    const callLimit = Number(summary.slotExternalCallsLimit || 0);
    const callTotal = Number(summary.slotExternalCallsTotal || 0);
    const callSummaryText = callLimit > 0
      ? ('外部接口请求 ' + callTotal + '/' + callLimit + ' 次')
      : ('外部接口请求 ' + callTotal + ' 次（未设固定上限）');
    const continuation = '目标日期 ' + (summary.targetDate || summary.target_trade_date || d.business_date || '-') +
      '；续批 ' + (summary.continuationRequired ? '是' : '否') +
      '（第' + Number(summary.continuationCount || 0) + '批/上限' + Number(summary.continuationMaxBatches || 0) + '）' +
      '；剩余 ' + (summary.lastRemaining ?? summary.remaining ?? '-') +
      '；无进展 ' + Number(summary.noProgressCount || 0) +
      '；' + callSummaryText +
      '；待完成步骤 ' + (pendingStages.join('、') || '无');
    const waitingState = d.waiting_state && d.waiting_state.waiting ? d.waiting_state : null;
    const waitingReason = waitingState && waitingState.waitReason
      ? jobValueLabel(waitingState.waitReason, 'waitReason') : '';
    const waitingText = waitingState
      ? (translateJobText(waitingState.label || '等待中') + (waitingReason ? '（原因：' + waitingReason + '）' : ''))
      : '当前不需要等待复查';
    const purpose = jobPurpose(d.job_code || d.job);
    const purposeHtml = purpose
      ? '<p><b>用途：</b>服务「' + escapeHtml(purpose[0]) + '」——' + escapeHtml(purpose[1]) + '</p>'
      : '<p><b>用途：</b>该任务暂未登记用途说明，可在下方原始技术详情中核对</p>';
    const html = '<div class="job-detail"><p><b>任务：</b>' + escapeHtml(formatSlotDisplayName(d)) + '</p>' + purposeHtml + '<p><b>计划时间：</b>' + fmtTime(d.scheduled_for) + '</p><p><b>业务执行结果：</b></p>' + renderJobResultHtml(d.business_execution || d.result_summary || {}) + '<p><b>续批与止损：</b>' + escapeHtml(continuation) + '</p><p><b>等待复查：</b>' + escapeHtml(waitingText) + '</p><p><b>数据新鲜度校验：</b>' + escapeHtml(freshness.status === 'passed' ? '通过' : freshness.status === 'not_required' ? '无需核对数据日期' : freshness.status === 'degraded' ? '未达到目标日期' : '待校验') + '；数据日期 ' + escapeHtml(freshness.dataAsOf ? String(freshness.dataAsOf).slice(0, 10) : '-') + '；业务日期 ' + escapeHtml(freshness.businessDate || '-') + '</p><p><b>计划状态：</b>' + jobSlotStatusTag(d.status, false, Boolean(waitingState)) + '</p><div class="job-detail-row"><b>最近错误：</b>' + jobErrorHtml(d.last_error || '', 1000) + '</div><p><b>执行尝试：</b></p><ul>' + runs + '</ul><p><b>依赖：</b></p><ul>' + deps + '</ul><p><b>邮件告警：</b></p><ul>' + alerts + '</ul><p><b>人工审计：</b></p><ul>' + audits + '</ul></div>';
    openAdminModal('任务详情', html, '<button class="btn btn-outline" data-act="closeAdminModal">关闭</button>');
}

function adminSetManualJobBusy(id, busy) {
  const button = document.getElementById(id); if (!button) return;
  button.disabled = !!busy;
  button.textContent = busy ? (id === 'job-btn-backfill' ? '补漏中...' : '核对中...')
    : (id === 'job-btn-backfill' ? '手动补漏收盘数据' : '从交易所核对本年休市日');
}

// ====== 全局参数 ======
function renderSettings() {
  const el = document.getElementById('view-settings'); if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="spinner u-mx-auto-12" ></div>加载中...</div>';
  window.adminLoadSettings();
}
function adminPaintSettings(data) {
  const el = document.getElementById('view-settings'); if (el) renderSettingsTabs(el, data);
}
function adminPaintSettingsError() {
  const el = document.getElementById('view-settings'); if (el) el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载失败</div>';
}

function renderSettingsTabs(el, s) {
  const o = s.register_open === '1' ? 'checked' : '', e = s.require_email === '1' ? 'checked' : '';
  const coursesPublic = s.courses_public === '1' ? 'checked' : '';
  const apiSettings = s.external_apis && s.external_apis.tushare || {};
  const apiPrimary = apiSettings.primary || {}, apiBackup = apiSettings.backup || {};
  const apiTests = apiSettings.test_results || {};
  const apiMode = ['auto', 'primary', 'backup'].indexOf(apiSettings.mode) >= 0 ? apiSettings.mode : 'auto';
  const apiSwitch = apiSettings.last_switch || null;
  const modeLabel = apiMode === 'primary' ? '固定使用主密钥' : apiMode === 'backup' ? '固定使用备用密钥' : '主备自动切换';
  const option = function (value, label) { return '<option value="' + value + '"' + (apiMode === value ? ' selected' : '') + '>' + label + '</option>'; };
  el.innerHTML = '<div class="admin-segmented" role="tablist">' +
    '<button type="button" class="admin-seg-btn settings-tab active" data-tab="site" data-act="switchSettingsTab" data-arg1="site">站点参数</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="market" data-act="switchSettingsTab" data-arg1="market">市场数据</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="models" data-act="switchSettingsTab" data-arg1="models">大模型配置</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="external-api" data-act="switchSettingsTab" data-arg1="external-api">外部数据源凭据</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="brokers" data-act="switchSettingsTab" data-arg1="brokers">券商管理</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="holidays" data-act="switchSettingsTab" data-arg1="holidays">休市日历</button></div>' +
    '<div class="settings-panel" data-panel="site"><div class="u-note u-mb-10">控制用户注册、邮箱验证与前台栏目展示；保存后即时生效。</div><div class="admin-settings-card">' +
    '<div class="u-flex-center u-mb-12"><input type="checkbox" id="set-register-open" ' + o + '><label for="set-register-open">开放新用户注册</label></div>' +
    '<div class="u-mb-12"><div class="u-note55 u-mb-6">注册邀请码</div><input id="set-register-code" value="' + escapeHtml(s.register_code || '') + '" placeholder="留空则无需邀请码" class="u-input-lg"></div>' +
    '<div class="u-flex-center u-mb-12"><input type="checkbox" id="set-require-email" ' + e + '><label for="set-require-email">注册时强制邮箱验证码校验</label></div>' +
    '<div class="u-flex-center u-mb-6"><input type="checkbox" id="set-courses-public" ' + coursesPublic + '><label for="set-courses-public">全站展示在线课程</label></div>' +
    '<div class="u-fs-12 u-c-muted u-mb-16">开启后，所有访客与注册用户均可在前台导航看到并浏览「在线课程」（单门课程的公开免费、登录免费、社群会员与白名单门槛仍照常生效）；关闭时仅对已授予在线课程权限的角色展示。</div>' +
    '<button class="btn btn-primary btn-sm" data-act="submitSettings">保存站点参数</button></div></div>' +
    '<div class="settings-panel" data-panel="market" hidden><div class="u-note u-mb-10">港股格雷厄姆指数采用美国十年期国债收益率作为无风险利率基准，由外部数据源每日自动同步。</div><div class="admin-settings-card">市场周期同步任务会在每个交易日自动拉取并更新该指标，无需手工导入文件。</div></div>' +
    '<div class="settings-panel" data-panel="models" hidden><div id="settings-models"></div></div>' +
    '<div class="settings-panel" data-panel="external-api" hidden><div class="u-note u-mb-10">统一管理外部行情与财务数据源的主备接口密钥。密钥加密保存在服务端，页面只显示掩码；留空表示保留原密钥。</div>' +
    '<div class="admin-settings-split">' +
      '<div class="admin-settings-card">' +
        '<div class="admin-settings-card-title">' + escapeHtml(apiSettings.label || 'Tushare Pro 数据源') + ' · 主备密钥配置</div>' +
        '<div class="admin-kv-grid">' +
          '<label for="set-tushare-primary">主接口密钥</label><div><input id="set-tushare-primary" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="' + (apiPrimary.configured ? '当前已配置：' + escapeHtml(apiPrimary.masked || '已配置') : '尚未配置') + '" class="u-input ui-secret-input"></div>' +
          '<label for="set-tushare-backup">备用接口密钥</label><div><input id="set-tushare-backup" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="' + (apiBackup.configured ? '当前已配置：' + escapeHtml(apiBackup.masked || '已配置') : '尚未配置') + '" class="u-input ui-secret-input"></div>' +
          '<label for="set-tushare-mode">运行模式</label><select id="set-tushare-mode" class="u-input">' + option('auto', '主备自动切换') + option('primary', '固定使用主密钥') + option('backup', '固定使用备用密钥') + '</select>' +
          '<label>切换通知</label><label class="u-flex-center u-gap-6"><input id="set-tushare-notify" type="checkbox" ' + (apiSettings.notify_on_switch !== false ? 'checked' : '') + '>主备切换时发送后台告警</label>' +
        '</div>' +
        '<div class="u-fs-12 u-c-muted u-mt-10">当前模式：' + modeLabel + (apiSwitch ? '；最近切换：' + escapeHtml(apiSwitch.switched_at || '') + '（' + escapeHtml(apiSwitch.reason || '') + '）' : '') + '</div>' +
        '<div class="filter-bar u-mt-12"><button class="btn btn-primary btn-sm" data-act="saveExternalApiSettings">保存数据源参数</button><button class="btn btn-outline btn-sm" data-act="switchExternalApiMode" data-arg1="tushare">手动应用当前模式</button></div>' +
      '</div>' +
      '<div class="admin-settings-card">' +
        '<div class="admin-settings-card-title">数据源连通性与权限测试</div>' +
        '<div class="u-fs-12 u-c-muted u-mb-10">选择业务接口测试指定密钥是否可用（测试不会自动切换主备）。注意：基础交易日历可用不代表高权限行情接口已开通，请按实际业务接口验证。</div>' +
        '<div class="filter-bar">' +
          '<label for="set-tushare-test-api">测试接口</label>' +
          '<select id="set-tushare-test-api" class="u-input-sm">' +
            '<option value="trade_cal">交易日历基础接口（trade_cal）</option>' +
            '<option value="rt_min">实时分钟行情接口（rt_min）</option>' +
            '<option value="new_share">新股发行接口（new_share）</option>' +
            '<option value="cb_daily">可转债日线接口（cb_daily）</option>' +
          '</select>' +
          '<button id="test-tushare-primary" class="btn btn-outline btn-sm" data-act="testExternalApiAvailability" data-arg1="tushare" data-arg2="primary">测试主密钥</button>' +
          '<button id="test-tushare-backup" class="btn btn-outline btn-sm" data-act="testExternalApiAvailability" data-arg1="tushare" data-arg2="backup">测试备用密钥</button>' +
          '<button id="test-tushare-current" class="btn btn-outline btn-sm" data-act="testExternalApiAvailability" data-arg1="tushare" data-arg2="current">测试当前生效密钥</button>' +
        '</div>' +
        '<div class="admin-test-grid">' + renderExternalApiTestResult(getLatestExternalApiTest(apiTests, 'primary'), '主密钥') + renderExternalApiTestResult(getLatestExternalApiTest(apiTests, 'backup'), '备用密钥') + '</div>' +
        renderExternalApiCircuits(apiSettings.circuits) +
      '</div>' +
    '</div>' +
    renderEndpointPolicyPanel(apiSettings.endpoint_policies) +
    '</div>';
  el.insertAdjacentHTML('beforeend', '<div class="settings-panel" data-panel="brokers" id="view-brokers" hidden></div><div class="settings-panel" data-panel="holidays" id="view-holidays" hidden></div>');
  switchSettingsTab(settingsTab);
}
const EXTERNAL_API_NAME_LABELS = {
  '*': '全部接口（默认）',
  trade_cal: '交易日历（trade_cal）',
  rt_min: '实时分钟行情（rt_min）',
  new_share: '新股发行（new_share）',
  cb_daily: '可转债日线（cb_daily）',
  cb_basic: '可转债基础信息（cb_basic）',
  daily: '股票日线（daily）',
  daily_basic: '每日估值指标（daily_basic）',
  us_tycr: '美债收益率（us_tycr）'
};
function formatExternalApiName(name) {
  const key = String(name || '*').trim() || '*';
  return EXTERNAL_API_NAME_LABELS[key] || key;
}
function formatEndpointPermissionLabel(status) {
  const key = String(status || 'unknown').trim().toLowerCase();
  return {
    granted: '已开通', available: '已开通', ok: '已开通', active: '已开通',
    denied: '无权限', forbidden: '无权限', unauthorized: '无权限',
    blocked: '已停用', circuit_open: '临时保护中', unknown: '待验证'
  }[key] || '待验证';
}
function renderExternalApiTestResult(result, label) {
  if (!result) return '<div class="admin-test-box u-c-muted">' + label + '：尚未测试</div>';
  const status = result.status === 'available' ? '可用' : result.status === 'not_configured' ? '未配置' : '不可用';
  const cls = result.ok ? 'u-c-good' : 'u-c-danger';
  const latency = result.latency_ms == null ? '' : ' · 耗时 ' + Number(result.latency_ms) + ' 毫秒';
  return '<div class="admin-test-box"><div>' + label + ' · ' + escapeHtml(formatExternalApiName(result.api_name || '未知接口')) + '：<strong class="' + cls + '">' + status + '</strong>' + latency + '</div><div class="u-c-muted u-mt-4 biz-table-break-all">' + escapeHtml(result.message || '') + (result.checked_at ? ' · ' + escapeHtml(result.checked_at) : '') + '</div>' + renderExternalApiReturnedData(result.returned_data) + '</div>';
}
function getLatestExternalApiTest(tests, role) {
  if (!tests) return null;
  if (tests[role] && tests[role].api_name) return tests[role];
  const values = Object.keys(tests).filter(function (key) { return key.indexOf(role + ':') === 0; }).map(function (key) { return tests[key]; }).filter(Boolean);
  values.sort(function (a, b) { return String(b.checked_at || '').localeCompare(String(a.checked_at || '')); });
  return values[0] || null;
}
function renderExternalApiCircuits(circuits) {
  if (!Array.isArray(circuits) || !circuits.length) return '<div class="u-fs-12 u-c-muted u-mt-10">当前没有触发临时保护（熔断）的接口。</div>';
  let html = '<div class="u-mt-12"><div class="u-fs-12 u-fw-600">当前触发保护的接口</div>';
  circuits.forEach(function (item) {
    const role = item.source_role === 'primary' ? '主密钥' : item.source_role === 'backup' ? '备用密钥' : (item.source_role || '默认凭据');
    const recovery = item.recover_at ? new Date(item.recover_at).toLocaleString('zh-CN', { hour12: false }) : '更换密钥配置后重新测试';
    const reason = translateJobText(item.detail || item.error_code || '上游接口返回异常');
    html += '<div class="admin-circuit-alert">' + escapeHtml(formatExternalApiName(item.api_name || '*')) + '：' + escapeHtml(role) + '暂停请求；原因：' + escapeHtml(reason) + '；预计恢复：' + escapeHtml(recovery) + '</div>';
  });
  return html + '</div>';
}
function renderExternalApiReturnedData(data) {
  if (!data || !Array.isArray(data.fields)) return '';
  const fields = data.fields.slice(0, 20), rows = Array.isArray(data.items) ? data.items.slice(0, 5) : [];
  let html = '<div class="u-mt-8 u-fs-12">接口返回数据预览：</div>';
  if (!fields.length) return html + '<div class="u-c-muted u-mt-4">0 个字段，0 行</div>';
  html += '<div class="biz-table-scroll u-mt-4" ><table class="biz-table biz-table--preview"><thead><tr>';
  fields.forEach(function (field) { html += '<th>' + escapeHtml(field) + '</th>'; });
  html += '</tr></thead><tbody>';
  rows.forEach(function (row) {
    html += '<tr>';
    fields.forEach(function (field, index) { const value = !row || row[index] == null ? '-' : row[index]; html += '<td>' + escapeHtml(String(value)) + '</td>'; });
    html += '</tr>';
  });
  html += '</tbody></table></div>';
  if (!rows.length) html += '<div class="u-c-muted u-mt-4">0 行</div>';
  if (data.truncated) html += '<div class="u-c-muted u-mt-4">仅展示前 5 行</div>';
  return html;
}
function renderEndpointPolicyPanel(policies) {
  const values = Array.isArray(policies) ? policies.filter(function (p) { return p.source_code === 'tushare'; }) : [];
  window.__externalEndpointPolicies = values;
  if (!values.length) return '<div class="admin-settings-card u-fs-12 u-c-muted">接口限流策略尚未初始化。</div>';
  let html = '<div class="admin-settings-card"><div class="admin-settings-card-title">接口限流与并发策略</div><div class="u-fs-12 u-c-muted u-mb-8">限额按“数据源 + 接口 + 主备密钥”独立计数；修改保存后即时生效。</div><div class="biz-table-scroll"><table class="biz-table biz-table--preview u-fs-12"><thead><tr><th>接口</th><th>凭据角色</th><th>开通状态</th><th>每分钟上限</th><th>每日上限</th><th>最大并发</th><th>最小间隔（毫秒）</th><th>启用</th></tr></thead><tbody>';
  values.forEach(function (p, index) {
    const roleLabel = p.credential_profile === 'primary' ? '主密钥' : p.credential_profile === 'backup' ? '备用密钥' : '公共通道';
    html += '<tr data-policy-index="' + index + '"><td title="' + escapeHtml(p.api_name || '*') + '">' + escapeHtml(formatExternalApiName(p.api_name || '*')) + '</td><td>' + roleLabel + '</td><td>' + escapeHtml(formatEndpointPermissionLabel(p.permission_status)) + '</td>';
    html += '<td><input data-policy-field="internal_per_minute_limit" value="' + (p.internal_per_minute_limit == null ? '' : p.internal_per_minute_limit) + '" class="u-w-62"></td><td><input data-policy-field="internal_daily_limit" value="' + (p.internal_daily_limit == null ? '' : p.internal_daily_limit) + '" class="u-w-62"></td><td><input data-policy-field="max_concurrency" value="' + (p.max_concurrency == null ? 1 : p.max_concurrency) + '" class="u-w-62"></td><td><input data-policy-field="min_interval_ms" value="' + (p.min_interval_ms == null ? 0 : p.min_interval_ms) + '" class="u-w-62"></td><td><input type="checkbox" data-policy-field="enabled" ' + (p.enabled !== false ? 'checked' : '') + '></td></tr>';
  });
  return html + '</tbody></table></div><button class="btn btn-primary btn-sm u-mt-10" data-act="saveEndpointPolicies">保存接口策略</button></div>';
}
async function saveEndpointPolicies() {
  const values = Array.isArray(window.__externalEndpointPolicies) ? window.__externalEndpointPolicies : [];
  const policies = values.map(function (p, index) {
    const row = document.querySelector('[data-policy-index="' + index + '"]');
    const copy = Object.assign({}, p);
    if (!row) return copy;
    row.querySelectorAll('[data-policy-field]').forEach(function (input) {
      const field = input.dataset.policyField;
      copy[field] = input.type === 'checkbox' ? input.checked : (input.value === '' ? null : Number(input.value));
    });
    return copy;
  });
  return window.adminSaveEndpointPolicies(policies);
}

function switchSettingsTab(tab) {
  settingsTab = tab;
  document.querySelectorAll('.settings-tab').forEach(function (button) {
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
  });
  document.querySelectorAll('.settings-panel').forEach(function (panel) { panel.hidden = panel.dataset.panel !== tab; });
  if (tab === 'models') { const target = document.getElementById('settings-models'); if (target && !target.dataset.loaded) { target.dataset.loaded = '1'; renderAimodels(target); } }
  if (tab === 'brokers' || tab === 'holidays') {
    const target = document.getElementById('view-' + tab);
    if (target && !target.innerHTML) {
      if (tab === 'brokers') renderBrokers();
      else renderHolidays();
    }
  }
}
async function saveExternalApiSettings() {
  const body = { external_api: { provider: 'tushare', primary_token: document.getElementById('set-tushare-primary').value || '', backup_token: document.getElementById('set-tushare-backup').value || '', mode: document.getElementById('set-tushare-mode').value, notify_on_switch: document.getElementById('set-tushare-notify').checked } };
  return window.adminSaveExternalApiSettings(body);
}

async function switchExternalApiMode(provider) {
  const mode = document.getElementById('set-tushare-mode').value;
  return window.adminApplyExternalApiMode(provider, mode);
}

function adminRestoreExternalTestButton(provider, role, text) {
  const button = document.getElementById('test-' + provider + '-' + role);
  if (button) { button.disabled = false; button.textContent = text; }
}
async function testExternalApiAvailability(provider, role) {
  const button = document.getElementById('test-' + provider + '-' + role);
  const originalText = button ? button.textContent : '';
  if (button) { button.disabled = true; button.textContent = '测试中...'; }
  const label = role === 'primary' ? '主' : role === 'backup' ? '备用' : '当前';
  const apiName = (document.getElementById('set-tushare-test-api') || {}).value || 'trade_cal';
  return window.adminTestExternalAvailability(provider, role, apiName, originalText);
}

async function submitSettings() {
  const coursesPublicEl = document.getElementById('set-courses-public');
  const body = {
    register_open: document.getElementById('set-register-open').checked,
    register_code: document.getElementById('set-register-code').value || '',
    require_email: document.getElementById('set-require-email').checked,
    courses_public: Boolean(coursesPublicEl && coursesPublicEl.checked),
  };
  return window.adminSubmitSettings(body);
}

// ====== 休市日历（日历视图）======
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtDate(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(d); }

function renderHolidays() {
  const el = document.getElementById('view-holidays'); if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="spinner u-mx-auto-12" ></div>加载中...</div>';
  window.adminLoadHolidays();
}
function adminPaintHolidays(years) {
  const el = document.getElementById('view-holidays'); if (!el) return;
  if (!years.length) { el.innerHTML = '<div class="admin-placeholder">暂无休市数据</div>'; return; }
    let opts = ''; years.forEach(function (y) { opts += '<option value="' + y + '"' + (y === holidayYear ? ' selected' : '') + '>' + y + '年</option>'; });
    el.innerHTML =
      '<div class="filter-bar">' +
      '<select id="holiday-year" data-act="adminHolidayYearChange" data-use-value class="u-input-sm">' + opts + '</select>' +
       '<input id="holiday-new" type="date" class="u-input-sm">' +
       '<button class="btn btn-primary btn-sm" data-act="addHolidayByInput">添加休市日</button>' +
       '<button class="btn btn-outline btn-sm" data-act="saveHolidays">保存' + holidayYear + '年</button>' +
       '<button class="btn btn-info btn-sm" id="holiday-btn-sync" data-act="runJobHolidaySync">从交易所核对本年休市日</button>' +
       '<button class="btn btn-outline btn-sm" data-act="renderHolidays">刷新</button>' +
       '</div>' +
       '<div class="u-tip-box">休市日（法定节假日，不含周末）影响收盘数据抓取与交易日判断；修改即时生效，无需部署。可点击「从交易所核对本年休市日」立即同步，也可<b>点击日历格手动增删</b>：橙色=休市日（点它移除），空白格（点它添加），灰色=周末。</div>' +
      '<div id="holiday-calendar" class="holiday-calendar"></div>';
    renderHolidayCalendar();
}
function adminPaintHolidaysError() {
  const el = document.getElementById('view-holidays'); if (el) el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载失败</div>';
}

function renderHolidayCalendar() {
  const box = document.getElementById('holiday-calendar'); if (!box || !holidayEditSet) return;
  const y = parseInt(holidayYear, 10);
  const wd = ['日', '一', '二', '三', '四', '五', '六'];
  let html = '<div class="holiday-grid">';
  for (let m = 1; m <= 12; m++) {
    const startW = new Date(y, m - 1, 1).getDay();
    const days = new Date(y, m, 0).getDate();
    html += '<div class="holiday-month"><div class="holiday-month-title">' + y + '年' + m + '月</div>';
    html += '<div class="holiday-week">' + wd.map(function (w) { return '<span>' + w + '</span>'; }).join('') + '</div>';
    html += '<div class="holiday-days">';
    for (let i = 0; i < startW; i++) html += '<span class="holiday-cell empty"></span>';
    for (let d = 1; d <= days; d++) {
      const ds = fmtDate(y, m, d);
      const isH = holidayEditSet.has(ds);
      const wknd = (new Date(y, m - 1, d).getDay() === 0 || new Date(y, m - 1, d).getDay() === 6);
      const cls = 'holiday-cell' + (isH ? ' holiday-on' : '') + (wknd && !isH ? ' holiday-weekend' : '');
      const act = isH
        ? ('data-act="removeHoliday" data-arg1="' + ds + '" title="点击移除 ' + ds + '"')
        : ('data-act="addHoliday" data-arg1="' + ds + '" title="点击添加 ' + ds + '"');
      html += '<span class="' + cls + '" ' + act + '>' + d + (isH ? '<i class="holiday-x">×</i>' : '') + '</span>';
    }
    html += '</div></div>';
  }
  html += '</div>';
  box.innerHTML = html;
}


function addHolidayByInput() {
  const inp = document.getElementById('holiday-new');
  const v = inp && inp.value;
  if (!v) { showToast('请选择日期'); return; }
  addHoliday(v);
  if (inp) inp.value = '';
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

// ====== 数据运维（OPS-01：共享数据刷新/导入统一迁入后台，紧凑双列横排操作条）======
function renderOps() {
  const el = document.getElementById('view-ops'); if (!el) return;
  el.innerHTML =
    '<div class="ops-grid">' +
      opsCard('可转债安全性刷新', '手动触发全部可转债安全评分快照刷新（每日自动执行，此处用于立即生效或异常补救）。',
        '<button class="btn btn-primary btn-sm" id="ops-bond-safety-refresh" data-act="opsRefreshBondSafety">立即刷新</button>') +
      opsCard('可转债估值刷新', '手动触发估值与预警模型重算（每日行情同步完成后自动执行）。',
        '<button class="btn btn-primary btn-sm" id="ops-bond-valuation-refresh" data-act="opsRefreshBondValuation">立即刷新</button>') +
      opsCard('美国十年期国债收益率', '由外部数据源每日自动同步，用于港股格雷厄姆指数无风险利率测算。',
        '<span class="tag tag-ok">自动同步中</span>') +
      (adminCanPermission('jobs.backfill')
        ? opsCard('沙盘历史窗口补齐', '可仅用已入库数据生成候选池，也可排队补齐指定起始年份的历史行情与停牌日历。',
            '<input id="ops-classroom-start-year" type="number" min="1995" max="2020" value="2011" class="u-input-sm u-w-62" aria-label="起始年份">' +
            '<button class="btn btn-primary btn-sm" id="ops-classroom-backfill" data-act="opsQueueClassroomBackfill">排队补齐</button>' +
            '<button class="btn btn-outline btn-sm" id="ops-classroom-candidate-pool" data-act="opsQueueClassroomBackfill" data-args="[true]">仅生成候选池</button>')
        : '') +
    '</div>' +
    '<div class="ops-jobs"><div class="ops-jobs-head"><span>最近任务执行记录</span><div class="u-flex-center u-gap-6"><button class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="jobs">查看自动任务排程 →</button><button class="btn btn-outline btn-sm" data-act="opsLoadJobs">刷新</button></div></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>状态</th><th>开始</th><th>结束</th><th>结果</th></tr></thead>' +
    '<tbody id="ops-jobs-tbody"><tr><td colspan="5" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div></div>';
  opsLoadJobs();
}
function opsCard(title, desc, actionHtml) {
  return '<div class="ops-card"><div class="ops-card-info"><div class="ops-card-title">' + title + '</div><div class="ops-card-desc">' + desc + '</div></div><div class="ops-card-action">' + actionHtml + '</div></div>';
}
function adminSetOpsBusy(id, busy) {
  const btn = document.getElementById(id); if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? (id === 'ops-fed-import' ? '导入中...' : '刷新中...') : (id === 'ops-fed-import' ? '导入文件' : '立即刷新');
}
function opsImportFederalFunds() {
  const input = document.getElementById('ops-fed-file');
  const file = input && input.files && input.files[0];
  const form = file ? new FormData() : null;
  if (form) form.append('file', file);
  return window.adminOpsImportFederalFunds(form);
}
function opsQueueClassroomBackfill(candidatePoolOnly) {
  const input = document.getElementById('ops-classroom-start-year');
  const startYear = Number(input && input.value ? input.value : 2011);
  return window.adminOpsQueueClassroomBackfill(startYear, candidatePoolOnly === true);
}
function adminPaintOpsJobs(payload) {
  const tb = document.getElementById('ops-jobs-tbody'); if (!tb) return;
  const list = payload.list || [];
    if (!list.length) { tb.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell">暂无任务记录</td></tr>'; return; }
    tb.innerHTML = list.map(function (j) {
      return '<tr><td>' + escapeHtml(jobLabel(j.job)) + '</td><td>' + jobStatusTag(j.status) + '</td><td>' + fmtTime(j.started_at) + '</td><td>' + fmtTime(j.finished_at) + '</td><td class="biz-table-note-cell biz-table-note-cell--320 biz-table-break-all">' + escapeHtml(jobDisplayText(j.detail || '', 500)) + '</td></tr>';
    }).join('');
}
function adminPaintOpsJobsError(network) {
  const tb = document.getElementById('ops-jobs-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误' : '加载失败') + '</td></tr>';
}

// ====== 大模型配置 ======
function renderAimodels(target) {
  const el = target || document.getElementById('settings-models'); if (!el) return;
  el.innerHTML =
    '<div class="u-tip-box">图片与表格识别会按顺序依次调用已启用的模型：排在最前的是<b>默认模型</b>，前一个不可用时自动切换到下一个。状态灯反映最近一次真实调用结果。</div>' +
    '<div class="filter-bar">' +
      '<button class="btn btn-outline btn-sm" data-act="loadAimodelsData">刷新</button>' +
      '<button class="btn btn-success btn-sm u-ml-auto" data-act="openModelForm">+ 新增模型</button>' +
    '</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>名称</th><th>模型标识</th><th>接口地址</th><th>接口密钥</th><th>状态</th><th>操作</th></tr></thead>' +
      '<tbody id="aimodels-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody>' +
    '</table></div>';
  const tb = document.getElementById('aimodels-tbody');
  if (tb) tb.addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-action]'); if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;
    if (action === 'edit') openModelForm(id);
    else if (action === 'del') deleteModelConfirm(id);
    else if (action === 'test') testModel(id);
    else if (action === 'default') setDefaultModel(id);
    else if (action === 'up') moveModel(id, 'up');
    else if (action === 'down') moveModel(id, 'down');
  });
  loadAimodelsData();
}

function aimodelStatusHtml(st) {
  if (!st) return '<span class="tag">未调用</span>';
  const dot = st.ok ? '<span class="admin-status-dot"></span> ' : '<span class="admin-status-dot admin-status-dot--danger"></span> ';
  const time = st.at ? new Date(st.at).toLocaleString('zh-CN', { hour12: false }) : '';
  const detail = st.ok ? ('耗时 ' + (st.ms || 0) + ' 毫秒') : ('失败：' + escapeHtml((st.error || '').slice(0, 40)));
  return '<div class="u-fs-12">' + dot + (st.ok ? '正常' : '异常') + '<div class="u-c-muted">' + time + ' · ' + detail + '</div></div>';
}

function adminPaintAimodels(d) {
  const tb = document.getElementById('aimodels-tbody'); if (!tb) return;
    const list = d.list || [];
    if (!list.length) { tb.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无模型，点击右上角「新增模型」</td></tr>'; return; }
    const minOrder = Math.min.apply(null, list.map(function (m) { return m.order || 0; }));
    tb.innerHTML = list.map(function (m) {
      const isDefault = (m.order || 0) === minOrder;
      const defTag = isDefault ? '<span class="tag tag-a">默认</span> ' : '';
      const enTag = m.enabled ? '<span class="tag tag-ok">启用</span>' : '<span class="tag tag-over">停用</span>';
      return '<tr>' +
        '<td>' + defTag + escapeHtml(m.name) + '</td>' +
        '<td>' + escapeHtml(m.model) + '</td>' +
        '<td class="biz-table-note-cell biz-table-note-cell--240 biz-table-break-all">' + escapeHtml(m.apiUrl) + '</td>' +
        '<td class="biz-table-mono-cell">' + escapeHtml(m.apiKey || '') + '</td>' +
        '<td>' + enTag + '<div class="u-mt-4">' + aimodelStatusHtml(m.status) + '</div></td>' +
        '<td class="biz-table-nowrap">' +
          '<button class="btn btn-sm btn-info" data-action="test" data-id="' + escapeHtml(m.id) + '">测试</button> ' +
          '<button class="btn btn-sm btn-outline" data-action="edit" data-id="' + escapeHtml(m.id) + '">编辑</button> ' +
          (isDefault ? '' : '<button class="btn btn-sm btn-ghost" data-action="default" data-id="' + escapeHtml(m.id) + '">设默认</button> ') +
          (isDefault ? '' : '<button class="btn btn-sm btn-ghost" data-action="up" data-id="' + escapeHtml(m.id) + '" title="上移">↑</button> ') +
          '<button class="btn btn-sm btn-ghost" data-action="down" data-id="' + escapeHtml(m.id) + '" title="下移">↓</button> ' +
          '<button class="btn btn-sm btn-danger" data-action="del" data-id="' + escapeHtml(m.id) + '">删除</button>' +
        '</td>' +
      '</tr>';
    }).join('');
}
function adminPaintAimodelsError(network) {
  const tb = document.getElementById('aimodels-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误，请重试' : '加载失败') + '</td></tr>';
}

function openModelForm(id) {
  window.adminInvalidateModelDetail();
  const isEdit = !!id;
  let body = '<input type="hidden" id="model-id" value="' + (isEdit ? escapeHtml(id) : '') + '">' +
    '<div class="form-group"><label>名称（便于区分，如「默认模型」）</label><input id="model-name" placeholder="如 默认模型" class="u-input"></div>' +
    '<div class="form-group"><label>模型标识（如 agnes-2.5-flash）</label><input id="model-model" placeholder="如 agnes-2.5-flash" class="u-input"></div>' +
    '<div class="form-group"><label>接口地址（需以 https:// 开头，如 https://apihub.agnes-ai.com/v1/chat/completions）</label><input id="model-url" placeholder="https://..." class="u-input"></div>' +
    '<div class="form-group"><label>接口密钥' + (isEdit ? '（留空或保留掩码表示不修改）' : '') + '</label><input id="model-key" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="粘贴接口密钥" class="u-input ui-secret-input"></div>' +
    '<label data-style="display:flex;align-items:center;gap:8px;font-size:13px;color:#555;"><input type="checkbox" id="model-enabled" checked> 启用（参与识别兜底）</label>';
  openAdminModal(isEdit ? '编辑模型' : '新增模型', body,
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-primary" data-act="submitModel">保存</button>'
  );
  if (isEdit) window.adminLoadModelDetail(id);
}
function adminPaintModelDetail(m) {
  const n = document.getElementById('model-name'); if (n) n.value = m.name || '';
  const md = document.getElementById('model-model'); if (md) md.value = m.model || '';
  const u = document.getElementById('model-url'); if (u) u.value = m.apiUrl || '';
  const k = document.getElementById('model-key'); if (k) k.value = m.apiKey || '';
  const en = document.getElementById('model-enabled'); if (en) en.checked = m.enabled !== false;

}

async function submitModel() {
  const id = document.getElementById('model-id').value;
  const isEdit = !!id;
  const name = (document.getElementById('model-name').value || '').trim();
  const model = (document.getElementById('model-model').value || '').trim();
  const apiUrl = (document.getElementById('model-url').value || '').trim();
  const apiKey = (document.getElementById('model-key').value || '').trim();
  const enabled = document.getElementById('model-enabled').checked;
  return window.adminSubmitModel({ id, isEdit, name, model, apiUrl, apiKey, enabled });
}

function deleteModelConfirm(id) {
  openAdminModal('删除模型', '<p class="u-note-14">确定删除该模型吗？删除后它将不参与识别兜底。</p>',
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-danger" data-act="doDeleteModel" data-arg1="' + escapeHtml(id) + '">确认删除</button>'
  );
}
function adminSetModelTestBusy(id, busy) {
  document.querySelectorAll('#aimodels-tbody button[data-action="test"]').forEach(function (button) {
    if (button.dataset.id === String(id)) { button.disabled = !!busy; button.textContent = busy ? '测试中...' : '测试'; }
  });
}

// ====== 知识分享管理 ======
let ksAdminTab = 'articles';
let ksAdminCommentFilter = '';

function renderKnowledge() {
  const el = document.getElementById('view-knowledge');
  if (!el) return;
  if (ksAdminTab === 'permissions') ksAdminTab = 'articles';
  el.innerHTML =
    '<div class="ks-admin-tabs">' +
      '<button class="ks-admin-tab ' + (ksAdminTab === 'articles' ? 'active' : '') + '" data-tab="articles">文章管理</button>' +
      '<button class="ks-admin-tab ' + (ksAdminTab === 'comments' ? 'active' : '') + '" data-tab="comments">评论管理</button>' +
    '</div>' +
    '<div id="ks-admin-body"></div>';
  el.querySelectorAll('.ks-admin-tab').forEach(function (b) {
    b.addEventListener('click', function () { ksAdminTab = b.dataset.tab; renderKnowledge(); });
  });
  if (ksAdminTab === 'comments') ksRenderKsComments();
  else ksRenderKsArticles();
}

async function ksRenderKsArticles() {
  const body = document.getElementById('ks-admin-body');
  if (!body) return;
  let html = '<div class="filter-bar">' +
    '<select id="ks-ad-status" class="u-input-sm">' +
      '<option value="">全部状态</option><option value="published">已发布</option><option value="draft">草稿</option></select>' +
    '<button class="btn btn-primary btn-sm" id="ks-ad-search">筛选</button>' +
    '<span class="ks-ad-count" id="ks-ad-count"></span></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>编号</th><th>标题</th><th>分类</th><th>状态</th><th>作者</th><th>阅读</th><th>发布时间</th><th>操作</th></tr></thead>' +
    '<tbody id="ks-ad-tbody"><tr><td colspan="8" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  body.innerHTML = html;
  document.getElementById('ks-ad-search').addEventListener('click', function () {
    ksLoadKsArticles(document.getElementById('ks-ad-status').value);
  });
  ksLoadKsArticles('');
}

function adminPaintKsArticles(d) {
  const tbody = document.getElementById('ks-ad-tbody'); if (!tbody) return;
  const count = document.getElementById('ks-ad-count');
    if (count) count.textContent = '共 ' + d.total + ' 篇';
  if (!d.list.length) { tbody.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell">暂无文章</td></tr>'; return; }
    tbody.innerHTML = d.list.map(function (a) {
      const created = (a.published_at || a.updated_at || '').toString().replace('T', ' ').slice(0, 19);
      const statusTag = a.status === 'draft' ? '<span class="tag tag-over">草稿</span>' : '<span class="tag tag-ok">已发布</span>';
      return '<tr>' +
        '<td>' + a.id + '</td>' +
        '<td>' + escapeHtml(a.title || '无标题') + '</td>' +
        '<td>' + escapeHtml(a.category_name || '未分类') + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td>' + escapeHtml(a.author_username || '') + '</td>' +
        '<td>' + (a.view_count || 0) + '</td>' +
        '<td>' + created + '</td>' +
        '<td class="biz-table-nowrap">' +
          '<button class="btn btn-sm ' + (a.status === 'draft' ? 'btn-success' : 'btn-warning') + '" data-act="status" data-id="' + a.id + '" data-cur="' + a.status + '">' + (a.status === 'draft' ? '发布' : '撤回') + '</button> ' +
          '<button class="btn btn-sm btn-danger" data-act="del" data-id="' + a.id + '">删除</button>' +
        '</td></tr>';
    }).join('');
    tbody.querySelectorAll('button[data-act]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        const id = btn.dataset.id, act = btn.dataset.act;
        if (act === 'del') {
          if (!await projectConfirm('确定删除这篇文章？', { title: '删除文章', confirmText: '删除', danger: true })) return;
          await window.adminDeleteKsArticle(id);
        } else if (act === 'status') {
          await window.adminToggleKsArticleStatus(id, btn.dataset.cur);
        }
      });
    });
}
function adminPaintKsArticlesError() {
  const tbody = document.getElementById('ks-ad-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}

async function ksRenderKsComments() {
  const body = document.getElementById('ks-admin-body');
  if (!body) return;
  body.innerHTML = '<div class="filter-bar">' +
    '<input id="ks-cm-article" placeholder="按文章编号筛选（可选）" class="u-input-sm">' +
    '<button class="btn btn-primary btn-sm" id="ks-cm-search">筛选</button>' +
    '<span class="ks-ad-count" id="ks-cm-count"></span></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>编号</th><th>文章</th><th>评论人</th><th>内容</th><th>回复对象</th><th>时间</th><th>操作</th></tr></thead>' +
    '<tbody id="ks-cm-tbody"><tr><td colspan="7" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  document.getElementById('ks-cm-search').addEventListener('click', function () {
    ksLoadKsComments(document.getElementById('ks-cm-article').value.trim());
  });
  ksLoadKsComments('');
}

function adminPaintKsComments(d) {
  const tbody = document.getElementById('ks-cm-tbody'); if (!tbody) return;
  const count = document.getElementById('ks-cm-count');
    if (count) count.textContent = '共 ' + d.total + ' 条';
  if (!d.list.length) { tbody.innerHTML = '<tr><td colspan="7" class="biz-table-state-cell">暂无评论</td></tr>'; return; }
    tbody.innerHTML = d.list.map(function (c) {
      const t = (c.created_at || '').toString().replace('T', ' ').slice(0, 19);
      const reply = c.parent_id ? ('#' + c.parent_id) : '—';
      return '<tr>' +
        '<td>' + c.id + '</td>' +
        '<td>' + escapeHtml(c.article_title || ('#' + c.article_id)) + '</td>' +
        '<td>' + escapeHtml(c.nickname) + '</td>' +
        '<td class="biz-table-note-cell biz-table-note-cell--360">' + escapeHtml(c.content) + '</td>' +
        '<td>' + reply + '</td>' +
        '<td>' + t + '</td>' +
        '<td><button class="btn btn-sm btn-danger" data-id="' + c.id + '">删除</button></td></tr>';
    }).join('');
    tbody.querySelectorAll('button[data-id]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        if (!await projectConfirm('确定删除这条评论？', { title: '删除评论', confirmText: '删除', danger: true })) return;
        await window.adminDeleteKsComment(btn.dataset.id);
      });
    });
}
function adminPaintKsCommentsError() {
  const tbody = document.getElementById('ks-cm-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}

async function ksRenderKsPermissions() {
  const body = document.getElementById('ks-admin-body');
  if (!body) return;
  body.innerHTML = '<div class="filter-bar">' +
    '<input id="ks-per-search" placeholder="搜索账号" data-style="padding:5px 9px;border:1px solid #e0e0e0;border-radius:6px;font-size:13px;width:180px;">' +
    '<button class="btn btn-primary btn-sm" id="ks-per-go">搜索</button>' +
    '<span class="ks-ad-count">管理员默认拥有写权限</span></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>账号</th><th>角色</th><th>状态</th><th>投资笔记写权限</th><th>操作</th></tr></thead>' +
    '<tbody id="ks-per-tbody"><tr><td colspan="5" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  document.getElementById('ks-per-go').addEventListener('click', function () {
    ksLoadKsPermissions(document.getElementById('ks-per-search').value.trim());
  });
  ksLoadKsPermissions('');
}

function adminPaintKsPermissions(d) {
  const tbody = document.getElementById('ks-per-tbody'); if (!tbody) return;
  if (!d.list.length) { tbody.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell">暂无用户</td></tr>'; return; }
    tbody.innerHTML = d.list.map(function (u) {
      const isAdmin = u.role === 'admin';
      const enabled = isAdmin || u.knowledge_enabled;
      const roleTag = isAdmin ? '<span class="tag tag-a">管理员</span>' : '<span class="tag">普通用户</span>';
      const statusTag = (u.status && u.status !== 'active') ? '<span class="tag tag-over">已禁用</span>' : '<span class="tag tag-ok">正常</span>';
      const permTag = enabled ? '<span class="tag tag-ok">可写</span>' : '<span class="tag tag-over">不可写</span>';
      const toggleBtn = isAdmin
        ? '<button class="btn btn-sm btn-outline" disabled>管理员默认开启</button>'
        : '<button class="btn btn-sm ' + (enabled ? 'btn-warning' : 'btn-success') + '" data-act="toggle" data-username="' + escapeHtml(u.username) + '" data-cur="' + (enabled ? '1' : '0') + '">' + (enabled ? '关闭写权限' : '开启写权限') + '</button>';
      return '<tr>' +
        '<td>' + escapeHtml(u.username) + '</td>' +
        '<td>' + roleTag + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td>' + permTag + '</td>' +
        '<td>' + toggleBtn + '</td></tr>';
    }).join('');
    tbody.querySelectorAll('button[data-act="toggle"]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        await window.adminToggleKsUserPermission(btn.dataset.username, btn.dataset.cur);
      });
    });
}
function adminPaintKsPermissionsError() {
  const tbody = document.getElementById('ks-per-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}

// ====== 套利审核 ======
const ARB_MARKET_LABELS = { CN: 'A股', HK: '港股', A: 'A股', H: '港股', US: '美股' };
const ARB_STRATEGY_LABELS = {
  a_cash_offer: 'A股现金要约',
  a_share_swap: 'A股换股合并',
  hk_privatisation: '港股私有化',
  hk_rights: '港股供股权'
};
const ARB_EVENT_STATUS_LABELS = {
  proposed: '方案提议',
  in_progress: '进行中',
  completed: '已完成',
  terminated: '已终止',
  expired: '已过期'
};
const ARB_REVIEW_STATUS_LABELS = {
  pending: '待审核',
  approved: '已通过',
  rejected: '已驳回'
};
function arbMarketLabel(v) { return ARB_MARKET_LABELS[String(v || '').toUpperCase()] || (v || '—'); }
function arbStrategyLabel(v) { return ARB_STRATEGY_LABELS[v] || (v ? '其他套利事件' : '—'); }
function arbEventStatusLabel(v) { return ARB_EVENT_STATUS_LABELS[v] || (v ? '处理中' : '—'); }
function arbReviewStatusTag(v) {
  const label = ARB_REVIEW_STATUS_LABELS[v] || '待审核';
  const cls = v === 'approved' ? 'tag-ok' : (v === 'rejected' ? 'tag-over' : 'tag-a');
  return '<span class="tag ' + cls + '">' + escapeHtml(label) + '</span>';
}

async function renderArbitrage() {
  const el = document.getElementById('view-arbitrage');
  if (!el) return;
  const curSt = (window.adminArbCandidatesState && window.adminArbCandidatesState.status) || 'approved';
  el.innerHTML =
    '<div class="admin-toolbar-row">' +
      '<div class="admin-segmented" role="tablist">' +
        '<button type="button" class="admin-seg-btn' + (curSt === 'approved' ? ' active' : '') + '" data-arb-tab="approved" data-act="adminArbStatusFilterChange" data-arg1="approved">已通过</button>' +
        '<button type="button" class="admin-seg-btn' + (curSt === 'pending' ? ' active' : '') + '" data-arb-tab="pending" data-act="adminArbStatusFilterChange" data-arg1="pending">待审核</button>' +
        '<button type="button" class="admin-seg-btn' + (curSt === 'rejected' ? ' active' : '') + '" data-arb-tab="rejected" data-act="adminArbStatusFilterChange" data-arg1="rejected">已驳回</button>' +
      '</div>' +
      '<div class="u-flex-center u-gap-8">' +
        '<span id="arb-admin-meta" class="u-fs-12 u-c-muted"></span>' +
        '<button class="btn btn-sm btn-primary" data-act="adminArbSync">手动同步公告</button>' +
      '</div>' +
    '</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr>' +
      '<th>编号</th><th>市场</th><th>类型</th><th>证券</th><th>事件进展</th><th>审核状态</th><th>公告日</th><th>操作</th>' +
    '</tr></thead><tbody id="arb-admin-tbody"><tr><td colspan="8" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  loadArbCandidates();
}

function adminPaintArbCandidates(d, curStatus) {
  const tb = document.getElementById('arb-admin-tbody'); if (!tb) return;
  const activeSt = curStatus || (window.adminArbCandidatesState && window.adminArbCandidatesState.status) || 'approved';
  document.querySelectorAll('[data-arb-tab]').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.arbTab === activeSt);
  });
  const meta = document.getElementById('arb-admin-meta');
  if (meta) meta.textContent = '共 ' + (d.total || 0) + ' 条事件';
  if (!d.rows || !d.rows.length) {
    tb.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell">当前筛选下暂无套利事件</td></tr>';
    return;
  }
  tb.innerHTML = d.rows.map(function (c) {
    return '<tr>' +
      '<td>' + c.case_id + '</td>' +
      '<td>' + escapeHtml(arbMarketLabel(c.market)) + '</td>' +
      '<td title="' + escapeHtml(c.strategy_type || '') + '">' + escapeHtml(arbStrategyLabel(c.strategy_type)) + '</td>' +
      '<td>' + escapeHtml(c.canonical_code || '') + ' ' + escapeHtml(c.name || '') + '</td>' +
      '<td><span class="tag">' + escapeHtml(arbEventStatusLabel(c.event_status)) + '</span></td>' +
      '<td>' + arbReviewStatusTag(c.review_status) + '</td>' +
      '<td>' + (c.announced_at ? String(c.announced_at).slice(0, 10) : '') + '</td>' +
      '<td class="biz-table-nowrap">' +
        '<button class="btn btn-sm btn-success" data-act="adminArbReview" data-arg1="' + c.case_id + '" data-arg2="approved">通过</button> ' +
        '<button class="btn btn-sm btn-danger" data-act="adminArbReview" data-arg1="' + c.case_id + '" data-arg2="rejected">驳回</button> ' +
        '<button class="btn btn-sm btn-ghost" data-act="adminArbDetail" data-arg1="' + c.case_id + '">详情</button>' +
      '</td>' +
    '</tr>';
  }).join('');
}
function adminPaintArbCandidatesError(error) {
  const tb = document.getElementById('arb-admin-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell biz-table-error">加载失败：' + escapeHtml(error.message) + '</td></tr>';
}

function adminPaintArbDetail(caseId, d) {
    var docs = (d.documents || []).map(function (doc) {
      return '<div data-style="padding:4px 0;border-bottom:1px solid #eee;font-size:13px;">' +
        '<span class="u-c-dim">' + (doc.announced_at ? String(doc.announced_at).slice(0, 10) : '') + '</span> ' +
        escapeHtml(doc.title || '') + '</div>';
    }).join('');
    openAdminModal('套利事件 #' + caseId,
      '<div data-style="max-height:400px;overflow-y:auto;">' +
      '<p><b>证券：</b>' + escapeHtml(d.canonical_code || '') + ' ' + escapeHtml(d.name || '') + '（' + escapeHtml(arbMarketLabel(d.market)) + '）</p>' +
      '<p><b>类型：</b>' + escapeHtml(arbStrategyLabel(d.strategy_type)) + '</p>' +
      '<p><b>状态：</b>' + escapeHtml(arbEventStatusLabel(d.event_status)) + ' / ' + escapeHtml(ARB_REVIEW_STATUS_LABELS[d.review_status] || '待审核') + '</p>' +
      '<p><b>说明：</b>' + escapeHtml(d.description || '—') + '</p>' +
      '<h4 data-style="margin:12px 0 4px;">关联公告记录</h4>' + (docs || '<p class="u-c-muted">暂无关联公告</p>') +
      '</div>',
      '<button class="btn btn-sm btn-primary" data-act="openArbEditForm" data-arg1="' + caseId + '">编辑条款</button>' +
      '<button class="btn btn-sm btn-ghost" data-act="closeAdminModal">关闭</button>'
    );
}


// 编辑套利事件条款（证券 / 价格 / 比例 / 日期），保存时 PATCH 到后端
function adminPaintArbEditForm(caseId, d) {
  const v = function (x) { return x == null ? '' : x; };
  const g = function (label, id, type, step) {
    const t = type || 'text';
    const s = step ? (' step="' + step + '"') : '';
    return '<div class="form-group"><label>' + label + '</label><input id="' + id + '" type="' + t + '"' + s + ' class="u-input"></div>';
  };
  const sel = function (label, id, opts, cur, labelMap) {
    let o = '';
    opts.forEach(function (x) {
      const text = (labelMap && labelMap[x]) ? labelMap[x] : x;
      o += '<option value="' + escapeHtml(x) + '"' + (x === cur ? ' selected' : '') + '>' + escapeHtml(text) + '</option>';
    });
    return '<div class="form-group"><label>' + label + '</label><select id="' + id + '" class="u-input">' + o + '</select></div>';
  };
  const body =
    '<div data-style="max-height:62vh;overflow:auto;padding-right:4px;">' +
      sel('套利类型', 'arb-edit-strategy_type', ['a_cash_offer', 'a_share_swap', 'hk_privatisation', 'hk_rights'], d.strategy_type, ARB_STRATEGY_LABELS) +
      sel('事件进展', 'arb-edit-event_status', ['proposed', 'in_progress', 'completed', 'terminated', 'expired'], d.event_status, ARB_EVENT_STATUS_LABELS) +
      sel('审核状态', 'arb-edit-review_status', ['pending', 'approved', 'rejected'], d.review_status, ARB_REVIEW_STATUS_LABELS) +
      g('现金对价', 'arb-edit-offer_price', 'number', '0.0001') +
      g('现金选择权价', 'arb-edit-cash_choice_price', 'number', '0.0001') +
      g('供股价', 'arb-edit-subscription_price', 'number', '0.0001') +
      g('换股比例', 'arb-edit-swap_ratio', 'number', '0.00000001') +
      g('现金补偿', 'arb-edit-cash_component', 'number', '0.0001') +
      g('每新股所需供股权数', 'arb-edit-rights_units_per_new_share', 'number', '1') +
      g('供股比例(分子)', 'arb-edit-rights_ratio_numerator', 'number', '1') +
      g('供股比例(分母)', 'arb-edit-rights_ratio_denominator', 'number', '1') +
      g('参考证券代码', 'arb-edit-reference_instrument_code') +
      g('供股权代码', 'arb-edit-rights_instrument_code') +
      g('要约人', 'arb-edit-offeror') +
      g('持股比例%', 'arb-edit-offeror_holding_pct', 'number', '0.01') +
      g('公告日', 'arb-edit-announced_at', 'date') +
      g('预计完成', 'arb-edit-expected_completion_date', 'date') +
      g('供股交易开始', 'arb-edit-rights_trade_start', 'date') +
      g('供股交易结束', 'arb-edit-rights_trade_end', 'date') +
      g('缴款截止', 'arb-edit-payment_deadline', 'date') +
      g('上市日', 'arb-edit-listing_date', 'date') +
      '<div class="form-group"><label>描述</label><textarea id="arb-edit-description" rows="3" class="u-input">' + escapeHtml(v(d.description)) + '</textarea></div>' +
    '</div>';
  openAdminModal('编辑条款 #' + caseId, body,
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-primary" data-act="submitArbEdit" data-arg1="' + caseId + '">保存</button>');
  const setVal = function (id, val) { const el = document.getElementById(id); if (el) el.value = v(val); };
  setVal('arb-edit-offer_price', d.offer_price);
  setVal('arb-edit-cash_choice_price', d.cash_choice_price);
  setVal('arb-edit-subscription_price', d.subscription_price);
  setVal('arb-edit-swap_ratio', d.swap_ratio);
  setVal('arb-edit-cash_component', d.cash_component);
  setVal('arb-edit-rights_units_per_new_share', d.rights_units_per_new_share);
  setVal('arb-edit-rights_ratio_numerator', d.rights_ratio_numerator);
  setVal('arb-edit-rights_ratio_denominator', d.rights_ratio_denominator);
  setVal('arb-edit-reference_instrument_code', d.ref_code);
  setVal('arb-edit-rights_instrument_code', d.rights_code);
  setVal('arb-edit-offeror', d.offeror);
  setVal('arb-edit-offeror_holding_pct', d.offeror_holding_pct);
  setVal('arb-edit-announced_at', d.announced_at ? String(d.announced_at).slice(0, 10) : '');
  setVal('arb-edit-expected_completion_date', d.expected_completion_date ? String(d.expected_completion_date).slice(0, 10) : '');
  setVal('arb-edit-rights_trade_start', d.rights_trade_start ? String(d.rights_trade_start).slice(0, 10) : '');
  setVal('arb-edit-rights_trade_end', d.rights_trade_end ? String(d.rights_trade_end).slice(0, 10) : '');
  setVal('arb-edit-payment_deadline', d.payment_deadline ? String(d.payment_deadline).slice(0, 10) : '');
  setVal('arb-edit-listing_date', d.listing_date ? String(d.listing_date).slice(0, 10) : '');
}

async function submitArbEdit(caseId) {
  const numOrNull = function (id) { const el = document.getElementById(id); if (!el || el.value === '' || el.value == null) return null; const n = Number(el.value); return isNaN(n) ? null : n; };
  const strOrNull = function (id) { const el = document.getElementById(id); if (!el || el.value.trim() === '') return null; return el.value.trim(); };
  const dateOrNull = function (id) { const el = document.getElementById(id); if (!el || el.value === '') return null; return el.value; };
  const body = {
    strategy_type: strOrNull('arb-edit-strategy_type'),
    event_status: strOrNull('arb-edit-event_status'),
    review_status: strOrNull('arb-edit-review_status'),
    offer_price: numOrNull('arb-edit-offer_price'),
    cash_choice_price: numOrNull('arb-edit-cash_choice_price'),
    subscription_price: numOrNull('arb-edit-subscription_price'),
    swap_ratio: numOrNull('arb-edit-swap_ratio'),
    cash_component: numOrNull('arb-edit-cash_component'),
    rights_units_per_new_share: numOrNull('arb-edit-rights_units_per_new_share'),
    rights_ratio_numerator: numOrNull('arb-edit-rights_ratio_numerator'),
    rights_ratio_denominator: numOrNull('arb-edit-rights_ratio_denominator'),
    reference_instrument_code: strOrNull('arb-edit-reference_instrument_code'),
    rights_instrument_code: strOrNull('arb-edit-rights_instrument_code'),
    offeror: strOrNull('arb-edit-offeror'),
    offeror_holding_pct: numOrNull('arb-edit-offeror_holding_pct'),
    announced_at: dateOrNull('arb-edit-announced_at'),
    expected_completion_date: dateOrNull('arb-edit-expected_completion_date'),
    rights_trade_start: dateOrNull('arb-edit-rights_trade_start'),
    rights_trade_end: dateOrNull('arb-edit-rights_trade_end'),
    payment_deadline: dateOrNull('arb-edit-payment_deadline'),
    listing_date: dateOrNull('arb-edit-listing_date'),
    description: strOrNull('arb-edit-description'),
  };
  return window.adminSubmitArbEdit(caseId, body);
}

// ====== 启动 ======
(async function init() {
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
})();

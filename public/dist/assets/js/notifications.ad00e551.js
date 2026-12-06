// ============== 站内通知收件箱（2026-10-25；评论通知与提醒设置 2026-11-15） ==============
// 一级栏目「通知」的四个子页：全部 / 反馈 / 系统 / 评论，另有个人提醒设置面板。
// 契约见 docs/意见反馈与版本发布闭环研发方案_20261023.md 第 14.3 / 14.13 节。
// 约定：CSP 已关闭内联脚本属性，所有交互走 data-nt-act 事件委托；
// 打开列表不自动已读，只有真正打开反馈详情、评论定位或系统正文后才标记已读。
// 批次4 View／Presenter 分离：取数、列表/详情状态与请求序号（state.seq/owner）在
// presenters/notifications-presenter.js，本文件只做 DOM/HTML 渲染、地址栏与快照，
// 取数经 window.appNotificationsPresenter 转调，state 经 window.appNotificationsPresenter.state 读写。
(function () {
  'use strict';

  var SUBS = ['all', 'feedback', 'system', 'comment', 'article'];
  var SUB_LABELS = { all: '全部', feedback: '反馈', system: '系统', comment: '评论', article: '文章' };
  var SNAPSHOT_KEY = 'nt-state-v1';
  // 提醒设置六项：键名与接口一致，顺序即展示顺序；说明文字面向非技术用户
  var PREF_ITEMS = [
    { key: 'articleComment', label: '我的文章收到新评论', hint: '别人评论你发布的文章时提醒' },
    { key: 'commentReply', label: '有人回复我的评论', hint: '直接回复你的评论时提醒' },
    { key: 'commentMention', label: '有人在评论中提到我', hint: '在评论里明确选择你时提醒' },
    { key: 'feedbackImplemented', label: '自己反馈的处理结果', hint: '反馈确认解决并随版本发布时提醒' },
    { key: 'watchedSecurityArticle', label: '我持仓或自选的标的有新分析文章', hint: '关联证券或同公司发布新研究文章时提醒' },
    { key: 'arbitrageUnreadBadge', label: '套利机会导航小红点提醒', hint: '在顶部导航栏显示未看套利数量红点；关闭后仅隐藏小红点，页内标记保留' },
    { key: 'courseHomeworkReviewed', label: '我的课程作业收到老师批改或勘误', hint: '老师发布作业批改结论或补充评语时提醒' },
    { key: 'courseHomeworkSubmitted', label: '我负责批改的课程收到新作业提交', hint: '本课学员提交或订正重交作业时提醒批改老师/助教' },
  ];

  function esc(v) { return escapeHtml(String(v == null ? '' : v)); }
  function byId(id) { return document.getElementById(id); }
  function loggedIn() {
    if (typeof username === 'string' && username) return true;
    return !!window.username;
  }

  function fmtTime(iso) {
    if (!iso) return '';
    if (window.CoreDate && CoreDate.dateTimeInZone) {
      var t = CoreDate.dateTimeInZone(iso, 'Asia/Shanghai');
      if (t) return t;
    }
    return String(iso).replace('T', ' ').slice(0, 16);
  }

  function toast(msg) {
    if (typeof showToast === 'function') { showToast(msg); return; }
    if (window.projectAlert) window.projectAlert(msg);
  }

  // ---------- 地址栏与缓存 ----------
  function readUrl() {
    var state = window.appNotificationsPresenter.state;
    var params = new URLSearchParams(window.location.search);
    var sub = params.get('sub');
    state.sub = SUBS.indexOf(sub) >= 0 ? sub : 'all';
    state.unreadOnly = params.get('unread') === '1';
    state.detailId = params.get('notification') || null;
  }

  function syncUrl(push) {
    if (!push) return;
    var state = window.appNotificationsPresenter.state;
    var params = new URLSearchParams(window.location.search);
    params.set('main', 'notifications');
    params.set('sub', state.sub);
    if (state.unreadOnly) params.set('unread', '1'); else params.delete('unread');
    if (state.detailId) params.set('notification', state.detailId); else params.delete('notification');
    var url = '/?' + params.toString();
    if (window.location.pathname + window.location.search !== url) history.pushState(null, '', url);
  }

  // 返回时保留筛选、游标和滚动位置：跳去反馈详情前把当前列表快照进 sessionStorage
  // 快照绑定「登录名 + 不可复用身份」：同名重注册拿到的是新身份，旧快照必须作废。
  // 拿不到身份时宁可不保存，避免下次按用户名误恢复。
  function saveSnapshot() {
    var state = window.appNotificationsPresenter.state;
    var who = window.appNotificationsPresenter.currentUser();
    var identity = window.appNotificationsPresenter.currentIdentity();
    if (!who || !identity) { clearSnapshot(); return; }
    try {
      sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
        user: who, identity: identity,
        sub: state.sub, unreadOnly: state.unreadOnly, items: state.items,
        nextCursor: state.nextCursor, complete: state.complete,
        scrollTop: window.scrollY || 0,
      }));
    } catch (e) { /* 隐私模式下静默降级为不恢复 */ }
  }

  function readSnapshot() {
    try {
      var raw = sessionStorage.getItem(SNAPSHOT_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || SUBS.indexOf(data.sub) < 0 || !Array.isArray(data.items)) return null;
      var who = window.appNotificationsPresenter.currentUser();
      var identity = window.appNotificationsPresenter.currentIdentity();
      // 缺身份、身份不一致（删号后同名重注册）或登录名不一致：一律丢弃，绝不跨账号复用
      if (!who || !identity || !data.identity || data.identity !== identity || data.user !== who) {
        clearSnapshot();
        return null;
      }
      return data;
    } catch (e) { return null; }
  }

  function clearSnapshot() {
    try { sessionStorage.removeItem(SNAPSHOT_KEY); } catch (e) { /* 忽略 */ }
  }

  // ---------- 渲染 ----------
  function headerHtml() {
    var state = window.appNotificationsPresenter.state;
    var html = '<div class="nt-toolbar">';
    html += '<label class="nt-toggle"><input type="checkbox" data-nt-act="unread"'
      + (state.unreadOnly ? ' checked' : '') + '> 只看未读</label>';
    html += '<span class="nt-toolbar-spacer"></span>';
    html += '<button type="button" class="btn btn-outline btn-sm" data-nt-act="readall">全部已读</button>';
    html += '<button type="button" class="btn btn-outline btn-sm" data-nt-act="refresh">刷新</button>';
    html += '</div>';
    return html;
  }

  // 2026-11-22（#37）：「提醒设置」移到顶部二级导航右侧，工具栏只留列表操作。
  // 未登录时没有个人设置可读，入口隐藏；设置面板打开期间按 aria-pressed 标出激活态。
  function syncSettingsButton() {
    var root = document.getElementById('main-notifications');
    if (!root || !root.querySelector) return;
    var button = root.querySelector('[data-nt-act="settings"]');
    if (!button) return;
    var state = window.appNotificationsPresenter.state;
    var visible = loggedIn();
    button.hidden = !visible;
    button.disabled = !visible;
    var active = state.prefsOpen === true;
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.classList.toggle('active', active);
  }

  // 提醒设置面板：四项独立开关；保存失败不伪装成功，跨设备冲突由 Presenter 重新获取
  function settingsHtml() {
    var state = window.appNotificationsPresenter.state;
    var prefs = state.prefs;
    var html = '<div class="nt-settings" role="group" aria-label="提醒设置">';
    html += '<div class="nt-settings-head">';
    html += '<button type="button" class="btn btn-outline btn-sm" data-nt-act="prefs-back">← 返回列表</button>';
    html += '<h3 class="nt-settings-title">提醒设置</h3>';
    html += '</div>';
    if (state.prefsError) {
      html += '<p class="nt-error">' + esc(state.prefsError) + '</p>';
      html += '<button type="button" class="btn btn-outline btn-sm" data-nt-act="prefs-retry">重新加载</button></div>';
      return html;
    }
    if (state.prefsLoading || !prefs) {
      html += '<p class="nt-empty">加载中…</p></div>';
      return html;
    }
    PREF_ITEMS.forEach(function (it) {
      html += '<label class="nt-setting-row">';
      html += '<input type="checkbox" data-nt-pref="' + it.key + '"'
        + (prefs[it.key] !== false ? ' checked' : '') + '>';
      html += '<span class="nt-setting-text"><strong>' + esc(it.label) + '</strong>'
        + '<small>' + esc(it.hint) + '</small></span>';
      html += '</label>';
    });
    html += '<p class="nt-settings-note">关闭后只影响之后新的互动，已有通知不会删除或标记已读；'
      + '重新打开也不会补发关闭期间的通知。</p>';
    html += '<div class="nt-settings-actions">'
      + '<button type="button" class="btn btn-primary btn-sm" data-nt-act="prefs-save">保存设置</button>'
      + '</div></div>';
    return html;
  }

  function readPrefValues() {
    var host = byId('nt-body');
    var values = {};
    PREF_ITEMS.forEach(function (it) {
      var el = host && host.querySelector('[data-nt-pref="' + it.key + '"]');
      values[it.key] = !!(el && el.checked);
    });
    return values;
  }

  function itemHtml(it) {
    var unread = !it.read;
    var cls = 'nt-item' + (unread ? ' nt-item--unread' : '') + (it.invalidated ? ' nt-item--invalid' : '');
    var html = '<article class="' + cls + '" data-nt-act="item" data-id="' + esc(it.id) + '"'
      + ' tabindex="0" role="button" aria-label="' + esc(it.title + (unread ? '（未读）' : '（已读）')) + '">';
    html += '<div class="nt-item-main">';
    html += '<div class="nt-item-head">'
      + '<span class="nt-dot" aria-hidden="true"></span>'
      + '<strong class="nt-item-title">' + esc(it.title) + '</strong>'
      + '<span class="nt-item-type">' + esc(SUB_LABELS[it.category] || it.category) + '</span>'
      + '</div>';
    html += '<p class="nt-item-body">' + esc(it.unavailable ? '内容已不可用' : it.body) + '</p>';
    var meta = [];
    if (it.feedback && it.feedback.id) {
      meta.push('反馈 #' + esc(it.feedback.id));
      if (it.feedback.title) meta.push(esc(it.feedback.title));
      if (it.feedback.version) meta.push('版本 ' + esc(it.feedback.version));
    }
    if (it.target && it.target.kind === 'article_comment' && it.target.commentId) {
      meta.push('评论 #' + esc(it.target.commentId));
    }
    meta.push(fmtTime(it.createdAt));
    html += '<div class="nt-item-meta">' + meta.map(function (m) { return '<span>' + m + '</span>'; }).join('') + '</div>';
    if (it.invalidated) {
      html += '<div class="nt-item-invalid">'
        + esc(it.target && it.target.kind === 'article_comment' ? '内容已不可用' : '处理状态已更新') + '</div>';
    }
    html += '</div></div>';
    return html + '</article>';
  }

  function detailHtml() {
    var state = window.appNotificationsPresenter.state;
    var d = state.detail;
    if (!d) return '<div class="nt-panel"><p class="nt-empty">加载中…</p></div>';
    var html = '<div class="nt-detail">';
    html += '<button type="button" class="btn btn-outline btn-sm" data-nt-act="back">← 返回列表</button>';
    html += '<h3 class="nt-detail-title">' + esc(d.title) + '</h3>';
    html += '<div class="nt-detail-meta">' + fmtTime(d.createdAt) + '</div>';
    html += '<div class="nt-detail-body">'
      + (d.unavailable ? '内容已不可用' : esc(d.body).replace(/\n/g, '<br>')) + '</div>';
    if (d.invalidated) {
      html += '<div class="nt-item-invalid">'
        + esc(d.target && d.target.kind === 'article_comment'
          ? '内容已不可用' : '处理状态已更新，最新状态请看反馈详情') + '</div>';
    }
    html += '</div>';
    return html;
  }

  function render() {
    var state = window.appNotificationsPresenter.state;
    var host = byId('nt-body');
    if (!host) return;
    syncSettingsButton();
    if (state.prefsOpen) { host.innerHTML = settingsHtml(); return; }
    if (state.detailId) { host.innerHTML = detailHtml(); return; }
    var html = headerHtml();
    if (!loggedIn()) {
      host.innerHTML = '<div class="nt-panel"><p class="nt-empty">请先登录后查看通知。</p></div>';
      return;
    }
    if (state.error) {
      host.innerHTML = html + '<div class="nt-panel"><p class="nt-error">加载失败：' + esc(state.error)
        + '</p><button type="button" class="btn btn-outline btn-sm" data-nt-act="retry">重新加载</button></div>';
      return;
    }
    if (state.loading && !state.items.length) {
      host.innerHTML = html + '<div class="nt-panel"><p class="nt-empty">加载中…</p></div>';
      return;
    }
    if (!state.items.length) {
      host.innerHTML = html + '<div class="nt-panel"><p class="nt-empty">'
        + (state.unreadOnly ? '没有未读通知。' : '暂时没有通知。') + '</p></div>';
      return;
    }
    html += '<div class="nt-list">' + state.items.map(itemHtml).join('') + '</div>';
    if (!state.complete) {
      html += '<div class="nt-more"><button type="button" class="btn btn-outline btn-sm" data-nt-act="more"'
        + (state.loading ? ' disabled' : '') + '>' + (state.loading ? '加载中…' : '加载更多') + '</button></div>';
    }
    host.innerHTML = html;
  }

  // ---------- 交互 ----------
  async function openItem(id) {
    var state = window.appNotificationsPresenter.state;
    var item = null;
    for (var i = 0; i < state.items.length; i++) {
      if (String(state.items[i].id) === String(id)) { item = state.items[i]; break; }
    }
    if (!item) return;
    var target = item.target || {};
    // 已失效的评论通知不再跳转（服务端已隐藏正文与目标），只给结论
    if (item.unavailable) { toast('内容已不可用'); return; }
    // 评论互动与关注标的新文章：先跳到目标文章（与评论定位），加载成功后才回标已读；
    // 加载失败或内容已不可用时通知保持未读，可以重试——不能用「点过」冒充「看到」。
    if ((target.kind === 'article_comment' && target.commentId) || (target.kind === 'article' && target.articleId)) {
      saveSnapshot();
      window.location.href = api(target.path);
      return;
    }
    // 持仓分析报告与工作台待办、在线课程作业批改与工作台：打开目标页定位渲染后再回标已读
    if ((target.kind === 'holdings_review_report' || target.kind === 'holdings_review_workbench'
      || target.kind === 'course_homework_review' || target.kind === 'course_homework_workbench') && target.path) {
      saveSnapshot();
      window.location.href = api(target.path);
      return;
    }
    // 反馈完成：先标记已读再跳回原反馈详情（详情页自身有权限校验）
    if (target.kind === 'feedback' && target.feedbackId) {
      // 先标记已读再跳回原反馈详情（复用既有详情链路，不另建反馈详情页）；
      // 标记失败不阻断跳转，详情页自身有权限校验，回来可重试
      var seq = state.seq;
      var owner = window.appNotificationsPresenter.ownerKey();
      var marked = await window.appNotificationsPresenter.markRead(item.id);
      if (!window.appNotificationsPresenter.currentRequest(seq, owner)) return;
      if (!marked) toast('通知已读状态未同步，稍后可重试');
      saveSnapshot();
      var targetUrl = new URL(api(item.target.path), window.location.origin);
      targetUrl.searchParams.set('from', 'notifications');
      if (state.sub && state.sub !== 'all') targetUrl.searchParams.set('ntSub', state.sub);
      if (state.unreadOnly) targetUrl.searchParams.set('ntUnread', '1');
      window.location.href = targetUrl.pathname + targetUrl.search;
      return;
    }
    // 系统通知：同页正文懒加载，成功打开后才标已读
    state.detailId = item.id;
    state.detail = null;
    syncUrl(true);
    render();
    await window.appNotificationsPresenter.refreshDetail();
  }

  function switchSub(sub) {
    var state = window.appNotificationsPresenter.state;
    if (SUBS.indexOf(sub) < 0 || state.sub === sub) return;
    state.sub = sub;
    state.detailId = null;
    state.detail = null;
    clearSnapshot();
    syncUrl(true);
    paintSubTabs();
    window.appNotificationsPresenter.loadFirst();
  }

  function paintSubTabs() {
    var state = window.appNotificationsPresenter.state;
    document.querySelectorAll('#main-notifications [data-nt-sub]').forEach(function (tab) {
      var on = tab.getAttribute('data-nt-sub') === state.sub;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function onAction(act, el) {
    var state = window.appNotificationsPresenter.state;
    if (act === 'sub') { switchSub(el.getAttribute('data-nt-sub')); return; }
    if (act === 'unread') { state.unreadOnly = !!el.checked; syncUrl(true); window.appNotificationsPresenter.loadFirst(); return; }
    if (act === 'settings') { window.appNotificationsPresenter.openPreferences(); return; }
    if (act === 'prefs-back') { window.appNotificationsPresenter.closePreferences(); return; }
    if (act === 'prefs-retry') { window.appNotificationsPresenter.loadPreferences(); return; }
    if (act === 'prefs-save') { window.appNotificationsPresenter.savePreferences(readPrefValues()); return; }
    if (act === 'readall') { window.appNotificationsPresenter.markAllRead(); return; }
    if (act === 'refresh') { window.appNotificationsPresenter.loadFirst(); return; }
    if (act === 'retry') { window.appNotificationsPresenter.loadFirst(); return; }
    if (act === 'more') { window.appNotificationsPresenter.loadMore(); return; }
    if (act === 'item') { openItem(el.getAttribute('data-id')); return; }
    if (act === 'back') {
      state.seq++;
      state.detailId = null;
      state.detail = null;
      syncUrl(true);
      render();
      return;
    }
  }

  function bindEvents() {
    var root = document.getElementById('main-notifications');
    if (!root || root.__ntBound) return;
    root.__ntBound = true;
    root.addEventListener('click', function (e) {
      var el = e.target.closest('[data-nt-act]');
      if (!el || !root.contains(el)) return;
      var act = el.getAttribute('data-nt-act');
      if (act === 'unread') return;   // 复选框走 change
      onAction(act, el);
    });
    root.addEventListener('change', function (e) {
      var el = e.target.closest('[data-nt-act="unread"]');
      if (el) onAction('unread', el);
    });
    root.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var el = e.target.closest('[data-nt-act="item"]');
      if (!el) return;
      e.preventDefault();
      onAction('item', el);
    });
  }

  // 页面入口：切回通知页时复用已加载列表（保留游标与位置），筛选变化才重新拉取
  function loadNotificationsPage() {
    var state = window.appNotificationsPresenter.state;
    bindEvents();
    // 同一浏览器换账号（含删号后同名重注册）：内存列表、详情与快照全部作废。
    // 归属用不可复用身份判定，仅用户名相同不算同一个人。
    // 首次挂载（owner 未记录）不算换人，此时靠快照里的「登录名+身份」校验决定能否恢复。
    var owner = window.appNotificationsPresenter.ownerKey();
    var firstMount = state.owner === undefined;
    var switched = !firstMount && state.owner !== owner;
    state.owner = owner;
    if (switched) {
      state.items = [];
      state.nextCursor = null;
      state.complete = false;
      state.error = '';
      state.loading = false;
      state.detailId = null;
      state.detail = null;
      // 上一个人的提醒设置不能留在页面上
      state.prefsOpen = false;
      state.prefs = null;
      state.prefsVersion = 0;
      state.prefsError = '';
      state.seq++;
      clearSnapshot();
    }
    // 设置面板是页内临时模式：每次进入通知页都回到列表
    state.prefsOpen = false;
    readUrl();
    // 换账号后地址栏里残留的通知编号属于上一个人，不能继续沿用
    if (switched && state.detailId) {
      state.detailId = null;
      state.detail = null;
    }
    paintSubTabs();
    if (switched) syncUrl(true);
    if (state.detailId) { render(); window.appNotificationsPresenter.refreshDetail(); return; }
    if (state.items.length && !state.error) { render(); return; }
    var snap = readSnapshot();
    if (snap && snap.sub === state.sub && snap.unreadOnly === state.unreadOnly && snap.items.length) {
      state.items = snap.items;
      state.nextCursor = snap.nextCursor || null;
      state.complete = snap.complete === true;
      render();
      if (snap.scrollTop) window.scrollTo(0, snap.scrollTop);
      return;
    }
    window.appNotificationsPresenter.loadFirst();
  }

  // 未读数变化后同步本页已读标记（铃铛轮询与列表不互相覆盖）
  // clearCache：退出登录/会话失效时立即清空快照与内存列表（由 session.js 调用）
  function clearCache() {
    var state = window.appNotificationsPresenter.state;
    clearSnapshot();
    state.items = [];
    state.nextCursor = null;
    state.complete = false;
    state.error = '';
    state.loading = false;
    state.detailId = null;
    state.detail = null;
    state.prefsOpen = false;
    state.prefs = null;
    state.prefsVersion = 0;
    state.prefsError = '';
    state.seq++;
    state.owner = undefined;
    render();
  }

  // View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
  window.appNotificationsRender = render;
  window.appNotificationsToast = toast;
  window.appNotificationsSyncUrl = syncUrl;

  window.AppNotifications = {
    load: loadNotificationsPage,
    refresh: function () { return window.appNotificationsPresenter.loadFirst(); },
    clearCache: clearCache,
    openPreferences: function () { return window.appNotificationsPresenter.openPreferences(); },
  };

  window.openNotificationSettings = function () {
    if (typeof switchMain === 'function') {
      return Promise.resolve(switchMain('notifications')).then(function () {
        if (window.appNotificationsPresenter && typeof window.appNotificationsPresenter.openPreferences === 'function') {
          return window.appNotificationsPresenter.openPreferences();
        }
      });
    }
  };
})();

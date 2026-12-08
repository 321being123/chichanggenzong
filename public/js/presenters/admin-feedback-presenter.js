// 后台反馈管理 Presenter（批次4：View／Presenter 分离）。
// 职责：持有列表筛选与详情并发版本（revision）状态、经 siteApi 取数与提交、把数据交给 View 渲染。
// 边界：本文件不直接操作 DOM（静态门禁按 role=presenter、allowDom=false 校验），
//       列表/详情 HTML、事件绑定与弹窗在 admin-feedback.js（View），经 window 全局回调 View。
// 契约：docs/意见反馈与版本发布闭环研发方案_20261023.md 第四、六节。
//       只负责展示与提交，权限由后端按 content_manage 校验；状态规则与事件留痕在 feedbackService。
(function () {
  'use strict';

  // todo：全部 / pending（待办）/ mine（待我处理）/ unassigned（待领取）
  var state = { page: 1, pageSize: 20, status: '', type: '', author: '', q: '', from: '', to: '', todo: '',
    detailId: null, detailRevision: null, detailWatermark: null, detailPermissions: null, data: null, todoCount: null };

  function query() {
    var parts = [];
    ['status', 'type', 'author', 'q', 'from', 'to', 'page', 'pageSize'].forEach(function (k) {
      var v = state[k];
      if (v === '' || v == null) return;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    // 待办筛选：pending=有未处理待办；mine=待我处理；unassigned=待领取
    if (state.todo === 'pending') parts.push('todo=pending');
    if (state.todo === 'mine') parts.push('assignee=me');
    if (state.todo === 'unassigned') parts.push('todo=pending&assignee=unassigned');
    return parts.length ? '?' + parts.join('&') : '';
  }

  async function apiJson(url, options) {
    var result = await window.siteApi.requestRaw(url, Object.assign({ timeoutMs: 0, headers: {} }, options || {}));
    if (!result.response) throw new Error(result.error || '网络异常');
    var r = result.response;
    var data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (!r.ok) throw new Error((data && data.error) || ('请求失败（' + r.status + '）'));
    return data || {};
  }

  // ===== 列表 =====
  async function renderAdminFeedback() {
    if (!window.adminFeedbackPaintLoading()) return;
    try {
      var data = await apiJson('/api/admin/feedback' + query());
      state.data = data;
      // 工作台待办数与铃铛未读数分开：同时带回 unhandled（status='new' 未处理反馈数，#232）
      try {
        state.todoCount = await apiJson('/api/admin/feedback/todo-count');
        if (state.todoCount && typeof window.adminPaintSidebarBadges === 'function') {
          var unhandled = state.todoCount.unhandled !== undefined && state.todoCount.unhandled !== null
            ? Number(state.todoCount.unhandled || 0)
            : (Number(state.todoCount.mine || 0) + Number(state.todoCount.unassigned || 0));
          var last = window.__adminLastBadges || { badges: {}, jobsOverview: null };
          window.adminPaintSidebarBadges(Object.assign({}, last.badges || {}, { feedback: unhandled }), last.jobsOverview || null);
        }
      } catch (e) { state.todoCount = null; }
      window.adminFeedbackPaintList(state, data);
    } catch (err) {
      window.adminFeedbackPaintError(err);
    }
  }

  // ===== 详情与处理 =====
  async function openDetail(id) {
    var data;
    try {
      data = await apiJson('/api/admin/feedback/' + encodeURIComponent(id));
    } catch (err) {
      window.adminFeedbackToast(err.message);
      return;
    }
    state.detailId = id;
    state.detailRevision = data.feedback.revision;
    // 待处理水位：标记已处理时回传，避免处理期间有新留言却按旧画面关闭
    state.detailWatermark = data.feedback.todoWatermark || '0';
    state.detailPermissions = data.permissions || {};
    window.adminFeedbackPaintDetail(data);
  }

  async function saveDetail(id) {
    var payload = window.adminFeedbackReadDetailForm(state);
    if (!payload.expectedRevision) { window.adminFeedbackToast('页面数据未同步，请重新打开该反馈后再保存'); return; }
    try {
      await apiJson('/api/admin/feedback/' + encodeURIComponent(id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      window.adminFeedbackToast('已保存');
      window.closeAdminModal();
      renderAdminFeedback();
    } catch (err) {
      window.adminFeedbackToast(err.message);
    }
  }

  // 回复隐藏/恢复：取数与刷新在 Presenter；原因输入（弹窗）与事件解析在 View
  function commentAction(id, cid, hide, reason) {
    apiJson('/api/admin/feedback/' + encodeURIComponent(id) + '/comments/' + encodeURIComponent(cid), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: hide ? 'hide' : 'restore', reason: reason }),
    }).then(function () {
      window.adminFeedbackToast(hide ? '已隐藏' : '已恢复');
      openDetail(id);
      renderAdminFeedback();
    }).catch(function (err) { window.adminFeedbackToast(err.message); });
  }

  // ===== 待办动作（领取/退回/标记已处理/分派）=====
  async function todoAction(id, action, body) {
    var result = await window.siteApi.request('/api/admin/feedback/' + encodeURIComponent(id) + '/' + action, {
      method: 'POST', headers: window.siteApi.jsonHeaders(),
      body: JSON.stringify(body || {}),
    });
    return result;
  }

  function afterTodoChange(message) {
    window.adminFeedbackToast(message);
    renderAdminFeedback();
    if (state.detailId) openDetail(state.detailId);
  }

  async function claim(id) {
    var r = await todoAction(id, 'claim', {});
    if (r.status === 409) {
      window.adminFeedbackToast('该反馈已被他人领取，请刷新后查看');
      return renderAdminFeedback();
    }
    if (!r.ok) return window.adminFeedbackToast((r.payload && r.payload.error) || '领取失败');
    afterTodoChange('已领取');
  }

  async function releaseToQueue(id) {
    var r = await todoAction(id, 'release', {});
    if (!r.ok) return window.adminFeedbackToast((r.payload && r.payload.error) || '退回失败');
    afterTodoChange('已退回待领');
  }

  async function markTodoDone(id) {
    // 带上界面所见的水位：处理期间若用户又留言，服务端返回 409 而不是半截处理
    var r = await todoAction(id, 'todo-done', { expectedWatermark: state.detailWatermark });
    if (r.status === 409) {
      window.adminFeedbackToast('这期间该反馈又有新留言，已为你刷新，请确认后再处理');
      return openDetail(id);
    }
    if (!r.ok) return window.adminFeedbackToast((r.payload && r.payload.error) || '标记失败');
    afterTodoChange('已标记处理');
  }

  async function assignTo(id, assignee) {
    var r = await todoAction(id, 'assign', { assignee: assignee || '' });
    if (!r.ok) return window.adminFeedbackToast((r.payload && r.payload.error) || '分派失败');
    afterTodoChange(assignee ? '已分派给 ' + assignee : '已退回待领');
  }

  async function loadBacklog() {
    try {
      var data = await apiJson('/api/admin/feedback/backlog');
      window.adminFeedbackPaintBacklog(data.items || []);
    } catch (err) {
      window.adminFeedbackToast(err.message);
    }
  }

  function preparePendingFilter(todoMode) {
    state.page = 1;
    state.status = '';
    state.type = '';
    state.author = '';
    state.q = '';
    state.from = '';
    state.to = '';
    if (todoMode === 'new') {
      state.status = 'new';
      state.todo = '';
      return;
    }
    state.todo = (todoMode === 'mine' || todoMode === 'unassigned' || todoMode === 'pending') ? todoMode : 'pending';
  }

  // 最小桥：View（含 HTML 与 window.renderAdminFeedback）经此转调取数；state 供事件绑定读写筛选
  window.adminFeedbackPresenter = {
    state: state,
    load: renderAdminFeedback,
    preparePendingFilter: preparePendingFilter,
    openDetail: openDetail,
    saveDetail: saveDetail,
    commentAction: commentAction,
    claim: claim,
    releaseToQueue: releaseToQueue,
    markTodoDone: markTodoDone,
    assignTo: assignTo,
    loadBacklog: loadBacklog
  };
})();

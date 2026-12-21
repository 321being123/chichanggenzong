// 反馈中心 Presenter（批次4：View／Presenter 分离）。
// 职责：持有子页/筛选/详情/表单状态与请求序号（state.seq）、经 siteApi 取数与提交，把数据交给 View 渲染。
// 边界：本文件不直接操作 DOM（静态门禁按 role=presenter、allowDom=false 校验），
//       列表/详情/排名/版本 HTML、图片压缩、事件委托与表单在 feedback.js（View），
//       需要改界面时只调用 View 暴露的 window.feedback* 入口；View 不取数，只渲染并上报用户操作。
// 契约：docs/意见反馈与版本发布闭环研发方案_20261023.md 第三、六节。
//       乱序响应不覆盖当前子页：每次加载领一个 state.seq 序号，回包时序号不一致直接丢弃。
//       地址栏读写（readUrl/syncUrl）随状态一并入 P，视窗地址不是 DOM 元素操作。
(function () {
  'use strict';

  var SUBS = ['all', 'mine', 'ranking', 'versions'];

  var state = {
    sub: 'versions',
    detailId: null,
    from: null,
    ntSub: '',
    ntUnread: false,
    seq: 0,
    list: { page: 1, pageSize: 20, q: '', type: '', status: '', from: '', to: '', sort: 'created' },
    mine: { page: 1, pageSize: 20, status: '' },
    rank: { page: 1, pageSize: 20 },
    form: null,
    loaded: {}
  };

  // ---------- 地址栏 ----------
  function syncUrl(push) {
    var params = new URLSearchParams(window.location.search);
    params.set('main', 'feedback');
    params.set('sub', state.sub);
    if (state.detailId) {
      params.set('feedback', state.detailId);
      if (state.from === 'notifications') {
        params.set('from', 'notifications');
        if (state.ntSub) params.set('ntSub', state.ntSub);
        if (state.ntUnread) params.set('ntUnread', '1');
      }
    } else {
      params.delete('feedback');
      params.delete('from');
      params.delete('ntSub');
      params.delete('ntUnread');
    }
    var url = '/?' + params.toString();
    if (!push) return;
    if (window.location.pathname + window.location.search !== url) history.pushState(null, '', url);
  }

  function readUrl() {
    var params = new URLSearchParams(window.location.search);
    var sub = params.get('sub');
    // 默认落在「版本更新」：只看看版本改了什么，不默认把人丢进反馈列表（2026-10-25 反馈）
    state.sub = SUBS.indexOf(sub) >= 0 ? sub : 'versions';
    state.detailId = params.get('feedback') || null;
    state.from = params.get('from') || null;
    state.ntSub = params.get('ntSub') || '';
    state.ntUnread = params.get('ntUnread') === '1';
  }

  // ---------- 请求 ----------
  async function requestJson(url, options, strict) {
    var reqOptions = strict ? Object.assign({}, options || {}, { expectJson: true }) : options;
    var res = await window.siteApi.request(url, reqOptions);
    if (!res.ok) {
      var msg = (res.payload && res.payload.error) || ('请求失败（' + res.status + '）');
      var err = new Error(msg);
      err.status = res.status;
      err.errorCode = res.errorCode || '';
      err.timedOut = res.timedOut === true;
      throw err;
    }
    return res.payload || {};
  }

  // F-01：创建/编辑/打回修订必须以服务端有效回执（id + revision）才能判定成功；
  // 空响应、损坏 JSON、空对象都只能标为结果待确认，保留原稿与提交标识，不得关闭表单或显示成功。
  function validReceipt(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    var id = data.id;
    var rev = data.revision;
    // F-01：严格校验类型——编号只能是正整数或正整数字符串（数字 0、字符串 "0"、"undefined" 等一律拒绝），
    // 版本号必须是 >=1 的整数（字符串/浮点/布尔/对象/数组一律拒绝）。
    if (typeof id === 'number') {
      if (!Number.isInteger(id) || id <= 0) return false;
    } else if (typeof id === 'string') {
      if (!/^[1-9]\d{0,19}$/.test(id)) return false;
    } else {
      return false;
    }
    return typeof rev === 'number' && Number.isInteger(rev) && rev >= 1;
  }

  function receiptPendingError(mode) {
    var err = new Error('提交结果待确认');
    err.pendingConfirm = true;
    err.errorCode = 'INVALID_RECEIPT';
    err.formMode = mode;
    return err;
  }

  function formStillCurrent(form) {
    return state.form === form && window.feedbackFormMatchesSession(form);
  }

  function pendingMessage(mode) {
    if (mode === 'create') {
      return '提交结果待确认：请先刷新列表或到「我的反馈」核对是否已出现，再决定是否重试；重试会沿用本次提交编号，不会重复记录。';
    }
    return '保存结果待确认：请刷新详情核对是否已生效，再决定是否重试。';
  }

  function buildQuery(base) {
    var params = [];
    Object.keys(base).forEach(function (k) {
      var v = base[k];
      if (v === '' || v == null) return;
      params.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return params.length ? '?' + params.join('&') : '';
  }

  // 12.2 客户端分档计时：仅记录从提交到响应/渲染的相对耗时，由 telemetry 转成档位上送，不阻断提交。
  function perfClock() {
    return (window.performance && typeof window.performance.now === 'function') ? window.performance.now() : Date.now();
  }

  function reportFeedbackPerf(startedAt, requestedAt, respondedAt, renderedAt, form) {
    try {
      var telemetry = window.SiteTelemetry;
      if (!telemetry || typeof telemetry.trackPerf !== 'function') return;
      telemetry.trackPerf('feedback_submit', {
        click_to_request: requestedAt - startedAt,
        request_to_response: respondedAt - requestedAt,
        response_to_render: renderedAt - respondedAt,
      }, { page_key: 'feedback.list', module: 'feedback', entry: (form && form.source === 'fab') ? 'fab' : 'page' });
    } catch (_) { /* 计时失败不影响提交结果 */ }
  }

  // ---------- 列表（全部 / 我的） ----------
  async function loadList() {
    if (!window.feedbackPaintListPrepare()) return;
    var isMine = state.sub === 'mine';
    var st = isMine ? state.mine : state.list;
    var seq = ++state.seq;
    try {
      var filter = isMine
        ? { status: st.status, page: st.page, pageSize: st.pageSize }
        : {
          q: st.q, type: st.type, status: st.status, from: st.from, to: st.to,
          sort: st.sort, page: st.page, pageSize: st.pageSize
        };
      var countFilter = Object.assign({}, filter);
      delete countFilter.page; delete countFilter.pageSize; delete countFilter.status;
      var results = await Promise.all([
        requestJson('/api/feedback' + (isMine ? '/mine' : '') + buildQuery(filter)),
        requestJson('/api/feedback/counts' + buildQuery(Object.assign({ scope: isMine ? 'mine' : 'public' }, countFilter))),
      ]);
      if (seq !== state.seq) return; // 乱序响应不覆盖当前子页
      window.feedbackPaintListResults(results, st);
    } catch (err) {
      if (seq !== state.seq) return;
      window.feedbackPaintListError(err);
    }
  }

  // ---------- 详情 ----------
  async function loadDetail() {
    if (!window.feedbackPaintDetailPrepare()) return;
    var seq = ++state.seq;
    try {
      var data = await requestJson('/api/feedback/' + encodeURIComponent(state.detailId));
      if (seq !== state.seq) return;
      window.feedbackPaintDetail(data);
    } catch (err) {
      if (seq !== state.seq) return;
      window.feedbackPaintDetailMissing();
    }
  }

  // ---------- 排名 ----------
  async function loadRanking() {
    if (!window.feedbackPaintRankingPrepare()) return;
    var seq = ++state.seq;
    try {
      var data = await requestJson('/api/feedback/ranking' + buildQuery(state.rank));
      if (seq !== state.seq) return;
      window.feedbackPaintRanking(data);
    } catch (err) {
      if (seq !== state.seq) return;
      window.feedbackPaintRankingError(err);
    }
  }

  // ---------- 版本更新 ----------
  async function loadVersions() {
    if (!window.feedbackPaintVersionsPrepare()) return;
    var seq = ++state.seq;
    var merged = [];
    var loadError = null;
    try {
      var res = await window.siteApi.get('/changelog.json');
      if (!res.ok) throw new Error('版本记录读取失败');
      merged = mergeChangelogByDate(res.payload);
    } catch (err) { loadError = err; }
    // 版本关联映射失败时不影响版本正文展示
    var linkMap = {};
    var linkNote = '';
    try {
      var versions = merged.map(function (d) { return d.version; }).filter(Boolean).slice(0, 50);
      if (versions.length) {
        var res = await requestJson('/api/feedback/version-links?versions=' + encodeURIComponent(versions.join(',')));
        linkMap = res.map || {};
      }
    } catch (e) {
      linkNote = '<p class="fb-upload-tip u-mb-12">关联反馈暂不可用，版本内容仍可正常查看。</p>';
    }
    if (seq !== state.seq) return;
    window.feedbackPaintVersions(merged, linkMap, linkNote, loadError);
  }

  // ---------- 提交 / 编辑表单 ----------
  async function submitForm() {
    if (!state.form || state.form.submitting) return;
    var form = state.form;
    if (!window.feedbackFormMatchesSession(form)) {
      window.feedbackCloseForm(true);
      window.feedbackToast('登录状态已变更，请重新打开反馈表单');
      return;
    }
    var values = window.feedbackReadSubmitForm();
    var title = values.title;
    var description = values.description;
    var type = values.type;
    var pagePath = values.pagePath;
    var reason = values.reason || '';
    if (!title.trim()) { window.feedbackToast('请填写标题'); return; }
    if (!description.trim()) { window.feedbackToast('请填写描述'); return; }
    if (form.mode === 'reopen' && !reason.trim()) { window.feedbackToast('请填写打回修订说明'); return; }
    if (window.feedbackIsPreparing && window.feedbackIsPreparing()) {
      window.feedbackToast('图片还在准备中，请稍候再提交');
      return;
    }
    window.feedbackBeginSubmit(form);
    form.submitting = true;
    var perfStart = perfClock();
    try {
      if (form.mode === 'reopen') {
        var reopenResult = await requestJson('/api/feedback/' + encodeURIComponent(form.id) + '/reopen-edit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: title, description: description, type: type, pagePath: pagePath,
            reason: reason, expectedRevision: form.revision,
          }),
        }, true);
        if (!validReceipt(reopenResult)) throw receiptPendingError('reopen');
        if (!formStillCurrent(form)) return;
        window.feedbackCloseForm(true);
        window.feedbackToast('已打回修订并保存');
        state.detailId = String(form.id);
        await refreshCurrent();
        return;
      }
      if (form.mode === 'edit') {
        var result = await requestJson('/api/feedback/' + encodeURIComponent(form.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: title, description: description, type: type, pagePath: pagePath, expectedRevision: form.revision }),
        }, true);
        if (!validReceipt(result)) throw receiptPendingError('edit');
        if (!formStillCurrent(form)) return;
        window.feedbackCloseForm(true);
        window.feedbackToast('已保存');
        state.detailId = String(form.id);
        await refreshCurrent();
        return;
      }
      var body = new FormData();
      body.append('type', type);
      body.append('title', title);
      body.append('description', description);
      body.append('pagePath', pagePath);
      body.append('visibility', window.feedbackReadVisibility());
      body.append('clientRequestId', form.requestId);
      // #42：使用打开表单时冻结的持仓页账户快照，提交时不再读全局账户。
      var accountContext = form.accountContext;
      if (accountContext && accountContext.account && accountContext.owner) {
        body.append('account', accountContext.account);
        body.append('accountOwner', accountContext.owner);
      }
      form.files.forEach(function (f) { body.append('images', f); });
      var perfRequested = perfClock();
      var created = await requestJson('/api/feedback', { method: 'POST', body: body }, true);
      if (!validReceipt(created)) throw receiptPendingError('create');
      var perfResponded = perfClock();
      // 迟到回执不得关闭/清空用户后来打开的新表单（切换身份或重新打开）。
      if (!formStillCurrent(form)) return;
      var fromFab = form.source === 'fab';
      window.feedbackCloseForm(true);
      window.feedbackToast('已提交，感谢反馈');
      reportFeedbackPerf(perfStart, perfRequested, perfResponded, perfClock(), form);
      // 全局悬浮入口提交后停留当前页；反馈栏目内提交则落到「全部反馈」并打开新记录
      if (fromFab) return;
      // 不走 switchFeedbackSub（那里会清空 detailId）
      state.sub = 'all';
      state.detailId = String(created.id);
      window.feedbackRenderSubTabs();
      syncUrl(true);
      await loadDetail();
    } catch (err) {
      // 只处理当前表单的失败；旧请求的迟到失败不得改动新表单的锁定/提示。
      if (state.form === form) window.feedbackEndSubmit(form);
      form.submitting = false;
      if (state.form !== form) return;
      // 超时/无有效回执不代表失败或成功：保持原稿与提交编号，提示先核对结果，不自动重发。
      // 2xx 但响应损坏/为空（INVALID_JSON/EMPTY_RESPONSE）同样属于结果不确定，不能按普通失败处理。
      var uncertain = !!err && (err.timedOut || err.errorCode === 'TIMEOUT' || err.pendingConfirm
        || err.errorCode === 'INVALID_JSON' || err.errorCode === 'EMPTY_RESPONSE'
        || (Number(err.status) >= 200 && Number(err.status) < 300));
      if (uncertain) {
        var notice = pendingMessage(form.mode);
        if (window.feedbackShowSubmitNotice) window.feedbackShowSubmitNotice(notice);
        window.feedbackToast(form.mode === 'create' ? '提交结果待确认（不会重复提交）' : '保存结果待确认');
        return;
      }
      var message = (err && err.message) || '提交失败，请重试';
      if (window.feedbackShowSubmitNotice) window.feedbackShowSubmitNotice(message);
      window.feedbackToast(message);
    }
  }

  // ---------- 子页切换 ----------
  async function switchFeedbackSub(sub, noPush) {
    window.feedbackCloseForm();
    state.sub = SUBS.indexOf(sub) >= 0 ? sub : 'versions';
    state.detailId = null;
    if (!noPush) syncUrl(true);
    window.feedbackRenderSubTabs();
    await refreshCurrent();
  }

  async function refreshCurrent() {
    if (state.detailId) return loadDetail();
    if (state.sub === 'all') return loadList();
    if (state.sub === 'mine') return loadList();
    if (state.sub === 'ranking') return loadRanking();
    if (state.sub === 'versions') return loadVersions();
    return null;
  }

  // ---------- 详情动作 ----------
  async function detailAction(action, el) {
    var id = state.detailId;
    if (!id) return;
    var data = await requestJson('/api/feedback/' + encodeURIComponent(id));
    var revision = data.feedback.revision;
    if (action === 'withdraw') {
      if (!window.projectConfirm) return;
      if (!await window.projectConfirm('撤回后不再出现在公开列表和排名中，确定撤回？')) return;
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/withdraw', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: revision }),
      });
      window.feedbackToast('已撤回');
      await loadDetail();
      return;
    }
    if (action === 'visibility') {
      var to = window.feedbackReadActionTo(el);
      if (to === 'public' && window.projectConfirm && !await window.projectConfirm('改为公开后所有人可见，确认？')) return;
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/visibility', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility: to, expectedRevision: revision }),
      });
      window.feedbackToast(to === 'public' ? '已设为公开' : '已收为私密');
      await loadDetail();
      return;
    }
    if (action === 'complete-info') {
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/complete-info', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: revision }),
      });
      window.feedbackToast('已提交补充，状态回到未处理');
      await loadDetail();
      return;
    }
    if (action === 'edit') {
      window.feedbackOpenEditForm(data);
      return;
    }
    if (action === 'verify') {
      if (window.projectConfirm && !await window.projectConfirm('确认该反馈已按预期解决并验收通过？')) return;
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: revision }),
      });
      window.feedbackToast('已验收通过');
      await loadDetail();
      return;
    }
    if (action === 'reopen-edit') {
      window.feedbackOpenReopenForm(data);
      return;
    }
    if (action === 'reply') {
      var content = window.feedbackReadReplyContent();
      if (content == null) return;
      var requestId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('c-' + Date.now());
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/comments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: content, clientRequestId: requestId }),
      });
      window.feedbackToast('已回复');
      await loadDetail();
      return;
    }
    if (action === 'del-comment') {
      var cid = window.feedbackReadActionCid(el);
      if (window.projectConfirm && !await window.projectConfirm('删除后该回复正文不再展示，确认删除？')) return;
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/comments/' + encodeURIComponent(cid), { method: 'DELETE' });
      window.feedbackToast('已删除');
      await loadDetail();
      return;
    }
    if (action === 'del-shot') {
      var aid = window.feedbackReadActionAid(el);
      if (window.projectConfirm && !await window.projectConfirm('移除这张截图？移除后只有你和管理员还能看到。')) return;
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/attachments/' + encodeURIComponent(aid)
        + '?expectedRevision=' + encodeURIComponent(revision), { method: 'DELETE' });
      window.feedbackToast('截图已移除');
      await loadDetail();
      return;
    }
    if (action === 'add-shots') {
      var form = await window.feedbackBuildAttachForm(revision);
      if (!form) return;
      await requestJson('/api/feedback/' + encodeURIComponent(id) + '/attachments', { method: 'POST', body: form });
      window.feedbackToast('截图已追加');
      await loadDetail();
    }
  }

  // ---------- 对外入口 ----------
  // navigation.js 在栏目懒加载完成后经 window.initFeedbackSub 等入口调用（View 按原名转发至此）。
  function initFeedbackSub() {
    readUrl();
    window.feedbackRenderSubTabs();
    if (state.detailId) return loadDetail();
    return refreshCurrent();
  }

  // 最小桥：View（DOM、事件委托与表单）经此转调取数；state 供事件绑定读写子页与筛选。
  window.feedbackPresenter = {
    state: state,
    loadList: loadList,
    loadDetail: loadDetail,
    loadRanking: loadRanking,
    loadVersions: loadVersions,
    submitForm: submitForm,
    detailAction: detailAction,
    switchFeedbackSub: switchFeedbackSub,
    refreshCurrent: refreshCurrent,
    initFeedbackSub: initFeedbackSub,
    syncUrl: syncUrl
  };
})();

// ============== 社群会员持仓分析：会员前端模块（2026-12-04，方案 §12） ==============
// 职责：持仓页独立入口按钮（有效会员或已有历史申请可见）、会员权益概览、
// 账户选择与持仓预览确认、幂等提交、自助撤回、待补说明回复、已发布报告及打开时财报复核提示。
// 约定：零内联脚本属性，全部交互走 data-hr-act 事件委托。
(function () {
  'use strict';
  if (window.HoldingsReview) return;

  var STATUS_LABELS = {
    submitted: '待受理',
    in_review: '处理中',
    needs_info: '待补说明',
    published: '已发布',
    withdrawn: '已撤回',
    declined: '无法受理',
  };

  var state = {
    overview: null,
    view: 'list', // 'list' | 'new' | 'detail'
    selectedAccounts: null,
    preview: null,
    clientRequestId: '',
    consentConfirmed: false,
    memberNote: '',
    stockNotes: {},
    detail: null,
    detailRequestId: null,
    pendingNotificationId: null,
    loading: false,
  };

  function esc(v) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(String(v == null ? '' : v));
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg) {
    if (typeof window.showToast === 'function') window.showToast(msg);
  }

  function fmtPct(v) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    return (Number(v) * 100).toFixed(2) + '%';
  }

  function fmtMoney(v) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    return '¥' + Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtQty(v) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    var n = Number(v);
    return Number.isInteger(n) ? n.toLocaleString('zh-CN') : n.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
  }

  function fmtPrice(v, currency) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    var prefix = currency === 'HKD' ? 'HK$' : (currency === 'USD' ? 'US$' : (currency === 'EUR' ? '€' : (currency === 'JPY' ? 'JP¥' : '¥')));
    return prefix + Number(v).toFixed(3);
  }

  function accountsLabel(h) {
    if (h && Array.isArray(h.accounts) && h.accounts.length) return h.accounts.join('、');
    if (h && Array.isArray(h.anonymousAccounts) && h.anonymousAccounts.length) return h.anonymousAccounts.join('、');
    return '—';
  }

  function pricingStatusHtml(h) {
    if (!h) return '—';
    if (h.valuationStatus === 'ok') {
      var tip = '已按' + (h.quoteTime ? (' ' + h.quoteTime + ' ') : '最新') + '落库价格折算人民币市值';
      if (h.currency && h.currency !== 'CNY' && h.fxRate) {
        tip += '（' + h.currency + '/CNY 汇率 ' + h.fxRate + (h.fxDate ? (' · ' + h.fxDate) : '') + '）';
      }
      return '<span title="' + esc(tip) + '">计价正常</span>';
    }
    return '<span class="hr-badge hr-badge-warn">' + esc(h.missingReason || '缺价或缺汇率') + '</span>';
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    if (window.CoreDate && typeof window.CoreDate.dateTimeInZone === 'function') {
      var s = window.CoreDate.dateTimeInZone(iso, 'Asia/Shanghai');
      if (s) return s;
    }
    return String(iso).replace('T', ' ').slice(0, 16);
  }

  function newClientRequestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return 'hr_' + window.crypto.randomUUID();
    }
    return 'hr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  }

  async function reqJson(method, url, body) {
    if (!window.siteApi || typeof window.siteApi.requestOrThrow !== 'function') {
      throw new Error('网络客户端未就绪，请刷新页面重试');
    }
    try {
      return await window.siteApi.requestOrThrow(url, {
        method: method,
        headers: body !== undefined ? window.siteApi.jsonHeaders() : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if (err && err.payload && !err.data) err.data = err.payload;
      throw err;
    }
  }

  // 在持仓页标题栏渲染「持仓分析」独立入口按钮
  async function initHoldingsEntry() {
    var wrap = document.getElementById('holdings-review-entry-wrap');
    if (!wrap) return;
    if (!window.username) { wrap.innerHTML = ''; return; }
    try {
      var ov = await reqJson('GET', '/api/holdings-review/overview');
      state.overview = ov;
      if (ov && ov.canEnter) {
        var badge = ov.currentPeriod ? (' (' + ov.currentPeriod.remainingQuota + '/2)') : '';
        wrap.innerHTML = '<button type="button" class="btn btn-outline btn-sm hr-entry-btn" data-act="HoldingsReview.openPage">持仓分析' + esc(badge) + '</button>';
      } else {
        wrap.innerHTML = '';
      }
    } catch (_) {
      wrap.innerHTML = '';
    }
  }

  function openPage() {
    if (typeof window.switchMain === 'function') {
      window.switchMain('holdings-review');
    }
  }

  function goBackHoldings() {
    if (typeof window.switchMain === 'function') {
      window.switchMain('holdings');
    }
  }

  async function loadOverview() {
    state.loading = true;
    render();
    try {
      state.overview = await reqJson('GET', '/api/holdings-review/overview');
    } catch (e) {
      toast(e.message || '加载持仓分析概览失败');
    } finally {
      state.loading = false;
      render();
    }
  }

  async function loadPreview(selectedAccounts) {
    state.loading = true;
    render();
    try {
      var payload = selectedAccounts ? { selectedAccounts: selectedAccounts } : {};
      var res = await reqJson('POST', '/api/holdings-review/preview', payload);
      state.preview = res;
      state.selectedAccounts = (res.memberScope && res.memberScope.selectedAccounts) || [];
      var nextNotes = {};
      var holdings = (res.snapshot && res.snapshot.holdings) || [];
      holdings.forEach(function (h) {
        if (Object.prototype.hasOwnProperty.call(state.stockNotes, h.secKey)) {
          nextNotes[h.secKey] = state.stockNotes[h.secKey];
        } else {
          nextNotes[h.secKey] = h.memberNote || '';
        }
      });
      state.stockNotes = nextNotes;
      state.clientRequestId = newClientRequestId();
      state.consentConfirmed = false;
    } catch (e) {
      toast(e.message || '生成持仓预览失败');
    } finally {
      state.loading = false;
      render();
    }
  }

  async function openDetail(requestId, notificationId) {
    state.view = 'detail';
    state.detailRequestId = String(requestId);
    state.pendingNotificationId = notificationId || null;
    state.detail = null;
    state.loading = true;
    render();
    try {
      var data = await reqJson('GET', '/api/holdings-review/requests/' + encodeURIComponent(requestId));
      state.detail = data;
      // 通知在打开已鉴权详情成功后再回标已读（§12.2）
      if (state.pendingNotificationId) {
        var nid = state.pendingNotificationId;
        state.pendingNotificationId = null;
        reqJson('POST', '/api/notifications/' + encodeURIComponent(nid) + '/read').catch(function () {});
      }
    } catch (e) {
      toast(e.message || '加载持仓分析详情失败');
    } finally {
      state.loading = false;
      render();
    }
  }

  function collectStockNotes() {
    var out = {};
    var holdings = (state.preview && state.preview.snapshot && state.preview.snapshot.holdings) || [];
    holdings.forEach(function (h) {
      var val = Object.prototype.hasOwnProperty.call(state.stockNotes, h.secKey)
        ? state.stockNotes[h.secKey]
        : (h.memberNote || '');
      out[h.secKey] = String(val || '').trim().slice(0, 500);
    });
    return out;
  }

  async function submitApplication() {
    if (!state.preview) return;
    if (!state.consentConfirmed) {
      toast('请先勾选授权确认');
      return;
    }
    state.loading = true;
    render();
    try {
      var res = await reqJson('POST', '/api/holdings-review/requests', {
        clientRequestId: state.clientRequestId || newClientRequestId(),
        selectedAccounts: state.selectedAccounts,
        holdingsVersion: state.preview.holdingsVersion,
        consentVersion: state.preview.consentVersion,
        consentConfirmed: true,
        memberNote: state.memberNote,
        stockNotes: collectStockNotes(),
      });
      toast(res.idempotentReplay ? '该持仓分析已提交，已为您打开记录' : '持仓分析已提交');
      state.preview = null;
      state.memberNote = '';
      state.stockNotes = {};
      await loadOverview();
      if (res.request && res.request.id) {
        await openDetail(res.request.id);
      } else {
        state.view = 'list';
        render();
      }
    } catch (e) {
      toast(e.message || '提交失败');
      if (e.data && e.data.code === 'SNAPSHOT_STALE') {
        await loadPreview(state.selectedAccounts);
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  async function withdrawRequest(requestId) {
    var ok = typeof window.projectConfirm === 'function'
      ? await window.projectConfirm('确认撤回该持仓分析申请？撤回后将返还原权益期一次额度。')
      : window.confirm('确认撤回该持仓分析申请？');
    if (!ok) return;
    try {
      await reqJson('POST', '/api/holdings-review/requests/' + encodeURIComponent(requestId) + '/withdraw');
      toast('已撤回申请并返还原期额度');
      await loadOverview();
      if (state.view === 'detail' && String(state.detailRequestId) === String(requestId)) {
        await openDetail(requestId);
      }
    } catch (e) {
      toast(e.message || '撤回失败');
    }
  }

  async function submitSupplement(requestId) {
    var ta = document.getElementById('hr-supplement-input');
    var note = ta ? String(ta.value || '').trim() : '';
    if (!note) { toast('请先填写补充说明'); return; }
    try {
      await reqJson('POST', '/api/holdings-review/requests/' + encodeURIComponent(requestId) + '/supplement', {
        supplementNote: note,
      });
      toast('补充说明已提交，处理人将继续分析');
      await openDetail(requestId);
    } catch (e) {
      toast(e.message || '提交补充说明失败');
    }
  }

  function renderFinancialBadge(item) {
    if (!item) return '';
    if (item.alert) {
      var period = item.latestReport ? (item.latestReport.periodEnd + ' / 披露日 ' + item.latestReport.actualDisclosureDate) : '';
      return '<span class="hr-badge hr-badge-alert" title="' + esc(item.reason || '') + '">已有新财报' + (period ? '（' + esc(period) + '）' : '') + '</span>';
    }
    if (item.status === 'pending_confirm') {
      return '<span class="hr-badge hr-badge-warn" title="' + esc(item.reason || '') + '">同日披露待确认</span>';
    }
    if (item.status === 'not_applicable') {
      return '<span class="hr-badge hr-badge-muted">不适用</span>';
    }
    if (item.status === 'unverifiable') {
      var wm = item.watermarkDate ? ('，核验截至 ' + item.watermarkDate) : '';
      return '<span class="hr-badge hr-badge-muted" title="' + esc(item.reason || '') + '">无法确认是否有新披露' + esc(wm) + '</span>';
    }
    return '<span class="hr-badge hr-badge-published">财报最新</span>';
  }

  function renderOverviewHtml(ov) {
    var html = '<div class="hr-card">';
    html += '<div class="hr-card-title"><span>我的会员权益与额度</span>';
    if (ov.canSubmit) {
      html += '<button type="button" class="btn btn-primary btn-sm" data-hr-act="start-new">发起持仓分析</button>';
    }
    html += '</div>';

    html += '<div class="hr-quota-grid">';
    if (ov.currentPeriod) {
      html += '<div class="hr-quota-box">'
        + '<div class="hr-quota-label">当前权益期（' + esc(ov.currentPeriod.coverageYear) + '年度）</div>'
        + '<div class="hr-quota-value">剩余 ' + esc(ov.currentPeriod.remainingQuota) + ' / ' + esc(ov.currentPeriod.quotaLimit) + ' 次</div>'
        + '<div class="hr-quota-sub">有效期至 ' + esc(ov.currentPeriod.endsDate) + '（到期余量清零）</div>'
        + '</div>';
    } else {
      html += '<div class="hr-quota-box">'
        + '<div class="hr-quota-label">当前权益期</div>'
        + '<div class="hr-quota-value">无可用额度</div>'
        + '<div class="hr-quota-sub">' + esc(ov.submitDisabledReason || '未开通或已到期') + '</div>'
        + '</div>';
    }
    if (ov.nextPeriod) {
      html += '<div class="hr-quota-box">'
        + '<div class="hr-quota-label">已确认下一期（' + esc(ov.nextPeriod.coverageYear) + '年度）</div>'
        + '<div class="hr-quota-value">' + esc(ov.nextPeriod.quotaLimit) + ' 次待生效</div>'
        + '<div class="hr-quota-sub">生效日：' + esc(ov.nextPeriod.startsDate) + '，至 ' + esc(ov.nextPeriod.endsDate) + '</div>'
        + '</div>';
    }
    html += '</div>';

    if (!ov.canSubmit && ov.submitDisabledReason) {
      html += '<div class="hr-banner hr-banner-info">' + esc(ov.submitDisabledReason) + '</div>';
    }
    html += '<div class="hr-muted">' + esc(ov.disclaimer || '') + '</div>';
    html += '</div>';

    // 我的分析记录列表
    html += '<div class="hr-card"><div class="hr-card-title"><span>我的持仓分析与报告</span>'
      + '<button type="button" class="btn btn-outline btn-sm" data-hr-act="refresh">刷新</button></div>';
    var list = ov.requests || [];
    if (!list.length) {
      html += '<div class="hr-muted">暂无持仓分析记录。</div>';
    } else {
      html += '<div class="hr-table-scroll"><table class="hr-table"><thead><tr>'
        + '<th>编号</th><th>权益年度</th><th>状态</th><th>纳入账户</th><th>提交时间</th><th>报告版本</th><th>操作</th>'
        + '</tr></thead><tbody>';
      list.forEach(function (r) {
        var stLabel = STATUS_LABELS[r.status] || r.status;
        var pauseTag = r.paused_by_revocation ? ' <span class="hr-badge hr-badge-warn">暂停处理</span>' : '';
        html += '<tr>'
          + '<td>#' + esc(r.id) + '</td>'
          + '<td>' + esc(r.coverage_year) + '年度</td>'
          + '<td><span class="hr-badge hr-badge-' + esc(r.status) + '">' + esc(stLabel) + '</span>' + pauseTag + '</td>'
          + '<td>' + esc(r.selected_accounts_count) + ' 个' + (r.excluded_accounts_count > 0 ? ('（排除 ' + esc(r.excluded_accounts_count) + '）') : '') + '</td>'
          + '<td>' + esc(fmtTime(r.created_at)) + '</td>'
          + '<td>' + (r.latest_report_version > 0 ? ('v' + esc(r.latest_report_version)) : '—') + '</td>'
          + '<td>'
          + '<button type="button" class="btn btn-outline btn-sm" data-hr-act="open-detail" data-id="' + esc(r.id) + '">查看</button> '
          + (r.status === 'submitted' ? ('<button type="button" class="btn btn-outline btn-sm" data-hr-act="withdraw" data-id="' + esc(r.id) + '">撤回</button>') : '')
          + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    html += '</div>';
    return html;
  }

  function renderNewHtml() {
    var p = state.preview;
    var html = '<div class="hr-card"><div class="hr-card-title"><span>发起整体持仓分析</span>'
      + '<button type="button" class="btn btn-outline btn-sm" data-hr-act="back-list">返回列表</button></div>';
    if (!p) {
      html += '<div class="hr-muted">正在生成持仓预览…</div></div>';
      return html;
    }
    var allAccts = (p.memberScope && p.memberScope.allAccounts) || [];
    var selSet = new Set(state.selectedAccounts || []);
    html += '<div class="hr-field"><label>1. 选择纳入本次分析的本人账户（默认全选，可排除测试或代管账户）</label>';
    html += '<div class="hr-acct-list">';
    allAccts.forEach(function (name) {
      html += '<label class="hr-acct-item"><input type="checkbox" data-hr-acct="' + esc(name) + '"'
        + (selSet.has(name) ? ' checked' : '') + '> ' + esc(name) + '</label>';
    });
    html += '</div>';
    html += '<button type="button" class="btn btn-outline btn-sm" data-hr-act="repreview">更新持仓预览</button></div>';

    var snap = p.snapshot || {};
    html += '<div class="hr-banner ' + (snap.hasExcludedAccounts ? 'hr-banner-warn' : 'hr-banner-info') + '">'
      + esc(snap.scopeNotice || '') + ' 快照计价时点：' + esc(fmtTime(snap.valuationAt))
      + ' · 组合净资产：<strong>' + esc(fmtMoney(snap.totalNetAssetCny)) + '</strong>'
      + '（证券市值 ' + esc(fmtMoney(snap.totalSecuritiesMvCny)) + ' · 现金 ' + esc(fmtMoney(snap.totalCashCny)) + '）。'
      + '处理人将查看所选账户的真实持仓明细（含账户名、股数、现价、市值、现金与单股备注），不含成本与浮盈亏。</div>';
    if (snap.valuationIncomplete) {
      html += '<div class="hr-banner hr-banner-warn">部分证券缺少已落库价格或对应币种汇率，以下占比口径为「' + esc(snap.ratioBaseLabel) + '」。</div>';
    }
    if (snap.isLeveraged) {
      html += '<div class="hr-banner hr-banner-warn">' + esc(snap.leverageNotice) + '</div>';
    }
    if (!p.canSubmit && p.blockReason) {
      html += '<div class="hr-banner hr-banner-warn">' + esc(p.blockReason) + '</div>';
    }

    html += '<div class="hr-table-scroll"><table class="hr-table"><thead><tr>'
      + '<th>代码</th><th>名称</th><th>分类</th><th>账户</th><th>现价</th><th>数量</th><th>市值（元）</th><th>'
      + esc(snap.ratioBaseLabel || '占比') + '</th><th>计价状态</th><th>备注说明（选填）</th>'
      + '</tr></thead><tbody>';
    (snap.holdings || []).forEach(function (h) {
      var noteVal = Object.prototype.hasOwnProperty.call(state.stockNotes, h.secKey)
        ? state.stockNotes[h.secKey]
        : (h.memberNote || '');
      html += '<tr><td>' + esc(h.code) + '</td><td>' + esc(h.name) + '</td><td>' + esc(h.assetType) + '</td>'
        + '<td>' + esc(accountsLabel(h)) + '</td>'
        + '<td>' + esc(fmtPrice(h.price, h.currency)) + '</td>'
        + '<td>' + esc(fmtQty(h.quantity)) + '</td>'
        + '<td>' + esc(fmtMoney(h.marketValueCny)) + '</td>'
        + '<td>' + esc(fmtPct(h.ratio)) + '</td>'
        + '<td>' + pricingStatusHtml(h) + '</td>'
        + '<td class="hr-stock-note-cell"><input type="text" class="hr-stock-note-input" data-hr-stock-note="' + esc(h.secKey)
        + '" maxlength="500" placeholder="可说明买入逻辑或关注点" value="' + esc(noteVal) + '"></td></tr>';
    });
    html += '<tr><td colspan="6"><strong>现金</strong></td><td><strong>' + esc(fmtMoney(snap.totalCashCny)) + '</strong></td>'
      + '<td><strong>' + esc(fmtPct(snap.cashRatio)) + '</strong></td>'
      + '<td>' + (snap.isLeveraged ? '融资负现金' : '正常') + '</td><td class="hr-muted">—</td></tr>';
    html += '</tbody></table></div>';

    html += '<div class="hr-field hr-mt-14"><label for="hr-member-note">2. 补充背景说明（选填，例如投资目标、风险偏好）</label>'
      + '<textarea id="hr-member-note" placeholder="可简要说明本次重点关注的问题（勿填写账户密码或敏感隐私）">' + esc(state.memberNote) + '</textarea></div>';

    html += '<label class="hr-consent"><input type="checkbox" id="hr-consent-check"' + (state.consentConfirmed ? ' checked' : '') + '>'
      + '<span>我已核对上述纳入范围与真实持仓快照，同意仅就本次分析授权平台处理人查看所选账户的真实持仓明细与单股备注，并知悉：' + esc(p.disclaimer || '') + '</span></label>';

    html += '<div class="hr-actions">'
      + '<button type="button" class="btn btn-primary" data-hr-act="submit"' + (p.canSubmit ? '' : ' disabled') + '>确认提交（占用当前期 1 次额度）</button>'
      + '<button type="button" class="btn btn-outline" data-hr-act="back-list">取消</button>'
      + '</div></div>';
    return html;
  }

  function renderDetailHtml() {
    var d = state.detail;
    var html = '<div class="hr-card"><div class="hr-card-title"><span>持仓分析详情 #' + esc(state.detailRequestId) + '</span>'
      + '<button type="button" class="btn btn-outline btn-sm" data-hr-act="back-list">返回列表</button></div>';
    if (!d || !d.request) {
      html += '<div class="hr-muted">正在加载详情…</div></div>';
      return html;
    }
    var req = d.request;
    var snap = req.snapshot_payload || {};
    var fin = d.financialCheck;
    var finMap = new Map();
    if (fin && Array.isArray(fin.items)) {
      fin.items.forEach(function (it) { finMap.set(it.secKey, it); });
    }

    if (fin && fin.hasAlert) {
      html += '<div class="hr-banner hr-banner-warn"><strong>财报复核提醒：</strong>' + esc(fin.bannerText) + '</div>';
    }
    if (req.paused_by_revocation) {
      html += '<div class="hr-banner hr-banner-warn">' + esc(req.paused_reason || '该申请当前处于暂停状态') + '</div>';
    }

    html += '<div class="hr-toolbar">'
      + '<span class="hr-badge hr-badge-' + esc(req.status) + '">' + esc(STATUS_LABELS[req.status] || req.status) + '</span>'
      + '<span class="hr-muted">权益年度：' + esc(req.coverage_year) + '年度 · 快照时点：' + esc(fmtTime(req.snapshot_at)) + '</span>'
      + (req.status === 'submitted' ? ('<button type="button" class="btn btn-outline btn-sm" data-hr-act="withdraw" data-id="' + esc(req.id) + '">撤回申请</button>') : '')
      + '</div>';

    if (req.decline_reason) {
      html += '<div class="hr-banner hr-banner-warn"><strong>无法受理说明：</strong>' + esc(req.decline_reason) + '</div>';
    }

    if (req.status === 'needs_info' && !req.paused_by_revocation) {
      html += '<div class="hr-banner hr-banner-warn"><strong>处理人请求补充说明：</strong>' + esc(req.needs_info_prompt || '') + '</div>';
      html += '<div class="hr-field"><label for="hr-supplement-input">提交文字补充说明（持仓快照仍使用原提交版本）</label>'
        + '<textarea id="hr-supplement-input" placeholder="请输入补充说明…"></textarea>'
        + '<div class="hr-actions"><button type="button" class="btn btn-primary btn-sm" data-hr-act="submit-supplement" data-id="' + esc(req.id) + '">提交补充说明</button></div></div>';
    }

    if (d.latestReport) {
      var rep = d.latestReport;
      var c = rep.content_payload || {};
      html += '<div class="hr-card-title hr-mt-14"><span>已发布分析报告（v' + esc(rep.version) + '）</span>'
        + '<span class="hr-muted">发布时间：' + esc(fmtTime(rep.published_at)) + '</span></div>';
      html += '<div class="hr-field"><label>整体判断</label><div class="hr-report-block">' + esc(c.overallJudgement || '') + '</div></div>';
      if (c.riskHighlights) {
        html += '<div class="hr-field"><label>风险暴露与提示</label><div class="hr-report-block">' + esc(c.riskHighlights) + '</div></div>';
      }
      if (c.reviewConditions) {
        html += '<div class="hr-field"><label>后续复核条件</label><div class="hr-report-block">' + esc(c.reviewConditions) + '</div></div>';
      }
      if (Array.isArray(c.stockAnalyses) && c.stockAnalyses.length) {
        html += '<div class="hr-field"><label>逐股分析与财报复核</label>';
        c.stockAnalyses.forEach(function (sa) {
          var fi = finMap.get(sa.secKey);
          html += '<div class="hr-stock-card"><div class="hr-stock-card-head"><strong>' + esc(sa.code) + ' ' + esc(sa.name) + '</strong>'
            + renderFinancialBadge(fi) + '</div>'
            + '<div class="hr-stock-comment">' + esc(sa.commentary || sa.dataLimitation || '—') + '</div></div>';
        });
        html += '</div>';
      }
      html += '<div class="hr-muted">' + esc(d.disclaimer || '') + '</div>';
    }

    // 快照持仓明细
    html += '<div class="hr-card-title hr-mt-16"><span>冻结持仓快照</span><span class="hr-muted">' + esc(snap.scopeNotice || '')
      + (snap.totalNetAssetCny != null ? (' · 组合净资产 ' + esc(fmtMoney(snap.totalNetAssetCny)) + ' · 现金 ' + esc(fmtMoney(snap.totalCashCny))) : '')
      + '</span></div>';
    html += '<div class="hr-table-scroll"><table class="hr-table"><thead><tr>'
      + '<th>代码</th><th>名称</th><th>分类</th><th>账户</th><th>现价</th><th>数量</th><th>市值（元）</th><th>'
      + esc(snap.ratioBaseLabel || '占比') + '</th><th>财报复核</th><th>备注说明</th>'
      + '</tr></thead><tbody>';
    (snap.holdings || []).forEach(function (h) {
      html += '<tr><td>' + esc(h.code) + '</td><td>' + esc(h.name) + '</td><td>' + esc(h.assetType) + '</td>'
        + '<td>' + esc(accountsLabel(h)) + '</td>'
        + '<td>' + esc(fmtPrice(h.price, h.currency)) + '</td>'
        + '<td>' + esc(fmtQty(h.quantity)) + '</td>'
        + '<td>' + esc(fmtMoney(h.marketValueCny)) + '</td>'
        + '<td>' + esc(fmtPct(h.ratio)) + '</td>'
        + '<td>' + renderFinancialBadge(finMap.get(h.secKey)) + '</td>'
        + '<td class="hr-stock-note-text">' + esc(h.memberNote || '—') + '</td></tr>';
    });
    html += '</tbody></table></div></div>';
    return html;
  }

  function render() {
    var root = document.getElementById('holdings-review-page-body');
    if (!root) return;
    if (state.loading && !state.overview && state.view === 'list') {
      root.innerHTML = '<div class="hr-card"><div class="hr-muted">加载中…</div></div>';
      return;
    }
    if (state.view === 'new') {
      root.innerHTML = renderNewHtml();
    } else if (state.view === 'detail') {
      root.innerHTML = renderDetailHtml();
    } else if (state.overview) {
      root.innerHTML = renderOverviewHtml(state.overview);
    } else {
      root.innerHTML = '<div class="hr-card"><div class="hr-muted">暂无数据</div></div>';
    }
  }

  function bindEvents() {
    var root = document.getElementById('holdings-review-page-body');
    if (!root || root.__hrBound) return;
    root.__hrBound = true;
    root.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-hr-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-hr-act');
      var id = btn.getAttribute('data-id');
      if (act === 'refresh') loadOverview();
      else if (act === 'start-new') { state.view = 'new'; state.preview = null; state.stockNotes = {}; loadPreview(null); }
      else if (act === 'back-list') { state.view = 'list'; loadOverview(); }
      else if (act === 'repreview') {
        var checked = Array.prototype.slice.call(root.querySelectorAll('input[data-hr-acct]:checked'))
          .map(function (el) { return el.getAttribute('data-hr-acct'); });
        loadPreview(checked);
      } else if (act === 'submit') {
        var noteEl = document.getElementById('hr-member-note');
        if (noteEl) state.memberNote = noteEl.value;
        root.querySelectorAll('input[data-hr-stock-note]').forEach(function (el) {
          var k = el.getAttribute('data-hr-stock-note');
          if (k) state.stockNotes[k] = el.value;
        });
        var cEl = document.getElementById('hr-consent-check');
        if (cEl) state.consentConfirmed = !!cEl.checked;
        submitApplication();
      } else if (act === 'open-detail' && id) {
        openDetail(id);
      } else if (act === 'withdraw' && id) {
        withdrawRequest(id);
      } else if (act === 'submit-supplement' && id) {
        submitSupplement(id);
      }
    });
    root.addEventListener('input', function (e) {
      if (e.target && e.target.hasAttribute('data-hr-stock-note')) {
        var key = e.target.getAttribute('data-hr-stock-note');
        if (key) state.stockNotes[key] = e.target.value;
      } else if (e.target && e.target.id === 'hr-member-note') {
        state.memberNote = e.target.value;
      }
    });
    root.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'hr-consent-check') {
        state.consentConfirmed = !!e.target.checked;
      }
    });
  }

  function onPageEnter() {
    bindEvents();
    var params = new URLSearchParams(window.location.search);
    var reqId = params.get('request');
    var notifId = params.get('notification');
    if (reqId && /^\d+$/.test(reqId)) {
      openDetail(reqId, notifId);
    } else {
      state.view = 'list';
      loadOverview();
    }
  }

  window.addEventListener('site:permission-refreshed', function () { initHoldingsEntry(); });
  window.addEventListener('site:permissions-updated', function () { initHoldingsEntry(); });

  window.HoldingsReview = {
    initHoldingsEntry: initHoldingsEntry,
    openPage: openPage,
    goBackHoldings: goBackHoldings,
    onPageEnter: onPageEnter,
    openDetail: openDetail,
  };
})();

// ============== 后台：社群会员持仓分析工作台（2026-12-04，方案 §12） ==============
// 职责：默认处理人配置（holdings_review.assign）、待办队列筛选与改派、事务领取、
// 匿名化持仓快照查看、草稿并发保存（draft_revision）、待补说明/退回/发布与更正。
(function () {
  'use strict';

  var STATUS_LABELS = {
    submitted: '待受理',
    in_review: '处理中',
    needs_info: '待补说明',
    published: '已发布',
    withdrawn: '已撤回',
    declined: '无法受理',
  };

  var wb = {
    scope: 'mine',
    status: 'open',
    listData: null,
    defaultConfig: null,
    activeDetail: null,
    pendingNotificationId: null,
  };

  function esc(v) {
    return typeof escapeHtml === 'function' ? escapeHtml(String(v == null ? '' : v)) : String(v == null ? '' : v);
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

  var CURRENCY_LABELS = {
    CNY: '人民币', HKD: '港元', USD: '美元', EUR: '欧元', JPY: '日元', GBP: '英镑'
  };

  var ASSET_TYPE_LABELS = {
    stock: '股票', bond: '可转债', fund: '基金', etf: '场内基金', lof: '场内基金', cash: '现金'
  };

  function assetTypeLabel(raw) {
    var key = String(raw || '').trim();
    return ASSET_TYPE_LABELS[key.toLowerCase()] || key || '—';
  }

  function pricingTip(h) {
    if (!h || h.valuationStatus !== 'ok') return '';
    var tip = '已按' + (h.quoteTime ? (' ' + h.quoteTime + ' ') : '最新') + '落库价格折算人民币市值';
    if (h.currency && h.currency !== 'CNY' && h.fxRate) {
      var curName = CURRENCY_LABELS[h.currency] || h.currency;
      tip += '（' + curName + '兑人民币汇率 ' + h.fxRate + (h.fxDate ? (' · ' + h.fxDate) : '') + '）';
    }
    return tip;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    if (window.CoreDate && typeof window.CoreDate.dateTimeInZone === 'function') {
      var t = window.CoreDate.dateTimeInZone(iso, 'Asia/Shanghai');
      if (t) return t;
    }
    return String(iso).replace('T', ' ').slice(0, 16);
  }

  async function adminReq(method, url, body) {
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

  async function loadWorkbench() {
    try {
      var qs = '?scope=' + encodeURIComponent(wb.scope) + '&status=' + encodeURIComponent(wb.status);
      var [listRes, cfgRes] = await Promise.all([
        adminReq('GET', '/api/admin/holdings-review/requests' + qs),
        adminReq('GET', '/api/admin/holdings-review/config/default-handler'),
      ]);
      wb.listData = listRes;
      wb.defaultConfig = cfgRes;
      if (listRes && listRes.pendingCounts && typeof window.adminPaintSidebarBadges === 'function') {
        var pc = listRes.pendingCounts;
        var totalPending = Number(pc.mine_pending || 0) + Number(pc.unassigned_pending || 0);
        var last = window.__adminLastBadges || { badges: {}, jobsOverview: null };
        window.adminPaintSidebarBadges(Object.assign({}, last.badges || {}, { 'holdings-review': totalPending }), last.jobsOverview || null);
      }
      renderWorkbench();
    } catch (e) {
      showToast(e.message || '加载持仓分析工作台失败');
    }
  }

  async function openRequestDetail(requestId, notificationId) {
    wb.pendingNotificationId = notificationId || null;
    try {
      var data = await adminReq('GET', '/api/admin/holdings-review/requests/' + encodeURIComponent(requestId));
      wb.activeDetail = data;
      if (wb.pendingNotificationId) {
        var nid = wb.pendingNotificationId;
        wb.pendingNotificationId = null;
        adminReq('POST', '/api/notifications/' + encodeURIComponent(nid) + '/read').catch(function () {});
      }
      renderWorkbench();
    } catch (e) {
      showToast(e.message || '打开申请详情失败');
    }
  }

  async function claimAndOpen(requestId) {
    try {
      await adminReq('POST', '/api/admin/holdings-review/requests/' + encodeURIComponent(requestId) + '/claim');
      showToast('已领取受理');
      await loadWorkbench();
      await openRequestDetail(requestId);
    } catch (e) {
      showToast(e.message || '领取失败');
    }
  }

  async function saveDefaultHandler() {
    var sel = document.getElementById('hr-default-handler-select');
    if (!sel || !wb.defaultConfig) return;
    try {
      wb.defaultConfig = await adminReq('PUT', '/api/admin/holdings-review/config/default-handler', {
        username: sel.value,
        expectedVersion: wb.defaultConfig.configVersion,
      });
      showToast('默认处理人配置已更新');
      await loadWorkbench();
    } catch (e) {
      showToast(e.message || '保存默认处理人失败');
    }
  }

  function openReassignModal(requestId) {
    var handlers = (wb.defaultConfig && wb.defaultConfig.eligibleHandlers) || [];
    var opts = '<option value="">退回待分派队列</option>' + handlers.map(function (h) {
      return '<option value="' + esc(h.username) + '">' + esc(h.username) + (h.nickname ? (' (' + esc(h.nickname) + ')') : '') + '</option>';
    }).join('');
    var body = '<div class="hr-field"><label for="hr-reassign-target">改派目标处理人</label><select id="hr-reassign-target">' + opts + '</select></div>'
      + '<div class="hr-field"><label for="hr-reassign-reason">改派说明（选填）</label><input type="text" id="hr-reassign-reason" placeholder="例如：原处理人休假"></div>';
    var actions = '<button type="button" class="btn btn-primary btn-sm" id="hr-reassign-confirm">确认改派</button>'
      + '<button type="button" class="btn btn-outline btn-sm" data-act="closeAdminModal">取消</button>';
    openAdminModal('改派持仓分析 #' + requestId, body, actions);
    var btn = document.getElementById('hr-reassign-confirm');
    if (btn) {
      btn.addEventListener('click', async function () {
        var target = (document.getElementById('hr-reassign-target') || {}).value || '';
        var reason = (document.getElementById('hr-reassign-reason') || {}).value || '';
        try {
          await adminReq('POST', '/api/admin/holdings-review/requests/' + encodeURIComponent(requestId) + '/reassign', {
            targetUsername: target,
            reason: reason,
          });
          closeAdminModal();
          showToast('改派成功');
          wb.activeDetail = null;
          await loadWorkbench();
        } catch (e) {
          showToast(e.message || '改派失败');
        }
      });
    }
  }

  function readDraftForm() {
    var req = wb.activeDetail && wb.activeDetail.request;
    var holdings = (req && req.snapshot_payload && req.snapshot_payload.holdings) || [];
    var stockAnalyses = holdings.map(function (h) {
      var el = document.querySelector('textarea[data-hr-stock="' + h.secKey + '"]');
      return {
        secKey: h.secKey,
        code: h.code,
        name: h.name,
        commentary: el ? el.value : '',
      };
    });
    return {
      overallJudgement: (document.getElementById('hr-draft-overall') || {}).value || '',
      riskHighlights: (document.getElementById('hr-draft-risks') || {}).value || '',
      reviewConditions: (document.getElementById('hr-draft-conditions') || {}).value || '',
      stockAnalyses: stockAnalyses,
    };
  }

  async function saveDraftAction() {
    var req = wb.activeDetail && wb.activeDetail.request;
    if (!req) return;
    try {
      var res = await adminReq('PUT', '/api/admin/holdings-review/requests/' + encodeURIComponent(req.id) + '/draft', {
        expectedRevision: req.draft_revision,
        draft: readDraftForm(),
      });
      showToast('草稿已保存（修订号 #' + res.draftRevision + '）');
      await openRequestDetail(req.id);
    } catch (e) {
      showToast(e.message || '保存草稿失败');
    }
  }

  async function requestInfoAction() {
    var req = wb.activeDetail && wb.activeDetail.request;
    if (!req) return;
    var body = '<div class="hr-field"><label for="hr-modal-prompt">需要会员补充说明的内容</label>'
      + '<textarea id="hr-modal-prompt" rows="3" placeholder="请输入需要会员补充说明的问题…"></textarea></div>';
    var actions = '<button type="button" class="btn btn-primary btn-sm" id="hr-modal-confirm">发送通知</button>'
      + '<button type="button" class="btn btn-outline btn-sm" data-act="closeAdminModal">取消</button>';
    openAdminModal('要求会员补充说明 #' + req.id, body, actions);
    var btn = document.getElementById('hr-modal-confirm');
    if (btn) {
      btn.addEventListener('click', async function () {
        var promptText = ((document.getElementById('hr-modal-prompt') || {}).value || '').trim();
        if (!promptText) { showToast('请输入需要补充说明的内容'); return; }
        try {
          await adminReq('POST', '/api/admin/holdings-review/requests/' + encodeURIComponent(req.id) + '/request-info', {
            prompt: promptText,
          });
          closeAdminModal();
          showToast('已通知会员补充说明');
          await openRequestDetail(req.id);
        } catch (e) {
          showToast(e.message || '操作失败');
        }
      });
    }
  }

  async function declineAction() {
    var req = wb.activeDetail && wb.activeDetail.request;
    if (!req) return;
    var body = '<div class="hr-field"><label for="hr-modal-decline">无法受理的原因（确认后将返还原权益期额度）</label>'
      + '<textarea id="hr-modal-decline" rows="3" placeholder="请说明无法受理的原因…"></textarea></div>';
    var actions = '<button type="button" class="btn btn-danger btn-sm" id="hr-modal-decline-ok">确认关闭并退回额度</button>'
      + '<button type="button" class="btn btn-outline btn-sm" data-act="closeAdminModal">取消</button>';
    openAdminModal('无法受理持仓分析 #' + req.id, body, actions);
    var btn = document.getElementById('hr-modal-decline-ok');
    if (btn) {
      btn.addEventListener('click', async function () {
        var reason = ((document.getElementById('hr-modal-decline') || {}).value || '').trim();
        if (!reason) { showToast('请填写无法受理的原因'); return; }
        try {
          await adminReq('POST', '/api/admin/holdings-review/requests/' + encodeURIComponent(req.id) + '/decline', {
            reason: reason,
          });
          closeAdminModal();
          showToast('已关闭并返还原期额度');
          wb.activeDetail = null;
          await loadWorkbench();
        } catch (e) {
          showToast(e.message || '关闭失败');
        }
      });
    }
  }

  async function publishAction(revisionKind, confirmFinancialChanges) {
    var req = wb.activeDetail && wb.activeDetail.request;
    if (!req) return;
    try {
      await adminReq('POST', '/api/admin/holdings-review/requests/' + encodeURIComponent(req.id) + '/publish', {
        revisionKind: revisionKind,
        expectedRevision: req.draft_revision,
        content: readDraftForm(),
        confirmFinancialChanges: !!confirmFinancialChanges,
        confirmUpdateBaselines: revisionKind === 'reassessment',
      });
      showToast('持仓分析报告已发布并通知会员');
      await loadWorkbench();
      await openRequestDetail(req.id);
    } catch (e) {
      if (e.data && e.data.code === 'FINANCIAL_BASELINES_CHANGED') {
        var names = (e.data.changedItems || []).map(function (i) { return i.code + ' ' + i.name; }).join('、');
        var body = '<p class="hr-modal-text">草稿锁定后以下标的披露了新财报或更正：<strong>' + esc(names) + '</strong>。是否已复核并按最新财报确认发布？</p>';
        var actions = '<button type="button" class="btn btn-primary btn-sm" id="hr-modal-pub-ok">确认按最新财报发布</button>'
          + '<button type="button" class="btn btn-outline btn-sm" data-act="closeAdminModal">取消</button>';
        openAdminModal('财报基线已更新', body, actions);
        var btn = document.getElementById('hr-modal-pub-ok');
        if (btn) {
          btn.addEventListener('click', async function () {
            closeAdminModal();
            await publishAction(revisionKind, true);
          });
        }
        return;
      }
      showToast(e.message || '发布失败');
    }
  }

  function renderDetailPanel() {
    var d = wb.activeDetail;
    var req = d.request;
    var snap = req.snapshot_payload || {};
    var draft = req.draft_payload || {};
    var fin = d.financialCheck;
    var finMap = new Map();
    if (fin && Array.isArray(fin.items)) fin.items.forEach(function (i) { finMap.set(i.secKey, i); });
    var stockDraftMap = new Map();
    (draft.stockAnalyses || []).forEach(function (s) { stockDraftMap.set(s.secKey, s.commentary || ''); });

    var memberDisplay = esc(req.member_label) + (req.username && req.username !== req.member_label ? (' (' + esc(req.username) + ')') : '');
    var html = '<div class="hr-card"><div class="hr-card-title">'
      + '<span>处理持仓分析 #' + esc(req.id) + '（' + memberDisplay + ' · ' + esc(req.coverage_year) + '年度）</span>'
      + '<button type="button" class="btn btn-outline btn-sm" data-hr-wb="back">返回列表</button></div>';

    if (req.paused_by_revocation) {
      html += '<div class="hr-banner hr-banner-warn">' + esc(req.paused_reason || '已暂停处理') + '</div>';
    }
    if (fin && fin.hasAlert) {
      html += '<div class="hr-banner hr-banner-warn"><strong>财报变更提醒：</strong>' + esc(fin.bannerText) + '</div>';
    }

    var acctListText = (Array.isArray(snap.selectedAccounts) && snap.selectedAccounts.length)
      ? snap.selectedAccounts.join('、')
      : (String(snap.selectedAccountsCount || 0) + ' 个账户');
    var assetSummary = snap.totalNetAssetCny != null
      ? (' · 组合净资产：<strong>' + esc(fmtMoney(snap.totalNetAssetCny)) + '</strong>（证券 ' + esc(fmtMoney(snap.totalSecuritiesMvCny)) + ' · 现金 ' + esc(fmtMoney(snap.totalCashCny)) + '）')
      : '';
    html += '<div class="hr-banner hr-banner-info">'
      + '状态：<strong>' + esc(STATUS_LABELS[req.status] || req.status) + '</strong> · '
      + '纳入账户：' + esc(acctListText) + (snap.excludedAccountsCount > 0 ? ('（排除 ' + esc(snap.excludedAccountsCount) + ' 个）') : '')
      + assetSummary + ' · '
      + '前1 / 前3 / 前5 大重仓占比：' + esc(fmtPct(snap.concentration && snap.concentration.top1)) + ' / '
      + esc(fmtPct(snap.concentration && snap.concentration.top3)) + ' / ' + esc(fmtPct(snap.concentration && snap.concentration.top5)) + ' · '
      + '现金占比：' + esc(fmtPct(snap.cashRatio)) + ' · 草稿修订号：#' + esc(req.draft_revision)
      + '</div>';

    if (req.member_note) {
      html += '<div class="hr-field"><label>会员整体说明</label><div class="hr-report-block">' + esc(req.member_note) + '</div></div>';
    }
    if (req.supplement_note) {
      html += '<div class="hr-field"><label>会员文字补充（' + esc(fmtTime(req.supplement_updated_at)) + '）</label><div class="hr-report-block">' + esc(req.supplement_note) + '</div></div>';
    }

    var isLegacyV1Snapshot = !(Number(snap.schemaVersion) >= 2)
      && (snap.holdings || []).length > 0
      && (snap.holdings || []).every(function (h) { return h.price == null && h.quantity == null && h.marketValueCny == null; });
    if (isLegacyV1Snapshot) {
      html += '<div class="hr-banner hr-banner-warn"><strong>旧版匿名快照提示：</strong>该单据提交于实名真实持仓明细上线前，历史快照未采集现价、数量与市值；新提交的持仓分析单据将自动展示真实账户、现价、数量与市值。</div>';
    }

    var disabled = req.paused_by_revocation || req.status === 'withdrawn' || req.status === 'declined';

    // 真实持仓表（#202 展示真实账户/现价/数量/市值/占比；#204 改用直白「计价正常」文案；#207 移除冗余备注列与下方逐股卡片，直接在每行最右侧填写分析说明）
    html += '<div class="hr-table-scroll hr-table-scroll-mb"><table class="hr-table"><thead><tr>'
      + '<th>代码</th><th>名称</th><th>分类</th><th>账户</th><th>现价</th><th>数量</th><th>市值（元）</th><th>'
      + esc(snap.ratioBaseLabel || '占比') + '</th><th>计价 / 财报核对</th><th>分析说明</th>'
      + '</tr></thead><tbody>';
    (snap.holdings || []).forEach(function (h) {
      var fi = finMap.get(h.secKey);
      var priceState = h.valuationStatus === 'ok'
        ? '<span title="' + esc(pricingTip(h)) + '">计价正常</span>'
        : '<span class="hr-badge hr-badge-warn">' + esc(h.missingReason || '缺价或缺汇率') + '</span>';
      html += '<tr><td>' + esc(h.code) + '</td><td>' + esc(h.name) + '</td><td>' + esc(assetTypeLabel(h.assetType)) + '</td>'
        + '<td>' + esc(accountsLabel(h)) + '</td>'
        + '<td>' + esc(fmtPrice(h.price, h.currency)) + '</td>'
        + '<td>' + esc(fmtQty(h.quantity)) + '</td>'
        + '<td>' + esc(fmtMoney(h.marketValueCny)) + '</td>'
        + '<td>' + esc(fmtPct(h.ratio)) + '</td>'
        + '<td>' + priceState + (fi ? (' · ' + esc(fi.label)) : '') + '</td>'
        + '<td class="hr-stock-analysis-cell"><textarea class="hr-stock-analysis-input" rows="2" data-hr-stock="' + esc(h.secKey)
        + '" placeholder="填写该标的分析说明…"' + (disabled ? ' disabled' : '') + '>' + esc(stockDraftMap.get(h.secKey) || '') + '</textarea></td></tr>';
    });
    if (snap.totalCashCny != null || snap.cashRatio != null) {
      html += '<tr><td colspan="6"><strong>现金</strong></td><td><strong>' + esc(fmtMoney(snap.totalCashCny)) + '</strong></td>'
        + '<td><strong>' + esc(fmtPct(snap.cashRatio)) + '</strong></td>'
        + '<td>' + (snap.isLeveraged ? '融资负现金' : '正常') + '</td><td class="hr-muted">—</td></tr>';
    }
    html += '</tbody></table></div>';

    // 整体报告编写区（逐股分析已并入上方持仓表每行最右侧）
    html += '<div class="hr-field"><label for="hr-draft-overall">整体判断（必填）</label>'
      + '<textarea id="hr-draft-overall"' + (disabled ? ' disabled' : '') + '>' + esc(draft.overallJudgement || '') + '</textarea></div>';
    html += '<div class="hr-field"><label for="hr-draft-risks">风险暴露与提示</label>'
      + '<textarea id="hr-draft-risks"' + (disabled ? ' disabled' : '') + '>' + esc(draft.riskHighlights || '') + '</textarea></div>';
    html += '<div class="hr-field"><label for="hr-draft-conditions">复核条件</label>'
      + '<textarea id="hr-draft-conditions"' + (disabled ? ' disabled' : '') + '>' + esc(draft.reviewConditions || '') + '</textarea></div>';

    html += '<div class="hr-actions">'
      + '<button type="button" class="btn btn-outline btn-sm" data-hr-wb="save-draft"' + (disabled ? ' disabled' : '') + '>保存草稿</button>';
    if (req.status !== 'published') {
      html += '<button type="button" class="btn btn-primary btn-sm" data-hr-wb="publish-initial"' + (disabled ? ' disabled' : '') + '>发布初版报告</button>'
        + '<button type="button" class="btn btn-outline btn-sm" data-hr-wb="request-info"' + (disabled ? ' disabled' : '') + '>要求会员补说明</button>'
        + '<button type="button" class="btn btn-outline btn-sm" data-hr-wb="decline"' + (disabled ? ' disabled' : '') + '>无法受理并退回额度</button>';
    } else {
      html += '<button type="button" class="btn btn-primary btn-sm" data-hr-wb="publish-errata"' + (disabled ? ' disabled' : '') + '>发布文字勘误（继承原财报基线）</button>'
        + '<button type="button" class="btn btn-primary btn-sm" data-hr-wb="publish-reassess"' + (disabled ? ' disabled' : '') + '>按最新财报重评（更新财报基线）</button>';
    }
    html += '</div></div>';
    return html;
  }

  function renderWorkbench() {
    var root = document.getElementById('view-holdings-review');
    if (!root) return;
    if (wb.activeDetail) {
      root.innerHTML = renderDetailPanel();
      return;
    }
    var data = wb.listData || { items: [], pendingCounts: {} };
    var cfg = wb.defaultConfig;
    var html = '';

    if (data.defaultHandlerWarning) {
      html += '<div class="hr-banner hr-banner-warn">' + esc(data.defaultHandlerWarning) + '</div>';
    }

    var defaultHandlerInline = '';
    if (data.canAssign && cfg) {
      var opts = '<option value="">按系统默认接单人</option>' + (cfg.eligibleHandlers || []).map(function (h) {
        var sel = cfg.handler && cfg.handler.username === h.username && cfg.mode === 'configured' ? ' selected' : '';
        return '<option value="' + esc(h.username) + '"' + sel + '>' + esc(h.username) + (h.nickname ? (' (' + esc(h.nickname) + ')') : '') + '</option>';
      }).join('');
      defaultHandlerInline = '<span class="hr-default-handler-inline">'
        + '<span class="hr-muted">默认接单：</span>'
        + '<select id="hr-default-handler-select" class="hr-select-inline">' + opts + '</select>'
        + '<button type="button" class="btn btn-outline btn-sm" data-hr-wb="save-default">保存</button>'
        + '<span class="hr-muted">（当前：' + esc(cfg.handler ? cfg.handler.username : '待分派队列') + '）</span>'
        + '</span>';
    }

    var pc = data.pendingCounts || {};
    html += '<div class="hr-card"><div class="hr-toolbar">'
      + '<button type="button" class="btn btn-sm ' + (wb.scope === 'mine' ? 'btn-primary' : 'btn-outline') + '" data-hr-wb="scope" data-val="mine">我的待办 (' + esc(pc.mine_pending || 0) + ')</button>'
      + '<button type="button" class="btn btn-sm ' + (wb.scope === 'unassigned' ? 'btn-primary' : 'btn-outline') + '" data-hr-wb="scope" data-val="unassigned">待领队列 (' + esc(pc.unassigned_pending || 0) + ')</button>'
      + (data.canAssign ? ('<button type="button" class="btn btn-sm ' + (wb.scope === 'all' ? 'btn-primary' : 'btn-outline') + '" data-hr-wb="scope" data-val="all">全部单据</button>') : '')
      + '<select id="hr-wb-status" class="hr-select-auto">'
      + '<option value="open"' + (wb.status === 'open' ? ' selected' : '') + '>未结申请</option>'
      + '<option value="published"' + (wb.status === 'published' ? ' selected' : '') + '>已发布</option>'
      + '<option value="all"' + (wb.status === 'all' ? ' selected' : '') + '>全部状态</option>'
      + '</select>'
      + '<button type="button" class="btn btn-outline btn-sm" data-hr-wb="refresh">刷新</button>'
      + defaultHandlerInline
      + '</div>';

    var items = data.items || [];
    if (!items.length) {
      html += '<div class="hr-muted">当前筛选下暂无持仓分析申请。</div>';
    } else {
      html += '<div class="hr-table-scroll"><table class="hr-table"><thead><tr>'
        + '<th>编号</th><th>会员</th><th>年度</th><th>状态</th><th>当前处理人</th><th>账户数</th><th>提交时间</th><th>操作</th>'
        + '</tr></thead><tbody>';
      items.forEach(function (r) {
        var canOpen = data.canHandle && r.assigned_handler_username && adminProfile && r.assigned_handler_username === adminProfile.username;
        var canClaim = data.canHandle && r.status === 'submitted' && !r.paused_by_revocation
          && (!r.assigned_handler_username || (adminProfile && r.assigned_handler_username === adminProfile.username));
        html += '<tr>'
          + '<td>#' + esc(r.id) + '</td>'
          + '<td>' + esc(r.member_label) + '</td>'
          + '<td>' + esc(r.coverage_year) + '</td>'
          + '<td><span class="hr-badge hr-badge-' + esc(r.status) + '">' + esc(STATUS_LABELS[r.status] || r.status) + '</span>'
          + (r.paused_by_revocation ? ' <span class="hr-badge hr-badge-warn">暂停</span>' : '') + '</td>'
          + '<td>' + esc(r.assigned_handler_username || '待分派') + '</td>'
          + '<td>' + esc(r.selected_accounts_count) + '</td>'
          + '<td>' + esc(fmtTime(r.created_at)) + '</td>'
          + '<td>'
          + (canOpen ? ('<button type="button" class="btn btn-primary btn-sm" data-hr-wb="open" data-id="' + esc(r.id) + '">打开处理</button> ') : '')
          + (canClaim && !canOpen ? ('<button type="button" class="btn btn-outline btn-sm" data-hr-wb="claim" data-id="' + esc(r.id) + '">领取受理</button> ') : '')
          + (data.canAssign ? ('<button type="button" class="btn btn-outline btn-sm" data-hr-wb="reassign" data-id="' + esc(r.id) + '">改派</button>') : '')
          + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    html += '</div>';
    root.innerHTML = html;
  }

  function bindWorkbenchEvents() {
    var root = document.getElementById('view-holdings-review');
    if (!root || root.__hrWbBound) return;
    root.__hrWbBound = true;
    root.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-hr-wb]');
      if (!btn) return;
      var act = btn.getAttribute('data-hr-wb');
      var id = btn.getAttribute('data-id');
      if (act === 'refresh') loadWorkbench();
      else if (act === 'scope') { wb.scope = btn.getAttribute('data-val'); loadWorkbench(); }
      else if (act === 'save-default') saveDefaultHandler();
      else if (act === 'open' && id) openRequestDetail(id);
      else if (act === 'claim' && id) claimAndOpen(id);
      else if (act === 'reassign' && id) openReassignModal(id);
      else if (act === 'back') { wb.activeDetail = null; loadWorkbench(); }
      else if (act === 'save-draft') saveDraftAction();
      else if (act === 'request-info') requestInfoAction();
      else if (act === 'decline') declineAction();
      else if (act === 'publish-initial') publishAction('initial', false);
      else if (act === 'publish-errata') publishAction('errata', false);
      else if (act === 'publish-reassess') publishAction('reassessment', false);
    });
    root.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'hr-wb-status') {
        wb.status = e.target.value;
        loadWorkbench();
      }
    });
  }

  window.adminHoldingsReviewPreparePendingFilter = function (scope) {
    wb.activeDetail = null;
    wb.status = 'open';
    wb.scope = scope === 'unassigned' ? 'unassigned' : 'mine';
  };

  window.renderAdminHoldingsReview = function () {
    bindWorkbenchEvents();
    var params = new URLSearchParams(window.location.search);
    var reqId = params.get('request');
    var nid = params.get('notification');
    if (reqId && /^\d+$/.test(reqId) && !wb.activeDetail) {
      loadWorkbench().then(function () { openRequestDetail(reqId, nid); });
    } else {
      loadWorkbench();
    }
  };
})();

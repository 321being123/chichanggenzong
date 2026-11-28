// 证券分析全景与关联文章 Presenter（2026-11-26）
// 职责：管理 /api/security-hub/:code/context、自选股/转债切换、套利详情关联文章、页内全文/评论提交、场景化写作草稿。
// 边界：本文件 role=presenter（allowDom=false, allowNetwork=false），绝不操作 DOM，所有取数走 window.siteApi，界面更新走 window.securityHub* View 入口。
(function () {
  'use strict';

  var state = {
    code: '',
    seq: 0,
    context: null,
    watchBusy: false,
    arbSeq: 0,
    arbCaseId: null,
    arbDetail: null,
    arbArticles: [],
    arbCanWrite: false,
    inlineSeq: 0,
    inlineHostId: '',
    inlineArticleId: null,
    inlineArticle: null,
    inlineComments: [],
    commentBusy: false,
  };

  function newReqId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'h-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  async function loadSecurityHubContext(code) {
    var target = String(code || '').trim().toUpperCase();
    state.code = target;
    state.context = null;
    state.inlineArticleId = null;
    state.inlineArticle = null;
    state.inlineComments = [];
    var seq = ++state.seq;
    if (!target) {
      if (typeof window.securityHubResetView === 'function') window.securityHubResetView();
      return null;
    }
    try {
      var res = await window.siteApi.get('/api/security-hub/' + encodeURIComponent(target) + '/context', { cache: 'no-store' });
      if (seq !== state.seq) return null;
      if (!res.ok || !res.payload) return null;
      state.context = res.payload;
      if (typeof window.securityHubRenderContext === 'function') window.securityHubRenderContext(res.payload);
      return res.payload;
    } catch (_) {
      return null;
    }
  }

  async function toggleWatchlistCurrent() {
    if (state.watchBusy) return;
    if (typeof username === 'undefined' || !username) {
      if (typeof showToast === 'function') showToast('请先登录后操作自选');
      return;
    }
    var ctx = state.context;
    var code = (ctx && ctx.security && ctx.security.canonical_code) || state.code;
    if (!code) return;
    var currentlyWatched = !!(ctx && ctx.userContext && ctx.userContext.watchlisted);
    state.watchBusy = true;
    if (typeof window.securityHubSetWatchBusy === 'function') window.securityHubSetWatchBusy(true);
    try {
      var res = currentlyWatched
        ? await window.siteApi.del('/api/stock-analysis/watchlist/' + encodeURIComponent(code))
        : await window.siteApi.post('/api/stock-analysis/watchlist', { ts_code: code });
      if (!res.ok && res.status !== 202) {
        throw new Error((res.payload && res.payload.error) || (currentlyWatched ? '移出自选失败' : '加入自选失败'));
      }
      if (ctx && ctx.userContext) ctx.userContext.watchlisted = !currentlyWatched;
      if (typeof window.securityHubPaintToolbar === 'function') window.securityHubPaintToolbar(ctx);
      if (typeof window.securityAnalysisLoadList === 'function') window.securityAnalysisLoadList(true);
      if (typeof showToast === 'function') showToast(currentlyWatched ? '已移出自选' : '已加入自选');
    } catch (e) {
      if (typeof showToast === 'function') showToast(e.message || '自选操作失败');
    } finally {
      state.watchBusy = false;
      if (typeof window.securityHubSetWatchBusy === 'function') window.securityHubSetWatchBusy(false);
    }
  }

  async function loadArbitrageArticles(caseId, arbDetail) {
    var seq = ++state.arbSeq;
    state.arbCaseId = caseId;
    state.arbDetail = arbDetail || null;
    state.arbArticles = [];
    try {
      var tasks = [
        window.siteApi.get('/api/knowledge/articles?case_id=' + encodeURIComponent(caseId), { cache: 'no-store' }),
      ];
      if (typeof username !== 'undefined' && username) {
        tasks.push(window.siteApi.get('/api/knowledge/can-write', { cache: 'no-store' }));
      }
      var results = await Promise.all(tasks);
      if (seq !== state.arbSeq) return;
      var listRes = results[0];
      var writeRes = results[1];
      state.arbArticles = listRes && listRes.ok && Array.isArray(listRes.payload) ? listRes.payload : [];
      state.arbCanWrite = !!(writeRes && writeRes.ok && writeRes.payload && writeRes.payload.canWrite);
      if (typeof window.securityHubRenderArbArticles === 'function') {
        window.securityHubRenderArbArticles(caseId, state.arbDetail, state.arbArticles, state.arbCanWrite);
      }
    } catch (_) { /* 静默降级 */ }
  }

  async function openInlineArticle(articleId, hostId) {
    var id = parseInt(articleId, 10);
    if (!id) return;
    if (state.inlineArticleId === id && state.inlineHostId === hostId) {
      state.inlineArticleId = null;
      state.inlineArticle = null;
      state.inlineComments = [];
      if (typeof window.securityHubCloseInlineArticle === 'function') window.securityHubCloseInlineArticle(hostId);
      return;
    }
    var seq = ++state.inlineSeq;
    state.inlineHostId = hostId;
    state.inlineArticleId = id;
    if (typeof window.securityHubShowInlineLoading === 'function') window.securityHubShowInlineLoading(hostId);
    try {
      var pair = await Promise.all([
        window.siteApi.get('/api/knowledge/articles/' + id, { cache: 'no-store' }),
        window.siteApi.get('/api/knowledge/articles/' + id + '/comments', { cache: 'no-store' }),
      ]);
      if (seq !== state.inlineSeq) return;
      if (!pair[0].ok || !pair[0].payload) throw new Error('文章加载失败或已撤回');
      state.inlineArticle = pair[0].payload;
      state.inlineComments = pair[1].ok && Array.isArray(pair[1].payload) ? pair[1].payload : [];
      window.siteApi.post('/api/knowledge/articles/' + id + '/view', {});
      if (typeof window.securityHubRenderInlineArticle === 'function') {
        window.securityHubRenderInlineArticle(hostId, state.inlineArticle, state.inlineComments);
      }
    } catch (e) {
      if (seq !== state.inlineSeq) return;
      if (typeof showToast === 'function') showToast(e.message || '文章加载失败');
      if (typeof window.securityHubCloseInlineArticle === 'function') window.securityHubCloseInlineArticle(hostId);
    }
  }

  async function submitInlineComment(articleId, parentId, content, hostId) {
    if (state.commentBusy) return false;
    if (typeof username === 'undefined' || !username) {
      if (typeof showToast === 'function') showToast('请先登录后发表评论');
      return false;
    }
    var text = String(content || '').trim();
    if (!text) {
      if (typeof showToast === 'function') showToast('请输入评论内容');
      return false;
    }
    state.commentBusy = true;
    try {
      var res = await window.siteApi.post('/api/knowledge/articles/' + encodeURIComponent(articleId) + '/comments', {
        content: text,
        parent_id: parentId ? Number(parentId) : null,
        client_request_id: newReqId(),
      });
      if (!res.ok) {
        throw new Error((res.payload && res.payload.error) || '发表评论失败');
      }
      if (typeof showToast === 'function') showToast('评论已发表');
      var cRes = await window.siteApi.get('/api/knowledge/articles/' + encodeURIComponent(articleId) + '/comments', { cache: 'no-store' });
      state.inlineComments = cRes.ok && Array.isArray(cRes.payload) ? cRes.payload : state.inlineComments;
      if (typeof window.securityHubRenderInlineArticle === 'function' && state.inlineArticle) {
        window.securityHubRenderInlineArticle(hostId, state.inlineArticle, state.inlineComments);
      }
      return true;
    } catch (e) {
      if (typeof showToast === 'function') showToast(e.message || '发表评论失败');
      return false;
    } finally {
      state.commentBusy = false;
    }
  }

  function buildSnapshotMarkdown(source) {
    var today = new Date().toISOString().slice(0, 10);
    if (source === 'arbitrage' && state.arbDetail) {
      var d = state.arbDetail;
      var lines = [
        '> **套利分析数据快照**（记录日：' + today + '）',
        '> - 标的：' + (d.name || '') + '（' + (d.canonical_code || '') + '）',
        '> - 现价：' + (d.currentPrice != null ? d.currentPrice : '—') + ' · 预期现金收益：' + (d.cashExpectedReturn != null ? Number(d.cashExpectedReturn).toFixed(2) + '%' : '—'),
      ];
      if (d.ref_code) lines.push('> - 合并方/参考股：' + (d.ref_name || '') + '（' + d.ref_code + '） · 换股比例：' + (d.swap_ratio || '—'));
      return lines.join('\n') + '\n\n';
    }
    var ctx = state.context;
    if (!ctx || !ctx.security) return '';
    var sec = ctx.security;
    var lines2 = [
      '> **证券分析客观快照**（记录日：' + today + '）',
      '> - 标的：' + (sec.name || '') + '（' + (sec.canonical_code || '') + '）',
    ];
    var curSec = (ctx.companySecurities || []).find(function (s) { return s.is_current; });
    if (curSec && curSec.latest_close != null) {
      lines2.push('> - 最新收盘价：' + curSec.latest_close + '（' + (curSec.latest_trade_date || '—') + '）');
    }
    if (ctx.relatedBonds && ctx.relatedBonds.length) {
      var b0 = ctx.relatedBonds[0];
      lines2.push('> - 关联转债：' + b0.bond_name + '（' + b0.bond_code + '），现价 ' + (b0.price != null ? b0.price : '—')
        + '，溢价率 ' + (b0.conversion_premium_pct != null ? (Number(b0.conversion_premium_pct) * 100).toFixed(2) + '%' : '—'));
    }
    return lines2.join('\n') + '\n\n';
  }

  function openContextualWrite(source) {
    var links = [];
    var returnTarget = null;
    if (source === 'arbitrage' && state.arbCaseId && state.arbDetail) {
      links.push({
        entity_type: 'arbitrage_case',
        case_id: String(state.arbCaseId),
        code: state.arbDetail.canonical_code || '',
        name: state.arbDetail.name || ('套利#' + state.arbCaseId),
        strategy_type: state.arbDetail.strategy_type || '',
      });
      returnTarget = { type: 'arbitrage', caseId: state.arbCaseId, label: '返回套利详情' };
    } else if (state.context && state.context.security && state.context.security.canonical_code) {
      links.push({
        entity_type: 'instrument',
        code: state.context.security.canonical_code,
        name: state.context.security.name || state.context.security.canonical_code,
        asset_class: state.context.security.asset_class || 'stock',
      });
      returnTarget = { type: 'security', code: state.context.security.canonical_code, label: '返回证券分析' };
    }
    window.__ksContextualDraft = {
      entityLinks: links,
      snapshotMarkdown: buildSnapshotMarkdown(source),
      returnTarget: returnTarget,
    };
    if (typeof switchMain === 'function') {
      Promise.resolve(switchMain('knowledge')).then(function () {
        if (typeof loadKnowledge === 'function') return loadKnowledge();
      }).then(function () {
        if (typeof ksOpenEditor === 'function') ksOpenEditor(null);
      });
    }
  }

  function resetAccount() {
    state.seq++;
    state.arbSeq++;
    state.inlineSeq++;
    state.context = null;
    state.arbArticles = [];
    state.inlineArticleId = null;
    state.inlineArticle = null;
    state.inlineComments = [];
    if (typeof window.securityHubResetView === 'function') window.securityHubResetView();
  }

  window.securityHubPresenter = {
    state: state,
    loadSecurityHubContext: loadSecurityHubContext,
    toggleWatchlistCurrent: toggleWatchlistCurrent,
    loadArbitrageArticles: loadArbitrageArticles,
    openInlineArticle: openInlineArticle,
    submitInlineComment: submitInlineComment,
    openContextualWrite: openContextualWrite,
    resetAccount: resetAccount,
  };
  window.securityHubToggleWatchlist = toggleWatchlistCurrent;
  window.securityHubWriteArticle = function (source) { return openContextualWrite(source || 'security'); };
})();

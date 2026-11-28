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
    inlineOpen: false,
    commentBusy: false,
    articleLimit: 20,
    articleOffset: 0,
    rulesBusy: false,
    rules: null,
  };

  function newReqId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'h-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function accountKey() {
    return (typeof username !== 'undefined' && username) ? String(username) : '';
  }

  // 上海业务记录日（Asia/Shanghai），禁止用 UTC 截日冒充上海日期
  function shanghaiDate(now) {
    var d = now || new Date();
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(d);
    } catch (_) {
      return String(d.getFullYear()) + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
  }

  // ---------- 待确认评论记录（与投资笔记同语义：5xx/超时保留原编号，4xx 清理） ----------
  function pendingKey(articleId, parentId) {
    var owner = accountKey();
    if (!owner) return '';
    return 'site_pending_comment:' + owner + ':' + String(articleId) + ':' + (parentId || '');
  }

  function readPending(articleId, parentId) {
    var key = pendingKey(articleId, parentId);
    if (!key) return null;
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  function savePending(articleId, parentId, record) {
    var key = pendingKey(articleId, parentId);
    if (!key) return false;
    try {
      window.localStorage.setItem(key, JSON.stringify(record));
      return true;
    } catch (_) { return false; }
  }

  function clearPending(articleId, parentId) {
    var key = pendingKey(articleId, parentId);
    if (!key) return;
    try { window.localStorage.removeItem(key); } catch (_) { /* ignore */ }
  }

  function sameMentions(left, right) {
    var norm = function (list) {
      return (list || []).map(function (m) {
        return String(m.subjectId || '') + '|' + String(m.start) + '|' + String(m.end) + '|' + String(m.text || '');
      });
    };
    var a = norm(left); var b = norm(right);
    return a.length === b.length && a.every(function (v, i) { return v === b[i]; });
  }

  async function loadSecurityHubContext(code, options) {
    var target = String(code || '').trim().toUpperCase();
    var opts = options || {};
    if (!opts.keepArticles) {
      state.articleLimit = 20;
      state.articleOffset = 0;
    }
    state.code = target;
    state.context = null;
    state.inlineArticleId = null;
    state.inlineArticle = null;
    state.inlineComments = [];
    state.inlineOpen = false;
    var seq = ++state.seq;
    if (!target) {
      if (typeof window.securityHubResetView === 'function') window.securityHubResetView();
      return null;
    }
    if (typeof window.securityHubShowHubLoading === 'function') window.securityHubShowHubLoading();
    try {
      var qs = '?articleLimit=' + state.articleLimit + '&articleOffset=' + state.articleOffset;
      var res = await window.siteApi.get('/api/security-hub/' + encodeURIComponent(target) + '/context' + qs, { cache: 'no-store' });
      if (seq !== state.seq) return null;
      if (!res.ok || !res.payload) throw new Error((res.payload && res.payload.error) || '全景信息加载失败');
      state.context = res.payload;
      state.articleOffset = (res.payload.relatedArticles || []).length;
      if (typeof window.securityHubRenderContext === 'function') window.securityHubRenderContext(res.payload);
      return res.payload;
    } catch (e) {
      if (seq !== state.seq) return null;
      if (typeof window.securityHubShowHubError === 'function') {
        window.securityHubShowHubError(e.message || '全景信息加载失败');
      }
      return null;
    }
  }

  function retrySecurityHub() {
    if (!state.code) return null;
    return loadSecurityHubContext(state.code, { keepArticles: true });
  }

  async function loadMoreArticles() {
    if (!state.context || !state.code) return null;
    var seq = state.seq;
    try {
      var res = await window.siteApi.get(
        '/api/security-hub/' + encodeURIComponent(state.code) + '/context?articleLimit=' + state.articleLimit + '&articleOffset=' + state.articleOffset,
        { cache: 'no-store' },
      );
      if (seq !== state.seq) return null;
      if (!res.ok || !res.payload) return null;
      var more = res.payload.relatedArticles || [];
      state.articleOffset += more.length;
      state.context.relatedArticles = (state.context.relatedArticles || []).concat(more);
      state.context.relatedArticlesTotal = res.payload.relatedArticlesTotal;
      state.context.relatedArticlesHasMore = !!res.payload.relatedArticlesHasMore;
      if (typeof window.securityHubRenderContext === 'function') window.securityHubRenderContext(state.context);
      return res.payload;
    } catch (_) { return null; }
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

  // 页内文章响应守卫：账号 + 文章 + 仍处于展开态，三者任一变化都丢弃迟到响应
  function inlineResponseStillValid(articleId, hostId, accountAtOpen, seq) {
    if (seq !== state.inlineSeq) return false;
    if (state.inlineArticleId !== articleId || state.inlineHostId !== hostId) return false;
    if (!state.inlineOpen) return false;
    if (accountKey() !== accountAtOpen) return false;
    return true;
  }

  async function openInlineArticle(articleId, hostId) {
    var id = parseInt(articleId, 10);
    if (!id) return;
    if (state.inlineArticleId === id && state.inlineHostId === hostId && state.inlineOpen) {
      state.inlineArticleId = null;
      state.inlineArticle = null;
      state.inlineComments = [];
      state.inlineOpen = false;
      state.inlineSeq++;
      if (typeof window.securityHubCloseInlineArticle === 'function') window.securityHubCloseInlineArticle(hostId);
      return;
    }
    var seq = ++state.inlineSeq;
    var accountAtOpen = accountKey();
    state.inlineAccount = accountAtOpen;
    state.inlineHostId = hostId;
    state.inlineArticleId = id;
    state.inlineArticle = null;
    state.inlineComments = [];
    state.inlineOpen = true;
    if (typeof window.securityHubShowInlineLoading === 'function') window.securityHubShowInlineLoading(hostId, id);
    try {
      var pair = await Promise.all([
        window.siteApi.get('/api/knowledge/articles/' + id, { cache: 'no-store' }),
        window.siteApi.get('/api/knowledge/articles/' + id + '/comments', { cache: 'no-store' }),
      ]);
      if (!inlineResponseStillValid(id, hostId, accountAtOpen, seq)) return;
      if (!pair[0].ok || !pair[0].payload) throw new Error('文章加载失败或已撤回');
      state.inlineArticle = pair[0].payload;
      state.inlineComments = pair[1].ok && Array.isArray(pair[1].payload) ? pair[1].payload : [];
      window.siteApi.post('/api/knowledge/articles/' + id + '/view', {});
      if (typeof window.securityHubRenderInlineArticle === 'function') {
        window.securityHubRenderInlineArticle(hostId, state.inlineArticle, state.inlineComments, readPending(id, null));
      }
    } catch (e) {
      if (!inlineResponseStillValid(id, hostId, accountAtOpen, seq)) return;
      if (typeof showToast === 'function') showToast(e.message || '文章加载失败');
      state.inlineOpen = false;
      if (typeof window.securityHubCloseInlineArticle === 'function') window.securityHubCloseInlineArticle(hostId);
    }
  }

  // View 收起阅读区时调用：立即作废在途响应，迟到结果不得重新展开
  function closeInlineArticle(hostId) {
    if (hostId && state.inlineHostId && hostId !== state.inlineHostId) return;
    state.inlineSeq++;
    state.inlineOpen = false;
    state.inlineArticleId = null;
    state.inlineArticle = null;
    state.inlineComments = [];
  }

  function mayHaveCommitted(status) {
    return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
  }

  async function refreshInlineComments(articleId, hostId) {
    var res = await window.siteApi.get('/api/knowledge/articles/' + encodeURIComponent(articleId) + '/comments', { cache: 'no-store' });
    if (!res.ok || !Array.isArray(res.payload)) return;
    if (!(state.inlineArticleId === articleId && state.inlineHostId === hostId && state.inlineOpen)) return;
    if (accountKey() !== (state.inlineAccount || '')) return;
    state.inlineComments = res.payload;
    if (typeof window.securityHubRenderInlineArticle === 'function' && state.inlineArticle) {
      window.securityHubRenderInlineArticle(hostId, state.inlineArticle, state.inlineComments, null);
    }
  }

  async function submitInlineComment(articleId, parentId, content, hostId, boxKey) {
    if (state.commentBusy) return false;
    if (typeof username === 'undefined' || !username) {
      if (typeof showToast === 'function') showToast('请先登录后发表评论');
      return false;
    }
    var rawText = String(content || '');
    var text = rawText.replace(/^\s+/, '').replace(/\s+$/, '');
    if (!text) {
      if (typeof showToast === 'function') showToast('请输入评论内容');
      return false;
    }
    var mentions = (boxKey && typeof window.ksReadMentions === 'function')
      ? window.ksReadMentions(boxKey, text) : [];
    var pid = parentId ? Number(parentId) : null;
    var pending = readPending(articleId, pid);
    var requestId;
    if (pending) {
      if (pending.content !== text || !sameMentions(pending.mentions, mentions)) {
        if (typeof showToast === 'function') {
          showToast('上一条评论结果还没确认：请先原样重试，或点「放弃这条」后再发新的（不会重复发布）');
        }
        return false;
      }
      requestId = pending.id;
    } else {
      requestId = newReqId();
    }
    var accountAtSend = accountKey();
    var expandedAtSend = state.inlineOpen && state.inlineArticleId === articleId;
    savePending(articleId, pid, { id: requestId, content: text, mentions: mentions, articleId: String(articleId), parentId: pid, owner: accountAtSend });
    state.commentBusy = true;
    try {
      var body = { content: text, parent_id: pid, client_request_id: requestId };
      if (mentions.length) body.mentions = mentions;
      var res = await window.siteApi.post('/api/knowledge/articles/' + encodeURIComponent(articleId) + '/comments', body);
      var payload = res.payload || {};
      var processed = payload.code === 'request_already_processed';
      if (!res.ok && !processed) {
        if (mayHaveCommitted(res.status)) {
          if (typeof showToast === 'function') showToast('网络或服务器繁忙，评论可能已提交；请稍后原样重试（不会重复发布）');
          return false;
        }
        clearPending(articleId, pid);
        throw new Error(payload.error || '发表评论失败');
      }
      clearPending(articleId, pid);
      if (typeof showToast === 'function') showToast(processed ? '评论已提交' : '评论已发表');
      if (expandedAtSend && accountKey() === accountAtSend) {
        state.inlineAccount = accountAtSend;
        await refreshInlineComments(articleId, hostId);
      }
      return true;
    } catch (e) {
      if (typeof showToast === 'function') showToast(e.message || '发表评论失败');
      return false;
    } finally {
      state.commentBusy = false;
    }
  }

  function discardPendingComment(articleId, parentId, hostId, boxKey) {
    clearPending(articleId, parentId ? Number(parentId) : null);
    if (typeof window.securityHubClearDraftForm === 'function') {
      window.securityHubClearDraftForm(hostId, articleId, parentId, boxKey);
    }
    if (typeof showToast === 'function') showToast('已放弃未确认的评论');
  }

  // 原样重试：沿用记录里的正文与 @，不重新读取输入框（避免草稿被改后换编号重复发表）
  async function retryPendingComment(articleId, parentId, hostId) {
    var pid = parentId ? Number(parentId) : null;
    var pending = readPending(articleId, pid);
    if (!pending) return false;
    if (typeof username === 'undefined' || !username) return false;
    if (accountKey() !== pending.owner) {
      if (typeof showToast === 'function') showToast('账号已切换，无法重试上一条未确认的评论');
      return false;
    }
    state.commentBusy = true;
    try {
      var body = { content: pending.content, parent_id: pid, client_request_id: pending.id };
      if (pending.mentions && pending.mentions.length) body.mentions = pending.mentions;
      var res = await window.siteApi.post('/api/knowledge/articles/' + encodeURIComponent(articleId) + '/comments', body);
      var payload = res.payload || {};
      var processed = payload.code === 'request_already_processed';
      if (!res.ok && !processed) {
        if (mayHaveCommitted(res.status)) {
          if (typeof showToast === 'function') showToast('仍无法确认结果，请稍后再试（不会重复发布）');
          return false;
        }
        clearPending(articleId, pid);
        if (typeof showToast === 'function') showToast(payload.error || '评论已被拒绝，已清除待确认记录');
        return false;
      }
      clearPending(articleId, pid);
      if (typeof showToast === 'function') showToast(processed ? '评论此前已提交' : '评论已发表');
      if (state.inlineOpen && state.inlineArticleId === articleId && state.inlineHostId === hostId) {
        await refreshInlineComments(articleId, hostId);
      }
      return true;
    } catch (e) {
      if (typeof showToast === 'function') showToast('网络异常，评论可能已提交，请稍后再试（不会重复发布）');
      return false;
    } finally {
      state.commentBusy = false;
    }
  }

  // 选股规则体检：按需调用主线既有实时筛选接口，不在全景接口内触发全市场计算
  async function checkSelectionRules(code, market, asOfDate) {
    if (state.rulesBusy) return null;
    if (typeof username === 'undefined' || !username) {
      if (typeof showToast === 'function') showToast('请先登录后查看规则体检');
      return null;
    }
    state.rulesBusy = true;
    state.rules = { loading: true, code: code, market: market, asOfDate: asOfDate };
    if (typeof window.securityHubRenderRules === 'function') window.securityHubRenderRules(state.rules);
    try {
      var url = '/api/stock-selection/screen/stocks/' + encodeURIComponent(code)
        + '?market=' + encodeURIComponent(market) + '&asOfDate=' + encodeURIComponent(asOfDate);
      var res = await window.siteApi.get(url, { cache: 'no-store' });
      state.rules = res.ok && res.payload
        ? { loading: false, code: code, market: market, asOfDate: asOfDate, detail: res.payload }
        : { loading: false, code: code, market: market, asOfDate: asOfDate, error: (res.payload && res.payload.error) || '规则体检加载失败' };
    } catch (e) {
      state.rules = { loading: false, code: code, market: market, asOfDate: asOfDate, error: e.message || '规则体检加载失败' };
    } finally {
      state.rulesBusy = false;
      if (typeof window.securityHubRenderRules === 'function') window.securityHubRenderRules(state.rules);
    }
    return state.rules;
  }

  function buildSnapshotMarkdown(source) {
    var recordDate = shanghaiDate();
    if (source === 'arbitrage' && state.arbDetail) {
      var d = state.arbDetail;
      var lines = [
        '> **套利分析数据快照**',
        '> - 业务记录日（Asia/Shanghai）：' + recordDate,
        '> - 标的：' + (d.name || '') + '（' + (d.canonical_code || '') + '） · 币种：' + (d.currency_code || d.currency || 'CNY'),
        '> - 现价：' + (d.currentPrice != null ? d.currentPrice : '—') + '（行情数据日：' + (d.quoteAsOf || d.dataAsOf || '—') + '，来源：缓存报价）'
          + ' · 预期现金收益：' + (d.cashExpectedReturn != null ? Number(d.cashExpectedReturn).toFixed(2) + '%' : '—'),
      ];
      if (d.ref_code) lines.push('> - 合并方/参考股：' + (d.ref_name || '') + '（' + d.ref_code + '） · 换股比例：' + (d.swap_ratio || '—'));
      return lines.join('\n') + '\n\n';
    }
    var ctx = state.context;
    if (!ctx || !ctx.security) return '';
    var sec = ctx.security;
    var lines2 = [
      '> **证券分析客观快照**',
      '> - 业务记录日（Asia/Shanghai）：' + recordDate,
      '> - 标的：' + (sec.name || '') + '（' + (sec.canonical_code || '') + '） · 币种：' + (sec.currency_code || 'CNY'),
    ];
    var curSec = (ctx.companySecurities || []).find(function (s) { return s.is_current; });
    if (curSec && curSec.latest_close != null) {
      lines2.push('> - 最新收盘价：' + curSec.latest_close + '（行情数据日：' + (curSec.latest_trade_date || '—') + '，来源：日线收盘）');
    }
    if (ctx.relatedBonds && ctx.relatedBonds.length) {
      var b0 = ctx.relatedBonds[0];
      lines2.push('> - 关联转债：' + b0.bond_name + '（' + b0.bond_code + '），现价 ' + (b0.price != null ? b0.price : '—')
        + '（行情数据日：' + (b0.trade_date || '—') + '，币种：CNY）'
        + '，转股溢价率 ' + (b0.conversion_premium_pct != null ? Number(b0.conversion_premium_pct).toFixed(2) + '%' : '—')
        + '（百分数直显，不再乘 100）');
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
    state.inlineOpen = false;
    state.rules = null;
    if (typeof window.securityHubResetView === 'function') window.securityHubResetView();
  }

  window.securityHubPresenter = {
    state: state,
    loadSecurityHubContext: loadSecurityHubContext,
    retrySecurityHub: retrySecurityHub,
    loadMoreArticles: loadMoreArticles,
    toggleWatchlistCurrent: toggleWatchlistCurrent,
    loadArbitrageArticles: loadArbitrageArticles,
    openInlineArticle: openInlineArticle,
    closeInlineArticle: closeInlineArticle,
    submitInlineComment: submitInlineComment,
    discardPendingComment: discardPendingComment,
    retryPendingComment: retryPendingComment,
    getPending: readPending,
    checkSelectionRules: checkSelectionRules,
    openContextualWrite: openContextualWrite,
    resetAccount: resetAccount,
  };
  window.securityHubToggleWatchlist = toggleWatchlistCurrent;
  window.securityHubWriteArticle = function (source) { return openContextualWrite(source || 'security'); };
})();

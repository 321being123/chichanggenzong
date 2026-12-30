// 证券分析全景与关联文章 View（2026-11-26）
// 职责：渲染同公司谱系切换条、转债联动卡、套利事件卡、选股体检、本人持仓条、关联研究文章及页内楼中楼评论区。
// 边界：本文件 role=view（allowDom=true, allowNetwork=false），不直接发请求，所有动作经 window.securityHubPresenter 转调。
(function () {
  'use strict';

  var CALL_STATUS_LABELS = {
    announced: '已公告强赎',
    met_pending: '已满足待公告',
    near: '临近强赎',
    tracking: '计数中',
    waived: '不强赎锁定',
    inactive: '未进入转股期',
    completed: '已强赎退市',
  };
  var REV_STATUS_LABELS = {
    approved: '已通过下修',
    meeting_pending: '待股东会审议',
    proposed: '已提议下修',
    met_pending: '已满足下修',
    near: '临近下修',
    tracking: '计数中',
    waived: '不下修锁定',
    floor_blocked: '净资产底线受限',
  };

  function esc(v) {
    if (typeof escapeHtml === 'function') return escapeHtml(String(v == null ? '' : v));
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function byId(id) { return document.getElementById(id); }
  function fmtNum(v, d) {
    if (v == null || !isFinite(Number(v))) return '—';
    return Number(v).toFixed(d == null ? 2 : d);
  }
  // 已落库就是百分数的字段（如 conversion_premium_pct，40.82 表示 40.82%）：直接拼接 %，严禁再乘 100
  function fmtPctPoints(v) {
    if (v == null || !isFinite(Number(v))) return '—';
    return Number(v).toFixed(2) + '%';
  }
  // 小数比值字段（如 maturity_yield_pre_tax）：乘 100 后展示
  function fmtRatioPct(v) {
    if (v == null || !isFinite(Number(v))) return '—';
    return (Number(v) * 100).toFixed(2) + '%';
  }
  function fmtSignedPct(v) {
    if (v == null || !isFinite(Number(v))) return '—';
    var n = Number(v);
    return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
  }

  function securityHubPaintToolbar(ctx) {
    var watchBtn = byId('security-watchlist-toggle');
    var writeBtn = byId('security-write-article-btn');
    var hasSec = !!(ctx && ctx.found && ctx.security && ctx.security.canonical_code);
    var uc = ctx && ctx.userContext;
    if (watchBtn) {
      watchBtn.hidden = !(hasSec && uc && uc.loggedIn);
      if (!watchBtn.hidden) {
        watchBtn.textContent = uc.watchlisted ? '★ 已自选' : '☆ 加入自选';
        watchBtn.classList.toggle('is-active', !!uc.watchlisted);
      }
    }
    if (writeBtn) {
      writeBtn.hidden = !(hasSec && uc && uc.canWriteArticle);
    }
  }

  function securityHubSetWatchBusy(busy) {
    var watchBtn = byId('security-watchlist-toggle');
    if (watchBtn) watchBtn.disabled = !!busy;
  }

  function securityHubShowHubLoading() {
    var bar = byId('security-hub-bar');
    if (!bar) return;
    bar.hidden = false;
    bar.innerHTML = '<div class="hub-bar-row hub-hub-state">正在读取同公司谱系与关联研究…</div>';
  }

  function securityHubShowHubError(message) {
    var bar = byId('security-hub-bar');
    if (!bar) return;
    bar.hidden = false;
    bar.innerHTML = '<div class="hub-bar-row hub-hub-state is-error">'
      + '<span>' + esc(message || '全景信息加载失败') + '</span>'
      + '<button type="button" class="btn btn-outline btn-sm" data-act="securityHubRetry">重试</button>'
      + '</div>';
  }

  function renderSpectrumBar(ctx) {
    var bar = byId('security-hub-bar');
    if (!bar) return;
    if (!ctx || !ctx.found) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    var parts = [];
    var secs = ctx.companySecurities || [];
    if (secs.length > 1) {
      var pills = secs.map(function (s) {
        var tag = s.asset_class === 'convertible_bond' ? '转债' : (s.market === 'HK' ? 'H股' : 'A股');
        var statusTxt = s.delisted ? ' · 已退市' : '';
        var cls = 'hub-pill' + (s.is_current ? ' is-current' : '') + (s.asset_class === 'convertible_bond' ? ' is-bond' : '');
        if (s.delisted) cls += ' is-delisted';
        return '<button type="button" class="' + cls + '" data-act="openSecurityAnalysis" data-arg1="' + esc(s.canonical_code) + '">'
          + '<span class="hub-pill-tag">' + tag + '</span>'
          + '<strong>' + esc(s.name || s.canonical_code) + '</strong>'
          + '<small>' + esc(s.canonical_code) + statusTxt + '</small>'
          + '</button>';
      }).join('');
      parts.push('<div class="hub-bar-row"><span class="hub-bar-label">同公司谱系</span><div class="hub-pills">' + pills + '</div></div>');
    }

    // A/H 溢价：只在同日收盘与同日汇率都成立时给数值；否则明确标「不可比」，不静默拼接不同日期价格
    var hasCn = secs.some(function (s) { return s.asset_class === 'stock' && s.market === 'CN'; });
    var hasHk = secs.some(function (s) { return s.asset_class === 'stock' && s.market === 'HK'; });
    if (hasCn && hasHk) {
      var ahTxt;
      if (ctx.comparable && ctx.ahPremiumPct != null) {
        ahTxt = '<span class="hub-ah-badge" title="A 收盘 ' + esc(ctx.aPriceDate || '—') + ' / H 收盘 ' + esc(ctx.hPriceDate || '—')
          + ' / 汇率 ' + esc(ctx.fxDate || '—') + '（' + esc(ctx.fxSource || '—') + '）">A/H 溢价 '
          + fmtSignedPct(ctx.ahPremiumPct) + '</span>';
      } else {
        ahTxt = '<span class="hub-ah-badge is-muted" title="' + esc(ctx.comparableReason || 'A/H 数据错期或缺价') + '">A/H 不可比</span>';
      }
      parts.push('<div class="hub-bar-row"><span class="hub-bar-label">A/H 溢价</span><div class="hub-pills">' + ahTxt + '</div></div>');
    }

    var badges = [];
    (ctx.relatedArbitrageCases || []).forEach(function (c) {
      var ret = c.ref_expected_return_pct != null ? (' · 参考空间 ' + fmtSignedPct(c.ref_expected_return_pct)) : '';
      badges.push('<button type="button" class="hub-event-pill is-arb" data-act="securityHubJumpArbitrage" data-arg1="' + esc(c.case_id) + '" data-arg2="' + esc(c.strategy_type) + '">'
        + '⚡ ' + esc(c.strategy_label) + '（' + esc(c.role_label) + '）' + ret + ' →</button>');
    });
    (ctx.stockSelectionStatus || []).forEach(function (s) {
      var periodLabel = s.period_type === 'week' ? '周正式' : (s.period_type === 'day' ? '日动态' : s.period_type);
      if (s.selected) {
        badges.push('<span class="hub-event-pill is-selected">✓ ' + esc(s.strategy_label) + ' · ' + esc(periodLabel)
          + ' 第' + s.slot_no + '席（' + esc(s.as_of_date || s.period_key || '') + '）</span>');
      } else {
        var asOf = s.as_of_date || '';
        var canCheck = typeof username !== 'undefined' && !!username;
        badges.push('<span class="hub-event-pill is-muted">' + esc(s.strategy_label) + ' · ' + esc(periodLabel)
          + '：未入选最新组合' + (asOf ? '（' + esc(asOf) + '）' : '') + '</span>'
          + (canCheck && asOf
            ? '<button type="button" class="hub-event-pill is-link" data-act="securityHubCheckSelectionRules" data-arg1="'
              + esc((ctx.security && ctx.security.canonical_code) || '') + '" data-arg2="' + esc((ctx.security && ctx.security.market) || '')
              + '" data-arg3="' + esc(asOf) + '">查看选股规则体检</button>'
            : ''));
      }
    });
    // 线上反馈 #127：证券分析页的「跨模块信号」不再展示（功能关闭）。
    // 保留上方数据装配与跳转处理，仅停止渲染该行，避免改动后端上下文接口与既有跳转契约。
    void badges;

    // 线上反馈 #142：证券分析页顶部「本人持仓」模块已关闭（顶部快速下拉已包含持仓与自选）。
    // 保留后端上下文 userContext.positions 与既有接口契约，仅在 View 层停止渲染该条。

    var hasVisibleContent = parts.length > 0;
    if (!hasVisibleContent) {
      bar.hidden = true;
      bar.innerHTML = '<div id="security-hub-rules" class="hub-rules" hidden></div>';
      return;
    }

    parts.push('<div id="security-hub-rules" class="hub-rules" hidden></div>');

    bar.hidden = false;
    bar.innerHTML = parts.join('');
  }

  function renderSelectionRules(state) {
    var el = byId('security-hub-rules');
    if (!el || !state) return;
    el.hidden = false;
    if (state.loading) {
      el.innerHTML = '<div class="hub-rules-card">正在按需计算 ' + esc(state.code) + ' 在 ' + esc(state.asOfDate) + ' 的选股规则体检…</div>';
      return;
    }
    if (state.error) {
      el.innerHTML = '<div class="hub-rules-card is-error">' + esc(state.error) + '</div>';
      return;
    }
    var d = state.detail || {};
    var c = d.candidate || {};
    var lines = [];
    lines.push('股票：' + esc(c.code || state.code) + ' ' + esc(c.name || ''));
    if (c.valuationStatus) lines.push('估值状态：' + esc(c.valuationStatus) + (c.valuationPassReason ? '（' + esc(c.valuationPassReason) + '）' : ''));
    if (c.rankReady !== null && c.rankReady !== undefined) lines.push('排名就绪：' + (c.rankReady ? '是' : '否'));
    if (Array.isArray(c.rankBlockReasons) && c.rankBlockReasons.length) lines.push('排名阻断：' + esc(c.rankBlockReasons.join('、')));
    if (c.pbPositiveExtremaRatio != null) lines.push('PB 正极值比：' + fmtNum(c.pbPositiveExtremaRatio, 3));
    if (c.currentPb != null) lines.push('当前 PB：' + fmtNum(c.currentPb, 3));
    if (c.pbCoverage && c.pbCoverage.coveredDays != null) {
      lines.push('PB 覆盖：' + c.pbCoverage.coveredDays + ' / ' + (c.pbCoverage.expectedDays != null ? c.pbCoverage.expectedDays : '—') + ' 天');
    }
    el.innerHTML = '<div class="hub-rules-card"><div class="hub-rules-head"><strong>选股规则体检</strong>'
      + '<button type="button" class="hub-inline-link" data-act="securityHubCloseRules">收起</button></div>'
      + lines.map(function (t) { return '<div>' + t + '</div>'; }).join('')
      + '<small>按需实时计算，与选股中心同一套规则；不写入组合。</small></div>';
  }

  function renderArbitrageCards(containerId, cases, isBond) {
    var el = byId(containerId);
    if (!el) return;
    if (!cases || !cases.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    var title = isBond ? '正股进行中套利事件提醒' : '关联套利机会';
    var html = '<section class="stock-analysis-section hub-arb-section"><h3>' + title + '</h3><div class="hub-arb-list">';
    cases.forEach(function (c) {
      html += '<div class="hub-arb-card">'
        + '<div class="hub-arb-card-main">'
        + '<span class="hub-arb-tag">' + esc(c.strategy_label) + '</span>'
        + '<span class="hub-arb-role">' + esc(c.role_label) + '</span>'
        + '<strong>' + esc(c.target_name || c.target_code) + '（' + esc(c.target_code) + '）</strong>'
        + (c.ref_code ? '<small>合并方：' + esc(c.ref_name || c.ref_code) + '（' + esc(c.ref_code) + '）</small>' : '')
        + '</div>'
        + '<div class="hub-arb-card-meta">'
        + (c.ref_expected_return_pct != null ? '<span class="hub-arb-return">参考空间 ' + fmtSignedPct(c.ref_expected_return_pct) + '</span>' : '')
        + (c.target_price_as_of ? '<small>参考价时点 ' + esc(String(c.target_price_as_of).slice(0, 16))
          + (c.target_price_source ? ' · ' + esc(c.target_price_source === 'quote_cache' ? '缓存报价' : '日线收盘') : '') + '</small>' : '')
        + '<button type="button" class="btn btn-outline btn-sm" data-act="securityHubJumpArbitrage" data-arg1="' + esc(c.case_id) + '" data-arg2="' + esc(c.strategy_type) + '">查看套利详情 →</button>'
        + '</div></div>';
    });
    html += '</div></section>';
    el.innerHTML = html;
  }

  function renderRelatedBondsSection(bonds) {
    var el = byId('stock-hub-bonds');
    if (!el) return;
    if (!bonds || !bonds.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    var rowsHtml = bonds.map(function (b) {
      var decidedPendingDates = b.call_status === 'announced'
        && b.official_status === 'exercise'
        && !b.last_trade_date
        && !b.last_conversion_date;
      var callTxt = decidedPendingDates
        ? '已决定强赎（待实施公告披露）'
        : (CALL_STATUS_LABELS[b.call_status] || '—');
      if (b.call_matched_days != null && b.call_required_days) callTxt += '（' + b.call_matched_days + '/' + b.call_required_days + '）';
      else if (b.no_call_until) callTxt += '（至 ' + b.no_call_until + '）';
      var revTxt = REV_STATUS_LABELS[b.revision_status] || '—';
      if (b.revision_matched_days != null && b.revision_required_days) revTxt += '（' + b.revision_matched_days + '/' + b.revision_required_days + '）';
      var nameTxt = esc(b.bond_name) + (b.delisted ? ' <small class="hub-delisted">已退市</small>' : '');
      return '<tr>'
        + '<td><button type="button" class="hub-inline-link" data-act="openSecurityAnalysis" data-arg1="' + esc(b.bond_code) + '">' + nameTxt + ' <small>' + esc(b.bond_code) + '</small></button></td>'
        + '<td>' + fmtNum(b.price, 2) + '</td>'
        // conversion_premium_pct 已是百分数：直显，不得再乘 100
        + '<td>' + fmtPctPoints(b.conversion_premium_pct) + '</td>'
        + '<td>' + fmtNum(b.double_low, 2) + '</td>'
        + '<td>' + (b.remain_size == null || !Number.isFinite(Number(b.remain_size)) ? '—' : fmtNum(b.remain_size, 2) + '亿') + '</td>'
        + '<td>' + esc(b.safety || '未评级') + '</td>'
        + '<td>' + esc(callTxt) + '</td>'
        + '<td>' + esc(revTxt) + '</td>'
        + '</tr>';
    }).join('');
    el.innerHTML = '<section class="stock-analysis-section"><h3>公司关联可转债全景</h3>'
      + '<div class="biz-table-scroll"><table class="biz-table"><thead><tr>'
      + '<th>转债</th><th>现价</th><th>转股溢价率</th><th>双低</th><th>剩余规模</th><th>安全性</th><th>强赎状态</th><th>下修状态</th>'
      + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div></section>';
    if (window.BusinessTable) window.BusinessTable.attach(el, { sticky: false });
  }

  function renderArticlesList(hostId, articles, canWrite, writeSource, titleText, total, hasMore) {
    var el = byId(hostId);
    if (!el) return;
    var list = articles || [];
    var count = total == null ? list.length : Number(total);
    var head = '<div class="hub-articles-head"><h3>' + esc(titleText || '研究分析文章与讨论') + '（' + count + '）</h3>'
      + (canWrite ? '<button type="button" class="btn btn-primary btn-sm" data-act="securityHubWriteArticle" data-arg1="' + esc(writeSource) + '">＋ 写分析文章</button>' : '')
      + '</div>';
    if (!list.length) {
      el.innerHTML = head + '<div class="hub-articles-empty">暂无关联研究文章。' + (canWrite ? '点击右上角“＋ 写分析文章”记录当前研究观点并开启讨论。' : '') + '</div>';
      return;
    }
    var cards = list.map(function (a) {
      var date = String(a.published_at || a.updated_at || '').slice(0, 10);
      var rel = a.relation_label ? '<span class="hub-art-rel">' + esc(a.relation_label) + '</span>' : '';
      var titleStr = a.title || '无标题';
      return '<div class="hub-art-card" data-hub-article-id="' + Number(a.id) + '" role="link" tabindex="0" aria-label="阅读文章：' + esc(titleStr) + '">'
        + '<div class="hub-art-card-head">'
        + rel
        + '<button type="button" class="hub-art-title-btn" data-act="securityHubOpenInKnowledge" data-arg1="' + Number(a.id) + '">' + esc(titleStr) + '</button>'
        + '</div>'
        + (a.summary ? '<p class="hub-art-sum">' + esc(a.summary) + '</p>' : '')
        + '<div class="hub-art-meta"><span>' + esc(a.author_nickname || a.author_username || '匿名') + '</span>'
        + '<span>' + esc(date) + '</span>'
        + '<span>评论 ' + Number(a.comment_count || 0) + '</span>'
        + '<button type="button" class="hub-inline-link" data-act="securityHubOpenInKnowledge" data-arg1="' + Number(a.id) + '">在投资笔记打开 →</button>'
        + '</div>'
        + '<div class="hub-inline-reader" id="' + esc(hostId) + '-reader-' + Number(a.id) + '" hidden></div>'
        + '</div>';
    }).join('');
    var more = hasMore
      ? '<div class="hub-articles-more"><button type="button" class="btn btn-outline btn-sm" data-act="securityHubLoadMoreArticles">查看更多（还有 ' + (count - list.length) + ' 篇）</button></div>'
      : '';
    el.innerHTML = head + '<div class="hub-art-list">' + cards + '</div>' + more;
    if (!el.__hubCardNavBound) {
      el.__hubCardNavBound = true;
      el.addEventListener('click', function (e) {
        var card = e.target && e.target.closest ? e.target.closest('.hub-art-card[data-hub-article-id]') : null;
        if (!card || !el.contains(card)) return;
        if (e.target.closest('.hub-inline-reader') || e.target.closest('button, a, input, textarea, select, label')) return;
        var sel = typeof window.getSelection === 'function' ? String(window.getSelection() || '').trim() : '';
        if (sel) return;
        var aid = Number(card.getAttribute('data-hub-article-id'));
        if (aid > 0) securityHubOpenInKnowledge(aid);
      });
      el.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        var card = e.target && e.target.closest ? e.target.closest('.hub-art-card[data-hub-article-id]') : null;
        if (!card || e.target !== card) return;
        e.preventDefault();
        var aid = Number(card.getAttribute('data-hub-article-id'));
        if (aid > 0) securityHubOpenInKnowledge(aid);
      });
    }
  }

  function mentionBoxHtml(boxKey) {
    return '<div class="hub-mention-chips" id="hub-chips-' + esc(boxKey) + '" hidden></div>'
      + '<div class="hub-mention-panel" id="hub-mentions-' + esc(boxKey) + '" role="listbox" hidden></div>';
  }

  function initMentionBox(boxKey, textarea) {
    if (!textarea || typeof window.ksInitMentionBox !== 'function') return;
    var panel = byId('hub-mentions-' + boxKey);
    var chips = byId('hub-chips-' + boxKey);
    if (panel && chips) window.ksInitMentionBox(boxKey, textarea, panel, chips);
  }

  function pendingBanner(articleId, parentId, hostId, boxKey) {
    var pending = window.securityHubPresenter && typeof window.securityHubPresenter.getPending === 'function'
      ? window.securityHubPresenter.getPending(articleId, parentId) : null;
    if (!pending) return '';
    var key = boxKey || scopedBoxKey(hostId, articleId, parentId);
    return '<div class="hub-pending-note">有一条评论结果未确认：' + esc(String(pending.content || '').slice(0, 60))
      + '<button type="button" class="hub-inline-link" data-act="securityHubRetryPending" data-arg1="' + Number(articleId)
      + '" data-arg2="' + (parentId || '') + '" data-arg3="' + esc(hostId) + '">原样重试</button>'
      + '<button type="button" class="hub-inline-link" data-act="securityHubDiscardPending" data-arg1="' + Number(articleId)
      + '" data-arg2="' + (parentId || '') + '" data-arg3="' + esc(hostId) + '" data-arg4="' + esc(key) + '">放弃这条</button></div>';
  }

  // 页内评论框作用域：必须带 hostId 与文章 id，避免 stock-hub-articles / bond-hub-articles
  // 的同名 DOM id 冲突，也避免覆盖知识库 ksMentionBoxes 的 'main' / 'reply-*'。
  function scopedBoxKey(hostId, articleId, parentId) {
    return 'hub-' + hostId + '-' + Number(articleId) + (parentId ? '-reply-' + Number(parentId) : '-main');
  }

  function renderCommentNode(c, articleId, hostId, depth) {
    var time = String(c.created_at || '').slice(0, 16).replace('T', ' ');
    var replies = (c.replies || []).map(function (r) { return renderCommentNode(r, articleId, hostId, (depth || 0) + 1); }).join('');
    var loggedIn = typeof username !== 'undefined' && !!username;
    var replyBtn = loggedIn
      ? '<button type="button" class="hub-inline-link" data-hub-reply-toggle="' + Number(c.id) + '">回复</button>'
      : '';
    var replyBoxKey = scopedBoxKey(hostId, articleId, Number(c.id));
    var replyForm = loggedIn
      ? '<div class="hub-reply-box" id="hub-reply-box-' + esc(hostId) + '-' + Number(c.id) + '" hidden>'
        + pendingBanner(articleId, Number(c.id), hostId, replyBoxKey)
        + '<textarea class="hub-comment-input" id="hub-reply-input-' + esc(hostId) + '-' + Number(c.id) + '" rows="2" placeholder="回复 ' + esc(c.nickname || '') + '..."></textarea>'
        + mentionBoxHtml(replyBoxKey)
        + '<button type="button" class="btn btn-primary btn-sm" data-hub-comment-send="' + Number(articleId)
        + '" data-hub-parent="' + Number(c.id) + '" data-hub-host="' + esc(hostId) + '" data-hub-box-key="' + esc(replyBoxKey) + '">发送回复</button>'
        + '</div>'
      : '';
    return '<div class="hub-comment-item' + (depth ? ' is-reply' : '') + '">'
      + '<div class="hub-comment-meta"><strong>' + esc(c.nickname || c.author_username || '匿名') + '</strong><span>' + esc(time) + '</span>' + replyBtn + '</div>'
      + '<div class="hub-comment-body">' + esc(c.content || '') + '</div>'
      + replyForm
      + (replies ? '<div class="hub-comment-replies">' + replies + '</div>' : '')
      + '</div>';
  }

  function securityHubShowInlineLoading(hostId, articleId) {
    var host = byId(hostId);
    if (!host) return;
    host.querySelectorAll('.hub-inline-reader').forEach(function (box) { box.hidden = true; box.innerHTML = ''; });
    var active = byId(hostId + '-reader-' + Number(articleId));
    if (active) { active.hidden = false; active.innerHTML = '<div class="hub-articles-empty">正在加载全文与评论...</div>'; }
  }

  function securityHubCloseInlineArticle(hostId) {
    var host = byId(hostId);
    if (host) {
      host.querySelectorAll('.hub-inline-reader').forEach(function (box) { box.hidden = true; box.innerHTML = ''; });
    }
  }

  function securityHubRenderInlineArticle(hostId, article, comments, pending) {
    var host = byId(hostId);
    if (!host || !article) return;
    host.querySelectorAll('.hub-inline-reader').forEach(function (box) { box.hidden = true; box.innerHTML = ''; });
    var reader = byId(hostId + '-reader-' + Number(article.id));
    if (!reader) return;
    reader.hidden = false;
    var loggedIn = typeof username !== 'undefined' && !!username;
    var commentsHtml = (comments && comments.length)
      ? comments.map(function (c) { return renderCommentNode(c, article.id, hostId, 0); }).join('')
      : '<div class="hub-articles-empty">暂无评论，来发表第一条观点吧。</div>';
    var mainBoxKey = scopedBoxKey(hostId, article.id, null);
    var formHtml = loggedIn
      ? '<div class="hub-comment-form">'
        + pendingBanner(article.id, null, hostId, mainBoxKey)
        + '<textarea class="hub-comment-input" id="hub-comment-main-' + esc(hostId) + '-' + Number(article.id) + '" rows="2" placeholder="发表你的分析观点或疑问..."></textarea>'
        + mentionBoxHtml(mainBoxKey)
        + '<button type="button" class="btn btn-primary btn-sm" data-hub-comment-send="' + Number(article.id) + '" data-hub-parent="" data-hub-host="' + esc(hostId) + '" data-hub-box-key="' + esc(mainBoxKey) + '">发表评论</button></div>'
      : '<div class="hub-articles-empty">登录后可参与评论讨论</div>';
    reader.innerHTML = '<div class="hub-reader-tools"><button type="button" class="hub-inline-link" data-hub-reader-close="1">收起全文</button></div>'
      + '<div class="hub-reader-body ks-content" id="hub-reader-md-' + esc(hostId) + '-' + Number(article.id) + '"></div>'
      + '<div class="hub-reader-comments"><h4>评论讨论</h4>' + formHtml + '<div class="hub-comment-list">' + commentsHtml + '</div></div>';
    var mdBox = byId('hub-reader-md-' + hostId + '-' + Number(article.id));
    if (mdBox) {
      if (typeof renderMarkdownSafe === 'function') renderMarkdownSafe(mdBox, article.content || '');
      else mdBox.textContent = article.content || '';
    }
    if (loggedIn) {
      initMentionBox(mainBoxKey, byId('hub-comment-main-' + hostId + '-' + Number(article.id)));
      (comments || []).forEach(function walk(c) {
        initMentionBox(scopedBoxKey(hostId, article.id, Number(c.id)), byId('hub-reply-input-' + hostId + '-' + Number(c.id)));
        (c.replies || []).forEach(walk);
      });
    }
    if (!reader.__hubBound) {
      reader.__hubBound = true;
      reader.addEventListener('click', function (e) {
        var closeBtn = e.target.closest('[data-hub-reader-close]');
        if (closeBtn) {
          if (window.securityHubPresenter) window.securityHubPresenter.closeInlineArticle(hostId);
          return;
        }
        var toggle = e.target.closest('[data-hub-reply-toggle]');
        if (toggle) {
          var box = byId('hub-reply-box-' + hostId + '-' + toggle.getAttribute('data-hub-reply-toggle'));
          if (box) box.hidden = !box.hidden;
          return;
        }
        var send = e.target.closest('[data-hub-comment-send]');
        if (send) {
          var aid = send.getAttribute('data-hub-comment-send');
          var pid = send.getAttribute('data-hub-parent') || null;
          var hId = send.getAttribute('data-hub-host');
          var boxKey = send.getAttribute('data-hub-box-key') || scopedBoxKey(hId, aid, pid);
          var textarea = pid
            ? byId('hub-reply-input-' + hId + '-' + pid)
            : byId('hub-comment-main-' + hId + '-' + aid);
          if (textarea && window.securityHubPresenter) {
            window.securityHubPresenter.submitInlineComment(aid, pid, textarea.value, hId, boxKey).then(function (ok) {
              if (ok && textarea) textarea.value = '';
            });
          }
        }
      });
    }
  }

  // 放弃未确认记录后清空对应输入框与 @ 胶囊
  function securityHubClearDraftForm(hostId, articleId, parentId, boxKey) {
    var textarea = parentId
      ? byId('hub-reply-input-' + hostId + '-' + parentId)
      : byId('hub-comment-main-' + hostId + '-' + articleId);
    if (textarea) textarea.value = '';
    var key = boxKey || scopedBoxKey(hostId, articleId, parentId);
    var chips = byId('hub-chips-' + key);
    if (chips) { chips.hidden = true; chips.innerHTML = ''; }
    if (typeof window.ksResetMentions === 'function') window.ksResetMentions(key);
  }

  function securityHubRenderContext(ctx) {
    securityHubPaintToolbar(ctx);
    renderSpectrumBar(ctx);
    var isBond = !!(ctx && ctx.security && ctx.security.asset_class === 'convertible_bond');
    var canWrite = !!(ctx && ctx.userContext && ctx.userContext.canWriteArticle);
    var articles = (ctx && ctx.relatedArticles) || [];
    var total = ctx && ctx.relatedArticlesTotal != null ? ctx.relatedArticlesTotal : articles.length;
    var tabCount = byId('stock-analysis-articles-count');
    if (tabCount) tabCount.textContent = String(total);
    var bondTabCount = byId('bond-analysis-articles-count');
    if (bondTabCount) bondTabCount.textContent = String(total);
    if (isBond) {
      renderArbitrageCards('bond-hub-arbitrage', (ctx && ctx.relatedArbitrageCases) || [], true);
      renderArticlesList('bond-hub-articles', articles, canWrite, 'security', '关联研究文章与讨论', total, !!(ctx && ctx.relatedArticlesHasMore));
    } else {
      renderArbitrageCards('stock-hub-arbitrage', (ctx && ctx.relatedArbitrageCases) || [], false);
      renderRelatedBondsSection((ctx && ctx.relatedBonds) || []);
      renderArticlesList('stock-hub-articles', articles, canWrite, 'security', '研究分析文章与讨论', total, !!(ctx && ctx.relatedArticlesHasMore));
    }
  }

  function securityHubRenderArbArticles(caseId, arbDetail, articles, canWrite) {
    renderArticlesList('arb-detail-articles', articles, canWrite, 'arbitrage', '套利分析与讨论', articles.length, false);
  }

  function securityHubResetView() {
    ['security-hub-bar', 'stock-hub-arbitrage', 'stock-hub-bonds', 'bond-hub-arbitrage', 'security-hub-rules'].forEach(function (id) {
      var el = byId(id);
      if (el) { el.hidden = true; el.innerHTML = ''; }
    });
    ['stock-hub-articles', 'bond-hub-articles'].forEach(function (id) {
      var el = byId(id);
      if (el) el.innerHTML = '';
    });
    ['stock-analysis-articles-count', 'bond-analysis-articles-count'].forEach(function (id) {
      var el = byId(id);
      if (el) el.textContent = '0';
    });
    securityHubPaintToolbar(null);
  }

  function securityHubJumpArbitrage(caseId, strategyType) {
    var tabType = (strategyType === 'hk_privatisation' || strategyType === 'hk_rights') ? 'hk_stock' : 'a_stock';
    if (typeof arbState !== 'undefined') arbState.type = tabType;
    if (typeof switchMain === 'function') {
      Promise.resolve(switchMain('arbitrage')).then(function () {
        if (typeof openArbDetail === 'function') openArbDetail(caseId);
      });
    }
  }

  function securityHubOpenArticle(articleId, hostId) {
    if (window.securityHubPresenter) window.securityHubPresenter.openInlineArticle(articleId, hostId);
  }

  function securityHubOpenInKnowledge(articleId) {
    var returnTarget = null;
    var state = window.securityHubPresenter && window.securityHubPresenter.state
      ? window.securityHubPresenter.state
      : null;
    if (state && state.arbCaseId && !state.context) {
      returnTarget = { type: 'arbitrage', caseId: state.arbCaseId, label: '返回套利详情' };
    } else if (state && state.context && state.context.security && state.context.security.canonical_code) {
      returnTarget = { type: 'security', code: state.context.security.canonical_code, view: 'articles', label: '返回研究讨论' };
    }
    if (typeof switchMain === 'function') {
      Promise.resolve(switchMain('knowledge')).then(function () {
        if (typeof ksOpenArticle === 'function') ksOpenArticle(Number(articleId), null, { returnTarget: returnTarget });
      });
    }
  }

  function securityHubCloseRules() {
    var el = byId('security-hub-rules');
    if (!el) return;
    el.hidden = true;
    el.innerHTML = '';
  }

  window.securityHubPaintToolbar = securityHubPaintToolbar;
  window.securityHubSetWatchBusy = securityHubSetWatchBusy;
  window.securityHubShowHubLoading = securityHubShowHubLoading;
  window.securityHubShowHubError = securityHubShowHubError;
  window.securityHubRenderContext = securityHubRenderContext;
  window.securityHubRenderArbArticles = securityHubRenderArbArticles;
  window.securityHubRenderRules = renderSelectionRules;
  window.securityHubCloseRules = securityHubCloseRules;
  window.securityHubShowInlineLoading = securityHubShowInlineLoading;
  window.securityHubCloseInlineArticle = securityHubCloseInlineArticle;
  window.securityHubRenderInlineArticle = securityHubRenderInlineArticle;
  window.securityHubClearDraftForm = securityHubClearDraftForm;
  window.securityHubResetView = securityHubResetView;
  window.securityHubJumpArbitrage = securityHubJumpArbitrage;
  window.securityHubOpenArticle = securityHubOpenArticle;
  window.securityHubOpenInKnowledge = securityHubOpenInKnowledge;
  window.securityHubRetry = function () {
    if (window.securityHubPresenter) window.securityHubPresenter.retrySecurityHub();
  };
  window.securityHubCheckSelectionRules = function (code, market, asOfDate) {
    if (window.securityHubPresenter) window.securityHubPresenter.checkSelectionRules(code, market, asOfDate);
  };
  window.securityHubLoadMoreArticles = function () {
    if (window.securityHubPresenter) window.securityHubPresenter.loadMoreArticles();
  };
  window.securityHubRetryPending = function (articleId, parentId, hostId) {
    if (window.securityHubPresenter) window.securityHubPresenter.retryPendingComment(articleId, parentId, hostId);
  };
  window.securityHubDiscardPending = function (articleId, parentId, hostId, boxKey) {
    if (window.securityHubPresenter) window.securityHubPresenter.discardPendingComment(articleId, parentId, hostId, boxKey);
  };
})();

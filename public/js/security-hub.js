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
  function fmtPct(v) {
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
        var statusTxt = s.status && s.status !== 'listed' ? ' · 已退市' : '';
        var cls = 'hub-pill' + (s.is_current ? ' is-current' : '') + (s.asset_class === 'convertible_bond' ? ' is-bond' : '');
        return '<button type="button" class="' + cls + '" data-act="openSecurityAnalysis" data-arg1="' + esc(s.canonical_code) + '">'
          + '<span class="hub-pill-tag">' + tag + '</span>'
          + '<strong>' + esc(s.name || s.canonical_code) + '</strong>'
          + '<small>' + esc(s.canonical_code) + statusTxt + '</small>'
          + '</button>';
      }).join('');
      var ahTag = ctx.ahPremiumPct != null
        ? '<span class="hub-ah-badge">A/H 溢价 ' + fmtSignedPct(ctx.ahPremiumPct) + '</span>'
        : '';
      parts.push('<div class="hub-bar-row"><span class="hub-bar-label">同公司谱系</span><div class="hub-pills">' + pills + ahTag + '</div></div>');
    }

    var badges = [];
    (ctx.relatedArbitrageCases || []).forEach(function (c) {
      var ret = c.ref_expected_return_pct != null ? (' · 参考空间 ' + fmtSignedPct(c.ref_expected_return_pct)) : '';
      badges.push('<button type="button" class="hub-event-pill is-arb" data-act="securityHubJumpArbitrage" data-arg1="' + esc(c.case_id) + '" data-arg2="' + esc(c.strategy_type) + '">'
        + '⚡ ' + esc(c.strategy_label) + '（' + esc(c.role_label) + '）' + ret + ' →</button>');
    });
    (ctx.stockSelectionStatus || []).forEach(function (s) {
      if (s.selected) {
        badges.push('<span class="hub-event-pill is-selected">✓ ' + esc(s.strategy_label) + ' 第' + s.slot_no + '席（' + esc(s.period_key) + '）</span>');
      } else if (s.filter_status) {
        var reason = (s.exclusion_reasons && s.exclusion_reasons[0]) ? ('：' + s.exclusion_reasons[0]) : '';
        badges.push('<span class="hub-event-pill is-muted">' + esc(s.strategy_label) + '：' + esc(s.filter_status) + esc(reason) + '</span>');
      }
    });
    if (badges.length) {
      parts.push('<div class="hub-bar-row"><span class="hub-bar-label">跨模块信号</span><div class="hub-pills">' + badges.join('') + '</div></div>');
    }

    var uc = ctx.userContext;
    if (uc && uc.positions && uc.positions.totalQuantity > 0) {
      var pos = uc.positions;
      var posTxt = '本人持仓：' + pos.accountsCount + ' 个账户 · 共 ' + pos.totalQuantity
        + (pos.avgCost != null ? ' · 加权成本 ' + pos.avgCost : '')
        + (uc.latestTradeDate ? ' · 最近交易 ' + uc.latestTradeDate : '');
      parts.push('<div class="hub-bar-row hub-position-strip"><span>' + esc(posTxt) + '</span></div>');
    }

    if (!parts.length) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML = parts.join('');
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
        + (c.target_price_as_of ? '<small>参考价时点 ' + esc(String(c.target_price_as_of).slice(0, 16)) + '</small>' : '')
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
      var callTxt = CALL_STATUS_LABELS[b.call_status] || '—';
      if (b.call_matched_days != null && b.call_required_days) callTxt += '（' + b.call_matched_days + '/' + b.call_required_days + '）';
      else if (b.no_call_until) callTxt += '（至 ' + b.no_call_until + '）';
      var revTxt = REV_STATUS_LABELS[b.revision_status] || '—';
      if (b.revision_matched_days != null && b.revision_required_days) revTxt += '（' + b.revision_matched_days + '/' + b.revision_required_days + '）';
      return '<tr>'
        + '<td><button type="button" class="hub-inline-link" data-act="openSecurityAnalysis" data-arg1="' + esc(b.bond_code) + '">' + esc(b.bond_name) + ' <small>' + esc(b.bond_code) + '</small></button></td>'
        + '<td>' + fmtNum(b.price, 2) + '</td>'
        + '<td>' + fmtPct(b.conversion_premium_pct) + '</td>'
        + '<td>' + fmtNum(b.double_low, 2) + '</td>'
        + '<td>' + fmtNum(b.remain_size, 2) + '亿</td>'
        + '<td>' + esc(b.safety || '未评级') + '</td>'
        + '<td>' + esc(callTxt) + '</td>'
        + '<td>' + esc(revTxt) + '</td>'
        + '</tr>';
    }).join('');
    el.innerHTML = '<section class="stock-analysis-section"><h3>公司关联可转债全景</h3>'
      + '<div class="biz-table-scroll"><table class="biz-table"><thead><tr>'
      + '<th>转债</th><th>现价</th><th>转股溢价率</th><th>双低</th><th>剩余规模</th><th>安全性</th><th>强赎状态</th><th>下修状态</th>'
      + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div></section>';
  }

  function renderArticlesList(hostId, articles, canWrite, writeSource, titleText) {
    var el = byId(hostId);
    if (!el) return;
    var list = articles || [];
    var head = '<div class="hub-articles-head"><h3>' + esc(titleText || '研究分析文章与讨论') + '（' + list.length + '）</h3>'
      + (canWrite ? '<button type="button" class="btn btn-primary btn-sm" data-act="securityHubWriteArticle" data-arg1="' + esc(writeSource) + '">＋ 写分析文章</button>' : '')
      + '</div>';
    if (!list.length) {
      el.innerHTML = head + '<div class="hub-articles-empty">暂无关联研究文章。' + (canWrite ? '点击右上角“＋ 写分析文章”记录当前研究观点并开启讨论。' : '') + '</div>';
      return;
    }
    var cards = list.map(function (a) {
      var date = String(a.published_at || a.updated_at || '').slice(0, 10);
      var rel = a.relation_label ? '<span class="hub-art-rel">' + esc(a.relation_label) + '</span>' : '';
      return '<div class="hub-art-card" data-hub-article-id="' + Number(a.id) + '">'
        + '<div class="hub-art-card-head">'
        + rel
        + '<button type="button" class="hub-art-title-btn" data-act="securityHubOpenArticle" data-arg1="' + Number(a.id) + '" data-arg2="' + esc(hostId) + '">' + esc(a.title || '无标题') + '</button>'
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
    el.innerHTML = head + '<div class="hub-art-list">' + cards + '</div>';
  }

  function renderCommentNode(c, articleId, hostId, depth) {
    var time = String(c.created_at || '').slice(0, 16).replace('T', ' ');
    var replies = (c.replies || []).map(function (r) { return renderCommentNode(r, articleId, hostId, (depth || 0) + 1); }).join('');
    var replyBtn = (typeof username !== 'undefined' && username)
      ? '<button type="button" class="hub-inline-link" data-hub-reply-toggle="' + Number(c.id) + '">回复</button>'
      : '';
    return '<div class="hub-comment-item' + (depth ? ' is-reply' : '') + '">'
      + '<div class="hub-comment-meta"><strong>' + esc(c.nickname || c.author_username || '匿名') + '</strong><span>' + esc(time) + '</span>' + replyBtn + '</div>'
      + '<div class="hub-comment-body">' + esc(c.content || '') + '</div>'
      + '<div class="hub-reply-box" id="hub-reply-box-' + esc(hostId) + '-' + Number(c.id) + '" hidden>'
      + '<textarea class="hub-comment-input" rows="2" placeholder="回复 ' + esc(c.nickname || '') + '..."></textarea>'
      + '<button type="button" class="btn btn-primary btn-sm" data-hub-comment-send="' + Number(articleId) + '" data-hub-parent="' + Number(c.id) + '" data-hub-host="' + esc(hostId) + '">发送回复</button>'
      + '</div>'
      + (replies ? '<div class="hub-comment-replies">' + replies + '</div>' : '')
      + '</div>';
  }

  function securityHubShowInlineLoading(hostId) {
    var host = byId(hostId);
    if (!host) return;
    host.querySelectorAll('.hub-inline-reader').forEach(function (box) { box.hidden = true; box.innerHTML = ''; });
    var active = byId(hostId + '-reader-' + window.securityHubPresenter.state.inlineArticleId);
    if (active) { active.hidden = false; active.innerHTML = '<div class="hub-articles-empty">正在加载全文与评论...</div>'; }
  }

  function securityHubCloseInlineArticle(hostId) {
    var host = byId(hostId);
    if (!host) return;
    host.querySelectorAll('.hub-inline-reader').forEach(function (box) { box.hidden = true; box.innerHTML = ''; });
  }

  function securityHubRenderInlineArticle(hostId, article, comments) {
    var host = byId(hostId);
    if (!host || !article) return;
    host.querySelectorAll('.hub-inline-reader').forEach(function (box) { box.hidden = true; box.innerHTML = ''; });
    var reader = byId(hostId + '-reader-' + Number(article.id));
    if (!reader) return;
    reader.hidden = false;
    var commentsHtml = (comments && comments.length)
      ? comments.map(function (c) { return renderCommentNode(c, article.id, hostId, 0); }).join('')
      : '<div class="hub-articles-empty">暂无评论，来发表第一条观点吧。</div>';
    var formHtml = (typeof username !== 'undefined' && username)
      ? '<div class="hub-comment-form"><textarea class="hub-comment-input" id="hub-comment-main-' + esc(hostId) + '-' + Number(article.id) + '" rows="2" placeholder="发表你的分析观点或疑问..."></textarea>'
        + '<button type="button" class="btn btn-primary btn-sm" data-hub-comment-send="' + Number(article.id) + '" data-hub-parent="" data-hub-host="' + esc(hostId) + '">发表评论</button></div>'
      : '<div class="hub-articles-empty">登录后可参与评论讨论</div>';
    reader.innerHTML = '<div class="hub-reader-body" id="hub-reader-md-' + esc(hostId) + '-' + Number(article.id) + '"></div>'
      + '<div class="hub-reader-comments"><h4>评论讨论</h4>' + formHtml + '<div class="hub-comment-list">' + commentsHtml + '</div></div>';
    var mdBox = byId('hub-reader-md-' + hostId + '-' + Number(article.id));
    if (mdBox) {
      if (typeof renderMarkdownSafe === 'function') renderMarkdownSafe(mdBox, article.content || '');
      else mdBox.textContent = article.content || '';
    }
    if (!reader.__hubBound) {
      reader.__hubBound = true;
      reader.addEventListener('click', function (e) {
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
          var textarea = pid
            ? send.parentElement.querySelector('textarea')
            : byId('hub-comment-main-' + hId + '-' + aid);
          if (textarea && window.securityHubPresenter) {
            window.securityHubPresenter.submitInlineComment(aid, pid, textarea.value, hId).then(function (ok) {
              if (ok && textarea) textarea.value = '';
            });
          }
        }
      });
    }
  }

  function securityHubRenderContext(ctx) {
    securityHubPaintToolbar(ctx);
    renderSpectrumBar(ctx);
    var isBond = !!(ctx && ctx.security && ctx.security.asset_class === 'convertible_bond');
    var canWrite = !!(ctx && ctx.userContext && ctx.userContext.canWriteArticle);
    var articles = (ctx && ctx.relatedArticles) || [];
    var tabCount = byId('stock-analysis-articles-count');
    if (tabCount) tabCount.textContent = String(articles.length);
    if (isBond) {
      renderArbitrageCards('bond-hub-arbitrage', (ctx && ctx.relatedArbitrageCases) || [], true);
      renderArticlesList('bond-hub-articles', articles, canWrite, 'security', '关联研究文章与讨论');
    } else {
      renderArbitrageCards('stock-hub-arbitrage', (ctx && ctx.relatedArbitrageCases) || [], false);
      renderRelatedBondsSection((ctx && ctx.relatedBonds) || []);
      renderArticlesList('stock-hub-articles', articles, canWrite, 'security', '研究分析文章与讨论');
    }
  }

  function securityHubRenderArbArticles(caseId, arbDetail, articles, canWrite) {
    renderArticlesList('arb-detail-articles', articles, canWrite, 'arbitrage', '套利分析与讨论');
  }

  function securityHubResetView() {
    ['security-hub-bar', 'stock-hub-arbitrage', 'stock-hub-bonds', 'bond-hub-arbitrage'].forEach(function (id) {
      var el = byId(id);
      if (el) { el.hidden = true; el.innerHTML = ''; }
    });
    ['stock-hub-articles', 'bond-hub-articles'].forEach(function (id) {
      var el = byId(id);
      if (el) el.innerHTML = '';
    });
    securityHubPaintToolbar(null);
  }

  function securityHubJumpArbitrage(caseId, strategyType) {
    var tabType = strategyType === 'hk_privatisation' ? 'hk_privatisation'
      : strategyType === 'hk_rights' ? 'hk_rights' : 'a_stock';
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
    if (typeof switchMain === 'function') {
      Promise.resolve(switchMain('knowledge')).then(function () {
        if (typeof ksOpenArticle === 'function') ksOpenArticle(Number(articleId));
      });
    }
  }

  window.securityHubPaintToolbar = securityHubPaintToolbar;
  window.securityHubSetWatchBusy = securityHubSetWatchBusy;
  window.securityHubRenderContext = securityHubRenderContext;
  window.securityHubRenderArbArticles = securityHubRenderArbArticles;
  window.securityHubShowInlineLoading = securityHubShowInlineLoading;
  window.securityHubCloseInlineArticle = securityHubCloseInlineArticle;
  window.securityHubRenderInlineArticle = securityHubRenderInlineArticle;
  window.securityHubResetView = securityHubResetView;
  window.securityHubJumpArbitrage = securityHubJumpArbitrage;
  window.securityHubOpenArticle = securityHubOpenArticle;
  window.securityHubOpenInKnowledge = securityHubOpenInKnowledge;
})();

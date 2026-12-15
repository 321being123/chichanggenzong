// ========== 知识分享模块前端逻辑（View） ==========
// 批次4 View／Presenter 分离：取数、ksState（含 readingId 与请求状态）与写操作编排在
// presenters/knowledge-presenter.js；本文件只做 DOM/渲染/事件与 Vditor 编辑器，不发请求。
// 混合函数的取数段留在 Presenter（保留原函数名），DOM 段在本文件以新入口（window.ks*）暴露，
// 由 Presenter 调用；事件里需要取数时转调 Presenter 的全局入口。

let ksOverflowTooltip = null;
let ksOverflowTooltipReady = false;

function ksEl(id) { return document.getElementById(id); }

function ksHideOverflowTooltip() {
  if (ksOverflowTooltip) {
    ksOverflowTooltip.remove();
    ksOverflowTooltip = null;
  }
}

function ksShowOverflowTooltip(target) {
  if (!target || target.scrollWidth <= target.clientWidth + 1) return;
  const text = String(target.dataset.overflowTitle || target.textContent || '').trim();
  if (!text) return;
  ksHideOverflowTooltip();
  const tooltip = document.createElement('div');
  tooltip.className = 'ks-overflow-tooltip';
  tooltip.textContent = text;
  document.body.appendChild(tooltip);
  const targetRect = target.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const left = Math.max(8, Math.min(targetRect.left, window.innerWidth - tooltipRect.width - 8));
  let top = targetRect.bottom + 8;
  if (top + tooltipRect.height > window.innerHeight - 8) {
    top = Math.max(8, targetRect.top - tooltipRect.height - 8);
  }
  tooltip.style.left = left + 'px';
  tooltip.style.top = top + 'px';
  ksOverflowTooltip = tooltip;
}

function ksInitOverflowTooltips() {
  if (ksOverflowTooltipReady) return;
  ksOverflowTooltipReady = true;
  document.addEventListener('mouseover', function (event) {
    const target = event.target.closest('[data-overflow-title]');
    if (!target || (event.relatedTarget && target.contains(event.relatedTarget))) return;
    ksShowOverflowTooltip(target);
  });
  document.addEventListener('mouseout', function (event) {
    const target = event.target.closest('[data-overflow-title]');
    if (!target || (event.relatedTarget && target.contains(event.relatedTarget))) return;
    ksHideOverflowTooltip();
  });
  window.addEventListener('scroll', ksHideOverflowTooltip, true);
  window.addEventListener('resize', ksHideOverflowTooltip);
}

// ---------- 初始化：写权限按钮显隐（loadKnowledge 的 DOM 段，取数在 Presenter） ----------
function ksApplyAccessUI() {
  // 无写权限时隐藏写按钮
  const ksNew = ksEl('ks-new');
  const ksImportUrl = ksEl('ks-import-url');
  const ksImportFile = ksEl('ks-import-file');
  const ksCatAdd = ksEl('ks-cat-add');
  const ksCatTools = ksEl('ks-cat-tools');
  const ksFilter = ksEl('ks-filter');
  if (ksNew) { ksNew.classList.remove('js-hidden'); ksNew.style.display = ksState.canWrite ? '' : 'none'; }
  if (ksImportUrl) { ksImportUrl.classList.remove('js-hidden'); ksImportUrl.style.display = ksState.canWrite ? '' : 'none'; }
  if (ksImportFile) { ksImportFile.classList.remove('js-hidden'); ksImportFile.style.display = ksState.canWrite ? '' : 'none'; }
  if (ksCatAdd) { ksCatAdd.classList.remove('js-hidden'); ksCatAdd.style.display = ksState.canWrite ? '' : 'none'; }
  if (ksCatTools) { ksCatTools.classList.remove('js-hidden'); ksCatTools.style.display = ksState.canWrite ? '' : 'none'; }
  if (ksFilter) { ksFilter.classList.remove('js-hidden'); ksFilter.style.display = username ? '' : 'none'; }
  ksApplyMyDraftsUI();
  if (!ksState.canWrite && username) {
    const act = ksEl('ks-actions');
    if (act && !ksEl('ks-no-write-tip')) {
      const tip = document.createElement('div');
      tip.id = 'ks-no-write-tip';
      tip.className = 'ks-no-write-tip';
      tip.textContent = '你暂无写文章权限，可阅读与评论';
      act.appendChild(tip);
    }
  }
}

// 「我的草稿」切换按钮：有任一写作能力即可进入，只列本人可编辑草稿
function ksApplyMyDraftsUI() {
  const host = ksEl('ks-filter') ? ksEl('ks-filter').parentNode : null;
  if (!host) return;
  let btn = ksEl('ks-my-drafts');
  if (!ksState.canWrite) {
    if (btn) btn.style.display = 'none';
    return;
  }
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'ks-my-drafts';
    btn.type = 'button';
    btn.className = 'ks-back-btn';
    btn.addEventListener('click', function () {
      ksState.draftOnly = !ksState.draftOnly;
      ksState.currentCategory = null;
      btn.textContent = ksState.draftOnly ? '全部文章' : '我的草稿';
      ksApplyDraftKindVisibility();
      window.ksRenderTree();
      if (ksState.draftOnly && typeof ksLoadMyDrafts === 'function') {
        ksLoadMyDrafts().then(function () { window.ksRenderList(); });
      } else {
        window.ksRenderList();
      }
    });
    host.appendChild(btn);
  }
  btn.style.display = '';
  btn.textContent = ksState.draftOnly ? '全部文章' : '我的草稿';

  // 草稿视图下追加栏目筛选：联动后端 /api/knowledge/my-drafts?kind=...（BUG-16）
  var kindSelect = ksEl('ks-draft-kind');
  if (!kindSelect) {
    kindSelect = document.createElement('select');
    kindSelect.id = 'ks-draft-kind';
    kindSelect.className = 'ks-entity-filter';
    kindSelect.setAttribute('aria-label', '筛选草稿栏目');
    kindSelect.innerHTML = '<option value="">全部栏目</option>'
      + '<option value="note">投资笔记</option>'
      + '<option value="research">研究讨论</option>';
    kindSelect.addEventListener('change', function () {
      ksState.draftKind = kindSelect.value || '';
      if (ksState.draftOnly && typeof ksLoadMyDrafts === 'function') {
        ksLoadMyDrafts().then(function () { window.ksRenderList(); });
      } else {
        window.ksRenderList();
      }
    });
    host.appendChild(kindSelect);
  }
  ksApplyDraftKindVisibility();
}

function ksApplyDraftKindVisibility() {
  var kindSelect = ksEl('ks-draft-kind');
  if (!kindSelect) return;
  kindSelect.style.display = ksState.draftOnly ? '' : 'none';
  kindSelect.value = ksState.draftKind || '';
}

// ---------- 目录树 ----------
function ksRenderTree() {
  const tree = ksEl('ks-tree');
  if (!tree) return;
  let html = '<li class="ks-tree-item ks-tree-overview' + (ksState.currentCategory === null ? ' active' : '') + '" data-cat="all"><span>全部文章</span><em>总览</em></li>';
  if (ksState.categories.length) html += '<li class="ks-tree-section-label">文章分类</li>';
  html += ksRenderNodes(ksState.categories, 0);
  tree.innerHTML = html;
  tree.querySelectorAll('.ks-tree-item').forEach(li => {
    li.addEventListener('click', function (event) {
      if (event.target.closest('.ks-cat-menu-wrap')) return;
      const v = li.dataset.cat;
      ksState.currentCategory = v === 'all' ? null : parseInt(v, 10);
      ksToggleCategoryCreate(false);
      ksToggleCategoryEdit(false);
      ksRenderTree();
      ksLoadArticles();
    });
  });
  ksBindCategoryMenus(tree);
  ksBindCategoryDrag(tree);
}

function ksRenderNodes(nodes, depth) {
  let html = '';
  (nodes || []).forEach(n => {
    const active = ksState.currentCategory === n.id ? ' active' : '';
    const manageable = n.can_manage ? ' ks-tree-manageable' : '';
    const pad = 12 + depth * 16;
    const menu = n.can_manage
      ? '<div class="ks-cat-menu-wrap">' +
          '<button class="ks-cat-menu-trigger" type="button" aria-label="管理分类 ' + escapeHtml(n.name) + '">⋮</button>' +
          '<div class="ks-cat-menu">' +
            '<button type="button" data-cat-action="move">移动</button>' +
            '<button type="button" data-cat-action="rename">重命名</button>' +
            '<button type="button" data-cat-action="delete" class="danger">删除</button>' +
          '</div>' +
        '</div>'
      : '';
    html += '<li class="ks-tree-item' + active + manageable + '" data-cat="' + n.id + '" data-parent="' +
      (n.parent_id || '') + '" draggable="' + (n.can_manage ? 'true' : 'false') +
      '" data-style="padding-left:' + pad + 'px;">' +
      '<span data-overflow-title="' + escapeHtml(n.name) + '">' + escapeHtml(n.name) + '</span>' + menu + '</li>';
    if (n.children && n.children.length) html += ksRenderNodes(n.children, depth + 1);
  });
  return html;
}

// 读取搜索/筛选输入（ksLoadArticles 的 DOM 段，取数在 Presenter）
function ksReadListQuery() {
  const filter = ksEl('ks-filter');
  const search = ksEl('ks-search');
  const entity = ksEl('ks-entity-filter');
  return {
    status: filter ? filter.value : '',
    q: search ? search.value.trim() : '',
    entityCode: entity ? entity.value.trim().toUpperCase() : '',
  };
}

function ksEntityBadgesHtml(links) {
  if (!Array.isArray(links) || !links.length) return '';
  return '<div class="ks-entity-badges">' + links.map(function (l) {
    if (l.entity_type === 'arbitrage_case' && l.case_id) {
      return '<button type="button" class="ks-entity-badge is-arb" data-ks-jump="arb" data-case="' + escapeHtml(l.case_id) + '" data-strategy="' + escapeHtml(l.strategy_type || '') + '">⚡ ' + escapeHtml(l.name || l.code || ('套利#' + l.case_id)) + '</button>';
    }
    return '<button type="button" class="ks-entity-badge" data-ks-jump="sec" data-code="' + escapeHtml(l.code || '') + '">' + escapeHtml((l.name || '') + (l.code ? ' ' + l.code : '')) + '</button>';
  }).join('') + '</div>';
}

// ---------- 文章列表 ----------
// ksFindCategory（分类树纯查询）在 presenters/knowledge-presenter.js
function ksFindCategoryName(nodes, id) {
  const category = ksFindCategory(nodes, id);
  return category ? category.name : '';
}

function ksFlattenCategories(nodes, depth, result) {
  const list = result || [];
  (nodes || []).forEach(function (node) {
    list.push({ id: node.id, name: node.name, depth: depth || 0 });
    ksFlattenCategories(node.children, (depth || 0) + 1, list);
  });
  return list;
}

function ksCollectCategoryIds(node, result) {
  const ids = result || new Set();
  if (!node) return ids;
  ids.add(node.id);
  (node.children || []).forEach(function (child) { ksCollectCategoryIds(child, ids); });
  return ids;
}

// 「我的草稿」视图的数据：优先使用后端分页专用接口 /api/knowledge/my-drafts（BUG-16）
function ksListSource() {
  if (!ksState.draftOnly) return ksState.articles;
  if (Array.isArray(ksState.myDrafts) && ksState.myDrafts.length) {
    var kind = ksState.draftKind || '';
    return ksState.myDrafts.filter(function (a) {
      if (kind && (a.article_kind || 'note') !== kind) return false;
      return true;
    });
  }
  var fallbackKind = ksState.draftKind || '';
  return ksState.articles.filter(function (a) {
    if (a.status !== 'draft' || a.can_edit !== true) return false;
    if (fallbackKind && (a.article_kind || 'note') !== fallbackKind) return false;
    return true;
  });
}

function ksRenderList() {
  const box = ksEl('ks-article-list');
  if (!box) return;
  const listTitle = ksEl('ks-list-title');
  const listCount = ksEl('ks-list-count');
  const categoryName = ksState.currentCategory
    ? ksFindCategoryName(ksState.categories, ksState.currentCategory)
    : '';
  const source = ksListSource();
  if (listTitle) listTitle.textContent = ksState.draftOnly ? '我的草稿' : (categoryName || '全部文章');
  if (listCount) listCount.textContent = source.length + ' 篇';
  if (!source.length) {
    box.innerHTML = '<div class="ks-empty">'
      + (ksState.draftOnly ? '没有可编辑的草稿' : '当前范围内没有文章') + '</div>';
    return;
  }
  const canSort = ksCanSortArticles();
  let html = '';
  source.forEach(a => {
    const statusTag = a.status === 'draft'
      ? '<span class="ks-tag ks-tag-draft">草稿</span>'
      : '<span class="ks-tag ks-tag-pub">已发布</span>';
    const date = (a.published_at || a.updated_at || '').toString().slice(0, 10);
    html += '<div class="ks-card" data-id="' + a.id + '" role="button" tabindex="0">' +
      '<div class="ks-card-drag-handle" draggable="' + canSort + '"' + (canSort ? ' title="按住鼠标左键拖动排序"' : '') + '>' +
        '<div class="ks-card-labels"><span class="ks-category-label">' + escapeHtml(a.category_name || '未分类') + '</span>' + statusTag + '</div>' +
      '</div>' +
      '<div class="ks-card-head"><h3>' + escapeHtml(a.title || '无标题') + '</h3></div>' +
      ksEntityBadgesHtml(a.entity_links) +
      (a.summary ? '<p class="ks-card-sum">' + escapeHtml(a.summary) + '</p>' : '') +
      '<div class="ks-card-meta">' +
        '<span>' + (date || '日期未知') + '</span>' +
        '<span>' + (a.view_count || 0) + ' 次阅读</span>' +
      '</div>' +
      (a.can_edit ?
        '<div class="ks-card-ops">' +
          '<button class="ks-btn-mini" data-act="edit" data-id="' + a.id + '">编辑</button>' +
          (a.status === 'published'
            ? '<button class="ks-btn-mini" data-act="unpublish" data-id="' + a.id + '">撤回</button>'
            : '<button class="ks-btn-mini" data-act="publish" data-id="' + a.id + '">发布</button>') +
          '<button class="ks-btn-mini ks-danger" data-act="del" data-id="' + a.id + '">删除</button>' +
        '</div>' : '') +
      '</div>';
  });
  box.innerHTML = html;
  box.querySelectorAll('.ks-card').forEach(card => {
    card.addEventListener('click', function (e) {
      var jump = e.target.closest('[data-ks-jump]');
      if (jump) {
        e.stopPropagation();
        if (jump.dataset.ksJump === 'arb' && typeof securityHubJumpArbitrage === 'function') {
          return securityHubJumpArbitrage(jump.dataset.case, jump.dataset.strategy);
        }
        if (jump.dataset.ksJump === 'sec' && typeof openSecurityAnalysis === 'function') {
          return openSecurityAnalysis(jump.dataset.code);
        }
        return;
      }
      if (e.target.dataset.act) { e.stopPropagation(); return ksCardOp(e.target.dataset.act, parseInt(e.target.dataset.id, 10)); }
      ksOpenArticle(parseInt(card.dataset.id, 10));
    });
    card.addEventListener('keydown', function (e) {
      if (e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      ksOpenArticle(parseInt(card.dataset.id, 10));
    });
  });
  if (canSort) ksBindArticleDrag(box);
}

function ksCanSortArticles() {
  const search = ksEl('ks-search');
  const filter = ksEl('ks-filter');
  // #251：仅在选中具体分类时按手动 sort_order 排序并允许拖动重排；「全部文章」视图按最新文章倒序。
  return !!(ksState.canWrite && ksState.currentCategory && !ksState.draftOnly && ksState.articles.length &&
    (!search || !search.value.trim()) && (!filter || !filter.value) &&
    ksState.articles.every(function (article) { return article.can_edit; }));
}

// 读取当前卡片顺序（ksSaveArticleOrder 的 DOM 段，保存在 Presenter）
function ksReadArticleOrder() {
  const box = ksEl('ks-article-list');
  return Array.from(box.querySelectorAll('.ks-card')).map(function (card) { return parseInt(card.dataset.id, 10); });
}

function ksBindArticleDrag(box) {
  box.querySelectorAll('.ks-card').forEach(function (card) {
    const handle = card.querySelector('.ks-card-drag-handle');
    if (!handle) return;
    handle.addEventListener('dragstart', function (event) {
      ksState.draggedArticleId = card.dataset.id;
      ksState.articleDragOriginalOrder = Array.from(box.querySelectorAll('.ks-card')).map(function (item) { return item.dataset.id; });
      card.classList.add('ks-card-dragging');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', card.dataset.id);
    });
    card.addEventListener('dragover', function (event) {
      if (!ksState.draggedArticleId || ksState.draggedArticleId === card.dataset.id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const dragged = box.querySelector('.ks-card[data-id="' + ksState.draggedArticleId + '"]');
      if (!dragged) return;
      const rect = card.getBoundingClientRect();
      const before = event.clientX < rect.left + rect.width / 2;
      box.insertBefore(dragged, before ? card : card.nextSibling);
    });
    card.addEventListener('drop', function (event) {
      event.preventDefault();
    });
    handle.addEventListener('dragend', async function () {
      const finalOrder = Array.from(box.querySelectorAll('.ks-card')).map(function (item) { return item.dataset.id; });
      const changed = finalOrder.join(',') !== ksState.articleDragOriginalOrder.join(',');
      ksState.draggedArticleId = null;
      ksState.articleDragOriginalOrder = [];
      box.querySelectorAll('.ks-card').forEach(function (item) { item.classList.remove('ks-card-dragging', 'ks-card-drag-over'); });
      if (changed) await ksSaveArticleOrder();
    });
  });
}

// ---------- 阅读视图渲染（ksOpenArticle 的 DOM 段，取数在 Presenter） ----------
function ksSyncMetaCollapse(metaEl) {
  if (!metaEl) return;
  var existingToggle = metaEl.querySelector('[data-ks-meta-toggle]');
  if (existingToggle) existingToggle.remove();
  var badges = Array.prototype.slice.call(metaEl.querySelectorAll('.ks-entity-badge'));
  badges.forEach(function (b) { b.classList.remove('is-collapsed-item'); });
  if (metaEl.classList.contains('is-expanded')) {
    if (metaEl.dataset.ksMetaNeedsToggle === '1') {
      var collapseBtn = document.createElement('button');
      collapseBtn.type = 'button';
      collapseBtn.className = 'ks-meta-toggle';
      collapseBtn.setAttribute('data-ks-meta-toggle', '1');
      collapseBtn.setAttribute('aria-expanded', 'true');
      collapseBtn.textContent = '收起';
      metaEl.appendChild(collapseBtn);
    }
    return;
  }
  metaEl.dataset.ksMetaNeedsToggle = '0';
  if (!metaEl.clientWidth || metaEl.scrollWidth <= metaEl.clientWidth + 2) return;
  var toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'ks-meta-toggle';
  toggleBtn.setAttribute('data-ks-meta-toggle', '1');
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.textContent = '展开';
  metaEl.appendChild(toggleBtn);
  var hiddenCount = 0;
  for (var i = badges.length - 1; i >= 0; i--) {
    if (metaEl.scrollWidth <= metaEl.clientWidth + 2) break;
    badges[i].classList.add('is-collapsed-item');
    hiddenCount += 1;
    toggleBtn.textContent = hiddenCount > 0 ? ('+' + hiddenCount + ' 展开') : '展开';
  }
  metaEl.dataset.ksMetaNeedsToggle = '1';
}

function ksSyncReadBackButton() {
  var backBtn = ksEl('ks-back');
  if (!backBtn) return;
  var target = ksState.readReturnTarget;
  backBtn.textContent = (target && target.label) ? ('← ' + target.label) : '← 返回文章列表';
}

function ksHandleReadBack() {
  var target = ksState.readReturnTarget;
  if (!target) {
    ksShowView('list');
    return;
  }
  ksState.readReturnTarget = null;
  ksState.readingId = null;
  if (target.type === 'security' && typeof openSecurityAnalysis === 'function') {
    var code = target.code || '';
    var targetView = target.view || 'articles';
    Promise.resolve(openSecurityAnalysis(code)).then(function () {
      var kind = typeof securityAnalysisKind === 'function' ? securityAnalysisKind(code) : 'stock';
      if (kind === 'bond' && typeof bondAnalysisSwitchView === 'function') {
        bondAnalysisSwitchView(targetView);
      } else if (targetView && typeof stockAnalysisSwitchView === 'function') {
        stockAnalysisSwitchView(targetView);
      }
    });
    return;
  }
  if (target.type === 'arbitrage' && typeof securityHubJumpArbitrage === 'function') {
    securityHubJumpArbitrage(target.caseId, target.strategy || '');
    return;
  }
  if (target.type === 'home' && typeof switchMain === 'function') {
    switchMain('home');
    return;
  }
  ksShowView('list');
}

function ksSyncReadStickyHeader() {
  var page = document.querySelector('#main-knowledge .ks-page');
  var header = document.querySelector('#ks-read-view .ks-article-header');
  if (!header) return;
  if (!page || page.dataset.view !== 'read') {
    header.classList.remove('is-stuck');
    return;
  }
  var navH = 56;
  try {
    var raw = getComputedStyle(document.documentElement).getPropertyValue('--site-nav-height');
    var parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0) navH = parsed;
  } catch (_) {}
  var rect = header.getBoundingClientRect ? header.getBoundingClientRect() : null;
  var scrollY = typeof window !== 'undefined' ? (window.scrollY || window.pageYOffset || 0) : 0;
  var stuck = Boolean(scrollY > 36 && rect && rect.top <= navH + 4);
  header.classList.toggle('is-stuck', stuck);
}

function ksPaintArticle(a) {
  ksSyncReadBackButton();
  ksEl('ks-read-title').textContent = a.title || '无标题';
  const date = (a.published_at || a.updated_at || '').toString().slice(0, 19).replace('T', ' ');
  let meta = '<span>' + escapeHtml(a.category_name || '未分类') + '</span>' +
    '<span>作者：' + escapeHtml(a.author_nickname || a.author_username || '未知') + '</span>' +
    '<span>' + date + '</span><span>' + (a.view_count || 0) + ' 次阅读</span>';
  var readMeta = ksEl('ks-read-meta');
  readMeta.classList.remove('is-expanded');
  readMeta.innerHTML = meta + ksEntityBadgesHtml(a.entity_links);
  if (readMeta && !readMeta.__ksJumpBound) {
    readMeta.__ksJumpBound = true;
    readMeta.addEventListener('click', function (e) {
      var toggle = e.target.closest('[data-ks-meta-toggle]');
      if (toggle) {
        readMeta.classList.toggle('is-expanded');
        ksSyncMetaCollapse(readMeta);
        return;
      }
      var jump = e.target.closest('[data-ks-jump]');
      if (!jump) return;
      if (jump.dataset.ksJump === 'arb' && typeof securityHubJumpArbitrage === 'function') {
        securityHubJumpArbitrage(jump.dataset.case, jump.dataset.strategy);
      } else if (jump.dataset.ksJump === 'sec' && typeof openSecurityAnalysis === 'function') {
        openSecurityAnalysis(jump.dataset.code);
      }
    });
    if (typeof window !== 'undefined' && !window.__ksMetaResizeBound) {
      window.__ksMetaResizeBound = true;
      var resizeTimer = null;
      window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
          var el = ksEl('ks-read-meta');
          if (el && !el.classList.contains('is-expanded')) ksSyncMetaCollapse(el);
        }, 120);
      });
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(function () { ksSyncMetaCollapse(readMeta); });
  } else {
    ksSyncMetaCollapse(readMeta);
  }
  // 渲染正文（全站统一安全渲染：单次成型 + 原生轻量目录大纲）
  const content = ksEl('ks-read-content');
  const outlineWrap = ksEl('ks-read-outline-wrap');
  const outline = ksEl('ks-read-outline');
  if (outlineWrap) outlineWrap.classList.add('hidden');
  if (outline) outline.innerHTML = '';
  renderMarkdownSafe(content, a.content || '', { onUpdate: function () {
    if (!outlineWrap || !outline || typeof buildMarkdownOutline !== 'function') return;
    try {
      const count = buildMarkdownOutline(content, outline);
      outline.querySelectorAll('.md-outline-btn').forEach(function (item) {
        item.dataset.overflowTitle = item.textContent.trim();
      });
      outlineWrap.classList.toggle('hidden', count === 0);
    } catch (e) {
      outlineWrap.classList.add('hidden');
    }
  } });

  // 操作按钮（全员可导出 PDF；有写权限可编辑/分享/删除）
  const ops = ksEl('ks-read-ops');
  if (ops) {
    let html = '<button type="button" class="ks-btn" data-act="ksExportReadPdf">导出 PDF</button>';
    if (a.can_edit) {
      html = '<button class="ks-btn" data-act="ksOpenEditor" data-arg1="' + a.id + '">编辑文章</button>' + html;
      if (a.status === 'published' && a.share_token) {
        html += '<button class="ks-btn" data-act="ksCopyShare" data-arg1="' + a.share_token + '">复制分享链接</button>';
      }
      html += '<button class="ks-btn ks-danger" data-act="ksDeleteArticle" data-arg1="' + a.id + '">删除文章</button>';
    }
    ops.innerHTML = html;
  }
  // 评论表单：未登录提示登录，已登录显示输入框
  const commentForm = ksEl('ks-comment-form');
  if (commentForm) {
    if (!username) {
      commentForm.innerHTML = '<div class="ks-comment-login-tip">请 <a href="' + api('/login.html?redirect=' + encodeURIComponent('/?main=knowledge')) + '">登录</a> 后发表评论</div>';
    } else {
      commentForm.innerHTML = '<div class="ks-comment-editor">'
        + '<div class="ks-comment-notice" id="ks-comment-notice" hidden>'
        + '<span>上一条评论结果还没确认，已恢复为草稿；再次提交不会重复发布。</span>'
        + '<button type="button" class="ks-comment-notice-btn" data-ks-draft="discard">放弃这条</button>'
        + '</div>'
        + '<textarea id="ks-comment" placeholder="写下你的评论…输入 @ 可以提到某人"></textarea>'
        + '<div class="ks-mention-chips" id="ks-comment-chips" hidden></div>'
        + '<div class="ks-mention-panel" id="ks-comment-mentions" role="listbox" hidden></div>'
        + '<button class="ks-btn ks-btn-primary" id="ks-comment-submit">发表评论</button>'
        + '</div>';
      ksInitMentionBox('main', ksEl('ks-comment'), ksEl('ks-comment-mentions'), ksEl('ks-comment-chips'));
      const btn = ksEl('ks-comment-submit');
      if (btn) btn.addEventListener('click', function () { ksSubmitComment(null, ksEl('ks-comment').value, 'main'); });
      const notice = ksEl('ks-comment-notice');
      if (notice) {
        notice.addEventListener('click', function (e) {
          const el = e.target.closest('[data-ks-draft="discard"]');
          if (!el) return;
          // 放弃这条未确认的提交：清掉待重试记录与本页草稿，允许重新开始
          if (typeof ksDiscardPendingComment === 'function') ksDiscardPendingComment();
        });
      }
    }
  }
}

function ksCopyShare(token) {
  const link = location.origin + api('/share-knowledge.html?token=' + token);
  if (navigator.clipboard) {
    navigator.clipboard.writeText(link).then(() => showToast('分享链接已复制')).catch(() => {
      projectPrompt('请复制下面的分享链接', { title: '复制分享链接', value: link, confirmText: '完成' });
    });
  } else {
    projectPrompt('请复制下面的分享链接', { title: '复制分享链接', value: link, confirmText: '完成' });
  }
}

// ---------- 评论 @ 选择（2026-11-15） ----------
// 规则：只有「输入 @ 后在候选列表里明确选中」才产生 @ 关系；正文里手打的普通 @昵称 不触发。
// 区间必须精确跟随编辑：不能靠「搜索同样文字」重算位置——同昵称或重复出现的文字会关联到错误账号。
// 因此每次输入都用「改动区间」平移/失效已有选择，选中的那一段文字一旦被编辑即视为撤销。
// 候选只来自登录接口，服务端会按账号主体与当前昵称复核，前端昵称/用户名不参与收件人判定。
const ksMentionBoxes = {};

function ksMentionBox(boxKey) { return ksMentionBoxes[boxKey] || null; }

function ksInitMentionBox(boxKey, textarea, panel, chips) {
  if (!boxKey || !textarea || !panel) return;
  ksMentionBoxes[boxKey] = {
    key: boxKey,
    textarea: textarea, panel: panel, chips: chips || null,
    mentions: [], items: [], active: -1, anchor: -1, timer: null, seq: 0,
    lastValue: textarea.value || '',
  };
  textarea.addEventListener('input', function () { ksMentionInput(boxKey); });
  textarea.addEventListener('keydown', function (e) { ksMentionKeydown(boxKey, e); });
  textarea.addEventListener('blur', function () {
    // 失焦后稍等再收起，让点击候选有机会响应
    setTimeout(function () { ksCloseMentionPanel(boxKey); }, 150);
  });
  panel.addEventListener('click', function (e) {
    const btn = e.target.closest('[data-mention-idx]');
    if (!btn) return;
    const idx = parseInt(btn.getAttribute('data-mention-idx'), 10);
    const box = ksMentionBox(boxKey);
    if (box && box.items[idx]) ksApplyMention(boxKey, box.items[idx]);
  });
  if (chips) {
    chips.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-mention-remove]');
      if (!btn) return;
      const idx = parseInt(btn.getAttribute('data-mention-remove'), 10);
      const box = ksMentionBox(boxKey);
      if (!box) return;
      box.mentions.splice(idx, 1);
      ksPaintMentionChips(boxKey);
    });
  }
}

// 按「旧文本 → 新文本」的公共前后缀定位改动区间，平移其后的选择、丢弃与之相交的选择
function ksSyncMentionRanges(box) {
  if (!box) return;
  const textarea = box.textarea;
  const oldValue = box.lastValue || '';
  const newValue = textarea.value || '';
  box.lastValue = newValue;
  if (oldValue === newValue || !box.mentions.length) return;
  const oldLen = oldValue.length;
  const newLen = newValue.length;
  let prefix = 0;
  while (prefix < oldLen && prefix < newLen && oldValue.charAt(prefix) === newValue.charAt(prefix)) prefix++;
  let suffix = 0;
  while (suffix < oldLen - prefix && suffix < newLen - prefix
    && oldValue.charAt(oldLen - 1 - suffix) === newValue.charAt(newLen - 1 - suffix)) suffix++;
  const changeStart = prefix;
  const changeEndOld = oldLen - suffix;
  const delta = newLen - oldLen;
  box.mentions = box.mentions.filter(function (m) {
    if (m.end <= changeStart) return true;                                  // 完全在改动之前
    if (m.start >= changeEndOld) {                                          // 完全在改动之后：整体平移
      m.start += delta;
      m.end += delta;
      return true;
    }
    return false;                                                           // 与改动相交：该选择作废
  });
  ksPaintMentionChips(box.key);
}

function ksCloseMentionPanel(boxKey) {
  const box = ksMentionBox(boxKey);
  if (!box) return;
  box.items = [];
  box.active = -1;
  box.panel.hidden = true;
  box.panel.innerHTML = '';
}

function ksMentionInput(boxKey) {
  const box = ksMentionBox(boxKey);
  if (!box) return;
  // 先按这次输入平移/失效已登记的 @ 区间，再决定是否弹出候选
  ksSyncMentionRanges(box);
  const ta = box.textarea;
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos);
  const at = before.lastIndexOf('@');
  if (at < 0) { ksCloseMentionPanel(boxKey); return; }
  const prevCh = at === 0 ? '' : before.charAt(at - 1);
  const query = before.slice(at + 1);
  // @ 必须独立出现（开头或空白之后），且与光标之间没有空白或第二个 @
  if (prevCh && !/\s/.test(prevCh)) { ksCloseMentionPanel(boxKey); return; }
  if (/[\s@]/.test(query)) { ksCloseMentionPanel(boxKey); return; }
  box.anchor = at;
  if (!query) { ksRenderMentionPanel(boxKey, [], '继续输入昵称或用户名搜索'); return; }
  clearTimeout(box.timer);
  box.timer = setTimeout(function () { ksSearchMentions(boxKey, query); }, 250);
}

async function ksSearchMentions(boxKey, query) {
  const box = ksMentionBox(boxKey);
  if (!box) return;
  const seq = ++box.seq;
  try {
    const r = await window.siteApi.get('/api/knowledge/mention-candidates?q=' + encodeURIComponent(query));
    if (seq !== box.seq) return;
    const list = Array.isArray(r.payload) ? r.payload : [];
    ksRenderMentionPanel(boxKey, list, list.length ? '' : '没有匹配的用户');
  } catch (e) {
    if (seq === box.seq) ksRenderMentionPanel(boxKey, [], '搜索失败，请重试');
  }
}

function ksRenderMentionPanel(boxKey, items, hint) {
  const box = ksMentionBox(boxKey);
  if (!box) return;
  box.items = items.slice();
  box.active = items.length ? 0 : -1;
  let html = '';
  items.forEach(function (it, idx) {
    const cls = 'ks-mention-item' + (idx === box.active ? ' is-active' : '');
    html += '<button type="button" class="' + cls + '" role="option" data-mention-idx="' + idx + '"'
      + ' aria-selected="' + (idx === box.active ? 'true' : 'false') + '">'
      + '<strong>' + escapeHtml(it.nickname) + '</strong>'
      + '<small>@' + escapeHtml(it.username) + '</small></button>';
  });
  if (hint) html += '<div class="ks-mention-hint">' + escapeHtml(hint) + '</div>';
  box.panel.innerHTML = html;
  box.panel.hidden = !items.length && !hint;
}

function ksMentionKeydown(boxKey, e) {
  const box = ksMentionBox(boxKey);
  if (!box || box.panel.hidden) return;
  if (e.key === 'Escape') { ksCloseMentionPanel(boxKey); return; }
  if (!box.items.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    box.active = (box.active + step + box.items.length) % box.items.length;
    ksRenderMentionPanel(boxKey, box.items, '');
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (box.items[box.active]) ksApplyMention(boxKey, box.items[box.active]);
  }
}

// 用「@昵称 」替换光标前的 @查询词，并按真实插入位置登记这条选择
function ksApplyMention(boxKey, item) {
  const box = ksMentionBox(boxKey);
  if (!box) return;
  const ta = box.textarea;
  const pos = ta.selectionStart;
  const anchor = box.anchor >= 0 ? box.anchor : pos;
  const token = '@' + item.nickname;
  const before = ta.value.slice(0, anchor);
  const after = ta.value.slice(pos);
  ta.value = before + token + ' ' + after;
  // 先把已有选择按这次替换平移（`@查询词` 那一段通常没有已登记的选择）
  ksSyncMentionRanges(box);
  const caret = before.length + token.length + 1;
  ta.selectionStart = caret;
  ta.selectionEnd = caret;
  box.mentions.push({
    subjectId: item.subjectId, text: token,
    nickname: item.nickname, username: item.username,
    start: before.length, end: before.length + token.length,
  });
  ksPaintMentionChips(boxKey);
  ksCloseMentionPanel(boxKey);
  ta.focus();
}

function ksPaintMentionChips(boxKey) {
  const box = ksMentionBox(boxKey);
  if (!box || !box.chips) return;
  if (!box.mentions.length) { box.chips.hidden = true; box.chips.innerHTML = ''; return; }
  box.chips.hidden = false;
  box.chips.innerHTML = box.mentions.map(function (m, idx) {
    return '<span class="ks-mention-chip">@' + escapeHtml(m.nickname)
      + '<button type="button" data-mention-remove="' + idx + '" aria-label="取消提到 '
      + escapeHtml(m.nickname) + '">×</button></span>';
  }).join('');
}

// 提交时直接使用登记好的区间（不再按文字搜索），并复核该段文字仍与选择一致。
// shiftChars：正文提交前被去掉的首部空白字符数——不减去它，开头有空格时区间会整体错位，
// 复核失败后该 @ 会被静默丢弃（用户明明选了人，通知却发不出去）。
function ksReadMentions(boxKey, text, shiftChars) {
  const box = ksMentionBox(boxKey);
  if (!box || !box.mentions.length) return [];
  const shift = Number.isInteger(shiftChars) ? shiftChars : 0;
  return box.mentions
    .map(function (m) {
      const start = m.start - shift;
      const end = m.end - shift;
      return { subjectId: m.subjectId, text: m.text, start: start, end: end };
    })
    .filter(function (m) {
      return m.text && Number.isInteger(m.start) && Number.isInteger(m.end)
        && m.start >= 0 && m.end <= text.length
        && text.slice(m.start, m.end) === m.text;
    })
    .sort(function (a, b) { return a.start - b.start; });
}

function ksResetMentions(boxKey) {
  const box = ksMentionBox(boxKey);
  if (!box) return;
  box.mentions = [];
  box.seq++;
  box.lastValue = box.textarea.value || '';
  ksPaintMentionChips(boxKey);
  ksCloseMentionPanel(boxKey);
}

// 恢复「结果未确认」的评论草稿：正文与 @ 选择一起还原，让用户原样重试（服务端按编号幂等，不会重复发布）
function ksRestoreCommentDraft(boxKey, content, mentions) {
  const box = ksMentionBox(boxKey);
  if (!box) return false;
  const ta = box.textarea;
  ta.value = String(content == null ? '' : content);
  box.mentions = [];
  box.seq++;
  box.lastValue = ta.value;
  (mentions || []).forEach(function (m) {
    if (!m || !m.text || !Number.isInteger(m.start) || !Number.isInteger(m.end)) return;
    box.mentions.push({
      subjectId: m.subjectId,
      text: m.text,
      nickname: m.nickname || String(m.text).replace(/^@/, ''),
      username: m.username || '',
      start: m.start,
      end: m.end,
    });
  });
  ksPaintMentionChips(boxKey);
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  const notice = ksNoticeFor(boxKey);
  if (notice) notice.hidden = false;
  return true;
}

function ksHideCommentNotice(boxKey) {
  const notice = ksNoticeFor(boxKey || 'main');
  if (notice) notice.hidden = true;
}

// 通知深链定位：命中则高亮并聚焦，缺失（已删除/无权）返回 false 由调用方提示「内容已不可用」
function ksFocusComment(commentId) {
  const box = ksEl('ks-comment-list');
  if (!box || !commentId) return false;
  const el = box.querySelector('[data-cid="' + String(commentId).replace(/"/g, '') + '"]');
  if (!el) return false;
  el.classList.add('ks-comment-focus');
  if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
  const focusable = el.querySelector('.ks-reply-btn') || el;
  if (focusable && focusable.focus) focusable.focus({ preventScroll: true });
  setTimeout(function () { el.classList.remove('ks-comment-focus'); }, 2400);
  return true;
}

// ---------- 评论（楼中楼嵌套）渲染（ksLoadComments 的 DOM 段，取数在 Presenter） ----------
function ksPaintCommentsPrepare() {
  return !!ksEl('ks-comment-list');
}

function ksPaintComments(list) {
  const box = ksEl('ks-comment-list');
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<div class="ks-comment-empty">暂无评论</div>';
    ksRestorePendingAfterPaint();
    return;
  }
  box.innerHTML = ksRenderComments(list, 0);
  // 绑定回复按钮与提交
  box.querySelectorAll('.ks-reply-btn').forEach(btn => {
    btn.addEventListener('click', function () {
      const cid = btn.dataset.id;
      const exist = box.querySelector('.ks-reply-box[data-pid="' + cid + '"]');
      if (exist) {
        // 带未确认提示的框不能收起：收起后正文与「放弃这条」都没了，
        // 用户再输别的内容又会被「请先原样重试」拦住，等于没有出口。
        const notice = exist.querySelector('.ks-comment-notice');
        if (notice && !notice.hidden) {
          const ta = exist.querySelector('.ks-reply-text');
          if (ta && ta.focus) ta.focus();
          if (typeof showToast === 'function') showToast('这条回复结果还没确认：请原样重试，或点「放弃这条」');
          return;
        }
        exist.remove();
        return;
      }
      ksEnsureReplyBox(cid);
    });
  });
  // 绑定删除（已登录且有权限时按钮存在）；删除取数在 Presenter 的 ksDeleteComment
  box.querySelectorAll('.ks-comment-del').forEach(btn => {
    btn.addEventListener('click', function () {
      ksDeleteComment(btn.dataset.id);
    });
  });
  // 列表被整块重绘后回复框会随旧 DOM 一起销毁：重绘完立刻按待确认记录恢复，
  // 否则用户刷新评论后只能看到「请先原样重试」却看不到原文与放弃入口。
  ksRestorePendingAfterPaint();
}

// 列表整块重绘由 View 触发，但「当前文章 + 待确认记录」属 Presenter，经它的入口转调，
// 避免 View 直接读 Presenter 的状态（也避免 View 在无 Presenter 时抛错）。
function ksRestorePendingAfterPaint() {
  if (typeof window.ksResumePendingAfterPaint === 'function') window.ksResumePendingAfterPaint();
}

// 回复框的唯一构造入口：点「回复」与「恢复未确认的回复草稿」都走这里，
// 避免两处各写一份 DOM（否则恢复出来的框缺提示、缺放弃入口、事件也没绑）。
// keepOthers=true 用于批量恢复：同一文章可能有多条未确认回复，恢复时不能互相顶掉。
function ksEnsureReplyBox(cid, keepOthers) {
  const box = ksEl('ks-comment-list');
  if (!box) return null;
  const id = String(cid);
  const existing = box.querySelector('.ks-reply-box[data-pid="' + id + '"]');
  if (existing) return existing;
  const btn = box.querySelector('.ks-reply-btn[data-id="' + id + '"]');
  if (!btn) return null;
  if (!keepOthers) {
    // 手动点「回复」保持单框体验，但带未确认提示的框不能删——删掉提示条就没了放弃入口
    box.querySelectorAll('.ks-reply-box').forEach(function (b) {
      const notice = b.querySelector('.ks-comment-notice');
      if (notice && !notice.hidden) return;
      b.remove();
    });
  }
  const wrap = document.createElement('div');
  wrap.className = 'ks-reply-box';
  wrap.dataset.pid = id;
  wrap.innerHTML = '<div class="ks-comment-notice" hidden>'
    + '<span>上一条回复结果还没确认，已恢复为草稿；再次提交不会重复发布。</span>'
    + '<button type="button" class="ks-comment-notice-btn" data-ks-draft="discard" data-pid="' + id + '">放弃这条</button>'
    + '</div>'
    + '<textarea class="ks-reply-text" placeholder="回复 @' + escapeHtml(btn.dataset.nick || '') + '…"></textarea>'
    + '<div class="ks-mention-chips" hidden></div>'
    + '<div class="ks-mention-panel" role="listbox" hidden></div>'
    + '<button class="ks-btn ks-btn-primary ks-reply-submit" data-pid="' + id + '">回复</button>';
  btn.parentElement.appendChild(wrap);
  const replyBoxKey = 'reply-' + id;
  ksInitMentionBox(replyBoxKey, wrap.querySelector('.ks-reply-text'),
    wrap.querySelector('.ks-mention-panel'), wrap.querySelector('.ks-mention-chips'));
  wrap.querySelector('.ks-reply-submit').addEventListener('click', function () {
    ksSubmitComment(parseInt(id, 10), wrap.querySelector('.ks-reply-text').value, replyBoxKey);
  });
  const notice = wrap.querySelector('.ks-comment-notice');
  if (notice) {
    notice.addEventListener('click', function (e) {
      const el = e.target.closest('[data-ks-draft="discard"]');
      if (!el) return;
      if (typeof ksDiscardPendingComment === 'function') ksDiscardPendingComment(parseInt(id, 10));
    });
  }
  return wrap;
}

// 未确认提示条的定位：一级评论用页面上的 #ks-comment-notice，回复用所在回复框里的那条
function ksNoticeFor(boxKey) {
  if (!boxKey || boxKey === 'main') return ksEl('ks-comment-notice');
  const pid = String(boxKey).replace(/^reply-/, '');
  const box = ksEl('ks-comment-list');
  if (!box) return null;
  const wrap = box.querySelector('.ks-reply-box[data-pid="' + pid + '"]');
  return wrap ? wrap.querySelector('.ks-comment-notice') : null;
}

// 恢复未确认的回复草稿：先确保回复框存在，再还原正文与 @ 选择
function ksRestoreReplyDraft(parentId, content, mentions) {
  const wrap = ksEnsureReplyBox(parentId, true);
  if (!wrap) return false;
  return ksRestoreCommentDraft('reply-' + parentId, content, mentions);
}

// 放弃后清空对应输入框与提示（一级或某条回复）
function ksClearCommentDraft(parentId) {
  const boxKey = parentId ? ('reply-' + parentId) : 'main';
  if (typeof ksResetMentions === 'function') ksResetMentions(boxKey);
  const ta = parentId
    ? (ksEl('ks-comment-list') || { querySelector: function () { return null; } })
      .querySelector('.ks-reply-box[data-pid="' + parentId + '"] .ks-reply-text')
    : ksEl('ks-comment');
  if (ta) ta.value = '';
  ksHideCommentNotice(boxKey);
}

// 递归渲染评论树（最多缩进 3 层）
function ksRenderComments(list, depth) {
  let html = '';
  list.forEach(c => {
    const t = (c.created_at || '').toString().slice(0, 19).replace('T', ' ');
    const nick = escapeHtml(c.nickname);
    html += '<div class="ks-comment-item' + (depth > 0 ? ' ks-comment-child' : '') + '" data-cid="' + c.id + '">' +
      '<div class="ks-comment-head"><b>' + nick + '</b><span>' + t + '</span>' +
      (c.can_delete ? '<button class="ks-comment-del" data-id="' + c.id + '">删除</button>' : '') +
      '</div>' +
      '<div class="ks-comment-body">' + escapeHtml(c.content) + '</div>' +
      '<button class="ks-reply-btn" data-id="' + c.id + '" data-nick="' + nick + '">回复</button>' +
      (c.replies && c.replies.length ? ksRenderComments(c.replies, depth + 1) : '') +
      '</div>';
  });
  return html;
}

// 主评论框清空（ksSubmitComment 的 DOM 段，提交取数在 Presenter）
function ksClearCommentInput() {
  const main = ksEl('ks-comment');
  if (main) main.value = '';
}

// ---------- 新一代同源双模编辑器（Tiptap Headless + 分屏/源码，零 Vditor） ----------
let ksLocalDraftTimer = null;
let ksCloudAutoSaveTimer = null;
let ksPendingRestoreDraft = null;

function ksShowEditorError(message, retry) {
  const host = ksEl('ks-editor');
  if (!host) return;
  host.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'ks-editor-error';
  const text = document.createElement('p');
  text.textContent = message;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ks-btn ks-btn-primary';
  button.textContent = '重试';
  button.addEventListener('click', retry);
  box.appendChild(text);
  box.appendChild(button);
  host.appendChild(box);
}

function ksScheduleLocalDraftBackup() {
  clearTimeout(ksLocalDraftTimer);
  ksLocalDraftTimer = setTimeout(function () {
    if (!ksState.editor || !ksIsEditorDirty()) return;
    const titleEl = ksEl('ks-edit-title');
    const catEl = ksEl('ks-edit-cat');
    ksSaveLocalDraft({
      title: titleEl ? titleEl.value.trim() : '',
      categoryId: catEl ? (catEl.value || null) : null,
      content: ksState.editor.getValue(),
    });
    ksUpdateSaveStatus();
  }, 1500);
}

function ksStartCloudAutoSaveLoop() {
  clearInterval(ksCloudAutoSaveTimer);
  ksCloudAutoSaveTimer = setInterval(function () {
    const editView = ksEl('ks-edit-view');
    if (!editView || editView.classList.contains('hidden')) return;
    if (!ksState.editingId || ksState.editingStatus !== 'draft') return;
    if (!ksIsEditorDirty() || ksState.saving) return;
    if (ksState.editor && ksState.editor.isComposing && ksState.editor.isComposing()) return;
    ksSave('draft', { silent: true, leaveAfterSave: false });
  }, 30000);
}

function ksUpdateSaveStatus() {
  const el = ksEl('ks-save-status');
  if (!el) return;
  const content = ksState.editor ? ksState.editor.getValue() : '';
  const words = content.replace(/\s+/g, '').length;
  const mins = Math.max(1, Math.ceil(words / 400));
  const ver = ksState.editingRevision ? ('v' + ksState.editingRevision + ' · ') : '';
  if (ksState.saving) {
    el.textContent = '正在保存… · ' + words + ' 字';
    el.className = 'ks-studio-status is-saving';
  } else if (ksIsEditorDirty()) {
    const extra = ksState.savedChangeSeq > 0 ? '上次版本已存 · 新输入待同步' : '本地草稿自动备份中（未同步云端）';
    el.textContent = '● ' + extra + ' · ' + words + ' 字 · 约 ' + mins + ' 分钟阅读';
    el.className = 'ks-studio-status is-dirty';
  } else if (ksState.editingId) {
    const now = new Date();
    const hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    el.textContent = '✓ 已保存（' + ver + hm + '）· ' + words + ' 字 · 约 ' + mins + ' 分钟阅读';
    el.className = 'ks-studio-status is-saved';
  } else {
    el.textContent = '新文稿 · ' + words + ' 字';
    el.className = 'ks-studio-status';
  }
}

function ksSetSaveBusy(busy) {
  ['ks-save-draft', 'ks-publish'].forEach(function (id) {
    const b = ksEl(id);
    if (b) b.disabled = !!busy;
  });
  ksUpdateSaveStatus();
}

function ksRenderStudioOutline(headings) {
  const box = ksEl('ks-studio-outline');
  if (!box) return;
  const list = Array.isArray(headings) ? headings : [];
  if (!list.length) {
    box.innerHTML = '<div class="ks-studio-outline-empty">输入标题（# / ##）后自动生成目录</div>';
    return;
  }
  box.innerHTML = '';
  const ul = document.createElement('ul');
  ul.className = 'md-outline-list';
  list.forEach(function (h) {
    const li = document.createElement('li');
    li.className = 'md-outline-item md-outline-lv' + Math.min(Math.max(h.level || 2, 1), 4);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'md-outline-btn';
    btn.textContent = h.text || '';
    btn.addEventListener('click', function () {
      if (h.el && typeof h.el.scrollIntoView === 'function') {
        h.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    li.appendChild(btn);
    ul.appendChild(li);
  });
  box.appendChild(ul);
}

function ksRenderStudioDrawer() {
  const box = ksEl('ks-studio-drawer-list');
  if (!box) return;
  const tab = ksState.drawerTab || 'drafts';
  if (tab === 'local') {
    const locals = ksListLocalDrafts();
    if (!locals.length) {
      box.innerHTML = '<div class="ks-studio-drawer-empty">暂无未同步的本地草稿</div>';
      return;
    }
    box.innerHTML = locals.map(function (d, idx) {
      const t = new Date(d.updatedAt || Date.now()).toLocaleString();
      return '<div class="ks-drawer-item" data-local-draft-idx="' + idx + '">' +
        '<strong>' + escapeHtml(d.title || '无标题本地草稿') + '</strong>' +
        '<small>' + escapeHtml(t) + (d.editingId ? (' · 文章 #' + d.editingId) : ' · 新建') + '</small>' +
      '</div>';
    }).join('');
    box.__localDrafts = locals;
    return;
  }
  if (tab === 'readonly') {
    const ro = ksState.myReadonlyDrafts || [];
    if (!ro.length) {
      box.innerHTML = '<div class="ks-studio-drawer-empty">暂无失权历史只读草稿</div>';
      return;
    }
    box.innerHTML = ro.map(function (a) {
      return '<div class="ks-drawer-item is-readonly" data-ro-article-id="' + a.id + '">' +
        '<strong>' + escapeHtml(a.title || '无标题') + '</strong>' +
        '<small>只读 · ' + escapeHtml((a.updated_at || '').toString().slice(0, 16).replace('T', ' ')) + '</small>' +
      '</div>';
    }).join('');
    return;
  }
  const drafts = ksState.myDrafts || [];
  if (!drafts.length) {
    box.innerHTML = '<div class="ks-studio-drawer-empty">暂无云端草稿</div>';
    return;
  }
  box.innerHTML = drafts.map(function (a) {
    const active = ksState.editingId && Number(ksState.editingId) === Number(a.id) ? ' is-active' : '';
    return '<div class="ks-drawer-item' + active + '" data-edit-article-id="' + a.id + '">' +
      '<strong>' + escapeHtml(a.title || '无标题') + '</strong>' +
      '<small>' + escapeHtml(a.category_name || '未分类') + ' · ' + escapeHtml((a.updated_at || '').toString().slice(0, 16).replace('T', ' ')) + '</small>' +
    '</div>';
  }).join('');
}

function ksMountToolbarControls(host) {
  var container = host || ksEl('ks-editor');
  if (!container) return;
  var toolbar = container.querySelector('.se-toolbar');
  if (!toolbar) return;
  var seHost = container.querySelector('.se-host') || container;
  var rightSlot = toolbar.querySelector('.ks-editor-tb-right');
  if (!rightSlot) {
    rightSlot = document.createElement('div');
    rightSlot.className = 'se-tb-right ks-editor-tb-right';
    toolbar.appendChild(rightSlot);
  }
  var modeSwitch = ksEl('ks-mode-switch');
  var moreWrap = ksEl('ks-studio-more-wrap');
  var moreMenu = ksEl('ks-studio-more-menu');
  var dock = ksEl('ks-editor-tools-dock');
  if (modeSwitch && modeSwitch.parentElement !== rightSlot) rightSlot.appendChild(modeSwitch);
  if (moreWrap && moreWrap.parentElement !== rightSlot) rightSlot.appendChild(moreWrap);
  if (moreMenu && seHost && moreMenu.parentElement !== seHost) seHost.appendChild(moreMenu);
  if (dock) dock.classList.add('hidden');
}

function ksSyncModeButtons(mode) {
  document.querySelectorAll('#ks-mode-switch .ks-mode-btn').forEach(function (btn) {
    btn.classList.toggle('is-active', btn.getAttribute('data-ks-mode') === mode);
  });
}

const KS_CALLOUT_LABELS = {
  TIP: { cls: 'is-tip', label: '💡 核心逻辑' },
  NOTE: { cls: 'is-note', label: '📌 纪要摘录' },
  IMPORTANT: { cls: 'is-tip', label: '📌 重要提示' },
  WARNING: { cls: 'is-warning', label: '⚠️ 风险提示' },
  CAUTION: { cls: 'is-caution', label: '🚨 排雷警示' },
};

const KS_EDITOR_LABELS = {
  calloutToolbarTitle: '投研提示块',
  calloutTipLabel: '核心逻辑提示块',
  calloutTipDefaultText: '核心逻辑：',
  calloutWarningLabel: '风险提示块',
  calloutWarningDefaultText: '风险提示：',
  calloutHelpLabel: '投研提示块',
  videoPlaceholderTitle: '例如：业绩会解读',
  defaultMathLatex: 'PE = \\frac{P}{EPS}',
};

if (typeof window.configureMarkdownReader === 'function') {
  window.configureMarkdownReader({ calloutLabels: KS_CALLOUT_LABELS });
}

function ksEnsureEditor() {
  if (ksState.editorReady) return ksState.editorReady;
  // 按需懒加载同源编辑器包（阅读页 0 KB）；失败清缓存与残留 DOM，支持一键重试（反馈 #23/#24/#26）
  ksState.editorReady = Promise.resolve()
    .then(function () {
      if (window.LazySections && (!window.SiteEditorVendor || !window.MdRoundtrip || !window.SiteMarkdownEditor)) {
        return window.LazySections.ensureSection('knowledge-editor');
      }
    })
    .then(function () {
      const host = ksEl('ks-editor');
      if (!host) throw new Error('缺少编辑器挂载容器');
      if (!window.SiteMarkdownEditor || !window.SiteEditorVendor) {
        throw new Error('同源编辑器资源未就绪');
      }
      if (typeof window.configureMarkdownReader === 'function') {
        window.configureMarkdownReader({ calloutLabels: KS_CALLOUT_LABELS });
      }
      const editor = window.SiteMarkdownEditor.create(host, {
        preset: 'full',
        initialMode: 'wysiwyg',
        contentClassName: 'cme-content ks-content',
        labels: KS_EDITOR_LABELS,
        calloutLabels: KS_CALLOUT_LABELS,
        toolbar: { hideActions: ['more'] },
        uiAdapter: {
          openModal: typeof window.projectModal === 'function' ? window.projectModal : undefined,
          prompt: typeof window.projectPrompt === 'function' ? window.projectPrompt : undefined,
          notify: function (msg) { if (msg && typeof showToast === 'function') showToast(msg); },
        },
        onChange: function () {
          ksMarkEditorChanged();
          ksScheduleLocalDraftBackup();
        },
        onOutlineChange: ksRenderStudioOutline,
        onModeChange: ksSyncModeButtons,
        onUploadImage: ksUploadAttachmentFile,
        onUploadRemoteImage: ksUploadRemoteImage,
        onResolveShortVideoUrl: ksResolveShortVideoUrl,
        onNotify: function (msg) { if (msg) showToast(msg); },
      });
      ksMountToolbarControls(host);
      ksState.editor = editor;
      ksStartCloudAutoSaveLoop();
      return editor;
    })
    .catch(function (error) {
      ksState.editorReady = null;
      ksState.editor = null;
      const host = document.getElementById('ks-editor');
      if (host) host.innerHTML = '';
      throw error;
    });
  return ksState.editorReady;
}

// 兼容导出 PDF（阅读页与编辑页共用原生 @media print，零 iframe、零内联脚本）
function ksExportReadPdf() {
  const a = ksState.currentArticle;
  if (!a || typeof printMarkdownArticle !== 'function') return;
  const date = (a.published_at || a.updated_at || '').toString().slice(0, 19).replace('T', ' ');
  printMarkdownArticle({
    title: a.title || '无标题',
    metaText: (a.author_nickname || a.author_username || '') + ' · ' + date,
    markdown: a.content || '',
  });
}

function ksExportEditorPdf() {
  if (!ksState.editor || typeof printMarkdownArticle !== 'function') {
    showToast('编辑器尚未就绪');
    return;
  }
  const title = (ksEl('ks-edit-title') && ksEl('ks-edit-title').value.trim()) || '无标题';
  printMarkdownArticle({
    title: title,
    metaText: new Date().toLocaleDateString(),
    markdown: ksState.editor.getValue(),
  });
}

function ksDownloadEditorMd() {
  if (!ksState.editor) return;
  const title = ((ksEl('ks-edit-title') && ksEl('ks-edit-title').value.trim()) || 'article').replace(/[\\/:*?"<>|]/g, '_');
  const blob = new Blob([ksState.editor.getValue()], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = title + '.md';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

async function ksConfirmLeaveEditor() {
  if (!ksIsEditorDirty()) return true;
  if (typeof projectConfirm === 'function') {
    return await projectConfirm('当前文稿有尚未保存到云端的修改（本地草稿已备份），确认离开编辑页吗？');
  }
  return typeof window.confirm === 'function' ? window.confirm('当前文稿有未保存修改，确认离开？') : true;
}

async function ksHandleRevisionConflict(payload, form, status) {
  const curRev = payload && payload.current_revision;
  const msg = (payload && payload.error) || '该文章已在其他窗口更新，已为你保留当前本地文稿。';
  if (typeof projectConfirm === 'function') {
    const overwrite = await projectConfirm(
      msg + '（服务端最新为 v' + (curRev || '?') + '）。点击「确定」以当前本地内容覆盖保存至最新版本，点击「取消」留在当前页面继续核对。'
    );
    if (overwrite && curRev) {
      await ksSave(status, { overrideRevision: curRev, leaveAfterSave: false });
    }
  } else {
    showToast(msg);
  }
}

// ---------- 编辑器填充（ksOpenEditor 的 DOM 段，取数在 Presenter） ----------
async function ksPaintEditor(article, openOpts) {
  const opts = openOpts || {};
  const sel = ksEl('ks-edit-cat');
  const categoryOptions = ksFlattenCategories(ksState.categories, 0, [])
    .map(function (category) {
      return '<option value="' + category.id + '">' +
        escapeHtml('　'.repeat(category.depth) + category.name) + '</option>';
    }).join('');
  sel.innerHTML = '<option value="">未分类</option>' + categoryOptions;
  ksEl('ks-edit-title').value = opts.overrideTitle != null ? opts.overrideTitle : (article ? (article.title || '') : '');
  const isResearch = ksState.editingKind === 'research';
  sel.style.display = '';
  sel.value = opts.overrideCategoryId != null ? (opts.overrideCategoryId || '') : (article ? (article.category_id || '') : (ksState.currentCategory || ''));

  const draftButton = ksEl('ks-save-draft');
  const publishButton = ksEl('ks-publish');
  if (draftButton) draftButton.textContent = article && article.status === 'published' ? '保存修改' : '保存草稿';
  const isPublished = !!(article && article.status === 'published');
  const articleKind = article ? (article.article_kind || 'note') : (ksState.editingKind || 'note');
  const canPublish = articleKind === 'research' ? !!ksState.canPublishResearch : !!ksState.canPublishNotes;
  if (publishButton) {
    publishButton.textContent = isPublished ? '更新发布' : '发布文章';
    publishButton.style.display = canPublish ? '' : 'none';
  }
  const kindTip = document.getElementById('ks-edit-kind-tip');
  if (kindTip) {
    kindTip.textContent = isResearch ? '研究讨论（可关联标的并归入分类）' : '投资笔记';
    kindTip.hidden = false;
    kindTip.style.display = '';
  }
  const publishTipId = 'ks-publish-tip';
  let publishTip = document.getElementById(publishTipId);
  if (!canPublish) {
    if (!publishTip && publishButton && publishButton.parentNode) {
      publishTip = document.createElement('span');
      publishTip.id = publishTipId;
      publishTip.className = 'ks-no-write-tip';
      publishButton.parentNode.appendChild(publishTip);
    }
    if (publishTip) publishTip.textContent = isPublished ? '当前账号没有发布权限，已发布内容以只读方式打开' : '当前账号只能保存草稿';
  } else if (publishTip) {
    publishTip.textContent = '';
  }

  // 重置导入面板状态，避免残留上次导入内容
  const importPanel = ksEl('ks-import-panel');
  if (importPanel) importPanel.classList.add('hidden');
  ksSetImportStatus('');

  ksShowView('edit');
  let editor;
  try {
    editor = await ksEnsureEditor();
  } catch (e) {
    // 栏目脚本偶发加载失败时自愈一次（反馈 #23）
    try {
      if (window.LazySections) await window.LazySections.ensureSection('knowledge-editor');
      editor = await ksEnsureEditor();
    } catch (retryError) {
      showToast('编辑器加载失败，请重试');
      ksShowEditorError('编辑器资源没加载好，请检查网络后重试。', function () { ksPaintEditor(article, openOpts); });
      return;
    }
  }

  // BUG-15 & P0-1 修复：严禁在打开编辑器时调用 normalizeInlineEmphasis 篡改作者原文！
  const initialMd = opts.overrideContent != null ? opts.overrideContent : (article ? (article.content || '') : '');
  editor.setValue(initialMd, { markDirty: !!opts.markDirty });
  ksSyncModeButtons(editor.getMode());
  ksRenderEditorEntities();
  ksUpdateSaveStatus();

  // 检查是否命中该文章未提交的本地草稿（意外断网/关闭标签页恢复）
  const restoreBar = ksEl('ks-draft-restore-bar');
  ksPendingRestoreDraft = null;
  if (restoreBar) restoreBar.classList.add('hidden');
  if (!opts.skipRestoreCheck && article && article.id) {
    const localRec = ksLoadLocalDraft();
    if (localRec && localRec.content && localRec.content !== initialMd) {
      ksPendingRestoreDraft = localRec;
      const restoreText = ksEl('ks-draft-restore-text');
      if (restoreText) {
        restoreText.textContent = '检测到本地自动草稿（' + new Date(localRec.updatedAt || Date.now()).toLocaleString() + '），与当前云端正文不同，是否恢复？';
      }
      if (restoreBar) restoreBar.classList.remove('hidden');
    }
  }

  var snapBtn = ksEl('ks-insert-snapshot');
  if (snapBtn) snapBtn.hidden = !ksState.snapshotMarkdown;
  var retBtn = ksEl('ks-return-source');
  if (retBtn) {
    retBtn.hidden = !ksState.returnTarget;
    if (ksState.returnTarget) retBtn.textContent = '← ' + ksState.returnTarget.label;
  }
}

function ksRenderEditorEntities() {
  var chips = ksEl('ks-entity-chips');
  if (!chips) return;
  var list = ksState.editingEntityLinks || [];
  chips.innerHTML = list.map(function (l, idx) {
    var label = l.entity_type === 'arbitrage_case'
      ? ('⚡ ' + (l.name || l.code || ('套利#' + l.case_id)))
      : ((l.name || '') + (l.code ? ' ' + l.code : ''));
    return '<span class="ks-entity-chip">' + escapeHtml(label.trim())
      + '<button type="button" class="ks-entity-chip-rm" data-ks-rm-entity="' + idx + '" aria-label="移除">×</button></span>';
  }).join('');
}

function ksRenderEntitySuggestions(rows) {
  var box = ksEl('ks-entity-suggestions');
  if (!box) return;
  if (!rows || !rows.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = rows.map(function (r, idx) {
    var tag = r.entity_type === 'arbitrage_case' ? '套利' : (r.asset_class === 'convertible_bond' ? '转债' : '股票');
    return '<button type="button" class="ks-entity-opt" data-ks-add-entity="' + idx + '"><span>' + tag + '</span><strong>' + escapeHtml(r.name || r.code) + '</strong><small>' + escapeHtml(r.code || '') + '</small></button>';
  }).join('');
  box.__rows = rows;
}

// BUG-14 修复：光标处事务级插入客观快照，保留 Undo 撤销栈
async function ksInsertSnapshot() {
  if (!ksState.snapshotMarkdown) return;
  try {
    var editor = await ksEnsureEditor();
    editor.insertMarkdownAtCursor(ksState.snapshotMarkdown);
    ksState.snapshotMarkdown = '';
    var snapBtn = ksEl('ks-insert-snapshot');
    if (snapBtn) snapBtn.hidden = true;
    showToast('已在当前光标位置插入客观数据快照');
  } catch (_) {
    showToast('编辑器尚未就绪');
  }
}

function ksReturnToSource() {
  var target = ksState.returnTarget;
  if (!target) return;
  ksState.returnTarget = null;
  if (target.type === 'arbitrage' && typeof securityHubJumpArbitrage === 'function') {
    securityHubJumpArbitrage(target.caseId, '');
  } else if (target.type === 'security' && typeof openSecurityAnalysis === 'function') {
    openSecurityAnalysis(target.code);
  }
}

window.ksRenderEditorEntities = ksRenderEditorEntities;
window.ksRenderEntitySuggestions = ksRenderEntitySuggestions;
window.ksInsertSnapshot = ksInsertSnapshot;
window.ksReturnToSource = ksReturnToSource;
window.ksUpdateSaveStatus = ksUpdateSaveStatus;
window.ksSetSaveBusy = ksSetSaveBusy;
window.ksRenderStudioDrawer = ksRenderStudioDrawer;
window.ksConfirmLeaveEditor = ksConfirmLeaveEditor;
window.ksHandleRevisionConflict = ksHandleRevisionConflict;
window.ksExportReadPdf = ksExportReadPdf;

// 读取编辑表单与编辑器内容（ksSave 的 DOM 段；不再读取无用的 html，根治双倍上传）
async function ksReadEditorForm() {
  const title = ksEl('ks-edit-title').value.trim();
  const categoryId = ksEl('ks-edit-cat').value || null;
  let editor;
  try {
    editor = await ksEnsureEditor();
  } catch (e) {
    return null;
  }
  return { title: title, categoryId: categoryId, content: editor.getValue() };
}

// ---------- 导入（链接 / 文件，#209 统一使用网站通用弹框 projectModal） ----------
function ksToggleImport(kind) {
  if (typeof window.projectModal === 'function') {
    const isUrl = kind === 'url';
    window.projectModal({
      title: isUrl ? '导入文章链接' : '导入本地文档',
      confirmText: isUrl ? '开始抓取' : '上传解析',
      contentHtml: isUrl
        ? '<div class="project-modal-field"><label for="ks-modal-import-url">文章链接</label><input type="url" id="ks-modal-import-url" placeholder="粘贴文章链接，自动抓取正文"></div><div id="ks-modal-import-status" class="project-modal-status"></div>'
        : '<div class="project-modal-field"><label for="ks-modal-import-file">选择文件（支持 .md / .markdown / .txt / .docx）</label><input type="file" id="ks-modal-import-file" accept=".md,.markdown,.txt,.docx"></div><div id="ks-modal-import-status" class="project-modal-status"></div>',
      onConfirm: async function () {
        const ok = isUrl ? await ksImportUrlGo() : await ksImportFileGo();
        return ok ? true : false;
      },
    });
    return;
  }
  const panel = ksEl('ks-import-panel');
  if (!panel) return;
  const wasOpenSame = !panel.classList.contains('hidden') && panel.dataset.kind === kind;
  panel.classList.toggle('hidden', wasOpenSame);
  panel.dataset.kind = kind;
  const urlBox = ksEl('ks-import-url-box');
  const fileBox = ksEl('ks-import-file-box');
  if (urlBox) urlBox.classList.toggle('hidden', kind !== 'url');
  if (fileBox) fileBox.classList.toggle('hidden', kind !== 'file');
  const st = ksEl('ks-import-status');
  if (st) st.textContent = '';
}

function ksReadImportUrl() {
  const modalInput = document.getElementById('ks-modal-import-url');
  if (modalInput) return modalInput.value.trim();
  const input = ksEl('ks-import-url-input');
  return input ? input.value.trim() : '';
}

function ksReadImportFile() {
  const modalInput = document.getElementById('ks-modal-import-file');
  if (modalInput && modalInput.files && modalInput.files.length) return modalInput.files[0];
  const input = ksEl('ks-import-file-input');
  return (input && input.files && input.files.length) ? input.files[0] : null;
}

function ksSetImportStatus(text) {
  const modalSt = document.getElementById('ks-modal-import-status');
  if (modalSt) {
    modalSt.textContent = text;
    modalSt.classList.toggle('is-error', /失败/.test(String(text || '')));
  }
  const st = ksEl('ks-import-status');
  if (st) st.textContent = text;
}

// BUG-13 修复：已有文章下导入可选择光标处追加或替换正文（始终保留原 editingId 与 revision）
async function ksPaintImportedArticle(title, content, importOpts) {
  let editor;
  try {
    editor = await ksEnsureEditor();
  } catch (e) {
    ksSetImportStatus('编辑器加载失败，请重新进入写文章页面重试');
    return;
  }
  const hasExisting = !!(importOpts && importOpts.hasExisting);
  const currentContent = editor.getValue().trim();
  if (hasExisting && currentContent) {
    let appendMode = true;
    if (typeof projectConfirm === 'function') {
      appendMode = await projectConfirm('当前正在编辑已有文章（保留原文章 ID）。点击「确定」在光标处追加导入内容，点击「取消」替换整篇正文。');
    }
    if (appendMode) {
      editor.insertMarkdownAtCursor(content);
      ksShowView('edit');
      return;
    }
  }
  if (title && (!hasExisting || !ksEl('ks-edit-title').value.trim())) {
    ksEl('ks-edit-title').value = title;
  }
  editor.setValue(content, { markDirty: true });
  ksMarkEditorChanged();
  ksShowView('edit');
}

// ---------- 分类管理 ----------
function ksToggleCategoryCreate(show) {
  const form = ksEl('ks-cat-create');
  const addButton = ksEl('ks-cat-add');
  const input = ksEl('ks-cat-name');
  const hint = ksEl('ks-cat-parent-hint');
  if (!form || !addButton) return;
  form.classList.toggle('hidden', !show);
  addButton.classList.toggle('hidden', !!show);
  if (!show) {
    if (input) input.value = '';
    return;
  }
  ksToggleCategoryEdit(false);
  const parentName = ksState.currentCategory
    ? ksFindCategoryName(ksState.categories, ksState.currentCategory)
    : '';
  if (hint) hint.textContent = parentName ? '将创建在「' + parentName + '」下' : '将创建一级分类';
  if (input) input.focus();
}

// 新建分类表单的 DOM 段（ksAddCategory 的输入读取/聚焦/按钮态，取数在 Presenter）
function ksReadCategoryName() {
  const input = ksEl('ks-cat-name');
  return input ? input.value.trim() : '';
}

function ksFocusCategoryName() {
  const input = ksEl('ks-cat-name');
  if (input) input.focus();
}

function ksSetCategoryCreateBusy(busy) {
  const saveButton = ksEl('ks-cat-save');
  if (saveButton) saveButton.disabled = !!busy;
}

function ksToggleCategoryEdit(show, categoryId, mode) {
  const form = ksEl('ks-cat-edit');
  const heading = ksEl('ks-cat-edit-heading');
  const input = ksEl('ks-cat-edit-name');
  const parentSelect = ksEl('ks-cat-edit-parent');
  if (!form) return;
  form.classList.toggle('hidden', !show);
  if (!show) {
    ksState.categoryActionId = null;
    ksState.categoryActionMode = null;
    return;
  }
  ksToggleCategoryCreate(false);
  const category = ksFindCategory(ksState.categories, categoryId);
  if (!category || !category.can_manage) {
    form.classList.add('hidden');
    return;
  }
  ksState.categoryActionId = category.id;
  ksState.categoryActionMode = mode;
  const blockedIds = ksCollectCategoryIds(category);
  const options = ksFlattenCategories(ksState.categories, 0, [])
    .filter(function (item) { return !blockedIds.has(item.id); })
    .map(function (item) {
      return '<option value="' + item.id + '">' +
        escapeHtml('　'.repeat(item.depth) + item.name) + '</option>';
    }).join('');
  if (heading) heading.textContent = mode === 'move' ? '移动「' + category.name + '」' : '重命名「' + category.name + '」';
  const saveButton = ksEl('ks-cat-edit-save');
  if (saveButton) saveButton.textContent = mode === 'move' ? '确认移动' : '保存';
  if (input) {
    input.value = category.name;
    input.classList.toggle('hidden', mode === 'move');
  }
  if (parentSelect) {
    parentSelect.innerHTML = '<option value="">一级分类</option>' + options;
    parentSelect.value = category.parent_id || '';
    parentSelect.classList.toggle('hidden', mode !== 'move');
  }
  if (mode === 'move' && parentSelect) parentSelect.focus();
  else if (input) input.focus();
}

// 分类编辑表单的 DOM 段（ksUpdateCategory 的输入读取/聚焦/按钮态，取数在 Presenter）
function ksReadCategoryEditForm() {
  const input = ksEl('ks-cat-edit-name');
  const parentSelect = ksEl('ks-cat-edit-parent');
  return {
    name: input ? input.value.trim() : '',
    parentId: parentSelect ? (parentSelect.value || null) : null,
  };
}

function ksFocusCategoryEditName() {
  const input = ksEl('ks-cat-edit-name');
  if (input) input.focus();
}

function ksSetCategoryEditBusy(busy) {
  const saveButton = ksEl('ks-cat-edit-save');
  if (saveButton) saveButton.disabled = !!busy;
}

function ksCloseCategoryMenus(except) {
  document.querySelectorAll('.ks-tree-item.ks-menu-open').forEach(function (item) {
    if (item !== except) item.classList.remove('ks-menu-open');
  });
}

function ksBindCategoryMenus(tree) {
  tree.querySelectorAll('.ks-cat-menu-trigger').forEach(function (button) {
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      const item = button.closest('.ks-tree-item');
      const willOpen = !item.classList.contains('ks-menu-open');
      ksCloseCategoryMenus(item);
      item.classList.toggle('ks-menu-open', willOpen);
    });
  });
  tree.querySelectorAll('[data-cat-action]').forEach(function (button) {
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      const item = button.closest('.ks-tree-item');
      const id = parseInt(item.dataset.cat, 10);
      item.classList.remove('ks-menu-open');
      if (button.dataset.catAction === 'delete') ksDeleteCategory(id);
      else ksToggleCategoryEdit(true, id, button.dataset.catAction);
    });
  });
}

function ksClearDragMarks(tree) {
  tree.querySelectorAll('.ks-drag-before,.ks-drag-after,.ks-drag-inside').forEach(function (item) {
    item.classList.remove('ks-drag-before', 'ks-drag-after', 'ks-drag-inside');
  });
}

function ksDropPosition(item, clientY) {
  if (item.classList.contains('ks-tree-overview')) return 'inside';
  const rect = item.getBoundingClientRect();
  const ratio = (clientY - rect.top) / Math.max(rect.height, 1);
  if (ratio < 0.28) return 'before';
  if (ratio > 0.72) return 'after';
  return 'inside';
}

function ksSiblingNodes(parentId) {
  if (!parentId) return ksState.categories;
  const parent = ksFindCategory(ksState.categories, parentId);
  return parent && parent.children ? parent.children : [];
}

function ksBindCategoryDrag(tree) {
  tree.querySelectorAll('.ks-tree-item[draggable="true"]').forEach(function (item) {
    item.addEventListener('dragstart', function (event) {
      ksState.draggedCategoryId = parseInt(item.dataset.cat, 10);
      item.classList.add('ks-dragging');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(ksState.draggedCategoryId));
    });
  });

  tree.querySelectorAll('.ks-tree-item').forEach(function (item) {
    item.addEventListener('dragover', function (event) {
      if (!ksState.draggedCategoryId) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      ksClearDragMarks(tree);
      const position = ksDropPosition(item, event.clientY);
      item.classList.add('ks-drag-' + position);
    });
    item.addEventListener('drop', function (event) {
      if (!ksState.draggedCategoryId) return;
      event.preventDefault();
      const draggedId = ksState.draggedCategoryId;
      const position = ksDropPosition(item, event.clientY);
      let parentId = null;
      let beforeId = null;
      if (!item.classList.contains('ks-tree-overview')) {
        const targetId = parseInt(item.dataset.cat, 10);
        const target = ksFindCategory(ksState.categories, targetId);
        if (position === 'inside') {
          parentId = targetId;
        } else {
          parentId = target ? target.parent_id : null;
          const siblings = ksSiblingNodes(parentId).filter(function (node) { return node.id !== draggedId; });
          const index = siblings.findIndex(function (node) { return node.id === targetId; });
          beforeId = position === 'before'
            ? targetId
            : (siblings[index + 1] ? siblings[index + 1].id : null);
        }
      }
      ksState.draggedCategoryId = null;
      tree.querySelectorAll('.ks-dragging').forEach(function (dragged) { dragged.classList.remove('ks-dragging'); });
      ksClearDragMarks(tree);
      ksMoveCategory(draggedId, parentId, beforeId);
    });
  });

  tree.addEventListener('dragend', function () {
    ksState.draggedCategoryId = null;
    ksClearDragMarks(tree);
    tree.querySelectorAll('.ks-dragging').forEach(function (item) { item.classList.remove('ks-dragging'); });
  });
}

// ---------- 视图切换 ----------
function ksShowView(view) {
  if (view === 'list') {
    ksState.readingId = null;
    ksState.readReturnTarget = null;
  }
  const page = document.querySelector('#main-knowledge .ks-page');
  if (page) page.dataset.view = view;
  ['list', 'read', 'edit'].forEach(function (v) {
    const el = ksEl('ks-' + v + '-view');
    if (el) el.classList.toggle('hidden', v !== view);
  });
  ksSyncReadBackButton();
  ksSyncReadStickyHeader();
}

// 绑定知识分享模块内的事件（在 index.html 末尾一次性绑定）
function initKnowledgeEvents() {
  ksInitOverflowTooltips();
  const bind = function (id, ev, fn) { const e = ksEl(id); if (e) e.addEventListener(ev, fn); };
  bind('ks-new', 'click', function () { ksOpenEditor(null); });
  bind('ks-cat-add', 'click', function () { ksToggleCategoryCreate(true); });
  bind('ks-cat-save', 'click', ksAddCategory);
  bind('ks-cat-cancel', 'click', function () { ksToggleCategoryCreate(false); });
  bind('ks-cat-name', 'keydown', function (e) {
    if (e.key === 'Enter') ksAddCategory();
    if (e.key === 'Escape') ksToggleCategoryCreate(false);
  });
  bind('ks-cat-edit-save', 'click', ksUpdateCategory);
  bind('ks-cat-edit-cancel', 'click', function () { ksToggleCategoryEdit(false); });
  bind('ks-cat-edit-name', 'keydown', function (e) {
    if (e.key === 'Enter') ksUpdateCategory();
    if (e.key === 'Escape') ksToggleCategoryEdit(false);
  });
  bind('ks-back', 'click', ksHandleReadBack);
  if (typeof window !== 'undefined' && !window.__ksStickyScrollBound) {
    window.__ksStickyScrollBound = true;
    window.addEventListener('scroll', ksSyncReadStickyHeader, { passive: true });
  }
  bind('ks-save-draft', 'click', function () {
    ksSave(ksState.editingStatus === 'published' ? 'published' : 'draft', { leaveAfterSave: false });
  });
  bind('ks-publish', 'click', function () { ksSave('published', { leaveAfterSave: true }); });
  bind('ks-edit-cancel', 'click', async function () {
    if (await ksConfirmLeaveEditor()) {
      document.body.classList.remove('is-editor-fullscreen');
      ksShowView('list');
    }
  });
  bind('ks-edit-title', 'input', function () { ksMarkEditorChanged(); ksScheduleLocalDraftBackup(); });
  bind('ks-edit-cat', 'change', function () { ksMarkEditorChanged(); ksScheduleLocalDraftBackup(); });
  bind('ks-export-pdf', 'click', ksExportEditorPdf);
  bind('ks-export-md', 'click', ksDownloadEditorMd);

  // 三栏工作台切换：模式 / 宽屏 / 左抽屉 / 右大纲 / 专注全屏
  var modeSwitch = ksEl('ks-mode-switch');
  if (modeSwitch) {
    modeSwitch.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-ks-mode]');
      if (!btn || !ksState.editor) return;
      ksState.editor.setMode(btn.getAttribute('data-ks-mode'));
    });
  }
  // 顶栏「更多工具」折叠菜单（#271 收纳次要工具按钮，保持编辑顶栏简洁）
  function ksCloseStudioMoreMenu() {
    var menu = ksEl('ks-studio-more-menu');
    var trigger = ksEl('ks-studio-more-btn');
    if (menu) menu.classList.add('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }
  bind('ks-studio-more-btn', 'click', function (e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    var menu = ksEl('ks-studio-more-menu');
    var trigger = ksEl('ks-studio-more-btn');
    if (!menu) return;
    var opening = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !opening);
    if (trigger) trigger.setAttribute('aria-expanded', opening ? 'true' : 'false');
  });
  var studioMoreMenu = ksEl('ks-studio-more-menu');
  if (studioMoreMenu) {
    studioMoreMenu.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.ks-more-item')) {
        ksCloseStudioMoreMenu();
      }
    });
  }
  document.addEventListener('click', function (e) {
    var wrap = ksEl('ks-studio-more-wrap');
    var menu = ksEl('ks-studio-more-menu');
    if ((!wrap || !wrap.contains(e.target)) && (!menu || !menu.contains(e.target))) {
      ksCloseStudioMoreMenu();
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') ksCloseStudioMoreMenu();
  });

  bind('ks-studio-wide-toggle', 'click', function () {
    var shell = ksEl('ks-studio-shell');
    if (!shell) return;
    var compact = shell.classList.toggle('is-compact');
    var btn = ksEl('ks-studio-wide-toggle');
    if (btn) {
      btn.classList.toggle('is-active', compact);
      var lbl = btn.querySelector('span');
      if (lbl) lbl.textContent = compact ? '恢复全宽编辑' : '切换紧凑版心';
    }
  });
  bind('ks-studio-drawer-toggle', 'click', function () {
    var drawer = ksEl('ks-studio-drawer');
    if (!drawer) return;
    var opening = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !opening);
    if (opening) {
      ksLoadMyDrafts();
      ksLoadMyReadonlyDrafts();
      ksRenderStudioDrawer();
    }
  });
  bind('ks-studio-outline-toggle', 'click', function () {
    var outline = ksEl('ks-studio-outline-wrap');
    if (outline) outline.classList.toggle('hidden');
  });
  bind('ks-studio-fullscreen-toggle', 'click', function () {
    var on = document.body.classList.toggle('is-editor-fullscreen');
    var btn = ksEl('ks-studio-fullscreen-toggle');
    if (btn) {
      btn.classList.toggle('is-active', on);
      btn.setAttribute('title', on ? '退出专注全屏' : '专注全屏');
      btn.setAttribute('aria-label', on ? '退出专注全屏' : '专注全屏');
      btn.innerHTML = (on
        ? '<svg class="se-ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/></svg>'
        : '<svg class="se-ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>')
        + '<span>' + (on ? '退出专注全屏' : '专注全屏') + '</span>';
    }
  });
  bind('ks-studio-new-note', 'click', function () { ksOpenEditor(null); });

  var drawerTabs = document.querySelector('.ks-studio-drawer-tabs');
  if (drawerTabs) {
    drawerTabs.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-drawer-tab]');
      if (!btn) return;
      ksState.drawerTab = btn.getAttribute('data-drawer-tab');
      drawerTabs.querySelectorAll('.ks-drawer-tab').forEach(function (t) {
        t.classList.toggle('is-active', t === btn);
      });
      if (ksState.drawerTab === 'drafts') ksLoadMyDrafts();
      else if (ksState.drawerTab === 'readonly') ksLoadMyReadonlyDrafts();
      ksRenderStudioDrawer();
    });
  }
  var drawerList = ksEl('ks-studio-drawer-list');
  if (drawerList) {
    drawerList.addEventListener('click', function (e) {
      var editItem = e.target.closest('[data-edit-article-id]');
      if (editItem) {
        ksOpenEditor(parseInt(editItem.getAttribute('data-edit-article-id'), 10));
        return;
      }
      var roItem = e.target.closest('[data-ro-article-id]');
      if (roItem) {
        ksOpenArticle(parseInt(roItem.getAttribute('data-ro-article-id'), 10));
        return;
      }
      var localItem = e.target.closest('[data-local-draft-idx]');
      if (localItem && drawerList.__localDrafts) {
        var rec = drawerList.__localDrafts[parseInt(localItem.getAttribute('data-local-draft-idx'), 10)];
        if (rec) {
          ksOpenEditor(rec.editingId || null, {
            draftSessionId: rec.draftSessionId,
            createRequestId: rec.createRequestId,
            articleKind: rec.editingKind,
            overrideTitle: rec.title,
            overrideContent: rec.content,
            overrideCategoryId: rec.categoryId,
            markDirty: true,
            skipRestoreCheck: true,
          });
        }
      }
    });
  }

  // 本地草稿恢复条
  bind('ks-draft-restore-apply', 'click', function () {
    if (!ksPendingRestoreDraft || !ksState.editor) return;
    if (ksPendingRestoreDraft.title) ksEl('ks-edit-title').value = ksPendingRestoreDraft.title;
    ksState.editor.setValue(ksPendingRestoreDraft.content || '', { markDirty: true });
    ksMarkEditorChanged();
    ksPendingRestoreDraft = null;
    var bar = ksEl('ks-draft-restore-bar');
    if (bar) bar.classList.add('hidden');
    showToast('已恢复本地草稿');
  });
  bind('ks-draft-restore-discard', 'click', function () {
    ksClearLocalDraft();
    ksPendingRestoreDraft = null;
    var bar = ksEl('ks-draft-restore-bar');
    if (bar) bar.classList.add('hidden');
  });

  // Ctrl+S / Cmd+S 原地保存 + 未保存离开浏览器拦截（BUG-07 / BUG-09）
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 's') {
      var editView = ksEl('ks-edit-view');
      if (editView && !editView.classList.contains('hidden')) {
        e.preventDefault();
        ksSave(ksState.editingStatus === 'published' ? 'published' : 'draft', { leaveAfterSave: false });
      }
    }
  });
  window.addEventListener('beforeunload', function (e) {
    var editView = ksEl('ks-edit-view');
    if (editView && !editView.classList.contains('hidden') && ksIsEditorDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  bind('ks-search', 'input', function () { clearTimeout(ksState._t); ksState._t = setTimeout(ksLoadArticles, 300); });
  bind('ks-entity-filter', 'input', function () { clearTimeout(ksState._et); ksState._et = setTimeout(ksLoadArticles, 300); });
  bind('ks-filter', 'change', ksLoadArticles);
  bind('ks-comment-submit', 'click', function () { ksSubmitComment(null, ksEl('ks-comment').value, 'main'); });
  bind('ks-insert-snapshot', 'click', ksInsertSnapshot);
  bind('ks-return-source', 'click', ksReturnToSource);
  bind('ks-entity-input', 'input', function (e) {
    clearTimeout(ksState._lt);
    var v = e.target.value;
    ksState._lt = setTimeout(function () { ksSearchLinkTargets(v); }, 200);
  });
  var chipsBox = ksEl('ks-entity-chips');
  if (chipsBox) {
    chipsBox.addEventListener('click', function (e) {
      var rm = e.target.closest('[data-ks-rm-entity]');
      if (!rm) return;
      var idx = parseInt(rm.getAttribute('data-ks-rm-entity'), 10);
      if (Number.isInteger(idx) && ksState.editingEntityLinks[idx]) {
        ksState.editingEntityLinks.splice(idx, 1);
        ksRenderEditorEntities();
      }
    });
  }
  var sugBox = ksEl('ks-entity-suggestions');
  if (sugBox) {
    sugBox.addEventListener('click', function (e) {
      var opt = e.target.closest('[data-ks-add-entity]');
      if (!opt || !sugBox.__rows) return;
      var row = sugBox.__rows[parseInt(opt.getAttribute('data-ks-add-entity'), 10)];
      if (!row) return;
      var exists = (ksState.editingEntityLinks || []).some(function (l) {
        return row.entity_type === 'arbitrage_case'
          ? (l.entity_type === 'arbitrage_case' && String(l.case_id) === String(row.case_id))
          : (l.entity_type === 'instrument' && String(l.code).toUpperCase() === String(row.code).toUpperCase());
      });
      if (!exists) {
        ksState.editingEntityLinks.push(row);
        ksRenderEditorEntities();
      }
      var inp = ksEl('ks-entity-input');
      if (inp) inp.value = '';
      ksRenderEntitySuggestions([]);
    });
  }
  // 导入
  bind('ks-import-url', 'click', function () { ksToggleImport('url'); });
  bind('ks-import-file', 'click', function () { ksToggleImport('file'); });
  bind('ks-import-url-go', 'click', ksImportUrlGo);
  bind('ks-import-file-go', 'click', ksImportFileGo);
}

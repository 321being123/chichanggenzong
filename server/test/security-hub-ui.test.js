// 证券全景、套利红点轮询停止、页内评论复用与跨模块跳转前端 UI 回归测试（jsdom）
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

function readPublic(rel) {
  return fs.readFileSync(path.join(__dirname, '../../public', rel), 'utf8');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function run() {
  // 1) 静态检查：bond-valuation.js 不再包含损坏的 data-arg1 setTimeout 字符串
  const bvSrc = readPublic('js/bond-valuation.js');
  assert.ok(!bvSrc.includes("data-arg1=\"'stock-analysis'"), 'bond-valuation.js 损坏的 data-arg1 必须已修复');
  assert.ok(bvSrc.includes('data-act="bondValGotoStockAnalysis"'), 'bond-valuation.js 应使用 bondValGotoStockAnalysis');

  // 1.1) 可转债 stock-analysis 深链恢复：不得再被 !== 'bond' 拦截，统一走 securityAnalysisSelect
  const indexHtml = readPublic('index.html') + '\n' + readPublic('js/views/account-bootstrap.js');
  assert.ok(!/securityAnalysisKind\(stockReqCode\)\s*!==\s*'bond'/.test(indexHtml),
    'stock-analysis 深链不得再排除可转债');
  assert.ok(/securityAnalysisSelect\(stockReqCode\)/.test(indexHtml),
    '股票与可转债深链应统一调用 securityAnalysisSelect');
  assert.ok(!indexHtml.includes("requestedMain = 'bond-safety'"),
    'stock-analysis 转债深链不得再改写到已无分析容器的 bond-safety');

  const dom = new JSDOM(`<!doctype html><html><body>
    <span id="arb-unread-count" hidden></span>
    <button id="arb-badge-pref-btn" hidden></button>
    <div id="security-hub-bar" hidden></div>
    <button id="security-watchlist-toggle" hidden></button>
    <button id="security-write-article-btn" hidden></button>
    <span id="stock-analysis-articles-count">0</span>
    <div id="stock-hub-arbitrage" hidden></div>
    <div id="stock-hub-bonds" hidden></div>
    <div id="stock-hub-articles"></div>
    <div id="bond-hub-arbitrage" hidden></div>
    <div id="bond-hub-articles"></div>
  </body></html>`, { url: 'http://localhost/', runScripts: 'dangerously' });

  const w = dom.window;
  Object.defineProperty(w.document, 'hidden', { value: false, configurable: true });
  w.username = 'alice';
  w.accountIdentity = 'id-alice-1';
  w.escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  w.showToast = () => {};
  // 真实模拟 knowledge 栏目懒加载：首次 ensureSection('knowledge') 时执行 knowledge.js，
  // 不再用空函数 stub 掉 @ 控件本体。
  let knowledgeLoads = 0;
  const ensureSections = [];
  w.LazySections = {
    ensureSection: async (name) => {
      ensureSections.push(name);
      if (name === 'knowledge' && typeof w.ksInitMentionBox !== 'function') {
        knowledgeLoads++;
        w.eval(readPublic('js/knowledge.js'));
      }
    },
    hasSection: () => true,
  };

  let unreadCalls = 0;
  let articleMode = 'ok';
  let hubMode = 'ok';
  let screenCalls = 0;
  const posts = [];
  let commentStatus = 200;
  let articleDeferred = null;

  const hubPayload = (overrides) => Object.assign({
    found: true,
    security: { canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN', currency_code: 'CNY' },
    companySecurities: [
      { canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN', status: 'listed', is_current: true, latest_close: 30, latest_trade_date: '2026-11-25' },
      { canonical_code: '110081.SH', name: '闻泰转债', asset_class: 'convertible_bond', market: 'CN', status: 'listed', is_current: false },
      { canonical_code: '600745.HK', name: '闻泰H', asset_class: 'stock', market: 'HK', status: 'listed', is_current: false },
    ],
    ahPremiumPct: null,
    aPriceDate: '2026-11-24',
    hPriceDate: '2026-11-25',
    fxDate: '2026-11-25',
    fxSource: 'test-fx',
    comparable: false,
    comparableReason: 'A 股与 H 股收盘日不一致',
    relatedBonds: [
      { bond_code: '110081.SH', bond_name: '闻泰转债', price: 112.5, conversion_premium_pct: 40.82, double_low: 153.32, remain_size: 86, safety: '安全', call_status: 'tracking', call_matched_days: 3, call_required_days: 15, revision_status: 'waived', trade_date: '2026-11-25' },
    ],
    relatedArbitrageCases: [
      { case_id: '99', strategy_type: 'a_cash_offer', strategy_label: '要约收购', role: 'target', role_label: '被收购/被合并标的', target_code: '600745.SH', target_name: '闻泰科技', ref_expected_return_pct: 4.5, target_price_as_of: '2026-11-25 14:00', target_price_source: 'quote_cache' },
    ],
    arbitrageTotal: 2,
    stockSelectionStatus: [
      { strategy_code: 'investment_essentials_adapted_v2', strategy_label: '投资要义 V2', period_type: 'week', period_key: 'W:2026-11-21', as_of_date: '2026-11-21', selected: true, slot_no: 5 },
      { strategy_code: 'investment_essentials_adapted_v2', strategy_label: '投资要义 V2', period_type: 'day', period_key: 'D:2026-11-25', as_of_date: '2026-11-25', selected: false },
    ],
    relatedArticles: [{ id: 7, title: '闻泰深度研究', summary: '核心逻辑', author_nickname: '研究员', published_at: '2026-11-26', comment_count: 3, relation_label: '本股' }],
    relatedArticlesTotal: 12,
    relatedArticlesHasMore: true,
    userContext: {
      loggedIn: true, watchlisted: false, canWriteArticle: true,
      positions: {
        accountsCount: 2,
        groups: [
          { canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN', currency_code: 'CNY', quantity: 200, avg_cost: 30, accounts_count: 2, is_current: true },
          { canonical_code: '110081.SH', name: '闻泰转债', asset_class: 'convertible_bond', market: 'CN', currency_code: 'CNY', quantity: 10, avg_cost: 100, accounts_count: 1, is_current: false },
        ],
        totalQuantity: 200, avgCost: 30,
      },
    },
  }, overrides || {});

  w.siteApi = {
    get: async (url) => {
      if (url.includes('/api/arbitrage/unread-count')) {
        unreadCalls++;
        return { ok: true, status: 200, payload: { unreadCount: 0, badgeEnabled: false } };
      }
      if (url.includes('/api/security-hub/') && url.includes('/context')) {
        if (hubMode === 'fail') return { ok: false, status: 500, payload: { error: '全景服务异常' } };
        return { ok: true, status: 200, payload: hubPayload() };
      }
      if (url.includes('/api/stock-selection/screen/stocks/')) {
        screenCalls++;
        return { ok: true, status: 200, payload: { candidate: { code: '600745.SH', name: '闻泰科技', valuationStatus: 'excluded', valuationPassReason: 'PB 过高', rankReady: false, rankBlockReasons: ['估值不通过'], pbPositiveExtremaRatio: 0.91 } } };
      }
      if (/\/api\/knowledge\/articles\/7$/.test(url)) {
        if (articleMode === 'defer') return articleDeferred.promise;
        return { ok: true, status: 200, payload: { id: 7, title: '闻泰深度研究', content: '正文' } };
      }
      if (url.includes('/api/knowledge/articles/7/comments')) {
        return { ok: true, status: 200, payload: [] };
      }
      return { ok: true, status: 200, payload: {} };
    },
    post: async (url, body) => {
      if (url.includes('/comments')) {
        posts.push({ url, body });
        if (commentStatus >= 400) return { ok: false, status: commentStatus, payload: { error: '服务不可用' } };
        return { ok: true, status: 200, payload: { ok: true } };
      }
      return { ok: true, status: 200, payload: { ok: true } };
    },
    put: async () => ({ ok: true, status: 200, payload: { ok: true } }),
    del: async () => ({ ok: true, status: 200, payload: { ok: true } }),
  };

  w.eval(readPublic('js/arbitrage.js'));
  w.eval(readPublic('js/presenters/arbitrage-presenter.js'));
  w.eval(readPublic('js/security-hub.js'));
  w.eval(readPublic('js/presenters/security-hub-presenter.js'));

  // 2) 未登录：不请求、不启动 60s 轮询
  w.username = '';
  w.initArbUnreadBadge();
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(unreadCalls, 0, '未登录不得请求套利未读数');
  assert.strictEqual(w.arbState.unreadTimer, null, '未登录不得启动 60s 轮询');

  // 3) 已登录但偏好关闭：请求一次后立即清理定时器
  w.username = 'alice';
  w.arbState.badgeEnabled = true;
  w.initArbUnreadBadge();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(unreadCalls, 1);
  assert.strictEqual(w.arbState.badgeEnabled, false);
  assert.strictEqual(w.arbState.unreadTimer, null, '关闭红点后必须清理 60s 轮询定时器');
  // 线上反馈 #129：套利页的快捷开关已下线，红点提醒只在「站内通知 → 提醒设置」里控制
  assert.strictEqual(w.document.getElementById('arb-badge-pref-btn').textContent, '', '套利页快捷开关不再渲染文字');

  // 4) 全景渲染：溢价率百分数直显、A/H 不可比、选股周/日双结果、持仓分组、真实总数与查看更多
  await w.securityHubPresenter.loadSecurityHubContext('600745.SH');
  const bar = w.document.getElementById('security-hub-bar');
  assert.strictEqual(bar.hidden, false);
  assert.ok(bar.textContent.includes('A/H 不可比'), 'A/H 错期必须显示不可比');
  // 线上反馈 #127：跨模块信号整行关闭，选股席位/未入选/规则体检入口都不再渲染
  assert.ok(!bar.textContent.includes('跨模块信号'), '跨模块信号行已关闭');
  assert.ok(!bar.textContent.includes('投资要义 V2 · 周正式 第5席'));
  assert.ok(!bar.textContent.includes('未入选最新组合'));
  assert.ok(!bar.textContent.includes('查看选股规则体检'));
  // 线上反馈 #142：本人持仓模块已关闭（顶部快速下拉已包含持仓与自选），仅保留同公司谱系与 A/H 溢价
  assert.ok(!bar.textContent.includes('本人持仓'), '本人持仓行已关闭');
  assert.ok(!bar.querySelector('.hub-position-strip'), '不得再渲染 .hub-position-strip');
  assert.ok(bar.textContent.includes('闻泰科技'), '同公司谱系仍保留');
  assert.ok(bar.textContent.includes('闻泰转债'), '同公司转债谱系仍保留');
  assert.ok(!bar.textContent.includes('共 210'), '不同证券数量不得合并');

  const bondsTable = w.document.getElementById('stock-hub-bonds');
  assert.strictEqual(bondsTable.hidden, false);
  assert.ok(bondsTable.textContent.includes('40.82%'), 'conversion_premium_pct 必须百分数直显');
  assert.ok(!bondsTable.textContent.includes('4082.00%'), '严禁再乘 100');
  assert.strictEqual(w.document.getElementById('stock-analysis-articles-count').textContent, '12', '研究讨论必须用服务端真实总数');

  const articlesEl = w.document.getElementById('stock-hub-articles');
  assert.ok(articlesEl.textContent.includes('查看更多'), '文章列表应提供查看更多');

  // 5) 未入选股按需规则体检：点击后才调用主线实时接口
  assert.strictEqual(screenCalls, 0, '全景加载不得触发实时全市场筛选');
  w.securityHubCheckSelectionRules('600745.SH', 'CN', '2026-11-25');
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(screenCalls, 1);
  const rules = w.document.getElementById('security-hub-rules');
  assert.strictEqual(rules.hidden, false);
  assert.ok(rules.textContent.includes('PB 过高'));
  assert.ok(rules.textContent.includes('排名阻断'));

  // 6) 页内评论：knowledge 未预载时经 ensureSection 真实拉起 @ 控件；首部空格仍保留 @；
  //    boxKey 与知识库 'main' 隔离；待确认草稿按 accountIdentity 归属
  await w.securityHubPresenter.openInlineArticle(7, 'stock-hub-articles');
  let reader = w.document.getElementById('stock-hub-articles-reader-7');
  assert.ok(reader && reader.hidden === false, '页内阅读区应展开');
  assert.ok(ensureSections.includes('knowledge'), '页内评论前应先确保 knowledge 栏目加载');
  assert.strictEqual(knowledgeLoads, 1, 'knowledge.js 应被真实执行一次');
  assert.strictEqual(typeof w.ksInitMentionBox, 'function', 'ensureSection 后 @ 控件必须可用');
  assert.strictEqual(typeof w.ksReadMentions, 'function');

  // 知识库自己的 'main' 盒与页内评论并存，页内评论不得覆盖它
  const ksTa = w.document.createElement('textarea');
  const ksPanel = w.document.createElement('div');
  const ksChips = w.document.createElement('div');
  w.document.body.appendChild(ksTa);
  w.document.body.appendChild(ksPanel);
  w.document.body.appendChild(ksChips);
  const bob = { subjectId: 'u-bob', nickname: 'bob', username: 'bob' };
  w.ksInitMentionBox('main', ksTa, ksPanel, ksChips);
  ksTa.value = '@b';
  ksTa.selectionStart = ksTa.selectionEnd = 2;
  w.ksMentionInput('main');
  w.ksApplyMention('main', bob);

  const mainBoxKey = 'hub-stock-hub-articles-7-main';
  assert.ok(mainBoxKey !== 'main', '页内评论必须使用带栏目/文章作用域的 boxKey');
  assert.ok(w.document.getElementById('hub-mentions-' + mainBoxKey), '页内评论 @ 面板应使用唯一 DOM id');
  const hubTa = w.document.getElementById('hub-comment-main-stock-hub-articles-7');
  assert.ok(hubTa, '页内评论输入框应存在');
  hubTa.value = '  @b';
  hubTa.selectionStart = hubTa.selectionEnd = 4;
  w.ksMentionInput(mainBoxKey);
  w.ksApplyMention(mainBoxKey, bob);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.ksReadMentions(mainBoxKey, '@bob 看好', 2))),
    [{ subjectId: 'u-bob', text: '@bob', start: 0, end: 4 }],
    '正文首部有空格时必须按 leading 平移 @ 区间');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.ksReadMentions('main', '@bob ', 0))),
    [{ subjectId: 'u-bob', text: '@bob', start: 0, end: 4 }],
    '页内评论 boxKey 不得覆盖知识库 main 盒');

  commentStatus = 503;
  const ok1 = await w.securityHubPresenter.submitInlineComment(7, null, '  @bob 看好', 'stock-hub-articles', mainBoxKey);
  assert.strictEqual(ok1, false);
  assert.strictEqual(posts.length, 1);
  const firstId = posts[0].body.client_request_id;
  assert.ok(firstId, '首次提交必须带 client_request_id');
  assert.strictEqual(posts[0].body.content, '@bob 看好', '提交正文应去掉首部空白');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(posts[0].body.mentions)),
    [{ subjectId: 'u-bob', text: '@bob', start: 0, end: 4 }],
    '首部有空格时 @ 区间必须随提交携带');
  assert.ok(w.securityHubPresenter.getPending(7, null), '503 后必须保留待确认记录');
  let localPendingKeys = 0;
  for (let i = 0; i < w.localStorage.length; i++) {
    if (String(w.localStorage.key(i) || '').indexOf('site_pending_comment') === 0) localPendingKeys++;
  }
  assert.strictEqual(localPendingKeys, 0, '待确认草稿不得再写入 localStorage');
  const persisted = JSON.parse(w.sessionStorage.getItem('security-hub-pending-comments') || '{}');
  assert.ok(Object.keys(persisted).some(k => k.indexOf('u:alice|id:id-alice-1|7|') === 0),
    '身份可确认时待确认草稿应写入 sessionStorage 并带 accountIdentity');

  // 同名删号重注册：用户名不变、accountIdentity 变化后不得读取旧账号草稿
  w.accountIdentity = 'id-alice-recreated';
  assert.strictEqual(w.securityHubPresenter.getPending(7, null), null,
    '同名新账号不得读取旧账号的待确认草稿');
  assert.strictEqual(await w.securityHubPresenter.retryPendingComment(7, null, 'stock-hub-articles'), false,
    '同名新账号不得原样重试旧账号草稿');
  w.accountIdentity = 'id-alice-1';
  assert.ok(w.securityHubPresenter.getPending(7, null), '恢复原身份后仍应看到自己的待确认草稿');

  commentStatus = 200;
  const ok2 = await w.securityHubPresenter.submitInlineComment(7, null, '  @bob 看好', 'stock-hub-articles', mainBoxKey);
  assert.strictEqual(ok2, true);
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[1].body.client_request_id, firstId, '5xx 后重试必须沿用同一编号');

  // 7) 收起文章后迟到响应不得重新展开
  w.securityHubPresenter.closeInlineArticle('stock-hub-articles');
  assert.strictEqual(w.securityHubPresenter.state.inlineOpen, false);
  articleMode = 'defer';
  articleDeferred = deferred();
  const pendingOpen = w.securityHubPresenter.openInlineArticle(7, 'stock-hub-articles');
  w.securityHubPresenter.closeInlineArticle('stock-hub-articles');
  articleDeferred.resolve({ ok: true, status: 200, payload: { id: 7, title: '迟到文章', content: '迟到的正文' } });
  await pendingOpen;
  reader = w.document.getElementById('stock-hub-articles-reader-7');
  assert.ok(reader.hidden === true || !reader.textContent.includes('迟到的正文'), '收起后迟到响应不得重新展开阅读区');

  // 8) 切换账号后迟到响应丢弃
  articleMode = 'defer';
  articleDeferred = deferred();
  const pendingOpen2 = w.securityHubPresenter.openInlineArticle(7, 'stock-hub-articles');
  w.username = 'bob';
  articleDeferred.resolve({ ok: true, status: 200, payload: { id: 7, title: '跨账号文章', content: '不应显示' } });
  await pendingOpen2;
  reader = w.document.getElementById('stock-hub-articles-reader-7');
  assert.ok(reader.hidden === true || !reader.textContent.includes('不应显示'), '切换账号后迟到响应必须丢弃');
  w.username = 'alice';

  // 9) 全景加载失败：显示失败提示与重试；重试成功后恢复渲染
  hubMode = 'fail';
  await w.securityHubPresenter.loadSecurityHubContext('600745.SH');
  assert.ok(bar.textContent.includes('全景服务异常'));
  assert.ok(bar.textContent.includes('重试'));
  hubMode = 'ok';
  w.securityHubRetry();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(bar.textContent.includes('同公司谱系'), '重试成功后应恢复全景内容');

  // 清理定时器避免挂起
  w.resetArbUnreadAccount();
  if (w.arbState.unreadTimer) clearInterval(w.arbState.unreadTimer);
  console.log('PASS security-hub-ui.test.js');
}

run().catch(e => {
  console.error('FAIL security-hub-ui.test.js:', e);
  process.exit(1);
});

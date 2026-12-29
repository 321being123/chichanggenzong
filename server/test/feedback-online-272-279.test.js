// @test-tier: pure
// 线上反馈 #272–#279 全栈跨层回归测试：
// 覆盖微信分享页目录宽度、编辑器工具栏位置与版心宽度、转债研究讨论页签、证券分析工具栏按钮高度、
// 打新历史统一翻页控件、系统健康路由中文描述（含后端路由归并）及 Toast 底部偏上定位。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

const ROOT_DIR = path.resolve(__dirname, '../..');
const readPublic = (rel) => fs.readFileSync(path.join(ROOT_DIR, 'public', rel), 'utf8');

async function main() {
  const results = [];
  async function run(name, fn) {
    try {
      await fn();
      results.push(['PASS', name]);
      console.log('PASS', name);
    } catch (err) {
      results.push(['FAIL', name, err]);
      console.error('FAIL', name, err);
    }
  }

  // 1. #272 分享阅读页（微信内置浏览器）目录列锁死 220px，避免长标题撑宽目录挤扁正文
  await run('1. #272 分享阅读页目录宽度固定 220px 且不挤压正文', async () => {
    const shareHtml = readPublic('share-knowledge.html');
    const token = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
    const longTitle = '六福集团（2026年12月13日）：5倍PE、市值跌破流动净资产，金价回撤后的黄金坑还是周期陷阱？这是一段非常长的标题用于测试是否撑爆Flex布局';
    const app = express();
    app.get('/api/knowledge/share/:token', (req, res) => {
      assert.strictEqual(req.params.token, token);
      res.json({
        id: 29,
        title: longTitle,
        category_name: '证券分析',
        author_nickname: '存在',
        published_at: '2026-12-13T08:56:55.000Z',
        view_count: 10,
        entity_links: [{ entity_type: 'stock', code: '00590.HK', name: '六福集团' }],
        content: '# ' + longTitle + '\n\n## 一、核心财务指标\n\n正文内容。',
      });
    });
    app.get('/api/knowledge/articles/:id/comments', (_req, res) => res.json([]));
    app.get('/api/me', (_req, res) => res.json({ username: '' }));

    await withExpressBridge(app, async ({ baseUrl, fetch: bridgeFetch }) => {
      const env = bootFrontendEnv({
        url: baseUrl + '/share-knowledge.html?token=' + token,
        html: shareHtml,
        fetch: bridgeFetch,
        styles: ['shared/style.css', 'css/admin-shell.css', 'css/position-compare.css', 'vendor/cunzaimarkdown/reader.css', 'css/knowledge.css', 'css/knowledge-editor.css'],
        scripts: [
          'vendor/cunzaimarkdown/katex-mathml.iife.min.js',
          'vendor/cunzaimarkdown/reader.iife.min.js',
          'shared/dialog.js',
          'js/api/client.js',
        ],
      });
      try {
        // 执行 share-knowledge.html 内联主脚本以走真实渲染链
        const inlineMatch = shareHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
        assert.ok(inlineMatch, 'share-knowledge.html 必须存在主脚本');
        env.window.eval(inlineMatch[1]);
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const cf = env.document.getElementById('s-comment-form');
          const ow = env.document.getElementById('s-outline-wrap');
          if (cf && cf.innerHTML.trim() && ow && !ow.classList.contains('hidden')) break;
          await new Promise((r) => setTimeout(r, 20));
        }

        const doc = env.document;
        const outlineWrap = doc.getElementById('s-outline-wrap');
        const articleEl = doc.querySelector('.share-read-body .ks-article');
        assert.strictEqual(outlineWrap.classList.contains('hidden'), false, '有标题时目录必须显示');
        const outlineCs = env.window.getComputedStyle(outlineWrap);
        const articleCs = env.window.getComputedStyle(articleEl);
        assert.strictEqual(outlineCs.width, '220px', '#272 桌面分享页目录必须锁死 width: 220px');
        assert.strictEqual(outlineCs.maxWidth, '220px', '#272 桌面分享页目录必须锁死 max-width: 220px');
        assert.ok(outlineCs.minWidth === '0' || outlineCs.minWidth === '0px', '#272 目录必须设置 min-width: 0 防止 nowrap 撑爆');
        assert.strictEqual(outlineCs.overflowX, 'hidden', '#272 目录必须设置 overflow-x: hidden');
        assert.ok(articleCs.minWidth === '0' || articleCs.minWidth === '0px', '#272 正文列必须允许收缩且不被挤压');
        assert.strictEqual(articleCs.flexBasis, '0%', '#272 正文列应使用 flex-basis: 0% 均分剩余宽度');
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  // 2. #273 编辑器模式切换与更多工具放在编辑工具栏右侧（而非顶部保存栏），且无重复三点按钮
  //    #274 写文章页对齐全站 1240px 顶栏版心，全屏模式下再放开全宽
  await run('2. #273/#274 编辑器模式/更多工具落入编辑工具栏右侧且写文章页对齐 1240px 版心', async () => {
    const indexHtml = readPublic('index.html');
    const knowledgeSlice = indexHtml.slice(
      indexHtml.indexOf('<div class="main-page" id="main-knowledge">'),
      indexHtml.indexOf('<div class="main-page" id="main-stock-analysis">')
    );
    let capturedCreateOpts = null;
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body>' + knowledgeSlice + '</body></html>',
      styles: ['shared/style.css', 'css/admin-shell.css', 'css/position-compare.css', 'css/knowledge.css', 'css/knowledge-editor.css'],
      scripts: ['js/api/client.js', 'js/presenters/knowledge-presenter.js', 'js/knowledge.js'],
      globals: {
        ksState: { categories: [], articles: [], editor: null, editorReady: null, canWrite: true },
        SiteEditorVendor: {},
        MdRoundtrip: {},
        SiteMarkdownEditor: {
          create(host, opts) {
            capturedCreateOpts = opts;
            const seHost = host.ownerDocument.createElement('div');
            seHost.className = 'se-host';
            const tb = host.ownerDocument.createElement('div');
            tb.className = 'se-toolbar';
            tb.innerHTML = '<div class="se-tb-group"><button type="button" class="se-tb-btn">B</button></div>';
            if (!(opts && opts.toolbar && Array.isArray(opts.toolbar.hideActions) && opts.toolbar.hideActions.includes('more'))) {
              const dupMore = host.ownerDocument.createElement('div');
              dupMore.className = 'se-tb-right';
              dupMore.innerHTML = '<button type="button" class="se-more-trigger" data-se-more-trigger="1">...</button>';
              tb.appendChild(dupMore);
            }
            seHost.appendChild(tb);
            host.appendChild(seHost);
            return {
              getMode: () => 'wysiwyg',
              setMode: () => {},
              getValue: () => '',
              setValue: () => {},
              getChangeSeq: () => 0,
              markSavedAt: () => {},
              isDirty: () => false,
              isComposing: () => false,
              extractHeadings: () => [],
              focus: () => {},
            };
          },
        },
      },
    });
    try {
      const doc = env.document;
      const page = doc.querySelector('.ks-page');
      page.setAttribute('data-view', 'edit');
      doc.getElementById('ks-edit-view').classList.remove('hidden');

      // #274 版心对齐检查
      assert.strictEqual(env.window.getComputedStyle(page).maxWidth, '1240px', '#274 写文章页必须与全站 1240px 顶栏对齐');
      const canvasCs = env.window.getComputedStyle(doc.querySelector('.ks-studio-canvas'));
      assert.ok(canvasCs.minWidth === '0' || canvasCs.minWidth === '0px');
      assert.strictEqual(canvasCs.flexBasis, '0%');
      doc.body.classList.add('is-editor-fullscreen');
      assert.strictEqual(env.window.getComputedStyle(page).maxWidth, 'none', '全屏专注模式应放开全宽');
      doc.body.classList.remove('is-editor-fullscreen');

      // #273 顶部保存栏不再包含模式切换与更多工具
      const topbar = doc.querySelector('.ks-studio-topbar');
      assert.strictEqual(topbar.querySelector('#ks-mode-switch'), null, '#273 模式切换不得再放在顶部保存栏');
      assert.strictEqual(topbar.querySelector('#ks-studio-more-wrap'), null, '#273 更多工具按钮不得再放在顶部保存栏');

      env.window.initKnowledgeEvents();
      await env.window.ksEnsureEditor();

      assert.ok(capturedCreateOpts && capturedCreateOpts.toolbar && capturedCreateOpts.toolbar.hideActions.includes('more'),
        '#273 必须隐藏 cunzaimarkdown 自带的重复三点按钮');
      const seToolbar = doc.querySelector('#ks-editor .se-toolbar');
      const seHost = doc.querySelector('#ks-editor .se-host');
      assert.ok(seToolbar, '编辑器工具栏必须已挂载');
      assert.strictEqual(seToolbar.querySelector('[data-se-more-trigger]'), null, '不得出现第二个重复三点按钮');
      assert.strictEqual(seToolbar.querySelector('#ks-mode-switch'), null, '#283 模式切换应收入三个点菜单而非平铺在工具栏');
      assert.ok(seToolbar.querySelector('#ks-studio-more-btn'), '#273 更多工具按钮必须挂载进编辑器工具栏右侧');
      const moreMenu = doc.getElementById('ks-studio-more-menu');
      assert.strictEqual(moreMenu.parentElement, seHost, '下拉菜单应挂载在 .se-host 下避免被工具栏横向滚动裁剪');
      assert.ok(moreMenu.querySelector('#ks-mode-switch'), '#283 模式切换必须收进三个点菜单');
      assert.ok(topbar.querySelector('.ks-edit-actions #ks-import-url'), '#284 导入链接应放到发布文章顶栏');
      assert.ok(topbar.querySelector('.ks-edit-actions #ks-import-file'), '#284 导入文件应放到发布文章顶栏');

      // 点击工具栏上的三点按钮展开下拉菜单并触发大纲切换
      const moreBtn = doc.getElementById('ks-studio-more-btn');
      const outlineBtn = doc.getElementById('ks-studio-outline-toggle');
      const outlineWrap = doc.getElementById('ks-studio-outline-wrap');
      userEvents.click(env.window, moreBtn);
      assert.strictEqual(moreMenu.classList.contains('hidden'), false, '点击工具栏更多按钮应展开菜单');
      // 菜单内点击选项不应提前被 outside-click 关掉，执行后应生效并自动收起
      userEvents.click(env.window, outlineBtn);
      assert.strictEqual(outlineWrap.classList.contains('hidden'), true, '应能切换右侧大纲显隐');
      assert.strictEqual(moreMenu.classList.contains('hidden'), true, '点击菜单项后应收起菜单');
    } finally {
      env.close();
    }
  });

  // 3. #275 可转债研究讨论放到上方以标签页切换 + #276 证券分析工具栏按钮高度与输入框一致
  await run('3. #275/#276 可转债上方研究讨论标签切换且工具栏按钮高度统一 36px', async () => {
    const indexHtml = readPublic('index.html');
    const saSlice = indexHtml.slice(
      indexHtml.indexOf('<div class="main-page" id="main-stock-analysis">'),
      indexHtml.indexOf('<!-- 股票筛选（一级页')
    );
    const app = express();
    app.get('/api/bond-analysis/:code', (req, res) => {
      res.json({
        ts_code: req.params.code,
        name: '豪能转债',
        stock_code: '603809.SH',
        stock_name: '豪能股份',
        as_of: '2026-12-15',
        quote: { bond_price: 120.5, bond_change_pct: 1.2, stock_price: 15.6 },
        basic: { convert_price: 12.5, convert_value: 124.8, convert_premium: -3.45 },
        terms: {},
        safety: { rating: '低风险' },
        bond: {},
        option: {},
        stock: {},
        credit: {},
        history: { price_changes: [], no_revision: [] },
        rating_history: [],
        data_status: {},
      });
    });
    app.get('/api/security-hub/:code/context', (req, res) => {
      res.json({
        found: true,
        security: { canonical_code: req.params.code, name: '豪能转债', asset_class: 'convertible_bond', market: 'CN', currency_code: 'CNY' },
        companySecurities: [],
        relatedArbitrageCases: [],
        relatedArticles: [
          { id: 101, title: '豪能转债条款拆解', summary: '强赎与下修观察', author_nickname: '存在', published_at: '2026-12-14', comment_count: 1, relation_label: '本债' },
          { id: 102, title: '豪能股份业绩简评', summary: '主业增速跟踪', author_nickname: '存在', published_at: '2026-12-13', comment_count: 0, relation_label: '正股' },
        ],
        relatedArticlesTotal: 2,
        relatedArticlesHasMore: false,
        userContext: { loggedIn: true, watchlisted: false, canWriteArticle: true },
      });
    });

    await withExpressBridge(app, async ({ baseUrl, fetch: bridgeFetch }) => {
      const env = bootFrontendEnv({
        url: baseUrl + '/?main=stock-analysis&code=113691.SH',
        html: '<!DOCTYPE html><html><body>' + saSlice + '</body></html>',
        fetch: bridgeFetch,
        styles: ['shared/style.css', 'css/admin-shell.css', 'css/position-compare.css', 'css/stock-analysis.css'],
        scripts: [
          'shared/ui-actions.js',
          'js/api/client.js',
          'js/presenters/bond-analysis-presenter.js',
          'js/bond-analysis.js',
          'js/presenters/security-hub-presenter.js',
          'js/security-hub.js',
        ],
        globals: {
          username: 'daicunzai',
          escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
          showToast: () => {},
          stockAnalysisSetMessage: () => {},
          stockAnalysisMoney: (v) => String(v || '--'),
          switchMain: () => {},
          securityAnalysisLoadList: async () => {},
        },
      });
      try {
        const doc = env.document;
        // #276 工具栏下拉、输入框与按钮高度一致（36px）
        const selectCs = env.window.getComputedStyle(doc.getElementById('security-analysis-select'));
        const inputCs = env.window.getComputedStyle(doc.getElementById('stock-analysis-code'));
        const submitBtnCs = env.window.getComputedStyle(doc.querySelector('[data-act="securityAnalysisSubmit"]'));
        const refreshBtnCs = env.window.getComputedStyle(doc.getElementById('stock-analysis-refresh'));
        assert.strictEqual(selectCs.height, '36px', '#276 下拉框高度应为 36px');
        assert.strictEqual(inputCs.height, '36px', '#276 搜索框高度应为 36px');
        assert.strictEqual(submitBtnCs.height, '36px', '#276 开始分析按钮高度须与输入框一致为 36px');
        assert.strictEqual(refreshBtnCs.height, '36px', '#276 刷新数据按钮高度须与输入框一致为 36px');

        // #275 选择转债 113691.SH 后，上方标签页出现并显示研究讨论篇数
        await env.window.securityAnalysisSelect('113691.SH');
        const waitDeadline = Date.now() + 2500;
        while (Date.now() < waitDeadline) {
          const cnt = doc.getElementById('bond-analysis-articles-count');
          const rbtn = doc.getElementById('stock-analysis-refresh');
          if (cnt && cnt.textContent === '2' && rbtn && !rbtn.disabled) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await new Promise((r) => setTimeout(r, 30));

        const bondAnalysisTab = doc.getElementById('bond-analysis-view-analysis');
        const bondArticlesTab = doc.getElementById('bond-analysis-view-articles');
        const bondCount = doc.getElementById('bond-analysis-articles-count');
        const bondAnalysisPane = doc.getElementById('bond-analysis-analysis-pane');
        const bondArticlesPane = doc.getElementById('bond-analysis-articles-pane');
        assert.strictEqual(bondCount.textContent, '2', '#275 转债研究讨论标签应显示篇数 2');
        assert.strictEqual(bondAnalysisTab.classList.contains('selected'), true, '默认选中可转债分析页签');
        assert.strictEqual(env.window.getComputedStyle(bondArticlesPane).display, 'none', '默认隐藏研究讨论面板');

        // 切换到研究讨论页签
        userEvents.click(env.window, bondArticlesTab);
        assert.strictEqual(bondArticlesTab.classList.contains('selected'), true, '点击后应激活研究讨论页签');
        assert.strictEqual(bondArticlesTab.getAttribute('aria-selected'), 'true');
        assert.strictEqual(env.window.getComputedStyle(bondAnalysisPane).display, 'none', '切到研究讨论后应隐藏可转债详情面板');
        assert.notStrictEqual(env.window.getComputedStyle(bondArticlesPane).display, 'none', '研究讨论面板应可见');
        assert.ok(doc.getElementById('bond-hub-articles').textContent.includes('豪能转债条款拆解'), '研究讨论列表应渲染转债分析文章');

        // 切回可转债分析页签
        userEvents.click(env.window, bondAnalysisTab);
        assert.strictEqual(bondAnalysisTab.classList.contains('selected'), true);
        assert.strictEqual(env.window.getComputedStyle(bondArticlesPane).display, 'none');
        assert.notStrictEqual(env.window.getComputedStyle(bondAnalysisPane).display, 'none');
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  // 4. #277 打新历史分页控件与全站 .earnings-pager 保持一致
  await run('4. #277 打新历史列表复用全站 .earnings-pager 分页控件且首页/上一页/下一页/尾页/跳转有效', async () => {
    const requestedOffsets = [];
    const app = express();
    app.get('/api/ipo/history', (req, res) => {
      const offset = Number(req.query.offset) || 0;
      requestedOffsets.push(offset);
      res.json({
        type: 'stock',
        total: 405,
        rows: [{ code: '688001.SH', name: '测试新股', list_date: '2026-12-10' }],
      });
    });

    await withExpressBridge(app, async ({ baseUrl, fetch: bridgeFetch }) => {
      const env = bootFrontendEnv({
        url: baseUrl + '/?main=ipo',
        html: '<!DOCTYPE html><html><body><button id="ipo-refresh-history"></button><div id="ipo-history"></div></body></html>',
        fetch: bridgeFetch,
        styles: ['shared/style.css', 'css/admin-shell.css', 'css/position-compare.css'],
        scripts: ['shared/ui-actions.js', 'js/api/client.js', 'js/presenters/ipo-presenter.js', 'js/ipo.js'],
        globals: {
          escapeHtml: (s) => String(s == null ? '' : s),
          ipoRenderHistory: (_t, rows) => '<div class="biz-table-scroll"><table class="biz-table"><tbody><tr><td>' + rows.length + '</td></tr></tbody></table></div>',
          showToast: () => {},
        },
      });
      try {
        await env.window.ipoLoadHistoryPage('stock', 0, '1');
        const doc = env.document;
        const pager = doc.querySelector('#ipo-history .earnings-pager.ipo-history-pagination');
        assert.ok(pager, '#277 打新历史必须使用统一的 .earnings-pager 分页栏');
        assert.strictEqual(pager.querySelectorAll('button.btn.btn-sm.btn-outline').length, 5, '应包含 首页/上一页/下一页/尾页/跳转 五个统一样式按钮');
        assert.ok(pager.querySelector('.pager-info').textContent.includes('第 1 / 3 页'), '应展示当前页/总页数');
        assert.ok(pager.querySelector('.pager-info').textContent.includes('共 405 条'), '应展示总条数');

        // 点击下一页 -> offset=200
        const nextBtn = Array.from(pager.querySelectorAll('button')).find((b) => b.textContent.trim() === '下一页');
        userEvents.click(env.window, nextBtn);
        await new Promise((r) => setTimeout(r, 60));
        assert.strictEqual(requestedOffsets[requestedOffsets.length - 1], 200, '点击下一页应请求 offset=200');
        assert.ok(doc.querySelector('#ipo-history .pager-info').textContent.includes('第 2 / 3 页'));

        // 输入页码 3 点跳转 -> offset=400
        const jumpInput = doc.getElementById('ipo-history-jump-input');
        jumpInput.value = '3';
        const jumpBtn = Array.from(doc.querySelectorAll('#ipo-history .earnings-pager button')).find((b) => b.textContent.trim() === '跳转');
        userEvents.click(env.window, jumpBtn);
        await new Promise((r) => setTimeout(r, 60));
        assert.strictEqual(requestedOffsets[requestedOffsets.length - 1], 400, '跳转第 3 页应请求 offset=400');
        assert.ok(doc.querySelector('#ipo-history .pager-info').textContent.includes('第 3 / 3 页'));
      } finally {
        env.close();
      }
    });
  });

  // 5. #278 系统健康路由描述中文明确表达（含后端全路径保留与历史脱敏路由兼容）
  await run('5. #278 系统健康后端保留完整前缀排除后台路径、前端全部中文描述', async () => {
    const siteAnalytics = require('../services/siteAnalytics');
    // 模拟 Express 子路由挂在 /api 与 /api/admin 下，验证不再丢失 baseUrl
    const recorded = [];
    const app = express();
    const adminRouter = express.Router();
    adminRouter.get('/analytics/retention', (req, res) => {
      recorded.push(siteAnalytics.recordAppRequest(req, res, Date.now() - 5));
      res.json({ ok: true });
    });
    const apiRouter = express.Router();
    apiRouter.get('/market-state', (req, res) => {
      recorded.push(siteAnalytics.recordAppRequest(req, res, Date.now() - 5));
      res.json({ ok: true });
    });
    apiRouter.put('/nav/:date', (req, res) => {
      recorded.push(siteAnalytics.recordAppRequest(req, res, Date.now() - 5));
      res.json({ ok: true });
    });
    apiRouter.get('/data/:account', (req, res) => {
      recorded.push(siteAnalytics.recordAppRequest(req, res, Date.now() - 5));
      res.json({ ok: true });
    });
    app.use('/api/admin', adminRouter);
    app.use('/api', apiRouter);
    app.use((req, res) => {
      res.status(404);
      recorded.push(siteAnalytics.recordAppRequest(req, res, Date.now() - 5));
      res.end('not found');
    });

    await withExpressBridge(app, async ({ baseUrl }) => {
      // 触发真实 HTTP 请求检验 req.baseUrl + req.path 路径保留
      await fetch(baseUrl + '/api/admin/analytics/retention');
      await fetch(baseUrl + '/api/market-state');
      await fetch(baseUrl + '/api/nav/2026-12-15', { method: 'PUT' });
      await fetch(baseUrl + '/api/data/' + encodeURIComponent('本人账户'));
      await fetch(baseUrl + '/.env');
    });
    assert.strictEqual(recorded[0], null, '/api/admin/analytics/retention 必须被管理端排除');
    assert.deepStrictEqual(recorded[1], { routeKey: '/api/market-state', requestKind: 'api' });
    assert.deepStrictEqual(recorded[2], { routeKey: '/api/nav/:date', requestKind: 'api' });
    assert.deepStrictEqual(recorded[3], { routeKey: '/api/data/:account', requestKind: 'api' });
    assert.deepStrictEqual(recorded[4], { routeKey: '__not_found__', requestKind: 'unknown' });

    // 加载真实 admin-analytics.js 检验所有历史残缺路由与新完整路由的中文描述
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body><section id="view-system-health"></section></body></html>',
      scripts: ['shared/analytics-catalog.js', 'js/admin-analytics.js'],
    });
    try {
      const label = env.window.analyticsRouteLabel;
      const samples = [
        ['__event_loop__', '主程序响应流畅度'],
        ['/', '主站首页'],
        ['/analytics/retention', '留存分析'],
        ['/analytics/funnels', '转化漏斗'],
        ['/analytics/traffic', '流量统计'],
        ['/analytics/behavior', '行为轨迹'],
        ['/analytics/overview', '全站概览'],
        ['/nav/2026-12-15', '账户净值记录'],
        ['/api/nav/:date', '账户净值记录'],
        ['/analytics/features', '功能使用'],
        ['/market-state', '交易时段状态'],
        ['/api/market-state', '交易时段状态'],
        ['/quotes', '持仓实时行情'],
        ['/data/%E6%9C%AC%E4%BA%BA%E8%B4%A6%E6%88%B7', '账户持仓与交易数据'],
        ['/.env', '无效扫描探测请求'],
      ];
      for (const [route, expectedPart] of samples) {
        const text = label(route);
        assert.ok(!text.startsWith('页面路由（'), `路由 ${route} 不得再回退为模糊的「页面路由」: ${text}`);
        assert.ok(text.includes(expectedPart), `路由 ${route} 中文描述应包含「${expectedPart}」，实际为「${text}」`);
      }
    } finally {
      env.close();
    }
  });

  // 6. #279 Toast 提示放回下方偏高位置，不再挡在屏幕正中
  await run('6. #279 Toast 提示定位在底部偏高位置（bottom: 84px, top: auto）不挡正文', async () => {
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body><div class="toast show" id="toast">行情刷新完成</div></body></html>',
      styles: ['shared/style.css', 'css/admin-shell.css', 'css/position-compare.css'],
    });
    try {
      const cs = env.window.getComputedStyle(env.document.getElementById('toast'));
      assert.strictEqual(cs.top, 'auto', '#279 Toast top 应为 auto');
      assert.strictEqual(cs.bottom, '84px', '#279 Toast 应定位在下方偏上 bottom: 84px');
      assert.strictEqual(cs.left, '50%');
      assert.strictEqual(cs.transform, 'translateX(-50%)');
    } finally {
      env.close();
    }
  });

  const failed = results.filter((r) => r[0] === 'FAIL');
  console.log(`\n反馈 #272–#279 跨层回归：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

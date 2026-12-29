'use strict';

/**
 * 线上反馈 #247–#265 跨层接缝与行为回归测试（零数据库快速并行套）。
 *
 * 覆盖范围：
 *   1. #247 + #248 + #258 + #259：弱提示居中 + 全站一级页面顶距统一 16px + IPO 顶部去多余外边距
 *   2. #249 + #260：同步产物 cunzaimarkdown v1.0.24 待办居中 + 个人中心弹窗复选框不被编辑器 CSS 污染
 *   3. #250：格雷厄姆净流动资产按总负债 (CA - TL > MC) 判定 + 前端负债合计列 + 预热覆盖格雷厄姆
 *   4. #251 + #252 + #253 + #254：知识分享全部分类按最新发布时间排序、精简页头计数、返回研究讨论、阅读页吸顶折叠
 *   5. #255 + #256 + #257：上市可转债导出自动同步未点筛选的草稿条件、空结果阻断、紧凑工具栏与去重刷新按钮
 *   6. #261：外部发文密钥去除「语雀」字样 + AES-256-GCM 加密复制服务契约（所有者/越权/吊销/过期/历史无密文）
 *   7. #262：持仓智能导入未识别行状态列内联删除与一键删除未识别项
 *   8. #263 + #264：在线课程后台侧边栏下拉防溢出 + 去除音频PPT视口「2K 无损高清 · 点击放大」文案
 *   9. #265：市场周期新增十年期国债收益率 CN10Y 卡片、6 列收窄卡片、时间说明移至标题后、收益率分位图隐藏 PE/PB
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

const ROOT_DIR = path.resolve(__dirname, '..', '..');

async function main() {
  const results = [];
  async function run(name, fn) {
    try {
      await fn();
      results.push(['PASS', name]);
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      results.push(['FAIL', name, err]);
      console.error(`  [FAIL] ${name} :: ${err && err.message ? err.message : err}`);
    }
  }

  console.log('=== 线上反馈 #247–#265 跨层接缝与行为回归 ===');

  await run('1. #247+#248+#258+#259 弱提示居中、全站一级页面顶距统一及 IPO 顶部去多余空隙', async () => {
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><head></head><body>'
        + '<div id="toast" class="toast show">已复制</div>'
        + '<div class="main-page active" id="main-home"><div class="home-dashboard-shell"><section class="home-section">首块</section></div></div>'
        + '<div class="main-page" id="main-profile"></div>'
        + '<div class="pc-page"></div>'
        + '<div class="crs-shell" id="crs-front"></div>'
        + '<div class="crs-shell crs-shell--admin" id="crs-admin"></div>'
        + '<div class="ks-page"></div>'
        + '<div class="hr-page"></div>'
        + '<div id="ipo-advice"></div>'
        + '</body></html>',
      styles: ['shared/style.css', 'css/admin-shell.css', 'css/position-compare.css', 'css/courses.css', 'css/knowledge.css', 'css/knowledge-editor.css', 'css/holdings-review.css'],
      scripts: ['js/ipo.js'],
      globals: {
        escapeHtml: (s) => String(s == null ? '' : s),
        ipoState: {
          rows: [],
          adviceRows: [
            { code: '123456', name: '测试转债', market: '深市', status: '待申购', advice: '建议申购', reason: '估值合理' },
          ],
          tab: 'advice',
          loading: false,
        },
      },
    });
    try {
      const cs = (sel) => env.window.getComputedStyle(env.document.querySelector(sel));
      const toastCs = cs('#toast');
      assert.strictEqual(toastCs.top, 'auto', '#279 Toast 不得居中遮挡正文（top 必须为 auto）');
      assert.strictEqual(toastCs.bottom, '84px', '#279 Toast 必须固定在下方偏上位置（bottom: 84px）');
      assert.strictEqual(toastCs.left, '50%', '#279 Toast 必须水平居中 left:50%');
      assert.strictEqual(toastCs.transform, 'translateX(-50%)', '#279 Toast 必须使用 translateX(-50%)');

      // #248/#258 全站一级页面顶部 padding 统一为 var(--section-gap)（16px）
      assert.strictEqual(cs('#main-home .home-dashboard-shell > .home-section:first-child').marginTop, '0px', '#248 首页首模块顶距不得叠加 28px');
      const cssAll = [
        fs.readFileSync(path.join(ROOT_DIR, 'public/shared/style.css'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT_DIR, 'public/css/admin-shell.css'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT_DIR, 'public/css/position-compare.css'), 'utf8'),
        fs.readFileSync(path.join(ROOT_DIR, 'public/css/courses.css'), 'utf8'),
        fs.readFileSync(path.join(ROOT_DIR, 'public/css/knowledge.css'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT_DIR, 'public/css/knowledge-editor.css'), 'utf8'),
        fs.readFileSync(path.join(ROOT_DIR, 'public/css/holdings-review.css'), 'utf8'),
      ].join('\n');
      assert.match(cssAll, /#main-home,\s*#main-profile\s*\{[^}]*padding:\s*var\(--section-gap\)/, '#main-home/#main-profile 顶部留白应统一为 var(--section-gap)');
      assert.match(cssAll, /\.pc-page\s*\{[^}]*padding:\s*var\(--section-gap\)/, '.pc-page 顶部留白应统一为 var(--section-gap)');
      assert.match(cssAll, /\.crs-shell\s*\{[^}]*padding:\s*var\(--section-gap,\s*16px\)/, '#258 .crs-shell 顶部留白应统一为 var(--section-gap, 16px)');
      assert.match(cssAll, /\.ks-page\s*\{[^}]*padding:\s*var\(--section-gap,\s*16px\)/, '.ks-page 顶部留白应统一为 var(--section-gap, 16px)');
      assert.match(cssAll, /\.hr-page\s*\{[^}]*padding:\s*var\(--section-gap,\s*16px\)/, '.hr-page 顶部留白应统一为 var(--section-gap, 16px)');
      assert.strictEqual(cs('#crs-admin').paddingTop, '0px', '课程后台壳应保持 padding-top: 0');

      // #259 IPO 申购建议首表格不叠加 u-mt-18
      const adviceEl = env.document.getElementById('ipo-advice');
      adviceEl.innerHTML = env.window.ipoRenderAdviceStatus('申购提示', '暂无新债');
      const statusWrap = adviceEl.querySelector('.table-wrap');
      assert.ok(statusWrap && !statusWrap.classList.contains('u-mt-18'), '#259 IPO 状态表容器不应再带 u-mt-18');
      adviceEl.innerHTML = env.window.ipoRenderAdvice('## 结论\n**打新**\n- 测试转债：建议申购', { reportDate: '2026-12-11' });
      const adviceWrap = adviceEl.querySelector('.table-wrap');
      assert.ok(adviceWrap && !adviceWrap.classList.contains('u-mt-18'), '#259 IPO 申购建议表容器不应再带 u-mt-18');
    } finally {
      env.close();
    }
  });

  await run('2. #249+#260 上游 cunzaimarkdown v1.0.24 待办居中且不污染个人中心弹窗复选框', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'public/vendor/cunzaimarkdown/manifest.json'), 'utf8'));
    assert.strictEqual(manifest.version, '1.0.24', '上游产物版本必须同步至 1.0.24');

    await withExpressBridge((app) => {
      app.get('/api/profile/api-tokens', (_req, res) => {
        res.json({
          canManage: true,
          availableScopes: [
            { scope: 'knowledge.research.write', label: '研究讨论草稿与编辑' },
            { scope: 'knowledge.research.publish', label: '研究讨论发布与更新' },
          ],
          items: [],
          maxActiveTokens: 10,
        });
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html><head></head><body>'
          + '<div class="se-prosemirror"><ul data-type="taskList"><li><label><input type="checkbox"></label><div><p>待办项</p></div></li></ul></div>'
          + '<div class="main-page active" id="main-profile">'
          + '<div class="profile-card" id="profile-api-tokens-card" hidden>'
          + '<button type="button" id="profile-api-token-create-btn" data-act="openCreateApiTokenModal">+ 生成新密钥</button>'
          + '<div id="profile-api-tokens-status" hidden></div>'
          + '<div id="profile-api-tokens-list"></div>'
          + '</div></div></body></html>',
        // 严格按真实 index.html 顺序挂载：style.css 在前，vendor/cunzaimarkdown/editor.css 在后
        styles: ['shared/style.css', 'vendor/cunzaimarkdown/editor.css'],
        scripts: ['js/api/client.js', 'shared/dialog.js', 'shared/ui-actions.js', 'js/profile-api-tokens.js'],
        globals: {
          api: (p) => p,
          accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
          showToast: () => {},
        },
      });
      try {
        // #249 上游 editor.css v1.0.24 待办复选框 label 采用 inline-flex + center 对齐，高度随行高居中
        const editorCss = fs.readFileSync(path.join(ROOT_DIR, 'public/vendor/cunzaimarkdown/editor.css'), 'utf8');
        assert.match(
          editorCss,
          /\.se-prosemirror\s+ul\[data-type="taskList"\]\s+li\s*>\s*label\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*height:\s*1\.9em;[^}]*height:\s*1lh;/,
          '#249 上游 editor.css 待办复选框外层 label 必须使用 inline-flex + center + 1lh 居中'
        );
        const readerCss = fs.readFileSync(path.join(ROOT_DIR, 'public/vendor/cunzaimarkdown/reader.css'), 'utf8');
        assert.match(readerCss, /input\[type="checkbox"\][\s\S]*vertical-align:\s*middle;/, '#249 上游 reader.css 待办复选框应垂直居中');

        // #260 打开个人中心生成密钥弹窗，验证复选框标签与勾选框不被 editor.css 污染为 block / width:100%
        await env.window.loadProfileApiTokens();
        userEvents.click(env.window, env.document.getElementById('profile-api-token-create-btn'));
        let checkLabel;
        for (let attempt = 0; attempt < 100; attempt++) {
          checkLabel = env.document.querySelector('#project-modal .profile-token-scope-check');
          if (checkLabel) break;
          await new Promise(r => setTimeout(r, 20));
        }
        assert.ok(checkLabel, '弹窗必须渲染权限范围复选框行');
        const checkLabelCs = env.window.getComputedStyle(checkLabel);
        assert.strictEqual(checkLabelCs.display, 'flex', '#260 复选框行不得被 editor.css 覆盖为 display:block');
        const checkbox = checkLabel.querySelector('input[type="checkbox"]');
        const checkboxCs = env.window.getComputedStyle(checkbox);
        assert.notStrictEqual(checkboxCs.width, '100%', '#260 复选框宽度不得被 editor.css 拉伸为 100%');
        assert.ok(!env.document.getElementById('project-modal-body').textContent.includes('语雀'), '#261 弹窗不应包含「语雀」字样');
      } finally {
        env.close();
      }
    });
  });

  await run('3. #250 格雷厄姆选股按流动负债合计 (CA - CL > MC) 判定且预热覆盖格雷厄姆', async () => {
    const graham = require('../domain/stockSelectionGrahamRules');
    assert.strictEqual(graham.GRAHAM_PARAMS.formulaVersion, 'graham-net-net-formula-v1');

    // 按流动负债合计公式：CA=1000, CL=300 => NCAV=700 > MC=400 应入选（即使总负债=850）
    const currentLiabPass = graham.evaluateGrahamCandidate({
      market: 'CN',
      asOfDate: '2026-12-11',
      tsCode: '600376.SH',
      hasBalanceReport: true,
      totalMarketCap: 400,
      currentAssets: 1000,
      currentLiabilities: 300,
      totalLiabilities: 850,
      isFinancialCompany: false,
      periodEnd: '2026-09-30',
      balanceCurrency: 'CNY',
      valuationCurrency: 'CNY',
    });
    assert.strictEqual(currentLiabPass.status, 'PASS', '流动资产 - 流动负债 > 总市值必须入选');
    assert.strictEqual(currentLiabPass.metrics.ncav, 700);
    assert.strictEqual(currentLiabPass.metrics.currentLiabilities, 300);

    // 流动负债偏高样本：CA=1000, CL=700 => NCAV=300 <= MC=450 必须淘汰
    const currentLiabFail = graham.evaluateGrahamCandidate({
      market: 'CN',
      asOfDate: '2026-12-11',
      tsCode: '000001.SZ',
      hasBalanceReport: true,
      totalMarketCap: 450,
      currentAssets: 1000,
      currentLiabilities: 700,
      totalLiabilities: 750,
      isFinancialCompany: false,
      periodEnd: '2026-09-30',
      balanceCurrency: 'CNY',
      valuationCurrency: 'CNY',
    });
    assert.strictEqual(currentLiabFail.status, 'FAIL', '流动资产 - 流动负债 <= 总市值必须淘汰');
    assert.strictEqual(currentLiabFail.metrics.ncav, 300);

    // 缺失 currentLiabilities 不得静默回退到 totalLiabilities
    const missingCl = graham.evaluateGrahamCandidate({
      market: 'CN',
      asOfDate: '2026-12-11',
      tsCode: '000002.SZ',
      hasBalanceReport: true,
      totalMarketCap: 400,
      currentAssets: 1000,
      currentLiabilities: null,
      totalLiabilities: 200,
      isFinancialCompany: false,
      periodEnd: '2026-09-30',
      balanceCurrency: 'CNY',
      valuationCurrency: 'CNY',
    });
    assert.strictEqual(missingCl.status, 'PENDING', '缺失流动负债合计必须判 PENDING');
    assert.strictEqual(missingCl.rules[0].reason, 'current_assets_or_current_liabilities_unavailable');

    // 验证 prewarmRealtimeScreenOnce 在未指定 strategyCode 时同时预热默认策略与格雷厄姆策略
    const svc = require('../services/stockSelectionService');
    const repo = require('../repositories/stockSelectionRepository');
    const origLatestVal = repo.loadLatestMarketValuation;
    const origFindStrategy = repo.findStrategyId;
    const origLatestPub = repo.latestPublishedRun;
    const seenStrategies = new Set();
    repo.loadLatestMarketValuation = async () => ({ tradeDate: null, pb: 1.3, pe: 12, sourceCode: 'test' });
    repo.findStrategyId = async (params) => {
      seenStrategies.add(params.strategyCode);
      return null;
    };
    repo.latestPublishedRun = async () => null;
    try {
      await svc.prewarmRealtimeScreenOnce({ force: true });
    } finally {
      repo.loadLatestMarketValuation = origLatestVal;
      repo.findStrategyId = origFindStrategy;
      repo.latestPublishedRun = origLatestPub;
    }
    assert.ok(seenStrategies.has('graham_net_net_v1'), '预热必须涵盖 graham_net_net_v1 策略，实际：' + JSON.stringify([...seenStrategies]));
    assert.ok(seenStrategies.size >= 2, '预热必须同时覆盖默认策略与格雷厄姆策略');
  });

  await run('4. #251+#252+#253+#254 知识分享全部分类禁手排、精简页头、返回研究讨论及阅读吸顶折叠', async () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    assert.ok(!indexHtml.includes('class="ks-list-head"'), '#252 不应再渲染多余的 .ks-list-head 标题条');
    assert.ok(indexHtml.includes('id="ks-list-title"') && indexHtml.includes('id="ks-list-count"'), '#252 计数与标题应并入 .ks-hero');

    const navCalls = [];
    await withExpressBridge((app) => {
      app.get('/api/knowledge/categories', (_req, res) => {
        res.json([{ id: 12, name: '证券分析', parent_id: null, article_count: 1, children: [] }]);
      });
      app.get('/api/knowledge/can-write', (_req, res) => {
        res.json({ canWrite: true, canWriteNotes: true, canPublishNotes: true, canWriteResearch: true, canPublishResearch: true, canModerate: false });
      });
      app.get('/api/knowledge/articles', (_req, res) => {
        res.json([{
          id: 88, title: '腾讯深度复盘', summary: '摘要', category_id: 12,
          category_name: '证券分析', author: 'tester', author_name: '测试作者',
          can_edit: true,
          status: 'published', published_at: '2026-12-12T10:00:00Z', updated_at: '2026-12-12T10:00:00Z',
        }]);
      });
      app.get('/api/knowledge/articles/88', (_req, res) => {
        res.json({
          id: 88, title: '腾讯深度复盘', content: '# 腾讯深度复盘\n正文内容',
          category_id: 12, category_name: '证券分析', author: 'tester', author_name: '测试作者',
          status: 'published', revision: 1, published_at: '2026-12-12T10:00:00Z', updated_at: '2026-12-12T10:00:00Z',
          entities: [{ entity_type: 'stock', entity_code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock, entity_name: '腾讯控股' }],
        });
      });
      app.get('/api/knowledge/articles/88/comments', (_req, res) => {
        res.json([]);
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html><head></head><body>'
          + '<div class="nav-shell" style="height:56px"></div>'
          + '<div id="main-knowledge"><div class="ks-page" data-view="read">'
          + '<div id="ks-list-view">'
          + '<div class="ks-hero"><h2>知识分享</h2><span id="ks-list-title">全部文章</span><span id="ks-list-count"></span></div>'
          + '<ul id="ks-tree"></ul><div id="ks-article-list"></div></div>'
          + '<div id="ks-read-view" style="display:none">'
          + '<div class="ks-read-toolbar"><button id="ks-back">← 返回列表</button><span id="ks-read-actions"></span></div>'
          + '<div class="ks-article-header"><h1 id="ks-read-title">测试标题</h1><div class="ks-meta" id="ks-read-meta">元信息</div></div>'
          + '<div id="ks-read-body"></div><div id="ks-comments"></div></div>'
          + '</div></div>'
          + '</body></html>',
        styles: ['shared/style.css', 'css/knowledge.css'],
        scripts: ['js/api/client.js'],
        globals: {
          api: (p) => p,
          isAdmin: false,
          username: 'tester',
          escapeHtml: (s) => String(s == null ? '' : s),
          renderMarkdownSafe: (el, md) => { if (el) el.textContent = String(md || ''); },
          showToast: () => {},
          openSecurityAnalysis: (code) => navCalls.push(['openSecurity', code]),
          stockAnalysisSwitchView: (view) => navCalls.push(['switchView', view]),
          switchMain: (tab) => navCalls.push(['switchMain', tab]),
          securityHubPresenter: { state: { context: { security: { canonical_code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock } } } },
        },
      });
      try {
        // 真实浏览器中多个 <script> 共享全局词法环境（let ksState），在 JSDOM 中合入单次全局求值还原
        const bundleSrc = [
          'public/js/presenters/knowledge-presenter.js',
          'public/js/knowledge.js',
          'public/js/security-hub.js',
        ].map(rel => fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8')).join('\n;\n');
        env.window.eval(bundleSrc);
        // #251 真实加载分类与全部文章：全部文章禁止手动排序，点击具体分类后允许手动排序
        await env.window.loadKnowledge(true);
        assert.strictEqual(env.window.ksCanSortArticles(), false, '#251 「全部文章」不得开启手动排序');
        const dragHandle = env.document.querySelector('#ks-article-list .ks-card-drag-handle');
        assert.ok(dragHandle && !dragHandle.hasAttribute('title'), '#251 「全部文章」不可排序时不得保留拖动提示 title');
        const catItem = env.document.querySelector('#ks-tree .ks-tree-item[data-cat="12"]');
        assert.ok(catItem, '分类树必须渲染出分类 12');
        userEvents.click(env.window, catItem);
        await new Promise(r => setTimeout(r, 30));
        assert.strictEqual(env.window.ksCanSortArticles(), true, '#251 选中具体分类后应允许手动排序');

        // #253 从个股「研究讨论」跳入阅读页后，返回按钮文案变为「← 返回研究讨论」，点击跳回原股票页研究讨论
        await env.window.securityHubOpenInKnowledge(88);
        await new Promise(r => setTimeout(r, 40));
        assert.strictEqual(env.document.getElementById('ks-back').textContent, '← 返回研究讨论');
        env.window.ksHandleReadBack();
        await new Promise(r => setTimeout(r, 20));
        assert.deepStrictEqual(navCalls.slice(-2), [
          ['openSecurity', TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock],
          ['switchView', 'articles'],
        ], '#253 点击返回必须回到原证券页的研究讨论视图');

        // #254 阅读页滚动触发吸顶折叠：.ks-article-header.is-stuck 隐藏 .ks-meta
        const readView = env.document.getElementById('ks-read-view');
        readView.style.display = 'block';
        const header = env.document.querySelector('.ks-article-header');
        Object.defineProperty(env.window, 'scrollY', { value: 320, configurable: true });
        header.getBoundingClientRect = () => ({ top: 56, bottom: 100 });
        env.window.ksSyncReadStickyHeader();
        assert.ok(header.classList.contains('is-stuck'), '#254 滚动吸顶后应添加 .is-stuck');
        assert.strictEqual(env.window.getComputedStyle(env.document.getElementById('ks-read-meta')).display, 'none', '#254 吸顶时必须折叠 .ks-meta');
      } finally {
        env.close();
      }
    });
  });

  await run('5. #255+#256+#257 上市可转债导出自动同步草稿筛选、空结果阻断与紧凑筛选栏', async () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    assert.ok(!indexHtml.includes('id="bond-list-filter-refresh"'), '#257 底部操作条不应再保留重复的刷新按钮');

    const exportedPayloads = [];
    const toasts = [];
    await withExpressBridge((app) => {
      app.post('/api/bond-analysis/bonds/export', (req, res) => {
        exportedPayloads.push(req.body);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.send(Buffer.from('xlsx-ok'));
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html><head></head><body>'
          + '<div class="bond-list-toolbar">'
          + '<input id="bond-list-search" value="">'
          + '<select id="bond-list-status"><option value="" selected>全部</option></select>'
          + '<button id="bond-list-export" type="button">导出 Excel</button>'
          + '</div>'
          + '<div class="bond-list-filters-panel">'
          + '<input id="bond-filter-price-min" value=""><input id="bond-filter-price-max" value="">'
          + '<input id="bond-filter-premium-min" value=""><input id="bond-filter-premium-max" value="">'
          + '<input id="bond-filter-ytm-min" value=""><input id="bond-filter-ytm-max" value="">'
          + '<input id="bond-filter-years-min" value=""><input id="bond-filter-years-max" value="">'
          + '<input id="bond-filter-scale-min" value=""><input id="bond-filter-scale-max" value="">'
          + '<input id="bond-filter-exclude-call" type="checkbox">'
          + '<span id="bond-list-filter-status"></span>'
          + '</div>'
          + '<div id="bond-list-quality"></div><div id="bond-list-table"></div>'
          + '</body></html>',
        styles: ['shared/style.css', 'css/bond-safety.css'],
        scripts: ['js/api/client.js', 'shared/bond-list-contract.js', 'js/presenters/bond-list-presenter.js', 'js/bond-list.js'],
        globals: {
          api: (p) => p,
          escapeHtml: (s) => String(s == null ? '' : s),
          bondLifecycleMark: () => '',
          showToast: (m) => toasts.push(String(m)),
          bondListDownload: () => {},
        },
      });
      try {
        // #257 桌面筛选控件紧凑高度为 28px
        assert.strictEqual(env.window.getComputedStyle(env.document.getElementById('bond-list-search')).height, '28px');

        env.window.bondListState.loaded = true;
        env.window.bondListState.tradeDate = '2026-12-11';
        env.window.bondListState.rows = [
          { bond_code: '110001.SH', bond_name: '低价转债', price: 105, double_low: 115, status: 'normal' },
          { bond_code: '110002.SH', bond_name: '高价转债', price: 145, double_low: 165, status: 'normal' },
        ];
        env.window.bondListState.filtered = env.window.bondListState.rows.slice();

        // #255 用户在价格上限框输入 120，未点「筛选」直接点导出，必须仅导出 105 元那一条
        userEvents.typeInput(env.window, env.document.getElementById('bond-filter-price-max'), '120');
        await env.window.exportBondList();
        assert.strictEqual(exportedPayloads.length, 1, '导出必须成功发起一次请求，toasts=' + JSON.stringify(toasts));
        assert.strictEqual(exportedPayloads[0].rows.length, 1, '#255 导出必须同步当前草稿价格上限筛选，只导出 1 条');
        assert.strictEqual(exportedPayloads[0].rows[0].bond_code, '110001.SH');

        // #255 筛选结果为 0 条时必须阻断导出并提示
        userEvents.typeInput(env.window, env.document.getElementById('bond-filter-price-max'), '80');
        await env.window.exportBondList();
        assert.strictEqual(exportedPayloads.length, 1, '筛选结果为空时不得发导出请求');
        assert.ok(toasts.some(t => t.includes('为空')), '空结果导出必须给出弱提示');
      } finally {
        env.close();
      }
    });
  });

  await run('6. #261 外部发文密钥 AES-256-GCM 加密复制契约与去除「语雀」文案', async () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    const cardMatch = indexHtml.match(/id="profile-api-tokens-card"[\s\S]*?<\/div>\s*<\/div>/);
    assert.ok(cardMatch && !cardMatch[0].includes('语雀'), '#261 个人中心卡片 HTML 不应包含「语雀」字样');

    const apiTokenService = require('../application/apiTokenService');
    const apiTokenRepository = require('../repositories/apiTokenRepository');
    const origCount = apiTokenRepository.countActiveTokensBySubject;
    const origInsert = apiTokenRepository.insertToken;
    const origFindCipher = apiTokenRepository.findTokenCipherByIdAndSubject;
    const saved = new Map();
    const ownerUser = {
      username: 'author_a',
      role: 'member',
      subject_identity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
      grantedPermissions: ['research.write_own', 'research.publish_own'],
    };
    const otherUser = {
      username: 'author_b',
      role: 'member',
      subject_identity: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
      grantedPermissions: ['research.write_own', 'research.publish_own'],
    };

    apiTokenRepository.countActiveTokensBySubject = async () => 0;
    apiTokenRepository.insertToken = async (row) => {
      const rec = {
        token_id: '22222222-3333-4444-8555-666666666666',
        subject_id: row.subjectId,
        username: row.username,
        name: row.name,
        token_prefix: row.tokenPrefix,
        token_hash: row.tokenHash,
        token_ciphertext: row.tokenCiphertext,
        has_ciphertext: Boolean(row.tokenCiphertext),
        scopes: row.scopes,
        expires_at: row.expiresAt,
        revoked_at: null,
        last_used_at: null,
        created_at: TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY(),
      };
      saved.set(rec.token_id, rec);
      return rec;
    };
    apiTokenRepository.findTokenCipherByIdAndSubject = async ({ tokenId, subjectId }) => {
      const rec = saved.get(tokenId);
      if (!rec || rec.subject_id !== subjectId) return null;
      return rec;
    };

    try {
      const created = await apiTokenService.createMyToken(ownerUser, { name: '本地脚本', expiresInDays: 90 });
      assert.strictEqual(created.item.can_copy, true, '新生成密钥必须标记 can_copy=true');
      const stored = saved.get(created.item.token_id);
      assert.ok(String(stored.token_ciphertext).startsWith('enc:v1:'), '落库密文必须带 enc:v1: 前缀');
      assert.ok(!String(stored.token_ciphertext).includes(created.token), '密文不得包含明文');

      const revealed = await apiTokenService.revealMyToken(ownerUser, created.item.token_id);
      assert.strictEqual(revealed.token, created.token, '所有者应能准确解密复制原密钥');

      await assert.rejects(
        () => apiTokenService.revealMyToken(otherUser, created.item.token_id),
        (e) => e && e.status === 404,
        '非所有者不得复制他人密钥'
      );

      // 吊销后拒绝复制
      stored.revoked_at = new Date();
      await assert.rejects(
        () => apiTokenService.revealMyToken(ownerUser, created.item.token_id),
        (e) => e && e.status === 400 && e.code === 'REVOKED_API_TOKEN',
        '已吊销密钥必须拒绝复制'
      );

      // 历史无密文记录返回 409
      stored.revoked_at = null;
      stored.token_ciphertext = null;
      await assert.rejects(
        () => apiTokenService.revealMyToken(ownerUser, created.item.token_id),
        (e) => e && e.status === 409 && e.code === 'TOKEN_COPY_UNAVAILABLE',
        '历史无密文密钥必须提示重新生成'
      );
    } finally {
      apiTokenRepository.countActiveTokensBySubject = origCount;
      apiTokenRepository.insertToken = origInsert;
      apiTokenRepository.findTokenCipherByIdAndSubject = origFindCipher;
    }
  });

  await run('7. #262 持仓智能导入未识别行内联删除按钮与一键清理未识别项', async () => {
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><head></head><body>'
        + '<div id="toast"></div>'
        + '<div id="smart-result"></div>'
        + '</body></html>',
      styles: ['shared/style.css'],
      scripts: ['js/code-classify.js', 'js/utils.js', 'shared/core-quote.js', 'shared/core-tables.js', 'shared/core-fees.js', 'shared/ui-actions.js', 'shared/core-trade.js'],
      globals: {
        showToast: () => {},
        confirm: () => true,
      },
    });
    try {
      env.window._smartParsed = [
        {
          _rowId: 'r1', kind: 'position', type: 'stock', market: 'CN', code: '600519.SH', name: '贵州茅台',
          quantity: 100, price: 1500, date: '2026-12-11', notes: '', currency: 'CNY',
          _v: { status: 'ok', issues: [] },
        },
        {
          _rowId: 'r2', kind: 'position', type: 'stock', market: 'CN', code: '', name: '未知标的X',
          quantity: 200, price: 10, date: '2026-12-11', notes: '', currency: 'CNY',
          _v: { status: 'blocked', issues: [{ level: 'error', field: 'code', message: '未能自动识别证券代码' }] },
        },
        {
          _rowId: 'r3', kind: 'position', type: 'stock', market: 'CN', code: '', name: '未知标的Y',
          quantity: 300, price: 20, date: '2026-12-11', notes: '', currency: 'CNY',
          _v: { status: 'blocked', issues: [{ level: 'error', field: 'code', message: '未能自动识别证券代码' }] },
        },
      ];
      env.window.renderSmartItems();
      const root = env.document.getElementById('smart-result');
      const inlineDelBtn = root.querySelector('.smart-status-cell [data-act="excludeSmartRow"]');
      assert.ok(inlineDelBtn, '#262 未识别行状态列必须提供内联「删除」按钮');
      assert.ok(root.textContent.includes('删除未识别项 (2)'), '#262 顶部工具栏必须提供「删除未识别项 (2)」按钮');

      // 1) 点击单行内联「删除」按钮 -> 删除 r2，剩余 r1 + r3
      userEvents.click(env.window, inlineDelBtn);
      assert.strictEqual(env.window._smartParsed.length, 2, '点击状态列内联删除按钮应删除该未识别行');

      // 2) 点击「删除未识别项」应清理剩余 blocked 行 r3，只保留有效行 r1
      const bulkBtn = root.querySelector('[data-act="removeBlockedSmartRows"]');
      assert.ok(bulkBtn, '批量删除未识别项按钮必须存在');
      userEvents.click(env.window, bulkBtn);
      assert.strictEqual(env.window._smartParsed.length, 1, '删除未识别项后应只剩 1 条有效记录');
      assert.strictEqual(env.window._smartParsed[0].code, '600519');
      assert.ok(env.document.getElementById('toast').textContent.includes('已删除 1 条未识别记录'));
    } finally {
      env.close();
    }
  });

  await run('8. #263+#264 在线课程后台侧边栏下拉防溢出及音频PPT去除「2K 无损高清 · 点击放大」文案', async () => {
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><head></head><body>'
        + '<div class="crs-shell crs-shell--admin"><div class="crs-admin-sidebar"><div class="crs-form-grid"><select class="crs-select"><option>选项</option></select></div></div></div>'
        + '<div id="courses-page-body"></div>'
        + '</body></html>',
      styles: ['shared/style.css', 'css/courses.css'],
      scripts: ['js/views/courses-view.js'],
      globals: {
        escapeHtml: (s) => String(s == null ? '' : s),
        showToast: () => {},
        CoursesPresenter: {
          state: {
            view: 'study',
            activeCourseId: 1,
            activeLessonId: 100,
            activeTab: 'lecture',
            loading: false,
            error: null,
            lessonError: null,
            courses: [],
            courseDetail: {
              course: { id: 1, title: '测试课程', enrollmentStatus: 'enrolled' },
              chapters: [{
                id: 10,
                title: '第一章',
                lessons: [{ id: 100, title: '第一讲', deliveryMode: 'audio_ppt', isFreePreview: true }],
              }],
            },
            lessonDetail: {
              lesson: {
                id: 100,
                courseId: 1,
                title: '第一讲',
                deliveryMode: 'audio_ppt',
                assignmentMode: 'none',
                audioPpt: {
                  durationSec: 120,
                  slides: [{ index: 1, startSec: 0, title: '封面', imageUrl: '/slide1.png', thumbUrl: '/slide1.png' }],
                },
              },
            },
            exercises: [],
            questionCounts: { total: 0 },
          },
        },
      },
    });
    try {
      // #263 侧边栏内 .crs-form-grid 为单列 minmax(0, 1fr)，select 约束 max-width: 100%
      const gridCs = env.window.getComputedStyle(env.document.querySelector('.crs-admin-sidebar .crs-form-grid'));
      // jsdom 31 按 CSSOM 规范将 minmax(0, 1fr) 序列化为 minmax(0px, 1fr)。
      assert.match(gridCs.gridTemplateColumns.replace(/\s+/g, ''), /^minmax\(0(?:px)?,1fr\)$/, '#263 课程后台侧边栏表单应为单列防溢出');
      const selCs = env.window.getComputedStyle(env.document.querySelector('.crs-admin-sidebar .crs-select'));
      assert.strictEqual(selCs.maxWidth, '100%', '#263 课程后台下拉框必须限制 max-width: 100%');
      assert.strictEqual(selCs.boxSizing, 'border-box');

      // #264 音频PPT视口不再显示「2K 无损高清 · 点击放大」浮动文案，但保留点击放大入口
      env.window.coursesViewRender();
      const frontRoot = env.document.getElementById('courses-page-body');
      assert.ok(frontRoot.querySelector('.crs-ap-viewport[data-crs-act="ap-zoom-slide"]'), '#264 点击放大交互必须保留');
      assert.strictEqual(frontRoot.querySelector('.crs-ap-zoom-hint'), null, '#264 不应再渲染 .crs-ap-zoom-hint 角标');
      assert.ok(!frontRoot.textContent.includes('2K 无损高清'), '#264 界面文本不应包含「2K 无损高清」');
    } finally {
      env.close();
    }
  });

  await run('9. #265 十年期国债收益率 CN10Y 卡片、6 列收窄、时间说明移至标题后与收益率分位图', async () => {
    const catalog = require('../domain/marketIndexCatalog');
    assert.strictEqual(catalog.MARKET_INDICES.length, 10, '股权常见指数目录维持 10 只兼容存量同步脚本');
    assert.strictEqual(catalog.MARKET_OVERVIEW_ITEMS.length, 11, '市场概览卡片应包含 10 只常见指数 + 1 只十年期国债收益率');
    const cn10yMeta = catalog.findMarketIndex('CN10Y');
    assert.ok(cn10yMeta && cn10yMeta.assetKind === 'sovereign_yield' && cn10yMeta.hasValuation === false);

    // 经真实 Express 路由 + 真实 siteApi + 真实 View/Presenter 跑通端到端渲染与点击切换
    const marketStrategyRepo = require('../repositories/marketStrategyRepository');
    const marketState = require('../services/marketState');
    const marketDatasets = require('../dataAccess/marketDatasets');
    const origAll = marketStrategyRepo.readAllIndicesHistory;
    const origWm = marketStrategyRepo.readIndicesWatermark;
    const origYield = marketStrategyRepo.readChina10yYieldHistory;
    const origYieldWm = marketStrategyRepo.readChina10yYieldWatermark;
    const origFull = marketStrategyRepo.readIndexFullHistory;
    const origStates = marketState.getCurrentMarketStates;
    const origQuotes = marketDatasets.readRealtimeQuotes;

    marketStrategyRepo.readIndicesWatermark = async () => ({ latest_date: '2026-12-11', latest_ingested: '2026-12-11T10:00:00Z' });
    marketStrategyRepo.readChina10yYieldWatermark = async () => ({ latest_date: '2026-12-11', latest_ingested: '2026-12-11T10:00:00Z' });
    marketStrategyRepo.readAllIndicesHistory = async () => [
      { index_code: 'CSI300', date: '2026-12-10', close: 3900, pe: 12.2, pb: 1.32 },
      { index_code: 'CSI300', date: '2026-12-11', close: 3940, pe: 12.35, pb: 1.34 },
    ];
    marketStrategyRepo.readIndexFullHistory = async () => [
      { date: '2026-12-10', close: 3900, pe: 12.2, pb: 1.32 },
      { date: '2026-12-11', close: 3940, pe: 12.35, pb: 1.34 },
    ];
    marketStrategyRepo.readChina10yYieldHistory = async () => [
      { date: '2026-12-10', close: 1.83, pe: null, pb: null },
      { date: '2026-12-11', close: 1.85, pe: null, pb: null },
    ];
    marketState.getCurrentMarketStates = async () => ({
      businessDate: '2026-12-13',
      time: '12:00',
      markets: {
        CN: { status: 'closed', businessDate: '2026-12-11', isTradingNow: false, isAfterMarketClose: false },
        HK: { status: 'closed', businessDate: '2026-12-11', isTradingNow: false, isAfterMarketClose: false },
      },
    });
    marketDatasets.readRealtimeQuotes = async () => new Map();

    try {
      const marketVolatilityRouter = require('../routes/marketVolatility');
      await withExpressBridge((app) => {
        app.use('/api/market-volatility', marketVolatilityRouter);
      }, async (bridge) => {
        const env = bootFrontendEnv({
          url: bridge.baseUrl + '/index.html',
          fetch: bridge.fetch,
          html: '<!DOCTYPE html><html><head></head><body>'
            + '<div id="mv-updated"></div><div id="mvi-last-time"></div><div id="mvi-status" hidden></div>'
            + '<div class="mvi-cards-grid" id="mvi-cards"></div>'
            + '<div class="mvi-chart-section">'
            + '<strong id="mvi-chart-title"></strong>'
            + '<div class="mvi-mode-tabs">'
            + '<button data-mvi-mode="close" class="active">点位</button>'
            + '<button data-mvi-mode="pe">PE-TTM</button>'
            + '<button data-mvi-mode="pb">PB</button>'
            + '</div>'
            + '<div id="mvi-date-range"></div><div id="mvi-summary"></div><div id="mvi-chart-box"></div>'
            + '</div></body></html>',
          styles: ['shared/style.css', 'css/market-volatility.css'],
          scripts: ['shared/core-date.js', 'js/api/client.js', 'js/presenters/market-cycle-indices-presenter.js', 'js/market-cycle-indices.js'],
          globals: {
            api: (p) => p,
            escapeHtml: (s) => String(s == null ? '' : s),
            showToast: () => {},
          },
        });
        try {
          await env.window.loadMarketCycleIndices(true);
          // jsdom 31 会实际计算 @media (max-width: 1024px)（默认视口 1024px 下命中 3 列）；
          // 同时校验基础桌面样式规则仍为 6 列收窄排版。
          const gridCs = env.window.getComputedStyle(env.document.getElementById('mvi-cards'));
          assert.match(gridCs.gridTemplateColumns.replace(/\s+/g, ''), /^repeat\(3,minmax\(0(?:px)?,1fr\)\)$/, '#265 1024px 视口卡片应命中 3 列响应规则');
          const desktopRule = [...env.document.styleSheets]
            .flatMap(s => { try { return [...s.cssRules]; } catch (_) { return []; } })
            .find(r => r.selectorText === '.mvi-cards-grid' && r.style && r.style.gridTemplateColumns);
          assert.ok(desktopRule, '#265 必须存在 .mvi-cards-grid 基础桌面规则');
          assert.match(desktopRule.style.gridTemplateColumns.replace(/\s+/g, ''), /^repeat\(6,minmax\(0(?:px)?,1fr\)\)$/, '#265 桌面卡片应调整为 6 列收窄排版');

          const cards = env.document.querySelectorAll('#mvi-cards .mvi-card');
          assert.strictEqual(cards.length, 11, '#265 应渲染 11 张卡片（10 指数 + 十年期国债收益率）');

          const yieldCard = env.document.querySelector('#mvi-cards .mvi-card[data-mvi-index="CN10Y"]');
          assert.ok(yieldCard, '#265 必须渲染十年期国债收益率 CN10Y 卡片');
          assert.ok(yieldCard.querySelector('.mvi-card-head .mvi-card-sub'), '#265 时间说明必须位于标题后的 .mvi-card-head 中');
          assert.strictEqual(yieldCard.querySelector('.mvi-card-pct .mvi-card-sub'), null, '#265 时间说明不应再留在涨跌幅行');
          assert.strictEqual(yieldCard.querySelector('.mvi-card-close').textContent, '1.85%', '收益率卡片数值应带 % 后缀');
          assert.strictEqual(yieldCard.querySelector('.mvi-card-pct').textContent, '+2bp', '收益率卡片日变动应以 bp 展示');

          // 点击十年期国债收益率卡片 -> 请求 history?code=CN10Y，隐藏 PE/PB 按钮，展示收益率分位
          userEvents.click(env.window, yieldCard);
          await new Promise(r => setTimeout(r, 120));
          assert.ok(
            bridge.requests.some(r => r.url.includes('/indices/history?code=CN10Y')),
            '点击 CN10Y 卡片必须通过真实 siteApi 请求 CN10Y 历史序列，实际请求：' + JSON.stringify(bridge.requests.map(r => r.url))
          );
          assert.strictEqual(env.document.getElementById('mvi-chart-title').textContent, '十年期国债收益率（CN10Y）历史走势与分位');
          assert.strictEqual(env.document.querySelector('[data-mvi-mode="pe"]').hidden, true, '国债收益率图必须隐藏 PE-TTM 按钮');
          assert.strictEqual(env.document.querySelector('[data-mvi-mode="pb"]').hidden, true, '国债收益率图必须隐藏 PB 按钮');
          assert.ok(env.document.getElementById('mvi-summary').textContent.includes('1.85%'), '收益率摘要应带 % 单位');

          // 切回沪深300 -> PE/PB 按钮恢复显示
          const csiCard = env.document.querySelector('#mvi-cards .mvi-card[data-mvi-index="000300.SH"]');
          userEvents.click(env.window, csiCard);
          await new Promise(r => setTimeout(r, 60));
          assert.strictEqual(env.document.querySelector('[data-mvi-mode="pe"]').hidden, false, '切回指数后 PE-TTM 按钮应恢复显示');
          assert.strictEqual(env.document.querySelector('[data-mvi-mode="pb"]').hidden, false, '切回指数后 PB 按钮应恢复显示');
          assertSettledUI(env, { statusSelectors: ['#mvi-status'] });
        } finally {
          env.close();
        }
      });
    } finally {
      marketStrategyRepo.readAllIndicesHistory = origAll;
      marketStrategyRepo.readIndicesWatermark = origWm;
      marketStrategyRepo.readChina10yYieldHistory = origYield;
      marketStrategyRepo.readChina10yYieldWatermark = origYieldWm;
      marketStrategyRepo.readIndexFullHistory = origFull;
      marketState.getCurrentMarketStates = origStates;
      marketDatasets.readRealtimeQuotes = origQuotes;
    }
  });

  await run('10. 浏览器视觉走查修复回归：开始分析防事件串入、ssEsc(0)、空账户保护与表格零内联 style', async () => {
    const resolvedQueries = [];
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><head></head><body>'
        + '<input id="stock-analysis-code" value="000858">'
        + '<div id="stats-container"></div>'
        + '<div id="ss-run-header"></div>'
        + '</body></html>',
      scripts: ['js/utils.js', 'shared/core-tables.js', 'js/stock-selection.js', 'js/presenters/bond-analysis-presenter.js'],
      globals: {
        data: null,
        securityAnalysisReadCodeValue: () => '000858',
        securityAnalysisResolveName: (raw) => { resolvedQueries.push(raw); },
        securityAnalysisState: { requestToken: 0, loading: false },
        stockAnalysisState: { selected: '' },
        securityAnalysisResetRefreshButtons: () => {},
        securityAnalysisKind: () => 'stock',
        securityAnalysisHideBondContent: () => {},
        stockAnalysisSetMessage: () => {},
        stockAnalysisSelect: (code) => { resolvedQueries.push('load:' + code); },
      },
    });
    try {
      // 1) 真实 escapeHtml(0)=='' 下，格雷厄姆实时汇总 0 只仍必须渲染数字 '0' 而非空白
      env.window.StockSelectionView.renderRealtimeHeader({
        scheme: 'graham_net_net',
        asOfDate: '2026-12-11',
        realtimeMeta: {
          asOfDate: '2026-12-11',
          summary: { universeCount: 100, passedCount: 0, selectedCount: 0 },
        },
        portfolio: { members: [] },
      });
      const headerText = env.document.getElementById('ss-run-header').textContent;
      assert.ok(headerText.includes('符合要求 0 只') && headerText.includes('入选 0 只'), 'ssEsc(0) 必须渲染数字 0，实际：' + headerText);

      // 2) data 为 null 时 calcSummary / renderStats 不得抛错
      const emptySummary = env.window.calcSummary();
      assert.strictEqual(emptySummary.total, 0, 'data 为 null 时 calcSummary 应返回零值摘要');
      env.window.renderStats();

      // 3) 点击「开始分析」传入 Event 对象时必须忽略事件对象并读取输入框代码，不得变成 [OBJECT EVENT]
      await env.window.securityAnalysisSubmit(new env.window.Event('click'));
      assert.strictEqual(resolvedQueries[0], 'load:000858', 'securityAnalysisSubmit 收到 Event 时必须读取输入框代码而非序列化 Event');
    } finally {
      env.close();
    }
  });

  const failed = results.filter(r => r[0] !== 'PASS');
  console.log(`\nfeedback-online-247-265: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

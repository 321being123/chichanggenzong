// @test-tier: pure
/**
 * 线上反馈 #250/#261 打回修订与 #266–#271 跨层行为回归测试（2026-12-14）
 * 覆盖：
 *   1. #250：格雷厄姆选股改回流动负债合计 (CA - CL > MC) 与前端列头/数值一致
 *   2. #261：个人中心外部发文密钥（历史无密文密钥提示 + 重新生成 + 重命名，经真实 client.js ↔ Express 桥与真实 projectModal）
 *   3. #266：课程后台课时编辑页「配套图文讲义」与「课后作业题目与模板」标签切换（隐藏非激活面板且保留双编辑器内容）
 *   4. #267 + #268：在线课程学员侧栏作业草稿文案改「作业未提交」消除歧义 + 音频播放器圆形播放按钮 SVG 居中
 *   5. #269：证券分析页研究分析文章卡片点击任意区域与键盘回车均跳转文章浏览页（页内展开区不误跳）
 *   6. #271：知识分享写文章页全宽无两端留空（大纲宽度不变）+ 顶栏次要工具收纳进「更多工具」下拉菜单
 */
'use strict';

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

const ROOT_DIR = path.resolve(__dirname, '../..');
const results = [];

async function run(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
    console.log('  [PASS] ' + name);
  } catch (err) {
    results.push(['FAIL', name + ' :: ' + (err && err.message ? err.message : String(err))]);
    console.log('  [FAIL] ' + name + ' :: ' + (err && err.message ? err.message : String(err)));
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
}

function readPublic(rel) {
  return fs.readFileSync(path.join(ROOT_DIR, 'public', rel), 'utf8');
}

async function main() {
  await run('1. #250 格雷厄姆改回流动负债合计 (CA - CL > MC) 且前端列头展示流动负债合计', async () => {
    const graham = require('../domain/stockSelectionGrahamRules');
    assert.strictEqual(graham.GRAHAM_PARAMS.formulaVersion, 'graham-net-net-formula-v1');

    const res = graham.evaluateGrahamCandidate({
      market: 'CN',
      asOfDate: '2026-12-11',
      tsCode: TOXIC_FIXTURES.HOMOMORPHIC_CODES.aStock,
      hasBalanceReport: true,
      currentAssets: '1000000000',
      currentLiabilities: '300000000',
      totalLiabilities: '900000000',
      totalMarketCap: '400000000',
      balanceCurrency: 'CNY',
      valuationCurrency: 'CNY',
    });
    assert.strictEqual(res.status, 'PASS', 'CA - CL = 7亿 > 市值 4亿 必须入选');
    assert.strictEqual(res.metrics.ncav, 700000000);
    assert.strictEqual(res.metrics.currentLiabilities, 300000000);

    // 验证前端表格列头与单元格展示「流动负债合计」而非「负债合计」
    const env = bootFrontendEnv({
      html: `<!DOCTYPE html><html><head></head><body>
        <p id="ss-hero-desc"></p>
        <div id="ss-candidates"></div>
        <div id="ss-detail" hidden></div>
        <div id="ss-exclusions"></div>
      </body></html>`,
      scripts: ['public/js/utils.js', 'public/js/stock-selection.js'],
    });
    try {
      const state = {
        scheme: 'graham_net_net',
        strategyCode: 'graham_net_net_v1',
        market: 'CN',
        viewMode: 'realtime',
        asOfDate: '2026-12-11',
        candidates: [{
          code: '000700.SZ',
          name: '模塑科技',
          selectionOrder: 1,
          filterStatus: 'PASS',
          industry: { code: 'SW1', name: '汽车' },
          currentPb: 1.1,
          currentPe: 10.5,
          dividendYield: 0.0325,
          detail: {
            graham: {
              periodEnd: '2026-09-30',
              currentAssets: 10e8,
              currentLiabilities: 3e8,
              totalLiabilities: 9e8,
              ncav: 7e8,
              totalMarketCap: 4e8,
              netNetSurplus: 3e8,
              surplusRatio: 0.75,
              mcToNcav: 0.57,
            },
          },
        }],
        candidateTotal: 1,
        exclusions: [],
      };
      env.window.StockSelectionView.renderRuleScope(state);
      env.window.StockSelectionView.renderCandidates(state);
      const heroDesc = env.document.getElementById('ss-hero-desc').textContent;
      const candHtml = env.document.getElementById('ss-candidates').innerHTML;
      assert.ok(heroDesc.includes('流动负债合计'), '页头公式说明须为流动负债合计');
      assert.ok(candHtml.includes('流动负债合计'), '候选表列头须为流动负债合计');
      assert.ok(candHtml.includes('3.00'), '单元格须展示流动负债 3.00 亿而非总负债 9.00 亿');
      assert.ok(!candHtml.includes('9.00'), '单元格不得误展示总负债 9.00 亿');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await run('2. #261 历史旧密钥提示 + 重新生成与重命名全链路（真实 siteApi + 真实 projectModal）', async () => {
    const legacyId = 'bbc62d19-cad0-4d19-aa73-14e438c0b39d';
    const rotatedId = '22222222-3333-4444-8888-999999999999';
    let tokens = [{
      token_id: legacyId,
      name: '本地语雀发文脚本',
      token_prefix: 'cz_pat_88281e8',
      scopes: ['knowledge.research.write'],
      scope_labels: ['研究讨论草稿与编辑'],
      status: 'active',
      can_copy: false,
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
      created_at: '2026-12-13T11:38:19.299Z',
    }];
    const reqLog = [];

    await withExpressBridge((app) => {
      app.get('/api/profile/api-tokens', (_req, res) => {
        res.json({
          canManage: true,
          availableScopes: [{ scope: 'knowledge.research.write', label: '研究讨论草稿与编辑' }],
          items: tokens,
          maxActiveTokens: 10,
        });
      });
      app.patch('/api/profile/api-tokens/:tokenId', (req, res) => {
        reqLog.push({ method: 'PATCH', id: req.params.tokenId, body: req.body });
        const hit = tokens.find(t => t.token_id === req.params.tokenId);
        hit.name = req.body.name;
        res.json({ ok: true, item: hit });
      });
      app.post('/api/profile/api-tokens/:tokenId/rotate', (req, res) => {
        reqLog.push({ method: 'POST_ROTATE', id: req.params.tokenId, body: req.body });
        const old = tokens.find(t => t.token_id === req.params.tokenId);
        old.status = 'revoked';
        const nextItem = {
          token_id: rotatedId,
          name: req.body.name || '本地发文脚本',
          token_prefix: 'cz_pat_new9999',
          scopes: old.scopes,
          scope_labels: old.scope_labels,
          status: 'active',
          can_copy: true,
          expires_at: null,
          revoked_at: null,
          last_used_at: null,
          created_at: '2026-12-14T04:00:00.000Z',
        };
        tokens = [nextItem, old];
        res.status(201).json({ ok: true, token: 'cz_pat_new9999abcdef0123456789abcdef', item: nextItem });
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: `<!DOCTYPE html><html><head><style>${readPublic('shared/style.css')}\n${readPublic('css/admin-shell.css')}\n${readPublic('css/position-compare.css')}</style></head><body>
          <div id="main-profile" class="active">
            <div id="profile-api-tokens-card" hidden>
              <div id="profile-api-tokens-status" hidden></div>
              <div id="profile-api-tokens-list"></div>
            </div>
          </div>
        </body></html>`,
        scripts: ['public/js/api/client.js', 'public/shared/dialog.js', 'public/js/profile-api-tokens.js'],
      });
      try {
        env.window.accountIdentity = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
        env.window.showToast = () => {};
        await env.window.loadProfileApiTokens();

        const listEl = env.document.getElementById('profile-api-tokens-list');
        assert.ok(listEl.textContent.includes('无法直接再次复制'), '历史无密文密钥必须展示明确提示');
        const rotateBtn = listEl.querySelector('.profile-token-rotate-btn');
        const renameBtn = listEl.querySelector('.profile-token-rename-btn');
        assert.ok(rotateBtn, '历史无密文有效密钥必须提供「重新生成」按钮');
        assert.ok(renameBtn, '有效密钥必须提供「重命名」按钮');

        // 1) 点击重命名，确认默认清理「语雀」字样并走真实 PATCH
        userEvents.click(env.window, renameBtn);
        await waitFor(() => Boolean(env.document.getElementById('api-token-rename-input')));
        const renameInput = env.document.getElementById('api-token-rename-input');
        assert.ok(renameInput, '应弹出重命名模态框');
        assert.ok(!renameInput.value.includes('语雀'), '重命名默认建议名应自动去除「语雀」字样');
        userEvents.typeInput(env.window, renameInput, '本地自动发文脚本');
        userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
        await waitFor(() => reqLog.length >= 1 && listEl.textContent.includes('本地自动发文脚本'));
        assert.strictEqual(reqLog[0].method, 'PATCH');
        assert.strictEqual(reqLog[0].body.name, '本地自动发文脚本');
        assert.ok(listEl.textContent.includes('本地自动发文脚本'));

        // 2) 点击重新生成，走真实 POST /rotate 并刷新为支持「复制密钥」的新密钥
        userEvents.click(env.window, listEl.querySelector('.profile-token-rotate-btn'));
        await waitFor(() => Boolean(env.document.getElementById('project-dialog-confirm') || env.document.getElementById('project-modal-confirm')));
        const confirmBtn = env.document.getElementById('project-dialog-confirm') || env.document.getElementById('project-modal-confirm');
        userEvents.click(env.window, confirmBtn);
        await waitFor(() => reqLog.length >= 2 && Boolean(listEl.querySelector('.profile-token-copy-btn')) && Boolean(env.document.getElementById('project-modal-body')));
        assert.strictEqual(reqLog[1].method, 'POST_ROTATE');
        assert.ok(listEl.querySelector('.profile-token-copy-btn'), '重新生成后新密钥必须直接展示「复制密钥」按钮');
        const modalBodyText = env.document.getElementById('project-modal-body').textContent;
        assert.ok(!modalBodyText.includes('语雀'), '重新生成弹窗不得含「语雀」字样');
        assertSettledUI(env, { statusSelectors: ['#profile-api-tokens-status'] });
      } finally {
        env.close();
      }
    });
  });

  await run('3. #266 课程后台课时编辑页「配套图文讲义」与「课后作业题目与模板」标签切换', async () => {
    const env = bootFrontendEnv({
      html: `<!DOCTYPE html><html><head><style>${readPublic('css/courses.css')}</style></head><body>
        <div id="view-courses"></div>
      </body></html>`,
      scripts: ['public/js/presenters/admin-courses-presenter.js', 'public/js/views/admin-courses-view.js'],
    });
    try {
      const mountedHosts = [];
      env.window.CourseEditor = {
        mount: async (host, opts) => {
          mountedHosts.push(host.id);
          const ta = env.document.createElement('textarea');
          ta.value = opts.initialMarkdown || '';
          host.innerHTML = '';
          host.appendChild(ta);
          return {
            getValue: () => ta.value,
            setValue: (v) => { ta.value = v; },
            destroy: () => {},
          };
        },
        renderMarkdown: () => {},
      };
      env.window.CoursesApi = {};
      const state = env.window.AdminCoursesPresenter.state;
      state.sub = 'manage';
      state.capabilities = { canManageAny: true, canGradeAny: false };
      state.lessonEditor = {
        courseId: '2',
        chapterId: '2',
        lessonId: '3',
        title: '区分投资与投机',
        status: 'published',
        isFreePreview: false,
        videoInput: '',
        videoPage: 1,
        videoStartSec: 0,
        videoDurationLabel: '',
        deliveryMode: 'audio_ppt',
        hasMediaPack: true,
        mediaUpdatedAt: null,
        assignmentMode: 'required',
        contentTab: 'lecture',
        lectureMarkdown: '# 讲义正文',
        assignmentPromptMd: '# 作业题目',
      };

      const root = env.document.getElementById('view-courses');
      env.window.adminCoursesViewRender();
      await new Promise(r => setTimeout(r, 20));

      assert.ok(!root.textContent.includes('语雀'), '课程后台上传勾选文案不应再含「语雀」字样');
      const lecTab = root.querySelector('#acrs-tab-lecture');
      const hwTab = root.querySelector('#acrs-tab-homework');
      const lecPanel = root.querySelector('#acrs-ls-panel-lecture');
      const hwPanel = root.querySelector('#acrs-ls-panel-homework');
      assert.ok(lecTab && hwTab && lecPanel && hwPanel, '必须存在图文讲义与课后作业双标签及双面板');
      assert.strictEqual(lecPanel.hidden, false, '默认激活配套图文讲义面板');
      assert.strictEqual(hwPanel.hidden, true, '默认隐藏课后作业面板，禁止纵向平铺');
      assert.strictEqual(env.window.getComputedStyle(hwPanel).display, 'none', '隐藏面板计算样式须为 none');

      // 切换至课后作业标签，不重建编辑器且保留讲义编辑内容
      const mountsBefore = mountedHosts.length;
      userEvents.click(env.window, hwTab);
      assert.strictEqual(lecPanel.hidden, true, '切到课后作业后讲义面板必须隐藏');
      assert.strictEqual(hwPanel.hidden, false, '切到课后作业后作业面板必须显示');
      assert.strictEqual(hwTab.getAttribute('aria-selected'), 'true');
      assert.strictEqual(lecTab.getAttribute('aria-selected'), 'false');
      assert.strictEqual(mountedHosts.length, mountsBefore, '切换标签不得销毁重建编辑器');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await run('4. #267 作业草稿改「作业未提交」消除歧义 + #268 音频播放圆形按钮 SVG 居中', async () => {
    const env = bootFrontendEnv({
      html: `<!DOCTYPE html><html><head><style>${readPublic('css/courses.css')}</style></head><body>
        <div id="courses-page-body"></div>
      </body></html>`,
      scripts: ['public/js/views/courses-view.js'],
    });
    try {
      const root = env.document.getElementById('courses-page-body');
      const state = {
        view: 'study',
        loading: false,
        error: '',
        activeLessonId: '3',
        activeTab: 'lecture',
        syllabusMobileOpen: false,
        courseDetail: {
          course: { id: '2', title: '投资系列课程', accessLevel: 'login' },
          chapters: [{
            id: '2',
            title: '投资体系',
            lessons: [{
              id: '3',
              title: '区分投资与投机',
              assignmentMode: 'required',
              myHomeworkStatus: 'draft',
              myHomeworkGradeLevel: null,
              progressState: 'in_progress',
            }],
          }],
        },
        lessonDetail: {
          lesson: {
            id: '3',
            courseId: '2',
            title: '区分投资与投机',
            deliveryMode: 'audio_ppt',
            lectureMarkdown: '正文',
            assignmentMode: 'required',
            audioPpt: {
              durationSec: 5348,
              slides: [{ index: 1, title: '开篇', startSec: 0, imageUrl: '/slide1.png' }],
              transcript: [],
            },
          },
          homework: { status: 'draft', draftMarkdown: '随堂汇总' },
        },
        exercises: [],
        qaItems: [],
      };

      env.window.CoursesPresenter = { state };
      env.window.coursesViewRender();
      const syllabus = root.querySelector('#crs-syllabus');
      assert.ok(syllabus.textContent.includes('作业未提交'), '#267 学员目录须明确显示「作业未提交」');
      assert.ok(!syllabus.textContent.includes('草稿中'), '#267 学员目录不得再显示易引起歧义的「草稿中」');

      const playBtn = root.querySelector('#crs-ap-play-btn');
      assert.ok(playBtn, '#268 必须存在音频播放按钮');
      assert.ok(playBtn.querySelector('svg.crs-ap-play-ico'), '#268 播放按钮必须渲染居中 SVG 图标而非 Unicode 字符');
      assert.ok(!playBtn.textContent.includes('▶') && !playBtn.textContent.includes('⏸'), '#268 不得残留偏移的 Unicode 符号');
      const btnStyle = env.window.getComputedStyle(playBtn);
      // jsdom 31 按 CSS 规范对 flex 子项执行 blockify（inline-flex 计算为 flex），二者均为居中弹性容器。
      assert.ok(['inline-flex', 'flex'].includes(btnStyle.display), '#268 按钮须为弹性居中容器，实际：' + btnStyle.display);
      assert.strictEqual(btnStyle.alignItems, 'center');
      assert.strictEqual(btnStyle.justifyContent, 'center');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await run('5. #269 证券分析页研究分析文章整张卡片点击与键盘回车均跳转文章浏览页', async () => {
    const env = bootFrontendEnv({
      html: `<!DOCTYPE html><html><head><style>${readPublic('css/stock-analysis.css')}</style></head><body>
        <div id="security-hub-bar" hidden></div>
        <button id="security-watchlist-toggle" hidden></button>
        <button id="security-write-article-btn" hidden></button>
        <span id="stock-analysis-articles-count">0</span>
        <div id="stock-hub-arbitrage" hidden></div>
        <div id="stock-hub-bonds" hidden></div>
        <div id="stock-hub-articles"></div>
      </body></html>`,
      scripts: ['public/shared/ui-actions.js', 'public/js/security-hub.js'],
    });
    try {
      const opened = [];
      env.window.escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      env.window.switchMain = async (tab) => { opened.push({ tab }); };
      env.window.ksOpenArticle = (id, _s, opts) => { opened.push({ id, returnTarget: opts && opts.returnTarget }); };
      env.window.securityHubPresenter = {
        state: {
          context: { security: { canonical_code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock } },
        },
      };

      env.window.securityHubRenderContext({
        security: { canonical_code: TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock, name: '腾讯控股', asset_class: 'stock', market: 'HK' },
        relatedArticles: [{
          id: 29,
          title: '六福集团：5倍PE深度复盘',
          summary: '整卡可点击测试摘要文本',
          author_nickname: '存在',
          published_at: '2026-12-13T08:56:55Z',
          comment_count: 0,
          relation_label: '本股',
        }],
        relatedArticlesTotal: 1,
        relatedArticlesHasMore: false,
        userContext: { canWriteArticle: true },
      });

      const card = env.document.querySelector('.hub-art-card[data-hub-article-id="29"]');
      const summary = card.querySelector('.hub-art-sum');
      const titleBtn = card.querySelector('.hub-art-title-btn');
      assert.strictEqual(card.getAttribute('role'), 'link');
      assert.strictEqual(card.getAttribute('tabindex'), '0');
      assert.strictEqual(env.window.getComputedStyle(card).cursor, 'pointer', '整张卡片须呈 pointer 手型');

      // 点击摘要文字区域 → 跳转文章浏览页
      userEvents.click(env.window, summary);
      await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(opened.filter(x => x.id === 29).length, 1, '点击摘要区应跳转文章浏览页');
      assert.strictEqual(opened.find(x => x.id === 29).returnTarget.code, TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock);

      // 点击标题按钮 → 同样跳转文章浏览页且不触发重复跳转
      userEvents.click(env.window, titleBtn);
      await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(opened.filter(x => x.id === 29).length, 2, '点击标题按钮应跳转文章浏览页（仅一次）');

      // 键盘 Enter 聚焦卡片本身 → 跳转文章浏览页
      card.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(opened.filter(x => x.id === 29).length, 3, '键盘 Enter 应跳转文章浏览页');

      // 页内展开区内部点击不得误触发跳转
      const inlineReader = env.document.getElementById('stock-hub-articles-reader-29');
      inlineReader.hidden = false;
      inlineReader.innerHTML = '<div class="inside-reader">内部文本</div>';
      userEvents.click(env.window, inlineReader.querySelector('.inside-reader'));
      await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(opened.filter(x => x.id === 29).length, 3, '点击页内展开区不得误触发跳转');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await run('6. #271 写文章页全宽无两端留空（大纲宽度不变）+ 顶栏次要按钮收纳进「更多工具」下拉', async () => {
    const indexHtml = readPublic('index.html');
    const ksCss = readPublic('css/knowledge.css') + '\n' + readPublic('css/knowledge-editor.css');
    const env = bootFrontendEnv({
      html: `<!DOCTYPE html><html><head><style>${ksCss}</style></head><body>`
        + indexHtml.slice(indexHtml.indexOf('<div class="main-page" id="main-knowledge">'), indexHtml.indexOf('<div class="main-page" id="main-stock-analysis">'))
        + '</body></html>',
      scripts: ['public/js/api/client.js', 'public/js/presenters/knowledge-presenter.js', 'public/js/knowledge.js'],
    });
    try {
      const page = env.document.querySelector('.ks-page');
      page.setAttribute('data-view', 'edit');
      const editView = env.document.getElementById('ks-edit-view');
      editView.classList.remove('hidden');

      const pageStyle = env.window.getComputedStyle(page);
      const shellStyle = env.window.getComputedStyle(env.document.querySelector('.ks-shell'));
      const canvasStyle = env.window.getComputedStyle(env.document.querySelector('.ks-studio-canvas'));
      const outlineStyle = env.window.getComputedStyle(env.document.querySelector('.ks-studio-outline'));
      assert.strictEqual(pageStyle.maxWidth, '1240px', '#274 编辑态 .ks-page 须对齐全站 1240px 顶栏版心');
      assert.strictEqual(shellStyle.maxWidth, 'none', '#271 编辑态 .ks-shell 必须全宽铺开');
      assert.strictEqual(canvasStyle.maxWidth, 'none', '#271 默认编辑画布宽度必须放开');
      assert.ok(outlineStyle.flex.includes('220px') || outlineStyle.flexBasis === '220px', '#271 实时大纲宽度保持 220px 不变');

      // 顶栏更多工具按钮折叠交互
      env.window.initKnowledgeEvents();
      const moreBtn = env.document.getElementById('ks-studio-more-btn');
      const moreMenu = env.document.getElementById('ks-studio-more-menu');
      const outlineWrap = env.document.getElementById('ks-studio-outline-wrap');
      const outlineBtn = env.document.getElementById('ks-studio-outline-toggle');
      assert.ok(moreBtn && moreMenu, '必须存在顶栏「更多工具」按钮与下拉菜单');
      assert.ok(moreMenu.classList.contains('hidden'), '默认折叠隐藏次要工具菜单');
      assert.ok(moreMenu.contains(outlineBtn), '大纲/全屏/导入/导出等次要工具应收纳在更多菜单内');

      // 点击打开菜单
      userEvents.click(env.window, moreBtn);
      assert.strictEqual(moreMenu.classList.contains('hidden'), false, '点击「更多工具」应展开下拉菜单');
      assert.strictEqual(moreBtn.getAttribute('aria-expanded'), 'true');

      // 点击菜单项后生效并自动收起菜单
      userEvents.click(env.window, outlineBtn);
      assert.strictEqual(outlineWrap.classList.contains('hidden'), true, '点击「显示/隐藏大纲」应切换大纲显示');
      assert.strictEqual(moreMenu.classList.contains('hidden'), true, '执行菜单项后应自动收起菜单');
      assert.strictEqual(moreBtn.getAttribute('aria-expanded'), 'false');
    } finally {
      env.close();
    }
  });

  const failed = results.filter(r => r[0] === 'FAIL');
  console.log(`\n反馈 #250/#261 修订与 #266–#271 跨层回归：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// @test-tier: pure
'use strict';

// ========== 线上反馈 #239–#246 跨层接缝与毒性边界回归测试（2026-12-12） ==========
// 严格遵循 .agents/skills/site-regression-test/SKILL.md：
// 1) #239：在线课程后台紧凑布局与清晰模块分类（独立授课团队/学员白名单模块卡片 + 后台分段标签 + 左栏对齐）；
// 2) #240：同步产物 cunzaimarkdown v1.0.23 编辑器与阅读端待办清单及表格单元格列表段落 margin 清零；
// 3) #241：真实 Express 路由 /api/bond-analysis/list/securities -> client.js -> bond-list-presenter -> BondMarks
//          覆盖上市可转债/强赎监控/下修监控/可转债安全性/可转债估值全部 5 张表的持仓行底色与切账号清理（含 64 位 ID 毒性夹具）；
// 4) #242：共享业务表格吸底横向滚动条（18px/16px）与表内横向滚动条计算样式验证；
// 5) #243 + #244：常见指数放入首页最上方、点击卡片跳市场周期，刷新行情走黑色 Toast 弱提示而非内联占位状态栏；
// 6) #245：港股选股实时/归档/单股/搜索中文名称回退 SQL 与主档中文名保护逻辑；
// 7) #246：市场周期指数分位点逻辑（evolvingBands 动态分位曲线、PE 负值排序、floor 分位、rank/(n-1) 与 IQR 限幅）
//          与股债分析（stock-analysis-valuation-chart.js）数学逐点完全一致。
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

const ROOT = path.resolve(__dirname, '..', '..');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  [PASS] ' + name);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log('  [FAIL] ' + name + ' :: ' + (err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : err));
  }
}

async function main() {
  await check('#239 在线课程后台贴合左导航紧凑风格与清晰模块分类（顶栏分段 + 独立授课团队与学员白名单模块）', async () => {
    const env = bootFrontendEnv({
      htmlPath: 'public/admin.html',
      executePageScripts: false,
      styles: ['shared/style.css', 'css/courses.css'],
      scripts: [
        'js/utils.js',
        'js/api/client.js',
        'js/api/courses-api.js',
        'js/presenters/admin-courses-presenter.js',
        'js/views/admin-courses-view.js',
      ],
    });
    try {
      const { window, document } = env;
      const host = document.getElementById('view-courses');
      const P = window.AdminCoursesPresenter;
      P.state.loading = false;
      P.state.sub = 'manage';
      P.state.capabilities = { canManageAny: true, canGradeAny: true };
      P.state.courses = [{
        id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        title: '投资系列课程',
        status: 'published',
        accessLevel: 'paid_member',
        lessonCount: 1,
        canManage: true,
        canGrade: true,
      }];
      P.state.selectedCourseId = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
      P.state.courseDetail = {
        course: {
          id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          title: '投资系列课程',
          status: 'published',
          accessLevel: 'paid_member',
          summary: '测试简介',
          showBilibiliLink: true,
        },
        chapters: [{
          id: 'ch-1',
          title: '投资系列课程第一课',
          status: 'published',
          lessons: [{
            id: 'ls-1',
            title: '区分投资与投机',
            status: 'published',
            videoBvid: 'BV1RaCczHEKJ',
            videoPage: 1,
            assignmentMode: 'none',
          }],
        }],
        staff: [{ id: 'st-1', username: 'daicunzai', nickname: '存在', staff_role: 'manager' }],
        enrollments: [{ id: 'en-1', username: 'member1', nickname: '学员甲', status: 'active', note: '首期' }],
      };

      window.adminCoursesViewRender();

      assert.ok(host.querySelector('.crs-admin-tabbar .admin-segmented.crs-admin-segmented'), '后台顶部切换应复用 admin-segmented 紧凑分段栏');
      const staffMod = host.querySelector('[data-course-module="staff"]');
      const enrollMod = host.querySelector('[data-course-module="enrollments"]');
      assert.ok(staffMod && enrollMod, '授课团队与学员白名单应拆分为两个独立模块卡片');
      assert.notStrictEqual(staffMod, enrollMod);
      assert.strictEqual(staffMod.querySelector('.crs-admin-module-kicker').textContent, '授课团队');
      assert.strictEqual(staffMod.querySelector('.crs-admin-module-count').textContent, '1 人');
      assert.strictEqual(enrollMod.querySelector('.crs-admin-module-kicker').textContent, '学员权限');
      assert.strictEqual(enrollMod.querySelector('.crs-admin-module-count').textContent, '1 人');
      assert.strictEqual(host.querySelector('.crs-Outline-card .crs-admin-module-count').textContent, '1 章 · 1 课时');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await check('#240 同步产物 cunzaimarkdown v1.0.23：表格内待办清单与列表段落清零底部空白', async () => {
    const manifest = require('../../public/vendor/cunzaimarkdown/manifest.json');
    assert.ok(manifest.version >= '1.0.23', '站点同步的 cunzaimarkdown 应已更新至 >=1.0.23，实际: ' + manifest.version);

    const env = bootFrontendEnv({
      html: `<!doctype html><html><head></head><body>
        <div class="crs-field">
          <div class="se-prosemirror cme-content">
            <table><tbody><tr><td>
              <ul data-type="taskList">
                <li data-type="taskItem" data-checked="true">
                  <label><input type="checkbox" checked><span></span></label>
                  <div><p>范德萨</p></div>
                </li>
              </ul>
            </td></tr></tbody></table>
          </div>
        </div>
      </body></html>`,
      loadStyles: false,
    });
    try {
      const { window, document } = env;
      for (const rel of ['public/vendor/cunzaimarkdown/reader.css', 'public/vendor/cunzaimarkdown/editor.css', 'public/css/courses.css']) {
        const s = document.createElement('style');
        s.textContent = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        document.head.appendChild(s);
      }
      const ul = document.querySelector('td > ul[data-type="taskList"]');
      const p = document.querySelector('ul[data-type="taskList"] li > div > p');
      const label = document.querySelector('ul[data-type="taskList"] li > label');
      const ulStyle = window.getComputedStyle(ul);
      const pStyle = window.getComputedStyle(p);
      const labelStyle = window.getComputedStyle(label);
      assert.strictEqual(ulStyle.marginBottom, '0px', '表格单元格内待办清单 ul margin-bottom 应为 0px');
      assert.strictEqual(pStyle.marginBottom, '0px', '待办清单内段落 p margin-bottom 应为 0px');
      assert.strictEqual(labelStyle.marginBottom, '0px', '待办清单复选框 label 不应叠加下边距');
    } finally {
      env.close();
    }
  });

  await check('#241 + #242 持仓可转债 5 张列表跨层接缝高亮（含切账号/游客 0 请求/毒性 64 位 ID）与加粗横滚条', async () => {
    let heldApiHits = 0;
    const app = express();
    app.get('/api/bond-analysis/list/securities', (_req, res) => {
      heldApiHits++;
      res.json({
        data: [
          { code: '113050.SH', name: '南银转债', held: true, watchlisted: false, type: 'bond' },
          { code: '127085.SZ', name: '天箭转债', held: true, watchlisted: true, type: 'bond' },
          { code: '110085.SH', name: '通22转债', held: false, watchlisted: true, type: 'bond' }, // 仅自选未持仓不得高亮
          { code: '600519.SH', name: '贵州茅台', held: true, watchlisted: false, type: 'stock' },
        ],
      });
    });

    await withExpressBridge(app, async (bridge) => {
      const env = bootFrontendEnv({
        htmlPath: 'public/index.html',
        executePageScripts: false,
        styles: ['shared/style.css', 'css/bond-valuation.css'],
        scripts: [
          'shared/core-date.js',
          'js/utils.js',
          'js/api/client.js',
          'shared/bond-marks.js',
          'shared/bond-list-contract.js',
          'js/bond-list.js',
          'js/presenters/bond-list-presenter.js',
          'js/bond-redemption.js',
          'js/presenters/bond-redemption-presenter.js',
          'js/bond-revision.js',
          'js/presenters/bond-revision-presenter.js',
          'js/bond-safety.js',
          'js/presenters/bond-safety-presenter.js',
          'js/bond-valuation.js',
          'js/presenters/bond-valuation-presenter.js',
        ],
        fetch: bridge.fetch,
      });
      try {
        const { window, document } = env;

        // #242 吸底横向滚动条高度应加粗至 18px（原 12px 太细难拖）
        const floatBar = document.createElement('div');
        floatBar.className = 'biz-table-floating-scroll';
        document.body.appendChild(floatBar);
        assert.strictEqual(window.getComputedStyle(floatBar).height, '18px', '吸底横向滚动条高度应为 18px');

        // 1) 游客态：0 请求、无高亮
        window.username = null;
        window.accountIdentity = '';
        await window.ensureHeldBondCodes();
        assert.strictEqual(heldApiHits, 0, '游客态不得请求本人持仓接口');

        // 2) 登录态（含 64 位十六进制 accountIdentity 毒性夹具）
        window.username = 'tester';
        window.accountIdentity = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
        const sampleRows = [
          { bond_code: '113050', security_code: '113050', ts_code: '113050.SH', bond_name: '南银转债', stock_name: '南京银行', business_status: 'tracking', eval_class: 'normal' },
          { bond_code: '127085', security_code: '127085', ts_code: '127085.SZ', bond_name: '天箭转债', stock_name: '天箭科技', business_status: 'near', eval_class: 'low' },
          { bond_code: '110085', security_code: '110085', ts_code: '110085.SH', bond_name: '通22转债', stock_name: '通威股份', business_status: 'tracking', eval_class: 'normal' },
        ];
        window.bondListState.rows = sampleRows;
        window.bondListState.filtered = sampleRows;
        window.bondListState.loaded = true;
        window.bondRedemptionState.rows = sampleRows;
        window.bondRedemptionState.filtered = sampleRows;
        window.bondRedemptionState.loaded = true;
        window.bondRevisionState.rows = sampleRows;
        window.bondRevisionState.filtered = sampleRows;
        window.bondRevisionState.loaded = true;
        window.bondSafetyState.rows = sampleRows;
        window.bondSafetyState.filtered = sampleRows;
        window.bondSafetyState.loaded = true;
        window.bondValState.data = { total: 3, data: sampleRows };

        await window.ensureHeldBondCodes(true);
        assert.strictEqual(heldApiHits, 1, '登录后应通过真实 client.js 拉取一次本人持仓证券');

        const tables = [
          ['上市可转债', '#bond-list-table'],
          ['强赎监控', '#bond-redemption-table'],
          ['下修监控', '#bond-revision-table'],
          ['可转债安全性', '#bond-safety-table'],
          ['可转债估值', '#bond-val-table'],
        ];
        for (const [label, sel] of tables) {
          const rows = Array.from(document.querySelectorAll(sel + ' tbody tr'));
          assert.strictEqual(rows.length, 3, label + ' 应渲染 3 行');
          assert.ok(rows[0].classList.contains('bond-held-row'), label + ' 持仓上交所转债 113050 应标 bond-held-row');
          assert.ok(rows[1].classList.contains('bond-held-row'), label + ' 持仓深交所转债 127085 应标 bond-held-row');
          assert.ok(!rows[2].classList.contains('bond-held-row'), label + ' 仅自选未持仓转债 110085 不得高亮');
          const heldTdBg = window.getComputedStyle(rows[0].querySelector('td')).backgroundColor;
          assert.ok(heldTdBg && heldTdBg !== 'rgba(0, 0, 0, 0)' && heldTdBg !== 'transparent', label + ' 持仓行单元格应有明确背景色');
        }

        // 3) 退出登录：立即清空全部 5 张表高亮
        window.username = null;
        window.accountIdentity = '';
        window.bondListResetAccount();
        for (const [label, sel] of tables) {
          const heldCount = document.querySelectorAll(sel + ' tbody tr.bond-held-row').length;
          assert.strictEqual(heldCount, 0, label + ' 退出登录后应立即清除持仓行高亮');
        }
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  await check('#243 + #244 常见指数位于首页最上方、刷新走黑色 Toast 弱提示且点击卡片跳市场周期', async () => {
    const app = express();
    const overviewPayload = {
      asOfDate: '2026-12-11',
      hasRealtime: true,
      lastDataTime: '2026-12-11 09:41',
      indices: [
        {
          indexCode: '000001.SH', name: '上证指数', latestClose: 3610.06, displayClose: 3610.06,
          latestDate: '2026-12-11', displayTime: '2026-12-11 09:41', isRealtime: true,
          periods: { '1d': { pct: -1.17, baseClose: 3652.8, sparkline: [3650, 3630, 3610.06] }, '1w': { pct: 1.5, baseClose: 3556, sparkline: [3560, 3610.06] } },
        },
        {
          indexCode: '000300.SH', name: '沪深300', latestClose: 3959.67, displayClose: 3959.67,
          latestDate: '2026-12-11', displayTime: '2026-12-11 09:41', isRealtime: true,
          periods: { '1d': { pct: -1.43, baseClose: 4017.1, sparkline: [4010, 3980, 3959.67] }, '1w': { pct: 0.8, baseClose: 3928, sparkline: [3930, 3959.67] } },
        },
      ],
    };
    const historyCalls = [];
    app.get('/api/market-volatility/indices/overview', (_req, res) => res.json(overviewPayload));
    app.post('/api/market-volatility/indices/refresh', (_req, res) => {
      res.json({ ok: true, message: '已刷新最新实时行情', overview: overviewPayload });
    });
    app.get('/api/market-volatility/indices/history', (req, res) => {
      historyCalls.push(req.query.code);
      res.json({ index: { indexCode: req.query.code, name: '上证指数' }, history: [] });
    });

    await withExpressBridge(app, async (bridge) => {
      const env = bootFrontendEnv({
        htmlPath: 'public/index.html',
        executePageScripts: false,
        styles: ['shared/style.css', 'css/market-volatility.css'],
        scripts: [
          'shared/core-date.js',
          'shared/core-quote.js',
          'js/utils.js',
          'js/api/client.js',
          'js/market-cycle-indices.js',
          'js/presenters/market-cycle-indices-presenter.js',
          'js/home-dashboard.js',
        ],
        fetch: bridge.fetch,
      });
      try {
        const { window, document } = env;
        const switchedTo = [];
        window.switchMain = async (main) => { switchedTo.push(main); };

        // 1) 首页区块顺序：常见指数必须在最上方
        window.applyHomeOrder(document, false);
        const firstSection = document.querySelector('.home-dashboard-shell').firstElementChild;
        assert.strictEqual(firstSection.id, 'home-section-indices', '常见指数模块必须位于首页最上方');

        // 2) 首页加载仅请求 overview，不额外拉历史，渲染出 2 张卡片
        await window.loadMarketCycleIndices(true, { skipHistory: true });
        assert.strictEqual(historyCalls.length, 0, '首页加载常见指数不应多发历史曲线请求');
        assert.strictEqual(document.querySelectorAll('#home-mvi-cards .mvi-card').length, 2, '首页最上方应渲染常见指数卡片');
        assert.strictEqual(document.getElementById('home-mvi-status').hidden, true);
        assert.strictEqual(document.getElementById('mvi-status').hidden, true);

        // 3) #243 点击「刷新行情」走黑色 Toast 弱提示，状态栏保持隐藏不占位
        await window.mviRefreshRealtime();
        const toastEl = document.getElementById('toast');
        assert.strictEqual(toastEl.textContent, '已刷新最新实时行情', '刷新成功应通过 #toast 黑色弱提示展示');
        assert.ok(toastEl.classList.contains('show'), 'Toast 应处于可见 show 状态');
        assert.strictEqual(document.getElementById('mvi-status').textContent, '', '市场周期内联状态栏不得残留刷新成功文案');
        assert.strictEqual(document.getElementById('mvi-status').hidden, true, '市场周期内联状态栏应保持 hidden');
        assert.strictEqual(document.getElementById('home-mvi-status').hidden, true, '首页内联状态栏应保持 hidden');

        // 4) 首页点击某张指数卡片 -> 切到市场周期并加载该指数历史（等待异步历史回调彻底完成再关闭 JSDOM）
        const firstCard = document.querySelector('#home-mvi-cards .mvi-card[data-mvi-index="000001.SH"]');
        userEvents.click(window, firstCard);
        for (let i = 0; i < 40 && (historyCalls.length === 0 || (window.mviState && window.mviState.loadingHistory)); i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(switchedTo[0], 'market-volatility', '点击首页常见指数卡片应进入市场周期页');
        assert.strictEqual(window.mviState.selectedCode, '000001.SH');
        assert.strictEqual(historyCalls[0], '000001.SH');
        assertSettledUI(env, { statusSelectors: ['#mvi-status', '#home-mvi-status'] });
      } finally {
        env.close();
      }
    });
  });

  await check('#246 市场周期指数分位点逻辑与股债分析股票分位点逻辑逐项完全一致（动态演进分位线 + PE负值 + rank/(n-1)）', async () => {
    const env = bootFrontendEnv({
      htmlPath: 'public/index.html',
      executePageScripts: false,
      styles: ['shared/style.css', 'css/stock-analysis.css', 'css/market-volatility.css'],
      scripts: [
        'shared/core-date.js',
        'shared/date-range-control.js',
        'js/utils.js',
        'js/stock-analysis-valuation-chart.js',
        'js/market-cycle-indices.js',
        'js/presenters/market-cycle-indices-presenter.js',
      ],
    });
    try {
      const { window, document } = env;
      window.stockAnalysisPercent = (p) => (p == null ? '--' : (p * 100).toFixed(2) + '%');

      // 构造含正数、负 PE 的历史序列，分别喂给股债分析与市场周期指数图
      const rows = [
        { date: '2021-01-04', price: 10, close: 10, pe: 12, pb: 1.2 },
        { date: '2021-06-01', price: 20, close: 20, pe: 25, pb: 2.0 },
        { date: '2022-01-04', price: 15, close: 15, pe: -8, pb: 1.5 },
        { date: '2023-01-04', price: 18, close: 18, pe: 18, pb: 1.8 },
        { date: '2024-01-04', price: 12, close: 12, pe: 15, pb: 1.3 },
        { date: '2025-01-04', price: 22, close: 22, pe: 20, pb: 2.2 },
      ];

      // 渲染股债分析 PE 分位图
      const stockRoot = document.getElementById('stock-analysis-percentiles');
      stockRoot.setAttribute('data-mode', 'pe');
      window.stockAnalysisRenderValuationChart({
        history: rows,
        current: { price: 22, pe: 20, pb: 2.2 },
      });

      // 渲染市场周期指数 PE 分位图
      window.mviState.mode = 'pe';
      window.mviState.selectedCode = '000300.SH';
      window.mviState.range = '10y';
      window.mviState.overview = { asOfDate: '2025-01-04', indices: [{ indexCode: '000300.SH', name: '沪深300' }] };
      window.mviState.historyCache['000300.SH'] = { index: { indexCode: '000300.SH', name: '沪深300' }, history: rows };
      window.mviRenderChartSection();

      const mviBox = document.getElementById('mvi-chart-box');
      // 1) 必须使用 <path class="band20/50/80"> 动态演进分位曲线，不再是水平直线 <line>
      assert.strictEqual(mviBox.querySelectorAll('line.band20, line.band50, line.band80').length, 0, '不得退化为未来函数水平直线');
      const band20Path = mviBox.querySelector('path.band20').getAttribute('d');
      const band50Path = mviBox.querySelector('path.band50').getAttribute('d');
      const band80Path = mviBox.querySelector('path.band80').getAttribute('d');
      assert.ok(band20Path && band50Path && band80Path, '应绘制 20%/50%/80% 动态演进分位路径');

      // 2) 验证动态演进：前中后点的 Y 坐标必须随历史演进而变化（非恒定水平线）
      const extractYs = (d) => d.trim().split(/\s+/).filter((_, i) => i % 2 === 1).map(Number);
      assert.ok(new Set(extractYs(band50Path)).size > 1, '50% 分位线应随截至当日历史样本动态演进');

      // 3) 数值口径与股债分析完全一致：负 PE(-8) 排在正 PE 之后，有效样本 6 个，顺序 [12, 15, 18, 20, 25, -8]
      //    rank(20) = 3 -> 3 / (6 - 1) = 60.00%；p20=15, p50=18, p80=25
      const stats = window.MviPercentileLogic.computeStatistics(rows, 'pe', 20);
      assert.deepStrictEqual(Array.from(stats.positive), [12, 15, 18, 20, 25, -8], 'PE 负值排序应与股债分析完全一致');
      assert.deepStrictEqual(Array.from(stats.bands), [15, 18, 25], '20%/50%/80% 分位点值应与股债分析 floor 索引完全一致');
      assert.strictEqual(Number((stats.percentile * 100).toFixed(2)), 60.00, '区间分位排名应与股债分析 rank/(n-1) 一致');

      const stockHeadText = stockRoot.querySelector('.stock-analysis-valuation-head').textContent;
      const mviSummaryText = document.getElementById('mvi-summary').textContent;
      assert.ok(stockHeadText.includes('60.00%') && mviSummaryText.includes('60.00%'), '两端页面展示的区间分位百分比必须完全一致');
      assert.ok(mviBox.querySelector('.valuation-negative-line'), 'PE 含负值时应与股债分析一致绘制负值红线');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await check('#245 港股中文名称优先与主档中文名防英文覆盖契约（实时选股/单股/搜索/主档写入）', async () => {
    const stockSelectionRepo = require('../repositories/stockSelectionRepository');
    const settingsRepo = require('../repositories/stockSelection/settingsRepository');
    const bondAnalysisRepo = require('../repositories/bondAnalysisRepository');
    const securityIdentity = require('../services/securityIdentity');

    const capturedSql = [];
    const mockTx = {
      query: async (sql) => {
        capturedSql.push(String(sql));
        return { rows: [] };
      },
    };

    await stockSelectionRepo.loadUniverse({ market: 'HK', asOfDate: '2026-12-11' }, mockTx);
    await stockSelectionRepo.loadUniverseRoster({ market: 'HK', asOfDate: '2026-12-11' }, mockTx);
    await stockSelectionRepo.findCandidate({ runId: 1, code: '01114.HK' }, mockTx);
    await stockSelectionRepo.findInstrumentMeta({ tsCode: '01114.HK' }, mockTx);
    await settingsRepo.resolveInstrumentsByCodes({ market: 'HK', codes: ['01114.HK'] }, mockTx);
    await bondAnalysisRepo.searchSecurities({ like: '%华晨%', prefix: '华晨%', exact: '华晨' }, mockTx);

    for (let i = 0; i < capturedSql.length; i++) {
      const sql = capturedSql[i];
      if (sql.includes('stock_selection_runs')) continue;
      assert.ok(sql.includes('market_quote_cache') && sql.includes('[一-龥]'), '第 ' + i + ' 条港股查询必须包含含汉字的腾讯缓存中文名回退');
    }

    // 校验 bondAnalysisRepository.listOwnedSecurities 同时覆盖 11xxxx 上交所转债、.SH/.SZ 后缀与 quantity > 0
    const ownedSql = [];
    await bondAnalysisRepo.listOwnedSecurities({ username: 'tester' }, {
      query: async (sql) => { ownedSql.push(String(sql)); return { rows: [] }; },
    });
    assert.ok(ownedSql[0].includes('^(6|11)') && ownedSql[0].includes('quantity, 0) > 0'), 'listOwnedSecurities 必须识别 11xxxx 上交所转债并过滤零持仓');

    // 校验 ensureInstrumentIdentity 不会用英文名覆盖已有中文名
    const identitySql = [];
    await securityIdentity.ensureInstrumentIdentity(
      { canonicalCode: '01114.HK', name: 'BRILLIANCE CHI', assetClass: 'stock', market: 'HK', exchangeCode: 'HKEX', currencyCode: 'HKD' },
      async (sql) => {
        identitySql.push(String(sql));
        return { rows: [{ instrument_id: 1, canonical_code: '01114.HK', name: '华晨中国', company_id: 1 }] };
      },
    );
    assert.ok(
      identitySql[0].includes("core.instruments.name ~ '[一-龥]'") && identitySql[0].includes("EXCLUDED.name !~ '[一-龥]'"),
      'ensureInstrumentIdentity 禁止用非中文名覆盖已有中文名'
    );
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\nfeedback-online-239-246: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

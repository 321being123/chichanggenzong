// 线上反馈 #163-#172 回归测试。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { growthMetric, threeYearAverageGrowth } = require('../domain/stockValuation');
const hk = require('../services/hkSecurityAnalysis');
const classroomPrecheckService = require('../services/classroomPrecheckService');
const classroomRepo = require('../repositories/classroomRepository');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed += 1;
    console.log('  ✗ ' + name + ' —— ' + (err && err.stack ? err.stack : err));
  }
}

(async () => {
  console.log('--- 线上反馈 #163-#172 回归测试 ---');

  await test('#163 禁用与只读灰色蒙版灰度减半（50% 透明度）并保留禁止光标/选区能力', () => {
    const css = read('public/shared/style.css');
    assert.ok(css.includes('--bg-disabled: rgba(226, 232, 240, 0.5);'), '--bg-disabled 须设为 50% 透明灰');
    assert.ok(css.includes('box-shadow: inset 0 0 0 999px rgba(148, 163, 184, 0.08);'), '禁用蒙版叠层须减半为 0.08');
    assert.ok(css.includes('box-shadow: inset 0 0 0 999px rgba(148, 163, 184, 0.07);'), '只读蒙版叠层须减半为 0.07');
    assert.ok(!css.includes('box-shadow: inset 0 0 0 999px rgba(148, 163, 184, 0.16)'), '不得保留过重的 0.16 禁用蒙版');
  });

  await test('#164 现金流量表「现金流入/现金流出」与「现金流量净额」保持同级（二级）同色且与一级/三级小计区分', () => {
    const css = read('public/css/stock-analysis.css');
    const l0 = css.match(/\.stock-analysis-statements-table\s+tr\.statement-section\.statement-level-0\s+th\{([^}]*)\}/);
    const l1 = css.match(/\.stock-analysis-statements-table\s+tr\.statement-section\.statement-level-1\s+th\{([^}]*)\}/);
    const total = css.match(/\.stock-analysis-statements-table\s+\.statement-role-total\s+th[^{]*\{([^}]*)\}/);
    const subtotal = css.match(/\.stock-analysis-statements-table\s+\.statement-role-subtotal\s+th\{([^}]*)\}/);
    assert.ok(l0 && l1 && total && subtotal);
    const colorOf = (block) => (block.match(/color:\s*([^;}]+)/) || [])[1];
    assert.strictEqual(colorOf(l0[1]), '#1e3a8a', '一级标题保持深蓝 #1e3a8a');
    assert.strictEqual(colorOf(l1[1]), '#0f766e', '二级分组标题（现金流入/现金流出）统一为深青绿 #0f766e');
    assert.strictEqual(colorOf(total[1]), '#0f766e', '同级净额行（经营/投资/筹资活动产生的现金流量净额）同为深青绿 #0f766e');
    assert.strictEqual(colorOf(subtotal[1]), '#9f1239', '三级小计（现金流入/流出小计）保持绛红 #9f1239 区分');
  });

  await test('#165 股票筛选（投资要义与格雷厄姆）实时与归档提示均包含原始股票数、符合要求数、入选数', () => {
    const svcSrc = read('server/services/stockSelectionService.js');
    assert.match(svcSrc, /summary:\s*\{\s*universeCount:\s*summaryUniverseCount,\s*passedCount:\s*summaryPassedCount,\s*selectedCount:\s*summarySelectedCount/, '实时选股响应须包含完整漏斗计数 summary');
    assert.match(svcSrc, /poolSize:\s*ranked\.length,\s*passed:\s*evaluated\.filter/, '格雷厄姆方案 quality 须提供 passed 符合要求数量');

    const dom = new JSDOM('<!doctype html><html><body><div id="ss-run-header"></div></body></html>');
    const viewJs = read('public/js/stock-selection.js');
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      escapeHtml: (s) => String(s == null ? '' : s),
      console,
    };
    vm.runInNewContext(viewJs, sandbox);

    // 格雷厄姆实时视图
    sandbox.ssRenderRealtimeHeader({
      scheme: 'graham_net_net',
      asOfDate: '2026-12-01',
      realtimeTotal: 589,
      realtimeMeta: {
        asOfDate: '2026-12-01',
        strategyCode: 'graham_net_net',
        durationMs: 300,
        summary: { universeCount: 589, passedCount: 42, selectedCount: 30, pendingCount: 5 },
      },
      portfolio: { members: new Array(30).fill({}) },
    });
    const grahamText = dom.window.document.getElementById('ss-run-header').textContent;
    assert.ok(grahamText.includes('筛选原始股票 589 只'), '格雷厄姆提示应显示筛选原始股票数量');
    assert.ok(grahamText.includes('符合要求 42 只'), '格雷厄姆提示应显示符合要求股票数量');
    assert.ok(grahamText.includes('入选 30 只'), '格雷厄姆提示应显示入选股票数量');

    // 投资要义 V2 实时视图
    sandbox.ssRenderRealtimeHeader({
      scheme: 'essentials',
      strategyCode: 'v2_joint_pb',
      asOfDate: '2026-12-01',
      realtimeTotal: 690,
      realtimeMeta: {
        asOfDate: '2026-12-01',
        strategyCode: 'v2_joint_pb',
        durationMs: 400,
        quality: { universeCount: 690, passed: 88, pendingCount: 0 },
      },
      portfolio: { members: new Array(30).fill({}) },
    });
    const v2Text = dom.window.document.getElementById('ss-run-header').textContent;
    assert.ok(v2Text.includes('筛选原始股票 690 只'), '投资要义提示应显示筛选原始股票数量');
    assert.ok(v2Text.includes('符合要求 88 只'), '投资要义提示应显示符合要求股票数量');
    assert.ok(v2Text.includes('入选 30 只'), '投资要义提示应显示入选股票数量');
  });

  await test('#166/#178 目录保留紧凑箭头，子目录由按钮与 hidden 同步控制', () => {
    const css = read('public/css/knowledge.css');
    assert.match(css, /#ks-read-outline \.ks-outline-toggle::before[\s\S]*border-right: 2px solid/);
    assert.match(css, /#ks-read-outline ul\[hidden\]\s*\{\s*display: none/);
    const dom = new JSDOM('<div id="outline"><ul><li><span><svg class="vditor-outline__action"></svg><span>父标题</span></span><ul><li><span><svg class="vditor-outline__action"></svg><span>子标题</span></span><ul><li>末级</li></ul></li></ul></li></ul></div>');
    const source = read('public/js/knowledge.js');
    const handler = source.slice(source.indexOf('function ksBindOutlineToggles('), source.indexOf('function ksPaintArticle('));
    const { document } = dom.window;
    const outline = document.getElementById('outline');
    vm.runInNewContext(handler + '\nksBindOutlineToggles(outline);', { document, outline });
    const [outer, inner] = outline.querySelectorAll('button');
    const children = outer.parentElement.nextElementSibling;
    const grandchildren = inner.parentElement.nextElementSibling;
    let bubbled = 0;
    outline.addEventListener('click', () => { bubbled++; });
    inner.click();
    assert.strictEqual(grandchildren.hidden, true);
    outer.click();
    assert.strictEqual(outer.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(children.hidden, true);
    assert.strictEqual(children.hasAttribute('style'), false);
    outer.click();
    assert.strictEqual(outer.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(children.hidden, false);
    assert.strictEqual(grandchildren.hidden, true, '父目录重开保留子级折叠状态');
    assert.strictEqual(bubbled, 0, '折叠不触发标题跳转');
    outer.nextElementSibling.click();
    assert.strictEqual(bubbled, 1, '标题继续交给原跳转处理');
    dom.window.close();
  });

  await test('#167 盈利增长口径说人话、明确缺少哪项数据、支持悬停浮框且最新报告期不再裸显日期', () => {
    // 1. 后端 domain 口径
    const missing = growthMetric(null, 100, 10, {
      subject: '归母净利润', startYear: 2015, endYear: 2025, availableRange: '2019–2025', availableCount: 7,
    });
    assert.strictEqual(missing.value, null);
    assert.ok(missing.method.includes('缺少2015年'), '数据不足须说明具体缺哪一年');
    assert.ok(missing.detail.includes('2019–2025'), '浮框详述须给出已入库年份范围');

    const lossTurn = growthMetric(100, -44.76, 3, { subject: '归母净利润', startYear: 2022, endYear: 2025 });
    assert.strictEqual(lossTurn.method, '累计变动幅度（含亏损，非年化）');
    assert.ok(lossTurn.detail.includes('负数无法开方'), '浮框须用大白话解释为何非年化');

    const avgMissing = threeYearAverageGrowth(null, 50, { availableRange: '2019–2025', availableCount: 7 });
    assert.ok(avgMissing.method.includes('缺少十年前年报'), '十年三年均值数据不足须说明缺十年前年报');

    // 2. 港股分析：扣非缺口使用通用文案，最新报告期同比口径清晰
    const hkAnnual = [];
    for (let y = 2019; y <= 2025; y += 1) {
      hkAnnual.push({ period_end: `${y}-12-31`, period_type: 'annual', currency: 'CNY', profit: y === 2025 ? -20 : 100, equity: 1000, operating: 80, report_ids: [{ kind: 'income', report_id: y }] });
    }
    const hkInterim = [
      { period_end: '2026-06-30', period_type: 'semiannual', currency: 'CNY', profit: -100, report_ids: [{ kind: 'income', report_id: 202606 }] },
      { period_end: '2025-06-30', period_type: 'semiannual', currency: 'CNY', profit: 50, report_ids: [{ kind: 'income', report_id: 202506 }] },
    ];
    const hkAnalysis = hk.buildHkAnalysis({ reportFacts: [...hkInterim, ...hkAnnual] }, { tsCode: '00598.HK' });
    assert.strictEqual(hkAnalysis.growth.periods[3].deducted.method, '港股财报未单独披露，现有数据接口未提供该指标');
    assert.strictEqual(hkAnalysis.growth.latest_interim_yoy.parent_method, '2026中报较2025中报同比');
    assert.strictEqual(hkAnalysis.growth.latest_interim_yoy.deducted_method, '港股财报未单独披露，现有数据接口未提供该指标');

    // 3. 前端渲染兼容旧缓存快照（带符号变化率/数据不足/裸日期）并生成 .analysis-help 悬停浮框
    const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-growth"></div></body></html>');
    const js = read('public/js/stock-analysis.js');
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      escapeHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      fmtGroupedNumber: (v, d) => Number(v).toFixed(d == null ? 2 : d),
      stockAnalysisPercent: (v) => (v == null ? '--' : (Number(v) * 100).toFixed(2) + '%'),
      console,
    };
    sandbox.window.AppTooltip = {};
    vm.runInNewContext(js, sandbox);
    sandbox.stockAnalysisRenderGrowth({
      ten_year_average: { value: null, early_average: 100, late_average: null, method: '数据不足' },
      periods: {
        3: { parent: { value: -1.4476, method: '带符号变化率，非CAGR' }, deducted: { value: null, method: '港股财报未披露扣非（理杏仁亦无）', detail: '理杏仁港股数据接口未提供' } },
        5: { parent: { value: 0.12, method: 'CAGR' }, deducted: { value: null, method: '港股财报未单独披露扣非净利润' } },
        10: { parent: { value: null, method: '数据不足' }, deducted: { value: null, method: '港股财报未单独披露扣非净利润' } },
      },
      latest_interim_yoy: { end_date: '2026-06-30', parent: -6.1934, deducted: null },
    }, {
      market: 'HK',
      ts_code: '00598.HK',
      stability: { years: [2025, 2024, 2023, 2022, 2021, 2020, 2019].map((y) => ({ year: String(y) })) },
    });
    const el = dom.window.document.getElementById('stock-analysis-growth');
    const text = el.textContent;
    assert.ok(!text.includes('带符号变化率，非CAGR'), '旧快照不得再出现“带符号变化率，非CAGR”黑话');
    assert.ok(text.includes('累计变动幅度（含亏损，非年化）'), '旧快照应转为大白话口径');
    assert.ok(text.includes('缺少十年前年报（已入库7年）'), '旧快照十年三年均值应标明已入库年数与缺失项');
    assert.strictEqual(el.querySelector('tbody tr td:nth-child(2)').textContent, '--', '缺少均值不能当零计算');
    assert.ok(text.includes('缺少2015年归母净利润年报'), '旧快照近10年缺失应标明具体缺哪一年');
    assert.ok(text.includes('2026中报较2025中报同比'), '最新报告期同比口径不得直接裸显 2026-06-30');
    assert.ok(!/>\s*2026-06-30\s*</.test(el.innerHTML), '口径列单元格不得直接显示裸日期');
    assert.ok(text.includes('港股财报未单独披露，现有数据接口未提供该指标'), '港股扣非同比行应说明未披露而非显示日期');
    assert.ok(!el.innerHTML.includes('理杏仁'), '旧缓存的标题和浮框均使用通用文案');
    const helpSpans = el.querySelectorAll('tbody td:nth-child(3) .analysis-help[data-help]');
    assert.ok(helpSpans.length >= 6, '口径列须挂载 .analysis-help[data-help] 支持鼠标悬停浮框说明');
  });

  await test('#168 持仓管理子导航「交易」更名为「交易录入」', () => {
    const html = read('public/index.html');
    assert.ok(html.includes('<button class="nav-tab" data-page="trades">交易录入</button>'), '持仓管理子标签必须为「交易录入」');
    assert.ok(!html.includes('<button class="nav-tab" data-page="trades">交易</button>'), '不得保留旧「交易」文案');
  });

  await test('#169 全站模块纵向间距统一为 --section-gap 令牌且证券分析消除双重外边距叠加', () => {
    const styleCss = read('public/shared/style.css');
    const saCss = read('public/css/stock-analysis.css');
    const fbCss = read('public/css/feedback.css');
    const ssCss = read('public/css/stock-selection.css');
    assert.ok(styleCss.includes('--section-gap: var(--sp-4);'), 'style.css 须定义全站统一间距令牌 --section-gap');
    assert.ok(styleCss.includes('margin-bottom: var(--section-gap);'), '共享页头与 table-wrap 须引用 --section-gap');
    assert.ok(saCss.includes('.stock-analysis-shell>.stock-analysis-hero,.stock-analysis-shell>.table-wrap'), '证券分析 flex 容器须清零子项重复 margin 消除双重间距');
    assert.ok(saCss.includes('.hub-bar[hidden]'), '隐藏的 #security-hub-bar 不得占位');
    assert.ok(fbCss.includes('gap: var(--section-gap);'), '反馈页须引用 --section-gap');
    assert.ok(ssCss.includes('margin-bottom: var(--section-gap);'), '股票筛选页须引用 --section-gap');
  });

  await test('#170 模拟股市真实场次股票池桌面端单行紧凑排布不换行且移动端保持 16px/44px 规范', () => {
    const css = read('public/css/classroom.css');
    assert.match(css, /\.teacher-industry-row\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*nowrap;/, '桌面端每组股票池应单行排布不换行');
    assert.match(css, /\.teacher-industry-row\s+\.teacher-ind-code\s*\{[^}]*flex:\s*1 1 112px;/, '股票代码输入框宽度应紧凑避免过多留白');
    assert.match(css, /@media\s*\(max-width:\s*760px\)[\s\S]*\.teacher-industry-row\s*\{[^}]*flex-wrap:\s*wrap;/, '移动端允许自然折行');
    assert.match(css, /@media\s*\(max-width:\s*760px\)[\s\S]*\.teacher-industry-row\s+\.cr-input\s*\{[^}]*font-size:\s*16px;[^}]*min-height:\s*44px;/, '移动端输入框须保持 16px 字号与 44px 触控高度');
  });

  await test('#171 模拟股市预检在 core.company_instruments 存在多条关系行时不误报重复证券身份', async () => {
    const repoSrc = read('server/repositories/classroomRepository.js');
    assert.match(repoSrc, /SELECT DISTINCT ON \(i\.instrument_id\)/, 'fetchInstrumentsByCodes 必须按 instrument_id 去重避免 company_instruments 多行扩散');
    const svcSrc = read('server/services/classroomPrecheckService.js');
    assert.ok(svcSrc.includes('const resolvedInstruments = Array.from(instByCode.values())'), '预检重复身份校验必须基于去重后的 instByCode');

    // 实测反例：模拟 fetchInstrumentsByCodes 返回某股票两条重复 company_instruments 行时，预检不得报“解析到重复的证券身份”
    const origFetch = classroomRepo.fetchInstrumentsByCodes;
    const origDates = classroomRepo.fetchCnOpenTradeDates;
    const origCal = classroomRepo.fetchCnCalendarSummaryByYear;
    const origBond = classroomRepo.fetchBondWealthIndexSeries;
    const origSov = classroomRepo.fetchSovereignYieldCount;
    const origCbStats = classroomRepo.fetchCbCalibrationSampleStats;
    const origCbBuckets = classroomRepo.fetchCbCalibrationBuckets;
    const origBars = classroomRepo.fetchDailyBarsWithAdj;
    const origVals = classroomRepo.fetchDailyValuations;
    const origSusp = classroomRepo.fetchSuspensions;
    const origTree = classroomRepo.fetchSw2021IndustryTree;
    const origMem = classroomRepo.fetchSw2021MembershipsByInstrumentIds;
    try {
      const codes = [
        '601899.SH', '600111.SH', '000807.SZ',
        '601111.SH', '600018.SH', '600026.SH',
        '000753.SZ', '600805.SH', '000025.SZ',
        '600598.SH', '600737.SH', '600962.SH',
      ];
      const baseRows = codes.map((code, idx) => ({
        instrument_id: String(1000 + idx),
        canonical_code: code,
        name: '股票' + idx,
        market: 'CN',
        asset_class: 'stock',
        list_date: '2005-01-01',
        delist_date: null,
        status: 'listed',
        industry_node_id: String(100 + Math.floor(idx / 3)),
        industry_code: 'SW' + Math.floor(idx / 3),
        sw_industry_name: '行业' + Math.floor(idx / 3),
        taxonomy_code: 'SW2021',
      }));
      // 模拟 600962.SH 与 000025.SZ 因 company_instruments 多行返回重复 instrument_id 行
      const dupRows = [...baseRows, { ...baseRows[8] }, { ...baseRows[11], taxonomy_code: '', sw_industry_name: '' }];
      classroomRepo.fetchInstrumentsByCodes = async () => dupRows;
      classroomRepo.fetchCnOpenTradeDates = async () => {
        const out = [];
        for (let y = 2010; y <= 2025; y += 1) {
          out.push(`${y}-01-04`, `${y}-06-15`, `${y}-12-30`);
        }
        return out;
      };
      classroomRepo.fetchCnCalendarSummaryByYear = async () => {
        const out = [];
        for (let y = 2011; y <= 2025; y += 1) out.push({ year: y, total_days: 365, open_days: 242 });
        return out;
      };
      classroomRepo.fetchBondWealthIndexSeries = async () => [];
      classroomRepo.fetchSovereignYieldCount = async () => ({ cnt: 0 });
      classroomRepo.fetchCbCalibrationSampleStats = async () => ({ cnt: 0, cb_count: 0 });
      classroomRepo.fetchCbCalibrationBuckets = async () => [];
      classroomRepo.fetchDailyBarsWithAdj = async () => [];
      classroomRepo.fetchDailyValuations = async () => [];
      classroomRepo.fetchSuspensions = async () => [];
      classroomRepo.fetchSw2021IndustryTree = async () => [0, 1, 2, 3].map((i) => ({
        industry_node_id: String(100 + i), parent_id: null, level: 1, industry_code: 'SW' + i, industry_name: '行业' + i,
      }));
      classroomRepo.fetchSw2021MembershipsByInstrumentIds = async () => baseRows.map((r) => ({
        instrument_id: r.instrument_id, industry_node_id: r.industry_node_id,
      }));

      const report = await classroomPrecheckService.runRealPrecheck({
        startYear: 2011,
        industries: [0, 1, 2, 3].map((i) => ({
          industryName: '行业' + i,
          industryNodeId: String(100 + i),
          codes: codes.slice(i * 3, i * 3 + 3),
        })),
      }, {});
      assert.ok(
        !(report.blockers || []).some((b) => b.includes('解析到重复的证券身份')),
        '同代码因 company_instruments 重复行返回时，不得误报「解析到重复的证券身份」'
      );
    } finally {
      classroomRepo.fetchInstrumentsByCodes = origFetch;
      classroomRepo.fetchCnOpenTradeDates = origDates;
      classroomRepo.fetchCnCalendarSummaryByYear = origCal;
      classroomRepo.fetchBondWealthIndexSeries = origBond;
      classroomRepo.fetchSovereignYieldCount = origSov;
      classroomRepo.fetchCbCalibrationSampleStats = origCbStats;
      classroomRepo.fetchCbCalibrationBuckets = origCbBuckets;
      classroomRepo.fetchDailyBarsWithAdj = origBars;
      classroomRepo.fetchDailyValuations = origVals;
      classroomRepo.fetchSuspensions = origSusp;
      classroomRepo.fetchSw2021IndustryTree = origTree;
      classroomRepo.fetchSw2021MembershipsByInstrumentIds = origMem;
    }
  });

  await test('#174/#175 预览和直接创建有阶段反馈并复用确认标识', async () => {
    const dom = new JSDOM(read('public/classroom.html'), {
      url: 'https://example.test/classroom.html?view=teacher',
      runScripts: 'outside-only',
    });
    const w = dom.window;
    const d = w.document;
    const byId = (id) => d.getElementById(id);
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    let finishPreview;
    const confirmations = [];
    let previews = 0;
    w.classroomApi = {
      getMe: async () => ({ username: 'teacher', permissions: ['classroom.teach'] }),
      adminList: async () => ({ items: [] }),
      adminPreview: () => {
        previews++;
        return new Promise((resolve) => { finishPreview = resolve; });
      },
      adminConfirm: async (payload) => {
        confirmations.push(payload);
        throw new Error('网络中断');
      },
    };
    try {
      w.eval(read('public/js/presenters/classroom-presenter.js'));
      w.eval(read('public/shared/classroom-company-name.js'));
      w.eval(read('public/js/classroom.js'));
      await flush();
      assert.strictEqual(byId('cr-banner').textContent, '');
      const previewButton = byId('btn-teacher-preview');
      const createButton = byId('btn-teacher-create');
      const progress = byId('teacher-create-progress');
      const status = byId('teacher-create-status');
      previewButton.click();
      assert.match(status.textContent, /正在核验/);
      assert.strictEqual(progress.hidden, false);
      createButton.click();
      assert.strictEqual(previews, 1);
      const title = byId('teacher-new-title');
      title.value = '新配置';
      title.dispatchEvent(new w.Event('input', { bubbles: true }));
      const preview = { pass: true, previewId: 'preview1', mode: 'demo', startYear: 2011, endYear: 2025, expiresAt: Date.now() + 60000 };
      finishPreview(preview);
      await flush();
      assert.strictEqual(byId('btn-teacher-confirm').hidden, true, '迟到的旧配置预览不得生效');
      createButton.click();
      assert.strictEqual(previews, 2);
      finishPreview(preview);
      await flush();
      assert.match(byId('teacher-create-error').textContent, /网络中断/);
      assert.strictEqual(progress.hidden, true);
      assert.strictEqual(createButton.hidden, true);
      assert.strictEqual(byId('teacher-preview-result').querySelector('a[target="_blank"]').getAttribute('href'), '/classroom.html?preview=preview1');
      byId('btn-teacher-confirm').click();
      await flush();
      assert.strictEqual(previews, 2, '重试确认须复用准备好的预览');
      assert.strictEqual(confirmations.length, 2);
      assert.deepStrictEqual(confirmations[0], confirmations[1]);
    } finally {
      w.close();
    }
  });

  await test('#172 首页主导航移除擅自增加的「模拟股市」入口，保留用户菜单原入口', () => {
    const html = read('public/index.html');
    const dom = new JSDOM(html);
    const navTabs = dom.window.document.querySelectorAll('.main-nav .main-tab');
    assert.strictEqual(navTabs.length, 10, '顶部主导航恢复为 10 个原有入口');
    assert.strictEqual(dom.window.document.querySelector('.main-nav a[href="/classroom.html"]'), null, '主导航不得包含模拟股市入口');
    const sessionJs = read('public/js/session.js');
    assert.ok(sessionJs.includes("href: '/classroom.html'"), '右上角用户菜单继续保留模拟股市入口');
  });

  console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
  if (failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

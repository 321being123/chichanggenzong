// 线上反馈 #119（重开）与 #155-#162 回归测试。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const hk = require('../services/hkSecurityAnalysis');
const pbRepo = require('../repositories/pbProjectionRepository');
const selectionRepo = require('../repositories/stockSelectionRepository');
const selectionService = require('../services/stockSelectionService');
const classroomPrecheckService = require('../services/classroomPrecheckService');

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
  console.log('--- 线上反馈 #119（重开）与 #155-#162 回归测试 ---');

  await test('#155 净利润与分红柱图在金额为 0 时不绘制任何柱体，非零正负值仍正常绘制', () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-stability"></div></body></html>');
    const chartCode = read('public/js/stock-analysis-chart.js');
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      CoreDate: { todayInZone: () => '2026-12-01', subtractYears: () => '2016-12-01' },
      DateRangeControl: { render: () => '', bind: () => {} },
      ChartInteraction: { bind: () => {} },
      escapeHtml: (s) => String(s == null ? '' : s),
      stockAnalysisMoney: (n) => String(n),
      stockAnalysisPercent: (n) => (n == null ? '--' : (n * 100).toFixed(1) + '%'),
      stockAnalysisNumber: (n) => String(n),
      stockAnalysisCurrencyName: () => '元',
      stockAnalysisState: { data: { display: { currency: 'CNY' } } },
    };
    sandbox.window.stockAnalysisState = sandbox.stockAnalysisState;
    sandbox.window.stockAnalysisCurrencyName = sandbox.stockAnalysisCurrencyName;
    vm.runInNewContext(chartCode, sandbox);
    sandbox.window.stockAnalysisRenderStability({
      years: [
        { year: '2024', profit: -50000000, dividend: 0, payout_ratio: 0 },
        { year: '2023', profit: 0, dividend: 25000000, payout_ratio: null },
        { year: '2022', profit: 100000000, dividend: 0, payout_ratio: 0 },
      ],
      dividend_history: [],
    }, { start: '2020-01-01', end: '2026-12-01', activeYears: 10 });
    const el = dom.window.document.getElementById('stock-analysis-stability');
    const dividendRects = el.querySelectorAll('svg rect.dividend');
    const profitRects = el.querySelectorAll('svg rect.profit');
    assert.strictEqual(dividendRects.length, 1, '分红为 0 的年份不得绘制红色柱体，仅非零分红年绘制 1 根');
    assert.strictEqual(profitRects.length, 2, '盈利为 0 的年份不得绘制盈利柱体，正/负非零年各绘制 1 根');
  });

  await test('#156 股市波动页顶部与筛选栏下方无多余空隙，空状态提示不占位', () => {
    const css = read('public/css/market-volatility.css');
    assert.match(css, /\.mv-hero\{[^}]*margin:0 0 16px;/, '.mv-hero 顶部外边距必须归零以与全局 20px 页边距对齐');
    assert.match(css, /\.mv-status:empty\{display:none\}/, '空的 .mv-status 不得占用额外纵向间距');
    assert.match(css, /\.mv-controls\{[^}]*margin-bottom:16px;/, '筛选栏底部保持标准 16px 间距');
    assert.match(css, /\.mvi-cards-grid\{[^}]*margin:0 0 16px[;}]/, '指数卡片网格顶部不再叠加多余外边距');
  });

  await test('#157 港股盈利增长支持 3/5/10 年增速、十年三年均值与最新中报同比，且兼容存量 hk-8 快照无写回补算', () => {
    const annualFacts = [];
    for (let y = 2013; y <= 2025; y += 1) {
      annualFacts.push({
        period_end: `${y}-12-31`,
        period_type: 'annual',
        currency: 'CNY',
        profit: 100 * Math.pow(1.1, y - 2013),
        equity: 1000,
        operating: 120,
        report_ids: [{ kind: 'income', report_id: y }],
      });
    }
    const interimFacts = [
      { period_end: '2026-06-30', period_type: 'semiannual', currency: 'CNY', profit: 150, report_ids: [{ kind: 'income', report_id: 202606 }] },
      { period_end: '2025-06-30', period_type: 'semiannual', currency: 'CNY', profit: 120, report_ids: [{ kind: 'income', report_id: 202506 }] },
    ];
    const analysis = hk.buildHkAnalysis({ reportFacts: [...interimFacts, ...annualFacts] }, { tsCode: '01919.HK' });
    assert.strictEqual(analysis.display.formula_version, 'hk-8', '保持 hk-8 公式版本兼容现网快照契约');
    assert.strictEqual(analysis.growth.status, 'available');
    // growthMetric 返回的是年化复合增速 CAGR（约 10%）
    assert.ok(Math.abs(analysis.growth.periods[3].parent.value - 0.1) < 1e-4, '3年归母年化增速应约 10%');
    assert.ok(Math.abs(analysis.growth.periods[5].parent.value - 0.1) < 1e-4, '5年归母年化增速应约 10%');
    assert.ok(Math.abs(analysis.growth.periods[10].parent.value - 0.1) < 1e-4, '10年归母年化增速应约 10%');
    assert.strictEqual(analysis.growth.periods[3].deducted.value, null);
    assert.match(analysis.growth.periods[3].deducted.method, /港股财报未单独披露，现有数据接口未提供该指标/);
    // threeYearAverageGrowth 返回（近期三年均值 - 十年前三年均值）÷ 十年前三年均值，10% 年化下 10 年总增幅为 1.1^10 - 1 ≈ 159.37%
    assert.ok(analysis.growth.ten_year_average.value !== null && Math.abs(analysis.growth.ten_year_average.value - (Math.pow(1.1, 10) - 1)) < 1e-3, '十年三年均值总增幅应约 159.37%');
    assert.ok(Math.abs(analysis.growth.latest_interim_yoy.parent - 0.25) < 1e-6, '中报同比应为 (150-120)/120 = 25%');

    // 存量 hk-8 快照若 growth 为空，读取时纯内存补算且不修改原对象
    const legacyHk8 = {
      market: 'HK',
      display: { formula_version: 'hk-8', field_status: {} },
      stability: {
        status: 'available',
        years: annualFacts.slice().reverse().map(f => ({ year: f.period_end.slice(0, 4), profit: f.profit, profit_currency: f.currency })),
      },
      growth: { ten_year_average: {}, periods: {}, latest_interim_yoy: null, status: 'insufficient_history' },
    };
    const safe = hk.publicSnapshotOf(legacyHk8);
    assert.strictEqual(safe.growth.status, 'available', '存量空 growth 快照读取时应实时补算');
    assert.ok(Math.abs(safe.growth.periods[3].parent.value - 0.1) < 1e-4, '实时补算后的 3 年增速应约 10%');
    assert.deepStrictEqual(legacyHk8.growth.periods, {}, '纯内存补算不得污染原快照对象');
  });

  await test('#158 知识分享工具栏按钮禁止换行（#187 起元信息与相关股票改为紧凑单排可折叠）', () => {
    const css = read('public/css/knowledge.css');
    assert.match(css, /\.ks-back-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/, '.ks-back-btn 必须不换行且不被压缩');
    assert.match(css, /\.ks-toolbar\s+\.ks-back-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/, '工具栏内的我的草稿/返回按钮禁止折行');
    assert.match(css, /\.ks-toolbar\s+\.ks-entity-filter\s*\{[^}]*flex:\s*0 1 240px;/, '工具栏关联证券筛选器不再写死过宽导致挤压按钮');
    assert.match(css, /\.ks-meta\s+\.ks-entity-badges\s*\{[^}]*display:\s*inline-flex;[^}]*flex-wrap:\s*nowrap;/, '#187：元信息与相关股票胶囊改为同行紧凑排布');
  });

  await test('#160 实时选股 SQL 去 OR/去嵌套循环/索引友好及 Web 低优先级预热钩子完整', () => {
    const pbSql = read('server/repositories/pbProjectionRepository.js');
    assert.match(pbSql, /EDGE_AGGREGATE_ALL_SQL[\s\S]*UNION ALL/, '全量 PB 极值查询必须拆分 OR 为 UNION ALL 以命中复合索引');
    assert.match(pbSql, /EDGE_AGGREGATE_SCOPED_SQL[\s\S]*UNION ALL/, '子集 PB 极值查询必须拆分 OR 为 UNION ALL 以命中复合索引');
    assert.strictEqual(typeof pbRepo.loadProjectedPbWindow, 'function');

    const selSql = read('server/repositories/stockSelectionRepository.js');
    assert.match(selSql, /r\.report_kind = 'balance'/, 'loadEquityFacts 主查询应先走 report_kind=balance 索引');
    assert.match(selSql, /r\.report_kind <> 'balance'/, 'loadEquityFacts 必须对未命中公司做兜底兼容以保测试/历史一致性');
    const divSqlObj = selectionRepo.buildAnnualDividendsSql('CN');
    const divSql = typeof divSqlObj === 'string' ? divSqlObj : divSqlObj.text;
    assert.match(divSql, /annual_ends AS MATERIALIZED/, 'loadAnnualDividends 的 annual_ends 必须物化避免 38M 行嵌套循环');
    assert.match(divSql, /ae\.fiscal_year/, '分红按年聚合应基于预计算 fiscal_year 做 Hash Join');
    assert.match(selSql, /\(fr\.report_type = '1' OR fr\.report_type IS NULL\)/, 'loadGrahamBalanceFacts 必须去掉 COALESCE 包装以命中倒序索引');

    assert.strictEqual(typeof selectionService.screenPrewarmEnabled, 'function');
    assert.strictEqual(typeof selectionService.prewarmRealtimeScreenOnce, 'function');
    assert.strictEqual(typeof selectionService.startRealtimeScreenPrewarm, 'function');
    assert.strictEqual(typeof selectionService.stopRealtimeScreenPrewarm, 'function');
    // 测试环境自动关闭后台预热，避免后台定时器干扰用例退出
    assert.strictEqual(selectionService.screenPrewarmEnabled(), false);

    const appJs = read('server/app.js');
    assert.ok(appJs.includes('stockSelectionService.startRealtimeScreenPrewarm()'), '生产启动时应开启低优先级预热');
    assert.ok(appJs.includes('stockSelectionService.stopRealtimeScreenPrewarm()'), '停机时应停止预热定时器');
  });

  await test('#161 股票分析三表标题层级字号严格递减且一二级颜色清晰区分', () => {
    const css = read('public/css/stock-analysis.css');
    const l0 = css.match(/\.stock-analysis-statements-table\s+tr\.statement-section\.statement-level-0\s+th\{([^}]*)\}/);
    const l1 = css.match(/\.stock-analysis-statements-table\s+tr\.statement-section\.statement-level-1\s+th\{([^}]*)\}/);
    const total = css.match(/\.stock-analysis-statements-table\s+\.statement-role-total\s+th[^{]*\{([^}]*)\}/);
    const subtotal = css.match(/\.stock-analysis-statements-table\s+\.statement-role-subtotal\s+th\{([^}]*)\}/);
    assert.ok(l0 && l1 && total && subtotal, '三表必须定义完整的一级、二级、总计、小计标题样式');
    assert.match(l0[1], /font-size:\s*14px/, '一级标题字号应为 14px');
    assert.match(l1[1], /font-size:\s*13px/, '二级标题字号应小于一级（13px）');
    assert.match(total[1], /font-size:\s*13px/, '子项总计字号不得大于一级标题');
    const colorOf = (block) => (block.match(/color:\s*([^;}]+)/) || [])[1];
    assert.notStrictEqual(colorOf(l0[1]), colorOf(l1[1]), '一级标题与二级标题颜色不得相同');
    assert.notStrictEqual(colorOf(l0[1]), colorOf(total[1]), '一级标题与二级总计行颜色应有区分');
    assert.strictEqual(colorOf(l1[1]), colorOf(total[1]), '二级分组（现金流入/流出）与同级总计行（现金流量净额）应保持同级同色（#164）');
    assert.notStrictEqual(colorOf(l1[1]), colorOf(subtotal[1]), '二级同级标题与三级小计行颜色应有区分');
  });

  await test('#162 全站禁用与非可复制只读输入框禁止显示文本光标且无法点击落焦', () => {
    const styleCss = read('public/shared/style.css');
    assert.match(styleCss, /:disabled\s*\{[^}]*caret-color:\s*transparent;[^}]*user-select:\s*none;/, '禁用输入框必须隐藏光标与选区');
    assert.match(styleCss, /\.share-manual-text\[readonly\]\s*\{[^}]*caret-color:\s*auto;[^}]*user-select:\s*text;/, '分享链接只读框保留可复制能力');

    // 在 JSDOM 中实际验证 mobile-ui.js 的全局拦截逻辑与弹窗焦点跳过逻辑
    const dom = new JSDOM(`<!doctype html><html><body>
      <input id="dis" type="number" value="250" disabled />
      <input id="ro" type="text" value="readonly-val" readonly />
      <input id="share" class="share-manual-text" type="text" value="https://example.com" readonly />
      <input id="ok" type="text" value="editable" />
    </body></html>`, { url: 'http://localhost/' });
    dom.window.matchMedia = () => ({ matches: false, addEventListener: () => {}, addListener: () => {} });
    const mobileCode = read('public/shared/mobile-ui.js');
    const context = {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      Element: dom.window.Element,
      Event: dom.window.Event,
      CustomEvent: dom.window.CustomEvent,
      MutationObserver: dom.window.MutationObserver,
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame: (cb) => cb(),
    };
    vm.runInNewContext(mobileCode, context);
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    const ro = dom.window.document.getElementById('ro');
    const share = dom.window.document.getElementById('share');
    const ok = dom.window.document.getElementById('ok');

    const roDown = new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    ro.dispatchEvent(roDown);
    assert.strictEqual(roDown.defaultPrevented, true, '点击只读不可复制输入框时应阻止默认落焦/光标行为');

    ro.focus();
    ro.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }));
    assert.notStrictEqual(dom.window.document.activeElement, ro, '只读不可复制输入框落焦后必须立即失焦');

    const shareDown = new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    share.dispatchEvent(shareDown);
    assert.strictEqual(shareDown.defaultPrevented, false, '分享链接只读框允许正常点击选中复制');

    const okDown = new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    ok.dispatchEvent(okDown);
    assert.strictEqual(okDown.defaultPrevented, false, '普通可编辑输入框不受影响');
  });

  await test('#119 课堂真实模式精简为仅「换一批」按钮，进入即自动给出 4 行业 + 12 只股票并统一缓存键', () => {
    const html = read('public/classroom.html');
    assert.ok(html.includes('id="btn-teacher-sample-next"'), '必须保留「换一批」按钮');
    assert.ok(!html.includes('id="btn-teacher-load-options"'), '已取消「加载一级行业」按钮');
    assert.ok(!html.includes('id="btn-teacher-random-year"'), '已取消「随机可用年份」按钮');
    assert.ok(!html.includes('id="btn-teacher-sample-all"'), '已取消多余的「随机抽样 4×3」按钮');

    const js = read('public/js/views/classroom-teacher-view.js') + '\n' + read('public/js/classroom.js');
    assert.match(js, /sampleTeacherSelection\(null,\s*false\)/, '切入真实模式或切换年份应直接自动抽样行业与 12 只股票');
    assert.ok(js.includes('teacherOptionsState.sampling'), '抽样进行中应加锁防止重复点击触发 429');

    const apiJs = read('public/js/api/classroom-api.js');
    assert.match(apiJs, /adminCreate[\s\S]*timeoutMs:\s*120000/, '课堂创建请求超时应覆盖预检与建场耗时');

    const svcSrc = read('server/services/classroomPrecheckService.js');
    assert.match(svcSrc, /snapDataVersion[\s\S]{0,400}repo\.fetchWindowPoolVersion/, '窗口行业池缓存键必须统一使用窗口级版本号，避免与 creation-options 缓存键错位');
    assert.ok(typeof classroomPrecheckService.sampleRealClassroomSelection === 'function');
  });

  console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
  if (failed > 0) process.exit(1);
})().catch(err => {
  console.error(err);
  process.exit(1);
});

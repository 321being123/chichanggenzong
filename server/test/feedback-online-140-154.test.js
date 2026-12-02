// 线上反馈 #140 / #145-#154 与存量 #86 / #115 / #117 / #118 / #119 回归测试。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { evaluateStockFreshness, isoDateSafe } = require('../services/analysisFreshness');
const { buildStatementPayload } = require('../services/stockStatementService');
const { resolveSw2021Level1Map } = require('../services/classroomPrecheckService');
const knowledgeRepository = require('../repositories/knowledgeRepository');
const stockSelectionRepository = require('../repositories/stockSelectionRepository');
const hkSingleStockRefresh = require('../services/hkSingleStockRefresh');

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
  console.log('--- 线上反馈 #140 / #145-#154 与存量收口回归 ---');

  await test('#140 只读/禁用输入框覆盖高特异性通用选择器并具备灰色禁用蒙版', () => {
    const css = read('public/shared/style.css');
    assert.ok(css.includes('--bg-disabled:'), '必须定义 --bg-disabled 语义令牌');
    assert.ok(
      css.includes('.form-group input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="hidden"]):disabled'),
      '必须以同级或更高特异性覆盖 .form-group input:not(...) 通用规则'
    );
    assert.ok(css.includes('--bg-disabled: rgba(226, 232, 240, 0.5)'), '禁用背景应使用 50% 透明度灰度令牌（#163）');
    assert.ok(css.includes('box-shadow: inset 0 0 0 999px rgba(148, 163, 184, 0.08)'), '禁用/只读态必须提供 50% 柔和灰色禁用蒙版（#163）');
    assert.ok(css.includes('.share-manual-text[readonly]'), '只读分享链接输入框仍需保持可复制视觉');
  });

  await test('#145 自定义角色新建/编辑改为页内全宽展开面板且保留保存前影响预览', () => {
    const accessJs = read('public/js/admin-access.js');
    const styleCss = read('public/shared/style.css');
    assert.ok(accessJs.includes('roleEditor: null'), 'accessState 必须维护页内角色编辑器状态');
    assert.ok(accessJs.includes('function accessRoleEditorPanelHtml'), '必须提供页内全宽角色编辑面板');
    assert.ok(!accessJs.includes('max-height:360px'), '不得再用 360px 限高弹窗裁切权限勾选列表');
    assert.ok(accessJs.includes('/preview'), '编辑现有自定义角色必须继续调用保存前影响预览');
    assert.ok(styleCss.includes('.role-editor-perm-grid'), '样式必须提供多列权限分组网格');
  });

  await test('#154 社群会员升格为管理后台一级独立菜单并从用户与权限子标签移除', () => {
    const adminHtml = read('public/admin.html');
    const adminJs = read('public/js/admin.js');
    const accessJs = read('public/js/admin-access.js');
    const memberJs = read('public/js/admin-membership.js');
    assert.ok(adminHtml.includes('data-view="membership">社群会员</button>'), '左侧菜单必须包含独立「社群会员」项');
    assert.ok(adminHtml.includes('id="view-membership"'), '内容区必须包含独立 view-membership 容器');
    assert.ok(adminJs.includes("membership: '社群会员'") && adminJs.includes("membership: ['access.manage']"), 'VIEW_TITLES 与 VIEW_PERMISSION 必须登记 membership');
    assert.ok(adminJs.includes("renderAdminMembership"), 'switchView 必须调度 renderAdminMembership');
    assert.ok(memberJs.includes('async function renderAdminMembership()'), 'admin-membership.js 必须提供独立视图渲染入口');
    assert.ok(!accessJs.includes("id: 'membership'"), '用户与权限子标签中不再内嵌 membership');
  });

  await test('#146 股票新鲜度日期按上海时区归一且读写水位同源，不再弹警告 Toast', () => {
    // 模拟 node-pg 在东八区把 DATE('2026-11-30') 解析为 2026-11-29T16:00:00.000Z
    const pgDate = new Date('2026-11-29T16:00:00.000Z');
    assert.strictEqual(isoDateSafe(pgDate), '2026-11-30', 'PG Date 必须按上海时区转成 2026-11-30 而非回退一天');
    const fresh = evaluateStockFreshness({
      watermark: {
        market: { trade_date: '2026-11-30' },
        financial: { report_end_date: '2026-09-30', report_ann_date: '2026-10-30' },
        dividend: { latest_ann_date: '2026-10-16', latest_ex_date: '2026-10-23' },
        guidance: { ann_date: '2026-07-08', end_date: '2026-06-30' },
        industry: { name: '航运' },
        controller: { name: '国务院国资委' },
        event: { latest_event_date: '2026-08-29' },
      },
      latestTradeDate: '2026-11-30',
      current: {
        financialEnd: '2026-09-30',
        financialAnn: '2026-10-30',
        dividendAnn: '2026-10-16',
        dividendEx: '2026-10-23',
        guidanceAnn: '2026-07-08',
        guidanceEnd: '2026-06-30',
        industryName: '航运',
        controllerName: '国务院国资委',
        eventDate: '2026-08-29',
      },
    });
    assert.strictEqual(fresh.needs_refresh, false, '同源水位刚刷新后不得误判为 needs_refresh');

    const repoSql = read('server/repositories/stockAnalysisRepository.js');
    assert.ok(repoSql.includes("to_char(max(trade_date), 'YYYY-MM-DD')"), 'readSnapshotFreshnessInputs 必须用 to_char 返回日期');
    assert.ok(repoSql.includes("WHEN t.taxonomy_code='SW2021' THEN 0"), '行业水位查询必须确定性排序（SW2021 优先）');

    const presenter = read('public/js/presenters/stock-analysis-presenter.js');
    assert.ok(!presenter.includes("showToast('数据待更新：'"), '打开个股快照不得弹黑底警告 Toast');
    const viewJs = read('public/js/stock-analysis.js');
    assert.ok(viewJs.includes('有更新可刷新'), '应在顶部数据日期栏温和提示待更新状态');
  });

  await test('#147/#149 财务三表口径列保持窄列居中、去除左侧竖条且保留层级缩进', () => {
    const css = read('public/css/stock-analysis.css');
    assert.ok(css.includes('.statement-level-0 th.statement-col-name'), '层级宽度/左内边距规则必须限定在科目名列');
    assert.ok(css.includes('tbody th.statement-col-basis{box-sizing:border-box;position:sticky;left:var(--stmt-col1-w);width:var(--stmt-col2-w);min-width:var(--stmt-col2-w);max-width:var(--stmt-col2-w);z-index:2;padding:4px 2px;white-space:nowrap;text-align:center;vertical-align:middle'), '口径列必须保持窄宽居中');
    assert.ok(!css.includes('inset 3px 0 0'), '分组标题行不得再出现左侧颜色竖条');
  });

  await test('#148 利润表「净利润」紧接「按经营持续性」「按所有权归属」，派生指标后置且仍归属净利润', () => {
    const payload = buildStatementPayload({
      market: 'CN',
      type: 'income',
      canonicalCode: '600519.SH',
      options: { compare: 'none' },
      rows: [{
        report_id: 1,
        period_end: '2025-12-31',
        period_type: 'annual',
        currency_code: 'CNY',
        accounting_standard: 'CAS',
        source_version: 'v1',
        statement_scope: 'consolidated',
        source_code: 'lixinger_official',
        statement_coverage: {
          fs_table_type: 'non_financial',
          requested_metric_codes: [
            'ps.np', 'ps.np_s_r', 'ps.npfco', 'ps.npfdco',
            'ps.npatshaoehopc', 'ps.npatoshopc', 'ps.npatmsh',
            'ps.npadnrpatoshaopc', 'ps.npadnrpatoshaopc_npatoshopc_r', 'ps.wroe', 'ps.wdroe',
          ],
          returned_metric_codes: [
            'ps.np', 'ps.np_s_r', 'ps.npfco', 'ps.npfdco',
            'ps.npatshaoehopc', 'ps.npatoshopc', 'ps.npatmsh',
            'ps.npadnrpatoshaopc', 'ps.npadnrpatoshaopc_npatoshopc_r', 'ps.wroe', 'ps.wdroe',
          ],
          complete: true,
        },
        ps_np: 100e8,
        ps_np_s_r: 0.35,
        ps_npfco: 100e8,
        ps_npfdco: 0,
        ps_npatshaoehopc: 95e8,
        ps_npatoshopc: 95e8,
        ps_npatmsh: 5e8,
        ps_npadnrpatoshaopc: 92e8,
        ps_npadnrpatoshaopc_npatoshopc_r: 0.968,
        ps_wroe: 0.25,
        ps_wdroe: 0.24,
      }],
    });
    const rows = payload.presentation.rows;
    const idxNp = rows.findIndex((r) => r.kind === 'field' && r.code === 'ps.np');
    const idxContSec = rows.findIndex((r) => r.kind === 'section' && r.label === '按经营持续性');
    const idxOwnSec = rows.findIndex((r) => r.kind === 'section' && r.label === '按所有权归属');
    const idxNpMargin = rows.findIndex((r) => r.kind === 'field' && r.code === 'ps.np_s_r');
    const idxDed = rows.findIndex((r) => r.kind === 'field' && r.code === 'ps.npadnrpatoshaopc');
    assert.ok(idxNp >= 0 && idxContSec === idxNp + 1, '净利润后必须立即跟随「按经营持续性」');
    assert.ok(idxOwnSec > idxContSec, '「按所有权归属」必须紧随「按经营持续性」之后');
    assert.ok(idxNpMargin > idxOwnSec && idxDed > idxOwnSec, '净利润率与扣非归母净利润必须排在两大法定分类之后');
    assert.strictEqual(rows[idxDed].group_id, 'group:净利润', '派生指标仍归属 group:净利润');
  });

  await test('#86 流量表严守累计环比 F-06 守卫，透传原生单季环比并在缺失原生单季比较时本地补算', () => {
    // 1) 原生单季同比/环比透传，同时累计当期行保持 F-06 守卫（不展示跨累计期环比）
    const nativeFlow = buildStatementPayload({
      market: 'CN',
      type: 'income',
      canonicalCode: '601919.SH',
      options: { compare: 'both' },
      rows: [{
        report_id: 10,
        period_end: '2026-09-30',
        period_type: 'q3',
        currency_code: 'CNY',
        accounting_standard: 'CAS',
        source_version: 'v1',
        statement_scope: 'consolidated',
        source_code: 'lixinger_official',
        ps_toi: 300e8,
        statement_comparisons: { qoq: { 'ps.toi': 0.125 }, single: { 'ps.toi': 110e8 }, single_yoy: { 'ps.toi': 0.2 }, single_qoq: { 'ps.toi': 0.1 } },
      }],
    });
    const toiField = nativeFlow.fields.find((f) => f.code === 'ps.toi');
    assert.strictEqual(toiField.values[0].qoq, null, 'F-06: 累计当期行仍严守不直接算环比');
    assert.strictEqual(toiField.values[0].qoq_reason, 'cumulative_flow_qoq_not_supported');
    assert.strictEqual(toiField.values[0].single_yoy, 0.2, '单季行必须透传原生单季同比');
    assert.strictEqual(toiField.values[0].single_qoq, 0.1, '单季行必须透传原生单季环比');

    // 2) 无原生 __statement_comparisons 时，同口径正基期应自动补算单季同比与单季环比
    const derived = buildStatementPayload({
      market: 'CN',
      type: 'income',
      canonicalCode: '601919.SH',
      options: { compare: 'both' },
      rows: [
        { report_id: 4, period_end: '2025-06-30', period_type: 'semiannual', fiscal_year: '2025', currency_code: 'CNY', accounting_standard: 'CAS', comp_type: '1', source_id: 2, source_version: 'v1', statement_scope: 'consolidated', source_code: 'lixinger_official', ps_toi: 220e8 },
        { report_id: 3, period_end: '2025-03-31', period_type: 'q1', fiscal_year: '2025', currency_code: 'CNY', accounting_standard: 'CAS', comp_type: '1', source_id: 2, source_version: 'v1', statement_scope: 'consolidated', source_code: 'lixinger_official', ps_toi: 100e8 },
        { report_id: 2, period_end: '2024-06-30', period_type: 'semiannual', fiscal_year: '2024', currency_code: 'CNY', accounting_standard: 'CAS', comp_type: '1', source_id: 2, source_version: 'v1', statement_scope: 'consolidated', source_code: 'lixinger_official', ps_toi: 180e8 },
        { report_id: 1, period_end: '2024-03-31', period_type: 'q1', fiscal_year: '2024', currency_code: 'CNY', accounting_standard: 'CAS', comp_type: '1', source_id: 2, source_version: 'v1', statement_scope: 'consolidated', source_code: 'lixinger_official', ps_toi: 80e8 },
      ],
    });
    const dToi = derived.fields.find((f) => f.code === 'ps.toi');
    // 2025 Q2 单季 = 220 - 100 = 120；2025 Q1 = 100 -> single_qoq = 0.2；2024 Q2 单季 = 180 - 80 = 100 -> single_yoy = 0.2
    assert.ok(Math.abs(dToi.values[0].single_value - 120) < 1e-6, '2025 Q2 单季应为 120 亿');
    assert.ok(Math.abs(dToi.values[0].single_yoy - 0.2) < 1e-6, '缺失原生比较时应补算单季同比 +20%');
    assert.ok(Math.abs(dToi.values[0].single_qoq - 0.2) < 1e-6, '缺失原生比较时应补算单季环比 +20%');
  });

  await test('#150 选股历史批次列表按期次去重最新修订并按日30/周5/季2收口', async () => {
    let capturedSql = '';
    const fakeTx = {
      query: async (sql) => {
        capturedSql = sql;
        return { rows: [] };
      },
    };
    await stockSelectionRepository.listRuns({
      market: 'CN', kind: 'daily', periodType: 'day', publishedOnly: true, limit: 20, offset: 0,
    }, fakeTx);
    assert.ok(capturedSql.includes('period_rev_rn = 1'), 'publishedOnly 列表必须按期次仅取最新修订版');
    assert.ok(capturedSql.includes('retention_rn <= 30'), '每日历史最多保留 30 期');
    assert.ok(capturedSql.includes('retention_rn <= 5'), '每周历史最多保留 5 期');
    assert.ok(capturedSql.includes('retention_rn <= 2'), '历史季度最多保留 2 期');
  });

  await test('#151/#153 知识库导出分类移动仓储方法并放行研究讨论选择分类', () => {
    assert.strictEqual(typeof knowledgeRepository.lockCategoryForUpdate, 'function', '必须导出 lockCategoryForUpdate');
    assert.strictEqual(typeof knowledgeRepository.findCategoryForOwner, 'function', '必须导出 findCategoryForOwner');
    assert.strictEqual(typeof knowledgeRepository.updateCategoryParent, 'function', '必须导出 updateCategoryParent');

    const routeJs = read('server/routes/knowledge.js');
    assert.ok(!routeJs.includes('研究讨论按关联标的组织，不支持新建笔记分类'), '服务端不再拒绝研究文章设置 category_id');
    assert.ok(routeJs.includes("router.post('/categories', requireLogin, requireKsWrite"), '研究讨论作者也可新建与管理自己的分类');

    const ksJs = read('public/js/knowledge.js');
    assert.ok(!ksJs.includes("sel.style.display = isResearch ? 'none' : ''"), '编辑器不再隐藏研究文章的分类选择器');
    const ksPres = read('public/js/presenters/knowledge-presenter.js');
    assert.ok(ksPres.includes('category_id: form.categoryId || null'), '保存研究文章时必须传递 category_id');
  });

  await test('#152 Markdown 加粗归一覆盖中文紧贴符号与误带空格且跳过代码块，宽表自动包滚动容器', () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="content"></div></body></html>');
    const ctx = {
      window: dom.window,
      document: dom.window.document,
      requestAnimationFrame: (fn) => fn(),
    };
    ctx.window.requestAnimationFrame = ctx.requestAnimationFrame;
    vm.runInNewContext(read('public/shared/md-safe.js'), ctx);
    const { normalizeInlineEmphasis, enhanceArticleTables } = ctx.window;

    const samples = [
      '首披次日涨停**+10.03%**；缩量至5.65%次日跌**-3.52%**',
      '复牌首日 +1.72%，** 5日累跌 -9.33%**（8日跌 -10.85%）',
      '看看**“真正可参与流通盘”里到底有百分之几会出来申报**',
      '复牌5日**-2.39%**（较涨停价**-14.90%**）',
      '**结论。**ST新潮',
      '真实收益 **`+14.64%`**，涨停**`+10.03%`**。',
    ];
    for (const s of samples) {
      const normalized = normalizeInlineEmphasis(s);
      assert.strictEqual(normalizeInlineEmphasis(normalized), normalized, 'normalizeInlineEmphasis 必须幂等：' + s);
    }
    assert.strictEqual(
      normalizeInlineEmphasis('首披次日涨停**+10.03%**；次日跌**-3.52%**'),
      '首披次日涨停 **+10.03%**；次日跌 **-3.52%**'
    );
    assert.strictEqual(
      normalizeInlineEmphasis('复牌首日 +1.72%，** 5日累跌 -9.33%**（8日跌）'),
      '复牌首日 +1.72%，**5日累跌 -9.33%**（8日跌）'
    );
    assert.strictEqual(
      normalizeInlineEmphasis('看看**“真正可参与流通盘”**'),
      '看看 **“真正可参与流通盘”**'
    );
    assert.strictEqual(
      normalizeInlineEmphasis('**结论。**ST新潮'),
      '**结论。** ST新潮'
    );
    // 围栏代码块与行内代码不得被误改
    const codeBlock = '```md\n涨停**+10.03%**\n```\n行内 `跌**-3.52%**` 保留';
    assert.strictEqual(normalizeInlineEmphasis(codeBlock), codeBlock, '代码块与行内代码必须原样保留');

    // 宽表包裹 .md-table-scroll
    const host = dom.window.document.getElementById('content');
    host.innerHTML = '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>';
    enhanceArticleTables(host);
    const wrap = host.querySelector('.md-table-scroll');
    assert.ok(wrap && wrap.querySelector('table'), '正文表格必须自动包裹 .md-table-scroll 容器');
    // 重复调用不得重复嵌套
    enhanceArticleTables(host);
    assert.strictEqual(host.querySelectorAll('.md-table-scroll').length, 1, 'enhanceArticleTables 必须幂等不重复嵌套');
  });

  await test('#119 模拟股市行业树解析严格排除孤立非一级节点', () => {
    const nodes = [
      { industry_node_id: 1, parent_id: null, industry_code: '480000', industry_name: '银行', level: 1 },
      { industry_node_id: 2, parent_id: 1, industry_code: '480100', industry_name: '国有大型银行', level: 2 },
      { industry_node_id: 3, parent_id: 2, industry_code: '480101', industry_name: '国有大型银行Ⅲ', level: 3 },
      // 模拟旧来源孤立节点（parent_id 为空但 level !== 1）
      { industry_node_id: 901, parent_id: null, industry_code: 'LEGACY_SHIP', industry_name: '水运', level: 3 },
      { industry_node_id: 902, parent_id: null, industry_code: 'LEGACY_FEED', industry_name: '饲料', level: 0 },
    ];
    const map = resolveSw2021Level1Map(nodes);
    assert.strictEqual(map.get('3').level1Name, '银行', '合法三级节点必须正确归并到 SW2021 一级行业');
    assert.strictEqual(map.has('901'), false, '孤立 level=3 节点不得被当成 SW2021 一级行业');
    assert.strictEqual(map.has('902'), false, '孤立 level=0 节点不得被当成 SW2021 一级行业');
  });

  await test('#115/#117/#118 港股单股刷新在复权因子为 0 或日线不足 2 年时触发 11 年行情与复权因子补齐', async () => {
    const src = read('server/services/hkSingleStockRefresh.js');
    assert.ok(
      src.includes('Number(coverage.adjustments || 0) === 0 || Number(coverage.bars || 0) < 500'),
      '港股单股刷新在缺复权因子或日线不足 500 交易日时必须触发 11 年行情与复权因子补齐'
    );
    assert.ok(
      src.includes('historyYears: 11, includeAdjustments: true'),
      '必须复用既有 collectHkMarketData 补齐 11 年日线与复权因子'
    );
    assert.strictEqual(typeof hkSingleStockRefresh.runHkSingleStockRefresh, 'function');

    // coverageSegments.valuation 为空（估值已在库中全覆盖）时，不得误判 valuation 失败
    const fCovered = hkSingleStockRefresh.attemptFailuresByDomain([{
      domain: 'hk_market',
      result: {
        ok: true,
        bars: 2600,
        valuations: 0,
        adjustments: 2600,
        partial: false,
        coverageSegments: { valuation: [], bars: [{ startDate: '2015-12-01', endDate: '2026-12-01' }] },
      },
    }]);
    assert.strictEqual(fCovered.has('valuation'), false, '估值段为空（已全覆盖）时不应判 valuations_not_written');
    assert.strictEqual(fCovered.has('bars'), false, '日线写入成功时不应判 bars 失败');

    // coverageSegments.valuation 非空但 valuations=0 时仍必须判 valuations_not_written
    const fUncovered = hkSingleStockRefresh.attemptFailuresByDomain([{
      domain: 'hk_market',
      result: {
        ok: true,
        bars: 2600,
        valuations: 0,
        partial: false,
        coverageSegments: { valuation: [{ startDate: '2026-11-28', endDate: '2026-12-01' }], bars: [{ startDate: '2015-12-01', endDate: '2026-12-01' }] },
      },
    }]);
    assert.strictEqual(fUncovered.get('valuation'), 'valuations_not_written', '确有估值缺口却未写入时必须报错');
  });

  await test('#115/#117/#118 collectHkMarketData 单股直调自动解析 fsTableType，批量显式传入空表仍 fail-closed', async () => {
    const repoPath = require.resolve('../repositories/stockSelectionRepository');
    const hkRepoPath = require.resolve('../repositories/hkSecurityAnalysisRepository');
    const storePath = require.resolve('../services/convertibleBondAnalysisStore');
    const servicePath = require.resolve('../services/stockSelectionInputsSync');
    const origRepo = require.cache[repoPath];
    const origHkRepo = require.cache[hkRepoPath];
    const origStore = require.cache[storePath];
    const origService = require.cache[servicePath];

    let savedAdj = 0;
    require.cache[repoPath] = {
      id: repoPath, filename: repoPath, loaded: true,
      exports: {
        upsertDailyValuationRows: async ({ rows }) => rows.length,
        upsertDailyBarRows: async ({ rows }) => rows.length,
      },
    };
    require.cache[hkRepoPath] = {
      id: hkRepoPath, filename: hkRepoPath, loaded: true,
      exports: {
        saveAdjustmentFactors: async ({ rows }) => { savedAdj = rows.length; return rows.length; },
      },
    };
    require.cache[storePath] = {
      id: storePath, filename: storePath, loaded: true,
      exports: { sourceIds: async () => ({ lixinger_official: 9, tencent: 3 }) },
    };
    delete require.cache[servicePath];
    const inputs = require(servicePath);
    try {
      let resolvedCount = 0;
      const calendar = ['2026-11-28', '2026-12-01'];
      const covered = new Set(calendar);
      // 1) 单股直调（不传 fsTableTypeByCode / fsTableType）：应自动解析 fsTableType 并完成 11 年日线与复权因子落库
      const singleRes = await inputs.collectHkMarketData(
        { code: '00152.HK', historyYears: 11, includeAdjustments: true }, '2026-12-01', null, {
          readMeta: async () => ({ instrument_id: 77, ts_code: '00152.HK', market: 'HK', currency_code: 'HKD' }),
          resolveBatchFsTableTypes: async ({ codes }) => {
            resolvedCount += 1;
            assert.deepStrictEqual(codes, ['00152.HK']);
            return new Map([['00152.HK', 'non_financial']]);
          },
          loadHkCoverageDates: async () => ({ valuation: covered, bars: covered }),
          loadHkTradeCalendar: async () => calendar,
          datasets: {
            readStockValuationSeriesBatch: async () => [],
            readStockDailySeries: async () => [
              { ts_code: '00152.HK', trade_date: '20261128', close: 8.0, source_code: 'lixinger_official' },
              { ts_code: '00152.HK', trade_date: '20261201', close: 8.2, source_code: 'lixinger_official' },
            ],
            readStockForwardAdjustedSeries: async () => [
              { ts_code: '00152.HK', trade_date: '20261128', close: 7.6, source_code: 'lixinger_official' },
              { ts_code: '00152.HK', trade_date: '20261201', close: 8.2, source_code: 'lixinger_official' },
            ],
          },
        }
      );
      assert.strictEqual(resolvedCount, 1, '单股直调必须自动调用 resolveBatchFsTableTypes');
      assert.strictEqual(singleRes.ok, true);
      assert.strictEqual(singleRes.bars, 2);
      assert.strictEqual(singleRes.adjustments, 2);
      assert.strictEqual(savedAdj, 2);

      // 2) 批量调用显式传入 fsTableTypeByCode（缺该股）时必须继续 fail-closed，不静默兜底
      let batchResolved = 0;
      const batchRes = await inputs.collectHkMarketData(
        { code: '00152.HK' }, '2026-12-01', null, {
          fsTableTypeByCode: new Map(),
          readMeta: async () => ({ instrument_id: 77, ts_code: '00152.HK', market: 'HK', currency_code: 'HKD' }),
          resolveBatchFsTableTypes: async () => { batchResolved += 1; return new Map([['00152.HK', 'non_financial']]); },
        }
      );
      assert.strictEqual(batchRes.ok, false);
      assert.strictEqual(batchRes.reason, 'financial_type_unknown');
      assert.strictEqual(batchResolved, 0, '批量显式传入 fsTableTypeByCode 时不得绕过未知类型拦截');
    } finally {
      if (origRepo) require.cache[repoPath] = origRepo; else delete require.cache[repoPath];
      if (origHkRepo) require.cache[hkRepoPath] = origHkRepo; else delete require.cache[hkRepoPath];
      if (origStore) require.cache[storePath] = origStore; else delete require.cache[storePath];
      if (origService) require.cache[servicePath] = origService; else delete require.cache[servicePath];
    }
  });

  await test('#115/#117/#118 resolveStockDaily 前复权使用 lxr_fc_rights 且 adjustForwardDate 严格大于所有分段 endDate', async () => {
    const adapterPath = require.resolve('../dataAccess/adapters/lixingerDatasetAdapter');
    const officialPath = require.resolve('../services/lixingerOfficial');
    const identityPath = require.resolve('../services/securityIdentity');
    const origAdapter = require.cache[adapterPath];
    const origOfficial = require.cache[officialPath];
    const origIdentity = require.cache[identityPath];
    const sent = [];
    require.cache[officialPath] = {
      id: officialPath, filename: officialPath, loaded: true,
      exports: {
        callEndpoint: async (endpoint, params) => {
          sent.push({ endpoint, params: { ...params } });
          return { rows: [{ date: `${params.endDate}T00:00:00+08:00`, close: 6.5, volume: 1000, amount: 6500 }] };
        },
      },
    };
    require.cache[identityPath] = {
      id: identityPath, filename: identityPath, loaded: true,
      exports: { resolveProviderIdentifier: async () => '00152' },
    };
    delete require.cache[adapterPath];
    const adapter = require(adapterPath);
    try {
      const rows = await adapter.resolveStockDaily({
        tsCode: '00152.HK', startDate: '2015-12-01', endDate: '2026-12-01', market: 'hk', adjustment: 'forward',
      });
      assert.strictEqual(sent.length, 2, '11 年区间应按 ≤10 年分为 2 段');
      for (const req of sent) {
        assert.strictEqual(req.endpoint, 'hk/company/candlestick');
        assert.strictEqual(req.params.type, 'lxr_fc_rights');
        assert.strictEqual(req.params.adjustForwardDate, '2026-12-02', 'adjustForwardDate 必须取 end 次日');
        assert.ok(req.params.adjustForwardDate > req.params.endDate, '每段 adjustForwardDate 必须严格大于分段 endDate');
      }
      assert.strictEqual(rows.length, 2);
      assert.strictEqual(rows[0].price_adjust, 'qfq');
    } finally {
      if (origOfficial) require.cache[officialPath] = origOfficial; else delete require.cache[officialPath];
      if (origIdentity) require.cache[identityPath] = origIdentity; else delete require.cache[identityPath];
      if (origAdapter) require.cache[adapterPath] = origAdapter; else delete require.cache[adapterPath];
    }
  });

  console.log(`\n总计: ${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();

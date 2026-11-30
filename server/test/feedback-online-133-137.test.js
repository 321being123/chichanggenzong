'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const accessControl = require('../services/accessControl');
const feedbackService = require('../services/feedbackService');
const { buildStatementPayload } = require('../services/stockStatementService');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('  OK', name);
    passed++;
  } catch (err) {
    console.error('  FAIL', name, err && err.stack ? err.stack : err);
    failed++;
  }
}

function makeCnRow(extra = {}) {
  return {
    report_id: 1001,
    period_end: '2026-09-30',
    period_type: 'q3',
    fiscal_year: 2026,
    report_type: 'third_quarterly_report',
    accounting_standard: 'CAS',
    statement_scope: 'consolidated',
    currency_code: 'CNY',
    source_currency: 'CNY',
    source_code: 'lixinger_official',
    statement_coverage: {
      fs_table_type: 'non_financial',
      requested_metric_codes: [
        'ps.toi', 'ps.oi', 'ps.toc', 'ps.oc', 'ps.rade', 'ps.crade',
        'ps.fe', 'ps.ieife', 'ps.iiife', 'ps.oic', 'ps.ivi', 'ps.op',
        'ps.cp', 'ps.noi', 'ps.ncadarg', 'ps.noe', 'ps.tp', 'ps.ebit',
        'ps.ebitda', 'ps.ite', 'ps.np', 'ps.npadnrpatoshaopc',
      ],
      returned_metric_codes: [
        'ps.toi', 'ps.oi', 'ps.toc', 'ps.oc', 'ps.rade', 'ps.crade',
        'ps.fe', 'ps.ieife', 'ps.iiife', 'ps.oic', 'ps.ivi', 'ps.op',
        'ps.cp', 'ps.noi', 'ps.ncadarg', 'ps.noe', 'ps.tp', 'ps.ebit',
        'ps.ebitda', 'ps.ite', 'ps.np', 'ps.npadnrpatoshaopc',
      ],
      complete: true,
    },
    ps_toi: 1876.14e8,
    ps_oi: 1876.14e8,
    ps_toc: 1524.61e8,
    ps_oc: 1436.54e8,
    ps_rade: 120e8,
    ps_crade: 15e8,
    ps_fe: 0.43e8,
    ps_ieife: 20.38e8,
    ps_iiife: 29.05e8,
    ps_oic: 5e8,
    ps_ivi: 12e8,
    ps_op: 350e8,
    ps_cp: 331.58e8,
    ps_noi: 3e8,
    ps_ncadarg: 1e8,
    ps_noe: 2e8,
    ps_tp: 351e8,
    ps_ebit: 399.05e8,
    ps_ebitda: 450e8,
    ps_ite: 45e8,
    ps_np: 306e8,
    ps_npadnrpatoshaopc: 305.68e8,
    ...extra,
  };
}

function loadStatementsSandbox() {
  const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-statements-wrap"></div><div id="stock-analysis-statements-message"></div><div id="stock-analysis-statements-meta"></div></body></html>');
  const ctx = vm.createContext({
    window: dom.window,
    document: dom.window.document,
    console,
    escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    stockAnalysisNumber: (v, d) => (v == null ? '--' : Number(v).toFixed(d == null ? 2 : d)),
    stockAnalysisPercent: (v) => (v == null ? '--' : `${(Number(v) * 100).toFixed(2)}%`),
    stockStatementState: { view: 'income', filters: { periodType: 'quarter', compare: 'yoy', limit: 8, scope: 'consolidated' }, requestToken: 0 },
    stockAnalysisStatementFilters: () => ({ periodType: 'quarter', compare: 'yoy', limit: 8, scope: 'consolidated' }),
    stockAnalysisState: { selected: { code: '600519.SH' } },
  });
  const src = fs.readFileSync(path.join(ROOT, 'public/js/stock-analysis-statements.js'), 'utf8');
  vm.runInContext(src, ctx);
  return { dom, ctx };
}

(async () => {
  console.log('=== 线上反馈 #133–#137 专项验证 ===');

  await test('#133 权限目录与内置角色已接入 feedback.verify', () => {
    assert.ok(accessControl.PERMISSIONS['feedback.verify'], '权限目录必须登记 feedback.verify');
    const sup = accessControl.roleDefinition('role.feedback_supervisor');
    const sys = accessControl.roleDefinition('role.system_admin');
    const agent = accessControl.roleDefinition('role.feedback_agent');
    assert.ok(sup.permissions.includes('feedback.verify'), '反馈主管必须包含 feedback.verify');
    assert.ok(sys.permissions.includes('feedback.verify'), '系统管理员必须包含 feedback.verify');
    assert.ok(!agent.permissions.includes('feedback.verify'), '普通反馈处理员不应默认拥有 feedback.verify');
  });

  await test('#133 canVerifyOrReopen 仅对已实施反馈开放且遵守私密隔离', () => {
    const author = feedbackService.actorFromGrants('alice', []);
    const otherUser = feedbackService.actorFromGrants('bob', []);
    const verifier = feedbackService.actorFromGrants('sup', ['feedback.verify']);
    const privateVerifier = feedbackService.actorFromGrants('sup_priv', ['feedback.verify', 'feedback.read_private']);

    const implementedPublic = { authorUsername: 'alice', status: 'implemented', visibility: 'public', withdrawnAt: null, verifiedAt: null };
    const inProgressPublic = { authorUsername: 'alice', status: 'in_progress', visibility: 'public', withdrawnAt: null, verifiedAt: null };
    const verifiedPublic = { authorUsername: 'alice', status: 'implemented', visibility: 'public', withdrawnAt: null, verifiedAt: '2026-11-30T00:00:00Z' };
    const implementedPrivate = { authorUsername: 'alice', status: 'implemented', visibility: 'private', withdrawnAt: null, verifiedAt: null };

    assert.strictEqual(feedbackService.canVerifyOrReopen(implementedPublic, author), true, '作者可验收/打回自己的已实施反馈');
    assert.strictEqual(feedbackService.canVerifyOrReopen(implementedPublic, otherUser), false, '普通他人不可验收/打回');
    assert.strictEqual(feedbackService.canVerifyOrReopen(implementedPublic, verifier), true, '具备 feedback.verify 权限的管理员可验收/打回公开已实施反馈');
    assert.strictEqual(feedbackService.canVerifyOrReopen(inProgressPublic, author), false, '进行中状态不得显示验收/打回');
    assert.strictEqual(feedbackService.canVerifyOrReopen(verifiedPublic, author), false, '已验收通过后不得再次验收/打回');
    assert.strictEqual(feedbackService.canVerifyOrReopen(implementedPrivate, verifier), false, '无 feedback.read_private 不得操作他人私密反馈');
    assert.strictEqual(feedbackService.canVerifyOrReopen(implementedPrivate, privateVerifier), true, '同时具备 feedback.verify + feedback.read_private 可操作私密反馈');
    assert.strictEqual(feedbackService.canVerifyOrReopen(implementedPrivate, author), true, '作者本人可操作自己的私密已实施反馈');
  });

  await test('#133 前端详情页在撤回按钮后渲染验收通过/打回修订且支持打回说明表单', () => {
    const viewJs = fs.readFileSync(path.join(ROOT, 'public/js/feedback.js'), 'utf8');
    const presenterJs = fs.readFileSync(path.join(ROOT, 'public/js/presenters/feedback-presenter.js'), 'utf8');
    assert.ok(viewJs.indexOf('data-fb-act="withdraw"') < viewJs.indexOf('data-fb-act="verify"'), '验收通过按钮须在撤回反馈之后');
    assert.ok(viewJs.indexOf('data-fb-act="verify"') < viewJs.indexOf('data-fb-act="reopen-edit"'), '打回修订按钮须紧随验收通过');
    assert.ok(viewJs.includes('fb-form-reopen-reason'), '打回修订必须包含必填打回说明输入框');
    assert.ok(presenterJs.includes('/verify') && presenterJs.includes('/reopen-edit'), 'Presenter 必须对接 verify 与 reopen-edit 接口');
  });

  await test('#134 全站统一鼠标悬停提示组件与三表结构化排版', () => {
    const sharedJs = fs.readFileSync(path.join(ROOT, 'public/shared/mobile-ui.js'), 'utf8');
    const sharedCss = fs.readFileSync(path.join(ROOT, 'public/shared/style.css'), 'utf8');
    assert.ok(sharedJs.includes('window.AppTooltip') && sharedJs.includes('mouseover') && sharedJs.includes('app-tooltip-kv'), '共享层必须提供全站统一的悬停与结构化排版提示器');
    assert.ok(sharedCss.includes('.analysis-help-tooltip.app-tooltip') && sharedCss.includes('.app-tooltip-title'), '共享样式必须定义统一的深色说明浮层和排版类');

    const payload = buildStatementPayload({ market: 'CN', type: 'income', options: { compare: 'yoy' }, canonicalCode: '600519.SH', rows: [makeCnRow()] });
    const { dom, ctx } = loadStatementsSandbox();
    ctx.stockAnalysisRenderStatements(payload);
    const wrap = dom.window.document.getElementById('stock-analysis-statements-wrap');
    assert.strictEqual(wrap.querySelectorAll('details.statement-label-tip, details.statement-period-tip').length, 0, '三表不应再使用只能点击展开的 details 提示');
    const periodHelp = wrap.querySelector('.statement-period-help.analysis-help');
    assert.ok(periodHelp && periodHelp.getAttribute('data-help').includes('\n'), '报告期说明必须使用统一悬停触发器并换行排版');
    const cpRow = wrap.querySelector('tr[data-statement-code="ps.cp"] .analysis-help');
    assert.ok(cpRow && cpRow.getAttribute('data-help-title') && cpRow.getAttribute('data-help').includes('核心利润'), '补充指标必须带悬停浮框说明');
  });

  await test('#135 A股现行存量财报利润表利息费用/利息收入恢复财务费用子项缩进与└标记', () => {
    const payload = buildStatementPayload({ market: 'CN', type: 'income', options: { compare: 'none' }, canonicalCode: '600519.SH', rows: [makeCnRow()] });
    const ieife = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === 'ps.ieife');
    const iiife = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === 'ps.iiife');
    assert.strictEqual(ieife.parent_code, 'ps.fe', '利息费用必须挂在财务费用下');
    assert.strictEqual(ieife.row_role, 'detail', '利息费用必须为 detail 子项角色');
    assert.strictEqual(iiife.parent_code, 'ps.fe', '利息收入必须挂在财务费用下');
    assert.strictEqual(iiife.row_role, 'detail', '利息收入必须为 detail 子项角色');

    const { dom, ctx } = loadStatementsSandbox();
    ctx.stockAnalysisRenderStatements(payload);
    const ieTr = dom.window.document.querySelector('tr[data-statement-code="ps.ieife"]');
    assert.ok(ieTr && ieTr.classList.contains('statement-role-detail') && ieTr.querySelector('.statement-branch'), '前端必须渲染与资产负债表一致的 detail 类与 └ 分支符');
  });

  await test('#136/#137 利润表一级标题对齐资产负债表且彻底移除补充指标/其他损益/营业外收支冗余分组', () => {
    const payload = buildStatementPayload({ market: 'CN', type: 'income', options: { compare: 'none' }, canonicalCode: '600519.SH', rows: [makeCnRow()] });
    const sectionLabels = payload.presentation.rows.filter((r) => r.kind === 'section').map((r) => r.label);
    for (const forbidden of ['补充指标', '其他损益', '营业外收支', '营业总收入']) {
      assert.ok(!sectionLabels.includes(forbidden), '利润表不得再出现冗余横幅分组：' + forbidden);
    }
    for (const topCode of ['ps.toi', 'ps.toc', 'ps.op', 'ps.tp', 'ps.np']) {
      const row = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === topCode);
      assert.strictEqual(row.row_role, 'total', topCode + ' 必须与资产负债表一级标题一致采用 total 角色');
    }
    const crade = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === 'ps.crade');
    const cp = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === 'ps.cp');
    const ebit = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === 'ps.ebit');
    const ded = payload.presentation.rows.find((r) => r.kind === 'field' && r.code === 'ps.npadnrpatoshaopc');
    assert.strictEqual(crade.group_id, 'group:营业成本及费用', '资本化研发支出应归位营业成本及费用');
    assert.strictEqual(cp.group_id, 'group:营业利润', '核心利润应归位营业利润');
    assert.strictEqual(ebit.group_id, 'group:利润总额', 'EBIT 应归位利润总额');
    assert.strictEqual(ded.group_id, 'group:净利润', '扣非归母净利润应归位净利润');

    const css = fs.readFileSync(path.join(ROOT, 'public/css/stock-analysis.css'), 'utf8');
    assert.ok(!css.includes('.statement-section-income.statement-level-0 th{font-weight:600;color:var(--text-secondary)}'), '利润表一级标题不得再被单独降权灰化');
  });

  console.log(`\n总计: ${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();

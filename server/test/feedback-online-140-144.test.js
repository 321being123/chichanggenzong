'use strict';
// 线上反馈 #140–#144 专项回归测试（2026-11-30）
// 覆盖：
//  - #140 全站禁用与非复制只读表单控件统一样式（.form-group input:disabled / [readonly] / 豁免 .share-manual-text）
//  - #141 收益页「收益走势对比（净值 vs 指数）」补齐自定义区间控件、与总览页双向同步及上海时区 todayCN()
//  - #142 证券分析页停止渲染「本人持仓」模块并在无其他可见行时隐藏 #security-hub-bar
//  - #143 后台任务模式中文名与排程说明总览
//  - #144 反馈待处理站内提醒默认关闭开关与环境变量说明

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('  [PASS] ' + name);
  } catch (err) {
    failed++;
    failures.push(name + ' :: ' + (err && err.message || err));
    console.log('  [FAIL] ' + name + ' :: ' + (err && err.message || err));
  }
}

console.log('--- 线上反馈 #140–#144 专项回归 ---');

check('#140 全站表单禁用态与只读态统一样式且豁免手动复制框', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'style.css'), 'utf8');
  assert.ok(/\.form-group input:disabled[\s\S]*?cursor:\s*not-allowed/.test(css),
    '.form-group input:disabled 必须带 cursor: not-allowed');
  assert.ok(/\.form-group input\[readonly\][\s\S]*?cursor:\s*not-allowed/.test(css),
    '.form-group input[readonly] 必须带 cursor: not-allowed');
  assert.ok(/\.u-input-plain\[readonly\][^\n]*cursor:\s*not-allowed/.test(css),
    '.u-input-plain[readonly] 必须带 cursor: not-allowed');
  assert.ok(/\.share-manual-text\[readonly\]\s*\{[\s\S]*?cursor:\s*text/.test(css),
    '手动复制文本框 .share-manual-text[readonly] 必须保留 cursor: text');
  assert.ok(css.includes('.form-group input:focus:not(:disabled):not([readonly])'),
    '禁用与只读输入框聚焦不得亮起编辑态蓝环');
});

check('#141 收益页 HTML 具备自定义区间按钮与日期控件且移动端规则完整', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('data-mode="custom" data-act="switchEarnPeriod" data-arg="custom">自定义区间</button>'),
    '收益页 #earnings-returns-period 缺少自定义区间按钮');
  assert.ok(html.includes('id="earnings-custom-range"'), '收益页缺少 #earnings-custom-range 容器');
  assert.ok(html.includes('id="earnings-range-start"') && html.includes('id="earnings-range-end"'),
    '收益页缺少起止日期输入框');
  assert.ok(html.includes('data-act="applyEarningsCustomRange"'), '收益页缺少查询触发动作');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'style.css'), 'utf8');
  assert.ok(css.includes('.returns-custom-range[hidden] { display: none; }'), '自定义区间 hidden 属性必须生效');
  assert.ok(css.includes('.returns-custom-range input[type="date"] { flex:1 1 auto; min-height:44px; height:44px; font-size:16px; }'),
    '手机端自定义日期框须满足 44px 触控高度与 16px 字号');
});

check('#141 收益页与总览页自定义区间双向同步且消除 UTC 截日', () => {
  const returnsSrc = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'core-returns.js'), 'utf8');
  const accountSrc = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'core-account.js'), 'utf8');
  assert.ok(!/returnsCustomRange\.end\s*\|\|\s*new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/.test(returnsSrc),
    'switchReturnMode 不得使用 UTC toISOString().slice(0, 10) 作为默认结束日');

  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="earnings-returns-period">
      <button class="period-btn active" data-mode="1y">近一年</button>
      <button class="period-btn" data-mode="custom">自定义区间</button>
    </div>
    <div id="earnings-custom-range" hidden>
      <input type="date" id="earnings-range-start">
      <input type="date" id="earnings-range-end">
    </div>
    <div id="returns-section">
      <button class="period-btn active" data-mode="1y">近一年</button>
      <button class="period-btn" data-mode="custom">自定义区间</button>
      <div id="returns-custom-range" style="display:none">
        <input type="date" id="returns-range-start">
        <input type="date" id="returns-range-end">
      </div>
    </div>
  </body></html>`);

  const rendered = [];
  const toasts = [];
  const sandbox = {
    window: dom.window,
    document: dom.window.document,
    console,
    returnsCustomRange: { start: '', end: '' },
    returnMode: '1y',
    todayCN: () => '2026-11-30',
    periodStart: () => '2025-11-30',
    showToast: (msg) => toasts.push(msg),
    renderNavVsIndexChart: (id, opts) => rendered.push({ id, mode: opts && opts.mode }),
    renderReturnsChart: () => rendered.push({ id: 'overview-chart', mode: sandbox.returnMode }),
    renderPnlOverview: () => rendered.push({ id: 'pnl-overview' }),
  };
  vm.createContext(sandbox);
  vm.runInContext(accountSrc, sandbox);

  sandbox.switchEarnPeriod('custom');
  assert.strictEqual(dom.window.document.getElementById('earnings-custom-range').hidden, false, '切换到自定义区间应展开日期行');
  assert.strictEqual(dom.window.document.getElementById('earnings-range-start').value, '2025-11-30');
  assert.strictEqual(dom.window.document.getElementById('earnings-range-end').value, '2026-11-30');

  // 非法倒挂日期必须拒绝
  dom.window.document.getElementById('earnings-range-start').value = '2026-11-30';
  dom.window.document.getElementById('earnings-range-end').value = '2026-01-01';
  sandbox.applyEarningsCustomRange();
  assert.ok(toasts.some(t => t.includes('开始日期不能晚于结束日期')), '起止倒挂应给出提示');

  // 正常提交：写回共享 returnsCustomRange、同步总览页输入框、联动刷新两图与盈亏概览
  rendered.length = 0;
  dom.window.document.getElementById('earnings-range-start').value = '2026-01-05';
  dom.window.document.getElementById('earnings-range-end').value = '2026-11-28';
  sandbox.applyEarningsCustomRange();
  assert.strictEqual(sandbox.returnsCustomRange.start, '2026-01-05');
  assert.strictEqual(sandbox.returnsCustomRange.end, '2026-11-28');
  assert.strictEqual(dom.window.document.getElementById('returns-range-start').value, '2026-01-05', '总览页开始日期应同步');
  assert.strictEqual(dom.window.document.getElementById('returns-range-end').value, '2026-11-28', '总览页结束日期应同步');
  assert.ok(rendered.some(r => r.id === 'chart-earnings-returns' && r.mode === 'custom'));
  assert.ok(rendered.some(r => r.id === 'overview-chart'));
  assert.ok(rendered.some(r => r.id === 'pnl-overview'));

  sandbox.switchEarnPeriod('1y');
  assert.strictEqual(dom.window.document.getElementById('earnings-custom-range').hidden, true, '切回预设周期应收起日期行');
});

check('#142 证券分析页仅含本人持仓且无谱系/AH溢价时自动隐藏 #security-hub-bar', () => {
  const hubSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'security-hub.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="security-hub-bar" hidden></div></body></html>');
  const sandbox = { window: dom.window, document: dom.window.document, console };
  vm.createContext(sandbox);
  vm.runInContext(hubSrc, sandbox);
  dom.window.securityHubRenderContext({
    found: true,
    security: { canonical_code: '601919.SH', market: 'CN', asset_class: 'stock' },
    companySecurities: [{ canonical_code: '601919.SH', name: '中远海控', market: 'CN', asset_class: 'stock', is_current: true }],
    relatedArbitrageCases: [],
    stockSelectionStatus: [],
    userContext: {
      loggedIn: true,
      positions: {
        groups: [{ canonical_code: '601919.SH', name: '中远海控', market: 'CN', asset_class: 'stock', is_current: true, quantity: 1800, avg_cost: 12.673, currency_code: 'CNY', accounts_count: 1 }],
      },
      latestTradeDate: '2026-06-26',
    },
  });
  const bar = dom.window.document.getElementById('security-hub-bar');
  assert.strictEqual(bar.hidden, true, '关闭本人持仓后无其他可见行时必须隐藏 #security-hub-bar');
  assert.ok(!bar.textContent.includes('本人持仓'), '不得渲染本人持仓文案');
});

check('#143 后台定时任务页中文子模式名与排程说明总览完整', () => {
  const adminSrc = [
  fs.readFileSync(path.join(ROOT, 'public', 'js', 'admin.js'), 'utf8'),
  fs.readFileSync(path.join(ROOT, 'public', 'js', 'views', 'admin-jobs-view.js'), 'utf8'),
].join('\n');
  assert.ok(adminSrc.includes("weekend_arbitrage: '周末套利公告'"), '缺少 weekend_arbitrage 中文子模式名');
  assert.ok(adminSrc.includes("ipo_evening: '打新傍晚前置'"), '缺少 ipo_evening 中文子模式名');
  assert.ok(adminSrc.includes("ipo_evening_enrichment: '打新首日资料补全'"), '缺少 ipo_evening_enrichment 中文子模式名');
  assert.ok(adminSrc.includes('class="job-schedule-guide"'), '定时任务页缺少可折叠排程说明');
  assert.ok(adminSrc.includes('股票筛选 A股 PE/PB 估值') && adminSrc.includes('市场周期指标') && adminSrc.includes('套利公告机会识别'),
    '排程说明必须覆盖用户关心的三类业务数据归属');
});

check('#144 待处理站内提醒开关默认关闭且写入 .env.example', () => {
  const feedbackTodo = require('../services/feedbackTodo');
  const backup = process.env.FEEDBACK_TODO_NOTIFY_ENABLED;
  try {
    delete process.env.FEEDBACK_TODO_NOTIFY_ENABLED;
    assert.strictEqual(feedbackTodo.todoNotifyEnabled(), false, '未配置时默认关闭');
    process.env.FEEDBACK_TODO_NOTIFY_ENABLED = '0';
    assert.strictEqual(feedbackTodo.todoNotifyEnabled(), false);
    process.env.FEEDBACK_TODO_NOTIFY_ENABLED = '1';
    assert.strictEqual(feedbackTodo.todoNotifyEnabled(), true);
  } finally {
    if (backup === undefined) delete process.env.FEEDBACK_TODO_NOTIFY_ENABLED;
    else process.env.FEEDBACK_TODO_NOTIFY_ENABLED = backup;
  }
  const envExample = fs.readFileSync(path.join(ROOT, 'deploy', '.env.example'), 'utf8');
  assert.ok(envExample.includes('FEEDBACK_TODO_NOTIFY_ENABLED=0'), 'deploy/.env.example 必须登记 FEEDBACK_TODO_NOTIFY_ENABLED=0');
});

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed) {
  failures.forEach(item => console.error(' - ' + item));
  process.exitCode = 1;
}

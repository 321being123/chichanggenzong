// M1 紧急止血 + M2 前端/UI收口专项回归测试（2026-12-01）
// 覆盖 FIX-26、FIX-28、FIX-29、FIX-30、FIX-31 及 M2 关键契约；无数据库依赖，纯函数与源码/模块行为断言。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log('  [PASS] ' + name);
}

(async () => {
  await check('FIX-26: bond-revision-motive.html 先加载 js/utils.js，且 holderText 不吞掉格式化异常', () => {
    const html = read('public/bond-revision-motive.html');
    const utilsIdx = html.indexOf('js/utils.js?v=__APP_VERSION__');
    const motiveIdx = html.indexOf('js/bond-revision-motive.js?v=__APP_VERSION__');
    assert.ok(utilsIdx > 0 && motiveIdx > utilsIdx, 'bond-revision-motive.html 必须在 bond-revision-motive.js 之前引入 js/utils.js');
    const js = read('public/js/bond-revision-motive.js');
    assert.ok(js.includes('function parseJsonSafe'), 'bond-revision-motive.js 应将 try/catch 收缩至 JSON.parse');
    const boundaries = read('governance/architecture-boundaries.json');
    assert.ok(boundaries.includes('"fmtGroupedNumber"'), 'architecture-boundaries.json 应登记 fmtGroupedNumber 依赖');
  });

  await check('FIX-28: 可转债列表股息率不二次除以 100 且只读已发布安全性快照', () => {
    const svc = read('server/services/convertibleBondListService.js');
    assert.ok(!/stockDividendRaw\s*\/\s*100/.test(svc), 'stockDividendRaw 已为小数，不得再 / 100');
    const repo = read('server/repositories/convertibleBondListServiceRepository.js');
    const block = repo.slice(repo.indexOf('async function select_bond_safety_snapshots'), repo.indexOf('async function insert_analytics_convertible_bond_list_metrics_daily'));
    assert.ok(/WHERE\s+publication_status\s*=\s*'published'/i.test(block), 'select_bond_safety_snapshots 必须过滤 publication_status = published');
  });

  await check('FIX-29: 收益页红涨绿跌色彩方向、现金流/现金收益弹窗关闭按钮与分享按钮浅色底适配', () => {
    const coreReturns = read('public/shared/core-returns.js');
    assert.ok(coreReturns.includes('totalReturn >= 0 ? th.up : th.down'), '收益正负色彩必须红涨绿跌');
    assert.ok(coreReturns.includes('last.nav >= 1 ? th.up : th.down'), '净值 >= 1 必须为 th.up');
    assert.ok(coreReturns.includes('class="modal-close" data-act="closeCashFlowModal"'), '#modal-cashflow 需具备右上角 .modal-close');
    const cashIncome = read('public/shared/cash-income-panel.js');
    assert.ok(cashIncome.includes('id="income-close-x"') && !cashIncome.includes("getElementById('income-close').classList.add('modal-close')"), 'cash-income-panel 需分离右上角关闭按钮与底部按钮');
  });

  await check('FIX-30: classroomSseHub 单用户上限驱逐、closeAllSubscribers 优雅退出与 Nginx SSE 独立块', () => {
    const sseHub = require('../services/classroomSseHub');
    const mkRes = () => {
      const writes = [];
      let ended = false;
      return {
        writes,
        get ended() { return ended; },
        write(chunk) { writes.push(String(chunk)); },
        end() { ended = true; },
      };
    };
    const revoked = [];
    const r1 = mkRes(), r2 = mkRes(), r3 = mkRes(), r4 = mkRes();
    sseHub.subscribe(99901, r1, { channel: 'student', subjectId: 'sub-a', onRevoke: r => revoked.push(['r1', r]) });
    sseHub.subscribe(99901, r2, { channel: 'student', subjectId: 'sub-a', onRevoke: r => revoked.push(['r2', r]) });
    sseHub.subscribe(99901, r3, { channel: 'student', subjectId: 'sub-a', onRevoke: r => revoked.push(['r3', r]) });
    assert.strictEqual(sseHub.activeConnectionCount(), 3);
    // 第 4 条连接应驱逐最早的 r1
    sseHub.subscribe(99901, r4, { channel: 'student', subjectId: 'sub-a', onRevoke: r => revoked.push(['r4', r]) });
    assert.strictEqual(r1.ended, true, '第 4 条连接应关闭最早的连接 r1');
    assert.strictEqual(sseHub.activeConnectionCount(), 3, '单场次单主体同通道上限应为 3');
    assert.ok(revoked.some(([id, reason]) => id === 'r1' && reason === 'connection_limit'), '驱逐时应回调 onRevoke(connection_limit)');

    const closed = sseHub.closeAllSubscribers('server_shutdown');
    assert.strictEqual(closed, 3, 'closeAllSubscribers 应关闭全部 3 条活跃连接');
    assert.strictEqual(sseHub.activeConnectionCount(), 0, '关闭后活跃连接数应归零');
    assert.strictEqual(r2.ended && r3.ended && r4.ended, true);

    const appJs = read('server/app.js');
    assert.ok(appJs.includes('classroomSseHub.closeAllSubscribers'), 'server/app.js shutdown 必须主动关闭 SSE 订阅');
    for (const conf of ['deploy/nginx-portfolio.conf', 'deploy/nginx-portfolio-http.conf']) {
      const txt = read(conf);
      assert.ok(txt.includes('location ~ ^/api/classroom/(admin/)?\\d+/events$'), conf + ' 缺少课堂 SSE 专用 location');
      assert.ok(txt.includes('proxy_buffering off;') && txt.includes('proxy_read_timeout 3600s;'), conf + ' 缺少 SSE 关闭缓冲与长超时配置');
    }
  });

  await check('FIX-31: jobConvergence 透传续批证据字段且 stock_analytics_refresh 纳入 selection_not_ready 策略', async () => {
    const jobConvergence = require('../services/jobConvergence');
    const evidence = require('../services/jobRecoveryEvidence');
    const policy = evidence.waitReasonPolicy('selection_not_ready', 'stock_analytics_refresh');
    assert.ok(policy && policy.maxWaitHours === 336, 'stock_analytics_refresh 必须匹配 selection_not_ready 策略');

    const res = await jobConvergence.runAggregate({
      stages: [{ id: 'selection_archive_light', jobCode: 'stock_analysis_refresh', datasets: [], publish: false }],
      targetDate: '2026-11-30',
      runChild: async () => ({
        ok: true,
        continuationRequired: true,
        nextAttemptInMinutes: 60,
        nextAttemptAt: '2026-12-01T08:00:00+08:00',
        nextCheckAt: '2026-12-01T08:00:00+08:00',
        remaining: 2,
        completedKeys: ['CN:day'],
        notReadyDatasets: ['stock_daily:HK'],
        waitReason: 'selection_not_ready',
      }),
    });
    assert.strictEqual(res.continuationRequired, true);
    assert.strictEqual(res.nextCheckAt, '2026-12-01T08:00:00+08:00');
    assert.strictEqual(res.remaining, 2);
    assert.deepStrictEqual(res.completedKeys, ['CN:day']);
    assert.deepStrictEqual(res.notReadyDatasets, ['stock_daily:HK']);

    const orchestrator = read('server/services/jobOrchestrator.js');
    assert.ok(orchestrator.includes("claimed.job_code === 'stock_analytics_refresh'"), 'jobOrchestrator 必须为 stock_analytics_refresh 注入 completedKeys');
  });

  await check('M2 契约: fmtCurrency 无双货币符号、admin 死入口清理、导出限流与前端交互收口', () => {
    const utilsSrc = read('public/js/utils.js');
    const sandbox = {
      window: { localStorage: { getItem: () => null, setItem: () => {} } },
      document: { querySelector: () => null },
    };
    vm.runInNewContext(utilsSrc, sandbox);
    assert.strictEqual(sandbox.fmtCurrency(1234.5, 'HK$'), 'HK$1,234.50');
    assert.strictEqual(sandbox.fmtCurrency(-98.1, '¥'), '-¥98.10');
    assert.ok(!sandbox.fmtCurrency(100, 'HK$').includes('¥'), 'HK$ 格式化不得包含 ¥');

    const posComp = read('public/js/position-comparison.js');
    assert.ok(!posComp.includes("'HK$' + fmt(") && !posComp.includes("'¥' + fmt("), 'position-comparison.js 不得拼接双货币符号');
    assert.ok(!posComp.includes('#position-compare-page'), 'position-comparison.js 须使用 #main-position-compare');

    const adminJs = read('public/js/admin.js');
    assert.ok(!adminJs.includes('data-action="role"'), 'admin.js 不得保留已 410 的设管理员按钮');
    assert.ok(!adminJs.includes('data-tab="permissions"'), 'admin.js 不得保留已 410 的写权限管理页签');

    const bondSafetyRoute = read('server/routes/bondSafety.js');
    const bondAnalysisRoute = read('server/routes/bondAnalysis.js');
    assert.ok(/router\.get\('\/export',\s*rateLimit\(/.test(bondSafetyRoute), 'bondSafety /export 需接入 rateLimit');
    assert.ok(/router\.post\('\/bonds\/export',\s*rateLimit\(/.test(bondAnalysisRoute), 'bondAnalysis /bonds/export 需接入 rateLimit');

    const homeDash = read('public/js/home-dashboard.js');
    assert.ok(/async function homeOpenArticleById[\s\S]*await switchMain\('knowledge'\)/.test(homeDash), 'homeOpenArticleById 必须 await switchMain');

    const indexHtml = read('public/index.html');
    assert.ok(!indexHtml.includes('<a class="main-tab" href="/classroom.html">'), 'index.html 主导航不应擅自暴露模拟股市入口（#172）');
    assert.ok(indexHtml.includes('id="ks-edit-kind-tip"'), 'index.html 需包含 #ks-edit-kind-tip');

    const shareHtml = read('server/views/share.html');
    assert.ok(shareHtml.includes('id="stock-analysis-statements-controls"') && shareHtml.includes('id="stock-analysis-statements-meta"'), 'share.html 需包含财报三表控制与元信息容器');

    const stockAnalysisJs = read('public/js/stock-analysis.js');
    assert.ok(!stockAnalysisJs.includes('.slice(0, 6)'), 'stock-analysis.js 不得用 slice(0, 6) 截断港股代码');

    const ipoReportHtml = read('public/ipo-report.html');
    assert.ok(ipoReportHtml.includes('r.status === 503'), 'ipo-report.html 需优雅解析 503 暂停提示');

    const bizTable = read('public/shared/business-table.js');
    assert.ok(bizTable.includes("biz-table--detail") && bizTable.includes("cell.closest('tbody')"), 'business-table.js 须跳过 detail 表与 tbody 行头');
  });

  console.log(`m1-m2-hotfix-ui: ${passed} 项专项回归全部通过`);
})().catch(err => {
  console.error(err);
  process.exit(1);
});

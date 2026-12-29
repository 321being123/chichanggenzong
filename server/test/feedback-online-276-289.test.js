// @test-tier: pure
// 线上反馈 #276、#280–#281、#283–#289 跨层回归测试：
// 覆盖证券分析检索栏对齐、健康数据范围/数据集全中文、知识库编辑工具栏重排、
// 持仓收盘更新期全项估值与备注、任务监控高频任务按日合并、港股私有化要约价解析、
// 可转债列表首开耗时优化与行情状态真实性、以及转股价下修底价/时间线精简展示。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createRequire } = require('module');
const { runInNewContext } = require('vm');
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

function findPython() {
  const candidates = [
    process.env.PYTHON,
    process.env.IPO_PYTHON_PATH,
    path.join(ROOT_DIR, 'ipo-report', 'venv', 'bin', 'python'),
    path.join(ROOT_DIR, 'ipo-report', 'venv', 'Scripts', 'python.exe'),
    path.join(ROOT_DIR, 'venv', 'bin', 'python'),
    path.join(ROOT_DIR, 'venv', 'Scripts', 'python.exe'),
    'python3',
    'python',
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-c', 'import fitz'], { stdio: 'pipe' });
      return bin;
    } catch (_) {}
  }
  throw new Error('找不到包含 fitz (PyMuPDF) 的 Python 解释器');
}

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

  // 1. #276 证券分析工具栏 <select> 与 <textarea> 严格水平对齐
  await run('1. #276 证券分析检索栏下拉框与输入区同高居中对齐', async () => {
    const indexHtml = readPublic('index.html');
    const slice = indexHtml.slice(
      indexHtml.indexOf('<div class="main-page" id="main-stock-analysis">'),
      indexHtml.indexOf('<!-- 我的股票池 -->')
    );
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body>' + slice + '</body></html>',
      styles: ['shared/style.css', 'css/stock-analysis.css'],
    });
    try {
      const doc = env.document;
      const bar = doc.querySelector('.security-analysis-search');
      const sel = doc.getElementById('security-analysis-select');
      const ta = doc.getElementById('stock-analysis-code');
      const barCs = env.window.getComputedStyle(bar);
      const selCs = env.window.getComputedStyle(sel);
      const taCs = env.window.getComputedStyle(ta);
      assert.strictEqual(barCs.display, 'flex', '搜索栏必须保持 flex 容器');
      assert.strictEqual(barCs.alignItems, 'center', '搜索栏必须居中对齐');
      assert.strictEqual(barCs.height, '36px', '搜索栏容器高度应固定 36px');
      assert.strictEqual(selCs.height, '36px', '下拉框高度应与输入区一致为 36px');
      assert.strictEqual(taCs.height, '36px', '输入区高度应固定为 36px');
      assert.strictEqual(taCs.marginTop, '0px', '输入区上下外边距必须归零');
    } finally {
      env.close();
    }
  });

  // 2. #280 / #281 系统健康「金融数据分区」范围与数据集全中文可读展示
  await run('2. #280/#281 系统健康数据集与范围解码并用中文大白话展示', async () => {
    const adminHtml = readPublic('admin.html');
    const tokenScope = `account:${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}`;
    const app = express();
    app.get('/api/admin/overview', (_req, res) => res.json({ totalUsers: 1, adminUsers: 1, disabledUsers: 0, totalAccounts: 1, todayNewUsers: 0, totalAsset: 100 }));
    app.get('/api/admin/analytics/data-health', (_req, res) => res.json({
      datasets: [
        {
          dataset_code: 'cb_daily',
          scope_key: 'GLOBAL',
          earliest_data_as_of: '2024-01-02',
          latest_data_as_of: '2026-12-17',
          is_stale: false,
          row_count: 304,
        },
        {
          dataset_code: 'account_snapshot',
          scope_key: 'account:daicunzai:%E5%8D%8E%E6%B3%B0%E8%B4%A6%E6%88%B7',
          earliest_data_as_of: '2025-01-02',
          latest_data_as_of: '2026-12-17',
          is_stale: false,
          row_count: 18,
        },
        {
          dataset_code: 'stock_basic',
          scope_key: tokenScope,
          earliest_data_as_of: '2024-01-02',
          latest_data_as_of: '2026-12-17',
          is_stale: false,
          row_count: 5200,
        },
      ],
      summary: { activeLocks: 0, degradedPartitions: 0 },
      lockEvents: [],
      readAudit: [],
    }));
    await withExpressBridge(app, async ({ baseUrl, fetch: bridgeFetch }) => {
      const env = bootFrontendEnv({
        url: baseUrl + '/admin.html?view=system-health',
        html: adminHtml,
        fetch: bridgeFetch,
        styles: ['shared/style.css', 'css/admin.css'],
        scripts: ['shared/analytics-catalog.js', 'js/api/client.js', 'js/presenters/admin-analytics-presenter.js', 'js/admin-analytics.js'],
        globals: {
          adminAuthHeader: () => ({}),
        },
      });
      try {
        env.window.analyticsState.healthTab = 'data-health';
        env.window.renderSystemHealth();
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const panel = env.document.getElementById('analytics-health-panel');
          if (panel && panel.textContent.includes('可转债日行情')) break;
          await new Promise(r => setTimeout(r, 20));
        }
        const panel = env.document.getElementById('analytics-health-panel');
        const text = panel.textContent;
        assert.ok(text.includes('可转债日行情'), '可转债数据集代码必须映射到中文名：' + text);
        assert.ok(text.includes('账户持仓估值快照'), 'account_snapshot 必须映射到中文名：' + text);
        assert.ok(text.includes('上市公司基础信息'), 'stock_basic 必须映射到中文名：' + text);
        assert.ok(text.includes('全市场/全站'), 'GLOBAL 范围必须显示全市场/全站：' + text);
        assert.ok(text.includes('华泰账户'), 'URL 编码中文账户名必须解码显示：' + text);
        assert.ok(!text.includes('%E5%8D%8E%E6%B3%B0'), '不得裸露百分号 URL 编码');
        assert.ok(!text.includes(TOXIC_FIXTURES.HEX64_ACCOUNT_ID), '不得裸露 64 位十六进制标识');
        assert.ok(!text.includes('其他范围') && !text.includes('其他数据集'), '覆盖的数据集与范围不得退回模糊兜底词：' + text);
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  // 3. #283 / #284 知识库模式切换收进三个点，导入链接/导入文件挪到发布文章顶栏
  await run('3. #283/#284 知识库模式切换收入三点菜单且导入工具位于发布顶栏', async () => {
    const indexHtml = readPublic('index.html');
    const slice = indexHtml.slice(
      indexHtml.indexOf('<div class="main-page" id="main-knowledge">'),
      indexHtml.indexOf('<div class="main-page" id="main-stock-analysis">')
    );
    let activeMode = 'wysiwyg';
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body>' + slice + '</body></html>',
      styles: ['shared/style.css', 'css/knowledge.css'],
      scripts: ['js/api/client.js', 'js/presenters/knowledge-presenter.js', 'js/knowledge.js'],
      globals: {
        ksState: { categories: [], articles: [], editor: null, editorReady: null, canWrite: true },
        SiteEditorVendor: {},
        MdRoundtrip: {},
        SiteMarkdownEditor: {
          create(host) {
            const seHost = host.ownerDocument.createElement('div');
            seHost.className = 'se-host';
            const tb = host.ownerDocument.createElement('div');
            tb.className = 'se-toolbar';
            tb.innerHTML = '<div class="se-tb-group"><button type="button" class="se-tb-btn">B</button></div>';
            seHost.appendChild(tb);
            host.appendChild(seHost);
            return {
              getMode: () => activeMode,
              setMode: (m) => { activeMode = m; },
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
      doc.querySelector('.ks-page').setAttribute('data-view', 'edit');
      doc.getElementById('ks-edit-view').classList.remove('hidden');
      env.window.initKnowledgeEvents();
      await env.window.ksEnsureEditor();

      const topbarActions = doc.querySelector('.ks-studio-topbar .ks-edit-actions');
      const seToolbar = doc.querySelector('#ks-editor .se-toolbar');
      const moreBtn = doc.getElementById('ks-studio-more-btn');
      const moreMenu = doc.getElementById('ks-studio-more-menu');

      assert.ok(topbarActions.querySelector('#ks-import-url'), '导入链接按钮应在发布文章所在顶栏行');
      assert.ok(topbarActions.querySelector('#ks-import-file'), '导入文件按钮应在发布文章所在顶栏行');
      assert.strictEqual(moreMenu.querySelector('#ks-import-url'), null, '导入链接不应留在三点菜单内');
      assert.strictEqual(moreMenu.querySelector('#ks-import-file'), null, '导入文件不应留在三点菜单内');
      assert.strictEqual(seToolbar.querySelector('#ks-mode-switch'), null, '模式切换不应直接平铺在编辑工具栏');
      assert.ok(moreMenu.querySelector('#ks-mode-switch'), '模式切换必须收进三个点菜单内');

      userEvents.click(env.window, moreBtn);
      assert.strictEqual(moreMenu.classList.contains('hidden'), false, '点击三点按钮应展开菜单');
      const splitBtn = moreMenu.querySelector('[data-ks-mode="split"]');
      userEvents.click(env.window, splitBtn);
      assert.strictEqual(activeMode, 'split', '点击菜单内的分屏按钮必须切换编辑模式');
      assert.strictEqual(moreMenu.classList.contains('hidden'), true, '切换模式后应自动收起三点菜单');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  // 4. #285 持仓收盘更新期内照常计算涨跌、盈亏、比例与导出，并附明确中性备注
  await run('4. #285 收盘更新窗口全量计算并附中性备注，真实故障仍保持严格拦截', async () => {
    const { buildPositionExport } = require('../services/positionExport');
    const env = bootFrontendEnv({
      html: '<!doctype html><html><body><div id="stats-container"></div><div id="pnl-overview"></div></body></html>',
      scripts: ['shared/core-date.js', 'js/utils.js', 'shared/mobile-ui.js', 'shared/core-tables.js'],
      globals: {
        username: 'daicunzai',
        todayCN: () => '2026-12-17',
      },
    });
    try {
      const win = env.window;
      const doc = env.document;
      // utils.js 的 todayCN() 会覆盖 globals 注入，这里显式固定参照日，避免测试随真实日期漂移。
      win.todayCN = () => '2026-12-17';
      if (!win.AppTooltip) doc.dispatchEvent(new win.Event('DOMContentLoaded', { bubbles: true }));
      const sample = {
        cash: 100000,
        hkRate: 0.91,
        hkRateConfirmed: true,
        totalAsset: null,
        totalAssetPartial: 112500,
        positions: [
          { code: '127089', name: '晶澳转债', type: '债权', subtype: '可转债', market: '深市', price: 125, quantity: 100, priceQuality: 'stale_reference', closeConfirmationStatus: 'close_updating' },
        ],
        navHistory: [
          { date: '2025-12-31', totalAsset: 100000, nav: 1.0 },
          { date: '2026-11-30', totalAsset: 108000, nav: 1.08 },
          { date: '2026-12-16', totalAsset: 110000, nav: 1.1 },
        ],
        cashFlows: [],
        navAttribution: {
          complete: false,
          reason: 'current_valuation_incomplete',
          reasonCodes: ['current_valuation_incomplete'],
          missingCodes: [],
          unqualifiedBasisCodes: [],
          currentDate: '2026-12-17',
          previousDate: '2026-12-16',
          previousTotalAsset: 110000,
          totalChange: 2500,
        },
        valuation: {
          complete: false,
          missingCount: 0,
          missing: [],
          conflicts: [],
          untrustedCodes: ['CN|127089'],
          reasonCodes: ['price_date_before_expected_close', 'price_not_confirmed'],
          prices: {
            'CN|127089': { closeConfirmationStatus: 'close_updating', tradeDate: '2026-12-16', expectedCloseDate: '2026-12-17' },
          },
        },
      };
      win.data = sample;
      win.renderStats();
      win.renderPnlOverview();

      const noteTip = doc.querySelector('#stat-total-note .stat-note-tip');
      assert.ok(noteTip, '必须渲染备注提示图标');
      assert.ok(!noteTip.getAttribute('data-help').includes('未计算'), '文案不得再误报“未计算”');
      assert.ok(noteTip.getAttribute('data-help').includes('暂按最近收盘价计算'), '文案必须明确注明按最近收盘价计算');

      const changeText = doc.getElementById('stat-change').textContent;
      assert.ok(changeText.includes('2,500') && changeText.includes('暂按最近收盘价'), '今日涨跌必须照常计算并备注：' + changeText);
      assert.ok(doc.getElementById('pnl-today').textContent.includes('2,500'), '今日盈亏必须照常计算');
      assert.ok(doc.getElementById('pnl-month').textContent.includes('4,500'), '本月盈亏必须照常计算');
      assert.ok(doc.getElementById('pnl-year').textContent.includes('12,500'), '本年盈亏必须照常计算');
      assert.ok(doc.getElementById('pnl-month-sub').textContent.includes('暂按最近收盘价'), '本月盈亏副标题需带估算说明');

      const exp = buildPositionExport(sample);
      assert.strictEqual(exp.rows[1][5], 12500, '导出必须计算收盘更新期市值');
      assert.ok(exp.rows[1][6] > 0 && exp.rows[2][6] > 0, '导出必须计算持仓与现金比例');
      assert.strictEqual(exp.rows.at(-1)[2], '今日收盘价更新中，暂按最近收盘价计算，仅供参考');

      // 故障反例：真失败不得走估算放行
      sample.valuation.prices['CN|127089'].closeConfirmationStatus = 'close_update_failed';
      win.renderStats();
      win.renderPnlOverview();
      assert.strictEqual(doc.getElementById('stat-change').textContent, '-', '真故障不得计算今日涨跌');
      assert.strictEqual(doc.getElementById('pnl-today').textContent, '—', '真故障不得计算今日盈亏');
      const expFail = buildPositionExport(sample);
      assert.strictEqual(expFail.rows[1][5], null, '真故障导出不得计算市值');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  // 5. #286 定时任务监控：高频 site_analytics_rollup 按日合并为一条，失败项仍单列展示
  await run('5. #286 高频站点统计任务在计划与运行列表均按日合并，异常任务保留', async () => {
    const { collapseIntervalJobSlots } = require('../services/jobScheduleSlots');
    const { collapseFrequentJobRuns } = require('../db/jobs');

    const rawSlots = [];
    for (let i = 0; i < 6; i++) {
      rawSlots.push({
        slot_id: 900 + i,
        job_code: 'site_analytics_rollup',
        business_date: '2026-12-17',
        scheduled_for: `2026-12-17T0${i}:15:00.000Z`,
        status: i < 4 ? 'succeeded' : 'pending',
        trigger_type: 'scheduled',
        attempt_count: i < 4 ? 1 : 0,
        max_attempts: 3,
      });
    }
    rawSlots.push({
      slot_id: 999,
      job_code: 'site_analytics_rollup',
      business_date: '2026-12-17',
      scheduled_for: '2026-12-17T06:00:00.000Z',
      status: 'failed',
      trigger_type: 'scheduled',
      last_error: '模拟失败',
      attempt_count: 1,
      max_attempts: 3,
    });
    rawSlots.push({
      slot_id: 500,
      job_code: 'market_close:CN',
      business_date: '2026-12-17',
      scheduled_for: '2026-12-17T07:30:00.000Z',
      status: 'succeeded',
      trigger_type: 'scheduled',
      attempt_count: 1,
      max_attempts: 4,
    });

    const collapsedSlots = collapseIntervalJobSlots(rawSlots);
    const rollupNormal = collapsedSlots.filter(s => s.job_code === 'site_analytics_rollup' && s.status !== 'failed');
    const rollupFailed = collapsedSlots.filter(s => s.job_code === 'site_analytics_rollup' && s.status === 'failed');
    assert.strictEqual(rollupNormal.length, 1, '正常高频计划必须合并为 1 条');
    assert.strictEqual(rollupNormal[0].collapsed_count, 6, '合并条数计数必须准确');
    assert.strictEqual(rollupFailed.length, 1, '失败计划不得被折叠吞没');

    const rawRuns = [
      { id: 30, job: 'site_analytics_rollup', status: 'done', started_at: '2026-12-17T05:00:00Z', finished_at: '2026-12-17T05:00:05Z', detail: 'ok3' },
      { id: 29, job: 'site_analytics_rollup', status: 'done', started_at: '2026-12-17T04:45:00Z', finished_at: '2026-12-17T04:45:04Z', detail: 'ok2' },
      { id: 28, job: 'site_analytics_rollup', status: 'failed', started_at: '2026-12-17T04:30:00Z', finished_at: '2026-12-17T04:30:04Z', detail: 'err' },
      { id: 27, job: 'site_analytics_rollup', status: 'done', started_at: '2026-12-17T04:15:00Z', finished_at: '2026-12-17T04:15:03Z', detail: 'ok1' },
      { id: 26, job: 'market_close:CN', status: 'done', started_at: '2026-12-17T07:31:00Z', finished_at: '2026-12-17T07:31:20Z', detail: 'close' },
    ];
    const collapsedRuns = collapseFrequentJobRuns(rawRuns);
    assert.strictEqual(collapsedRuns.filter(r => r.job === 'site_analytics_rollup' && r.status === 'done').length, 1, '同日成功运行必须合并为 1 条');
    assert.strictEqual(collapsedRuns[0].collapsed_count, 3, '同日成功运行合并次数应为 3');
    assert.strictEqual(collapsedRuns.filter(r => r.job === 'site_analytics_rollup' && r.status === 'failed').length, 1, '失败运行不得被折叠');
    assert.ok(collapsedRuns[0].detail.includes('当日合并 3 次成功执行'), '详情必须标明合并次数');

    const adminHtml = readPublic('admin.html');
    const app = express();
    app.get('/api/me', (_req, res) => res.json({
      username: 'daicunzai',
      staff: true,
      role: 'admin',
      permissions: ['jobs.read', 'system.overview_read'],
      capabilities: { 'jobs.read': true, 'system.overview_read': true },
    }));
    app.get('/api/admin/overview', (_req, res) => res.json({ totalUsers: 1 }));
    app.get('/api/admin/jobs/overview', (_req, res) => res.json({ counts: [], alerts: [], health: { emailConfigured: true }, workers: [] }));
    app.get('/api/admin/jobs/slots', (_req, res) => res.json({ list: collapsedSlots }));
    app.get('/api/admin/jobs', (_req, res) => res.json({ recent: collapsedRuns, summary: [] }));
    app.get('/api/admin/jobs/runs', (_req, res) => res.json({ recent: collapsedRuns, summary: [] }));
    app.get('/api/admin/jobs/alerts', (_req, res) => res.json({ list: [] }));
    app.get('/api/admin/jobs/alert-history', (_req, res) => res.json({ list: [] }));
    app.use('/api/admin', (_req, res) => res.json({ list: [], items: [], count: 0, total: 0 }));

    await withExpressBridge(app, async ({ baseUrl, fetch: bridgeFetch }) => {
      const env = bootFrontendEnv({
        url: baseUrl + '/admin.html?view=jobs',
        html: adminHtml,
        fetch: bridgeFetch,
        styles: ['shared/style.css', 'css/admin.css'],
        scripts: ['shared/core-date.js', 'js/utils.js', 'js/api/client.js', 'js/presenters/admin-presenter.js', 'js/admin.js', 'js/views/admin-jobs-view.js', 'js/views/admin-settings-content-view.js'],
        globals: {
          adminAuthHeader: () => ({}),
        },
      });
      try {
        env.document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
        env.document.getElementById('view-jobs').classList.add('active');
        env.window.renderJobs();
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const tb = env.document.getElementById('jobs-slots-tbody');
          if (tb && tb.textContent.includes('合并 6 条')) break;
          await new Promise(r => setTimeout(r, 20));
        }
        const slotsText = env.document.getElementById('jobs-slots-tbody').textContent;
        const runsText = env.document.getElementById('jobs-tbody').textContent;
        assert.ok(slotsText.includes('合并 6 条'), '页面计划表必须渲染合并标签：' + slotsText);
        assert.ok(runsText.includes('合并 3 次'), '页面运行表必须渲染合并标签：' + runsText);
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  // 6. #287 港股私有化公告 03319.HK：排除「140 %」，准确提取 3.00 港元及 (HK) 要约人
  await run('6. #287 港股私有化提取 3.00 港元要约价与 (HK) 要约人，拒绝把 140 % 当价格', async () => {
    const py = findPython();
    const sampleText = [
      '在香港司法管轄權區發佈的相關法律。',
      'PAGAC IV HOLDING V (HK) LIMITED 聯合公告',
      '雅生活智慧城市服務股份有限公司（股份代號：3319）',
      '該要約價相當於每股要約價的 140 % 溢價（示意）。',
      '要約人將按每股股份3.00 港元之要約價以現金收購全部要約股份。要約價每股股份3.00港元為最終要約價。',
    ].join('\n');
    const out = execFileSync(py, [
      '-c',
      `import json, sys; sys.path.insert(0, 'server/scripts'); import extractArbitrageDocument as m; print(json.dumps(m.parse_fields(sys.stdin.read(), '03319.HK'), ensure_ascii=False))`,
    ], { cwd: ROOT_DIR, input: sampleText, encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.strictEqual(parsed.cash_offer_price, 3.0, '必须提取 3.00 港元而非 140%：' + out);
    assert.strictEqual(parsed.offeror, 'PAGAC IV HOLDING V (HK) LIMITED', '必须跳过「相關法律。」正确提取带 (HK) 的英文要约人');
  });

  // 7. #288 可转债列表首次打开：耗时优化（预计算日历一致）+ 未全面实时时如实报告状态
  await run('7. #288 可转债列表共享日历计算等价且区分纯正股缓存/部分实时/全收盘状态', async () => {
    const servicePath = path.join(ROOT_DIR, 'server', 'services', 'convertibleBondListService.js');
    const realRequire = createRequire(servicePath);
    const mod = { exports: {} };
    let cachedQuotesMap = new Map();
    const bondRows = [
      {
        instrument_id: 1, canonical_code: '118027.SH', bond_short_name: '宏图转债',
        stock_instrument_id: 101, stock_code: '600122.SH', stock_name: '宏图',
        trade_date: '2026-12-16', close: 115.2, conversion_value: 98.5, bond_value: 103.4,
        current_conv_price: 8.5, stock_close: 8.37, stock_prev_close: 8.30,
        maturity_date: '2028-06-01', value_date: '2022-06-01', remain_size: 300000000,
        raw_payload: { pct_chg: 0.5 }, profile_payload: {},
      },
      {
        instrument_id: 2, canonical_code: '127089.SZ', bond_short_name: '晶澳转债',
        stock_instrument_id: 102, stock_code: '002459.SZ', stock_name: '晶澳科技',
        trade_date: '2026-12-16', close: 112.5, conversion_value: 80.1, bond_value: 104.2,
        current_conv_price: 8.9, stock_close: 7.13, stock_prev_close: 7.10,
        maturity_date: '2029-07-18', value_date: '2023-07-18', remain_size: 500000000,
        raw_payload: { pct_chg: -0.2 }, profile_payload: {},
      },
    ];
    runInNewContext(fs.readFileSync(servicePath, 'utf8'), {
      module: mod,
      exports: mod.exports,
      __filename: servicePath,
      __dirname: path.dirname(servicePath),
      process,
      console,
      Buffer,
      require(id) {
        if (id === '../db' || id === '../db/connection') return { pool: {} };
        if (id === '../repositories/transactionControl' || id === '../db/txControl') return {};
        if (id.includes('convertibleBondListServiceRepository')) return {
          fetchUniverseRows: async () => bondRows,
          fetchStockHistory: async () => new Map([[101, []], [102, []]]),
          fetchCoupons: async () => new Map(),
          fetchBondHistoricalMinClose: async () => new Map(),
          select_analytics_convertible_bond_list_metrics_daily: async () => ({ rows: [{ trade_date: '2026-12-16' }] }),
          select_analytics_convertible_bond_list_metrics_daily_1: async () => ({ rows: [
            { instrument_id: 1, data_status: 'complete', calculated_at: '2026-12-16T08:00:00Z', diagnostics: { missing: [], prev_min_close: 100, history_days: 30 } },
            { instrument_id: 2, data_status: 'complete', calculated_at: '2026-12-16T08:00:00Z', diagnostics: { missing: [], prev_min_close: 100, history_days: 30 } },
          ] }),
          select_bond_safety_snapshots: async () => ({ rows: [] }),
        };
        if (id === './convertibleBondQuotes') {
          return {
            readBondQuoteSnapshot: async () => ({ cached: new Map(cachedQuotesMap), fresh: new Map(), error: null }),
            selectBondMarketQuote: ({ cached }, code, closeDate) => {
              const q = cached.get(code);
              if (!q) return null;
              const cutoff = Date.parse(closeDate + 'T15:00:00+08:00');
              return Date.parse(q.quote_time) > cutoff ? q : null;
            },
            stockMarketCode: (c) => c,
            getBondQuoteAutoRefreshState: () => ({ coolingDown: false, inFlight: false }),
          };
        }
        if (id === './convertibleBondRedemptionService' || id === './convertibleBondCallStateService') {
          return { getLatestCallStateMap: async () => new Map() };
        }
        if (id === './datasetPartitions' || id === '../dataAccess/marketDatasets') {
          return { getLatestReadablePartition: async () => ({ status: 'published', partition_key: '2026-12-16', diagnostics: {} }) };
        }
        if (id === './datasetCursors') return { recordQualityIssue: async () => {} };
        if (id === './marketState') {
          return {
            getMarketState: async () => ({ status: 'open', isTradingNow: true, isAfterMarketClose: false }),
            shanghaiDateTime: () => ({ businessDate: '2026-12-17', time: '14:32' }),
          };
        }
        return realRequire(id);
      },
    });

    // 7a. 仅 1 只正股缓存了当日盘中价、转债 0 条实时 → 必须判为 daily 且 quote_time=null
    cachedQuotesMap = new Map([['600122.SH', { price: 8.5, change: 1.5, quote_time: '2026-12-17T14:31:00+08:00' }]]);
    const stockOnlyList = await mod.exports.getBondList({ refreshQuotes: false });
    assert.strictEqual(stockOnlyList.quote_status, 'daily', '无转债实时价时不得误标实时行情');
    assert.strictEqual(stockOnlyList.quote_time, null, '无转债实时价时不得回传正股实时时间误导页面');
    assert.strictEqual(stockOnlyList.bond_quote_count, 0);

    // 7b. 仅 1/2 条转债有实时价 → 判为 partial，前端首次打开也必须展示「仅 1/2 条为实时，其余为收盘数据」
    cachedQuotesMap = new Map([['127089.SZ', { price: 113.0, change: 0.44, quote_time: '2026-12-17T14:31:00+08:00' }]]);
    const partialList = await mod.exports.getBondList({ refreshQuotes: false, now: '2026-12-17T14:32:00+08:00' });
    assert.strictEqual(partialList.quote_status, 'partial');
    assert.strictEqual(partialList.bond_quote_count, 1);

    const env = bootFrontendEnv({
      html: '<!doctype html><html><body><div id="bond-list-updated"></div><div id="bond-list-stale" hidden></div></body></html>',
      scripts: ['shared/core-date.js', 'shared/bond-list-contract.js', 'js/utils.js', 'js/presenters/bond-list-presenter.js', 'js/bond-list.js'],
    });
    try {
      env.window.bondListState.rows = partialList.data;
      env.window.bondListShowUpdated(partialList, false);
      const statusText = env.document.getElementById('bond-list-updated').textContent;
      assert.ok(statusText.includes('部分实时行情') && statusText.includes('1/2 条为实时') && statusText.includes('收盘数据'),
        '首次打开部分实时行情也必须如实声明比例：' + statusText);

      env.window.bondListShowUpdated(stockOnlyList, false);
      const dailyText = env.document.getElementById('bond-list-updated').textContent;
      assert.ok(dailyText.includes('收盘数据（非实时') && !dailyText.includes('14:31'),
        '全收盘时不得展示误导性实时时间戳：' + dailyText);
    } finally {
      env.close();
    }
  });

  // 8. #289 转股价下修历史：正确提取底价（股东会/召开日前/前一个交易日）+ 精简说明与时间线
  await run('8. #289 晶澳转债下修底价解析、去重融合与前端精简时间线展示', async () => {
    const py = findPython();
    const { normalizePriceChanges } = require('../services/convertibleBondAnalysisCore');

    // 验证 Python 文本正则能抽出 8.614 / 8.044 与 2026-06-26 股东会日期
    const pySample = [
      '晶澳太阳能科技股份有限公司于2026年6月26日召开2026年第一次临时股东会。',
      '本次修正前“晶澳转债”转股价格为11.66元/股，董事会决定将“晶澳转债”的转股价格向下修正为8.90元/股。',
      '修正后转股价格生效日期：2026年6月29日。',
      '股东会召开日前二十个交易日公司股票交易均价为8.614元/股，前一个交易日公司股票交易均价为8.044元/股。',
    ].join('');
    const pyFloorOut = execFileSync(py, [
      '-c',
      `import re, json, sys; sys.path.insert(0, 'server/scripts'); import extractConvertibleBondPriceChange as m; text = sys.stdin.read(); twenty = list(re.finditer(r'股东(?:大)?会召开日?前(?:20|二十)个交易日(?:内)?公司股票交易均价(?:为)?(\\d+(?:\\.\\d+)?)元/股', text)); prev = list(re.finditer(r'(?:股东(?:大)?会召开日?)?前(?:1|一|一个)交易日(?:内)?公司股票交易均价(?:为)?(\\d+(?:\\.\\d+)?)元/股', text)); vals = [float(x[-1].group(1)) for x in (twenty, prev) if x]; mt = list(re.finditer(r'(?:于|在)?' + m.DATE_PATTERN + r'(?:召开|举行).{0,35}?股东(?:大)?会', text)); print(json.dumps({'floor': max(vals), 'meeting': m.date_text(mt[-1])}))`,
    ], { cwd: ROOT_DIR, input: pySample, encoding: 'utf8' });
    const pyParsed = JSON.parse(pyFloorOut);
    assert.strictEqual(pyParsed.floor, 8.614);
    assert.strictEqual(pyParsed.meeting, '2026-06-26');

    const deduped = normalizePriceChanges([
      { publish_date: '2026-06-27', change_date: '2026-06-29', price_before: 11.66, price_after: 8.9, reason: '关于“晶澳转债”向下修正转股价格的公告', revision_floor_price: 8.614, proposal_date: '2026-06-11', meeting_date: '2026-06-26', source_url: 'https://static.cninfo.com.cn/a.pdf' },
      { publish_date: '2026-06-29', change_date: '2026-06-29', price_before: 11.66, price_after: 8.9, reason: '2026年第一次8.90晶澳太阳能科技股份有限公司 2026 年第一次 8.90 临时股东会', revision_floor_price: null, source_url: null },
      { publish_date: '2025-07-22', change_date: '2025-07-23', price_before: 38.78, price_after: 11.66, reason: '关于向下修正转股价格的公告', revision_floor_price: 11.652, proposal_date: '2025-07-04', meeting_date: '2025-07-21', source_url: 'https://static.cninfo.com.cn/b.pdf' },
      { publish_date: '2026-01-01', change_date: '2026-01-02', price_before: 12.0, price_after: 11.0, reason: '向下修正转股价格', revision_floor_price: null, source_url: null },
    ]);
    assert.strictEqual(deduped.length, 3, '同次下修的乱码表记录应与官方公告记录合并去重');

    const indexHtml = readPublic('index.html');
    const slice = indexHtml.slice(
      indexHtml.indexOf('<div class="main-page" id="main-stock-analysis">'),
      indexHtml.indexOf('<!-- 我的股票池 -->')
    );
    const env = bootFrontendEnv({
      html: '<!DOCTYPE html><html><body>' + slice + '</body></html>',
      scripts: ['shared/core-date.js', 'js/utils.js', 'js/presenters/bond-analysis-presenter.js', 'js/bond-analysis.js'],
      globals: {
        BusinessTable: { attach() {} },
        analysisHelp: (l) => l,
        stockAnalysisSetMessage: () => {},
        stockAnalysisMoney: (v) => (v == null ? '--' : String(v)),
        securityAnalysisInitSearch: () => {},
      },
    });
    try {
      env.window.bondAnalysisRender({
        basic: { ts_code: '127089.SZ', bond_name: '晶澳转债' },
        terms: { reset: { floor_rule: {} } },
        credit: {},
        bond: {},
        option: {},
        stock: {},
        liquidity: {},
        history: { price_changes: deduped, no_revision: [] },
        rating_history: [],
        data_status: {},
      });
      const historyHtml = env.document.getElementById('bond-analysis-price-history').textContent;
      assert.ok(historyHtml.includes('下修不到底') && historyHtml.includes('未下修到底，下修底价 8.62 元'), '未下修到底必须明确标出底价 8.62 元');
      assert.ok(historyHtml.includes('提议 2026-06-11') && historyHtml.includes('开会确定 2026-06-26') && historyHtml.includes('生效 2026-06-29'), '必须清晰列出提议-开会确定-生效时间线');
      assert.ok(historyHtml.includes('下修到底（下修底价 11.66 元）'), '下修到底也必须明确注明是否到底及底价');
      assert.ok(!historyHtml.includes('临时股东会') && !historyHtml.includes('2026年第一次8.90'), '不得再输出乱码或冗长无意义的决议名称');
      // 防回退检查：底价为 null 的行类型必须是「下修」而不能因 Number(null)===0 误判「下修不到底」
      const rows = env.document.querySelectorAll('#bond-analysis-price-history tbody tr');
      assert.strictEqual(rows.length, 3);
      assert.strictEqual(rows[2].children[4].textContent.trim(), '下修', '底价缺失时不得因 Number(null)===0 误判为下修不到底');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  // 9. #290 向下修正公告不得混入不下修历史并虚构到期日为重新起算日，且实施事件必须补全转股价调整历史
  await run('9. #290 下修实施公告拒入不下修锁定期并补齐历史下修记录', async () => {
    const py = findPython();
    const revisedAnnouncement = [
      '关于向下修正“宏图转债”转股价格暨转股停牌的公告',
      '公司在本次发行的可转债存续期间（2022年11月28日至2028年11月28日）内，经股东会批准决定于2026年6月24日将“宏图转债”转股价格由24.55元/股向下修正为13.12元/股，自2026年6月25日起生效。',
    ].join('');
    const pyOut = execFileSync(py, [
      '-c',
      `import json, sys; sys.path.insert(0, 'server/scripts'); import extractConvertibleBondNoRevision as m; print(json.dumps(m.extract_period(sys.stdin.read()), ensure_ascii=False))`,
    ], { cwd: ROOT_DIR, input: revisedAnnouncement, encoding: 'utf8' });
    const parsedPeriod = JSON.parse(pyOut);
    assert.strictEqual(parsedPeriod.no_revision_evidence, false, '纯粹下修实施公告不含不下修证据');
    assert.strictEqual(parsedPeriod.lock_declared, false, '不含不下修证据时不得将存续期误判为锁定期');
    assert.strictEqual(parsedPeriod.next_eligible_date, null, '不得将到期日 2028-11-28 写入重新起算日');

    const storePath = path.join(ROOT_DIR, 'server', 'services', 'convertibleBondAnalysisStore.js');
    const storeRealRequire = createRequire(storePath);
    const storeMod = { exports: {} };
    runInNewContext(fs.readFileSync(storePath, 'utf8'), {
      module: storeMod,
      exports: storeMod.exports,
      __filename: storePath,
      __dirname: path.dirname(storePath),
      process,
      console,
      Buffer,
      require(id) {
        if (id === '../db' || id === '../db/connection') {
          return {
            pool: {
              async query(sql) {
                if (sql.includes('convertible_bond_announcement_history')) {
                  return {
                    rows: [
                      {
                        fact_type: 'no_revision',
                        announced_at: '2026-07-29',
                        next_eligible_date: '2026-08-13',
                        summary: '关于不向下修正“宏图转债”转股价格的公告',
                        source_url: 'https://www.sse.com.cn/nr.pdf',
                        raw_payload: { no_revision_evidence: true },
                      },
                      {
                        fact_type: 'no_revision',
                        announced_at: '2026-06-24',
                        next_eligible_date: '2028-11-28',
                        summary: '关于向下修正“宏图转债”转股价格暨转股停牌的公告',
                        source_url: 'https://www.sse.com.cn/rev_jun.pdf',
                        raw_payload: { lock_declared: true, lock_start_date: '2022-11-28', no_revision_evidence: false },
                      },
                    ],
                  };
                }
                if (sql.includes('maturity_date')) {
                  return { rows: [{ maturity_date: '2028-11-28' }] };
                }
                if (sql.includes('event.convertible_bond_revision_events')) {
                  return {
                    rows: [
                      { event_type: 'proposal', announced_at: '2026-06-04', effective_date: null, price_before: null, price_after: null },
                      {
                        event_type: 'implemented',
                        announced_at: '2026-06-24',
                        effective_date: '2026-06-25',
                        price_before: 24.55,
                        price_after: 13.12,
                        revision_floor_price: null,
                        title: '关于向下修正“宏图转债”转股价格暨转股停牌的公告',
                        source_url: 'https://www.sse.com.cn/rev_jun.pdf',
                      },
                    ],
                  };
                }
                return { rows: [] };
              },
            },
          };
        }
        return storeRealRequire(id);
      },
    });
    const extras = await storeMod.exports.loadExtraData(381, '2026-12-17');
    assert.strictEqual(extras.no_revision_history.length, 1, '误写入不下修表的下修公告必须被过滤掉');
    assert.strictEqual(extras.no_revision_history[0].announced_at, '2026-07-29');
    assert.strictEqual(extras.price_changes.length, 1, 'event.convertible_bond_revision_events 中的已实施下修必须补入转股价调整历史');
    assert.strictEqual(extras.price_changes[0].price_after, 13.12);
    assert.strictEqual(extras.price_changes[0].proposal_date, '2026-06-04');
  });

  const failed = results.filter(r => r[0] === 'FAIL');
  if (failed.length) process.exitCode = 1;
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

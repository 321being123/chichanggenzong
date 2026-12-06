'use strict';

// 线上反馈 #212–#214 跨层与真实行为回归测试（2026-12-06）
// 覆盖：
//   - #212: 港股历史零分红年度（ps.da=0 且当前 dv_ttm>0）输出 dividend=0 / payout_ratio=0%（不再因 latest.dv_ttm>0 判为 null）、
//           缺正向事件但年报 ps.da>0 补齐（如 02877.HK 2024）、真正未知保持 null（F-04）、单股刷新传上市日起 historyStartDate 且选股批次维持 12 年
//   - #213: DateRangeControl + stock-analysis-valuation-chart JSDOM 真实点击 30/20/10/5/3/1 年（含 YYYYMMDD 存量数据、end 为空自动回填、空区间保留控件、港股单位「港元」）、
//           hkSecurityAnalysis 统一输出 YYYY-MM-DD / percentiles.price / 动态前复权 note 与 safeSnapshotOf 兼容、
//           syncTrackedHkAdjustments 尾部增量写入与除权日重锚验证
//   - #214: 持仓分析旧版 v1 快照受控升级（holdingsVersion 精确匹配时 dry-run/apply 升级为 v2、严格不含成本与浮盈亏、写审计事件、读写兼容且工作台不泄 member_scope_payload；
//           holdingsVersion 不一致时拒绝误覆盖冻结快照）

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}:`, e && e.stack ? e.stack : e);
  }
}

function makeHkAnnualFact(year, profit, dividendAmount, payoutRatioSource) {
  return {
    period_end: `${year}-12-31`,
    period_type: 'annual',
    announced_at: `${Number(year) + 1}-03-20`,
    statement_scope: 'consolidated',
    currency: 'CNY',
    source_version: 'v1',
    company_id: '7226',
    report_ids: [{ kind: 'income', report_id: String(year) }],
    profit,
    revenue: profit * 10,
    eps: 0.5,
    equity: profit * 5,
    assets: profit * 10,
    liabilities: profit * 5,
    goodwill: 0,
    operating: profit * 1.2,
    capex: null,
    dividendAmount,
    payoutRatioSource,
    totalProfit: profit * 1.2,
    interestExpense: profit * 0.1,
    cash: profit * 2,
    shortTermInvestments: 0,
    shortTermBorrowings: 0,
    longTermBorrowings: 0,
    bondsPayable: 0,
    convertibleBonds: 0,
    leaseLiabilities: 0,
    balance_coverage: { complete: true, requested_metric_codes: ['bs.gw'] },
    currency_unverified: false,
  };
}

(async function main() {
  console.log('=== 线上反馈 #212–#214 跨层与行为回归 ===');

  // ---------- #212-A ----------
  await test('#212-A 港股历史零分红年度（ps.da=0 且当前 dv_ttm>0）输出 0/0%，缺事件但 ps.da>0 补齐，未知仍保 null', async () => {
    const hkSvc = require('../services/hkSecurityAnalysis');
    const reportFacts = [
      makeHkAnnualFact(2025, 20e9, 12e9, 0.6),
      makeHkAnnualFact(2024, 18e9, 6e9, 0.3333),  // 模拟 02877.HK：无正向事件行，但年报 ps.da=6e9
      makeHkAnnualFact(2017, 2e9, 2e9, 1.0),
      makeHkAnnualFact(2016, 0.7e9, 0, 0),        // 模拟 00762.HK 2016：年报分红为 0，而当前 dv_ttm=2.85>0
      makeHkAnnualFact(2015, 12e9, 5e9, 0.4167),
      makeHkAnnualFact(2013, 10e9, null, null),   // 模拟窗口外且无 ps.da：必须保持 null（严守 F-04）
    ];
    const analysis = hkSvc.buildHkAnalysis({
      meta: { name: '中国联通', industry: '电讯', list_date: '20000622', currency: 'HKD' },
      valuations: [
        { trade_date: '20150930', close: 9.0, adj_factor: 0.7, pe_ttm: 15, pb: 0.8, dv_ttm: 2.5, total_mv: 20000000 },
        { trade_date: '20261204', close: 5.3, adj_factor: 1.0, pe_ttm: 9.6, pb: 0.38, dv_ttm: 2.85, total_mv: 16217005 },
      ],
      reportFacts,
      dividends: [
        { ex_date: '20260520', fiscal_year: '2025', end_date: '20251231', cash_div_tax: 0.4, total_cash_amount: 12e9, currency: 'CNY', div_proc: '实施' },
        { ex_date: '20180516', fiscal_year: '2017', end_date: '20171231', cash_div_tax: 0.052, total_cash_amount: 2e9, currency: 'CNY', div_proc: '实施' },
        { ex_date: null, ann_date: '20170315', fiscal_year: '2016', end_date: '20161231', cash_div_tax: 0, total_cash_amount: null, currency: 'HKD', div_proc: '实施' },
        { ex_date: '20160516', fiscal_year: '2015', end_date: '20151231', cash_div_tax: 0.17, total_cash_amount: 5e9, currency: 'CNY', div_proc: '实施' },
      ],
      dividendCoverage: { complete: true, startDate: '2014-12-01', endDate: '2026-12-01' },
      fxToCny: { HKD: 0.9 },
    }, { tsCode: '00762.HK', today: '20261206', isoToday: '2026-12-06' });

    const byYear = new Map(analysis.stability.years.map(y => [y.year, y]));
    assert.strictEqual(byYear.get('2016').dividend, 0, '2016 年报零分红必须输出 dividend=0 而非 null');
    assert.strictEqual(byYear.get('2016').payout_ratio, 0, '2016 零分红分红率必须为 0');
    assert.ok(analysis.stability.no_dividend_years.includes('2016'), 'no_dividend_years 必须包含 2016');

    assert.ok(byYear.get('2024').dividend > 0, '缺分红事件但年报 ps.da>0 时应按官方年报补齐分红金额');
    assert.strictEqual(byYear.get('2013').dividend, null, '窗口外且无 ps.da/零分红证据的年份必须保持 null（F-04）');
    assert.strictEqual(byYear.get('2013').payout_ratio, null, '真正未知分红的年份分红率必须保持 null');

    // 前端真实 DOM 验证：2016 年展示「未分红」与「0%」，且折线包含 2016 年 0% 节点
    const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-stability"></div></body></html>', { url: 'http://localhost/' });
    const ctx = vm.createContext({
      window: dom.window,
      document: dom.window.document,
      escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
      stockAnalysisNumber: (v, d) => Number(v).toFixed(d == null ? 2 : d),
      stockAnalysisMoney: (v, cur) => `${(Number(v) / 1e8).toFixed(2)}亿${cur === 'HKD' ? '港元' : '元'}`,
      stockAnalysisPercent: v => v == null ? '--' : `${(Number(v) * 100).toFixed(2)}%`,
      stockAnalysisCurrencyName: c => c === 'HKD' ? '港元' : '元',
      stockAnalysisState: { data: analysis },
      ChartInteraction: { bind: () => {} },
      SiteChartTheme: { get: () => ({ chart1: '#2563eb' }) },
    });
    ctx.globalThis = ctx;
    vm.runInContext(read('public/shared/core-date.js'), ctx);
    ctx.window.CoreDate = ctx.CoreDate;
    vm.runInContext(read('public/shared/date-range-control.js'), ctx);
    ctx.DateRangeControl = ctx.window.DateRangeControl;
    vm.runInContext(read('public/js/stock-analysis-chart.js'), ctx);
    ctx.window.stockAnalysisRenderStability(analysis.stability, { start: '2012-01-01', end: '2026-12-31', activeYears: 20 });

    const rowsHtml = dom.window.document.querySelector('#stock-analysis-stability tbody').innerHTML;
    assert.ok(rowsHtml.includes('2016-Q4') && rowsHtml.includes('未分红') && rowsHtml.includes('0.00%'), '2016 年在历史分红表应显示「未分红」与「0.00%」');
    assert.ok(rowsHtml.includes('2013-Q4') && rowsHtml.includes('暂无分红记录'), '2013 未知年份应保留「暂无分红记录」');
    const dots = dom.window.document.querySelectorAll('#stock-analysis-stability circle.ratio-dot');
    assert.strictEqual(dots.length, 5, '除 2013 未知外，2015/2016(0%)/2017/2024/2025 共 5 年均应绘出分红率节点');
  });

  // ---------- #212-B ----------
  await test('#212-B 港股单股刷新按 list_date 向下扩展至上市日，选股批量保持 12 年不变', async () => {
    const syncInputs = require('../services/stockSelectionInputsSync');
    const hkRefresh = require('../services/hkSingleStockRefresh');

    // 选股批量不传 historyStartDate → 维持 12 年
    const selWin = syncInputs.collectionWindowOf({ code: '00762.HK', domains: ['financial_reports', 'dividends'] }, '2026-12-06');
    assert.strictEqual(selWin.startDate, '2014-12-06');
    assert.strictEqual(selWin.dividendStartDate, '2014-12-06');

    // 单股刷新传入 list_date='2000-06-22' → 扩展至上市日
    const fullWin = syncInputs.collectionWindowOf({ code: '00762.HK', historyStartDate: '2000-06-22' }, '2026-12-06');
    assert.strictEqual(fullWin.startDate, '2000-06-22');
    assert.strictEqual(fullWin.dividendStartDate, '2000-06-22');

    // 真实调用 runHkSingleStockRefresh：验证将 historyStartDate 透传给 collectHkMarketData 与 collectOne，并推进 full_history 游标
    const marketCalls = [];
    const factCalls = [];
    const marked = [];
    const cursorMap = new Map();
    const res = await hkRefresh.runHkSingleStockRefresh({
      tsCode: '00762.HK',
      targetDate: '2026-12-06',
      expectedMarketDate: '2026-12-04',
      deps: {
        cursors: {
          getDatasetCursors: async () => cursorMap,
          markDatasetSuccess: async (scope, domain, payload) => { marked.push({ scope, domain, payload }); },
        },
        readHkCoverage: async () => ({
          master: true, listDate: '2000-06-22',
          bars: 2710, barsMinDate: '2015-11-30', barsDate: '2026-12-04',
          valuations: 2752, valuationMinDate: '2015-09-30', valuationDate: '2026-12-04',
          adjustments: 2707, adjustmentsMinDate: '2015-11-30', adjustmentsDate: '2026-12-01',
          reports: 120, reportsMinDate: '2014-03-31', dividends: 16, snapshots: 1,
        }),
        inputs: {
          collectHkMarketData: async (gap, asOfDate) => {
            marketCalls.push({ gap, asOfDate });
            return { ok: true, bars: 6000, valuations: 6000, adjustments: 6000 };
          },
          collectOne: async (gap, asOfDate) => {
            factCalls.push({ gap, asOfDate });
            return { ok: true, financials: true, dividends: true, dividendCoverage: { complete: true, startDate: '2000-06-22', endDate: '2026-12-06' } };
          },
        },
        hkSecurityAnalysis: {
          refreshHkAnalysis: async () => ({ display: { analysis_version: 'v-new' } }),
        },
      },
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(marketCalls.length, 1);
    assert.strictEqual(marketCalls[0].gap.historyStartDate, '2000-06-22', '单股行情/复权采集须带上市日 historyStartDate');
    assert.strictEqual(marketCalls[0].gap.includeAdjustments, true);
    assert.strictEqual(factCalls.length, 1);
    assert.strictEqual(factCalls[0].gap.historyStartDate, '2000-06-22', '单股财报/分红采集须带上市日 historyStartDate');
    assert.ok(marked.some(m => m.domain === 'full_history'), '首次补齐后须登记 full_history 游标避免重复全历史重拉');
  });

  // ---------- #213-A ----------
  await test('#213-A 估值分位图年份切换（含存量 YYYYMMDD、end 为空回填、空区间不丢控件与港股单位「港元」）', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-percentiles"></div></body></html>', { url: 'http://localhost/' });
    const ctx = vm.createContext({
      window: dom.window,
      document: dom.window.document,
      escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
      stockAnalysisPercent: v => v == null ? '--' : `${(Number(v) * 100).toFixed(2)}%`,
      stockAnalysisState: {
        data: {
          display: { currency: 'HKD' },
          quote: { currency: 'HKD', currency_name: '港元' },
          data_quality: { prices_adjusted: true },
        },
      },
      ChartInteraction: { width: () => 900, adapt: () => {}, watch: () => {} },
    });
    ctx.globalThis = ctx;
    vm.runInContext(read('public/shared/core-date.js'), ctx);
    ctx.window.CoreDate = ctx.CoreDate;
    vm.runInContext(read('public/shared/date-range-control.js'), ctx);
    ctx.DateRangeControl = ctx.window.DateRangeControl;
    vm.runInContext(read('public/js/stock-analysis-valuation-chart.js'), ctx);

    // 毒性夹具：混合存量紧凑格式 YYYYMMDD（此前导致结束日期为空 + 点击年份按钮完全无效 + 2026 数据被 ASCII 比较丢弃）
    const payload = {
      current: { price: 5.3, pe: 9.6, pb: 0.38 },
      history: [
        { date: '20050622', price: 2.1, pe: 18, pb: 1.5 },
        { date: '20150930', price: 6.2, pe: 15.2, pb: 0.82 },
        { date: '20200630', price: 3.1, pe: 10.1, pb: 0.45 },
        { date: '20250630', price: 8.5, pe: 11.2, pb: 0.52 },
        { date: '20261204', price: 5.3, pe: 9.6, pb: 0.38 },
      ],
    };
    ctx.window.stockAnalysisRenderValuationChart(payload);

    const root = dom.window.document.getElementById('stock-analysis-percentiles');
    const startInput = root.querySelector('[data-role="start"]');
    const endInput = root.querySelector('[data-role="end"]');
    assert.strictEqual(endInput.value, '2026-12-04', '结束日期必须自动归一化为 YYYY-MM-DD 而非留空');
    assert.strictEqual(startInput.value, '2016-12-04', '默认 10 年开始日期须按结束日期倒推');
    assert.ok(root.innerHTML.includes('当前值 5.30 港元'), '港股股价单位必须显示「港元」而非硬编码「元」');
    assert.ok(root.innerHTML.includes('有效样本 3'), '2016-12-04 至 2026-12-04 应准确纳入 2020/2025/2026 三条样本（不丢 2026）');

    // 点击「20年」按钮：必须切换到 20 年激活态并包含 2015 年样本（有效样本变 4）
    root.querySelector('button[data-years="20"]').click();
    assert.ok(root.querySelector('button[data-years="20"]').classList.contains('is-active'), '点击「20年」后 20 年按钮必须高亮');
    assert.strictEqual(root.querySelector('[data-role="start"]').value, '2006-12-04');
    assert.ok(root.innerHTML.includes('有效样本 4'), '切换 20 年后必须包含 2015 年样本');

    // 毒性边界：人为清空结束日期后点击「30年」，DateRangeControl 须自动补齐 end.value 并成功触发重绘
    root.querySelector('[data-role="end"]').value = '';
    root.querySelector('button[data-years="30"]').click();
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(root.querySelector('[data-role="end"]').value), 'end 为空时点击预设须自动回填');
    assert.ok(root.querySelector('button[data-years="30"]').classList.contains('is-active'), '点击「30年」必须生效');
    assert.ok(root.innerHTML.includes('有效样本 5'), '切换 30 年后须包含 2005 年全部 5 条样本');

    // 毒性边界：切到无数据区间时仍保留日期控件，不能把用户困在空白提示里
    const sIn = root.querySelector('[data-role="start"]');
    const eIn = root.querySelector('[data-role="end"]');
    sIn.value = '1990-01-01';
    eIn.value = '1995-01-01';
    eIn.dispatchEvent(new dom.window.Event('change'));
    assert.ok(root.innerHTML.includes('所选时间内暂无历史数据'));
    assert.ok(root.querySelector('button[data-years="10"]'), '空区间仍必须保留年份切换控件');
  });

  // ---------- #213-B ----------
  await test('#213-B 港股复权文案动态化、YYYY-MM-DD 输出与跟踪港股尾部复权增量/除权重锚', async () => {
    const hkSvc = require('../services/hkSecurityAnalysis');
    const syncInputs = require('../services/stockSelectionInputsSync');

    // 已复权港股：输出 YYYY-MM-DD、计算 price 分位、不再展示「缺复权因子」警告
    const adjSnap = hkSvc.buildHkAnalysis({
      meta: { name: '中国联通', list_date: '20000622', currency: 'HKD' },
      valuations: [
        { trade_date: '20251201', close: 6.0, adj_factor: 0.9, pe_ttm: 10, pb: 0.4, dv_ttm: 2.8, total_mv: 18000000 },
        { trade_date: '20261204', close: 5.3, adj_factor: 1.0, pe_ttm: 9.6, pb: 0.38, dv_ttm: 2.85, total_mv: 16217005 },
      ],
      reportFacts: [makeHkAnnualFact(2025, 20e9, 12e9, 0.6)],
      dividends: [],
      fxToCny: { HKD: 0.9 },
    }, { tsCode: '00762.HK', today: '20261206', isoToday: '2026-12-06' });
    assert.strictEqual(adjSnap.percentiles.history[0].date, '2025-12-01');
    assert.strictEqual(adjSnap.percentiles.history[1].date, '2026-12-04');
    assert.ok(Number.isFinite(adjSnap.percentiles.price), '已复权港股须输出有效股价分位');
    assert.ok(adjSnap.percentiles.note.includes('理杏仁前复权价格') && !adjSnap.percentiles.note.includes('缺复权因子'));

    // 未复权港股：明确标注未复权且不输出 price 分位
    const unadjSnap = hkSvc.buildHkAnalysis({
      meta: { name: '中国海洋石油', list_date: '20010228', currency: 'HKD' },
      valuations: [
        { trade_date: '20251201', close: 18.0, adj_factor: null, pe_ttm: 7, pb: 1.1, dv_ttm: 6.5, total_mv: 80000000 },
        { trade_date: '20261204', close: 19.0, adj_factor: null, pe_ttm: 7.4, pb: 1.15, dv_ttm: 6.2, total_mv: 84000000 },
      ],
      reportFacts: [makeHkAnnualFact(2025, 100e9, 45e9, 0.45)],
      dividends: [],
      fxToCny: { HKD: 0.9 },
    }, { tsCode: '00883.HK', today: '20261206', isoToday: '2026-12-06' });
    assert.strictEqual(unadjSnap.percentiles.price, null);
    assert.ok(unadjSnap.percentiles.note.includes('未复权'));

    // syncTrackedHkAdjustments：普通尾部只补增量，除权日重叠比值变化自动全历史重锚，缺因子全量补齐
    const savedTail = [];
    const fullReanchors = [];
    const adjRes = await syncInputs.syncTrackedHkAdjustments({
      asOfDate: '2026-12-04',
      codes: ['00762.HK', '00363.HK', '00883.HK'],
      deps: {
        sourceIds: async () => ({ lixinger_official: 7 }),
        readHkCoverage: async (code) => ({
          barsDate: '2026-12-04',
          listDate: code === '00762.HK' ? '2000-06-22' : '2001-02-28',
        }),
        readMeta: async (code) => ({
          instrument_id: code === '00762.HK' ? 1 : (code === '00363.HK' ? 2 : 3),
          ts_code: code,
          list_date: code === '00762.HK' ? '2000-06-22' : '2001-02-28',
        }),
        readLatestAdjustmentFactor: async (id) => {
          if (id === 1) return { trade_date: '2026-12-01', adj_factor: 1.0 }; // 00762.HK：普通尾部更新
          if (id === 2) return { trade_date: '2026-12-01', adj_factor: 1.0 }; // 00363.HK：期间除权导致重叠日因子变化
          return null; // 00883.HK：无复权因子
        },
        readDailyBarsRange: async ({ instrumentId }) => instrumentId === 1
          ? [{ trade_date: '2026-12-01', close: 5.2 }, { trade_date: '2026-12-04', close: 5.3 }]
          : [{ trade_date: '2026-12-01', close: 10.0 }, { trade_date: '2026-12-04', close: 9.5 }],
        readStockForwardAdjustedSeries: async ({ tsCode }) => tsCode === '00762.HK'
          ? [{ trade_date: '2026-12-01', close: 5.2 }, { trade_date: '2026-12-04', close: 5.3 }]
          : [{ trade_date: '2026-12-01', close: 9.5 }, { trade_date: '2026-12-04', close: 9.5 }], // 重叠日比值从 1.0 变为 0.95 → 触发重锚
        saveAdjustmentFactors: async (payload) => { savedTail.push(payload); return payload.rows.length; },
        collectHkMarketData: async (gap, asOfDate) => { fullReanchors.push({ gap, asOfDate }); return { ok: true }; },
      },
    });
    assert.strictEqual(adjRes.ok, true);
    assert.strictEqual(adjRes.updated, 1, '普通尾部缺口只写增量');
    assert.strictEqual(adjRes.reanchored, 2, '除权变动 + 缺失因子共触发 2 次全历史重锚');
    assert.strictEqual(savedTail.length, 1);
    assert.deepStrictEqual(savedTail[0].rows.map(r => r.tradeDate), ['2026-12-04']);
    assert.deepStrictEqual(fullReanchors.map(x => x.gap.code).sort(), ['00363.HK', '00883.HK']);
  });

  // ---------- #214 ----------
  await test('#214 持仓分析旧版 v1 快照受控升级（版本一致升级为 v2、不含成本浮盈亏、写审计；版本不一致拒绝覆盖）', async () => {
    const svcPath = require.resolve('../services/holdingsReviewService');
    const repoPath = require.resolve('../repositories/holdingsReviewRepository');
    const snapPath = require.resolve('../services/holdingsReviewSnapshot');
    const finPath = require.resolve('../services/holdingsReviewFinancials');
    const dbConnPath = require.resolve('../db/connection');
    const txPath = require.resolve('../repositories/transactionControl');

    const orig = {};
    [svcPath, repoPath, snapPath, finPath, dbConnPath, txPath].forEach(k => { orig[k] = require.cache[k]; });

    const reqRows = new Map([
      ['1', {
        id: '1', subject_id: '00000000-0000-4000-8000-000000000001', username: 'being', status: 'submitted',
        assigned_handler_subject_id: '00000000-0000-4000-8000-000000000099',
        snapshot_version: 'ver_match_123', snapshot_at: '2026-12-04T10:59:13.018Z',
        member_scope_payload: { selectedAccounts: ['默认账户'] },
        snapshot_payload: {
          valuationAt: '2026-12-04T10:59:13.018Z',
          holdings: [{ secKey: '601766.SH', code: '601766.SH', name: '中国中车', ratio: 0.037394, anonymousAccounts: ['账户1'] }],
        },
      }],
      ['2', {
        id: '2', subject_id: '00000000-0000-4000-8000-000000000002', username: 'changed_user', status: 'submitted',
        assigned_handler_subject_id: '00000000-0000-4000-8000-000000000099',
        snapshot_version: 'ver_old_frozen', snapshot_at: '2026-12-04T10:59:13.018Z',
        member_scope_payload: { selectedAccounts: ['账户A'] },
        snapshot_payload: {
          valuationAt: '2026-12-04T10:59:13.018Z',
          holdings: [{ secKey: '600519.SH', code: '600519.SH', name: '贵州茅台', ratio: 0.5, anonymousAccounts: ['账户1'] }],
        },
      }],
    ]);
    const writtenSnapshots = [];
    const writtenEvents = [];
    let txCommits = 0;
    let txRollbacks = 0;

    try {
      [svcPath, repoPath, snapPath, finPath, dbConnPath, txPath].forEach(k => { delete require.cache[k]; });
      require.cache[dbConnPath] = {
        id: dbConnPath, filename: dbConnPath, loaded: true,
        exports: { pool: { connect: async () => ({ release: () => {} }) } },
      };
      require.cache[txPath] = {
        id: txPath, filename: txPath, loaded: true,
        exports: {
          begin: async () => {},
          commit: async () => { txCommits++; },
          rollback: async () => { txRollbacks++; },
        },
      };
      require.cache[finPath] = {
        id: finPath, filename: finPath, loaded: true,
        exports: { evaluateHoldingsFinancials: async () => ({ items: [], baselines: [], hasAlert: false }), shanghaiDateOf: () => '2026-12-06' },
      };
      require.cache[snapPath] = {
        id: snapPath, filename: snapPath, loaded: true,
        exports: {
          buildPortfolioPreview: async ({ username, selectedAccounts }) => {
            if (username === 'being') {
              assert.deepStrictEqual(selectedAccounts, ['默认账户']);
              return {
                canSubmit: true,
                holdingsVersion: 'ver_match_123',
                snapshotPayload: {
                  schemaVersion: 2,
                  selectedAccounts: ['默认账户'],
                  totalCashCny: 380000,
                  totalSecuritiesMvCny: 360090.1,
                  totalNetAssetCny: 740090.1,
                  holdingsCount: 1,
                  holdings: [{
                    secKey: '601766.SH', code: '601766.SH', name: '中国中车',
                    accounts: ['默认账户'], quantity: 4100, price: 6.75, fxRate: 1,
                    marketValueCny: 27675, ratio: 0.037394, valuationStatus: 'ok',
                  }],
                },
              };
            }
            return {
              canSubmit: true,
              holdingsVersion: 'ver_mutated_after_submit',
              snapshotPayload: { schemaVersion: 2, holdingsCount: 1, holdings: [] },
            };
          },
        },
      };
      require.cache[repoPath] = {
        id: repoPath, filename: repoPath, loaded: true,
        exports: {
          selectLegacyV1Requests: async (reqId) => reqId ? [reqRows.get(reqId)].filter(Boolean) : [...reqRows.values()],
          lockRequestById: async (_c, id) => reqRows.get(String(id)) || null,
          selectRequestForWorkbench: async (id) => reqRows.get(String(id)) || null,
          selectRequestForMember: async (id) => reqRows.get(String(id)) || null,
          selectReportsByRequest: async () => [],
          selectEventsByRequest: async () => writtenEvents,
          updateRequestSnapshotPayload: async (_c, { id, snapshotPayload }) => {
            writtenSnapshots.push({ id, snapshotPayload });
            const cur = reqRows.get(String(id));
            reqRows.set(String(id), { ...cur, snapshot_payload: snapshotPayload });
            return { id };
          },
          insertEvent: async (_c, ev) => { writtenEvents.push(ev); },
        },
      };

      const svc = require('../services/holdingsReviewService');

      // 1. 读侧透明补齐（在未落库前，工作台打开 #1 已展示 v2 真实明细且不泄露 member_scope_payload）
      const wbDetail = await svc.getWorkbenchRequestDetail(
        { subject_identity: '00000000-0000-4000-8000-000000000099', grantedPermissions: ['holdings_review.handle'] },
        '1'
      );
      assert.strictEqual(wbDetail.request.snapshot_payload.schemaVersion, 2);
      assert.strictEqual(wbDetail.request.snapshot_payload.holdings[0].quantity, 4100);
      assert.strictEqual(wbDetail.request.snapshot_payload.holdings[0].price, 6.75);
      assert.strictEqual(wbDetail.request.member_scope_payload, undefined, '工作台详情不得泄露 member_scope_payload');

      // 2. Dry-run 不写库
      const dryRes = await svc.upgradeLegacyRequestSnapshots({ apply: false });
      assert.strictEqual(dryRes.scanned, 2);
      assert.strictEqual(dryRes.matched, 1);
      assert.strictEqual(dryRes.upgraded, 0);
      assert.strictEqual(writtenSnapshots.length, 0);

      // 3. Apply：#1 精确匹配升级并写审计；#2 持仓已变回滚拒绝覆盖
      const applyRes = await svc.upgradeLegacyRequestSnapshots({ apply: true, actorUsername: 'daicunzai' });
      assert.strictEqual(applyRes.upgraded, 1);
      assert.strictEqual(txCommits, 1);
      assert.strictEqual(txRollbacks, 1);
      assert.strictEqual(writtenSnapshots.length, 1);
      assert.strictEqual(writtenSnapshots[0].id, '1');
      assert.strictEqual(writtenSnapshots[0].snapshotPayload.schemaVersion, 2);
      assert.strictEqual(writtenSnapshots[0].snapshotPayload.valuationAt, '2026-12-04T10:59:13.018Z', '须保留原提交估值时间');
      const snapStr = JSON.stringify(writtenSnapshots[0].snapshotPayload);
      assert.ok(!/costPrice|cost_price|unrealized|floatingProfit/i.test(snapStr), '升级后的快照绝不得含成本价或浮盈亏');
      assert.strictEqual(writtenEvents.length, 1);
      assert.strictEqual(writtenEvents[0].eventType, 'legacy_snapshot_upgraded');
      assert.strictEqual(applyRes.items.find(x => x.requestId === '2').reason, 'holdings_version_mismatch');
      assert.strictEqual(reqRows.get('2').snapshot_payload.schemaVersion, undefined, '#2 持仓已变，原 v1 冻结快照不得被误覆盖');
    } finally {
      [svcPath, repoPath, snapPath, finPath, dbConnPath, txPath].forEach(k => {
        if (orig[k]) require.cache[k] = orig[k];
        else delete require.cache[k];
      });
    }
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exit(1);
})();

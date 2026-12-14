'use strict';

// 线上反馈 #215–#216 跨层与真实行为回归测试（2026-12-06）
// 覆盖：
//   - #215: 港股 selection_core 年报只有 ps_npatshaoehopc（ps_npatoshopc/ps_np 为 null）时正确读取利润并算分红率，
//           同自然年多份年报（变更财年截止日如 02314.HK 2012-03-31/2012-12-31）按年去重，
//           真缺利润或币种未核验仍保 null（F-04）；单股刷新调用 collectOne 传 profile='full' 而选股批量维持 selection_core
//   - #216: loadAnalysisInputs 合并 daily_valuations 与（不晚于最新估值日的）daily_bars，不截断早年收盘价/复权因子也不污染末日估值；
//           missingDateSegments(fillBeforeCalendar=true) 补出交易日历起点（如 HKEX 2016-01-01）之前的早年整段且二次刷新零重拉；
//           hkSingleStockRefresh.needsEarlierFullHistory 收紧至 45 天并同时校验 valuationMinDate / adjustmentsMinDate；
//           估值分位图与盈利分红稳定性柱状图动态留白、首尾对齐与容器宽度自适应，消除右端日期（2026/12/4）与右轴百分比（108%）裁剪。

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Client } = require('pg');
const { JSDOM } = require('jsdom');
const { testDatabaseConfig } = require('./lib/testDatabase');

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

(async function main() {
  console.log('=== 线上反馈 #215–#216 跨层与行为回归 ===');

  // ---------- #215-A & #216-A：真实隔离库跨层接缝 ----------
  await test('#215-A 真实隔离库跨层：ps_npatshaoehopc 回填利润、变更财年同自然年去重、真缺利润仍保 null', async () => {
    const client = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
    await client.connect();
    let inTx = false;
    try {
      await client.query('BEGIN');
      inTx = true;
      const srcRes = await client.query("SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official' LIMIT 1");
      assert.ok(srcRes.rows.length > 0, '缺少 lixinger_official 数据源');
      const sourceId = Number(srcRes.rows[0].source_id);

      const testCode = '99215.HK';
      const instRes = await client.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date)
         VALUES($1,'联通测试','stock','HK','HKEX','HKD',DATE '2000-06-22') RETURNING instrument_id`,
        [testCode],
      );
      const instrumentId = Number(instRes.rows[0].instrument_id);
      const compRes = await client.query(
        `INSERT INTO core.companies(legal_name,short_name,country_code) VALUES('联通测试公司','联通测试','HK') RETURNING company_id`,
      );
      const companyId = Number(compRes.rows[0].company_id);
      await client.query(
        `INSERT INTO core.company_instruments(company_id,instrument_id,relation_type) VALUES($1,$2,'issued_by')`,
        [companyId, instrumentId],
      );

      async function insertIncome({ periodEnd, annDate, npatoshopc, npatshaoehopc, np, da, profile, unverifiedCurrency }) {
        const raw = {
          ts_code: testCode,
          currency: unverifiedCurrency ? 'USD' : 'CNY',
          report_period_label: 'annual_report',
          __statement_coverage: {
            market: 'HK',
            source: 'lixinger_official',
            value_basis: 'source_original_t_o',
            collection_profile: profile || 'full',
            complete: profile !== 'selection_core',
          },
        };
        const rep = await client.query(
          `INSERT INTO fundamental.financial_reports(
             company_id,source_id,report_kind,period_end,period_type,announced_at,statement_scope,
             source_version,raw_payload
           ) VALUES($1,$2,'income',$3::date,'annual',$4::date,'consolidated',$5,$6::jsonb)
           RETURNING report_id`,
          [companyId, sourceId, periodEnd, annDate, `v-${periodEnd}`, JSON.stringify(raw)],
        );
        const reportId = Number(rep.rows[0].report_id);
        await client.query(
          `INSERT INTO fundamental.statement_income_hkfrs(
             report_id,company_id,source_id,period_end,period_type,announced_at,currency_code,
             accounting_standard,source_version,ps_npatoshopc,ps_npatshaoehopc,ps_np,ps_toi,ps_da
           ) VALUES($1,$2,$3,$4::date,'annual',$5::date,'CNY','HKFRS',$6,$7,$8,$9,100000000000,$10)`,
          [reportId, companyId, sourceId, periodEnd, annDate, `v-${periodEnd}`, npatoshopc, npatshaoehopc, np, da],
        );
      }

      // 2024: 全量三表有 ps_npatoshopc
      await insertIncome({ periodEnd: '2024-12-31', annDate: '2025-03-18', npatoshopc: 20e9, npatshaoehopc: 20e9, np: 20.1e9, da: 12e9, profile: 'full' });
      // 2013: selection_core 仅有 ps_npatshaoehopc，ps_npatoshopc 与 ps_np 为 null（#215 真实生产形态）
      await insertIncome({ periodEnd: '2013-12-31', annDate: '2014-03-11', npatoshopc: null, npatshaoehopc: 10.408e9, np: null, da: null, profile: 'selection_core' });
      // 2012: 变更财年截止日产生两份年报（如 02314.HK 2012-03-31 与 2012-12-31）
      await insertIncome({ periodEnd: '2012-12-31', annDate: '2013-03-15', npatoshopc: null, npatshaoehopc: 7.096e9, np: null, da: null, profile: 'selection_core' });
      await insertIncome({ periodEnd: '2012-03-31', annDate: '2012-06-20', npatoshopc: null, npatshaoehopc: 1.351e9, np: null, da: null, profile: 'selection_core' });
      // 2011: 毒性反例1 — 三个利润字段全空，必须保持 null（严守 F-04）
      await insertIncome({ periodEnd: '2011-12-31', annDate: '2012-03-20', npatoshopc: null, npatshaoehopc: null, np: null, da: null, profile: 'selection_core' });
      // 2010: 毒性反例2 — 币种核验不一致（currency_code=CNY vs raw.currency=USD），必须屏蔽为 null
      await insertIncome({ periodEnd: '2010-12-31', annDate: '2011-03-20', npatoshopc: null, npatshaoehopc: 5e9, np: null, da: null, profile: 'selection_core', unverifiedCurrency: true });

      const hkSvc = require('../services/hkSecurityAnalysis');
      const facts = await hkSvc.readHkReportFacts(testCode, null, client);
      const analysis = hkSvc.buildHkAnalysis({
        meta: { name: '联通测试', industry: '电讯', list_date: '20000622', currency: 'HKD' },
        valuations: [
          { trade_date: '20261204', close: 5.3, adj_factor: 1.0, pe_ttm: 9.6, pb: 0.38, dv_ttm: 5.0, total_mv: 16217005 },
        ],
        reportFacts: facts,
        dividends: [
          { ex_date: '20140423', fiscal_year: '2013', end_date: '20131231', cash_div_tax: 0.1879, total_cash_amount: 5.664e9, currency: 'HKD', div_proc: '实施' },
        ],
        fxToCny: { HKD: 0.9 },
      }, { tsCode: testCode, today: '20261206', isoToday: '2026-12-06' });

      const years = analysis.stability.years;
      const byYear = new Map(years.map(y => [y.year, y]));
      assert.ok(byYear.get('2013') && byYear.get('2013').profit > 10e9, '#215 2013 年 selection_core 年报必须通过 ps_npatshaoehopc 算出归母净利润');
      assert.ok(byYear.get('2013').payout_ratio > 0.4 && byYear.get('2013').payout_ratio < 0.6, '#215 2013 年有分红且有利润时必须算出合理分红率');
      const rows2012 = years.filter(y => y.year === '2012');
      assert.strictEqual(rows2012.length, 1, '同自然年变更财年截止日两份年报必须去重为 1 条');
      assert.ok(Math.abs(rows2012[0].profit - 7.096e9 / 0.9) < 1e6, '同自然年去重应保留最新一期 2012-12-31 年报');
      assert.strictEqual(byYear.get('2011').profit, null, '三列利润全空时必须保持 null，不得伪造 0');
      assert.strictEqual(byYear.get('2010').profit, null, '币种未核验时利润必须屏蔽为 null');
    } finally {
      if (inTx) await client.query('ROLLBACK').catch(() => {});
      await client.end().catch(() => {});
    }
  });

  // ---------- #216-A：真实隔离库 loadAnalysisInputs 日期并集与末尾守护 ----------
  await test('#216-A 真实隔离库跨层：loadAnalysisInputs 保留早年 daily_bars+adj_factor 且不被末尾无估值 bars 污染', async () => {
    const client = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
    await client.connect();
    let inTx = false;
    try {
      await client.query('BEGIN');
      inTx = true;
      const srcRes = await client.query("SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official' LIMIT 1");
      const sourceId = Number(srcRes.rows[0].source_id);

      const testCode = '99216.HK';
      const instRes = await client.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date)
         VALUES($1,'早年行情测试','stock','HK','HKEX','HKD',DATE '2000-06-22') RETURNING instrument_id`,
        [testCode],
      );
      const instrumentId = Number(instRes.rows[0].instrument_id);
      const compRes = await client.query(
        `INSERT INTO core.companies(legal_name,short_name,country_code) VALUES('早年行情测试公司','早年测试','HK') RETURNING company_id`,
      );
      await client.query(
        `INSERT INTO core.company_instruments(company_id,instrument_id,relation_type) VALUES($1,$2,'issued_by')`,
        [Number(compRes.rows[0].company_id), instrumentId],
      );

      // 插入早年 2006-06-01 日线与复权因子（无估值），2015-09-30 与 2026-12-04 估值+日线+复权，以及 2026-12-05 纯日线（无估值）
      await client.query(
        `INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close)
         VALUES($1,'2006-06-01'::date,$2,6.50),($1,'2015-09-30'::date,$2,9.20),($1,'2026-12-04'::date,$2,5.30),($1,'2026-12-05'::date,$2,5.40)`,
        [instrumentId, sourceId],
      );
      await client.query(
        `INSERT INTO market.adjustment_factors(instrument_id,trade_date,source_id,adj_factor)
         VALUES($1,'2006-06-01'::date,$2,0.50),($1,'2015-09-30'::date,$2,0.70),($1,'2026-12-04'::date,$2,1.00)`,
        [instrumentId, sourceId],
      );
      await client.query(
        `INSERT INTO market.daily_valuations(instrument_id,trade_date,source_id,pe_ttm,pb,total_market_cap,currency_code)
         VALUES($1,'2015-09-30'::date,$2,14.8,0.80,228000000000,'HKD'),($1,'2026-12-04'::date,$2,9.6,0.38,162000000000,'HKD')`,
        [instrumentId, sourceId],
      );

      const stockRepo = require('../repositories/stockAnalysisRepository');
      const inputs = await stockRepo.loadAnalysisInputs({ tsCode: testCode }, client);
      const dates = inputs.valuations.map(r => r.trade_date);
      assert.deepStrictEqual(dates, ['20060601', '20150930', '20261204'], '必须保留 20060601 早年日线，同时剔除晚于最新估值日的无估值尾巴 20261205');
      assert.strictEqual(Number(inputs.valuations[0].close), 6.5);
      assert.strictEqual(Number(inputs.valuations[0].adj_factor), 0.5);
      assert.strictEqual(inputs.valuations[0].pe_ttm, null);
      assert.strictEqual(Number(inputs.valuations[2].pe_ttm), 9.6, '末尾最新估值日 PE-TTM 必须完整保留');

      const flags = await stockRepo.readCoverageFlags({ tsCode: testCode }, client);
      assert.strictEqual(flags.first_daily, '20060601');
      assert.strictEqual(flags.first_valuation, '20150930');
    } finally {
      if (inTx) await client.query('ROLLBACK').catch(() => {});
      await client.end().catch(() => {});
    }
  });

  // ---------- #215-B & #216-B：采集分段与单股全历史触发 ----------
  await test('#216-B missingDateSegments(fillBeforeCalendar) 跨交易日历下界补早年且二次刷新零重拉', async () => {
    const sync = require('../services/stockSelectionInputsSync');
    const calendar = ['2016-01-04', '2016-01-05', '2026-12-04'];
    const coveredPartial = new Set(['2015-09-30', '2016-01-04', '2016-01-05', '2026-12-04']);

    // 单股全历史模式：必须补出 2000-06-22 ~ 2015-09-29
    const segsFull = sync.missingDateSegments({
      expected: calendar, covered: coveredPartial, startDate: '2000-06-22', endDate: '2026-12-04', fillBeforeCalendar: true,
    });
    assert.deepStrictEqual(segsFull, [{ startDate: '2000-06-22', endDate: '2015-09-29' }]);

    // 选股常规模式（默认 fillBeforeCalendar=false）：保持 B2-3 原契约，不扩早年段
    const segsSelection = sync.missingDateSegments({
      expected: calendar, covered: coveredPartial, startDate: '2000-06-22', endDate: '2026-12-04',
    });
    assert.deepStrictEqual(segsSelection, []);

    // 二次刷新：早年已覆盖到 2000-06-22（哪怕中间缺公众假期）时，返回空数组不再反复拉取
    const coveredDone = new Set(['2000-06-22', '2015-09-30', '2016-01-04', '2016-01-05', '2026-12-04']);
    const segsAgain = sync.missingDateSegments({
      expected: calendar, covered: coveredDone, startDate: '2000-06-22', endDate: '2026-12-04', fillBeforeCalendar: true,
    });
    assert.deepStrictEqual(segsAgain, []);
  });

  await test('#215-B & #216-B hkSingleStockRefresh 单股刷新传 profile=full、45天估值起点触发与失败不推进 full_history', async () => {
    const { runHkSingleStockRefresh } = require('../services/hkSingleStockRefresh');
    const marketCalls = [];
    const factCalls = [];
    const marked = [];
    const fakeCoverage = {
      master: true,
      listDate: '2000-06-22',
      bars: 6522, barsMinDate: '2000-06-22', barsDate: '2026-12-04',
      valuations: 2752, valuationMinDate: '2015-09-30', valuationDate: '2026-12-04', // 估值卡在 2015-09-30！
      adjustments: 6522, adjustmentsMinDate: '2000-06-22', adjustmentsDate: '2026-12-04',
      reports: 150, reportsMinDate: '2000-06-30',
      dividends: 116,
      snapshots: 1,
    };
    const { TOXIC_FIXTURES } = require('./helpers/regression-harness');
    const runCase = (overrides = {}, coverage = fakeCoverage) => runHkSingleStockRefresh({
      tsCode: '00762.HK',
      targetDate: '2026-12-06',
      expectedMarketDate: '2026-12-04',
      deps: {
        cursors: {
          getDatasetCursors: async () => new Map(),
          markDatasetSuccess: async (scope, ds, payload) => { marked.push({ scope, ds, payload }); },
        },
        readHkCoverage: async () => coverage,
        inputs: {
          collectHkMarketData: async (gap, asOfDate) => {
            marketCalls.push({ gap, asOfDate });
            return { ok: true, bars: 6522, valuations: 0, partial: true, coverageSegments: { valuation: [{ startDate: '2000-06-22', endDate: '2015-09-29' }], bars: [] }, ...overrides };
          },
          collectOne: async (gap, asOfDate) => {
            factCalls.push({ gap, asOfDate });
            return { ok: true, financials: true, dividends: true, dividendCoverage: { complete: true, startDate: '2000-06-22', endDate: '2026-12-06' } };
          },
        },
        hkSecurityAnalysis: {
          refreshHkAnalysis: async () => ({ display: { analysis_version: TOXIC_FIXTURES.HEX64_ACCOUNT_ID } }),
        },
      },
    });
    const res = await runCase();
    assert.strictEqual(marketCalls.length, 1, 'barsMinDate 已齐但 valuationMinDate 卡在 2015-09-30 时必须触发早年补齐');
    assert.strictEqual(marketCalls[0].gap.historyStartDate, '2000-06-22', '必须透传上市日 historyStartDate');
    assert.strictEqual(factCalls.length, 1, '必须触发财报补齐');
    assert.strictEqual(factCalls[0].gap.profile, 'full', '#215 单股刷新必须传 profile=full 拉取完整三表');
    assert.strictEqual(factCalls[0].gap.historyStartDate, '2000-06-22');
    assert.ok(!marked.some(m => m.ds === 'full_history'), '估值补齐部分失败时不得把 full_history 标为完成');
    assert.strictEqual(res.ok, false, '必需域 valuation 失败时整单不得宣称 ok=true');
    const empty = { partial: false, valuationBatchesEmpty: true };
    for (const [changes, coverage] of [
      [{ partial: false }, fakeCoverage],
      [{ ...empty, partial: true }, fakeCoverage],
      [empty, { ...fakeCoverage, valuationDate: '2026-11-20' }],
      [empty, { ...fakeCoverage, valuationMinDate: '2015-09-28' }],
    ]) {
      assert.strictEqual((await runCase(changes, coverage)).ok, false);
      assert.ok(!marked.some(m => m.ds === 'full_history'));
    }
    const done = await runCase(empty);
    assert.strictEqual(done.ok, true, '完整查询且只有首笔估值之前为空，不应误报失败');
    assert.strictEqual(done.stageComplete, true);
    assert.strictEqual(marked.find(m => m.ds === 'full_history').payload.cursorPayload.emptyValuationThrough, '2015-09-29');
  });

  // ---------- #216-C：前端 JSDOM 渲染几何边界与无裁剪回归 ----------
  await test('#216-C 前端估值分位图与盈利分红柱状图几何边界：零右端裁剪、动态留白、桌面20年自适应', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-percentiles"></div><div id="stock-analysis-stability"></div></body></html>', { url: 'http://localhost/' });
    const percRoot = dom.window.document.getElementById('stock-analysis-percentiles');
    const stabRoot = dom.window.document.getElementById('stock-analysis-stability');
    Object.defineProperty(percRoot, 'clientWidth', { value: 1020, configurable: true });
    Object.defineProperty(stabRoot, 'clientWidth', { value: 1020, configurable: true });
    Object.defineProperty(dom.window, 'innerWidth', { value: 1440, configurable: true });

    const ctx = vm.createContext({
      window: dom.window,
      document: dom.window.document,
      escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
      stockAnalysisNumber: (v, d) => Number(v).toFixed(d == null ? 2 : d),
      stockAnalysisMoney: (v, cur) => `${(Number(v) / 1e8).toFixed(2)}亿${cur === 'HKD' ? '港元' : '元'}`,
      stockAnalysisPercent: v => v == null ? '--' : `${(Number(v) * 100).toFixed(2)}%`,
      stockAnalysisCurrencyName: c => c === 'HKD' ? '港元' : '元',
      CoreDate: {
        todayInZone: () => '2026-12-06',
        subtractYears: (iso, n) => {
          const [y, m, d] = String(iso).split('-').map(Number);
          return `${y - n}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        },
        compactDateToIso: s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`,
      },
      ChartInteraction: {
        width: (el, fallback) => (el && el.clientWidth > 0 ? el.clientWidth : fallback),
        adapt: () => {},
        bind: () => {},
        watch: () => {},
      },
      BusinessTable: { attach: () => {} },
      SiteChartTheme: { get: () => ({ chart1: '#2563eb' }) },
      stockAnalysisState: { data: { display: { currency: 'HKD' }, quote: { currency: 'HKD' }, data_quality: { prices_adjusted: true } } },
    });
    ctx.window.ChartInteraction = ctx.ChartInteraction;
    ctx.window.BusinessTable = ctx.BusinessTable;
    ctx.window.SiteChartTheme = ctx.SiteChartTheme;
    ctx.window.stockAnalysisState = ctx.stockAnalysisState;
    ctx.window.stockAnalysisCurrencyName = ctx.stockAnalysisCurrencyName;

    vm.runInContext(read('public/shared/date-range-control.js'), ctx);
    ctx.DateRangeControl = ctx.window.DateRangeControl;
    vm.runInContext(read('public/js/stock-analysis-valuation-chart.js'), ctx);
    vm.runInContext(read('public/js/stock-analysis-chart.js'), ctx);

    // 1) 估值分位图 20 年（含超大股价检验 L 动态扩展）
    const valHistory = [];
    for (let yr = 2006; yr <= 2026; yr++) {
      valHistory.push({ date: `${yr}-12-04`, price: 10000 + (yr - 2006) * 200, pe: 12, pb: 1.2 });
    }
    ctx.window.stockAnalysisRenderValuationChart({ current: { price: 14000, pe: 12, pb: 1.2 }, history: valHistory });
    // 点击 20年 预设按钮
    const btn20 = percRoot.querySelector('[data-years="20"]');
    assert.ok(btn20, '应存在 20年 按钮');
    btn20.click();
    const valSvg = percRoot.querySelector('svg');
    assert.ok(valSvg, '应渲染估值分位 SVG');
    const [, , vW, vH] = valSvg.getAttribute('viewBox').split(/\s+/).map(Number);
    const xTicks = Array.from(valSvg.querySelectorAll('text')).filter(t => Number(t.getAttribute('y')) === vH - 18);
    assert.ok(xTicks.length >= 2, '应有多个 X 轴日期刻度');
    assert.strictEqual(xTicks[0].getAttribute('text-anchor'), 'start', '首 X 轴刻度必须左对齐（start）防左裁');
    assert.strictEqual(xTicks[xTicks.length - 1].getAttribute('text-anchor'), 'end', '末 X 轴刻度必须右对齐（end）防右裁（如 2026/12/4）');
    assert.ok(Number(xTicks[xTicks.length - 1].getAttribute('x')) <= vW - 24, '末刻度锚点必须留足右侧安全距');
    assert.strictEqual(xTicks[0].textContent, '2006/12/4', '20年视图必须展示完整 2006/12/4 起点');
    assert.strictEqual(xTicks[xTicks.length - 1].textContent, '2026/12/4', '20年视图必须展示完整 2026/12/4 终点');
    const firstGridLine = valSvg.querySelector('line.valuation-grid');
    assert.ok(Number(firstGridLine.getAttribute('x1')) > 58, '大数值（14000+）时左侧留白 L 必须动态扩大防裁剪');

    // 2) 盈利与分红稳定性图 20 年（含 108% / 1250% 高分红率）
    const stabYears = [];
    for (let yr = 2025; yr >= 2006; yr--) {
      stabYears.push({
        year: String(yr),
        report_ann_date: `${yr + 1}-03-15`,
        profit: (yr === 2017 ? 1e9 : 20e9),
        dividend: (yr === 2017 ? 12.5e9 : 10e9),
        payout_ratio: yr === 2017 ? 12.5 : 0.5,
        annual_payout_ratio: yr === 2017 ? 12.5 : 0.5,
        dividend_details: [],
      });
    }
    ctx.window.stockAnalysisRenderStability({ years: stabYears, dividend_history: [] }, { start: '2006-01-01', end: '2026-12-06', activeYears: 20 });
    const stabSvg = stabRoot.querySelector('svg');
    assert.ok(stabSvg, '应渲染稳定性柱状图 SVG');
    const [, , sW] = stabSvg.getAttribute('viewBox').split(/\s+/).map(Number);
    assert.strictEqual(sW, 1002, '桌面容器 1020px 展示 20 年时必须自适应容器宽度（1020-18=1002）而非溢出 1076px');
    assert.strictEqual(stabSvg.getAttribute('data-style'), 'width:100%', '20年未超出舒适宽度时应 width:100% 不溢出裁剪右轴');
    const rightAxisTexts = Array.from(stabSvg.querySelectorAll('text')).filter(t => t.getAttribute('text-anchor') === 'start' && /%$/.test(t.textContent));
    assert.strictEqual(rightAxisTexts.length, 5, '右侧分红率 Y 轴必须渲染 5 个百分比刻度');
    rightAxisTexts.forEach(t => {
      const tx = Number(t.getAttribute('x'));
      const estW = t.textContent.length * 7;
      assert.ok(tx + estW <= sW, `右轴标签 "${t.textContent}" (x=${tx}, estW=${estW}) 不得超出 viewBox 宽度 ${sW}`);
    });
    const profitBars = stabSvg.querySelectorAll('rect.profit');
    assert.strictEqual(profitBars.length, 20, '2006~2025 全部 20 年都应画出归母净利润绿色柱子');

    dom.window.close();
  });

  console.log(`\n总计：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exit(1);
})().catch(err => {
  console.error(err);
  process.exit(1);
});

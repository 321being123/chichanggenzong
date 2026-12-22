// @test-tier: pure
// 线上反馈 #291、#295、#297、#298 专项回归。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { JSDOM } = require('jsdom');
const { withExpressBridge } = require('./helpers/regression-harness');

const ROOT = path.join(__dirname, '..', '..');

function parseSnippet(text, targetCode) {
  const parser = require('../services/arbitrageParser');
  const code = [
    'import importlib.util, json, sys',
    'spec=importlib.util.spec_from_file_location("arb", sys.argv[1])',
    'm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    `text=${JSON.stringify(text)}`,
    `print(json.dumps(m.parse_fields(text, ${targetCode ? JSON.stringify(targetCode) : 'None'}), ensure_ascii=False))`,
  ].join(';');
  const run = spawnSync(parser.resolvePython(), ['-c', code, parser.SCRIPT], {
    encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('#291 目标组合表展示当前股价、ROE、ROA、当前PB近十年百分位', () => {
  const view = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stock-selection.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="ss-portfolio"></div></body></html>', { pretendToBeVisual: true });
  const context = {
    window: dom.window, document: dom.window.document,
    fmtMoney: (n, ccy) => (ccy === 'HKD' ? 'HK$' : '¥') + Number(n).toFixed(2),
    escapeHtml: s => String(s),
  };
  vm.createContext(context);
  vm.runInContext(view, context);
  const member = {
    code: '00819.HK', name: '天能动力', instrumentId: 101, slotNo: 1, industryName: '工业',
    currentPrice: 2.87, priceCurrency: 'HKD', roe: 8.48, roa: 3.01, pbPercentile: 12.3,
    currentPb: 0.162, currentPe: 3.14, dividendYield: 0.125, debtToAssetRatio: 0.62,
    latestProfitYoy: 0.154, latestProfitPeriodEnd: '2026-09-30', issuerDuplicate: false,
  };
  context.ssRenderPortfolio({
    portfolio: {
      members: [member], positionRatio: 1, selectedCount: 1, slots: 30, unfilledSlots: 29,
      equityWeightInMarketBudget: 1, cashWeightInMarketBudget: 0, industryBreakdown: [], changes: null,
    },
  });
  const root = dom.window.document.getElementById('ss-portfolio');
  const head = root.querySelector('thead').textContent;
  for (const label of ['当前股价', 'ROE', 'ROA', '当前PB近十年百分位']) {
    assert.ok(head.includes(label), '目标组合表头缺少 ' + label);
  }
  const body = root.querySelector('tbody').textContent;
  assert.ok(body.includes('HK$2.87'), '港股目标组合当前股价按港元显示');
  assert.ok(body.includes('8.48%') && body.includes('3.01%'), '目标组合展示 ROE 与 ROA');
  assert.ok(body.includes('12.3%'), '目标组合展示 PB 近十年百分位');
});

test('#291 归档目标组合接口为成员补齐四列数据（港股按 HKD）', async () => {
  const repo = require('../repositories/stockSelectionRepository');
  const service = require('../services/stockSelectionService');
  const saved = {};
  const stubs = {
    findRun: async () => ({
      run_id: 1, market: 'HK', run_kind: 'public', period_type: 'quarter', period_key: '2026Q4',
      period_start_text: '2026-10-01', period_end_text: '2026-12-17', revision: 1, settings_revision: null,
      strategy_code: 'investment_essentials_adapted_v2', is_shadow: false, computed_at: null,
      as_of_date_text: '2026-12-17', knowledge_cutoff_text: '2026-12-17', position_ratio: 1, budget_ratio: null,
      parameters: {}, quarter: '2026Q4', as_of_date: '2026-12-17',
    }),
    listMembers: async () => [{
      instrument_id: 101, slot_no: 1, code: '00819.HK', name: '天能动力', company_id: 5,
      industry_code: 'I', industry_name: '工业', industry_system: 'SW', industry_version: '2021',
      weight_in_market_budget: 0.0333, weight_in_equity_target: 0.0333, weight_in_invested_equity: 1,
      issuer_duplicate: false, current_pb: 0.1624, current_pe: 3.14, dividend_yield: 0.125,
      total_score: 0.9, valuation_status: 'PASS', valuation_pass_reason: null, pb_pe_product: null,
      historical_pb_min: 0.1, historical_pb_max: 1, pb_positive_extrema_ratio: 3, ttm_profit_status: 'positive',
    }],
    loadMemberFundamentals: async () => new Map(),
    listIndustryIdentityCounts: async () => [],
    previousPublishedMembers: async () => ({ run: null, rows: [] }),
    loadCandidateIndicatorAnnual: async () => [
      { instrument_id: 101, metric_code: 'roe', numeric_value: '8.48', period_end: '2025-12-31' },
      { instrument_id: 101, metric_code: 'roa', numeric_value: '3.01', period_end: '2025-12-31' },
    ],
    loadCandidatePbPercentiles: async () => [{ instrument_id: 101, positive_days: 1000, at_or_below_days: 123 }],
    loadCandidateLatestCloses: async () => [{ instrument_id: 101, close: '2.87', trade_date: '2026-12-17' }],
    loadCandidateLatestMarketCaps: async () => [],
  };
  try {
    for (const [name, fn] of Object.entries(stubs)) {
      saved[name] = repo[name];
      repo[name] = fn;
    }
    const result = await service.getPortfolio(1, {});
    assert.ok(result && result.members && result.members[0]);
    const member = result.members[0];
    assert.equal(member.currentPrice, 2.87, '归档目标组合成员必须带当前股价');
    assert.equal(member.priceCurrency, 'HKD', '港股目标组合币种为 HKD');
    assert.equal(member.roe, 8.48);
    assert.equal(member.roa, 3.01);
    assert.equal(member.pbPercentile, 12.3);
  } finally {
    for (const [name, fn] of Object.entries(saved)) repo[name] = fn;
  }
});

test('#295 非法持仓编号直接返回 400，不再进入数据库抛 500', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', require('../routes/accounts'));
  await withExpressBridge(app, async ({ baseUrl }) => {
    const res = await fetch(baseUrl + '/api/positions/eb40d0aef55a4557/meta', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(String(body.error || ''), /持仓编号无效/);
  });
});

test('#297 繁体私有化终态：计划生效/撤销上市/支付注销价收口，预期生效与每月更新不误判', () => {
  const { detectUpdate } = require('../services/arbitrageAnnouncementSync');
  assert.deepEqual(detectUpdate('聯合公告 (1) 大眾銀行根據百慕達《一九八一年公司法》第99條以協議安排方式將大眾金融控股有限公司私有化的建議；(2) 計劃的生效日期；(3) 撤銷大眾金融控股有限公司股份的上市地位；及 (4) 支付註銷價'), { status: 'completed', strategyType: 'hk_privatisation' });
  assert.deepEqual(detectUpdate('聯合公告 (1) 大眾銀行根據百慕達《一九八一年公司法》第99條以協議安排方式將大眾金融控股有限公司私有化的有條件建議；(2) 法院批准計劃；(3) 計劃的預期生效日期；(4) 建議撤銷上市地位'), null, '預期生效日期不得提前当完成');
  assert.deepEqual(detectUpdate('聯合公佈 (1) 要約人根據開曼群島公司法第86條以計劃安排方式將結好控股有限公司私有化之建議；(2) 建議撤銷上市地位；及(3) 建議特別股息 該計劃之生效日期及股份之預期撤銷上市日期'), { status: 'completed', strategyType: 'hk_privatisation' });
  assert.deepEqual(detectUpdate('聯合公告 - 先決條件未獲達成及建議失效有關(1)根據公司法第99條以計劃安排方式私有化長虹佳華控股有限公司之附帶先決條件之建議'), { status: 'terminated', strategyType: 'hk_privatisation' });
  assert.equal(detectUpdate('公告有關(1)建議根據公司法第99條以計劃安排方式進行創維集團有限公司之附先決條件股份回購(2)建議撤銷創維集團有限公司之上市地位之每月更新資料'), null, '每月更新资料不得当终态');
});

test('#297 套利解析器支持繁体中文公告，原文缺失字段用繁体归一补提', () => {
  const text = '證券代碼：603213 證券簡稱：鎮洋發展。浙江滬杭甬換股吸收合併鎮洋發展。浙江滬杭甬的A股換股價格為13.50元，鎮洋發展的A股換股價格為14.58元。現金選擇權價格為每股13.21元。';
  const parsed = parseSnippet(text, '603213');
  assert.equal(parsed.cash_offer_price, 13.21);
  assert.equal(parsed.target_swap_price, 14.58, '繁体换股价格必须能补提');
  assert.equal(parsed.target_code_match, true);
});

test('#298 港股同财年同公告日同除净日的多笔分红不再互相覆盖', () => {
  const adapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
  const rows = [
    { date: '2025-03-25', fsEndDate: '2024-12-31', dividend: 0.083, dividendAmount: 417971553.716, exDate: '2025-07-03', paymentDate: '2025-07-18', currency: 'HKD', content: '特別息HKD 0.083' },
    { date: '2025-03-25', fsEndDate: '2024-12-31', dividend: 0.0035, dividendAmount: 17625306.482, exDate: '2025-07-03', paymentDate: '2025-07-18', currency: 'HKD', content: '末期息HKD 0.0035' },
    { date: '2025-03-25', fsEndDate: '2024-12-31', dividend: 0.0035, dividendAmount: 17625306.482, exDate: '2025-07-03', paymentDate: '2025-07-18', currency: 'HKD', content: '末期息HKD 0.0035' },
  ];
  const mapped = adapter.mapHkDividendRows(rows, '00570.HK');
  assert.equal(mapped.length, 2, '特别息与末期息必须各保留一条，完全相同行才去重');
  assert.deepEqual(mapped.map(r => r.cash_div_tax).sort((a, b) => a - b), [0.0035, 0.083]);
  assert.ok(mapped.some(r => r.content === '特別息HKD 0.083'), '方案原文必须保留用于区分特别股息');
});

test('#298 港股分红来源键包含金额，同日两笔不会撞唯一键', () => {
  const repo = require('../repositories/stockProjectionRepository');
  const base = { ts_code: '00570.HK', end_date: '2024-12-31', ann_date: '2025-03-25', ex_date: '2025-07-03', pay_date: '2025-07-18' };
  const special = repo.officialDividendSourceKey({ ...base, cash_div_tax: 0.083, total_cash_amount: 417971553.716 });
  const final = repo.officialDividendSourceKey({ ...base, cash_div_tax: 0.0035, total_cash_amount: 17625306.482 });
  assert.notEqual(special, final, '同日不同金额的两笔分红来源键必须不同');
  assert.equal(special, repo.officialDividendSourceKey({ ...base, cash_div_tax: 0.083, total_cash_amount: 417971553.716 }), '同一笔重放键必须稳定');
  assert.ok(repo.legacyOfficialDividendSourceKeys({ ...base, cash_div_tax: 0.0035 }, '', '00570.HK').includes('00570.HK:2024-12-31:2025-03-25:2025-07-03'), '旧键必须仍可被识别用于原地升级');
});

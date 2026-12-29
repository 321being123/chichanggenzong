// 首批 §3.1.2 按需明细专项（纯函数）：四入口接线 + 紧凑输入 + 响应白名单 + 与 eager 逐字段等价。
// 真实 SQL 行为仍由 stock-selection-realtime-and-light-archive.test.js 在隔离库验证。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const repo = require('../repositories/stockSelectionRepository');
const service = require('../services/stockSelectionService');

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

function years(count = 11) {
  const list = [];
  for (let index = 0; index < count; index += 1) {
    const year = 2014 + index;
    list.push({
      year,
      profit: 100000000 + index,
      profitCurrency: 'CNY',
      dividend: 1000000 + index,
      dividendKnown: true,
      dividendCurrencies: ['CNY'],
      dividendCurrencyUnknown: false,
      complete: true,
      sourceVersion: `v-${year}`,
      dividendBasis: 'annual_implemented_amount',
    });
  }
  return list;
}

function itemOf(overrides = {}) {
  return Object.assign({
    instrumentId: 1, companyId: 10, code: '900001.SH', name: '测试股票',
    industry: { code: 'IND', name: '测试行业', system: 'SW2021', version: '2021' },
    currentPb: 0.8, historicalPbMax: 1.2, historicalPbMin: 0.5, currentPe: 8,
    profitStatus: 'profit', dividendYield: 0.04, equityAmount: 100, equityCurrency: 'CNY',
    equityCny: 100, fxRate: null, fxDate: null, pbRank: 1, peRank: 1, dividendRank: 1,
    totalScore: 3, selectionOrder: 1, filterStatus: 'PASS', dataQualityStatus: 'complete',
    exclusionReasons: [], rules: { R01: { status: 'PASS', reason: null } },
    rankReady: true, rankBlockReasons: [], riskStatus: null,
    valuationStatus: 'passed', valuationPassReason: null,
    ttmEvidenceRef: { reports: [1, 2, 3] }, ttmStatusBasis: 'computed_ttm',
    detail: {
      price: 10, priceDate: '2026-11-20',
      annual: { latestYear: 2024, years: years(), currency: 'CNY', listingYear: 2010, sourceGapYears: [] },
      ttm: { status: 'computed', basis: 'computed_ttm', evidenceRef: { reports: [1, 2, 3] } },
      pbWindow: { coveredDays: 2500, expectedDays: 2500, gapDays: 0, historyYears: 10 },
    },
  }, overrides);
}

const passItem = itemOf();
const eliminatedItem = itemOf({
  instrumentId: 2, companyId: 20, code: '900002.SH', name: '淘汰股票',
  filterStatus: 'FAIL', totalScore: null, selectionOrder: null, rankReady: false,
  detail: {
    price: 9, priceDate: '2026-11-20',
    annual: { latestYear: 2033, years: years(20), currency: 'CNY', listingYear: 2010, sourceGapYears: [] },
  },
});
const computed = {
  evaluated: [passItem, eliminatedItem],
  ranked: [{
    instrumentId: 1, pbRank: 1, peRank: 1, dividendRank: 1, totalScore: 3, selectionOrder: 1,
  }],
  anomalyById: {
    1: { status: 'PASS', latestYear: 2024, profitY: 1, profitSum: 10 },
    2: { status: 'FAIL', latestYear: 2024, profitY: 1, profitSum: 10 },
  },
};

function expectedDetail(item) {
  const anomaly = computed.anomalyById[Number(item.instrumentId)] || null;
  return repo.compactCandidateDetail({
    detail: item.detail,
    rules: item.rules || {},
    anomaly,
    rankReady: item.rankReady !== false,
    rankBlockReasons: item.rankBlockReasons || [],
    riskStatus: item.riskStatus || null,
    valuationStatus: item.valuationStatus,
    valuationPassReason: item.valuationPassReason,
    ttmEvidenceRef: item.ttmEvidenceRef || null,
    ttmStatusBasis: item.ttmStatusBasis || null,
    filterStatus: item.filterStatus,
  });
}

(async () => {
  const lazyRows = service.projectionRowsOfComputed(computed, { lazyDetail: true });
  eq(lazyRows.length, 2, '按需模式必须覆盖全部评估行');
  eq(lazyRows[0].detail, null, '非淘汰行在按需模式建缓存阶段不得同步生成 detail');
  ok(lazyRows[1].detail && lazyRows[1].detail.annual.years.length === 0,
    '淘汰/风险行必须立即复用现行裁剪，不得把完整 annual.years 留在缓存');
  ok(lazyRows.every(row => !Object.prototype.hasOwnProperty.call(row, '__detailSource')
    && !Object.prototype.hasOwnProperty.call(row, 'detailSource')), '内部来源不得挂成行字段');

  const serialized = JSON.stringify(lazyRows);
  ok(!/evidenceRef/.test(serialized), '行 JSON 不得泄漏紧凑输入内部引用');
  ok(!/"years":\[\{/.test(serialized), '行 JSON 不得保留淘汰行完整年度数组');

  const first = lazyRows[0];
  const generated = service.ensureRowDetail(first);
  assert.deepStrictEqual(generated, expectedDetail(passItem));
  checks += 1;
  eq(service.ensureRowDetail(first), generated, 'ensureRowDetail 必须幂等');

  const second = lazyRows[1];
  const generatedEliminated = second.detail;
  assert.deepStrictEqual(generatedEliminated, expectedDetail(eliminatedItem));
  checks += 1;
  eq(generatedEliminated.annual.yearsTrimmed, true, '淘汰股 detail 必须裁剪年度数组');
  ok(generatedEliminated.annual.yearsDigest && generatedEliminated.annual.yearRange.length === 2,
    '淘汰股 detail 必须保留年度指纹与范围');
  eq(generatedEliminated.annual.years.length, 0, '淘汰股 detail 不得回填全量年度数组');
  eq(Object.keys(generatedEliminated.annual.sourceVersions).length, 20, '长年度史的 sourceVersions 必须完整保留');
  eq(generatedEliminated.annual.yearRange[0], 2014, '长年度史起点必须与裁剪前一致');
  eq(generatedEliminated.annual.yearRange[1], 2033, '长年度史终点必须与裁剪前一致');

  const eagerRows = service.projectionRowsOfComputed(computed, { lazyDetail: false });
  assert.deepStrictEqual(eagerRows[0].detail, generated, '按需与 eager 的 PASS 明细必须完全一致');
  assert.deepStrictEqual(eagerRows[1].detail, generatedEliminated, '按需与 eager 的淘汰明细必须完全一致');
  checks += 2;

  // 四入口接线：分页、单股、轻量归档候选、个人测算写入都必须显式按需生成。
  const source = [
  'server/services/stockSelectionService.js',
  'server/application/stockSelection/simulationAndSettingsService.js',
  'server/application/stockSelection/inputAuditService.js',
].map((f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8')).join('\n');
  const forEachCalls = (source.match(/forEach\(ensureRowDetail\)/g) || []).length;
  ok(forEachCalls >= 3, '实时分页、轻量归档候选、个人测算写入三处必须对当前页/入选行按需生成');
  ok(/ensureRowDetail\(row\)/.test(source), '实时单股详情必须对点开的 1 只按需生成');
  ok(/SCREEN_LAZY_DETAIL/.test(source), '按需明细必须有显式开关，未取得内存证据前不得默认切换');
  ok(/function screenLazyDetailEnabled\(\)[\s\S]*?=== '1'/.test(source),
    '按需明细开关默认关闭，只有显式置 1 才启用');

  console.log(`stock-selection-lazy-detail.test.js passed (${checks} checks)`);
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});

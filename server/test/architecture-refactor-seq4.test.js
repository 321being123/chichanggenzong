'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RULES = require('../domain/stockSelectionRules');
const { annualFactsOf } = require('../services/stockSelectionService');

console.log('=== 序 4 回归（FIX-17 / FIX-18 / FIX-19）===');

// FIX-17: convertibleBondValuation.py 历史回填不读 CURRENT_DATE 在线视图
const pySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'convertibleBondValuation.py'), 'utf8');
assert.match(pySrc, /def load_bond_profiles\(as_of=None\):/);
assert.match(pySrc, /stop_expr = "p\.conv_stop_date" if as_of is not None else/);
assert.match(pySrc, /profile_map = load_bond_profiles\(as_of=start\)/);
console.log('  ✓ FIX-17 可转债估值历史回填隔离 CURRENT_DATE 视图断言通过');

// FIX-18: stockSelectionService.getPortfolio 读 run.parameters 而非写死 DEFAULT_PARAMS
const svcSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'stockSelectionService.js'), 'utf8');
assert.match(svcSrc, /parsedRunParams\.slotsPerMarket/);
assert.match(svcSrc, /parsedRunParams\.industryLimitRatio/);
console.log('  ✓ FIX-18 getPortfolio 还原 run.parameters 断言通过');

// FIX-19: 上市满一财年缺年报 vs 上市不满一财年客观无年报
const oldListedAnnual = annualFactsOf([], [], '600001.SH', null, '2020-05-01', '2026-11-30');
assert.equal(oldListedAnnual.listingYear, 2020);
assert.equal(oldListedAnnual.asOfYear, 2026);
const r01Gap = RULES.evaluateCurrentPb({ pb: null, annual: oldListedAnnual }, RULES.DEFAULT_PARAMS);
assert.equal(r01Gap.rule.reason, 'pb_missing_report_after_listing');
assert.equal(r01Gap.rule.dataGap, true);

const newListedAnnual = annualFactsOf([], [], '600999.SH', null, '2026-06-01', '2026-11-30');
const r01New = RULES.evaluateCurrentPb({ pb: null, annual: newListedAnnual }, RULES.DEFAULT_PARAMS);
assert.equal(r01New.rule.reason, 'pb_not_evaluable_no_report');
assert.equal(r01New.rule.dataGap, undefined);

const r05Gap = RULES.evaluateEquity({ equity: null, annual: oldListedAnnual }, RULES.DEFAULT_PARAMS);
assert.equal(r05Gap.rule.reason, 'equity_missing_report_after_listing');
assert.equal(r05Gap.rule.dataGap, true);

const anomGap = RULES.evaluateAnnualAnomaly(oldListedAnnual, RULES.DEFAULT_PARAMS);
assert.equal(anomGap.reason, 'fiscal_history_missing_report_after_listing');
assert.equal(anomGap.dataGap, true);
console.log('  ✓ FIX-19 上市满一财年缺采集与新股客观无年报三态区分通过');

console.log('序 4 回归完成：3 项通过');

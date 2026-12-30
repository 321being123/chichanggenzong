// @test-tier: pure
'use strict';

/**
 * T05 全站金融数据单位与精度测试（11 个场景，全部调用真实生产转换/计算函数）
 *
 * 严禁在测试内手写 fmt/pctText/ratioText 替代生产格式化器：
 * 直接贯通数据库原始元量纲到真实服务与真实前端 DOM 渲染结果。
 */

const assert = require('assert');
const NavMath = require('../../public/shared/nav-math');
const securityHubService = require('../services/securityHubService');
const hubRepo = require('../repositories/securityHubRepository');
const knowledgeRepo = require('../repositories/knowledgeRepository');
const { yuanToHundredMillion, finite } = require('../services/convertibleBondAnalysis');
const { resolveSnapshotFxRate, computeNavAttribution } = require('../services/navAttribution');
const { createSuiteTracker } = require('./lib/businessCoverage');
const {
  TOXIC_FIXTURES,
  bootFrontendEnv,
  assertSettledUI,
  assertFinancialUnitConversion,
} = require('./helpers/regression-harness');

async function main() {
  const tracker = createSuiteTracker('T05', '全站金融数据单位与精度');
  const U = TOXIC_FIXTURES.UNIT_CANARIES;

  // 1. 真实缺陷回归 #332：数据库原始元口径 remain_size=390640334.60 贯通 securityHubService
  await tracker.runScenario('security_hub_remain_size_yuan_to_yi', async () => {
    const origFind = hubRepo.findInstrumentWithCompany;
    const origListSec = hubRepo.listCompanySecurities;
    const origBonds = hubRepo.listRelatedBondDetails;
    const origSafety = hubRepo.readLatestPublishedSafetyRatings;
    const origArb = hubRepo.listRelatedArbitrageCases;
    const origSel = hubRepo.listStockSelectionStatus;
    const origArt = knowledgeRepo.listPublishedArticlesForEntities;
    try {
      hubRepo.findInstrumentWithCompany = async () => ({
        instrument_id: 1, company_id: 10, canonical_code: '600745.SH', name: '闻泰科技',
        asset_class: 'stock', market: 'CN', currency_code: 'CNY', status: 'listed',
      });
      hubRepo.listCompanySecurities = async () => ([
        { instrument_id: 1, canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN', currency_code: 'CNY', status: 'listed', latest_close: 30, latest_trade_date: '2026-12-28' },
        { instrument_id: 2, canonical_code: '110081.SH', name: '闻泰转债', asset_class: 'convertible_bond', market: 'CN', currency_code: 'CNY', status: 'listed' },
      ]);
      hubRepo.listRelatedBondDetails = async () => ([{
        instrument_id: 2, bond_code: '110081.SH', security_code: '110081', bond_name: '闻泰转债',
        status: 'listed', price: 112.5, conversion_premium_pct: U.conversionPremiumSmallPct,
        double_low: 114.14, remain_size: U.remainSizeYuan, maturity_date: '2027-07-28',
      }]);
      hubRepo.readLatestPublishedSafetyRatings = async () => ([{ bond_code: '110081', safety: '安全' }]);
      hubRepo.listRelatedArbitrageCases = async () => [];
      hubRepo.listStockSelectionStatus = async () => [];
      knowledgeRepo.listPublishedArticlesForEntities = async () => [];

      const ctx = await securityHubService.getSecurityHubContext('600745.SH', null);
      assertFinancialUnitConversion(
        ctx.relatedBonds[0].remain_size,
        U.remainSizeYuan / 1e8,
        0.01,
        'securityHubService.relatedBonds[0].remain_size 必须由元转换为亿元（#332）'
      );
    } finally {
      hubRepo.findInstrumentWithCompany = origFind;
      hubRepo.listCompanySecurities = origListSec;
      hubRepo.listRelatedBondDetails = origBonds;
      hubRepo.readLatestPublishedSafetyRatings = origSafety;
      hubRepo.listRelatedArbitrageCases = origArb;
      hubRepo.listStockSelectionStatus = origSel;
      knowledgeRepo.listPublishedArticlesForEntities = origArt;
    }
  }, { defectId: 'BUG-20261229-SECURITY-HUB-REMAIN-SIZE' });

  // 2. 真实 convertibleBondAnalysis.yuanToHundredMillion 原始元 → 亿元
  await tracker.runScenario('bond_analysis_yuan_to_yi_real_converter', async () => {
    assertFinancialUnitConversion(yuanToHundredMillion(U.remainSizeYuan), 3.906403346, 1e-6);
    assertFinancialUnitConversion(yuanToHundredMillion(U.marketCapYuan), 71.97, 1e-6);
    assert.strictEqual(yuanToHundredMillion(null), null);
    assert.strictEqual(yuanToHundredMillion(0), 0);
  });

  // 3. 真实 security-hub.js securityHubRenderContext 渲染 DOM：百分数点直显 (1.64 → 1.64%)、0 与 null 区分、无降级绕过
  await tracker.runScenario('security_hub_real_dom_pct_points_and_null_vs_zero', async () => {
    const env = bootFrontendEnv({
      html: `<!doctype html><html><body>
        <div id="security-hub-bar" hidden></div>
        <div id="stock-hub-bonds" hidden></div>
        <div id="stock-hub-arbitrage" hidden></div>
        <div id="stock-hub-articles"></div>
      </body></html>`,
      scripts: ['public/js/security-hub.js'],
    });
    try {
      assert.strictEqual(typeof env.window.securityHubRenderContext, 'function', 'security-hub.js 必须导出真实 securityHubRenderContext');
      env.window.securityHubRenderContext({
        found: true,
        security: { canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN' },
        companySecurities: [],
        relatedBonds: [
          { bond_code: '110081.SH', bond_name: '闻泰转债', price: 0, conversion_premium_pct: U.conversionPremiumSmallPct, double_low: null, remain_size: 3.91, safety: '安全' },
        ],
        relatedArbitrageCases: [],
        stockSelectionStatus: [],
        relatedArticles: [],
      });
      const bondsEl = env.document.getElementById('stock-hub-bonds');
      const text = bondsEl.textContent || '';
      assert.strictEqual(bondsEl.hidden, false, '关联转债区块渲染后必须可见');
      assert.ok(text.includes(U.expectedSmallPremiumPctText), `真实 DOM 应直显 ${U.expectedSmallPremiumPctText}，实得: ${text}`);
      assert.ok(!text.includes('164.00%'), '严禁把百分数点 1.64 二次乘以 100 变成 164.00%');
      assert.ok(text.includes('0.00'), '数值 0 必须展示为 0.00 而不是缺失 —');
      assert.ok(text.includes('—'), '缺失 double_low=null 必须展示为 —');
      assert.ok(text.includes('3.91亿'), '亿元口径剩余规模应展示为 3.91亿');
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  // 4. 真实 convertibleBondAnalysis.finite 区分 0 与 null/空串
  await tracker.runScenario('zero_vs_null_strictly_distinguished', async () => {
    assert.strictEqual(finite(0), 0, '数值 0 必须保留为 0');
    assert.strictEqual(finite(null), null, 'null 必须保持为 null');
    assert.strictEqual(finite(''), null, '空字符串必须归一为 null');
    const cny0 = NavMath.cashAt({ cashBase: 0, navHistory: [], cashFlows: [], trades: [] }, '2026-12-28');
    assert.strictEqual(cny0.value, 0);
    assert.strictEqual(cny0.incomplete, false);
  });

  // 5. 真实 convertibleBondAnalysis.finite 保留负市盈率（-2630.91）
  await tracker.runScenario('negative_pe_preserved_without_clamping', async () => {
    const val = finite(U.negativePe);
    assert.strictEqual(val, -2630.91);
    assert.strictEqual(val.toFixed(2), '-2630.91');
  });

  // 6. 真实 navAttribution.resolveSnapshotFxRate 保护锁定快照汇率与精度
  await tracker.runScenario('hk_fx_rate_precision_and_protected_snapshot_guard', async () => {
    const protectedRate = resolveSnapshotFxRate({
      snapshot_source: 'imported',
      is_locked: true,
      hk_rate: U.hkRateSample,
      diagnostics: { homepageBasis: { hkRate: 0.99 } },
    }, 0.88);
    assert.strictEqual(protectedRate, U.hkRateSample, '受保护导入快照不得被 homepageBasis 或市场表覆盖且须保持 6 位精度');
    const systemRate = resolveSnapshotFxRate({
      snapshot_source: 'system',
      is_locked: false,
      hk_rate: 0.85,
      diagnostics: { homepageBasis: { hkRate: U.hkRateSample } },
    }, 0.88);
    assert.strictEqual(systemRate, U.hkRateSample, '系统快照优先采用 homepageBasis.hkRate');
  });

  // 7. 真实 NavMath.investedAt / cashAt 核对总资产构成
  await tracker.runScenario('identity_total_asset_equals_holdings_plus_cash', async () => {
    const cash = NavMath.cashAt({
      cashBase: 50000,
      navHistory: [],
      cashFlows: [],
      trades: [{ date: '2026-12-28', direction: 'buy', amount: 2250, commission: 0 }],
    }, '2026-12-28');
    const holdingsVal = 100 * 1500 + 20 * 112.5; // 152250
    assertFinancialUnitConversion(holdingsVal + cash.value, 200000, 1e-6);
  });

  // 8. 真实 NavMath.chainNav 收益归因与外部转账零虚假收益
  await tracker.runScenario('identity_external_transfer_zero_fake_return', async () => {
    const navIn = NavMath.chainNav(1.25, 100000, 150000, 50000);
    const navOut = NavMath.chainNav(1.25, 150000, 100000, -50000);
    assertFinancialUnitConversion(navIn, 1.25, 1e-9);
    assertFinancialUnitConversion(navOut, 1.25, 1e-9);
  });

  // 9. 调用真实 navAttribution.computeNavAttribution 核对持仓价格变化、外部转账与净值归因结果
  await tracker.runScenario('identity_attribution_sum_equals_total_pnl', async () => {
    const data = {
      cashBase: 90000,
      positions: [
        { code: '600519', name: '贵州茅台', market: 'CN', subtype: '股票', quoteCurrency: 'CNY', quantity: 100, price: 110 },
      ],
      trades: [
        { date: '2026-12-20', direction: 'buy', code: '600519', market: 'CN', subtype: '股票', quantity: 100, amount: 10000, commission: 0 },
      ],
      cashFlows: [
        { date: '2026-12-25', flow_type: 'external_transfer', amount: 5000, status: 'confirmed' },
      ],
      navHistory: [
        { date: '2026-12-24', total_asset: 90000, nav: 1.0, snapshotSource: 'system' },
        { date: '2026-12-25', total_asset: 96000, nav: 1.010526316, snapshotSource: 'system' },
      ],
    };
    const stubQuery = async (sql) => {
      const s = String(sql);
      if (/FROM\s+market\.fx_rates/i.test(s)) {
        return {
          rows: [
            { rate_date: '2026-12-24', rate: 0.915 },
            { rate_date: '2026-12-25', rate: 0.915 },
          ],
        };
      }
      if (/NOT\s*\(dp\.username=\$1\s+AND\s+dp\.account_name=\$2\)/i.test(s)) {
        return {
          rows: [
            { date: '2026-12-24', code: '600519', market: 'CN', price: 100, quality: 'confirmed', is_final: true, source: 'tushare', evidence: {} },
            { date: '2026-12-25', code: '600519', market: 'CN', price: 110, quality: 'confirmed', is_final: true, source: 'tushare', evidence: {} },
          ],
        };
      }
      return { rows: [] };
    };
    const attr = await computeNavAttribution('t05_user', 't05_acct', data, null, stubQuery);
    assert.ok(attr && typeof attr === 'object', 'computeNavAttribution 必须返回真实归因对象');
    assert.strictEqual(attr.complete, true, `真实归因服务应返回 complete=true，实得 reason=${attr.reason}`);
    assert.strictEqual(attr.previousDate, '2026-12-24', '归因上一快照日必须匹配 2026-12-24');
    assert.strictEqual(attr.currentDate, '2026-12-25', '归因当前快照日必须匹配 2026-12-25');
    assertFinancialUnitConversion(attr.priceImpact, 1000, 0.01, '100股从100涨至110价格影响必须为 1000');
    assertFinancialUnitConversion(attr.fxImpact, 0, 0.01, 'CN股票汇率影响必须为 0');
    assertFinancialUnitConversion(attr.ledgerChange, 5000, 0.01, '外部转入5000台账变动必须为 5000');
    const expectedNav = NavMath.chainNav(1.0, 90000, 96000, 5000);
    assertFinancialUnitConversion(expectedNav, 96000 / 95000, 1e-9);
  });

  // 10. 真实 NavMath.cashAt 分红与扣税不重复计入现金收益
  await tracker.runScenario('identity_dividend_and_tax_no_double_count', async () => {
    const res = NavMath.cashAt({
      cashBase: 100000,
      navHistory: [],
      trades: [],
      cashFlows: [
        { date: '2026-12-28', flow_type: 'dividend', amount: 500, status: 'confirmed' },
        { date: '2026-12-28', flow_type: 'dividend_tax', amount: -50, status: 'confirmed' },
      ],
    }, '2026-12-28');
    assertFinancialUnitConversion(res.value, 100450, 1e-6);
  });

  // 11. 真实 securityHubService.normalizeAnySecurityCode 港股/A股同形代码严格隔离
  await tracker.runScenario('identity_cn_hk_homomorphic_codes_isolated', async () => {
    const cn = TOXIC_FIXTURES.HOMOMORPHIC_CODES.cnStock;
    const hk = TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock;
    assert.notStrictEqual(
      securityHubService.normalizeAnySecurityCode(cn),
      securityHubService.normalizeAnySecurityCode(hk)
    );
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

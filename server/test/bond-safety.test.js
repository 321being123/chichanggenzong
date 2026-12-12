const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { cleanValue, rateCompany, evaluateBondSafety } = require('../services/bondSafety');
const { pickArray, authHeaders, isConfigured } = require('../services/bondSafetyFetcher');
const { nextShanghaiDelay } = require('../jobs/bondSafetyRefresh');
const { assertStableIdentity } = require('../services/bondSafetyService');
const {
  finite, derivePb, derivePbFromMarketCap, normalizeDatabaseValuation, isActiveBond, preferredSecurityName,
  FINANCIAL_REFRESH_BATCH_SIZE, nextFinancialBatchDelay,
} = require('../services/bondSafetyTushare');

const results = [];
function check(name, fn) {
  try { fn(); results.push(['PASS', name]); console.log('  [PASS] ' + name); }
  catch (error) { results.push(['FAIL', name]); console.log('  [FAIL] ' + name + ' :: ' + error.message); }
}

function company(overrides) {
  return Object.assign({
    company: '示例公司', industry: '制造业', has_cb: 1,
    interest_expense: 100, ebit: 800, cash: 500, trading_fin_assets: 200,
    interest_bearing_debt: 600, total_liability: 1000,
    current_liability: 650, market_cap: 1000,
  }, overrides || {});
}

console.log('A. 旧脚本清洗与三指标评级口径');
check('清除 = 前缀并转换数字', () => assert.strictEqual(cleanValue('=53.11'), 53.11));
check('三个指标均达标 => 安全', () => assert.deepStrictEqual(rateCompany(company()).rating, '安全'));
check('优先使用Tushare直接利息保障倍数', () => {
  const result = rateCompany(company({ interest_coverage: 0.2458, interest_expense: null }));
  assert.strictEqual(result.metrics.interest, 0.2458);
  assert(!result.missing_fields.includes('interest_expense'));
});
check('2/1/0 分映射正确', () => {
  assert.strictEqual(rateCompany(company({ ebit: 600 })).rating, '低风险');
  assert.strictEqual(rateCompany(company({ ebit: 600, cash: 0, trading_fin_assets: 0 })).rating, '中风险');
  assert.strictEqual(rateCompany(company({ ebit: 600, cash: 0, trading_fin_assets: 0, total_liability: 2000 })).rating, '高风险');
});
check('银行与非银金融强制安全', () => {
  assert.strictEqual(rateCompany(company({ industry: '银行', ebit: null })).rating, '安全');
  assert.strictEqual(rateCompany(company({ industry: '非银金融', ebit: null })).rating, '安全');
});
check('证券细分行业沿用非银金融豁免，未知行业和缺财报不得误豁免', () => {
  const result = evaluateBondSafety(
    [company({ industry: '证券', current_liability: null, interest_bearing_debt: null })],
    [{ bond_code: '113043.SH', stock_name: '示例公司' }], null
  ).data[0];
  assert.strictEqual(result.safety, '安全');
  for (const key of ['indicator_interest', 'indicator_liquidity', 'indicator_leverage']) {
    assert.strictEqual(result[key], '行业豁免');
  }
  assert.strictEqual(result.cash_coverage, null, '豁免不伪造不存在的财务比率');
  assert.strictEqual(rateCompany(company({ industry: '证券', financial_available: false })).rating, '未评级');
  assert.strictEqual(rateCompany(company({ industry: '金融科技', ebit: 0, cash: 0, trading_fin_assets: 0, total_liability: 2000 })).forced, false);
});
check('缺失字段被诊断，缺少两类负债时现金覆盖率不得分', () => {
  const result = rateCompany(company({ cash: null, trading_fin_assets: null, current_liability: null, interest_bearing_debt: null }));
  assert(result.missing_fields.includes('cash'));
  assert.strictEqual(result.score, 2);
  assert.strictEqual(result.metrics.liquidity, null);
});
check('现金覆盖流动负债或有息负债任一达到1即可得分', () => {
  const currentPassed = rateCompany(company({ cash: 600, trading_fin_assets: 0, current_liability: 500, interest_bearing_debt: 800 }));
  const interestPassed = rateCompany(company({ cash: 600, trading_fin_assets: 0, current_liability: 800, interest_bearing_debt: 500 }));
  const neitherPassed = rateCompany(company({ cash: 400, trading_fin_assets: 0, current_liability: 500, interest_bearing_debt: 800 }));
  assert.strictEqual(currentPassed.checks.liquidity, true);
  assert.strictEqual(interestPassed.checks.liquidity, true);
  assert.strictEqual(neitherPassed.checks.liquidity, false);
  assert.strictEqual(currentPassed.metrics.liquidity, 1.2);
  assert.strictEqual(interestPassed.metrics.liquidity, 1.2);
});

console.log('B. 合并、未评级、过滤与排序');
check('只处理 has_cb=1 公司，并按价格升序、空值最后', () => {
  const result = evaluateBondSafety(
    [company(), company({ company: '无转债公司', has_cb: 0 })],
    [
      { bond_code: '2', bond_name: 'B', stock_name: '未知公司', bond_price: null },
      { bond_code: '1', bond_name: 'A', stock_name: '示例公司', bond_price: '=101.5' },
      { bond_code: '说明', bond_name: '', stock_name: '', bond_price: 1 },
      { bond_code: '数据来源于某网站', bond_name: '', stock_name: '', bond_price: 1 },
    ]
  );
  assert.deepStrictEqual(result.data.map(row => row.bond_code), ['说明', '1', '2']);
  assert.strictEqual(result.data[1].safety, '安全');
  assert.strictEqual(result.data[1].indicator_interest, 8);
  assert(Math.abs(result.data[1].indicator_liquidity - (700 / 600)) < 1e-9);
  assert.strictEqual(result.data[1].indicator_leverage, 1);
  assert.strictEqual(result.data[2].safety, '未评级');
  assert.strictEqual(result.diagnostics.unmatched_stock_count, 1);
});
check('同名公司评级冲突时拒绝刷新', () => {
  assert.throws(() => evaluateBondSafety([
    company(), company({ ebit: 0, cash: 0, trading_fin_assets: 0, total_liability: 5000 })
  ], []), /冲突的重复名称/);
});
check('同名正股按身份键分别关联评级', () => {
  const result = evaluateBondSafety([
    company({ identity_key: '600000.SH', company: '同名公司' }),
    company({ identity_key: '000001.SZ', company: '同名公司', ebit: 0, cash: 0, trading_fin_assets: 0, total_liability: 5000 }),
  ], [
    { bond_code: 'B1', stock_name: '同名公司', identity_key: '600000.SH', bond_price: 101 },
    { bond_code: 'B2', stock_name: '同名公司', identity_key: '000001.SZ', bond_price: 102 },
  ]);
  const ratings = Object.fromEntries(result.data.map(row => [row.bond_code, row.safety]));
  assert.strictEqual(ratings.B1, '安全');
  assert.strictEqual(ratings.B2, '高风险');
  assert.strictEqual(result.diagnostics.duplicate_companies.length, 0);
});
check('安全性刷新拒绝无正股身份的外部数据', () => {
  assert.throws(() => assertStableIdentity({
    companyRows: [{ company: '仅名称公司', has_cb: 1 }],
    bondRows: [{ bond_code: 'B1', stock_name: '仅名称公司' }],
  }), /IDENTITY_REQUIRED|拒绝按名称匹配/);
  assert.doesNotThrow(() => assertStableIdentity({
    companyRows: [{ identity_key: '600000.SH', company: '同名公司', has_cb: 1 }],
    bondRows: [{ bond_code: 'B1', identity_key: '600000.SH', stock_name: '同名公司' }],
  }));
});

console.log('C. API 适配与调度边界');
check('支持聚合接口常见 data 包装', () => {
  assert.deepStrictEqual(pickArray({ data: { companies: [{ id: 1 }] } }, ['companies'], '公司财务'), [{ id: 1 }]);
});
check('鉴权头默认使用 Bearer，亦可配置裸 Token', () => {
  assert.strictEqual(authHeaders({ BOND_SAFETY_API_TOKEN: 'x' }).Authorization, 'Bearer x');
  assert.strictEqual(authHeaders({ BOND_SAFETY_API_TOKEN: 'x', BOND_SAFETY_API_AUTH_HEADER: 'X-Key', BOND_SAFETY_API_AUTH_SCHEME: '' })['X-Key'], 'x');
});
check('单接口或双接口配置均可识别', () => {
  assert.strictEqual(isConfigured({ BOND_SAFETY_API_URL: 'https://example.test' }), true);
  assert.strictEqual(isConfigured({ BOND_SAFETY_COMPANY_API_URL: 'a', BOND_SAFETY_QUOTE_API_URL: 'b' }), true);
  assert.strictEqual(isConfigured({ BOND_SAFETY_COMPANY_API_URL: 'a' }), false);
});
check('上海时间下一次 06:30 计算正确', () => {
  assert.strictEqual(nextShanghaiDelay(6, 30, new Date('2026-07-17T22:29:00.000Z')), 60 * 1000);
  assert.strictEqual(nextShanghaiDelay(6, 30, new Date('2026-07-17T22:31:00.000Z')), (23 * 60 + 59) * 60 * 1000);
});
check('Tushare 空值不会被误转成 0', () => {
  assert.strictEqual(finite(null), null);
  assert.strictEqual(finite(''), null);
  assert.strictEqual(finite('12.3'), 12.3);
});
check('已到期或已停止转股的转债被过滤', () => {
  const base = { ts_code: '127033.SZ', stk_code: '002822.SZ', list_date: '20210524' };
  const listed = new Set(['002822.SZ']);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { conv_stop_date: '20250919' }), '20260717', listed), false);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { maturity_date: '20240814' }), '20260717', listed), false);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { maturity_date: '20270416', conv_stop_date: null }), '20260717', listed), true);
});
check('Tushare YYYYMMDD 生命周期日期按目标日正确过滤', () => {
  const base = { ts_code: '127033.SZ', stk_code: '002822.SZ', list_date: '20210524' };
  const listed = new Set(['002822.SZ']);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { delist_date: '20260105' }), '2026-08-26', listed), false);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { maturity_date: '20260105' }), '2026-08-26', listed), false);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { conv_end_date: '20260105' }), '2026-08-26', listed), false);
  assert.strictEqual(isActiveBond(Object.assign({}, base, { conv_stop_date: '20260105' }), '2026-08-26', listed), false);
});
check('PB缺失时可按总市值和归母净资产补算正负市净率', () => {
  assert.strictEqual(derivePb(10000, 50000000), 2);
  assert.strictEqual(derivePb(10000, -50000000), -2);
  assert.strictEqual(derivePbFromMarketCap(100000000, 50000000), 2);
  assert.strictEqual(derivePbFromMarketCap(100000000, -50000000), -2);
  assert.strictEqual(derivePbFromMarketCap(100000000, 0), null);
  assert.strictEqual(derivePb(null, -50000000), null);
});
check('数据库估值空值按同日估值和可复算字段正确处理', () => {
  assert.deepStrictEqual(normalizeDatabaseValuation({
    valuation_trade_date: '2026-08-18', total_market_cap: '100000000', pb: null,
    pe_ttm: null, pe_static: null, dividend_yield_ttm: null,
    balance_payload: { total_hldr_eqy_exc_min_int: '50000000' },
  }), { pe_ttm: '亏损', pb: 2, dividend_yield: 0 });
  assert.deepStrictEqual(normalizeDatabaseValuation({
    total_market_cap: null, pe_ttm: null, pe_static: null, dividend_yield_ttm: null,
  }), { pe_ttm: null, pb: null, dividend_yield: null });
  assert.deepStrictEqual(normalizeDatabaseValuation({
    valuation_trade_date: '2026-08-18', total_market_cap: 100, pb: 1.2,
    pe_ttm: null, pe_static: 8, dividend_yield_ttm: 0.025,
  }), { pe_ttm: 8, pb: 1.2, dividend_yield: 2.5 });
});

check('证券名称优先使用腾讯行情正确解码结果', () => {
  assert.strictEqual(preferredSecurityName({ name: '珂玛科技' }, '��玛��技'), '珂玛科技');
  assert.strictEqual(preferredSecurityName(null, '珂玛转债'), '珂玛转债');
});

check('财务刷新每批最多45次请求并跨分钟续跑', () => {
  assert.strictEqual(FINANCIAL_REFRESH_BATCH_SIZE, 15);
  assert.strictEqual(FINANCIAL_REFRESH_BATCH_SIZE * 3, 45);
  assert.strictEqual(nextFinancialBatchDelay(60001), 60999);
  assert.strictEqual(nextFinancialBatchDelay(119999), 1001);
  const source = require('fs').readFileSync(require('path').resolve(__dirname, '..', 'services', 'bondSafetyTushare.js'), 'utf8');
  assert.strictEqual((source.match(/if \(remaining > 0\) await waitForNextFinancialBatch\(remaining\)/g) || []).length, 2);
  assert.ok(/Math\.min\(3, Number\(process\.env\.BOND_SAFETY_TUSHARE_CONCURRENCY\)/.test(source));
});
check('人工安全评分与任务契约一致，只读已入库标准层', () => {
  const refreshJob = fs.readFileSync(path.resolve(__dirname, '..', 'jobs', 'bondSafetyRefresh.js'), 'utf8');
  const runner = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'jobRunners.js'), 'utf8');
  const service = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'bondSafetyService.js'), 'utf8');
  const tushareSource = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'bondSafetyTushare.js'), 'utf8');
  const route = fs.readFileSync(path.resolve(__dirname, '..', 'routes', 'bondSafety.js'), 'utf8');
  assert.ok(refreshJob.includes('const readOnly = options.readOnly !== false'));
  assert.ok(runner.includes('targetTradeDate, readOnly: true'));
  assert.ok(service.includes('options.readOnly !== false'));
  assert.ok(tushareSource.includes("interest_coverage: pick(indicator, 'ebit_to_interest', null)"));
  assert.ok(/\{ isConfigured \} = require\('\.\.\/services\/bondSafetyFetcher'\)/.test(route));
});
check('安全性完整列表缓存版本覆盖强赎状态，静态响应只保留单一缓存头', () => {
  const route = fs.readFileSync(path.resolve(__dirname, '..', 'routes', 'bondSafety.js'), 'utf8');
  // 强赎状态水位的 SQL 已按批次3 迁入仓储，断言须指向真实实现位置（路由保留版本拼装）。
  const repository = fs.readFileSync(path.resolve(__dirname, '..', 'repositories', 'bondSafetyRepository.js'), 'utf8');
  assert.ok(route.includes('callStateVersion'), '完整安全性列表未纳入强赎状态版本');
  assert.ok(repository.includes('analytics.convertible_bond_trigger_daily'), '未读取强赎计算更新时间');
  assert.ok(repository.includes('event.convertible_bond_call_events'), '未读取强赎公告更新时间');
  ['nginx-portfolio.conf', 'nginx-portfolio-http.conf'].forEach(file => {
    const nginx = fs.readFileSync(path.resolve(__dirname, '..', '..', 'deploy', file), 'utf8');
    assert.strictEqual((nginx.match(/proxy_hide_header Cache-Control/g) || []).length, 3,
      file + ' 的三个静态 location（/dist/、js/css、图片字体）都必须隐藏 Node 上游 Cache-Control');
    const apiLocationIndex = nginx.indexOf('location ^~ /api/');
    const dynamicLocationIndex = nginx.indexOf('location / {');
    const staticLocationIndex = nginx.indexOf('location ~* [.](js|css)$');
    assert.strictEqual((nginx.match(/limit_conn portfolio_conn 30;/g) || []).length, 2,
      file + ' 的 API 与页面动态 location 都必须保留连接限制');
    assert.ok(apiLocationIndex >= 0 && dynamicLocationIndex > staticLocationIndex,
      file + ' 的动态 location 顺序不符合预期');
    assert.ok(nginx.slice(apiLocationIndex, staticLocationIndex).includes('limit_conn portfolio_conn 30;'),
      file + ' 的 API location 缺少连接限制');
    assert.ok(nginx.slice(dynamicLocationIndex).includes('limit_conn portfolio_conn 30;'),
      file + ' 的页面动态 location 缺少连接限制');
  });
});

check('安全性快照源覆盖待上市新债，上市前即可按正股财务评级', () => {
  const service = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'bondSafetyTushare.js'), 'utf8');
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'repositories', 'bondSafetyTushareRepository.js'), 'utf8');
  assert.ok(service.includes('bondSafetyTushareRepository.loadBondSafetyFacts'), '安全性服务必须使用仓储查询');
  assert.ok(source.includes('UNION ALL'), '快照源查询缺少待上市新债分支');
  assert.ok(source.includes('i.list_date IS NULL OR i.list_date>=COALESCE($1::date,CURRENT_DATE)'),
    '待上市分支必须以上市日界定目标范围');
  assert.ok(source.includes("NOT IN ('cancelled','canceled')"), '待上市分支必须排除终止发行');
  assert.ok(/p\.stock_instrument_id IS NOT NULL/.test(source),
    '待上市分支必须排除未关联正股的债（无身份ID会触发身份断言）');
});
check('安全性页面读取仍按在市口径过滤，待上市债不进列表', () => {
  const service = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'bondSafetyService.js'), 'utf8');
  const repo = fs.readFileSync(path.resolve(__dirname, '..', 'repositories', 'bondSafetyServiceRepository.js'), 'utf8');
  assert.ok(service.includes('listActiveBondCodes') && repo.includes("status = 'listed'"), '页面过滤必须保持在市转债口径');
});
check('财务增量同步目标范围含待上市新债正股', () => {
  const service = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'companyFinancialIncrementalSync.js'), 'utf8');
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'repositories', 'companyFinancialRepository.js'), 'utf8');
  assert.ok(service.includes('financialRepository.listBondUnderlyingRows'), '财务同步必须实际调用目标仓储');
  assert.ok(source.includes('UNION'), '财务同步目标集合缺少待上市新债正股分支');
  assert.ok(/i\.list_date IS NULL OR i\.list_date>=CURRENT_DATE/.test(source),
    '待上市正股分支必须以上市日界定范围');
});
check('安全性门禁按存量口径考核，覆盖范围扩大不误拦', () => {
  const { publicationQualityGate } = require('../services/bondSafetyService');
  const diag = { expected_bond_count: 15, eligible_companies: 10, financial_complete_companies: 10 };
  const prevRows = Array.from({ length: 10 }, (_, i) => ({ bond_code: `1${i}`, safety: '低风险' }));
  const keepRows = Array.from({ length: 10 }, (_, i) => ({ bond_code: `1${i}`, safety: '低风险' }));
  const addedRows = Array.from({ length: 5 }, (_, i) => ({ bond_code: `9${i}`, safety: '未评级' }));
  const expand = publicationQualityGate({ data: [...keepRows, ...addedRows], diagnostics: diag }, { data: prevRows });
  assert.strictEqual(expand.ok, true, '范围扩大导致的新增未评级不应拦截：' + expand.failures.join('；'));
  const dropped = keepRows.map((row, i) => (i < 4 ? { bond_code: row.bond_code, safety: '未评级' } : row));
  const degrade = publicationQualityGate({ data: dropped, diagnostics: diag }, { data: prevRows });
  assert.strictEqual(degrade.ok, false, '存量评级丢失必须仍然拦截');
});

check('安全性前端格式化与过期文案', () => {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const context = {
    console,
    document: { getElementById: () => null, querySelector: () => null },
    escapeHtml: value => String(value),
    fetch: async () => ({ ok: true, json: async () => ({ data: [] }) }),
    api: value => value,
    myProfile: null,
    isFinite,
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../public/js/bond-safety.js'), 'utf8'), context);
  assert.strictEqual(context.bondSafetyCell({ bond_price: 71.372 }, 'bond_price'), '71.37');
  assert.strictEqual(context.bondSafetyCell({ convert_value: 88 }, 'convert_value'), '88.00');
  assert.strictEqual(context.bondSafetyCell({ dividend_yield: 0 }, 'dividend_yield'), '0.00%');
  assert.strictEqual(context.bondSafetyCell({ convert_premium: 20.126 }, 'convert_premium'), '20.13%');
  assert.match(context.bondSafetyCell({ change_pct: 1.2 }, 'change_pct'), /bond-change-up.*\+1\.20%/);
  assert.match(context.bondSafetyCell({ change_pct: -0.5 }, 'change_pct'), /bond-change-down.*-0\.50%/);
  assert.strictEqual(context.bondSafetyCell({ pe_ttm: '亏损' }, 'pe_ttm'), '亏损');
  assert.strictEqual(context.bondSafetyUpdatedText({ data_as_of: '2026-08-28', updated_at: null }), '数据日期：2026-08-28');
  assert.match(context.bondSafetyUpdatedText({ data_as_of: '2026-08-28', is_stale: true, stale_reason: '估值日落后于最新交易日' }), /数据日期：2026-08-28.*数据过期：估值日落后于最新交易日/);
});

(async () => {
  const ExcelJS = require('exceljs');
  const { filterAndSortRows, buildBondSafetyWorkbook } = require('../services/bondSafetyExport');
  const source = [
    { bond_code:'2', bond_name:'乙债', stock_name:'乙股', pe_ttm:'亏损', pb:2, dividend_yield:0, bond_price:110.126, change_pct:-0.5, double_low:130.1, convert_premium:20, convert_price:10, convert_value:90, indicator_interest:4.5, indicator_liquidity:0.8, indicator_leverage:2, safety:'高风险' },
    { bond_code:'1', bond_name:'甲债', stock_name:'甲股', pe_ttm:12.3, pb:1.2, dividend_yield:1.5, bond_price:100.126, change_pct:1.2, double_low:115.2, convert_premium:15, convert_price:8, convert_value:95, indicator_interest:8.125, indicator_liquidity:1.25, indicator_leverage:1.1, safety:'安全' },
  ];
  const filtered = filterAndSortRows(source, { search:'甲', rating:'安全', sort:'bond_price', dir:'desc' });
  assert.strictEqual(filtered.length, 1);
  const workbook = await buildBondSafetyWorkbook(filtered);
  const buffer = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buffer);
  const sheet = loaded.getWorksheet('可转债安全性');
  assert.strictEqual(sheet.rowCount, 2);
  assert.strictEqual(sheet.getCell('A2').value, '1');
  assert.strictEqual(sheet.getCell('F2').value, 0.015);
  assert.strictEqual(sheet.getCell('F2').numFmt, '0.00%');
  assert.strictEqual(sheet.getCell('G2').numFmt, '0.00');
  assert.strictEqual(sheet.getCell('H2').font.color.argb, 'FFD93025');
  assert.strictEqual(sheet.getCell('M2').value, 8.125);
  assert.strictEqual(sheet.getCell('M2').numFmt, '0.00');
  assert.strictEqual(sheet.getCell('P2').fill.fgColor.argb, 'FF00B050');

  const pass = results.filter(r => r[0] === 'PASS').length;
  const fail = results.filter(r => r[0] === 'FAIL').length;
  console.log(`\n===== bond-safety 回归汇总 =====\nPASS=${pass}  FAIL=${fail}`);
  if (fail) { console.log('HAS_ISSUES'); process.exit(1); }
  console.log('ALL PASS');
})().catch(error => { console.error(error); process.exit(1); });

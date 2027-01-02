// @test-tier: pure
'use strict';

const assert = require('assert');
const path = require('path');
const {
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

async function test328BondRedemption() {
  const env = bootFrontendEnv({
    html: [
      '<!DOCTYPE html><html lang="zh-CN"><head></head><body>',
      '<div id="sub-bond-redemption">',
      '  <input id="bond-redemption-search" type="text" value="" />',
      '  <select id="bond-redemption-status">',
      '    <option value="">全部</option>',
      '    <option value="announced">已公告强赎</option>',
      '    <option value="tracking">跟踪中</option>',
      '  </select>',
      '  <span id="bond-redemption-visible"></span>',
      '  <div id="bond-redemption-table"></div>',
      '</div>',
      '</body></html>',
    ].join(''),
    styles: ['shared/style.css', 'css/bond-redemption.css'],
    scripts: ['shared/bond-marks.js', 'js/bond-redemption.js'],
    globals: {
      escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      )),
      bondRedemptionState: { rows: [], filtered: [] },
    },
  });
  try {
    const { window: win, document: doc } = env;
    const rows = [
      {
        business_status: 'announced',
        official_status: 'exercise',
        security_code: '113001',
        ts_code: '113001.SH',
        bond_name: '待披露转债',
        stock_code: '600001.SH',
        stock_name: '正股甲',
        last_trade_date: null,
        last_conversion_date: null,
        maturity_date: '2028-05-01',
      },
      {
        business_status: 'announced',
        official_status: 'exercise',
        security_code: '113002',
        ts_code: '113002.SH',
        bond_name: '已披露转债',
        stock_code: '600002.SH',
        stock_name: '正股乙',
        last_trade_date: '2026-12-20',
        last_conversion_date: '2026-12-25',
        maturity_date: '2028-06-01',
      },
      {
        business_status: 'tracking',
        official_status: null,
        security_code: '113003',
        ts_code: '113003.SH',
        bond_name: '跟踪转债',
        stock_code: '600003.SH',
        stock_name: '正股丙',
        last_trade_date: null,
        last_conversion_date: null,
        maturity_date: '2029-01-01',
      },
    ];
    win.bondRedemptionState.rows = rows;
    win.bondRedemptionState.filtered = rows.slice();
    win.bondRedemptionRender();

    const html = doc.getElementById('bond-redemption-table').innerHTML;
    assert.ok(html.includes('已决定强赎'), '已决定强赎但未披露日期的行应显示“已决定强赎”');
    assert.ok(html.includes('待实施公告披露'), '未披露停牌/转股日期应显示“待实施公告披露”');
    assert.ok(html.includes('已公告强赎'), '已披露日期的行仍应显示“已公告强赎”');
    assert.ok(html.includes('2026年12月20日'), '已披露停止交易日应保持格式化日期');
    assert.ok(html.includes('2026年12月25日'), '已披露停止转股日应保持格式化日期');
    assert.ok(html.includes('已决定强赎（待实施公告披露）'), '名称旁红叹号 tooltip 应包含“已决定强赎（待实施公告披露）”');

    // 旧调用方不传 official_status / 日期时必须保持向后兼容
    const legacyMark = win.bondLifecycleMark({ call_status: 'announced', maturity_date: '2028-05-01' });
    assert.ok(legacyMark.includes('title="已公告强赎"'), '旧调用方应保持“已公告强赎”提示');

    // 筛选 announced 时必须保留两条（business_status 未变）
    const statusSel = doc.getElementById('bond-redemption-status');
    statusSel.onchange = win.bondRedemptionApplyFilters;
    userEvents.selectOption(win, statusSel, 'announced');
    assert.strictEqual(win.bondRedemptionState.filtered.length, 2, '筛选 announced 仍应命中未披露日期与已披露日期两条记录');
    assert.strictEqual(doc.getElementById('bond-redemption-visible').textContent, '2 / 3 条');

    assertSettledUI(env, { rootSelector: '#sub-bond-redemption' });
  } finally {
    env.close();
  }
}

async function test330ActualController() {
  const officialPath = require.resolve('../services/lixingerOfficial');
  const adapterPath = require.resolve('../dataAccess/adapters/lixingerDatasetAdapter');
  const identityPath = require.resolve('../services/securityIdentity');
  const projPath = require.resolve('../repositories/stockProjectionRepository');

  const origOfficial = require.cache[officialPath];
  const origIdentity = require.cache[identityPath];
  const origAdapter = require.cache[adapterPath];
  const origProj = require.cache[projPath];

  const calls = [];
  require.cache[officialPath] = {
    id: officialPath,
    filename: officialPath,
    loaded: true,
    exports: {
      callEndpoint: async (endpoint, params, options) => {
        calls.push({ endpoint, params, options });
        return {
          rawRecordId: 9001,
          rows: (params.stockCodes || []).map((bare) => ({
            stockCode: bare,
            companyName: `公司${bare}`,
            province: '贵州',
            city: '遵义',
            actualControllerName: bare === '600519' ? '贵州省人民政府国有资产监督管理委员会' : (bare === '000002' ? '无实际控制人' : ''),
            actualControllerTypes: bare === '600519' ? ['state_owned'] : (bare === '000002' ? ['no_actual_controller'] : []),
          })),
        };
      },
    },
  };
  delete require.cache[adapterPath];

  try {
    const adapter = require('../dataAccess/adapters/lixingerDatasetAdapter');

    // 纯映射断言
    const soe = adapter.mapCnActualController({
      stockCode: '600519',
      companyName: '贵州茅台',
      actualControllerName: '贵州省国资委',
      actualControllerTypes: ['state_owned'],
      province: '贵州',
      city: '遵义',
    }, { canonicalCode: '600519.SH', rawRecordId: 123 });
    assert.strictEqual(soe.source_code, 'lixinger_official');
    assert.strictEqual(soe.type, '国资');
    assert.strictEqual(soe.hold_ratio, null);
    assert.deepStrictEqual(soe.controller_types, ['state_owned']);
    assert.strictEqual(soe.raw_record_id, 123);

    const person = adapter.mapCnActualController({
      actualControllerName: '张三',
      actualControllerTypes: ['individual'],
    }, { canonicalCode: '000001.SZ' });
    assert.strictEqual(person.type, '自然人');

    const empty = adapter.mapCnActualController({ actualControllerName: '   ' });
    assert.strictEqual(empty, null);

    // 批量分块断言（105 只应分成 100 + 5 两批）
    const manyCodes = [];
    for (let i = 0; i < 105; i++) {
      manyCodes.push(`${String(600000 + i).padStart(6, '0')}.SH`);
    }
    manyCodes[0] = '600519.SH';
    manyCodes[1] = '000002.SZ';
    manyCodes.push('600519.SH'); // 去重
    manyCodes.push('00700.HK'); // 非 A 股忽略

    const fetched = await adapter.resolveCnActualControllers({ codes: manyCodes });
    assert.strictEqual(calls.length, 2, '105 个唯一 A 股代码必须按 100 条分两批调用');
    assert.strictEqual(calls[0].endpoint, 'cn/company/profile');
    assert.strictEqual(calls[0].options.dataset, 'stock_actual_controller');
    assert.strictEqual(calls[0].params.stockCodes.length, 100);
    assert.strictEqual(calls[1].params.stockCodes.length, 5);
    // 反馈 F-05：画像存在但无控制人字段的代码也要产出「尚未披露」记录，不能整条丢弃，
    // 也不能和「接口没返回记录」（空响应）混为一谈。
    assert.strictEqual(fetched.length, 105, '每个查询代码都必须有一行结果：有控制人、明确无实际控制人或明确尚未披露');
    const moutaiRow = fetched.find(row => row.code === '600519.SH');
    assert.strictEqual(moutaiRow.name, '贵州省人民政府国有资产监督管理委员会');
    assert.strictEqual(moutaiRow.source_code, 'lixinger_official');
    assert.strictEqual(moutaiRow.type, '国资');
    const wankeRow = fetched.find(row => row.code === '000002.SZ');
    assert.strictEqual(wankeRow.type, '无实际控制人');
    const undisclosedRows = fetched.filter(row => row.status === 'not_disclosed');
    assert.strictEqual(undisclosedRows.length, 103, '无控制人字段的画像必须标为尚未披露并保留');
    assert.ok(undisclosedRows.every(row => row.name === ''), '尚未披露记录不得编造实际控制人名称');

    // 验证 stockProjectionRepository.ensureMaster 使用 sources.lixinger_official 且正确处理 null valid_from
    const sqlLog = [];
    let existingNullRow = false;
    const fakeClient = {
      query: async (sql, params) => {
        sqlLog.push({ sql: String(sql), params });
        if (String(sql).includes('UPDATE core.company_controllers') && String(sql).includes('valid_from IS NULL')) {
          return { rowCount: existingNullRow ? 1 : 0, rows: [] };
        }
        return { rowCount: 1, rows: [] };
      },
    };
    require.cache[identityPath] = {
      id: identityPath,
      filename: identityPath,
      loaded: true,
      exports: {
        ensureInstrumentIdentity: async () => ({ companyId: 77, instrumentId: 88 }),
      },
    };
    delete require.cache[projPath];
    const proj = require('../repositories/stockProjectionRepository');
    const sources = { eastmoney: 2, lixinger_official: 9 };

    // Case 1: 有 list_date → ON CONFLICT 写 sources.lixinger_official (9)，不得硬编码 eastmoney (2)
    await proj.ensureMaster(fakeClient, '600519.SH', sources, {
      name: '贵州茅台',
      list_date: '20010827',
      actual_controller: soe,
    });
    const insertWithDate = sqlLog.find((item) => item.sql.includes('INSERT INTO core.company_controllers'));
    assert.ok(insertWithDate, '应执行 company_controllers 插入');
    assert.strictEqual(insertWithDate.params[4], 9, 'source_id 必须取 sources.lixinger_official (9)，不得硬编码 eastmoney (2)');
    assert.ok(insertWithDate.sql.includes('source_id=EXCLUDED.source_id'), '冲突更新应同步更新 source_id');

    // Case 2: 无 list_date (valid_from 为 NULL) → 首次不存在时 INSERT，二次存在时只 UPDATE 不重复 INSERT
    sqlLog.length = 0;
    existingNullRow = false;
    await proj.ensureMaster(fakeClient, '600519.SH', sources, {
      name: '贵州茅台',
      list_date: null,
      actual_controller: soe,
    });
    assert.strictEqual(sqlLog.filter((item) => item.sql.includes('INSERT INTO core.company_controllers')).length, 1);
    assert.strictEqual(sqlLog.find((item) => item.sql.includes('INSERT INTO core.company_controllers')).params[4], 9);

    sqlLog.length = 0;
    existingNullRow = true;
    await proj.ensureMaster(fakeClient, '600519.SH', sources, {
      name: '贵州茅台',
      list_date: null,
      actual_controller: soe,
    });
    assert.strictEqual(sqlLog.filter((item) => item.sql.includes('INSERT INTO core.company_controllers')).length, 0,
      'valid_from 为空且记录已存在时不得重复 INSERT');
  } finally {
    if (origOfficial) require.cache[officialPath] = origOfficial; else delete require.cache[officialPath];
    if (origIdentity) require.cache[identityPath] = origIdentity; else delete require.cache[identityPath];
    if (origAdapter) require.cache[adapterPath] = origAdapter; else delete require.cache[adapterPath];
    if (origProj) require.cache[projPath] = origProj; else delete require.cache[projPath];
  }
}

async function test329ExtremaLabels() {
  const env = bootFrontendEnv({
    html: '<!DOCTYPE html><html lang="zh-CN"><head></head><body><div id="stock-analysis-percentiles" data-mode="pe"></div></body></html>',
    scripts: ['shared/chart-theme.js', 'shared/chart-annotations.js', 'shared/chart-interaction.js', 'js/stock-analysis-valuation-chart.js'],
    globals: {
      escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      )),
      stockAnalysisPercent: (v) => (v == null ? '--' : (v * 100).toFixed(1) + '%'),
      DateRangeControl: { render: () => '', bind: () => {} },
      CoreDate: { subtractYears: () => '2020-01-01' },
    },
  });
  try {
    const { window: win, document: doc } = env;
    const CI = win.ChartInteraction;
    const bounds = { left: 60, right: 600, top: 20, bottom: 260 };

    // 1. 空 / 全空输入
    assert.strictEqual(CI.findExtrema([]), null);
    assert.strictEqual(CI.findExtrema([{ x: 10, y: 20, value: null }, { x: 20, y: 30, value: '' }]), null);

    // 2. 含空洞的正常序列
    const ext = CI.findExtrema([
      { x: 60, y: 120, value: 10 },
      { x: 200, y: 50, value: null },
      { x: 300, y: 40, value: 25.5 },
      { x: 600, y: 240, value: 3.2 },
    ]);
    assert.strictEqual(ext.max.value, 25.5);
    assert.strictEqual(ext.min.value, 3.2);
    assert.strictEqual(ext.same, false);
    const svgOut = CI.renderSvgExtremaLabels(ext, bounds, { digits: 1, suffix: '倍' });
    assert.ok(svgOut.includes('data-extremum="max"'), '应渲染高点标签');
    assert.ok(svgOut.includes('data-extremum="min"'), '应渲染低点标签');
    assert.ok(svgOut.includes('25.5倍') && svgOut.includes('3.2倍'));
    assert.ok(svgOut.includes('text-anchor="end"'), '右边缘低点应使用 text-anchor="end" 防裁剪');

    // 3. 左边缘高点使用 start 锚点
    const leftExt = CI.findExtrema([
      { x: 60, y: 30, value: 99 },
      { x: 300, y: 180, value: 10 },
    ]);
    const leftSvg = CI.renderSvgExtremaLabels(leftExt, bounds);
    assert.ok(leftSvg.includes('text-anchor="start"'), '左边缘高点应使用 text-anchor="start"');

    // 4. 常量序列仅输出一个合并标签
    const flatExt = CI.findExtrema([
      { x: 60, y: 100, value: 15 },
      { x: 300, y: 100, value: 15 },
      { x: 600, y: 100, value: 15 },
    ]);
    assert.strictEqual(flatExt.same, true);
    const flatSvg = CI.renderSvgExtremaLabels(flatExt, bounds);
    assert.ok(flatSvg.includes('data-extremum="same"'));
    assert.ok(!flatSvg.includes('data-extremum="max"'));

    // 5. 高低点碰撞避让（同一 x、极近 y）
    const collideExt = CI.findExtrema([
      { x: 300, y: 100, value: 10.1 },
      { x: 300, y: 102, value: 9.9 },
    ]);
    const collideSvg = CI.renderSvgExtremaLabels(collideExt, { left: 60, right: 600, top: 80, bottom: 130 });
    const yMatches = [...collideSvg.matchAll(/data-extremum="(?:max|min)"[^>]*y="([^"]+)"/g)].map((m) => Number(m[1]));
    assert.strictEqual(yMatches.length, 2);
    assert.ok(Math.abs(yMatches[0] - yMatches[1]) >= 12, '相邻高低点标签必须错开避免重叠');

    // 6. 实际挂载 stock-analysis-valuation-chart.js 渲染验证
    win.stockAnalysisRenderValuationChart({
      current: { pe: 15.2 },
      history: [
        { date: '2024-01-02', pe: 12.0, pb: 1.5, price: 20 },
        { date: '2024-06-03', pe: 22.8, pb: 2.3, price: 32 },
        { date: '2025-01-02', pe: 9.4, pb: 1.1, price: 15 },
      ],
    });
    const chartSvg = doc.querySelector('#stock-analysis-percentiles svg');
    assert.ok(chartSvg, '估值分位图应渲染 SVG');
    const maxNode = chartSvg.querySelector('text[data-extremum="max"]');
    const minNode = chartSvg.querySelector('text[data-extremum="min"]');
    assert.ok(maxNode && maxNode.textContent.includes('22.80'), '估值分位图应标注高点 22.80');
    assert.ok(minNode && minNode.textContent.includes('9.40'), '估值分位图应标注低点 9.40');

    // 7. Chart.js 插件验证（记录 Canvas 2D 绘制调用）
    const drawn = [];
    const fakeCtx = {
      save() {}, restore() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
      strokeText(t, x, y) { drawn.push({ kind: 'stroke', t, x, y }); },
      fillText(t, x, y) { drawn.push({ kind: 'fill', t, x, y }); },
    };
    const fakeChart = {
      ctx: fakeCtx,
      config: { type: 'line' },
      chartArea: { left: 40, right: 500, top: 20, bottom: 220 },
      data: { datasets: [{ data: [100, 150, 80, 120] }] },
      getDatasetMeta: () => ({
        hidden: false,
        data: [
          { x: 40, y: 120 }, { x: 190, y: 40 }, { x: 340, y: 200 }, { x: 500, y: 90 },
        ],
      }),
    };
    CI.chartJsExtremaPlugin.afterDatasetsDraw(fakeChart, {}, { enabled: true, datasetIndex: 0, digits: 0 });
    assert.ok(drawn.some((d) => d.kind === 'fill' && d.t.includes('150')), 'Chart.js 插件应绘制高点 150');
    assert.ok(drawn.some((d) => d.kind === 'fill' && d.t.includes('80')), 'Chart.js 插件应绘制低点 80');

    drawn.length = 0;
    CI.chartJsExtremaPlugin.afterDatasetsDraw(fakeChart, {}, { enabled: false });
    assert.strictEqual(drawn.length, 0, '未启用插件时不得绘制');

    assertSettledUI(env, { rootSelector: '#stock-analysis-percentiles' });
  } finally {
    env.close();
  }
}

async function test331StockAnalysisInfoLayout() {
  const env = bootFrontendEnv({
    html: [
      '<!DOCTYPE html><html lang="zh-CN"><head></head><body>',
      '<div id="stock-analysis-content">',
      '  <div id="stock-analysis-summary"></div>',
      '  <div id="stock-analysis-valuation"></div>',
      '  <div id="stock-analysis-quality"></div>',
      '</div>',
      '</body></html>',
    ].join(''),
    styles: ['shared/style.css', 'css/stock-analysis.css'],
    scripts: ['js/utils.js', 'js/stock-analysis.js'],
    globals: {
      escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      )),
      stockAnalysisState: { data: null, selected: '600519.SH' },
      stockAnalysisRenderStability: () => {},
      stockAnalysisRenderPercentiles: () => {},
      stockAnalysisRenderGrowth: () => {},
      stockAnalysisRenderSafety: () => {},
      stockAnalysisRenderCashflow: () => {},
      stockAnalysisRenderEvents: () => {},
    },
  });
  try {
    const { window: win, document: doc } = env;
    win.stockAnalysisRender({
      ts_code: '600519.SH',
      name: '贵州茅台',
      market: 'CN',
      list_date: '20010827',
      industry: '白酒',
      industry_info: { system: '申万', level: '二级', name: '白酒' },
      actual_controller: { name: '贵州省国资委', type: '国资' },
      quote: { price: 1500, currency_name: '元' },
      valuation: {
        pe_ttm: 20.5, pe_static: 21.1, pe_forecast: 19.8, pe_three_year_avg: 25.4,
        pb: 7.2, pb_ex_goodwill: 7.2, dividend_yield: 0.0325, payout_ratio: 0.52,
        cumulative_payout_ratio: 0.48, cumulative_dividend: 30000000, cumulative_profit: 62500000,
        average_dividend_yield: 0.025, roe: 31.2, roa: 24.5,
        annualized_return_since_listing: 0.21, return_start_date: '20010827',
        market_cap: 180000000, a_share_market_cap: 180000000, circulating_market_cap: 180000000, free_float_market_cap: 90000000,
      },
      latest_report: { end_date: '20250930', ann_date: '20251028', type: '三季报' },
    });

    const lists = Array.from(doc.querySelectorAll('#stock-analysis-valuation .stock-analysis-info-list'));
    assert.ok(lists.length >= 6, '应渲染 6 个基本面信息分组');
    lists.forEach((dl) => {
      const items = dl.querySelectorAll('.stock-analysis-info-item').length;
      assert.strictEqual(dl.getAttribute('data-count'), String(items), 'data-count 必须与真实条目数一致');
    });

    // 验证计算样式：key-left / value-right 平衡对齐
    const sampleItem = doc.querySelector('.stock-analysis-info-item');
    assert.strictEqual(win.getComputedStyle(sampleItem).justifyContent, 'space-between');
    assert.strictEqual(win.getComputedStyle(sampleItem.querySelector('dd')).textAlign, 'right');

    // 验证港股 5 项公司资料与 2 项市值结构无报错且渲染正确
    win.stockAnalysisRender({
      ts_code: '00700.HK',
      name: '腾讯控股',
      market: 'HK',
      list_date: '20040616',
      display: { market: 'HK', currency: 'HKD', currency_label: '港元', report_currency: 'CNY', report_currency_label: '人民币' },
      quote: { price: 420, currency_name: '港元' },
      valuation: { market_cap: 380000000, circulating_market_cap: null },
      latest_report: { end_date: '20250930', type: '三季报' },
    });
    const hkLists = Array.from(doc.querySelectorAll('#stock-analysis-valuation .stock-analysis-info-list'));
    assert.strictEqual(hkLists[0].getAttribute('data-count'), '5', '港股公司资料含双币种应为 5 项');
    assert.strictEqual(hkLists[4].getAttribute('data-count'), '2', '港股市值结构应为 2 项');

    assertSettledUI(env, { rootSelector: '#stock-analysis-content' });
  } finally {
    env.close();
  }
}

(async () => {
  await test328BondRedemption();
  await test330ActualController();
  await test329ExtremaLabels();
  await test331StockAnalysisInfoLayout();
  console.log('PASS feat-0976-ui-and-data (4 groups)');
})();

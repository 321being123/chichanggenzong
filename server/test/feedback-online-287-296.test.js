// 线上反馈 #287 / #291 / #292 / #293 / #294 / #295 / #296 专项回归。
// 覆盖：后台品牌跳首页、系统健康中文路由与接口保护问答字段、计数千分位不跟随个人金额分组、
// 无效编号探针不再 500、下修类型两类归类、股票筛选补充四列。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { JSDOM } = require('jsdom');
const { bootFrontendEnv, withExpressBridge } = require('./helpers/regression-harness');

const ROOT = path.join(__dirname, '..', '..');

function findPython() {
  const candidates = [
    process.env.PYTHON, process.env.IPO_PYTHON_PATH,
    path.join(ROOT, 'ipo-report', 'venv', 'bin', 'python'), path.join(ROOT, 'ipo-report', 'venv', 'Scripts', 'python.exe'),
    path.join(ROOT, 'venv', 'bin', 'python'), path.join(ROOT, 'venv', 'Scripts', 'python.exe'),
    'python3', 'python',
  ].filter(Boolean);
  for (const bin of candidates) {
    try { execFileSync(bin, ['-c', 'import fitz'], { stdio: 'pipe' }); return bin; } catch (_) {}
  }
  throw new Error('未找到可用的 Python（需要 PyMuPDF）');
}

function extractFloorWithPython(text) {
  const py = findPython();
  const out = execFileSync(py, ['-c', `import json, sys; sys.path.insert(0, 'server/scripts'); import extractConvertibleBondPriceChange as m; print(json.dumps(m.extract_floor_price(sys.stdin.read())))`], {
    cwd: ROOT, input: text, encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('#296 后台左上角「存在小站·后台」是可点击链接，指向前台首页', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const dom = new JSDOM(html);
  const brand = dom.window.document.querySelector('.admin-brand');
  assert.ok(brand, '缺少品牌入口');
  assert.equal(brand.tagName, 'A', '品牌入口必须可点击跳转');
  assert.equal(brand.getAttribute('href'), '/', '必须指向前台首页');
  assert.ok(brand.textContent.includes('存在小站'), '保留品牌文案');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'style.css'), 'utf8')
  + '\n' + fs.readFileSync(path.join(ROOT, 'public', 'css', 'admin-shell.css'), 'utf8')
  + '\n' + fs.readFileSync(path.join(ROOT, 'public', 'css', 'position-compare.css'), 'utf8');
  assert.ok(/\.admin-brand\s*\{[^}]*text-decoration:\s*none/.test(css), '链接样式不能带默认下划线');
});

test('#293 系统健康路由描述只显示中文大白话，不再拼接 /api 原始路径', () => {
  const env = bootFrontendEnv({
    html: '<!DOCTYPE html><html><body></body></html>',
    scripts: ['shared/analytics-catalog.js', 'js/admin-analytics.js'],
  });
  try {
    const label = env.window.analyticsRouteLabel;
    const cases = [
      ['/api/feedback/:id', '反馈详情接口'],
      ['/api/feedback/:id/verify', '反馈完成确认接口'],
      ['/api/me', '当前登录用户信息接口'],
      ['/api/notifications/unread-count', '消息未读数接口'],
      ['/api/arbitrage/unread-count', '套利机会未读数接口'],
      ['/api/profile/display', '个人显示设置接口'],
      ['/api/research/entries', '私人研究记录接口'],
      ['/api/courses/my-homeworks', '我的课程作业接口'],
      ['/api/knowledge/link-targets', '投资笔记链接目标接口'],
      ['/api/knowledge/my-readonly-drafts', '我的只读草稿接口'],
      ['/api/knowledge/attachments/:id', '受控附件读取接口'],
      ['/api/feedback/attachments/:id', '反馈截图读取接口'],
      ['/api/stock-selection/runs/123/candidates', '选股批次候选列表接口'],
      ['/api/unknown/action', '业务接口'],
      ['/api/admin/unknown/action', '后台管理接口'],
    ];
    for (const [route, expected] of cases) {
      const text = label(route);
      assert.equal(text, expected, `${route} 应显示为「${expected}」，实际「${text}」`);
      assert.ok(!text.includes('/api'), `${route} 不得再暴露 /api 路径：${text}`);
    }
    assert.ok(!label('/api/feedback/:id').includes('（'), '说明文字后不应再拼原始路径括号');
  } finally {
    env.close();
  }
});

test('#294 接口保护表拆出来源与具体接口，并补齐触发时间/详情/影响范围', () => {
  const env = bootFrontendEnv({
    html: '<!DOCTYPE html><html><body></body></html>',
    scripts: ['shared/analytics-catalog.js', 'js/admin-analytics.js'],
  });
  try {
    const lixinger = env.window.analyticsCircuitSourceAndApi({ source: 'lixinger_official:cn.company.candlestick', api_name: '*' });
    assert.equal(lixinger[0], '理杏仁官方源');
    assert.equal(lixinger[1], 'A股公司K线（股价）');
    const tushareBackup = env.window.analyticsCircuitSourceAndApi({ source: 'tushare_backup', api_name: 'hk_daily' });
    assert.equal(tushareBackup[0], '外部备用行情源');
    assert.equal(tushareBackup[1], '港股日行情接口');
    const html = env.window.analyticsHealthHtml({
      range: '30d',
      coverage: { status: 'complete' },
      config: {}, events: {}, runtime: {}, dependency: {}, budgets: [],
      datasets: [], quality: [], jobs: [], alerts: [],
      circuits: [{
        source: 'lixinger_official:cn.company.candlestick',
        api_name: '*',
        opened_at: '2026-12-18T01:00:51.129Z',
        recover_at: '2026-12-18T01:04:51.129Z',
        error_code: 'RATE_LIMIT',
        detail: '理杏仁 cn/company/candlestick 请求失败（HTTP 429）',
      }],
    });
    assert.ok(html.includes('触发时间') && html.includes('触发详情') && html.includes('影响范围'), '接口保护表必须回答何时、为什么、影响什么');
    assert.ok(html.includes('理杏仁官方源') && html.includes('A股公司K线（股价）'), '来源与接口必须可识别');
    assert.ok(html.includes('2026-12-18 09:00'), '必须展示触发时间（北京时间）');
    assert.ok(html.includes('HTTP 429'), '必须展示原始触发详情');
    assert.ok(html.includes('该来源的全部接口曾暂停请求'), '必须说明影响范围');
  } finally {
    env.close();
  }
});

test('#295 系统健康计数跟随个人中心千分位/万分位设置（#295 打回修订）', () => {
  const env = bootFrontendEnv({
    html: '<!DOCTYPE html><html><body></body></html>',
    scripts: ['js/utils.js', 'shared/analytics-catalog.js', 'js/admin-analytics.js'],
  });
  try {
    env.window.setAmountGroupSize(4);
    assert.equal(env.window.analyticsNum(111527), '11,1527', '万分位设置下应按 4 位分组');
    assert.equal(env.window.analyticsNum(8101), '8101');
    assert.equal(env.window.analyticsNum(29), '29');
    const html4 = env.window.analyticsRuntimeHtml({
      range: '30d',
      coverage: { status: 'complete' },
      dependency: {},
      rows: [],
      errorRoutes: [{ layer: 'app', route_key: '/api/stock-selection/runs/:id/candidates', status_5xx: 2, first_at: '2026-11-28T09:10:00Z', last_at: '2026-11-28T10:00:00Z' }],
      summary: [{ layer: 'app', request_count: 111527, status_429: 8, status_5xx: 29, p50_ms: 50, p95_ms: 750, slow_requests: 4896 }],
    });
    assert.ok(html4.includes('11,1527'), '万分位设置下运行汇总请求数应为 11,1527');
    assert.ok(html4.includes('服务报错按接口汇总') && html4.includes('选股批次候选列表接口') && html4.includes('2026-11-28 17:10'), '健康页必须按接口列出报错次数与发生时间');
    env.window.setAmountGroupSize(3);
    assert.equal(env.window.analyticsNum(111527), '111,527', '切回千分位后应按 3 位分组');
    const html3 = env.window.analyticsRuntimeHtml({
      range: '30d', coverage: { status: 'complete' }, dependency: {}, rows: [],
      summary: [{ layer: 'app', request_count: 111527, status_429: 8, status_5xx: 29, p50_ms: 50, p95_ms: 750, slow_requests: 4896 }],
    });
    assert.ok(html3.includes('111,527') && !html3.includes('11,1527'), '千分位设置下不得再出现万分位分组');
  } finally {
    env.close();
  }
});

test('#295 反馈接口无效编号（attachments/、$id）返回 404，不再抛 500', async () => {
  const app = express();
  app.use('/api/feedback', require('../routes/feedback'));
  await withExpressBridge(app, async ({ baseUrl }) => {
    for (const target of ['/api/feedback/attachments/', '/api/feedback/attachments/$id']) {
      const res = await fetch(baseUrl + target);
      assert.equal(res.status, 404, `${target} 应返回 404`);
      const body = await res.json();
      assert.ok(body && body.error, '应带中文错误说明');
    }
  });
});

test('292 转股价变动类型只按底价/是否到底归为「下修到底」「下修不到底」两类', () => {
  const env = bootFrontendEnv({
    html: '<!DOCTYPE html><html><body></body></html>',
    scripts: ['shared/core-date.js', 'js/utils.js', 'js/bond-analysis.js'],
    globals: { securityAnalysisInitSearch: () => {}, BusinessTable: { attach() {} } },
  });
  try {
    const typeOf = env.window.bondAnalysisRevisionType;
    assert.ok(typeOf({ reason: '向下修正转股价格', price_before: 13.12, price_after: 8.68, revision_floor_price: 8.68 }).includes('下修到底'));
    assert.ok(typeOf({ reason: '向下修正转股价格', price_before: 8.68, price_after: 5.26, revision_floor_price: 5.2507 }).includes('下修到底'));
    assert.ok(typeOf({ reason: '向下修正转股价格', price_before: 62.98, price_after: 40.94, revision_floor_price: 20.59 }).includes('下修不到底'));
    assert.ok(typeOf({ reason: '向下修正转股价格', price_before: 13.12, price_after: 8.68, revision_floor_price: null, reached_floor: true }).includes('下修到底'));
    assert.ok(typeOf({ reason: '向下修正转股价格', price_before: 62.98, price_after: 40.94, revision_floor_price: null, reached_floor: false }).includes('下修不到底'));
    assert.ok(typeOf({ reason: '派发新股', price_before: 88.62, price_after: 63.2 }).includes('派发新股'), '非下修类型保持原样');
  } finally {
    env.close();
  }
});

test('#291 股票筛选候选表新增当前股价（港股按港元）、ROE、ROA、PB近十年百分位列', () => {
  const view = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stock-selection.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="ss-candidates"></div></body></html>', { pretendToBeVisual: true });
  const context = { window: dom.window, document: dom.window.document, fmtMoney: (n, ccy) => (ccy === 'HKD' ? 'HK$' : '¥') + Number(n).toFixed(2), escapeHtml: s => String(s) };
  vm.createContext(context);
  vm.runInContext(view, context);
  const item = {
    code: '00819.HK', instrumentId: 1, filterStatus: 'PASS', industry: { name: '工业' }, exclusionReasons: [],
    currentPb: 0.1624, historicalPbMin: 0.1, historicalPbMax: 1.0, pbPositiveExtremaRatio: 3.19,
    currentPe: 3.14, pbPeProduct: null, dividendYield: 0.125, equityCny: 1e10, pbRank: 1, peRank: 2, dividendRank: 3,
    totalScore: 0.9, selectionOrder: 1,
    currentPrice: 2.87, priceCurrency: 'HKD', roe: 8.48, roa: 3.01, pbPercentile: 12.3,
  };
  context.ssRenderCandidates({ candidates: [item], candidateTotal: 1, viewMode: 'realtime', strategyCode: 'investment_essentials_adapted_v2' });
  const root = dom.window.document.getElementById('ss-candidates');
  const headText = root.querySelector('thead').textContent;
  for (const label of ['当前股价', 'ROE', 'ROA', '当前PB近十年百分位']) {
    assert.ok(headText.includes(label), '表头缺少 ' + label);
  }
  const rowText = root.querySelector('tbody tr').textContent;
  assert.ok(rowText.includes('HK$2.87'), '港股当前股价按港元显示');
  assert.ok(rowText.includes('8.48%') && rowText.includes('3.01%'), '展示 ROE 与 ROA');
  assert.ok(rowText.includes('12.3%'), '展示 PB 近十年百分位');
});

test('#291 候选补充指标服务按已落库事实补齐当前页字段', async () => {
  const repo = require('../repositories/stockSelectionRepository');
  const service = require('../services/stockSelectionService');
  const originals = {
    loadCandidateIndicatorAnnual: repo.loadCandidateIndicatorAnnual,
    loadCandidatePbPercentiles: repo.loadCandidatePbPercentiles,
    loadCandidateLatestCloses: repo.loadCandidateLatestCloses,
    loadCandidateLatestMarketCaps: repo.loadCandidateLatestMarketCaps,
  };
  try {
    repo.loadCandidateIndicatorAnnual = async () => [
      { instrument_id: 101, metric_code: 'roe', numeric_value: '8.4800000000', period_end: '2025-12-31' },
      { instrument_id: 101, metric_code: 'roa', numeric_value: '3.0100000000', period_end: '2025-12-31' },
    ];
    repo.loadCandidatePbPercentiles = async () => [{ instrument_id: 101, positive_days: 1000, at_or_below_days: 123 }];
    repo.loadCandidateLatestCloses = async () => [{ instrument_id: 102, close: '6.39', trade_date: '2026-12-17' }];
    repo.loadCandidateLatestMarketCaps = async () => [];
    const candidates = [
      { instrumentId: 101, currentPb: 0.16, detail: { price: 2.87, priceCurrency: 'HKD' } },
      { instrumentId: 102, currentPb: 0.33, detail: {} },
    ];
    await service.attachCandidateExtras(candidates, { market: 'HK', asOfDate: '2026-12-17' });
    assert.equal(candidates[0].currentPrice, 2.87);
    assert.equal(candidates[0].priceCurrency, 'HKD');
    assert.equal(candidates[0].roe, 8.48);
    assert.equal(candidates[0].roa, 3.01);
    assert.equal(candidates[0].pbPercentile, 12.3);
    assert.equal(candidates[1].currentPrice, 6.39, '详情缺价时回退最近收盘价');
    assert.equal(candidates[1].roe, null);
    assert.equal(candidates[1].pbPercentile, null);
  } finally {
    repo.loadCandidateIndicatorAnnual = originals.loadCandidateIndicatorAnnual;
    repo.loadCandidatePbPercentiles = originals.loadCandidatePbPercentiles;
    repo.loadCandidateLatestCloses = originals.loadCandidateLatestCloses;
    repo.loadCandidateLatestMarketCaps = originals.loadCandidateLatestMarketCaps;
  }
});

test('292 下修底价提取兼容「人民币」「A股」「前一个交易日」等公告写法，并拒绝把非底价数字当底价', () => {
  const dongya = '2024年第一次临时股东大会召开日前二十个交易日公司A股股票交易均价为20.51元/股，召开日前一个交易日公司A股股票交易均价为20.53元/股，故本次修正后“东亚转债”的转股价格应不低于20.53元/股';
  assert.equal(extractFloorWithPython(dongya), 20.53);
  const monaLisa = '股东大会召开日前20个交易日公司股票交易均价为人民币8.75元/股，股东大会召开日前一个交易日的公司股票交易均价为人民币8.60元/股，修正后的转股价格应不低于本次股东大会召开日前20个交易日本公司股票交易均价和前一交易日均价之间的较高者';
  assert.equal(extractFloorWithPython(monaLisa), 8.75);
  const hongtu = '本次修正后“宏图转债”转股价格应不低于5.2507元/股，根据《募集说明书》的相关条款及公司授权，公司董事会同意将转股价格向下修正为5.26元/股';
  assert.equal(extractFloorWithPython(hongtu), 5.2507);
  const yuxing = '本次修正后的转股价格不低于公司2026年第三次临时股东会召开日前二十个交易日公司股票交易均价（5.85元/股），不低于公司2026年第三次临时股东会召开日前一个交易日的公司股票交易均价（6.44元/股）';
  assert.equal(extractFloorWithPython(yuxing), 6.44, '括号内均价写法必须识别');
  const caitong = '公司2025年第一次临时股东大会召开前30个交易日公司股票交易均价为7.6325元/股，前20个交易日公司股票交易均价为7.6995元/股，前1个交易日公司股票交易均价为7.8249元/股，公司最近一期经审计的每股净资产为7.73元';
  assert.equal(extractFloorWithPython(caitong), 7.8249, '30日/20日/1日均价与每股净资产取最高');
  const noFloor = '修正后的转股价格应不低于本次股东大会召开日前二十个交易日公司股票交易均价和前一交易日公司股票交易均价之间的较高者，具体价格以后续公告为准';
  assert.equal(extractFloorWithPython(noFloor), null, '没有给出数字底价时不得瞎猜');
});

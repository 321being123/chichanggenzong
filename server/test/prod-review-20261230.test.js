// @test-tier: pure
// 回归覆盖：2026-12-30 第一轮验收报告 F-01～F-07 整改（纯逻辑 + 真实 JSDOM 渲染，无假桩）。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { bootFrontendEnv, userEvents, assertSettledUI } = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '../..');
const { probeExpiredCircuits, validateTushareProbeResult } = require('../services/circuitRecoveryProbe');
const { tokenFingerprint } = require('../services/externalCallGuard');
const { reconcileSummaryWithSlotState, sanitizeAlertRecord } = require('../services/jobAlertMailer');
const { buildUpcomingHolidayNotice, getCalendarVersion, getWatermarkVersion } = require('../services/marketCycleIndicesService');
const { getMarketState } = require('../services/marketState');

async function test(name, fn) {
  await fn();
  console.log(`  [pass] ${name}`);
}

function loadCharts() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:3000/' });
  const ctx = { window: dom.window, document: dom.window.document, ResizeObserver: null, console };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public/shared/chart-annotations.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public/shared/chart-interaction.js'), 'utf8'), ctx);
  return { dom, ci: dom.window.ChartInteraction, ca: dom.window.ChartAnnotations };
}

function approxLabelRect(el) {
  const text = el.textContent || '';
  const x = Number(el.getAttribute('x'));
  const y = Number(el.getAttribute('y'));
  const fsPx = Number(el.getAttribute('font-size')) || 11;
  const anchor = el.getAttribute('text-anchor') || 'middle';
  let w = 0;
  for (let i = 0; i < text.length; i += 1) w += text.charCodeAt(i) > 255 ? fsPx : fsPx * 0.6;
  const left = anchor === 'start' ? x : (anchor === 'end' ? x - w : x - w / 2);
  return { l: left, r: left + w, t: y - fsPx, b: y + 2, text };
}

function rectsOverlap(a, b) {
  return a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
}

function segHitsRect(x1, y1, x2, y2, r) {
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  const checks = [[-dx, x1 - r.l], [dx, r.r - x1], [-dy, y1 - r.t], [dy, r.b - y1]];
  for (const [p, q] of checks) {
    if (p === 0) { if (q < 0) return false; }
    else {
      const t = q / p;
      if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
      else { if (t < t0) return false; if (t < t1) t1 = t; }
    }
  }
  return t0 <= t1;
}

(async () => {
  console.log('=== 2026-12-30 线上反馈与告警整改（二轮纯测回归） ===');

  await test('F-01 未登记专属探针的 Tushare 接口（如 suspend_d）必须跳过，禁止冒用 trade_cal', async () => {
    const token = 'test-primary-token-123456';
    const fp = tokenFingerprint(token);
    let healthCalled = false;
    const res = await probeExpiredCircuits({
      force: true,
      deps: {
        loadExpiredOpenCircuits: async () => [
          { source: 'tushare', api_name: 'suspend_d', token_fingerprint: fp, state: 'open' },
        ],
        getProviderRuntime: async () => ({ primary: token, backup: '' }),
        readTushareHealth: async () => { healthCalled = true; },
      },
    });
    assert.strictEqual(healthCalled, false, '无专属探针时不得调用 trade_cal');
    assert.strictEqual(res.skipped, 1);
    assert.strictEqual(res.results[0].reason, 'no_registered_probe');
  });

  await test('F-01 validateTushareProbeResult 拒绝空数据、缺字段与列数不一致', () => {
    assert.throws(() => validateTushareProbeResult('daily', { data_count: 0, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [] } }), /空数据/);
    assert.throws(() => validateTushareProbeResult('daily', { data_count: 1, returned_data: { fields: ['ts_code'], items: [['000001.SZ']] } }), /缺少必需字段/);
    assert.throws(() => validateTushareProbeResult('daily', { data_count: 1, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ']] } }), /列数不一致/);
    assert.doesNotThrow(() => validateTushareProbeResult('daily', { data_count: 1, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', 16.87]] } }));
  });

  await test('F-02 探测结束后数据库仍为 open 时不得谎报 recovered', async () => {
    const token = 'lixinger-test-token';
    const fp = tokenFingerprint(token);
    const res = await probeExpiredCircuits({
      force: true,
      now: new Date('2026-12-30T13:00:00Z'),
      deps: {
        lixingerToken: token,
        loadExpiredOpenCircuits: async () => [
          { source: 'lixinger_official:cn.company.profile', api_name: '*', token_fingerprint: fp, state: 'open' },
        ],
        callLixingerEndpoint: async () => ({ rows: [{ stockCode: '600519' }] }),
        readCircuitState: async () => ({ source: 'lixinger_official:cn.company.profile', api_name: '*', state: 'open', last_success_at: null }),
      },
    });
    assert.strictEqual(res.recovered, 0);
    assert.strictEqual(res.failed, 1);
    assert.strictEqual(res.results[0].code, 'CIRCUIT_STILL_OPEN');
  });

  await test('F-03 可转债周期页真实 JSDOM 多曲线渲染：两条同走势不同量纲曲线标注零重叠', () => {
    const env = bootFrontendEnv({
      html: '<div id="bond-cycle-chart"></div><div id="bond-cycle-tip" hidden></div>',
      scripts: ['js/utils.js', 'shared/chart-theme.js', 'shared/chart-annotations.js', 'shared/chart-interaction.js', 'js/bond-cycle.js'],
      globals: {
        escapeHtml: (s) => String(s == null ? '' : s),
        bondCycleState: { history: [], visible: {} },
      },
    });
    try {
      const vals = [50, 60, 35, 55, 100, 100, 99.999, 60, 20, 45, 85, 50, 60];
      const history = vals.map((v, i) => ({
        date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
        composite_value: 100 + v * 0.8,
        rolling_percentile: v,
      }));
      env.window.bondCycleState.history = history;
      env.window.bondCycleState.visible = {
        composite: true,
        percentile: true,
        median_price: false,
        median_conversion_premium_pct: false,
      };
      env.window.renderHistoryChart(history);
      const labels = Array.from(env.document.querySelectorAll('#bond-cycle-chart svg text[data-extremum]'));
      assert.ok(labels.length >= 4, `应渲染多曲线关键点标注，实际=${labels.length}`);
      const rects = labels.map(approxLabelRect);
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          assert.ok(!rectsOverlap(rects[i], rects[j]), `标注发生重叠: "${rects[i].text}" vs "${rects[j].text}"`);
        }
      }
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await test('F-03 五类关键点：平台合并、独立波峰波谷、最新合并、极性保持与窄屏优先级', () => {
    const { dom, ci } = loadCharts();
    try {
      const vals = [50, 60, 35, 55, 100, 100, 99.999, 60, 20, 45, 85, 50, 60];
      const pts = vals.map((v, i) => ({ x: 40 + i * 35, y: 200 - v * 1.4, value: v, index: i }));
      const kp = ci.findKeyPoints(pts);
      assert.strictEqual(kp.max.value, 100);
      assert.strictEqual(kp.min.value, 20);
      assert.strictEqual(kp.secondMax.value, 85);
      assert.strictEqual(kp.secondMin.value, 35);
      assert.strictEqual(kp.latest.value, 60);

      // 边缘极性：高点即使贴顶也严格在点上方（底边 <= pt.y），低点贴底也严格在点下方（顶边 >= pt.y）
      const edgePts = [
        { x: 40, y: 12, value: 100, index: 0 },
        { x: 200, y: 198, value: 0, index: 1 },
        { x: 360, y: 100, value: 50, index: 2 },
      ];
      const laid = ci.layoutChartAnnotations([{ pts: edgePts }], { left: 20, right: 420, top: 10, bottom: 200 });
      const hi = laid.find(it => it.kind === 'max');
      const lo = laid.find(it => it.kind === 'min');
      assert.ok(hi && hi.ty + 2 <= hi.pt.y, `高点文本框底边(${hi && (hi.ty + 2)})必须严格 <= pt.y(${hi && hi.pt.y})`);
      assert.ok(lo && lo.ty - 11 >= lo.pt.y, `低点文本框顶边(${lo && (lo.ty - 11)})必须严格 >= pt.y(${lo && lo.pt.y})`);

      // 窄屏隐藏次高/次低，保留最新/最高/最低
      const narrow = ci.layoutChartAnnotations([{ pts }], { left: 20, right: 320, top: 10, bottom: 220 }, { mobile: true });
      assert.ok(narrow.every(it => it.kind !== 'secondMax' && it.kind !== 'secondMin'));
    } finally {
      dom.window.close();
    }
  });

  await test('F-03 首页可转债周期图贴边（100%/0%）不丢主高低点、极性严格且零重叠零穿线', () => {
    const env = bootFrontendEnv({
      html: '<div id="home-bond-cycle-summary"></div><div id="home-bond-cycle-chart"></div>',
      scripts: ['js/utils.js', 'shared/chart-theme.js', 'shared/chart-annotations.js', 'shared/chart-interaction.js', 'js/home-dashboard.js'],
      globals: { escapeHtml: (s) => String(s == null ? '' : s) },
    });
    try {
      const homeRows = [50, 100, 30, 0, 75, 20, 60].map((v, i) => ({
        date: `2026-01-${String(i + 1).padStart(2, '0')}`,
        composite_value: 100 + v,
        rolling_percentile: v,
      }));
      env.window.renderHomeBondCycle({ history: homeRows, latest: homeRows[homeRows.length - 1], source_trade_date: '2026-01-07' });
      const labelEls = Array.from(env.document.querySelectorAll('#home-bond-cycle-chart svg text[data-extremum]'));
      const circleEls = Array.from(env.document.querySelectorAll('#home-bond-cycle-chart svg g.chart-extrema-group circle'));
      const texts = labelEls.map(el => el.textContent);
      assert.ok(texts.includes('高 200.00') && texts.includes('低 100.00'), `主高低点缺失(综合估值): ${texts.join(', ')}`);
      assert.ok(texts.includes('高 100.0%') && texts.includes('低 0.0%'), `主高低点缺失(周期分位贴边): ${texts.join(', ')}`);
      const rects = labelEls.map(el => ({ ...approxLabelRect(el), kind: el.getAttribute('data-extremum') }));
      for (let i = 0; i < rects.length; i += 1) {
        const ptY = Number(circleEls[i].getAttribute('cy'));
        if (rects[i].kind === 'max' || rects[i].kind === 'secondMax') {
          assert.ok(rects[i].b <= ptY, `${rects[i].text} 底边(${rects[i].b})必须 <= ptY(${ptY})`);
        }
        if (rects[i].kind === 'min' || rects[i].kind === 'secondMin') {
          assert.ok(rects[i].t >= ptY, `${rects[i].text} 顶边(${rects[i].t})必须 >= ptY(${ptY})`);
        }
        for (let j = i + 1; j < rects.length; j += 1) {
          assert.ok(!rectsOverlap(rects[i], rects[j]), `首页双曲线标注发生重叠: "${rects[i].text}" vs "${rects[j].text}"`);
        }
      }
      const paths = Array.from(env.document.querySelectorAll('#home-bond-cycle-chart svg path.home-cycle-path')).map(p => {
        const nums = (p.getAttribute('d') || '').match(/-?\d+(\.\d+)?/g).map(Number);
        const pts = [];
        for (let i = 0; i < nums.length - 1; i += 2) pts.push({ x: nums[i], y: nums[i + 1] });
        return pts;
      });
      for (const r of rects) {
        if (r.kind === 'latest') continue;
        for (const pts of paths) {
          for (let k = 1; k < pts.length; k += 1) {
            assert.ok(!segHitsRect(pts[k - 1].x, pts[k - 1].y, pts[k].x, pts[k].y, r),
              `首页标注 "${r.text}" 与折线发生穿字碰撞`);
          }
        }
      }
    } finally {
      env.close();
    }
  });

  await test('F-03/F-07 holdings 声明懒加载 chart-annotations 且 Chart.js 加载完成后自动重绘', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    const dom = new JSDOM(html);
    const annScript = dom.window.document.querySelector('script[src^="shared/chart-annotations.js"]');
    assert.ok(annScript, 'index.html 缺少 chart-annotations.js 脚本声明');
    const sections = (annScript.getAttribute('data-lazy-section') || '').split(/\s+/);
    assert.ok(sections.includes('holdings'), `holdings 必须包含在 chart-annotations.js 懒加载分组中，实际=${sections.join(',')}`);
    dom.window.close();

    const env = bootFrontendEnv({
      html: '<canvas id="c"></canvas>',
      scripts: ['shared/chart-theme.js', 'shared/chart-interaction.js'],
    });
    let drawnTexts = 0;
    let loadCount = 0;
    env.window.LazySections = {
      ensureSection: (sec) => {
        assert.strictEqual(sec, 'chart-annotations');
        loadCount += 1;
        vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/shared/chart-annotations.js'), 'utf8'), env.dom.getInternalVMContext());
        return Promise.resolve();
      },
    };
    const fakeChart = {
      config: { type: 'line' },
      canvas: env.document.getElementById('c'),
      chartArea: { left: 20, right: 400, top: 20, bottom: 200 },
      data: { datasets: [{ data: [1, 1.5, 1.2], borderColor: '#2563eb' }] },
      getDatasetMeta: () => ({ hidden: false, data: [{ x: 30, y: 180 }, { x: 200, y: 40 }, { x: 380, y: 120 }] }),
      ctx: { save() {}, restore() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {}, setLineDash() {}, strokeText() { drawnTexts += 1; }, fillText() {} },
      draw() { env.window.ChartInteraction.chartJsExtremaPlugin.afterDatasetsDraw(this, {}, { enabled: true }); },
    };
    try {
      fakeChart.draw();
      assert.strictEqual(drawnTexts, 0, '加载完成前尚未绘制标注');
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.strictEqual(loadCount, 1);
      assert.ok(drawnTexts >= 2, `懒加载完成后 Chart.js 应自动重绘并画出标注，实际=${drawnTexts}`);
    } finally {
      env.close();
    }
  });

  await test('F-04 getCalendarVersion 随业务日、A 股日历与港股水位变化，失败返回 unverified', async () => {
    const baseCal = { updatedAt: '2026-12-30', years: { 2026: ['2026-01-01'], 2027: ['2027-01-01'] } };
    const baseHk = async () => ({ rows: [{ cnt: 46, open_cnt: 30, half_cnt: 1, latest_ingested: '2026-12-30T01:00:00Z' }] });
    const v1 = await getCalendarVersion({ today: '2026-12-30', loadHolidaysFn: () => baseCal, readHkCalendarWatermarkFn: baseHk });
    const vNextDay = await getCalendarVersion({ today: '2026-12-31', loadHolidaysFn: () => baseCal, readHkCalendarWatermarkFn: baseHk });
    const vCnChanged = await getCalendarVersion({
      today: '2026-12-30',
      loadHolidaysFn: () => ({ updatedAt: '2026-12-30', years: { 2026: ['2026-01-01'], 2027: ['2027-01-01', '2027-01-04'] } }),
      readHkCalendarWatermarkFn: baseHk,
    });
    const vHkChanged = await getCalendarVersion({
      today: '2026-12-30',
      loadHolidaysFn: () => baseCal,
      readHkCalendarWatermarkFn: async () => ({ rows: [{ cnt: 46, open_cnt: 29, half_cnt: 2, latest_ingested: '2026-12-30T02:00:00Z' }] }),
    });
    const vHkErr = await getCalendarVersion({
      today: '2026-12-30',
      loadHolidaysFn: () => baseCal,
      readHkCalendarWatermarkFn: async () => { throw new Error('db down'); },
    });
    assert.strictEqual(v1.verified, true);
    assert.notStrictEqual(v1.token, vNextDay.token, '跨日必须改变日历版本指纹');
    assert.notStrictEqual(v1.token, vCnChanged.token, 'A 股日历修改必须改变版本指纹');
    assert.notStrictEqual(v1.token, vHkChanged.token, '港股日历修订必须改变版本指纹');
    assert.strictEqual(vHkErr.verified, false, '港股水位读取失败必须标记未核验');
    assert.strictEqual(typeof getWatermarkVersion, 'function');
  });

  await test('F-04 真实 marketState：缺少年份的 A 股日历必须返回 unknown，不得误报 open', async () => {
    const state = await getMarketState({ market: 'CN', businessDate: '2099-01-05', time: '10:00' });
    assert.strictEqual(state.status, 'unknown', '缺失年度不得返回 open');
    assert.strictEqual(state.qualityStatus, 'unknown');
  });

  await test('F-04 buildUpcomingHolidayNotice：跨年连续假期、港股半日市、中间缺失日历不得跳过推断开市', async () => {
    const gapped = await buildUpcomingHolidayNotice({
      today: '2026-12-30',
      days: 8,
      getMarketStateFn: async ({ businessDate }) => {
        if (businessDate === '2027-01-01') return { status: 'closed' };
        if (businessDate === '2027-01-02') return { status: 'closed' };
        if (businessDate === '2027-01-03') return { status: 'closed' };
        if (businessDate === '2027-01-04') return { status: 'unknown' }; // 缺失日
        return { status: 'open', sessionType: 'full_day' };
      },
    });
    assert.strictEqual(gapped.cn.calendarMissing, true);
    assert.strictEqual(gapped.cn.events[0].reopenDate, null, '中间存在 unknown 日期时不得跨越宣布后续日期恢复开市');
    assert.ok(gapped.cn.summary.includes('部分日历待更新'));
  });

  await test('F-05 实时有名称但价格为空时，批量与单只均须回退 Tushare 日线并同步来源/时间', async () => {
    const marketDatasets = require('../dataAccess/marketDatasets');
    const origLive = marketDatasets.readRealtimeQuotes;
    const origMaster = marketDatasets.readSecurityMaster;
    const origDaily = marketDatasets.readStockDailyByDate;
    const origFetchByDate = marketDatasets.readStockDailySeries;
    let masterCalls = 0;
    const capturedLogs = [];
    const origInfo = console.info;
    console.info = (msg) => { capturedLogs.push(String(msg)); };
    const { tsDateStr } = require('../services/tushareFormat');
    const todayYmd = tsDateStr(new Date());
    const todayIso = `${todayYmd.slice(0, 4)}-${todayYmd.slice(4, 6)}-${todayYmd.slice(6, 8)}`;
    marketDatasets.readRealtimeQuotes = async () => new Map([
      ['600519.SH', { price: 100, name: '贵州茅台', change: 1.5, quote_time: `${todayIso}T14:30:00+08:00`, source: 'tencent', market: 'cn', symbol: '600519.SH' }],
      ['600520.SH', { price: null, name: '文一科技', change: null, quote_time: `${todayIso}T14:30:00+08:00`, source: 'tencent', market: 'cn', symbol: '600520.SH' }],
    ]);
    marketDatasets.readSecurityMaster = async () => { masterCalls += 1; return []; };
    marketDatasets.readStockDailyByDate = async () => [
      { ts_code: '600520.SH', trade_date: todayYmd, close: 123, pre_close: 120, pct_chg: 2.5 },
    ];
    try {
      const market = require('../services/market');
      const batch = await market.fetchQuotesByCodes(['600519.SH', '600520.SH'], { caller: 'route:/api/quotes' });
      assert.strictEqual(batch['600519.SH'].price, 100);
      assert.strictEqual(batch['600519.SH'].source, 'tencent');
      assert.strictEqual(batch['600520.SH'].price, 123, '实时空价必须回退到备用日线价格 123');
      assert.strictEqual(batch['600520.SH'].source, 'tushare_daily', '回退价格须同步切换来源');
      assert.ok(String(batch['600520.SH'].quote_time).includes(`${todayIso}T15:00:00`), '回退价格须同步切换时间');
      assert.strictEqual(masterCalls, 0, '名称均齐全时仍不得调 stock_basic');
      assert.ok(capturedLogs.some(l => l.includes('"caller":"route:/api/quotes"')), '日志须携带业务 caller');

      const single = await market.fetchQuoteByCode('600520.SH', { caller: 'route:/api/quote' });
      assert.strictEqual(single.price, 123, '单只行情缺价也须回退到日线价格 123');
      assert.strictEqual(single.source, 'tushare_daily');

      // F-05 五轮反例：错日/缺日/非法日期日线行不得通过归一化
      assert.strictEqual(market.normalizeDailyQuoteRow({ ts_code: '600519.SH', trade_date: '20180102', close: 10 }, '20261231').close, null, '错日不得通过');
      assert.strictEqual(market.normalizeDailyQuoteRow({ ts_code: '600519.SH', trade_date: 'bad-date', close: 10 }, '20261231').close, null, '非法日期不得通过');
      assert.strictEqual(market.normalizeDailyQuoteRow({ ts_code: '600519.SH', close: 10 }, '20261231').close, null, '缺日期不得通过');
      assert.strictEqual(market.normalizeDailyQuoteRow({ ts_code: '600520.SH', trade_date: '20261231', close: 11 }, '20261231').close, 11, '匹配日期应通过');

      // F-05 三/四轮反例：零/负价格、布尔、数组、纯空格均不得转换成有效行情或写入缓存
      const marketRepo = require('../repositories/marketRepository');
      const origSaveCache = marketRepo.saveDailyQuoteCache;
      const savedCacheBatches = [];
      marketRepo.saveDailyQuoteCache = async (rows) => { savedCacheBatches.push(rows); };
      try {
        for (const badClose of [0, -123, true, false, [12], '   ']) {
          delete require.cache[require.resolve('../services/market')];
          marketDatasets.readStockDailyByDate = async () => [
            { ts_code: '600520.SH', trade_date: '20261230', close: badClose, pre_close: 120, pct_chg: -5 },
          ];
          const freshMarket = require('../services/market');
          const norm = freshMarket.normalizeDailyQuoteRow({ ts_code: '600520.SH', trade_date: '20261230', close: badClose, pct_chg: -5 });
          assert.strictEqual(norm.close, null, `normalizeDailyQuoteRow 不得转换异常值 ${JSON.stringify(badClose)}`);
          assert.strictEqual(norm.pct_chg, null, `异常 close ${JSON.stringify(badClose)} 不得保留 pct_chg`);

          const badBatch = await freshMarket.fetchQuotesByCodes(['600520.SH'], { caller: 'route:/api/quotes' });
          assert.strictEqual(badBatch['600520.SH'].price, null, `批量日线价格 ${JSON.stringify(badClose)} 不得放行`);
          assert.strictEqual(badBatch['600520.SH'].change, null, `异常日线价格 ${JSON.stringify(badClose)} 不得携带涨跌幅`);
          assert.strictEqual(badBatch['600520.SH'].source, null, `异常日线价格 ${JSON.stringify(badClose)} 不得携带来源`);

          const badSingle = await freshMarket.fetchQuoteByCode('600520.SH', { caller: 'route:/api/quote' });
          assert.strictEqual(badSingle.price, null, `单只日线价格 ${JSON.stringify(badClose)} 不得放行`);
          assert.strictEqual(badSingle.source || null, null, `异常单只日线价格 ${JSON.stringify(badClose)} 不得携带来源`);
        }
        assert.strictEqual(savedCacheBatches.length, 0, '全为异常价格时不得写入日线缓存表');
      } finally {
        marketRepo.saveDailyQuoteCache = origSaveCache;
      }
    } finally {
      console.info = origInfo;
      marketDatasets.readRealtimeQuotes = origLive;
      marketDatasets.readSecurityMaster = origMaster;
      marketDatasets.readStockDailyByDate = origDaily;
      marketDatasets.readStockDailySeries = origFetchByDate;
    }
  });

  await test('F-06 实际控制人四类状态区分（fetched / no_controller / preserved_previous / failed）', async () => {
    const mdPath = require.resolve('../dataAccess/marketDatasets');
    const annPath = require.resolve('../dataAccess/adapters/announcementSourceAdapter');
    const saPath = require.resolve('../services/stockAnalysis');
    const origMd = require.cache[mdPath];
    const origAnn = require.cache[annPath];
    const origSa = require.cache[saPath];
    let mockMode = 'fetched';
    require.cache[mdPath] = {
      id: mdPath, filename: mdPath, loaded: true,
      exports: {
        ...require('../dataAccess/marketDatasets'),
        readActualControllers: async () => {
          if (mockMode === 'fetched') return [{ name: '贵州省国资委', type: '国资', source_code: 'lixinger_official' }];
          if (mockMode === 'no_controller') return [{ name: '无实际控制人', type: '无实际控制人', source_code: 'lixinger_official' }];
          if (mockMode === 'failed_throw') throw new Error('upstream 502');
          return [];
        },
      },
    };
    require.cache[annPath] = {
      id: annPath, filename: annPath, loaded: true,
      exports: {
        ...require('../dataAccess/adapters/announcementSourceAdapter'),
        fetchActualController: async () => {
          if (mockMode === 'failed_throw') throw new Error('eastmoney timeout');
          return null;
        },
      },
    };
    delete require.cache[saPath];
    try {
      const sa = require('../services/stockAnalysis');
      assert.strictEqual((await sa.resolveActualControllerOutcome('600519.SH', null)).status, 'fetched');
      mockMode = 'no_controller';
      assert.strictEqual((await sa.resolveActualControllerOutcome('000002.SZ', null)).status, 'no_controller');
      mockMode = 'failed_throw';
      const kept = await sa.resolveActualControllerOutcome('600519.SH', { name: '旧控制人', type: '国资' });
      assert.strictEqual(kept.status, 'preserved_previous');
      assert.strictEqual(kept.controller.name, '旧控制人');
      const failed = await sa.resolveActualControllerOutcome('603466.SH', null);
      assert.strictEqual(failed.status, 'failed');
      assert.strictEqual(failed.controller, null);
    } finally {
      if (origMd) require.cache[mdPath] = origMd; else delete require.cache[mdPath];
      if (origAnn) require.cache[annPath] = origAnn; else delete require.cache[annPath];
      if (origSa) require.cache[saPath] = origSa; else delete require.cache[saPath];
    }
  });

  await test('#332 真实 JSDOM 渲染 security-hub.js：null→—，0→0.00亿，3.902165376→3.90亿', () => {
    const env = bootFrontendEnv({
      html: '<div id="stock-hub-bonds" hidden></div>',
      scripts: ['js/security-hub.js'],
      globals: {
        escapeHtml: (s) => String(s == null ? '' : s),
      },
    });
    try {
      const src = fs.readFileSync(path.join(ROOT, 'public/js/security-hub.js'), 'utf8');
      const fnMatch = src.match(/function renderRelatedBondsSection\([\s\S]*?\n  \}/);
      assert.ok(fnMatch, '未找到 renderRelatedBondsSection');
      const ctx = {
        byId: (id) => env.document.getElementById(id),
        esc: (s) => String(s == null ? '' : s),
        fmtNum: (v, d) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d)),
        fmtPctPoints: (v) => (v == null ? '—' : Number(v).toFixed(2) + '%'),
        CALL_STATUS_LABELS: {},
        REV_STATUS_LABELS: {},
        window: env.window,
        document: env.document,
      };
      vm.runInNewContext(`${fnMatch[0]}; renderRelatedBondsSection([
        { bond_code: '113643.SH', bond_name: '风语转债', remain_size: 3.902165376 },
        { bond_code: '113001.SH', bond_name: '缺失转债', remain_size: null },
        { bond_code: '113002.SH', bond_name: '零值转债', remain_size: 0 }
      ]);`, ctx);
      const html = env.document.getElementById('stock-hub-bonds').innerHTML;
      assert.ok(html.includes('3.90亿'), '3.902165376 应显示 3.90亿');
      assert.ok(html.includes('0.00亿'), '0 应显示 0.00亿');
      assert.ok(!html.includes('—亿'), 'null 不得显示 —亿');
      assert.ok(html.includes('<td>—</td>'), 'null 应显示 —');
    } finally {
      env.close();
    }
  });

  await test('#31734 阻塞告警动态替换过期自动重试文案并保留 raw_summary', () => {
    const raw = '任务已连续失败 2 次，将在 60 分钟后自动重试。可转债强赎公告未通过解析质量检查';
    const sanitized = sanitizeAlertRecord({ alert_id: 31734, slot_id: 3645741, slot_status: 'blocked', slot_next_attempt_at: null, summary: raw });
    assert.strictEqual(sanitized.raw_summary, raw);
    assert.ok(!sanitized.summary.includes('60 分钟后自动重试'));
    assert.ok(reconcileSummaryWithSlotState(raw, 'blocked', null).includes('已暂停（阻塞）'));
  });

  await test('#335 首页休市提醒点击展开与空状态隐藏（零额外请求）', () => {
    const env = bootFrontendEnv({
      html: '<div id="mv-updated"></div><div id="home-mvi-last-time"></div><div id="home-mvi-holidays" hidden></div><div id="home-mvi-status" hidden></div><div id="home-mvi-cards"></div>',
      scripts: ['js/market-cycle-indices.js'],
      url: 'http://127.0.0.1:3000/',
    });
    try {
      env.window.mviState = {
        period: '1d',
        overview: {
          asOfDate: '2026-12-30',
          hasRealtime: true,
          lastDataTime: '2026-12-30 14:17',
          indices: [],
          upcomingHolidays: {
            hasNotice: true,
            cn: { summary: 'A 股 1月1日休市，1月4日开市', calendarMissing: false },
            hk: { summary: '港股 12月31日半日市，1月1日休市，1月4日开市', calendarMissing: false },
            schedule: [
              { market: 'HK', label: '港股', kind: 'half_day', date: '2026-12-31', closeTime: '12:10' },
              { market: 'CN', label: 'A 股', kind: 'closed_range', startDate: '2027-01-01', endDate: '2027-01-03', reopenDate: '2027-01-04' },
            ],
          },
        },
      };
      env.window.mviRender();
      const host = env.document.getElementById('home-mvi-holidays');
      const toggle = env.document.getElementById('home-mvi-holidays-toggle');
      const detail = env.document.getElementById('home-mvi-holidays-detail');
      assert.strictEqual(host.hidden, false);
      assert.strictEqual(detail.hidden, true);
      userEvents.click(env.window, toggle);
      assert.strictEqual(detail.hidden, false);
      assert.ok(detail.textContent.includes('12:10收市'));
      userEvents.click(env.window, toggle);
      assert.strictEqual(detail.hidden, true);
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  console.log('=== 全部通过 ===');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

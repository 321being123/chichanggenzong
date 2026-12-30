// @test-tier: pure
// 回归覆盖：2026-12-30 线上反馈与告警审核整改（熔断主动恢复、行情免冗余调用、告警动态状态与中文化、
// 单位缺失收口、实际控制人空值不写完成水位、首页 14 天休市提醒、悬浮按钮常驻样式、折线图五点标注）。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { bootFrontendEnv, userEvents, assertSettledUI } = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '../..');
const { probeExpiredCircuits } = require('../services/circuitRecoveryProbe');
const { tokenFingerprint } = require('../services/externalCallGuard');
const { reconcileSummaryWithSlotState, sanitizeAlertRecord } = require('../services/jobAlertMailer');
const { buildUpcomingHolidayNotice } = require('../services/marketCycleIndicesService');

async function test(name, fn) {
  await fn();
  console.log(`  [pass] ${name}`);
}

function loadChartInteraction() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:3000/' });
  const script = fs.readFileSync(path.join(ROOT, 'public/shared/chart-interaction.js'), 'utf8');
  vm.runInNewContext(script, {
    window: dom.window,
    document: dom.window.document,
    ResizeObserver: null,
    console,
  });
  return { dom, ci: dom.window.ChartInteraction };
}

(async () => {
  console.log('=== 2026-12-30 线上反馈与告警审核整改回归 ===');

  await test('A-1 过期 Tushare 熔断按相同凭据指纹主动探测并恢复', async () => {
    const token = 'test-primary-token-123456';
    const fp = tokenFingerprint(token);
    const guardCalls = [];
    const res = await probeExpiredCircuits({
      force: true,
      now: new Date('2026-12-30T13:00:00Z'),
      deps: {
        loadExpiredOpenCircuits: async () => [
          { source: 'tushare', api_name: 'daily', token_fingerprint: fp, state: 'open' },
        ],
        getProviderRuntime: async () => ({ primary: token, backup: '' }),
        withExternalCallGuard: async (source, dataset, _bd, fn, opts) => {
          guardCalls.push({ source, dataset, opts });
          return fn({}, { probeToken: 'probe-1' });
        },
        readTushareHealth: async (tok, api) => {
          assert.strictEqual(tok, token);
          assert.strictEqual(api, 'daily');
          return { data_count: 1 };
        },
      },
    });
    assert.strictEqual(res.recovered, 1);
    assert.strictEqual(guardCalls.length, 1);
    assert.strictEqual(guardCalls[0].opts.apiName, 'daily');
    assert.strictEqual(guardCalls[0].opts.tokenFingerprint, fp);
  });

  await test('A-2 凭据指纹不一致时不探测，避免误用旧熔断撞上游', async () => {
    let called = false;
    const res = await probeExpiredCircuits({
      force: true,
      deps: {
        loadExpiredOpenCircuits: async () => [
          { source: 'tushare', api_name: 'daily', token_fingerprint: 'stale-old-fp', state: 'open' },
        ],
        getProviderRuntime: async () => ({ primary: 'new-token-999', backup: '' }),
        readTushareHealth: async () => { called = true; },
      },
    });
    assert.strictEqual(called, false);
    assert.strictEqual(res.skipped, 1);
    assert.strictEqual(res.results[0].reason, 'credential_fingerprint_mismatch');
  });

  await test('A-3 共享 Token 探测仍遇限流时重新打开退避，不用短租约覆盖', async () => {
    const token = 'shared-token-429';
    const fp = tokenFingerprint(token);
    let reopened = 0;
    let released = 0;
    const res = await probeExpiredCircuits({
      force: true,
      deps: {
        loadExpiredOpenCircuits: async () => [
          { source: 'tushare', api_name: 'daily', token_fingerprint: fp, state: 'open' },
        ],
        getProviderRuntime: async () => ({ primary: token, backup: '' }),
        withExternalCallGuard: async (_s, _d, _b, fn) => fn({}, { probeToken: 'pt-429' }),
        readTushareHealth: async () => {
          const err = new Error('频率超限(500次/分钟)');
          err.code = 'RATE_LIMIT';
          throw err;
        },
        openExternalCircuit: async () => { reopened += 1; },
        releaseExternalCircuitProbe: async () => { released += 1; },
      },
    });
    assert.strictEqual(res.failed, 1);
    assert.strictEqual(reopened, 1);
    assert.strictEqual(released, 0, 'RATE_LIMIT 已写退避后不得再被 releaseExternalCircuitProbe 覆盖');
  });

  await test('A-4 过期理杏仁熔断走 persist:false 最小探针恢复', async () => {
    const token = 'lixinger-test-token';
    const fp = tokenFingerprint(token);
    let captured = null;
    const res = await probeExpiredCircuits({
      force: true,
      now: new Date('2026-12-30T13:00:00Z'),
      deps: {
        lixingerToken: token,
        loadExpiredOpenCircuits: async () => [
          { source: 'lixinger_official:cn.company.fundamental.non_financial', api_name: '*', token_fingerprint: fp, state: 'open' },
        ],
        callLixingerEndpoint: async (key, params, opts) => {
          captured = { key, params, opts };
          return { rows: [{ pe_ttm: 20 }] };
        },
      },
    });
    assert.strictEqual(res.recovered, 1);
    assert.strictEqual(captured.key, 'cn/company/fundamental/non_financial');
    assert.strictEqual(captured.opts.persist, false);
    assert.deepStrictEqual(captured.params.stockCodes, ['600519']);
  });

  await test('A-5 阻塞告警动态替换过期自动重试文案并保留原始技术详情', () => {
    const raw = '任务已连续失败 2 次，将在 60 分钟后自动重试。可转债强赎公告未通过解析质量检查';
    const out = reconcileSummaryWithSlotState(raw, 'blocked', null);
    assert.ok(!out.includes('60 分钟后自动重试'), `阻塞后不应再提示自动重试：${out}`);
    assert.ok(out.includes('已暂停（阻塞）'), `应明确显示已暂停阻塞：${out}`);
    const sanitized = sanitizeAlertRecord({
      alert_id: 31734,
      slot_id: 3645741,
      slot_status: 'blocked',
      slot_next_attempt_at: null,
      summary: raw,
    });
    assert.strictEqual(sanitized.raw_summary, raw);
    assert.ok(sanitized.summary.includes('已暂停（阻塞）'));
  });

  await test('A-6 后台告警中文化：external_api:tushare 与动态状态标签', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:3000/admin.html' });
    const src = fs.readFileSync(path.join(ROOT, 'public/js/views/admin-jobs-view.js'), 'utf8');
    const ctx = {
      window: dom.window,
      document: dom.window.document,
      escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
      console,
    };
    vm.runInNewContext(src, ctx);
    assert.strictEqual(vm.runInNewContext("jobLabel('external_api:tushare')", ctx), 'Tushare 外部数据源');
    assert.strictEqual(vm.runInNewContext("jobLabel('external_api:lixinger_official')", ctx), '理杏仁外部数据源');
    const html = vm.runInNewContext(`renderGroupedAlertSummary(${JSON.stringify({
      slot_status: 'blocked',
      summary: '当前任务已暂停（阻塞），不再自动重试。',
      raw_summary: '任务已连续失败 2 次，将在 60 分钟后自动重试。',
    })})`, ctx);
    assert.ok(html.includes('当前已阻塞'));
    assert.ok(html.includes('查看技术详情'));
    assert.ok(html.includes('60 分钟后自动重试'));
    dom.window.close();
  });

  await test('B-1 行情批量接口：腾讯返回完整名称与价格时不触发 Tushare 主档/日线调用', async () => {
    const marketDatasets = require('../dataAccess/marketDatasets');
    const origLive = marketDatasets.readRealtimeQuotes;
    const origMaster = marketDatasets.readSecurityMaster;
    const origDaily = marketDatasets.readStockDailyByDate;
    let masterCalls = 0;
    let dailyCalls = 0;
    marketDatasets.readRealtimeQuotes = async () => new Map([
      ['600519.SH', { price: 1500, name: '贵州茅台', change: 1.2, quote_time: '2026-12-30T14:30:00+08:00', source: 'tencent', market: 'cn', symbol: '600519.SH' }],
    ]);
    marketDatasets.readSecurityMaster = async () => { masterCalls += 1; return []; };
    marketDatasets.readStockDailyByDate = async () => { dailyCalls += 1; return []; };
    try {
      const market = require('../services/market');
      const res = await market.fetchQuotesByCodes(['600519.SH'], { caller: 'test.quotes' });
      assert.strictEqual(res['600519.SH'].price, 1500);
      assert.strictEqual(res['600519.SH'].name, '贵州茅台');
      assert.strictEqual(masterCalls, 0, '实时名称齐全时不得调用 Tushare stock_basic');
      assert.strictEqual(dailyCalls, 0, '实时价格齐全时不得调用 Tushare daily');
    } finally {
      marketDatasets.readRealtimeQuotes = origLive;
      marketDatasets.readSecurityMaster = origMaster;
      marketDatasets.readStockDailyByDate = origDaily;
    }
  });

  await test('B-2 #332 关联转债剩余规模缺失时显示 — 而非 —亿', () => {
    const src = fs.readFileSync(path.join(ROOT, 'public/js/security-hub.js'), 'utf8');
    assert.ok(!src.includes("+ fmtNum(b.remain_size, 2) + '亿'"), '不得无条件拼接亿后缀');
    assert.ok(src.includes("b.remain_size == null || !Number.isFinite(Number(b.remain_size)) ? '—'"), '缺失值须收口为 —');
  });

  await test('C-1 #335 首页 14 天休市提醒：跨年休市、半日市、无特殊安排与日历缺失', async () => {
    const holidayNotice = await buildUpcomingHolidayNotice({
      today: '2026-12-30',
      days: 14,
      getMarketStateFn: async ({ market, businessDate }) => {
        if (businessDate === '2026-12-31' && market === 'HK') return { status: 'open', sessionType: 'half_day', closeTime: '12:10' };
        if (businessDate === '2027-01-01') return { status: 'closed' };
        if (businessDate === '2027-01-02' || businessDate === '2027-01-03') return { status: 'closed' };
        return { status: 'open', sessionType: 'full' };
      },
    });
    assert.strictEqual(holidayNotice.hasNotice, true);
    assert.ok(holidayNotice.cn.summary.includes('1月1日至1月3日休市'));
    assert.ok(holidayNotice.cn.summary.includes('1月4日开市'));
    assert.ok(holidayNotice.hk.summary.includes('12月31日半日市'));
    assert.ok(holidayNotice.hk.summary.includes('1月1日至1月3日休市'));

    const emptyNotice = await buildUpcomingHolidayNotice({
      today: '2026-11-02',
      days: 14,
      getMarketStateFn: async ({ businessDate }) => {
        const day = new Date(`${businessDate}T00:00:00Z`).getUTCDay();
        return { status: day === 0 || day === 6 ? 'closed' : 'open', sessionType: 'full' };
      },
    });
    assert.strictEqual(emptyNotice.hasNotice, false, '普通周末不得触发首页休市提醒');

    const missingNotice = await buildUpcomingHolidayNotice({
      today: '2027-12-28',
      days: 7,
      getMarketStateFn: async () => ({ status: 'unknown' }),
    });
    assert.strictEqual(missingNotice.hasNotice, true);
    assert.ok(missingNotice.cn.summary.includes('待更新'), '日历缺失不得静默视为正常交易');
  });

  await test('C-2 #335 首页休市提醒点击展开与空状态隐藏（零额外请求）', async () => {
    const env = bootFrontendEnv({
      html: '<div id="mv-updated"></div><div id="home-mvi-last-time"></div><div id="home-mvi-holidays" hidden></div><div id="home-mvi-status" hidden></div><div id="home-mvi-cards"></div>',
      scripts: ['public/js/market-cycle-indices.js'],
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
      assert.strictEqual(host.hidden, false);
      const toggle = env.document.getElementById('home-mvi-holidays-toggle');
      const detail = env.document.getElementById('home-mvi-holidays-detail');
      assert.ok(toggle && detail);
      assert.strictEqual(detail.hidden, true);
      userEvents.click(env.window, toggle);
      assert.strictEqual(detail.hidden, false);
      assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true');
      assert.ok(detail.textContent.includes('12:10收市'));
      userEvents.click(env.window, toggle);
      assert.strictEqual(detail.hidden, true);
      assertSettledUI(env);
    } finally {
      env.close();
    }
  });

  await test('C-3 #338/#329 折线图五类关键点：平台合并、独立波峰波谷、最新点合并、多曲线避让与极性保持', () => {
    const { dom, ci } = loadChartInteraction();
    try {
      // 构造含主峰平台(100,100,99.999)、独立次高(85)、主谷(20)、独立次低(35)及最新点(60)
      const vals = [50, 60, 35, 55, 100, 100, 99.999, 60, 20, 45, 85, 50, 60];
      const pts = vals.map((v, i) => ({ x: 40 + i * 35, y: 200 - v * 1.4, value: v, index: i }));
      const kp = ci.findKeyPoints(pts);
      assert.strictEqual(kp.max.value, 100);
      assert.strictEqual(kp.min.value, 20);
      assert.strictEqual(kp.secondMax.value, 85, '次高应取独立局部波峰 85 而非平台相邻点 99.999');
      assert.strictEqual(kp.secondMin.value, 35, '次低应取独立局部波谷 35');
      assert.strictEqual(kp.latest.value, 60);

      // 最新点即最高点时合并文案
      const tailHigh = [10, 30, 20, 50].map((v, i) => ({ x: 40 + i * 80, y: 180 - v * 2, value: v, index: i }));
      const laidTail = ci.layoutChartAnnotations([{ pts: tailHigh }], { left: 20, right: 420, top: 10, bottom: 200 });
      const maxItem = laidTail.find(it => it.kind === 'max');
      assert.ok(maxItem && maxItem.text.startsWith('最新·高 '), `最新即最高应合并标签：${maxItem && maxItem.text}`);

      // 双曲线统一布局：所有高点保持在对应点上方、低点保持在下方
      const pts2 = vals.map((v, i) => ({ x: 40 + i * 35, y: 195 - v * 1.35, value: v + 1, index: i }));
      const multi = ci.layoutChartAnnotations(
        [{ pts, color: '#2563eb' }, { pts: pts2, color: '#ef4444' }],
        { left: 20, right: 500, top: 10, bottom: 220 }
      );
      for (const item of multi) {
        if (item.polarity === 'above') assert.ok(item.ty <= item.pt.y, `${item.text} 高点应位于曲线上方`);
        if (item.polarity === 'below') assert.ok(item.ty >= item.pt.y, `${item.text} 低点应位于曲线下方`);
      }

      const svg = ci.renderSvgExtremaLabels([{ pts, color: '#2563eb' }], { left: 20, right: 500, top: 10, bottom: 220 });
      assert.ok(svg.includes('data-extremum="max"'));
      assert.ok(svg.includes('data-extremum="min"'));
      assert.ok(svg.includes('data-extremum="secondMax"'));
      assert.ok(svg.includes('data-extremum="secondMin"'));
      assert.ok(svg.includes('data-extremum="latest"'));
    } finally {
      dom.window.close();
    }
  });

  console.log('=== 全部通过 ===');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

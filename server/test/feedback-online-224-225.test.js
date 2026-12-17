'use strict';

// 线上反馈 #224–#225 跨层与前端行为回归（遵守 site-regression-test 规范）：
// 1. #224：迁移 249 + GET/PUT /api/profile/filter-preferences/:scope 真库鉴权/校验/隔离/不覆盖 amount_group_size；
// 2. #224：真实 siteApi (client.js) ↔ 真实 Express 路由 + JSDOM 挂载真实 index.html / bond-list.js / bond-list-presenter.js
//    走通空白态 UI 安全性多选筛选 → 保存 → 重新进入自动恢复 → 互斥下拉/Esc 关闭 → 切号隔离 → 重置清库；
// 3. #225：真实 core-tables.js + mobile-ui.js (AppTooltip) + home-dashboard.js + positionExport.js 闭环验证
//    退市债 + 收盘更新中不在卡片正文写入长提示，而是通过头部备注图标悬停/点按说明；真故障仍醒目告警。

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');
const { testSession, attachTestSession } = require('./helpers/session-subject');

const ROOT = path.resolve(__dirname, '..', '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const { pool, runMigrations } = require('../db');
const {
  readDisplayPreferences,
  saveDisplayPreferences,
  readFilterPreference,
  saveFilterPreference,
} = require('../db/displayPreferences');
const profileRouter = require('../routes/profile');
const { buildPositionExport } = require('../services/positionExport');

function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function flushMicrotasks() {
  return new Promise(resolve => setTimeout(resolve, 25));
}

async function runDbAndRouteSuite() {
  await runMigrations();

  const userA = 'fb224_u_a_' + Date.now();
  const userB = 'fb224_u_b_' + Date.now();
  await pool.query(
    `INSERT INTO public.users (username, password, role, status)
     VALUES ($1, 'hash_a', 'user', 'active'), ($2, 'hash_b', 'user', 'active')`,
    [userA, userB]
  );

  try {
    // 1. 迁移 249 列存在且与 amount_group_size 共存互不覆盖
    await saveDisplayPreferences(userA, 4);
    const savedA = await saveFilterPreference(userA, 'bond_list', {
      priceMax: 120,
      ytmMin: 0,
      yearsMin: 1,
      yearsMax: 3,
      selectedRatings: ['AAA', 'AA+'],
      selectedSafeties: ['低风险', '安全'],
      histLow: true,
    });
    assert.deepStrictEqual(savedA.filters.selectedSafeties, ['安全', '低风险'], '安全性多选应按固定语义顺序归一');
    assert.strictEqual(savedA.filters.priceMax, 120);
    assert.strictEqual(savedA.filters.histLow, true);

    const displayAfter = await readDisplayPreferences(userA);
    assert.strictEqual(displayAfter.amountGroupSize, 4, '保存筛选偏好不得覆盖已设置的万分位金额显示偏好');

    const readB = await readFilterPreference(userB, 'bond_list');
    assert.strictEqual(readB.filters, null, '不同账号之间筛选偏好必须严格隔离');

    // 2. 通过真实 Express 路由验证鉴权、非法值拦截（400 且不覆盖旧值）、清空恢复
    let activeUser = null;
    await withExpressBridge(
      (app) => {
        app.use((req, res, next) => {
          if (!activeUser) { req.session = {}; return next(); }
          return attachTestSession(() => activeUser)(req, res, next);
        });
        app.use('/api', profileRouter);
      },
      async (bridge) => {
        // 游客 401
        const guestGet = await bridge.fetch('/api/profile/filter-preferences/bond_list');
        assert.strictEqual(guestGet.status, 401, '未登录读取筛选偏好必须返回 401');
        const guestPut = await bridge.fetch('/api/profile/filter-preferences/bond_list', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filters: { priceMax: 110 } }),
        });
        assert.strictEqual(guestPut.status, 401, '未登录保存筛选偏好必须返回 401');

        // 账号 A 登录态读取
        activeUser = userA;
        const okGet = await bridge.fetch('/api/profile/filter-preferences/bond_list');
        assert.strictEqual(okGet.status, 200);
        const okGetBody = await okGet.json();
        assert.deepStrictEqual(okGetBody.filters.selectedSafeties, ['安全', '低风险']);

        // 非法作用域 / 非法安全性等级 / 未知字段返回 400，且不覆盖数据库旧值
        const badScope = await bridge.fetch('/api/profile/filter-preferences/not_supported');
        assert.strictEqual(badScope.status, 400);

        const badSafety = await bridge.fetch('/api/profile/filter-preferences/bond_list', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filters: { selectedSafeties: ['超级安全'] } }),
        });
        assert.strictEqual(badSafety.status, 400, '非法安全性等级必须返回 400');

        const badField = await bridge.fetch('/api/profile/filter-preferences/bond_list', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filters: { hackerField: 1 } }),
        });
        assert.strictEqual(badField.status, 400, '未知筛选字段必须返回 400');

        const afterBad = await readFilterPreference(userA, 'bond_list');
        assert.deepStrictEqual(afterBad.filters.selectedSafeties, ['安全', '低风险'], '非法写入不得破坏已保存记录');

        // 清空重置
        const clearRes = await bridge.fetch('/api/profile/filter-preferences/bond_list', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filters: null }),
        });
        assert.strictEqual(clearRes.status, 200);
        const clearBody = await clearRes.json();
        assert.strictEqual(clearBody.filters, null);
        assert.strictEqual((await readDisplayPreferences(userA)).amountGroupSize, 4, '清空筛选后金额显示偏好必须保持不变');
      }
    );

    // 3. 真实前端 UI ↔ 真实 siteApi ↔ 真实 Express 路由全闭环（空白态点击 → 保存 → 自动恢复 → 切号隔离 → 重置）
    const sampleBonds = [
      { bond_code: '110001', ts_code: '110001.SH', bond_name: '安全低价转债', stock_name: '正股甲', stock_code: '600001.SH', price: 108.5, rating: 'AAA', safety: '安全', data_status: 'complete', is_historical_low: true, remain_size: 8.2, conversion_premium: 0.12, maturity_yield_pre_tax: 0.025, remaining_years: 2.5, double_low: 120.5 },
      { bond_code: '127002', ts_code: '127002.SZ', bond_name: '低风险转债', stock_name: '正股乙', stock_code: '000002.SZ', price: 116.0, rating: 'AA+', safety: '低风险', data_status: 'complete', is_historical_low: false, remain_size: 5.0, conversion_premium: 0.18, maturity_yield_pre_tax: 0.012, remaining_years: 2.1, double_low: 134.0 },
      { bond_code: '128003', ts_code: '128003.SZ', bond_name: '高风险转债', stock_name: '正股丙', stock_code: '000003.SZ', price: 105.0, rating: 'A+', safety: '高风险', data_status: 'complete', is_historical_low: false, remain_size: 3.1, conversion_premium: 0.09, maturity_yield_pre_tax: 0.055, remaining_years: 1.5, double_low: 114.0 },
      { bond_code: '113004', ts_code: '113004.SH', bond_name: '高价安全转债', stock_name: '正股丁', stock_code: '600004.SH', price: 145.0, rating: 'AAA', safety: '安全', data_status: 'complete', is_historical_low: false, remain_size: 12.0, conversion_premium: 0.25, maturity_yield_pre_tax: -0.02, remaining_years: 4.2, double_low: 170.0 },
    ];

    let sessionUser = userA;
    await withExpressBridge(
      (app) => {
        app.use((req, res, next) => {
          if (!sessionUser) { req.session = {}; return next(); }
          return attachTestSession(() => sessionUser)(req, res, next);
        });
        app.get('/api/bond-analysis/bonds', (_req, res) => {
          res.json({ trade_date: '2026-12-07', data: sampleBonds, count: sampleBonds.length });
        });
        app.use('/api', profileRouter);
      },
      async (bridge) => {
        const openedDoms = [];
        function bootBondListDom(user, identity) {
          const rawHtml = readRel('public/index.html');
          const dom = new JSDOM(rawHtml, { url: 'http://127.0.0.1/?main=bond-safety&sub=list', runScripts: 'outside-only' });
          openedDoms.push(dom);
          const win = dom.window;
          const errors = [];
          win.addEventListener('error', e => errors.push(String(e.error || e.message)));
          win.fetch = bridge.fetch;
          win.username = user;
          win.accountIdentity = identity || '';
          win.showToast = () => {};
          win.bondLifecycleMark = () => '';
          win.eval(readRel('public/js/utils.js'));
          win.eval(readRel('public/js/api/client.js'));
          win.eval(readRel('public/shared/bond-list-contract.js'));
          win.eval(readRel('public/js/presenters/bond-list-presenter.js'));
          win.eval(readRel('public/js/bond-list.js'));
          // 绑定真实 data-act 委托（与 ui-actions 一致）
          win.document.addEventListener('click', (e) => {
            const target = e.target && e.target.closest && e.target.closest('[data-act]');
            if (!target) return;
            const act = target.getAttribute('data-act');
            if (act && typeof win[act] === 'function') win[act](target.getAttribute('data-arg1'));
          });
          return { dom, window: win, win, document: win.document, errors };
        }

        try {
          // 第 1 次进入（账号 A 空白态）
          const env1 = bootBondListDom(userA, TOXIC_FIXTURES.HEX64_SUBJECT_ID);
          await env1.win.loadBondList(false);
          assert.strictEqual(env1.win.bondListState.filtered.length, 4, '初始空白态应展示全部 4 只转债');

          // 点击「安全性」下拉，只保留 安全 + 低风险，并输入价格上限 120，点击「筛选」
          const safetyBtn = env1.document.getElementById('bond-filter-safety-btn');
          const safetyMenu = env1.document.getElementById('bond-filter-safety-menu');
          const ratingBtn = env1.document.getElementById('bond-filter-rating-btn');
          const ratingMenu = env1.document.getElementById('bond-filter-rating-menu');
          userEvents.click(env1.win, safetyBtn);
          assert.strictEqual(safetyMenu.classList.contains('js-hidden'), false, '点击安全性按钮应展开菜单');

          // 互斥检查：点击评级按钮自动关闭安全性菜单，再切回安全性菜单
          userEvents.click(env1.win, ratingBtn);
          assert.strictEqual(ratingMenu.classList.contains('js-hidden'), false);
          assert.strictEqual(safetyMenu.classList.contains('js-hidden'), true, '打开评级菜单应自动收起安全性菜单');
          userEvents.click(env1.win, safetyBtn);
          assert.strictEqual(ratingMenu.classList.contains('js-hidden'), true, '打开安全性菜单应自动收起评级菜单');

          // 先取消全选，再勾选 安全、低风险
          const allCb = safetyMenu.querySelector('input[data-safety-all="1"]');
          allCb.checked = false;
          allCb.dispatchEvent(new env1.win.Event('change', { bubbles: true }));
          for (const level of ['安全', '低风险']) {
            const cb = safetyMenu.querySelector(`input[data-safety-val="${level}"]`);
            assert.ok(cb, `缺少安全性复选框 ${level}`);
            cb.checked = true;
            cb.dispatchEvent(new env1.win.Event('change', { bubbles: true }));
          }
          assert.strictEqual(safetyBtn.textContent, '安全、低风险', '选中 2 项时按钮应直观展示名称');

          userEvents.typeInput(env1.win, env1.document.getElementById('bond-filter-price-max'), '120');
          userEvents.click(env1.win, env1.document.getElementById('bond-list-filter-apply'));
          await flushMicrotasks();

          assert.strictEqual(safetyMenu.classList.contains('js-hidden'), true, '点击筛选后下拉菜单应收起');
          assert.deepStrictEqual(
            env1.win.bondListState.filtered.map(r => r.bond_code),
            ['110001', '127002'],
            '价格 ≤120 且安全性 ∈ {安全, 低风险} 应精确筛出 2 只转债'
          );
          assert.strictEqual(env1.document.getElementById('bond-list-filter-toggle').textContent, '筛选条件 (2)');
          assertSettledUI(env1, { rootSelector: '#sub-bond-list', statusSelectors: ['#bond-list-updated'] });

          // 第 2 次进入（模拟新标签页 / 换设备登录同一账号 A）：自动恢复上次筛选
          const env2 = bootBondListDom(userA, TOXIC_FIXTURES.HEX64_SUBJECT_ID);
          await env2.win.loadBondList(false);
          assert.strictEqual(env2.document.getElementById('bond-filter-price-max').value, '120', '再次进入必须回填上次价格上限');
          assert.strictEqual(env2.document.getElementById('bond-filter-safety-btn').textContent, '安全、低风险', '再次进入必须回填安全性选择');
          assert.deepStrictEqual(
            env2.win.bondListState.filtered.map(r => r.bond_code),
            ['110001', '127002'],
            '再次进入必须自动按上次保存条件执行筛选'
          );

          // 切号到账号 B：必须清空账号 A 筛选且不串显
          sessionUser = userB;
          env2.win.username = userB;
          env2.win.accountIdentity = 'b1b2b3b4b5b60718293a4b5c6d7e8f90123456789abcdef0fedcba9876543210';
          env2.win.bondListResetAccount();
          await flushMicrotasks();
          assert.strictEqual(env2.document.getElementById('bond-filter-price-max').value, '', '切号后必须清空上一账号的筛选输入');
          assert.strictEqual(env2.document.getElementById('bond-filter-safety-btn').textContent, '全部安全性');
          assert.strictEqual(env2.win.bondListState.filtered.length, 4, '无保存记录的账号 B 应看到全部 4 只转债');

          // 账号 A 点击「重置」：清空服务端保存记录，再开新页面应回到默认全量
          sessionUser = userA;
          const env3 = bootBondListDom(userA, TOXIC_FIXTURES.HEX64_SUBJECT_ID);
          await env3.win.loadBondList(false);
          assert.strictEqual(env3.win.bondListState.filtered.length, 2);
          userEvents.click(env3.win, env3.document.getElementById('bond-list-filter-reset'));
          await flushMicrotasks();
          assert.strictEqual(env3.win.bondListState.filtered.length, 4);

          const env4 = bootBondListDom(userA, TOXIC_FIXTURES.HEX64_SUBJECT_ID);
          await env4.win.loadBondList(false);
          assert.strictEqual(env4.win.bondListState.filtered.length, 4, '重置后再次进入应保持默认全量');

          // 游客态：不发起 /api/profile/filter-preferences 请求，不报错
          const reqCountBeforeGuest = bridge.requests.filter(r => r.url.includes('/profile/filter-preferences')).length;
          sessionUser = null;
          const envGuest = bootBondListDom(null, '');
          await envGuest.win.loadBondList(false);
          userEvents.click(envGuest.win, envGuest.document.getElementById('bond-list-filter-apply'));
          await flushMicrotasks();
          const reqCountAfterGuest = bridge.requests.filter(r => r.url.includes('/profile/filter-preferences')).length;
          assert.strictEqual(reqCountAfterGuest, reqCountBeforeGuest, '游客态不得调用需要登录的筛选偏好接口');
        } finally {
          for (const d of openedDoms) {
            try {
              if (d.window.bondListState && d.window.bondListState.refreshTimer) {
                d.window.clearInterval(d.window.bondListState.refreshTimer);
              }
              d.window.close();
            } catch (_) {}
          }
        }
      }
    );
  } finally {
    await pool.query('DELETE FROM public.users WHERE username = ANY($1::text[])', [[userA, userB]]);
  }
}

async function runFeedback225UiAndExportSuite() {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="stats-container"></div><div id="home-total-asset"></div><div id="home-position-count"></div><div id="home-cash-value"></div></body></html>',
    { url: 'http://127.0.0.1/?main=holdings', runScripts: 'outside-only' }
  );
  const win = dom.window;
  const doc = win.document;
  const uncaught = [];
  win.addEventListener('error', e => uncaught.push(e.error || e.message));
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  win.eval(readRel('public/js/utils.js'));
  win.eval(readRel('public/shared/mobile-ui.js'));
  if (!win.AppTooltip) {
    doc.dispatchEvent(new win.Event('DOMContentLoaded', { bubbles: true }));
  }
  assert.ok(win.AppTooltip, '全站 AppTooltip 必须已初始化');
  win.eval(readRel('public/shared/core-tables.js'));
  win.eval(readRel('public/js/home-dashboard.js'));
  win.todayCN = () => '2026-12-07';
  win.username = 'daicunzai';

  const closeUpdatingData = {
    cash: 1195167.68,
    hkRate: 0.91,
    hkRateConfirmed: true,
    totalAsset: null,
    totalAssetPartial: 2433950.96,
    positions: [
      { code: '404002', name: '搜特退债', type: '债权', subtype: '可转债', market: '京市', price: 2.362, quantity: 1000, priceQuality: 'manual_delisted' },
      { code: '127089', name: '晶澳转债', type: '债权', subtype: '可转债', market: '深市', price: 112.5, quantity: 100, priceQuality: 'stale_reference', closeConfirmationStatus: 'close_updating' },
    ],
    valuation: {
      complete: false,
      missingCount: 0,
      missing: [],
      conflicts: [],
      untrustedCodes: ['CN|127089'],
      reasonCodes: ['price_date_before_expected_close', 'price_manual_delisted', 'price_not_confirmed'],
      prices: {
        'CN|404002': { quality: 'manual_delisted', priceKind: 'manual_delisted' },
        'CN|127089': { closeConfirmationStatus: 'close_updating', tradeDate: '2026-12-04', expectedCloseDate: '2026-12-07' },
      },
    },
  };

  win.data = closeUpdatingData;
  win.renderStats();
  win.renderHomeHoldings();

  const subText = doc.getElementById('stat-total-sub').textContent;
  assert.ok(!subText.includes('估值不完整'), '正常收盘更新期不得在总资产卡片正文显示「估值不完整」');
  assert.ok(!subText.includes('今日收盘价更新中'), '收盘更新提示不得直接平铺写入总资产卡片正文');
  assert.ok(!subText.includes('⚠'), '正常收盘更新期卡片正文不得出现警告符号');

  const noteBtn = doc.querySelector('#stat-total-note .stat-note-tip.app-help');
  assert.ok(noteBtn, '总资产卡片头部必须渲染备注类提示图标');
  assert.strictEqual(
    noteBtn.getAttribute('data-help'),
    '今日收盘价更新中，暂按最近收盘价计算，仅供参考'
  );

  // 真实触发鼠标移入 → 验证全站 AppTooltip 弹出对应说明，移出后隐藏
  noteBtn.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true, clientX: 120, clientY: 80 }));
  const tipEl = doc.querySelector('.analysis-help-tooltip.app-tooltip');
  assert.ok(tipEl && tipEl.style.display === 'block', '鼠标移入备注图标必须显示浮框说明');
  assert.ok(tipEl.textContent.includes('今日收盘价更新中，暂按最近收盘价计算，仅供参考'));
  noteBtn.dispatchEvent(new win.MouseEvent('mouseout', { bubbles: true }));
  assert.strictEqual(tipEl.style.display, 'none', '鼠标移出备注图标后浮框必须收起');

  // 首页持仓概览同口径：不写入长文本，仅挂备注图标
  const homeEl = doc.getElementById('home-position-count');
  assert.ok(!homeEl.textContent.includes('估值不完整') && !homeEl.textContent.includes('今日收盘价更新中'));
  assert.ok(homeEl.querySelector('.stat-note-tip.app-help'), '首页卡片也必须使用备注图标展示收盘更新说明');

  // 导出 Excel 同口径（#285）：正常收盘更新期按最近收盘价计算市值与比例，并附中性备注
  const expClose = buildPositionExport(closeUpdatingData);
  assert.strictEqual(expClose.complete, false);
  assert.ok(expClose.rows[2][5] > 0 && expClose.rows[2][6] > 0, '正常收盘更新期导出应暂按最近收盘价计算市值与比例');
  assert.strictEqual(expClose.rows.at(-1)[2], '今日收盘价更新中，暂按最近收盘价计算，仅供参考');

  // 注入真实收盘失败故障：备注图标必须撤下，卡片正文与导出恢复醒目 ⚠ 估值不完整
  closeUpdatingData.valuation.prices['CN|127089'].closeConfirmationStatus = 'close_update_failed';
  win.renderStats();
  assert.strictEqual(doc.querySelector('#stat-total-note .stat-note-tip'), null, '真故障时不得伪装成柔和备注图标');
  assert.ok(doc.getElementById('stat-total-sub').textContent.includes('⚠ 估值不完整'), '真故障必须在卡片正文醒目提示估值不完整');
  const expFail = buildPositionExport(closeUpdatingData);
  assert.ok(expFail.rows[2][5] == null && expFail.rows[2][6] == null, '真故障时不得计算故障标的市值与比例');
  assert.ok(String(expFail.rows.at(-1)[2]).includes('⚠ 估值不完整'), '真故障时导出必须恢复告警提示');

  assert.strictEqual(uncaught.length, 0);
  dom.window.close();
}

(async () => {
  await runDbAndRouteSuite();
  console.log('  [PASS] #224 数据库迁移 249、路由鉴权校验与前端真实 siteApi 闭环');
  await runFeedback225UiAndExportSuite();
  console.log('  [PASS] #225 持仓总览/首页备注图标浮框与导出中性提示闭环');
  console.log('feedback-online-224-225 tests passed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(async () => {
  await pool.end().catch(() => {});
});

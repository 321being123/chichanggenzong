// @test-tier: pure
// 12.3 C 前端回归：净值保存使用精简回执；409 区分版本冲突(同步版本重试一次)与基准不完整(不重试)；
// 断网不重放写请求，先查服务端版本与当日记录再更新本地。
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const src = fs.readFileSync('public/shared/core-returns.js', 'utf8');
const code = src.slice(src.indexOf('function applyNavReceiptRow'), src.indexOf('function renderReturnsStats()'));
const TODAY = '2026-10-29';

function boot(responder) {
  const requests = [];
  const toasts = [];
  const perfEvents = [];
  const ctx = {
    currentAccount: 'A', username: 'u', accountIdentity: 'i', dataVersion: 1,
    data: { navHistory: [{ date: '2026-10-28', nav: 1 }], valuation: { complete: true }, totalAssetComplete: true },
    TOTAL_ASSET: 1000,
    todayCN: () => TODAY,
    console, setTimeout, clearTimeout,
    _isFiniteNumber: (v) => typeof v === 'number' && Number.isFinite(v),
    showToast: (m) => toasts.push(String(m)),
    window: {
      SiteTelemetry: {
        trackPerf: (flow, timings, opts) => {
          perfEvents.push({ flow, timings, opts });
        },
      },
    },
    captureSmartImportScope: () => ({ generation: ctx.generation }),
    isSmartImportScopeCurrent: (s) => s.generation === ctx.generation,
    generation: 0,
    syncCalls: [],
    syncDataVersions: (d, opts) => {
      ctx.syncCalls.push({ d: d, opts: opts });
      if (!d) return;
      if (typeof d.version === 'number') ctx.dataVersion = d.version;
    },
  };
  ctx.window.siteApi = {
    requestRaw: async (url, opts) => {
      if (String(url).startsWith('/api/nav/attribution/')) {
        return { response: { ok: true, status: 200, json: async () => ({ ok: true, attribution: { complete: true, currentDate: TODAY, totalChange: 0, previousTotalAsset: 1000 } }) } };
      }
      requests.push({ url, opts });
      return responder(url, opts, requests.length);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, requests, toasts, perfEvents };
}

const jsonResponse = (status, body) => ({ response: { ok: status >= 200 && status < 300, status, json: async () => body } });

(async () => {
  // A. 精简回执成功：请求带 receipt=compact，合并当日行与差量，不依赖完整 data
  {
    const { ctx, requests, toasts, perfEvents } = boot(async (url, opts) => {
      const token = JSON.parse(opts.body).receiptToken;
      return jsonResponse(200, {
        ok: true,
        receipt: {
          status: 'saved', date: TODAY,
          versions: { version: 2, navVersion: 3, posVersion: 1, tradeVersion: 0, cashflowVersion: 0 },
          row: { date: TODAY, nav: 1.1, totalAsset: 1100, invested: 1000, hkRate: 0.9, diagnostics: { receiptToken: token } },
          valuationComplete: true, totalAssetComplete: true,
          performanceHistory: [{ date: TODAY, nav: 1.1 }],
          navReturnTotals: { [TODAY]: 1100 },
        },
      });
    });
    await ctx.recordNav();
    assert.strictEqual(JSON.parse(requests[0].opts.body).receipt, 'compact', '必须请求精简回执');
    assert.strictEqual(ctx.syncCalls[0].opts.syncData, true);
    assert.strictEqual(ctx.syncCalls[0].opts.scope, 'nav', '净值回执只允许同步净值相关版本，不得伪装其它数据集已同步');
    assert.strictEqual(ctx.data.navHistory.length, 2, '必须把当日净值合并进历史');
    assert.strictEqual(ctx.data.navHistory[1].date, TODAY);
    assert.strictEqual(ctx.data.navHistory[1].nav, 1.1);
    assert.strictEqual(ctx.dataVersion, 2, '必须应用回执版本号');
    assert.strictEqual(ctx.data.totalAsset, 1100);
    assert.strictEqual(ctx.TOTAL_ASSET, 1100);
    assert.deepStrictEqual(ctx.data.navReturnTotals, { [TODAY]: 1100 });
    assert.strictEqual(ctx.data.performanceHistory.length, 1);
    assert.ok(!toasts.some((t) => t.indexOf('失败') >= 0));
    assert.strictEqual(perfEvents.length, 1, '正常保存必须上报 1 次 perf_timing');
    assert.strictEqual(perfEvents[0].opts.outcome, 'ok');
    assert.ok(perfEvents[0].timings.intent_to_confirmed !== undefined);
  }

  // B. 版本冲突：只同步总版本供重试，不把其它数据集版本伪装成已同步；重试回执必须带本次操作标识
  {
    let putCount = 0;
    const { ctx, requests, perfEvents } = boot(async (url, opts) => {
      if (url.startsWith('/api/nav/')) {
        putCount++;
        if (putCount === 1) return jsonResponse(409, { error: '数据已在其他窗口被修改，请刷新页面后重试', code: 'VERSION_CONFLICT' });
        const token = JSON.parse(opts.body).receiptToken;
        return jsonResponse(200, { ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 6, cashflowVersion: 1 }, row: { date: TODAY, nav: 1.2, totalAsset: 1200, diagnostics: { receiptToken: token } }, totalAssetComplete: true } });
      }
      return jsonResponse(200, { version: 5, cashflowVersion: 1, tradeVersion: 2 });
    });
    await ctx.recordNav();
    assert.strictEqual(requests.length, 3, '版本冲突应 1 次保存 + 1 次摘要同步 + 1 次重试');
    assert.ok(requests[1].url.indexOf('scope=summary') >= 0, '同步版本应使用轻量摘要而不是完整账户');
    assert.strictEqual(putCount, 2, '最多重试一次');
    assert.strictEqual(ctx.data.navHistory.length, 2);
    assert.strictEqual(ctx.syncCalls[0].d.version, 5);
    assert.strictEqual(ctx.syncCalls[0].d.cashflowVersion, undefined, '409 摘要同步只能取总版本，不能把未加载的现金流/交易版本写进页面');
    assert.strictEqual(ctx.syncCalls[1].opts.syncData, true);
    assert.strictEqual(ctx.syncCalls[1].opts.scope, 'nav');
    assert.strictEqual(perfEvents.length, 1, '版本冲突重试成功整次意图必须精确上报 1 次');
    assert.strictEqual(perfEvents[0].opts.outcome, 'ok');
  }

  // G. 正常回执混入其他窗口数据（操作标识不是本次）：明确待核对，不应用任何版本/净值/业绩字段
  {
    const { ctx, toasts, perfEvents } = boot(async () => jsonResponse(200, {
      ok: true,
      receipt: {
        status: 'saved', date: TODAY,
        versions: { version: 9, navVersion: 5 },
        row: { date: TODAY, nav: 7.77, totalAsset: 777, diagnostics: { receiptToken: 'other-window-token-999' } },
        totalAssetComplete: true,
        performanceHistory: [{ date: TODAY, nav: 7.77 }],
      },
    }));
    ctx.data.totalAsset = 100;
    ctx.TOTAL_ASSET = 100;
    ctx.dataVersion = 8;
    await ctx.recordNav();
    assert.strictEqual(ctx.data.totalAsset, 100, '混入的其它操作回执不得覆盖当前资产');
    assert.strictEqual(ctx.data.navHistory.length, 1, '不得把不属于本次操作的净值行合并进来');
    assert.strictEqual(ctx.dataVersion, 8, '不得应用不属于本次操作的版本号');
    assert.ok(toasts.some((t) => t.indexOf('回执不属于本次操作') >= 0), '必须明确提示结果待核对');
    assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0 || t.indexOf('已核对') >= 0), '不得提示保存成功');
    assert.strictEqual(perfEvents.length, 1, '回执标识不符必须上报 1 次 rejected');
    assert.strictEqual(perfEvents[0].opts.outcome, 'rejected');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }

  // C. 基准不完整：展示缺口，不重试、不同步版本
  {
    const { ctx, requests, toasts, perfEvents } = boot(async () => jsonResponse(409, { error: '首页资产基准不完整，未写入净值：missing_nav_basis', code: 'NAV_BASIS_INCOMPLETE' }));
    await ctx.recordNav();
    assert.strictEqual(requests.length, 1, '基准不完整不得自动重试或额外拉取');
    assert.ok(toasts.some((t) => t.indexOf('基准不完整') >= 0), '必须明确展示基准缺口');
    assert.strictEqual(perfEvents.length, 1, '基准拒绝必须上报 1 次 rejected');
    assert.strictEqual(perfEvents[0].opts.outcome, 'rejected');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }

  // D. 断网：禁止重放写请求；只有回执携带本次操作标识才确认已保存并更新本地
  {
    let issuedToken = '';
    const { ctx, requests, toasts, perfEvents } = boot(async (url, opts, n) => {
      if (n === 1) {
        issuedToken = JSON.parse(opts.body).receiptToken;
        assert.ok(issuedToken, '保存请求必须携带本次操作标识');
        return { error: '网络异常', status: 0 };
      }
      return jsonResponse(200, {
        ok: true,
        receipt: { status: 'present', row: { date: TODAY, nav: 1.3, totalAsset: 1300, diagnostics: { receiptToken: issuedToken } }, versions: { version: 3 } },
      });
    });
    await ctx.recordNav();
    assert.strictEqual(requests.length, 2, '断网后只做一次回执核对，不重放 PUT');
    assert.ok(requests[1].url.indexOf('/api/accounts/') >= 0 && requests[1].url.indexOf('/nav/' + TODAY) >= 0, '必须查询当日净值回执');
    assert.strictEqual(ctx.data.navHistory.length, 2, '确认本次已保存后合并当日净值');
    assert.strictEqual(ctx.data.totalAsset, 1300);
    assert.ok(toasts.some((t) => t.indexOf('已核对本次今日净值已保存') >= 0));
    assert.strictEqual(perfEvents.length, 1, '断网核对确认已保存必须上报 1 次 ok');
    assert.strictEqual(perfEvents[0].opts.outcome, 'ok');
    assert.ok(perfEvents[0].timings.intent_to_confirmed !== undefined);
  }

  // E. 断网且回执服务端无当日记录：如实提示尚未确认写入，不重放
  {
    const { ctx, requests, toasts, perfEvents } = boot(async (url, opts, n) => {
      if (n === 1) return { error: '网络异常', status: 0 };
      return jsonResponse(200, { ok: true, receipt: { status: 'absent', row: null, versions: { version: 3 } } });
    });
    await ctx.recordNav();
    assert.strictEqual(requests.length, 2);
    assert.ok(toasts.some((t) => t.indexOf('无法确认本次保存结果') >= 0), '无当日记录必须如实提示待核对');
    assert.strictEqual(perfEvents.length, 1, '断网核对无记录必须上报 1 次 error');
    assert.strictEqual(perfEvents[0].opts.outcome, 'error');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }

  // F. 断网但当天已有旧净值记录（操作标识不匹配）：不得提示成功，也不得用旧记录覆盖当前资产显示
  {
    const { ctx, toasts, perfEvents } = boot(async (url, opts, n) => {
      if (n === 1) return { error: '网络异常', status: 0 };
      return jsonResponse(200, {
        ok: true,
        receipt: { status: 'present', row: { date: TODAY, nav: 0.99, totalAsset: 990, diagnostics: { receiptToken: 'older-save-token-1' } }, versions: { version: 7, navVersion: 4 } },
      });
    });
    ctx.data.totalAsset = 1080;
    ctx.TOTAL_ASSET = 1080;
    ctx.dataVersion = 7;
    await ctx.recordNav();
    assert.strictEqual(ctx.data.totalAsset, 1080, '未确认本次提交前不得回退当前资产显示');
    assert.strictEqual(ctx.TOTAL_ASSET, 1080);
    assert.strictEqual(ctx.data.navHistory.length, 1, '不得把旧当日记录当成本次结果合并');
    assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), '不得提示保存成功');
    assert.ok(toasts.some((t) => t.indexOf('无法确认本次保存结果') >= 0), '必须保持待核对提示');
    assert.strictEqual(perfEvents.length, 1, '断网旧回执必须上报 1 次 rejected');
    assert.strictEqual(perfEvents[0].opts.outcome, 'rejected');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }

  // H. 首次保存（无历史净值）断网核对确认：业绩历史也必须补上当天行，收益区不得显示无记录
  {
    let issuedToken = '';
    const { ctx, toasts, perfEvents } = boot(async (url, opts, n) => {
      if (n === 1) {
        issuedToken = JSON.parse(opts.body).receiptToken;
        return { error: '网络异常', status: 0 };
      }
      return jsonResponse(200, {
        ok: true,
        receipt: {
          status: 'present', versions: { version: 1, navVersion: 1 },
          row: { date: TODAY, nav: 1, totalAsset: 1000, diagnostics: { receiptToken: issuedToken } },
        },
      });
    });
    ctx.data = { navHistory: [], performanceHistory: [], cashFlows: [], totalAssetComplete: true, totalAsset: 1000 };
    await ctx.recordNav();
    assert.ok(toasts.some((t) => t.indexOf('已核对本次今日净值已保存') >= 0));
    assert.strictEqual(ctx.data.navHistory.length, 1, '断网确认后净值历史必须有当天记录');
    assert.ok(Array.isArray(ctx.data.performanceHistory) && ctx.data.performanceHistory.length === 1,
      '断网确认后业绩历史必须同步当天记录，不能为 0 条');
    assert.strictEqual(ctx.data.performanceHistory[0].date, TODAY);
    assert.strictEqual(ctx.data.performanceHistory[0].nav, 1);
    assert.strictEqual(perfEvents.length, 1, '首次保存断网核对确认必须上报 1 次 ok');
    assert.strictEqual(perfEvents[0].opts.outcome, 'ok');
  }

  // I. 断网且核对接口也无响应：上报 1 次 error，不得计为成功
  {
    const { ctx, perfEvents } = boot(async () => ({ error: '网络异常', status: 0 }));
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, '断网核对无响应必须上报 1 次 error');
    assert.strictEqual(perfEvents[0].opts.outcome, 'error');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }

  // J. F-07 第四轮：切号中止（PUT 前、断网核对前、409 摘要补读前）与 HTTP 200 损坏/空响应均精确上报 1 次非成功事件
  {
    // J1: PUT 返回前切换账户
    const { ctx, perfEvents } = boot(async () => {
      ctx.currentAccount = 'B';
      return jsonResponse(200, { ok: true, receipt: { status: 'saved', row: { date: TODAY, nav: 1.1 } } });
    });
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, 'PUT 返回前切号必须上报 1 次 aborted');
    assert.strictEqual(perfEvents[0].opts.outcome, 'aborted');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }
  {
    // J2: 断网核对 GET 返回前切换账户
    const { ctx, perfEvents } = boot(async (url, opts, n) => {
      if (n === 1) return { error: '网络异常', status: 0 };
      ctx.currentAccount = 'B';
      return jsonResponse(200, { ok: true, receipt: { status: 'absent', row: null } });
    });
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, '断网核对返回前切号必须上报 1 次 aborted');
    assert.strictEqual(perfEvents[0].opts.outcome, 'aborted');
  }
  {
    // J3: 409 版本冲突摘要补读返回前切换账户
    const { ctx, perfEvents } = boot(async (url) => {
      if (url.startsWith('/api/nav/')) return jsonResponse(409, { error: '其他窗口', code: 'VERSION_CONFLICT' });
      ctx.currentAccount = 'B';
      return jsonResponse(200, { version: 9 });
    });
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, '409 摘要补读返回前切号必须上报 1 次 aborted');
    assert.strictEqual(perfEvents[0].opts.outcome, 'aborted');
  }
  {
    // J4: HTTP 200 返回损坏 JSON
    const { ctx, perfEvents } = boot(async () => ({
      response: { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } },
    }));
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, 'HTTP 200 损坏 JSON 必须上报 1 次 error');
    assert.strictEqual(perfEvents[0].opts.outcome, 'error');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }
  {
    // J5: HTTP 200 返回空对象 {}
    const { ctx, perfEvents } = boot(async () => jsonResponse(200, {}));
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, 'HTTP 200 空对象必须上报 1 次 error');
    assert.strictEqual(perfEvents[0].opts.outcome, 'error');
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined);
  }

  // K. F-07 第五轮：全部结构不完整/错日/null净值/空data/失败态带行回执均不得改动原页面或计为 ok
  const invalidPayloads = [
    { label: 'K1_empty_receipt', body: { ok: true, receipt: {} }, expectedOutcome: 'error' },
    { label: 'K2_saved_no_row', body: { ok: true, receipt: { status: 'saved', versions: { version: 9 } } }, expectedOutcome: 'error' },
    { label: 'K3_empty_data', body: { ok: true, data: {} }, expectedOutcome: 'error' },
    { label: 'K4_data_only_yesterday', body: { ok: true, data: { navHistory: [{ date: '2026-10-28', nav: 1.5 }] } }, expectedOutcome: 'error' },
    { label: 'K5_receipt_yesterday_token_ok', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, row: { date: '2026-10-28', nav: 1.1, diagnostics: { receiptToken: tok } } } }), expectedOutcome: 'rejected' },
    { label: 'K6_receipt_nav_null', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, row: { date: TODAY, nav: null, totalAsset: 1000, diagnostics: { receiptToken: tok } } } }), expectedOutcome: 'error' },
    { label: 'K7_receipt_failed_status', makeBody: (tok) => ({ ok: true, receipt: { status: 'failed', date: TODAY, row: { date: TODAY, nav: 1.1, diagnostics: { receiptToken: tok } } } }), expectedOutcome: 'error' },
  ];
  for (const tc of invalidPayloads) {
    const { ctx, perfEvents, toasts } = boot(async (url, opts) => {
      const tok = JSON.parse(opts.body).receiptToken;
      return jsonResponse(200, tc.makeBody ? tc.makeBody(tok) : tc.body);
    });
    ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
    ctx.data.totalAsset = 1000;
    ctx.TOTAL_ASSET = 1000;
    ctx.dataVersion = 1;
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, `${tc.label}: 必须精确上报 1 次`);
    assert.strictEqual(perfEvents[0].opts.outcome, tc.expectedOutcome, `${tc.label}: outcome 应为 ${tc.expectedOutcome}，实际 ${perfEvents[0].opts.outcome}`);
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined, `${tc.label}: 不得上报 intent_to_confirmed`);
    assert.strictEqual(ctx.data.navHistory.length, 1, `${tc.label}: 原净值历史长度不得被破坏`);
    assert.strictEqual(ctx.data.navHistory[0].nav, 1, `${tc.label}: 昨日净值不得被篡改`);
    assert.strictEqual(ctx.dataVersion, 1, `${tc.label}: 版本不得被更新`);
    assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), `${tc.label}: 不得提示已保存`);
  }
  // K8: 断网核对返回 nav=null 与 status='absent' 携带匹配行
  for (const oc of [
    { label: 'K8a_offline_nav_null', make: (tok) => ({ status: 'present', row: { date: TODAY, nav: null, diagnostics: { receiptToken: tok } } }), expected: 'error' },
    { label: 'K8b_offline_absent_with_row', make: (tok) => ({ status: 'absent', row: { date: TODAY, nav: 1.2, diagnostics: { receiptToken: tok } } }), expected: 'error' },
    { label: 'K8c_offline_ok_false', make: (tok) => ({ status: 'present', row: { date: TODAY, nav: 1.2, diagnostics: { receiptToken: tok } } }), envelopeOk: false, expected: 'error' },
  ]) {
    let tok = '';
    const { ctx, perfEvents } = boot(async (url, opts, n) => {
      if (n === 1) { tok = JSON.parse(opts.body).receiptToken; return { error: '网络异常', status: 0 }; }
      return jsonResponse(200, { ok: oc.envelopeOk === false ? false : true, receipt: oc.make(tok) });
    });
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, `${oc.label}: 必须上报 1 次`);
    assert.strictEqual(perfEvents[0].opts.outcome, oc.expected, `${oc.label}: outcome`);
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined, `${oc.label}: 不得含 intent_to_confirmed`);
    assert.strictEqual(ctx.data.navHistory.length, 1, `${oc.label}: 不得合并无效行`);
  }

  // L. F-07 第六轮：skipped_protected 错日/空净值、布尔 true、单元素数组 [1.3]、ok=false 带完整行、旧版完整响应他户 token 均拒绝修改页面
  const r6Invalid = [
    { label: 'L1_protected_yesterday', body: { ok: true, receipt: { status: 'skipped_protected', date: TODAY, versions: { version: 6 }, row: { date: '2026-10-28', nav: 1.6 } } }, expected: 'rejected' },
    { label: 'L2_protected_null_nav', body: { ok: true, receipt: { status: 'skipped_protected', date: TODAY, versions: { version: 6 }, row: { date: TODAY, nav: null } } }, expected: 'error' },
    { label: 'L3_nav_boolean_true', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 6 }, row: { date: TODAY, nav: true, diagnostics: { receiptToken: tok } } } }), expected: 'error' },
    { label: 'L4_nav_array_13', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 6 }, row: { date: TODAY, nav: [1.3], diagnostics: { receiptToken: tok } } } }), expected: 'error' },
    { label: 'L5_ok_false_full_row', makeBody: (tok) => ({ ok: false, receipt: { status: 'saved', date: TODAY, versions: { version: 6 }, row: { date: TODAY, nav: 1.3, diagnostics: { receiptToken: tok } } } }), expected: 'error' },
    { label: 'L6_legacy_other_token', body: { ok: true, data: { version: 7, navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.4, diagnostics: { receiptToken: 'other-op-token' } }] } }, expected: 'rejected' },
    { label: 'L7_protected_rc_date_mismatch', body: { ok: true, receipt: { status: 'skipped_protected', date: '2026-10-28', versions: { version: 6 }, row: { date: TODAY, nav: 1.6 } } }, expected: 'rejected' },
    { label: 'L8_protected_primitive_row', body: { ok: true, receipt: { status: 'skipped_protected', date: TODAY, versions: { version: 6 }, row: 'bad' } }, expected: 'error' },
    { label: 'L9_legacy_payload_other_token', body: { ok: true, data: { version: 7, receiptToken: 'other-op-token', navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.4 }] } }, expected: 'rejected' },
    { label: 'L10_nav_string_non_numeric', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 6 }, row: { date: TODAY, nav: '1.3abc', diagnostics: { receiptToken: tok } } } }), expected: 'error' },
  ];
  for (const tc of r6Invalid) {
    const { ctx, perfEvents, toasts } = boot(async (url, opts) => {
      const tok = JSON.parse(opts.body).receiptToken;
      return jsonResponse(200, tc.makeBody ? tc.makeBody(tok) : tc.body);
    });
    ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
    ctx.data.totalAsset = 1000;
    ctx.TOTAL_ASSET = 1000;
    ctx.dataVersion = 1;
    await ctx.recordNav();
    assert.strictEqual(perfEvents.length, 1, `${tc.label}: 必须上报 1 次`);
    assert.strictEqual(perfEvents[0].opts.outcome, tc.expected, `${tc.label}: outcome 应为 ${tc.expected}，实际 ${perfEvents[0].opts.outcome}`);
    assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined, `${tc.label}: 不得上报 intent_to_confirmed`);
    assert.strictEqual(ctx.data.navHistory.length, 1, `${tc.label}: 原历史条数不变`);
    assert.strictEqual(ctx.data.navHistory[0].nav, 1, `${tc.label}: 昨日净值不得被改写`);
    assert.strictEqual(ctx.dataVersion, 1, `${tc.label}: 版本号不得被推进`);
    assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), `${tc.label}: 不得提示已保存`);
  }

  // M. F-07 第七轮：使用真实 account-bootstrap.js syncDataVersions 验证迟到旧版完整响应（3/3、2/3、同版本新读取代次）
  //    不得覆写页面新值，且较新完整响应（无标识）仍正常应用；同一记录/响应存在矛盾操作标识时三条路径一律拒绝。
  {
    const bootstrapSrc = fs.readFileSync(require('path').join(__dirname, '..', '..', 'public', 'js', 'views', 'account-bootstrap.js'), 'utf8');
    const syncStart = bootstrapSrc.indexOf('function syncDataVersions(');
    const syncEnd = bootstrapSrc.indexOf('\n// 阶段二局部接口公用：从 API 返回的 data 对象刷新内存数据', syncStart);
    assert.ok(syncStart > 0 && syncEnd > syncStart, '未能定位真实 syncDataVersions');
    const realSyncSrc = bootstrapSrc.slice(syncStart, syncEnd);

    const bootWithRealSync = (handler) => {
      const env = boot(handler);
      vm.runInContext(realSyncSrc, env.ctx);
      return env;
    };

    // M1–M3：迟到的旧版完整响应（3/3、2/3、含匹配 token 与无 token）不得改写页面 1.9 / 1900 / 业绩 1.9
    for (const tc of [
      { label: 'M1_legacy_stale_3_3_with_tok', pageV: 3, pageNavV: 3, withTok: true },
      { label: 'M2_legacy_stale_2_3_with_tok', pageV: 2, pageNavV: 3, withTok: true },
      { label: 'M3_legacy_stale_3_3_no_tok', pageV: 3, pageNavV: 3, withTok: false },
    ]) {
      let saveCalls = 0;
      const { ctx, perfEvents, toasts } = bootWithRealSync(async (url, opts) => {
        saveCalls += 1;
        const tok = JSON.parse(opts.body).receiptToken;
        // 模拟保存请求在途期间页面已落入更新读取（1.9 / 1900 / 业绩 1.9）
        ctx.dataVersion = tc.pageV;
        ctx.dataNavVersion = tc.pageNavV;
        ctx.data.version = tc.pageV;
        ctx.data.navVersion = tc.pageNavV;
        ctx.dataStateSeq = 5;
        ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.9, totalAsset: 1900 }];
        ctx.data.performanceHistory = [{ date: TODAY, nav: 1.9 }];
        ctx.data.totalAsset = 1900;
        ctx.TOTAL_ASSET = 1900;
        const todayRow = tc.withTok ? { date: TODAY, nav: 1.2, totalAsset: 1200, diagnostics: { receiptToken: tok } } : { date: TODAY, nav: 1.2, totalAsset: 1200 };
        return jsonResponse(200, {
          ok: true,
          data: {
            version: 2,
            navVersion: 2,
            navHistory: [{ date: '2026-10-28', nav: 1 }, todayRow],
            performanceHistory: [{ date: TODAY, nav: 1.2 }],
            totalAsset: 1200,
          },
        });
      });
      ctx.dataVersion = 1;
      ctx.dataNavVersion = 1;
      ctx.data.version = 1;
      ctx.data.navVersion = 1;
      ctx.dataStateSeq = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      ctx.data.totalAsset = 1000;
      ctx.TOTAL_ASSET = 1000;
      await ctx.recordNav();
      assert.strictEqual(saveCalls, 1, `${tc.label}: 严禁重放写请求`);
      assert.strictEqual(perfEvents.length, 1, `${tc.label}: 必须上报 1 次`);
      assert.strictEqual(perfEvents[0].opts.outcome, 'stale', `${tc.label}: outcome 必须为 stale`);
      assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined, `${tc.label}: 不得上报 intent_to_confirmed`);
      assert.strictEqual(ctx.data.version, tc.pageV, `${tc.label}: 总版本保持不变`);
      assert.strictEqual(ctx.data.navVersion, tc.pageNavV, `${tc.label}: 净值版本保持不变`);
      assert.strictEqual(ctx.data.navHistory.find((r) => r.date === TODAY).nav, 1.9, `${tc.label}: 今日净值不得退回 1.2`);
      assert.strictEqual(ctx.data.totalAsset, 1900, `${tc.label}: 总资产不得退回 1200`);
      assert.strictEqual(ctx.TOTAL_ASSET, 1900, `${tc.label}: TOTAL_ASSET 不得退回 1200`);
      assert.strictEqual(ctx.data.performanceHistory[0].nav, 1.9, `${tc.label}: 业绩净值不得退回 1.2`);
      assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), `${tc.label}: 不得提示已保存`);
    }

    // M4：同版本但保存期间已有更新读取落页（dataStateSeq 前进）→ 旧版完整响应亦必须判 stale，不覆盖页面新值
    {
      const { ctx, perfEvents } = bootWithRealSync(async () => {
        ctx.dataStateSeq = 2;
        ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.9, totalAsset: 1900 }];
        ctx.data.performanceHistory = [{ date: TODAY, nav: 1.9 }];
        ctx.data.totalAsset = 1900;
        ctx.TOTAL_ASSET = 1900;
        return jsonResponse(200, {
          ok: true,
          data: {
            version: 2,
            navVersion: 2,
            navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.2, totalAsset: 1200 }],
            performanceHistory: [{ date: TODAY, nav: 1.2 }],
            totalAsset: 1200,
          },
        });
      });
      ctx.dataVersion = 2; ctx.dataNavVersion = 2; ctx.data.version = 2; ctx.data.navVersion = 2; ctx.dataStateSeq = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      await ctx.recordNav();
      assert.strictEqual(perfEvents.length, 1);
      assert.strictEqual(perfEvents[0].opts.outcome, 'stale', 'M4: 读取代次前进时旧版整包必须判 stale');
      assert.strictEqual(ctx.data.totalAsset, 1900);
      assert.strictEqual(ctx.data.performanceHistory[0].nav, 1.9);
    }

    // M5：合法较新的旧版完整响应（1/1 -> 2/2，无标识，无并发新读取）仍正常应用
    {
      const { ctx, perfEvents } = bootWithRealSync(async () => jsonResponse(200, {
        ok: true,
        data: {
          version: 2,
          navVersion: 2,
          navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.2, totalAsset: 1200 }],
          performanceHistory: [{ date: TODAY, nav: 1.2 }],
          totalAsset: 1200,
        },
      }));
      ctx.dataVersion = 1; ctx.dataNavVersion = 1; ctx.data.version = 1; ctx.data.navVersion = 1; ctx.dataStateSeq = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      ctx.data.totalAsset = 1000; ctx.TOTAL_ASSET = 1000;
      await ctx.recordNav();
      assert.strictEqual(perfEvents.length, 1);
      assert.strictEqual(perfEvents[0].opts.outcome, 'ok', 'M5: 合法较新完整响应必须正常生效');
      assert.strictEqual(ctx.data.version, 2);
      assert.strictEqual(ctx.data.navVersion, 2);
      assert.strictEqual(ctx.data.totalAsset, 1200);
      assert.strictEqual(ctx.data.navHistory.find((r) => r.date === TODAY).nav, 1.2);
    }

    // M6–M11：同一记录/响应存在矛盾操作标识（diagnostics.receiptToken vs 顶层 row.receiptToken / rc.receiptToken）
    //         三条路径（精简保存、断网核对、旧版完整响应）正反组合一律拒绝并保持原页面与版本不变
    const conflictCases = [
      { label: 'M6_compact_diag_ok_top_other', mode: 'normal', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 6, navVersion: 6 }, row: { date: TODAY, nav: 1.4, receiptToken: 'other-op', diagnostics: { receiptToken: tok } } } }) },
      { label: 'M7_compact_diag_other_top_ok', mode: 'normal', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 6, navVersion: 6 }, row: { date: TODAY, nav: 1.4, receiptToken: tok, diagnostics: { receiptToken: 'other-op' } } } }) },
      { label: 'M8_compact_rc_top_other_row_diag_ok', mode: 'normal', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, receiptToken: 'other-op', versions: { version: 6, navVersion: 6 }, row: { date: TODAY, nav: 1.4, diagnostics: { receiptToken: tok } } } }) },
      { label: 'M9_offline_diag_ok_top_other', mode: 'offline', makeBody: (tok) => ({ ok: true, receipt: { status: 'present', date: TODAY, versions: { version: 6, navVersion: 6 }, row: { date: TODAY, nav: 1.4, receiptToken: 'other-op', diagnostics: { receiptToken: tok } } } }) },
      { label: 'M10_legacy_diag_ok_top_other', mode: 'normal', makeBody: (tok) => ({ ok: true, data: { version: 6, navVersion: 6, navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.4, receiptToken: 'other-op', diagnostics: { receiptToken: tok } }] } }) },
      { label: 'M11_legacy_diag_other_top_ok', mode: 'normal', makeBody: (tok) => ({ ok: true, data: { version: 6, navVersion: 6, navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.4, receiptToken: tok, diagnostics: { receiptToken: 'other-op' } }] } }) },
      { label: 'M12_protected_row_conflicting_tok', mode: 'normal', makeBody: (tok) => ({ ok: true, receipt: { status: 'skipped_protected', date: TODAY, versions: { version: 6, navVersion: 6 }, row: { date: TODAY, nav: 1.4, receiptToken: 'other-op', diagnostics: { receiptToken: tok } } } }) },
    ];
    for (const tc of conflictCases) {
      let capturedTok = '';
      let putCalls = 0;
      const { ctx, perfEvents, toasts } = bootWithRealSync(async (url, opts) => {
        if (String(url).indexOf('/api/nav/') === 0) {
          putCalls += 1;
          capturedTok = JSON.parse(opts.body).receiptToken;
          if (tc.mode === 'offline') return { response: null, error: 'network down' };
          return jsonResponse(200, tc.makeBody(capturedTok));
        }
        return jsonResponse(200, tc.makeBody(capturedTok));
      });
      ctx.dataVersion = 1; ctx.dataNavVersion = 1; ctx.data.version = 1; ctx.data.navVersion = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      ctx.data.totalAsset = 1000; ctx.TOTAL_ASSET = 1000;
      await ctx.recordNav();
      assert.strictEqual(putCalls, 1, `${tc.label}: 严禁重放写请求`);
      assert.strictEqual(perfEvents.length, 1, `${tc.label}: 必须上报 1 次`);
      assert.strictEqual(perfEvents[0].opts.outcome, 'rejected', `${tc.label}: 矛盾标识必须上报 rejected，实际 ${perfEvents[0].opts.outcome}`);
      assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined, `${tc.label}: 不得上报 intent_to_confirmed`);
      assert.strictEqual(ctx.data.navHistory.length, 1, `${tc.label}: 原历史不得被改动`);
      assert.strictEqual(ctx.data.navHistory[0].nav, 1, `${tc.label}: 昨日净值不变`);
      assert.strictEqual(ctx.data.version, 1, `${tc.label}: 版本不得被推进`);
      assert.strictEqual(ctx.data.navVersion, 1, `${tc.label}: 净值版本不得被推进`);
      assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), `${tc.label}: 不得提示已保存`);
    }

    // N. F-07 第八轮：非字符串标识（如单元素数组 [tok]）严禁隐式强转；旧版缺 performanceHistory/navReturnTotals 不得抹空原值；
    //    断网核对命中 olderVersion 时不得弹出“已保存”误导提示
    for (const tc of [
      { label: 'N1_compact_diag_array_token', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 2, navVersion: 2 }, row: { date: TODAY, nav: 1.2, totalAsset: 1200, diagnostics: { receiptToken: [tok] } } } }) },
      { label: 'N2_compact_top_array_token', makeBody: (tok) => ({ ok: true, receipt: { status: 'saved', date: TODAY, versions: { version: 2, navVersion: 2 }, row: { date: TODAY, nav: 1.2, totalAsset: 1200, receiptToken: [tok] } } }) },
      { label: 'N3_legacy_array_token', makeBody: (tok) => ({ ok: true, data: { version: 2, navVersion: 2, totalAsset: 1200, navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.2, diagnostics: { receiptToken: [tok] } }] } }) },
    ]) {
      const { ctx, perfEvents, toasts } = bootWithRealSync(async (url, opts) => {
        const tok = JSON.parse(opts.body).receiptToken;
        return jsonResponse(200, tc.makeBody(tok));
      });
      ctx.dataVersion = 1; ctx.dataNavVersion = 1; ctx.data.version = 1; ctx.data.navVersion = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      ctx.data.totalAsset = 1000; ctx.TOTAL_ASSET = 1000;
      await ctx.recordNav();
      assert.strictEqual(perfEvents.length, 1, `${tc.label}: 必须上报 1 次`);
      assert.strictEqual(perfEvents[0].opts.outcome, 'rejected', `${tc.label}: 数组标识必须判 rejected`);
      assert.strictEqual(perfEvents[0].timings.intent_to_confirmed, undefined, `${tc.label}: 不得上报成功耗时`);
      assert.strictEqual(ctx.data.version, 1, `${tc.label}: 版本不得被推进`);
      assert.strictEqual(ctx.data.navHistory.length, 1, `${tc.label}: 原历史不变`);
      assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), `${tc.label}: 不得提示已保存`);
    }

    // N4：旧版完整响应省略 performanceHistory 与 navReturnTotals 时，保留页面已有业绩与汇总
    {
      const prevPerf = [{ date: '2026-10-28', nav: 1.0 }];
      const prevTotals = { cumulative: 0.05 };
      const { ctx, perfEvents } = bootWithRealSync(async () => jsonResponse(200, {
        ok: true,
        data: {
          version: 2,
          navVersion: 2,
          totalAsset: 1200,
          navHistory: [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.2, totalAsset: 1200 }],
        },
      }));
      ctx.dataVersion = 1; ctx.dataNavVersion = 1; ctx.data.version = 1; ctx.data.navVersion = 1; ctx.dataStateSeq = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      ctx.data.performanceHistory = prevPerf;
      ctx.data.navReturnTotals = prevTotals;
      ctx.data.totalAsset = 1000; ctx.TOTAL_ASSET = 1000;
      await ctx.recordNav();
      assert.strictEqual(perfEvents.length, 1);
      assert.strictEqual(perfEvents[0].opts.outcome, 'ok');
      assert.deepStrictEqual(ctx.data.performanceHistory, prevPerf, 'N4: 缺 performanceHistory 不得抹空原值');
      assert.deepStrictEqual(ctx.data.navReturnTotals, prevTotals, 'N4: 缺 navReturnTotals 不得抹空原值');
    }

    // N5：断网核对命中 olderVersion 时，数据/版本不变、上报 stale 且不得弹出“已保存”
    {
      let capturedTok = '';
      const { ctx, perfEvents, toasts } = bootWithRealSync(async (url, opts) => {
        if (String(url).indexOf('/api/nav/') === 0) {
          capturedTok = JSON.parse(opts.body).receiptToken;
          return { response: null, error: 'offline' };
        }
        ctx.dataVersion = 3; ctx.dataNavVersion = 3;
        ctx.data.version = 3; ctx.data.navVersion = 3;
        ctx.data.totalAsset = 1900; ctx.TOTAL_ASSET = 1900;
        ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }, { date: TODAY, nav: 1.9, totalAsset: 1900 }];
        return jsonResponse(200, {
          ok: true,
          receipt: {
            status: 'present', date: TODAY, versions: { version: 2, navVersion: 2 },
            row: { date: TODAY, nav: 1.2, totalAsset: 1200, diagnostics: { receiptToken: capturedTok } },
          },
        });
      });
      ctx.dataVersion = 1; ctx.dataNavVersion = 1; ctx.data.version = 1; ctx.data.navVersion = 1;
      ctx.data.navHistory = [{ date: '2026-10-28', nav: 1 }];
      ctx.data.totalAsset = 1000; ctx.TOTAL_ASSET = 1000;
      await ctx.recordNav();
      assert.strictEqual(perfEvents.length, 1);
      assert.strictEqual(perfEvents[0].opts.outcome, 'stale');
      assert.strictEqual(ctx.data.totalAsset, 1900);
      assert.strictEqual(ctx.data.navHistory.find((r) => r.date === TODAY).nav, 1.9);
      assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), 'N5: 断网过期核对不得弹出已保存');
      assert.ok(toasts.some((t) => t.indexOf('未覆盖') >= 0), 'N5: 断网过期核对应提示未覆盖当前显示');
    }
  }

  console.log('nav-compact-receipt-frontend: 精简回执、409 分因、回执归属校验、断网业绩同步与断网核对不重放通过');
})().catch(err => { console.error(err && err.stack || err); process.exit(1); });

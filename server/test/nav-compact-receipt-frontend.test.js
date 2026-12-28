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
  const ctx = {
    currentAccount: 'A', username: 'u', accountIdentity: 'i', dataVersion: 1,
    data: { navHistory: [{ date: '2026-10-28', nav: 1 }], valuation: { complete: true }, totalAssetComplete: true },
    TOTAL_ASSET: 1000,
    todayCN: () => TODAY,
    console, setTimeout, clearTimeout,
    _isFiniteNumber: (v) => typeof v === 'number' && Number.isFinite(v),
    showToast: (m) => toasts.push(String(m)),
    window: {},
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
  return { ctx, requests, toasts };
}

const jsonResponse = (status, body) => ({ response: { ok: status >= 200 && status < 300, status, json: async () => body } });

(async () => {
  // A. 精简回执成功：请求带 receipt=compact，合并当日行与差量，不依赖完整 data
  {
    const { ctx, requests, toasts } = boot(async (url, opts) => {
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
  }

  // B. 版本冲突：只同步总版本供重试，不把其它数据集版本伪装成已同步；重试回执必须带本次操作标识
  {
    let putCount = 0;
    const { ctx, requests } = boot(async (url, opts) => {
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
  }

  // G. 正常回执混入其他窗口数据（操作标识不是本次）：明确待核对，不应用任何版本/净值/业绩字段
  {
    const { ctx, toasts } = boot(async () => jsonResponse(200, {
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
  }

  // C. 基准不完整：展示缺口，不重试、不同步版本
  {
    const { ctx, requests, toasts } = boot(async () => jsonResponse(409, { error: '首页资产基准不完整，未写入净值：missing_nav_basis', code: 'NAV_BASIS_INCOMPLETE' }));
    await ctx.recordNav();
    assert.strictEqual(requests.length, 1, '基准不完整不得自动重试或额外拉取');
    assert.ok(toasts.some((t) => t.indexOf('基准不完整') >= 0), '必须明确展示基准缺口');
  }

  // D. 断网：禁止重放写请求；只有回执携带本次操作标识才确认已保存并更新本地
  {
    let issuedToken = '';
    const { ctx, requests, toasts } = boot(async (url, opts, n) => {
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
  }

  // E. 断网且回执服务端无当日记录：如实提示尚未确认写入，不重放
  {
    const { ctx, requests, toasts } = boot(async (url, opts, n) => {
      if (n === 1) return { error: '网络异常', status: 0 };
      return jsonResponse(200, { ok: true, receipt: { status: 'absent', row: null, versions: { version: 3 } } });
    });
    await ctx.recordNav();
    assert.strictEqual(requests.length, 2);
    assert.ok(toasts.some((t) => t.indexOf('无法确认本次保存结果') >= 0), '无当日记录必须如实提示待核对');
  }

  // F. 断网但当天已有旧净值记录（操作标识不匹配）：不得提示成功，也不得用旧记录覆盖当前资产显示
  {
    const { ctx, toasts } = boot(async (url, opts, n) => {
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
  }

  // H. 首次保存（无历史净值）断网核对确认：业绩历史也必须补上当天行，收益区不得显示无记录
  {
    let issuedToken = '';
    const { ctx, toasts } = boot(async (url, opts, n) => {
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
  }

  console.log('nav-compact-receipt-frontend: 精简回执、409 分因、回执归属校验、断网业绩同步与断网核对不重放通过');
})().catch(err => { console.error(err && err.stack || err); process.exit(1); });

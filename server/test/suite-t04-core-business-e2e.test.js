// @test-tier: pure
'use strict';

/**
 * T04 核心业务完整流程测试（10 个模块，全部加载真实生产路由与领域服务）
 *
 * 严禁在测试内手写模拟账户/课程/反馈 Express 路由冒充回归：
 * 所有路由场景均直接挂载真实 server/routes/*.js，领域场景直接调用真实服务模块；
 * 任一真实路由加载异常或核心规则回归都会直接导致本测试失败。
 */

const assert = require('assert');
const dnsPromises = require('dns').promises;
const accountsRouter = require('../routes/accounts');
const stockSelectionRouter = require('../routes/stockSelection');
const knowledgeRouter = require('../routes/knowledge');
const adminCoursesRouter = require('../routes/adminCourses');
const feedbackRouter = require('../routes/feedback');
const NavMath = require('../../public/shared/nav-math');
const CoreDate = require('../../public/shared/core-date');
const classifyCode = require('../../public/js/code-classify');
const { normalizeAnySecurityCode, computeArbitrageRefReturn } = require('../services/securityHubService');
const { createSuiteTracker } = require('./lib/businessCoverage');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  assertSettledUI,
} = require('./helpers/regression-harness');

/**
 * 精确校验 Express Router 自身是否真正注册了目标 method + path。
 * 防止 router.use(requireLogin) 先行拦截并返回 401 时，路由被误删或改错路径仍假通过。
 */
function assertRouterExposesRoute(router, method, exactPath, label) {
  const m = String(method).toLowerCase();
  const stack = (router && Array.isArray(router.stack)) ? router.stack : [];
  const matched = stack.find((layer) => {
    if (!layer || !layer.route) return false;
    const pathMatches = layer.route.path === exactPath
      || (Array.isArray(layer.route.path) && layer.route.path.includes(exactPath));
    return pathMatches && layer.route.methods && layer.route.methods[m] === true;
  });
  assert.ok(
    matched && Array.isArray(matched.route.stack) && matched.route.stack.length > 0,
    `${label} 必须真实注册 ${method.toUpperCase()} ${exactPath}（禁止仅靠前置 401 中间件假通过）`
  );
  return matched;
}

async function main() {
  const tracker = createSuiteTracker('T04', '核心业务完整流程');

  // 1. 持仓管理：按生产真实前缀 /api 挂载 accounts.js，校验真实路由注册 + 认证拦截
  await tracker.runScenario('holdings_real_accounts_route_auth_and_contract', async () => {
    assert.strictEqual(typeof accountsRouter.canBindPositionChange, 'function', 'accounts 路由必须导出真实 canBindPositionChange');
    assert.strictEqual(typeof accountsRouter.loadAccountWithIntradayQuotes, 'function', 'accounts 路由必须导出真实 loadAccountWithIntradayQuotes');
    assertRouterExposesRoute(accountsRouter, 'GET', '/data/:name', 'accountsRouter');
    await withExpressBridge((app) => {
      app.use('/api', accountsRouter);
    }, async (bridge) => {
      const env = bootFrontendEnv({ scripts: ['public/js/api/client.js'], fetch: bridge.fetch });
      try {
        const res = await env.window.siteApi.get(`/api/data/${TOXIC_FIXTURES.HEX64_ACCOUNT_ID}`);
        assert.ok([401, 403].includes(res.status), `真实 GET /api/data/:name 必须返回 401/403（禁止 404 假通过），实得 HTTP ${res.status}`);
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  // 2. 交易管理：真实 NavMath.cashAt 买卖/手续费/印花税/删除核对
  await tracker.runScenario('trade_buy_sell_edit_delete_cash_balance', async () => {
    const baseData = {
      cashBase: 100000,
      navHistory: [],
      cashFlows: [],
      trades: [
        { date: '2026-12-20', direction: 'buy', code: '600519.SH', amount: 30000, commission: 15, stamp_tax: 0, transfer_fee: 1, other_fee: 0 },
        { date: '2026-12-22', direction: 'sell', code: '600519.SH', amount: 12000, commission: 10, stamp_tax: 6, transfer_fee: 0.5, other_fee: 0 },
      ],
    };
    const cashAfter = NavMath.cashAt(baseData, '2026-12-28');
    assert.strictEqual(cashAfter.incomplete, false);
    assert.strictEqual(cashAfter.value, 81967.5);
    const deleted = { ...baseData, trades: baseData.trades.slice(0, 1) };
    assert.strictEqual(NavMath.cashAt(deleted, '2026-12-28').value, 69984);
  });

  // 3. 净值管理：真实 CoreDate + NavMath 外部转账与跨 UTC 日界
  await tracker.runScenario('nav_chain_with_external_transfer_and_utc_cross_day', async () => {
    const shDay = CoreDate.dateInZone(TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY(), 'Asia/Shanghai');
    assert.strictEqual(shDay, '2026-12-05');
    const nav1 = NavMath.chainNav(1.0, 100000, 150000, 50000);
    assert.strictEqual(Number(nav1.toFixed(6)), 1.0);
    assert.strictEqual(NavMath.isExternalTransfer({ date: '2026-12-25', flow_type: 'external_transfer', amount: 50000, status: 'confirmed' }), true);
  });

  // 4. 港股持仓：真实 code-classify 市场消歧 + 港股缺 CNY 结算保护
  await tracker.runScenario('hk_holdings_disambiguation_and_fx_guard', async () => {
    const cn = classifyCode('000700');
    const hk = classifyCode('00700');
    assert.ok(cn && hk);
    assert.notStrictEqual(cn.market, hk.market);
    const missingCny = NavMath.cashAt({
      cashBase: 100000,
      navHistory: [],
      cashFlows: [],
      trades: [{ date: '2026-12-28', direction: 'buy', market: '港股', amount: 10000, commission: 0 }],
    }, '2026-12-28');
    assert.strictEqual(missingCny.incomplete, true);
  });

  // 5. 收益分析：真实 NavMath 分红/扣税/逆回购估算口径
  await tracker.runScenario('earnings_dividend_and_repo_flow_accounting', async () => {
    const res = NavMath.cashAt({
      cashBase: 50000,
      navHistory: [],
      trades: [],
      cashFlows: [
        { date: '2026-12-26', flow_type: 'dividend', amount: 1000, status: 'confirmed' },
        { date: '2026-12-26', flow_type: 'dividend_tax', amount: -200, status: 'confirmed' },
        { date: '2026-12-27', flow_type: 'repo_interest', amount: 15.5, status: 'estimated' },
        { date: '2026-12-27', flow_type: 'repo_fee', amount: -0.5, status: 'estimated' },
      ],
    }, '2026-12-28');
    assert.strictEqual(res.cashConfirmed, 50800);
    assert.strictEqual(res.cashEstimatedDelta, 15);
    assert.strictEqual(res.value, 50815);
    assert.strictEqual(res.cashIncludesEstimates, true);
  });

  // 6. 股票筛选：按生产真实方法 POST /api/stock-selection/screen 挂载校验（严禁 404 放行！）
  await tracker.runScenario('stock_selection_real_route_mounted_and_validated', async () => {
    assert.ok(stockSelectionRouter && typeof stockSelectionRouter === 'function', 'stockSelection 必须是真实 Express Router');
    assertRouterExposesRoute(stockSelectionRouter, 'POST', '/screen', 'stockSelectionRouter');
    await withExpressBridge((app) => {
      app.use('/api/stock-selection', stockSelectionRouter);
    }, async (bridge) => {
      const env = bootFrontendEnv({ scripts: ['public/js/api/client.js'], fetch: bridge.fetch });
      try {
        const res = await env.window.siteApi.post('/api/stock-selection/screen', { market: 'INVALID' });
        assert.ok([400, 401, 403].includes(res.status), `真实 POST /api/stock-selection/screen 必须返回 400/401/403（禁止 404 假通过），实得 HTTP ${res.status}`);
        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  // 7. 可转债与套利：真实 securityHubService 代码归一与套利预期收益率
  await tracker.runScenario('convertible_bond_and_arbitrage_flow', async () => {
    assert.strictEqual(normalizeAnySecurityCode('110081'), '110081.SH');
    assert.strictEqual(normalizeAnySecurityCode('00700.HK'), '00700.HK');
    assert.strictEqual(computeArbitrageRefReturn({ strategy_type: 'a_cash_offer', target_price: 10, offer_price: 10.5 }), 5);
    assert.strictEqual(computeArbitrageRefReturn({ strategy_type: 'a_share_swap', target_price: 10, swap_ratio: 0.5, ref_price: 22, cash_component: 1 }), 20);
  });

  // 8. 知识分享：真实挂载 server/routes/knowledge.js，在外部 DNS 边界替身避免离线/CI 偶发失败
  await tracker.runScenario('knowledge_real_route_and_validators', async () => {
    const origLookup = dnsPromises.lookup;
    dnsPromises.lookup = async (host) => {
      if (host === 'cunzaitouzi.cn') return [{ address: '110.242.68.66', family: 4 }];
      if (host === 'internal.local') return [{ address: '10.0.0.1', family: 4 }];
      throw new Error(`ENOTFOUND ${host}`);
    };
    try {
      assert.strictEqual(await knowledgeRouter.isSafeUrl('https://cunzaitouzi.cn/article/1'), true, '公网域名应通过 SSRF 校验');
      assert.strictEqual(await knowledgeRouter.isSafeUrl('http://internal.local/secret'), false, '解析到内网 IP 必须被拦截');
      assert.strictEqual(await knowledgeRouter.isSafeUrl('javascript:alert(1)'), false, '非法协议必须被拦截');
    } finally {
      dnsPromises.lookup = origLookup;
    }
    assert.ok(knowledgeRouter.deriveSummary('# 标题\n这是一段正文摘要。').includes('这是一段正文摘要'));
    assertRouterExposesRoute(knowledgeRouter, 'POST', '/articles', 'knowledgeRouter');
    await withExpressBridge((app) => {
      app.use('/api/knowledge', knowledgeRouter);
    }, async (bridge) => {
      const env = bootFrontendEnv({ scripts: ['public/js/api/client.js'], fetch: bridge.fetch });
      try {
        const res = await env.window.siteApi.post('/api/knowledge/articles', { title: '未登录投稿' });
        assert.ok([401, 403].includes(res.status), `真实 POST /api/knowledge/articles 必须返回 401/403，实得 HTTP ${res.status}`);
      } finally {
        env.close();
      }
    });
  });

  // 9. 在线课程：完整经过真实 adminCoursesRouter 全部中间件（含前置 router.use）+ 路由处理链
  await tracker.runScenario('online_course_real_route_auth_guard', async () => {
    assertRouterExposesRoute(adminCoursesRouter, 'POST', '/', 'adminCoursesRouter');
    assertRouterExposesRoute(adminCoursesRouter, 'GET', '/:courseId', 'adminCoursesRouter');
    await withExpressBridge((app) => {
      app.use('/api/admin/courses', adminCoursesRouter);
    }, async (bridge) => {
      const env = bootFrontendEnv({ scripts: ['public/js/api/client.js'], fetch: bridge.fetch });
      try {
        const res = await env.window.siteApi.post('/api/admin/courses', { title: '未登录建课' });
        assert.ok([401, 403].includes(res.status), `真实 POST /api/admin/courses 必须返回 401/403（禁止 404 假通过），实得 HTTP ${res.status}`);
      } finally {
        env.close();
      }
    });

    // F-03：授权请求完整经过 adminCoursesRouter 的所有前置中间件（含 router.use）与真实 POST/GET 处理器，
    // 防止前置中间件注入 HTTP 500 时绕过漏检！
    const { pool } = require('../db');
    const accessControl = require('../services/accessControl');
    const adminCourseService = require('../application/adminCourseService');
    const origQuery = pool.query;
    const origAttachAccess = accessControl.attachAccess;
    const origCreateCourse = adminCourseService.createCourse;
    const origGetDetail = adminCourseService.getAdminCourseDetail;
    const createdCalls = [];
    try {
      pool.query = async (sql, params) => {
        if (/FROM\s+users\s+WHERE\s+username=/i.test(String(sql))) {
          return {
            rows: [{
              username: params[0],
              role: 'admin',
              status: 'active',
              auth_version: 1,
              permissions: ['course.admin_all'],
              subject_identity: 'subj-t04-001',
              analytics_opt_out: false,
              analytics_pref_version: 1,
            }],
          };
        }
        return origQuery.call(pool, sql, params);
      };
      accessControl.attachAccess = async (user) => {
        user.roles = ['admin'];
        user.grantedPermissions = new Set(['course.admin_all']);
        user.roleExpirations = {};
        return user;
      };
      adminCourseService.createCourse = async (user, body) => {
        createdCalls.push({ user: user && user.username, body });
        return { id: 'course-t04-001', title: body.title, status: 'draft' };
      };
      adminCourseService.getAdminCourseDetail = async (_user, courseId) => (
        { id: courseId, title: 'T04 验证课程', status: 'draft' }
      );

      await withExpressBridge((app) => {
        app.use((req, _res, next) => {
          req.session = { user: 't04_admin', subjectId: 'subj-t04-001', authVersion: 1, destroy: () => {} };
          next();
        });
        app.use('/api/admin/courses', adminCoursesRouter);
      }, async (bridge) => {
        const env = bootFrontendEnv({ scripts: ['public/js/api/client.js'], fetch: bridge.fetch });
        try {
          const createRes = await env.window.siteApi.post('/api/admin/courses', { title: 'T04 验证课程' });
          const errDetail = createRes.payload && createRes.payload.error ? ` (${createRes.payload.error})` : '';
          assert.strictEqual(createRes.status, 201, `已授权完整路由链 POST /api/admin/courses 必须返回 HTTP 201，实得 ${createRes.status}${errDetail}`);
          assert.strictEqual(createRes.payload && createRes.payload.id, 'course-t04-001');
          assert.strictEqual(createdCalls.length, 1, '真实 POST / 必须调用 adminCourseService.createCourse');
          assert.strictEqual(createdCalls[0].body.title, 'T04 验证课程');

          const getRes = await env.window.siteApi.get('/api/admin/courses/course-t04-001');
          assert.strictEqual(getRes.status, 200, `已授权完整路由链 GET /api/admin/courses/:courseId 必须返回 HTTP 200，实得 ${getRes.status}`);
          assert.strictEqual(getRes.payload && getRes.payload.id, 'course-t04-001');
        } finally {
          env.close();
        }
      });
    } finally {
      pool.query = origQuery;
      accessControl.attachAccess = origAttachAccess;
      adminCourseService.createCourse = origCreateCourse;
      adminCourseService.getAdminCourseDetail = origGetDetail;
    }
  });

  // 10. 反馈系统：真实挂载 server/routes/feedback.js 并验证未登录写入拦截
  await tracker.runScenario('feedback_real_route_auth_guard', async () => {
    assert.ok(typeof feedbackRouter.createLimiter === 'function', 'feedback 必须导出真实限流器');
    assertRouterExposesRoute(feedbackRouter, 'POST', '/', 'feedbackRouter');
    await withExpressBridge((app) => {
      app.use('/api/feedback', feedbackRouter);
    }, async (bridge) => {
      const env = bootFrontendEnv({ scripts: ['public/js/api/client.js'], fetch: bridge.fetch });
      try {
        const res = await env.window.siteApi.post('/api/feedback', { title: '未登录提交' });
        assert.ok([401, 403].includes(res.status), `真实 feedback 提交接口必须拒绝未登录，实得 HTTP ${res.status}`);
      } finally {
        env.close();
      }
    });
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

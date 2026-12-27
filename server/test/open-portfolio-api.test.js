// ========== 本人持仓开放 API 与统一持仓导出跨层接缝回归（零数据库） ==========
// 覆盖：M01 通用密钥契约（旧调用不扩权）、M02 账户授权校验、M03 个人中心 UI 分组与显式确认、
//       M04 Bearer-only 路由与 TOCTOU 二次复核、M05 网页 Excel 与 API 逐行一致及脱敏白名单、
//       M06 估值状态（complete/provisional/incomplete）与毒性边界夹具。
'use strict';

const assert = require('assert');
const express = require('express');
const tokenContract = require('../domain/apiTokenContract');
const legacyContract = require('../domain/openKnowledgeContract');
const {
  buildStructuredPositionExport,
  buildPositionExport,
  formatHoldingsApiPayload,
} = require('../services/positionExport');
const openPortfolioService = require('../application/openPortfolioService');
const openPortfolioRouter = require('../routes/openPortfolio');
const apiTokenService = require('../application/apiTokenService');
const { csrfMiddleware } = require('../middleware/security');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

const results = [];
async function run(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
    console.log('  [PASS] ' + name);
  } catch (e) {
    results.push(['FAIL', name + ' :: ' + (e && e.message ? e.message : String(e))]);
    console.log('  [FAIL] ' + name + ' :: ' + (e && e.message ? e.message : String(e)));
  }
}

function makeSampleAccountData(overrides = {}) {
  const crossUtcDay = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY().toISOString();
  return Object.assign({
    positions: [
      { id: 101, instrument_id: 1, code: '000700', name: '平安同形A股', price: 10.5, quantity: 100, cost: 9.0, note: '绝密备注A', type: '股权', subtype: '股票', market: 'A', priceQuality: 'confirmed' },
      { id: 102, instrument_id: 1, code: '000700', name: '平安同形A股', price: 10.5, quantity: 200, cost: 9.5, note: '绝密备注B', type: '股权', subtype: '股票', market: 'A', priceQuality: 'confirmed' },
      { id: 103, instrument_id: 2, code: '00700', name: '腾讯控股', price: 400, quantity: 10, cost: 350, note: '港股备注', type: '股权', subtype: '股票', market: '港股', priceQuality: 'confirmed' },
      { id: 104, instrument_id: 3, code: '127089', name: '晶澳转债', price: 83.22, quantity: 50, cost: 90, note: '转债备注', type: '债权', subtype: '可转债', market: 'A', priceQuality: 'confirmed' },
      { id: 105, instrument_id: 4, code: '110001', name: '退市转债', price: 25.5, quantity: 10, cost: 80, note: '退市备注', type: '债权', subtype: '可转债', market: 'A', priceQuality: 'manual_delisted' },
      { id: 106, instrument_id: 5, code: '600000', name: '零仓位已清', price: 10, quantity: 0, cost: 8, note: '已清', type: '股权', subtype: '股票', market: 'A', priceQuality: 'confirmed' },
    ],
    trades: [{ id: 999, code: '000700', direction: 'buy', amount: 1050 }],
    cash: -120.45,
    hkRate: 0.9,
    hkRateConfirmed: true,
    hkRateDate: '2026-12-25',
    totalAsset: 11066 + (-120.45),
    valuation: {
      complete: true,
      asOf: '2026-12-25',
      expectedCloseDates: { A: '2026-12-25', HK: '2026-12-24' },
      missingCount: 0,
      missing: [],
      conflicts: [],
      untrustedCodes: [],
      reasonCodes: [],
      prices: {},
      fetchedAt: crossUtcDay,
    },
  }, overrides);
}

async function main() {
  console.log('=== 本人持仓开放 API 与统一持仓导出跨层回归 ===');

  await run('1. 契约防扩权：旧调用省略 scopes 绝不自动授予持仓权限；普通用户可单独申请本人持仓作用域', async () => {
    const legacy = legacyContract.validateTokenCreateInput({ name: '旧脚本' }, ['research.write_own', 'research.publish_own']);
    assert.ok(legacy.scopes.includes('knowledge.research.write'));
    assert.ok(!legacy.scopes.includes('portfolio.accounts.read'), '省略 scopes 绝不能自动授予 portfolio.accounts.read');

    const omitCommon = tokenContract.validateTokenCreateInput({ name: '旧通用调用' }, ['notes.write_own']);
    assert.deepStrictEqual(omitCommon.scopes, ['knowledge.notes.write', 'knowledge.attachments.upload']);

    assert.throws(() => tokenContract.validateTokenCreateInput(
      { name: '普通用户无权默认发文' },
      [],
      { ownedAccountIds: new Set([TOXIC_FIXTURES.HEX64_ACCOUNT_ID]) },
    ), (e) => e && e.status === 403 && e.code === 'NO_WRITE_PERMISSION');

    assert.throws(() => tokenContract.validateTokenCreateInput(
      {
        name: '未确认完整读取',
        scopes: ['portfolio.accounts.read'],
        account_grants: [{ account_id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID, access: 'full' }],
      },
      [],
      { ownedAccountIds: new Set([TOXIC_FIXTURES.HEX64_ACCOUNT_ID]) },
    ), (e) => e && e.status === 400 && e.code === 'FULL_ACCESS_CONFIRM_REQUIRED');

    const validPf = tokenContract.validateTokenCreateInput(
      {
        name: '周报只读密钥',
        scopes: ['portfolio.accounts.read'],
        account_grants: [
          { account_id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID, access: 'desensitized' },
          { account_id: '22222222-3333-4444-8555-666666666666', access: 'full' },
        ],
        confirm_full_access: true,
        expiresInDays: 180,
      },
      [],
      { ownedAccountIds: new Set([TOXIC_FIXTURES.HEX64_ACCOUNT_ID, '22222222-3333-4444-8555-666666666666']) },
    );
    assert.deepStrictEqual(validPf.scopes, ['portfolio.accounts.read']);
    assert.strictEqual(validPf.accountGrants.length, 2);

    assert.throws(() => tokenContract.validateTokenCreateInput(
      {
        name: '跨账户授权',
        scopes: ['portfolio.accounts.read'],
        account_grants: [{ account_id: 'other-user-account', access: 'desensitized' }],
      },
      [],
      { ownedAccountIds: new Set([TOXIC_FIXTURES.HEX64_ACCOUNT_ID]) },
    ), (e) => e && e.status === 404 && e.code === 'ACCOUNT_NOT_FOUND');

    assert.throws(() => tokenContract.normalizeHoldingsMode('raw'), (e) => e && e.status === 400 && e.code === 'INVALID_MODE');
    assert.strictEqual(tokenContract.normalizeHoldingsMode(undefined), 'desensitized');
  });

  await run('2. 统一导出与脱敏白名单：网页 Excel 与 API 逐行一致（重复持仓/前导零/退市固定价/负现金）', async () => {
    const sample = makeSampleAccountData();
    const excel = buildPositionExport(sample);
    const structured = buildStructuredPositionExport(sample);

    // 保留两笔同代码 000700，剔除零仓位 600000 → 共 5 行持仓
    assert.strictEqual(structured.positions.length, 5);
    assert.strictEqual(excel.rows.length, 1 + 5 + 1); // header + 5 positions + cash
    assert.strictEqual(excel.rows[1][0], '000700');
    assert.strictEqual(excel.rows[2][0], '000700');
    assert.strictEqual(excel.rows[3][0], '00700');
    assert.strictEqual(excel.rows[3][1], '00700.HK');
    assert.strictEqual(excel.rows[5][3], '25.5（退市固定价）');
    assert.strictEqual(excel.rows[6][5], -120.45);
    assert.strictEqual(structured.valuation_status, 'complete');

    const desensitized = formatHoldingsApiPayload(structured, {
      accountId: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
      accountName: '我的持仓',
      access: 'desensitized',
      mode: 'desensitized',
      dataUpdatedAt: '2026-12-25 16:00:00',
    });
    const full = formatHoldingsApiPayload(structured, {
      accountId: 'uuid-exp-1',
      accountName: '投资实验',
      access: 'full',
      mode: 'full',
      dataUpdatedAt: '2026-12-25 16:00:00',
    });

    // 逐行与 Excel 对齐
    for (let i = 0; i < structured.positions.length; i++) {
      const exRow = excel.rows[i + 1];
      assert.strictEqual(desensitized.positions[i].code, exRow[0]);
      assert.strictEqual(desensitized.positions[i].ts_code, exRow[1]);
      assert.strictEqual(desensitized.positions[i].price_display, exRow[3]);
      assert.strictEqual(desensitized.positions[i].ratio, exRow[6]);
      assert.strictEqual(full.positions[i].quantity, exRow[4]);
      assert.strictEqual(full.positions[i].market_value, exRow[5]);
    }

    // 脱敏字段白名单严格检查
    const forbiddenDesensitized = ['quantity', 'market_value', 'cash', 'total_asset', 'position_value', 'cost', 'pnl', 'note', 'id', 'instrument_id', 'trades'];
    for (const k of forbiddenDesensitized) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(desensitized, k), false, `脱敏顶层泄露 ${k}`);
      for (const p of desensitized.positions) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(p, k), false, `脱敏行泄露 ${k}`);
      }
    }
    // 完整模式也不得泄露成本/盈亏/备注/内部ID/合计/流水
    const forbiddenFull = ['total_asset', 'position_value', 'cost', 'pnl', 'note', 'id', 'instrument_id', 'trades'];
    for (const k of forbiddenFull) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(full, k), false, `完整顶层泄露 ${k}`);
      for (const p of full.positions) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(p, k), false, `完整行泄露 ${k}`);
      }
    }
    assert.strictEqual(full.cash, -120.45);
    assert.strictEqual(desensitized.positions[2].currency, 'HKD');
    assert.strictEqual(desensitized.positions[0].currency, 'CNY');
  });

  await run('3. 估值状态：缺汇率/缺价为 incomplete，收盘更新期为 provisional，空仓零资产保留 null 比例', async () => {
    const fxMissing = buildStructuredPositionExport(makeSampleAccountData({ hkRateConfirmed: false, totalAsset: null }));
    assert.strictEqual(fxMissing.valuation_status, 'incomplete');
    assert.strictEqual(fxMissing.complete, false);
    assert.deepStrictEqual(fxMissing.fxMissingCodes, ['00700']);
    assert.strictEqual(fxMissing.positions[2].market_value, null);
    assert.strictEqual(fxMissing.positions[2].ratio, null);

    const provisional = buildStructuredPositionExport({
      positions: [
        { code: '600519', name: '贵州茅台', price: 1500, quantity: 10, type: '股权', subtype: '股票', market: 'A', priceQuality: 'stale_reference', closeConfirmationStatus: 'close_updating' },
      ],
      cash: 5000,
      hkRate: 0.9,
      hkRateConfirmed: true,
      totalAsset: null,
      totalAssetPartial: 20000,
      valuation: {
        complete: false,
        asOf: '2026-12-25',
        untrustedCodes: ['600519'],
        missingCount: 0,
        missing: [],
        conflicts: [],
        reasonCodes: ['price_date_before_expected_close'],
        prices: { '600519': { closeConfirmationStatus: 'close_updating' } },
      },
    });
    assert.strictEqual(provisional.valuation_status, 'provisional');
    assert.strictEqual(provisional.positions[0].price_display, '1500.00（暂按最近收盘价）');
    assert.ok(provisional.valuation_notice.includes('收盘价更新中'));

    const emptyPortfolio = buildStructuredPositionExport({
      positions: [],
      cash: 0,
      hkRateConfirmed: true,
      totalAsset: 0,
      valuation: { complete: true, asOf: '2026-12-25', missingCount: 0, missing: [], conflicts: [], untrustedCodes: [], reasonCodes: [], prices: {} },
    });
    assert.strictEqual(emptyPortfolio.valuation_status, 'complete');
    assert.strictEqual(emptyPortfolio.positions.length, 0);
    assert.strictEqual(emptyPortfolio.cash, 0);
    assert.strictEqual(emptyPortfolio.cash_ratio, null);
  });

  await run('4. TOCTOU 防护：读取期间撤权/降权/改名必须丢弃已读结果', async () => {
    const authValid = {
      token_id: '11111111-2222-4333-8444-555555555555',
      scopes: ['portfolio.accounts.read'],
      revoked_at: null,
      expires_at: null,
      token_subject_id: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
      username: 'alice',
      user_status: 'active',
      user_subject_id: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
      account_id: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
      account_name: '实验账户',
      access_level: 'full',
      data_updated_at: '2026-12-25 16:00:00',
    };

    // 读取期间撤权
    let calls = 0;
    await assert.rejects(() => openPortfolioService.getAuthorizedAccountHoldings({
      user: { username: 'alice', subject_identity: TOXIC_FIXTURES.HEX64_SUBJECT_ID },
      token: { tokenId: authValid.token_id, prefix: 'cz_pat_test123', scopes: ['portfolio.accounts.read'] },
      accountId: authValid.account_id,
      mode: 'full',
    }, {
      repository: {
        findAuthorizedAccountForToken: async () => (++calls === 1 ? authValid : { ...authValid, revoked_at: new Date().toISOString() }),
      },
      loadAccountData: async () => makeSampleAccountData(),
      auditLog: async () => {},
    }), (e) => e && e.status === 401 && e.code === 'REVOKED_API_TOKEN');

    // 读取期间改名
    calls = 0;
    await assert.rejects(() => openPortfolioService.getAuthorizedAccountHoldings({
      user: { username: 'alice', subject_identity: TOXIC_FIXTURES.HEX64_SUBJECT_ID },
      token: { tokenId: authValid.token_id, prefix: 'cz_pat_test123', scopes: ['portfolio.accounts.read'] },
      accountId: authValid.account_id,
      mode: 'desensitized',
    }, {
      repository: {
        findAuthorizedAccountForToken: async () => (++calls === 1 ? authValid : { ...authValid, account_name: '已改名账户' }),
      },
      loadAccountData: async () => makeSampleAccountData(),
      auditLog: async () => {},
    }), (e) => e && e.status === 409 && e.code === 'ACCOUNT_CHANGED_DURING_READ');
  });

  await run('5. HTTP 接缝：Bearer-only 禁 Cookie 回退、禁缓存响应头与 Vary: Authorization', async () => {
    const origAuth = apiTokenService.authenticateBearerToken;
    apiTokenService.authenticateBearerToken = async () => ({ ok: false, status: 401, error: 'API 密钥无效', code: 'INVALID_API_TOKEN' });
    try {
      await withExpressBridge((app) => {
        app.use(csrfMiddleware);
        app.use('/api/open/portfolio', openPortfolioRouter);
      }, async (bridge) => {
        // 只带 Cookie 无 Bearer -> 401 + private, no-store + Vary: Authorization
        const cookieOnly = await bridge.fetch('/api/open/portfolio/accounts', {
          headers: { Cookie: 'connect.sid=fake-session-cookie' },
        });
        assert.strictEqual(cookieOnly.status, 401);
        assert.strictEqual(cookieOnly.headers.get('cache-control'), 'private, no-store');
        assert.ok(String(cookieOnly.headers.get('vary') || '').toLowerCase().includes('authorization'));
      });
    } finally {
      apiTokenService.authenticateBearerToken = origAuth;
    }
  });

  await run('6. 个人中心 UI：普通无写作权用户可管理持仓密钥、默认不勾选、完整授权须明确确认、修改授权立即调用 PUT', async () => {
    const personalId = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
    const expId = '22222222-3333-4444-8555-666666666666';
    const tokenId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const reqLog = [];
    const store = [];

    await withExpressBridge((app) => {
      app.get('/api/profile/api-tokens', (_req, res) => {
        res.json({
          canManage: true,
          availableScopes: [
            { scope: 'portfolio.accounts.read', label: '本人持仓只读（按账户授权）', group: 'portfolio', group_label: '本人持仓读取' },
          ],
          ownedAccounts: [
            { account_id: personalId, account_name: '我的持仓' },
            { account_id: expId, account_name: '投资实验' },
          ],
          items: store.slice(),
          recentLogs: [{ action: 'open_portfolio_read_holdings', action_label: '读取持仓', detail: '模式 desensitized，状态 complete', created_at: '2026-12-27T09:00:00.000Z' }],
          maxActiveTokens: 10,
        });
      });
      app.post('/api/profile/api-tokens', (req, res) => {
        reqLog.push({ method: 'POST', body: req.body });
        const item = {
          token_id: tokenId,
          name: req.body.name,
          token_prefix: 'cz_pat_report1',
          scopes: req.body.scopes,
          scope_labels: ['本人持仓只读（按账户授权）'],
          account_grants: req.body.account_grants.map(g => ({
            account_id: g.account_id,
            account_name: g.account_id === personalId ? '我的持仓' : '投资实验',
            access: g.access,
          })),
          status: 'active',
          can_copy: true,
          expires_at: '2027-06-25T00:00:00.000Z',
          last_used_at: null,
          created_at: '2026-12-27T09:00:00.000Z',
        };
        store.unshift(item);
        res.status(201).json({ ok: true, token: 'cz_pat_' + '1'.repeat(48), item });
      });
      app.put('/api/profile/api-tokens/:id/grants', (req, res) => {
        reqLog.push({ method: 'PUT_GRANTS', id: req.params.id, body: req.body });
        const hit = store.find(t => t.token_id === req.params.id);
        hit.account_grants = req.body.account_grants.map(g => ({
          account_id: g.account_id,
          account_name: g.account_id === personalId ? '我的持仓' : '投资实验',
          access: g.access,
        }));
        res.json({ ok: true, item: hit });
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html><head></head><body>'
          + '<div class="main-page active" id="main-profile">'
          + '<div class="profile-card" id="profile-api-tokens-card" hidden>'
          + '<div class="profile-card-head"><h3>API 密钥管理</h3>'
          + '<button type="button" id="profile-api-token-create-btn" data-act="openCreateApiTokenModal">+ 生成新密钥</button></div>'
          + '<div id="profile-api-tokens-status" hidden></div>'
          + '<div id="profile-api-tokens-list"></div>'
          + '<div id="profile-api-tokens-logs" hidden></div>'
          + '</div></div></body></html>',
        styles: ['shared/style.css'],
        scripts: ['js/api/client.js', 'shared/dialog.js', 'shared/ui-actions.js', 'js/profile-api-tokens.js'],
        globals: {
          api: (p) => p,
          accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
          showToast: () => {},
        },
      });
      try {
        await env.window.loadProfileApiTokens();
        assert.strictEqual(env.document.getElementById('profile-api-tokens-card').hidden, false);
        assert.ok(env.document.getElementById('profile-api-tokens-logs').textContent.includes('最近管理与读取记录'));

        userEvents.click(env.window, env.document.getElementById('profile-api-token-create-btn'));
        await new Promise(r => setTimeout(r, 20));

        assert.strictEqual(env.document.getElementById('api-token-expires-select').value, '180');
        assert.strictEqual(env.document.getElementById('api-token-portfolio-scope').checked, false, '持仓作用域必须默认不勾选');

        userEvents.typeInput(env.window, env.document.getElementById('api-token-name-input'), '社群周报只读');
        const selects = env.document.querySelectorAll('.profile-token-account-select');
        assert.strictEqual(selects.length, 2);
        assert.strictEqual(selects[0].value, '', '账户授权默认必须为禁止');
        assert.strictEqual(selects[1].value, '', '账户授权默认必须为禁止');

        userEvents.selectOption(env.window, selects[0], 'desensitized');
        userEvents.selectOption(env.window, selects[1], 'full');
        await new Promise(r => setTimeout(r, 10));

        // 未勾选确认框提交应报错拦截
        userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
        await new Promise(r => setTimeout(r, 20));
        assert.ok(env.document.getElementById('api-token-form-error').textContent.includes('明确勾选确认'));
        assert.strictEqual(reqLog.length, 0);

        // 勾选确认框后成功提交
        userEvents.click(env.window, env.document.getElementById('api-token-confirm-full'));
        userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
        await new Promise(r => setTimeout(r, 60));
        assert.strictEqual(reqLog.length, 1);
        assert.strictEqual(reqLog[0].body.confirm_full_access, true);
        assert.deepStrictEqual(reqLog[0].body.scopes, ['portfolio.accounts.read']);
        // F-07：纯持仓密钥的 .env 配置片段必须使用 CUNZAI_PORTFOLIO_TOKEN 而非 CUNZAI_SITE_TOKEN
        const envCopyInputs = env.document.querySelectorAll('.profile-token-copy-input');
        assert.strictEqual(envCopyInputs.length, 2);
        assert.ok(envCopyInputs[1].value.includes('CUNZAI_PORTFOLIO_TOKEN='), '持仓密钥必须展示 CUNZAI_PORTFOLIO_TOKEN');
        assert.ok(!envCopyInputs[1].value.includes('CUNZAI_SITE_TOKEN='), '纯持仓密钥不应展示发文环境变量 CUNZAI_SITE_TOKEN');
        userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
        await new Promise(r => setTimeout(r, 20));

        // 点击「账户授权」撤销实验账户权限
        const grantsBtn = env.document.querySelector('.profile-token-grants-btn');
        assert.ok(grantsBtn);
        userEvents.click(env.window, grantsBtn);
        await new Promise(r => setTimeout(r, 20));
        const editSelects = env.document.querySelectorAll('.profile-token-account-select');
        userEvents.selectOption(env.window, editSelects[1], '');
        userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
        await new Promise(r => setTimeout(r, 60));
        assert.strictEqual(reqLog.length, 2);
        assert.strictEqual(reqLog[1].method, 'PUT_GRANTS');
        assert.deepStrictEqual(reqLog[1].body.account_grants, [{ account_id: personalId, access: 'desensitized' }]);
        assertSettledUI(env, { statusSelectors: ['#profile-api-tokens-status'] });
      } finally {
        env.close();
      }
    });
  });

  const failed = results.filter(r => r[0] !== 'PASS');
  console.log(`\n总计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

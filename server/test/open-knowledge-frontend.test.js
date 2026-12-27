// ========== 知识分享开放发文 API：纯契约、CSRF 边界与个人中心密钥 UI 跨层接缝测试（零数据库） ==========
// 覆盖：domain 纯契约、csrfMiddleware 严格白名单边界、真实 client.js (siteApi) ↔ 真实 Express Router ↔ 真实 dialog.js + profile-api-tokens.js 空白态创建→展示→吊销全闭环。
'use strict';

const assert = require('assert');
const express = require('express');
const contract = require('../domain/openKnowledgeContract');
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

async function main() {
  console.log('=== 开放发文 API 领域契约、CSRF 边界与个人中心 UI 回归 ===');

  await run('1. 领域契约：Bearer 解析、去重首行 H1、默认「证券分析」分类与必填证券校验', async () => {
    assert.strictEqual(contract.extractBearerToken(''), null);
    assert.strictEqual(contract.extractBearerToken('Basic abc'), null);
    assert.strictEqual(contract.extractBearerToken('Bearer wrong_prefix_123456789012345678901234'), null);
    const validRaw = 'cz_pat_' + 'a'.repeat(48);
    assert.strictEqual(contract.extractBearerToken('Bearer ' + validRaw), validRaw);
    assert.strictEqual(contract.computeTokenPrefix(validRaw), 'cz_pat_aaaaaaa');
    assert.strictEqual(contract.computeTokenHash(validRaw).length, 64);

    const payload = contract.normalizeUpsertPayload({
      source: 'yuque',
      external_id: 'cunzai/dkzk12:12345',
      title: '易鑫集团（2026年12月13日）',
      content: '# 易鑫集团（2026年12月13日）\n\n> 导语：测试正文\n\n## 一、基本指标',
      securities: ['02858.hk', '02858.HK'],
      status: 'published',
    });
    assert.strictEqual(payload.articleKind, 'research');
    assert.strictEqual(payload.categoryName, '证券分析', '未传分类时研究讨论必须默认归入「证券分析」');
    assert.deepStrictEqual(payload.securities, ['02858.HK']);
    assert.strictEqual(payload.status, 'published');
    assert.ok(!payload.content.startsWith('# 易鑫集团'), '与标题完全一致的首行 H1 必须自动去重');
    assert.ok(payload.content.startsWith('> 导语：测试正文'));

    assert.throws(() => contract.normalizeUpsertPayload({
      source: 'yuque',
      external_id: 'cunzai/dkzk12:12345',
      title: '缺个股文章',
      content: '正文内容',
      article_kind: 'research',
    }), (err) => err && err.status === 400 && err.code === 'MISSING_SECURITIES');

    assert.throws(() => contract.validateTokenCreateInput(
      { name: '非法越权申请', scopes: ['knowledge.research.publish'] },
      ['notes.write_own'],
    ), (err) => err && err.status === 403 && err.code === 'SCOPE_FORBIDDEN');
  });

  await run('2. CSRF 边界：仅 /api/open/* 携带 Bearer 头放行，无 Bearer 与站内 /api/knowledge/* 仍严格 403', async () => {
    await withExpressBridge((app) => {
      app.use(csrfMiddleware);
      app.post('/api/open/knowledge/articles/upsert', (_req, res) => res.json({ ok: true, hit: 'open' }));
      app.post('/api/knowledge/articles', (_req, res) => res.json({ ok: true, hit: 'internal' }));
    }, async (bridge) => {
      // 无 Origin 且无 Bearer 请求 /api/open/* 仍必须被 CSRF 拦截
      const noBearer = await bridge.fetch('/api/open/knowledge/articles/upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'x' }),
      });
      assert.strictEqual(noBearer.status, 403, '缺少 Bearer 头时 /api/open/* 仍不得绕过 CSRF');

      // 携带 Bearer 请求 /api/open/* 放行
      const withBearer = await bridge.fetch('/api/open/knowledge/articles/upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer cz_pat_' + 'b'.repeat(48) },
        body: JSON.stringify({ title: 'x' }),
      });
      assert.strictEqual(withBearer.status, 200);
      assert.strictEqual((await withBearer.json()).hit, 'open');

      // 站内 /api/knowledge/articles 即使伪造 Bearer 头也不得绕过 CSRF
      const internalWithBearer = await bridge.fetch('/api/knowledge/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer cz_pat_' + 'b'.repeat(48) },
        body: JSON.stringify({ title: 'x' }),
      });
      assert.strictEqual(internalWithBearer.status, 403, '站内 /api/knowledge/* 严禁凭 Bearer 头绕过 CSRF');
    });
  });

  await run('3. 个人中心密钥 UI：无写作权限普通用户隐藏卡片（computed display===none）', async () => {
    await withExpressBridge((app) => {
      app.get('/api/profile/api-tokens', (_req, res) => {
        res.json({ canManage: false, availableScopes: [], items: [], maxActiveTokens: 10 });
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html><head></head><body>'
          + '<div class="main-page active" id="main-profile">'
          + '<div class="profile-card" id="profile-api-tokens-card" hidden>'
          + '<div class="profile-card-head"><h3>外部发文密钥</h3>'
          + '<button type="button" id="profile-api-token-create-btn" data-act="openCreateApiTokenModal">+ 生成新密钥</button></div>'
          + '<div id="profile-api-tokens-status" hidden></div>'
          + '<div id="profile-api-tokens-list"></div>'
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
        const card = env.document.getElementById('profile-api-tokens-card');
        assert.strictEqual(card.hidden, true, '无写作权限账号必须保持密钥卡片 hidden');
        assert.strictEqual(env.window.getComputedStyle(card).display, 'none', '[hidden] 不得被 CSS display 覆盖');
        assertSettledUI(env, { statusSelectors: ['#profile-api-tokens-status'] });
      } finally {
        env.close();
      }
    });
  });

  await run('4. 个人中心密钥 UI：空白态纯点击走通「生成新密钥（真实 projectModal）→ 复制提示 → 吊销（真实 projectConfirm）」闭环', async () => {
    const store = [];
    const crossUtcDay = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY().toISOString(); // 2026-12-04T16:30:00Z -> 上海 2026-12-05 00:30
    const createdRawToken = 'cz_pat_' + 'f'.repeat(48);
    const createdTokenId = '11111111-2222-4333-8444-555555555555';

    await withExpressBridge((app) => {
      app.get('/api/profile/api-tokens', (_req, res) => {
        res.json({
          canManage: true,
          availableScopes: [
            { scope: 'knowledge.research.write', label: '研究讨论草稿与编辑' },
            { scope: 'knowledge.research.publish', label: '研究讨论发布与更新' },
            { scope: 'knowledge.attachments.upload', label: '文章配图上传与转存' },
          ],
          items: store.slice(),
          maxActiveTokens: 10,
        });
      });
      app.post('/api/profile/api-tokens', (req, res) => {
        const body = req.body || {};
        assert.strictEqual(body.name, '本地个股分析直推');
        assert.strictEqual(body.expiresInDays, 90);
        assert.ok(Array.isArray(body.scopes) && body.scopes.includes('knowledge.research.publish'));
        const item = {
          token_id: createdTokenId,
          name: body.name,
          token_prefix: 'cz_pat_fffffff',
          scopes: body.scopes,
          scope_labels: ['研究讨论草稿与编辑', '研究讨论发布与更新', '文章配图上传与转存'],
          status: 'active',
          can_copy: true,
          expires_at: '2027-03-13T00:00:00.000Z',
          revoked_at: null,
          last_used_at: null,
          created_at: crossUtcDay,
        };
        store.unshift(item);
        res.status(201).json({ ok: true, token: createdRawToken, item });
      });
      app.post('/api/profile/api-tokens/:tokenId/reveal', (req, res) => {
        const hit = store.find(t => t.token_id === req.params.tokenId);
        assert.ok(hit && hit.status === 'active', '复制密钥必须仅允许有效密钥');
        res.json({ ok: true, token: createdRawToken, item: hit });
      });
      app.delete('/api/profile/api-tokens/:tokenId', (req, res) => {
        const hit = store.find(t => t.token_id === req.params.tokenId);
        assert.ok(hit, '吊销请求必须携带正确 tokenId');
        hit.status = 'revoked';
        hit.can_copy = false;
        hit.revoked_at = new Date().toISOString();
        res.json({ ok: true, token_id: hit.token_id, revoked_at: hit.revoked_at });
      });
    }, async (bridge) => {
      const toasts = [];
      const env = bootFrontendEnv({
        url: bridge.baseUrl + '/index.html',
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html><head></head><body>'
          + '<div class="main-page active" id="main-profile">'
          + '<div class="profile-card" id="profile-api-tokens-card" hidden>'
          + '<div class="profile-card-head"><h3>外部发文密钥</h3>'
          + '<button type="button" id="profile-api-token-create-btn" data-act="openCreateApiTokenModal">+ 生成新密钥</button></div>'
          + '<div id="profile-api-tokens-status" hidden></div>'
          + '<div id="profile-api-tokens-list"></div>'
          + '</div></div></body></html>',
        styles: ['shared/style.css'],
        scripts: ['js/api/client.js', 'shared/dialog.js', 'shared/ui-actions.js', 'js/profile-api-tokens.js'],
        globals: {
          api: (p) => p,
          accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
          showToast: (m) => toasts.push(String(m)),
        },
      });
      try {
        // 1. 空白态加载
        await env.window.loadProfileApiTokens();
        const card = env.document.getElementById('profile-api-tokens-card');
        assert.strictEqual(card.hidden, false, '有写作权限账号必须显示密钥管理卡片');
        assert.ok(env.document.getElementById('profile-api-tokens-list').textContent.includes('暂无 API 密钥'));

        // 2. 通过真实点击打开 projectModal 创建表单
        const createBtn = env.document.getElementById('profile-api-token-create-btn');
        userEvents.click(env.window, createBtn);
        await new Promise(r => setTimeout(r, 20));

        const modal = env.document.getElementById('project-modal');
        assert.ok(modal && modal.classList.contains('show'), '点击「+ 生成新密钥」必须打开真实 projectModal');
        assert.ok(!env.document.getElementById('project-modal-body').textContent.includes('语雀'), '新建密钥弹窗文案不应包含「语雀」字样');
        const nameInput = env.document.getElementById('api-token-name-input');
        const expSelect = env.document.getElementById('api-token-expires-select');
        userEvents.typeInput(env.window, nameInput, '本地个股分析直推');
        userEvents.selectOption(env.window, expSelect, '90');
        // 新建密钥默认不勾选任何权限，需显式勾选所需的发文作用域
        env.document.querySelectorAll('input[name="api-token-scope"]').forEach((cb) => {
          if (cb.value.startsWith('knowledge.')) userEvents.click(env.window, cb);
        });

        // 3. 点击确定提交真实 siteApi.post('/api/profile/api-tokens')
        const confirmBtn = env.document.getElementById('project-modal-confirm');
        userEvents.click(env.window, confirmBtn);
        await new Promise(r => setTimeout(r, 60));

        // 4. 校验生成成功弹窗、加密留存复制提醒与 .env 配置片段（#261 去除「语雀」字样并支持后续继续复制）
        const bodyText = env.document.getElementById('project-modal-body').textContent;
        assert.ok(bodyText.includes('复制密钥'), '必须提示有效期内可在列表继续复制密钥');
        assert.ok(!bodyText.includes('语雀'), '弹窗文案不应包含「语雀」字样');
        const copyInputs = env.document.querySelectorAll('.profile-token-copy-input');
        assert.strictEqual(copyInputs.length, 2, '应包含明文密钥输入框与 .env 片段文本框');
        assert.strictEqual(copyInputs[0].value, createdRawToken);
        assert.ok(copyInputs[1].value.includes('CUNZAI_SITE_TOKEN=' + createdRawToken));

        // 关闭生成成功弹窗
        userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
        await new Promise(r => setTimeout(r, 20));

        // 5. 列表已渲染新密钥，且跨 UTC 日界时间戳按上海时区显示为 2026-12-05，且有效密钥支持再次「复制密钥」
        const listEl = env.document.getElementById('profile-api-tokens-list');
        assert.ok(listEl.textContent.includes('本地个股分析直推'));
        assert.ok(listEl.textContent.includes('cz_pat_fffffff…'));
        assert.ok(listEl.textContent.includes('2026-12-05'), '跨 UTC 日界创建时间必须按上海时区渲染为 2026-12-05');
        const copyBtn = listEl.querySelector('.profile-token-copy-btn');
        assert.ok(copyBtn, '有效且已加密留存的密钥必须显示「复制密钥」按钮');
        userEvents.click(env.window, copyBtn);
        await new Promise(r => setTimeout(r, 60));
        assert.ok(
          bridge.requests.some(r => r.method === 'POST' && r.url === '/api/profile/api-tokens/' + createdTokenId + '/reveal'),
          '点击「复制密钥」必须经真实 siteApi 请求 reveal 接口'
        );
        // 若 JSDOM 无 clipboard API 会回退到查看弹窗，先关闭弹窗再继续吊销
        const modalAfterCopy = env.document.getElementById('project-modal');
        if (modalAfterCopy && modalAfterCopy.classList.contains('show')) {
          userEvents.click(env.window, env.document.getElementById('project-modal-confirm'));
          await new Promise(r => setTimeout(r, 20));
        }

        // 6. 点击「吊销」→ 真实 projectConfirm 确认 → 真实 siteApi.del → 状态变为「已吊销」
        const revokeBtn = listEl.querySelector('.profile-token-revoke-btn');
        assert.ok(revokeBtn, '有效密钥必须显示吊销按钮');
        userEvents.click(env.window, revokeBtn);
        await new Promise(r => setTimeout(r, 20));
        const dialogConfirm = env.document.getElementById('project-dialog-confirm');
        assert.ok(env.document.getElementById('project-dialog').classList.contains('show'), '吊销必须弹出真实 projectConfirm');
        userEvents.click(env.window, dialogConfirm);
        await new Promise(r => setTimeout(r, 60));

        assert.ok(listEl.textContent.includes('已吊销'), '吊销后列表状态必须更新为「已吊销」');
        assert.strictEqual(listEl.querySelector('.profile-token-copy-btn'), null, '已吊销密钥不应再展示复制密钥按钮');
        assert.strictEqual(listEl.querySelector('.profile-token-revoke-btn'), null, '已吊销密钥不应再展示吊销按钮');
        assert.ok(toasts.some(t => t.includes('已吊销')));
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

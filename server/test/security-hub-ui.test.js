// 证券全景、套利红点轮询停止与跨模块跳转前端 UI 回归测试（jsdom）
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

function readPublic(rel) {
  return fs.readFileSync(path.join(__dirname, '../../public', rel), 'utf8');
}

async function run() {
  // 1) 静态检查：bond-valuation.js 不再包含损坏的 data-arg1 setTimeout 字符串，且无内联事件属性
  const bvSrc = readPublic('js/bond-valuation.js');
  assert.ok(!bvSrc.includes("data-arg1=\"'stock-analysis'"), 'bond-valuation.js 损坏的 data-arg1 必须已修复');
  assert.ok(bvSrc.includes('data-act="bondValGotoStockAnalysis"'), 'bond-valuation.js 应使用 bondValGotoStockAnalysis');

  // 2) jsdom：套利红点偏好关闭后隐藏红点并停止 60s 轮询定时器；换号后重置
  const dom = new JSDOM(`<!doctype html><html><body>
    <span id="arb-unread-count" hidden></span>
    <button id="arb-badge-pref-btn" hidden></button>
    <div id="security-hub-bar" hidden></div>
    <button id="security-watchlist-toggle" hidden></button>
    <button id="security-write-article-btn" hidden></button>
    <span id="stock-analysis-articles-count">0</span>
    <div id="stock-hub-arbitrage" hidden></div>
    <div id="stock-hub-bonds" hidden></div>
    <div id="stock-hub-articles"></div>
    <div id="bond-hub-arbitrage" hidden></div>
    <div id="bond-hub-articles"></div>
  </body></html>`, { url: 'http://localhost/', runScripts: 'dangerously' });

  const w = dom.window;
  Object.defineProperty(w.document, 'hidden', { value: false, configurable: true });
  w.username = 'alice';
  w.escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  w.showToast = () => {};
  let unreadCalls = 0;
  w.siteApi = {
    get: async (url) => {
      if (url.includes('/api/arbitrage/unread-count')) {
        unreadCalls++;
        return { ok: true, status: 200, payload: { unreadCount: 0, badgeEnabled: false } };
      }
      if (url.includes('/api/security-hub/600745.SH/context')) {
        return {
          ok: true,
          status: 200,
          payload: {
            found: true,
            security: { canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN' },
            companySecurities: [
              { canonical_code: '600745.SH', name: '闻泰科技', asset_class: 'stock', market: 'CN', status: 'listed', is_current: true },
              { canonical_code: '110081.SH', name: '闻泰转债', asset_class: 'convertible_bond', market: 'CN', status: 'listed', is_current: false },
            ],
            ahPremiumPct: null,
            relatedBonds: [
              { bond_code: '110081.SH', bond_name: '闻泰转债', price: 112.5, conversion_premium_pct: 0.15, double_low: 127.5, remain_size: 86, safety: '安全', call_status: 'tracking', call_matched_days: 3, call_required_days: 15, revision_status: 'waived' },
            ],
            relatedArbitrageCases: [
              { case_id: '99', strategy_type: 'a_cash_offer', strategy_label: '要约收购', role: 'target', role_label: '被收购/被合并标的', target_code: '600745.SH', target_name: '闻泰科技', ref_expected_return_pct: 4.5 },
            ],
            stockSelectionStatus: [{ strategy_code: 'investment_essentials_adapted_v2', strategy_label: '投资要义 V2', period_key: '2026-W47', selected: true, slot_no: 5 }],
            relatedArticles: [{ id: 7, title: '闻泰深度研究', summary: '核心逻辑', author_nickname: '研究员', published_at: '2026-11-26', comment_count: 3, relation_label: '本股' }],
            userContext: { loggedIn: true, watchlisted: false, canWriteArticle: true, positions: { accountsCount: 1, totalQuantity: 200, avgCost: 30 } },
          },
        };
      }
      return { ok: true, status: 200, payload: {} };
    },
    post: async () => ({ ok: true, status: 200, payload: { ok: true } }),
    del: async () => ({ ok: true, status: 200, payload: { ok: true } }),
  };

  w.eval(readPublic('js/arbitrage.js'));
  w.eval(readPublic('js/presenters/arbitrage-presenter.js'));
  w.eval(readPublic('js/security-hub.js'));
  w.eval(readPublic('js/presenters/security-hub-presenter.js'));

  w.initArbUnreadBadge();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(unreadCalls, 1);
  assert.strictEqual(w.arbState.badgeEnabled, false, '接口返回 badgeEnabled:false 时应更新状态');
  assert.strictEqual(w.arbState.unreadTimer, null, '关闭红点后必须清理 60s 轮询定时器');
  assert.strictEqual(w.document.getElementById('arb-unread-count').hidden, true);
  assert.strictEqual(w.document.getElementById('arb-badge-pref-btn').textContent, '红点提醒：关');

  // 3) Security Hub 全景渲染（谱系条 + 转债表 + 套利卡 + 选股徽标 + 持仓条 + 关联文章）
  await w.securityHubPresenter.loadSecurityHubContext('600745.SH');
  const bar = w.document.getElementById('security-hub-bar');
  assert.strictEqual(bar.hidden, false);
  assert.ok(bar.textContent.includes('闻泰转债'));
  assert.ok(bar.textContent.includes('投资要义 V2 第5席'));
  assert.ok(bar.textContent.includes('本人持仓：1 个账户'));
  assert.strictEqual(w.document.getElementById('stock-hub-bonds').hidden, false);
  assert.strictEqual(w.document.getElementById('stock-hub-arbitrage').hidden, false);
  assert.strictEqual(w.document.getElementById('stock-analysis-articles-count').textContent, '1');
  assert.strictEqual(w.document.getElementById('security-watchlist-toggle').hidden, false);
  assert.strictEqual(w.document.getElementById('security-write-article-btn').hidden, false);

  // 清理定时器避免挂起
  w.resetArbUnreadAccount();
  if (w.arbState.unreadTimer) clearInterval(w.arbState.unreadTimer);
  console.log('PASS security-hub-ui.test.js');
}

run().catch(e => {
  console.error('FAIL security-hub-ui.test.js:', e);
  process.exit(1);
});

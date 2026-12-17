'use strict';

// 线上反馈 #206–#211 跨层与真实行为回归测试（2026-12-05）
// 覆盖：
//   - #206: 标杆持仓 GET /benchmarks/:accountId/positions 路由与 missingQuotePositions 防 500 回归（含半公开脱敏与缺价标的）
//   - #207: 后台持仓分析行内填写「分析说明」、移除冗余备注与下方卡片、v1 旧匿名快照提示、通用弹窗；会员端无单股备注列、报告详情行末展分析说明
//   - #208/#209: 知识库编辑器分类下拉紧凑高度、工具栏/顶栏纯 SVG 图标零文字与零 Emoji、全弹框走网站通用 projectModal（零 window.prompt）
//   - #210: 港股分红历史补齐、移除 20 期硬截断、0 元占位脏分红过滤与同除权日去重择优、存量快照兼容、前端累计分红/历史表/悬停提示真实 DOM 验证
//   - #211: 港股非金融利润表毛利归入营业成本及费用且缩进在营业成本后、费用归组修复、全表顶层 subtotal 收口为 total 与去绛红色

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}:`, e && e.stack ? e.stack : e);
  }
}

(async function main() {
  console.log('=== 线上反馈 #206–#211 跨层与行为回归 ===');

  // ---------- #206 ----------
  await test('#206 missingQuotePositions 缺省参数防崩溃 + 标杆持仓路由完整返回与半公开脱敏', async () => {
    const posSvc = require('../services/positionComparison');
    // 毒性边界：漏传第二参数或传空时不崩溃
    const safeMissing = posSvc.missingQuotePositions([{ code: '600519', name: '贵州茅台', type: '股权', subtype: '股票' }]);
    assert.strictEqual(safeMissing.length, 1, '漏传 estimateResult 时应安全降级而不抛 TypeError');
    assert.strictEqual(safeMissing[0].code, '600519');

    // 真实路由层接缝验证：替换底层仓储/行情依赖，验证 GET /position-comparisons/benchmarks/:accountId/positions 不再 500
    const hexId = '6a5e39340c3b7afee1a28e43649bbbf4d64155991b838d1914dffccfb3809890';
    const routePath = require.resolve('../routes/positionComparison');
    const repoPath = require.resolve('../repositories/positionComparisonRepository');
    const dataRepoPath = require.resolve('../repositories/positionComparisonDataRepository');
    const accessPath = require.resolve('../services/accessControl');
    const fxPath = require.resolve('../jobs/hkRate');
    const marketDsPath = require.resolve('../dataAccess/marketDatasets');
    const cashPath = require.resolve('../services/accountCash');

    const origCache = {};
    const keys = [routePath, repoPath, dataRepoPath, accessPath, fxPath, marketDsPath, cashPath, require.resolve('../services/positionComparison')];
    keys.forEach(k => { origCache[k] = require.cache[k]; });

    try {
      keys.forEach(k => { delete require.cache[k]; });
      require.cache[repoPath] = {
        id: repoPath, filename: repoPath, loaded: true,
        exports: {
          readAccountById: async ({ accountId }) => accountId === hexId ? {
            username: 'owner1', account_name: '本人账户', nickname: '存在',
            position_visibility: 'semi_public', owner_status: 'active', owner_can_publish: true,
            updated_at: '2026-12-04T10:00:00.000Z',
          } : null,
          readMyAccount: async () => null,
          readVisibility: async () => null,
          setVisibility: async () => [],
        },
      };
      require.cache[dataRepoPath] = {
        id: dataRepoPath, filename: dataRepoPath, loaded: true,
        exports: {
          listBenchmarks: async () => [],
          loadEffectivePositions: async () => [
            { code: '601766', name: '中国中车', market: '沪市', type: '股权', subtype: '股票', quantity: 1000, price: 8.5, instrument_id: 15 },
            { code: '999999', name: '缺价测试股', market: '深市', type: '股权', subtype: '股票', quantity: 100, price: null, instrument_id: null },
          ],
          readAccountCashBase: async () => ({ cash_base: 5000, hk_rate: 0.91 }),
        },
      };
      require.cache[accessPath] = {
        id: accessPath, filename: accessPath, loaded: true,
        exports: {
          hasPermission: () => true,
          isKnownPermission: () => true,
          loadSubjectAccess: async () => ({ permissions: ['benchmark.view'] }),
        },
      };
      require.cache[fxPath] = { id: fxPath, filename: fxPath, loaded: true, exports: { getCurrentFxRate: async () => 0.91 } };
      require.cache[marketDsPath] = {
        id: marketDsPath, filename: marketDsPath, loaded: true,
        exports: {
          readDisplayRealtimeQuotes: async () => new Map([
            ['601766.SH', { code: '601766', ts_code: '601766.SH', market: 'CN', name: '中国中车', price: 8.5, change: 1.2, quote_time: '2026-12-04 15:00:00', source: 'tencent' }],
          ]),
        },
      };
      require.cache[cashPath] = {
        id: cashPath, filename: cashPath, loaded: true,
        exports: {
          loadCashState: async () => ({ value: 5000, cashConfirmed: 5000, cashEstimatedDelta: 0, cashIncludesEstimates: false, incomplete: false }),
        },
      };

      const router = require('../routes/positionComparison');
      const layer = router.stack.find(l => l.route && l.route.path === '/position-comparisons/benchmarks/:accountId/positions' && l.route.methods.get);
      assert.ok(layer, '应注册 GET /position-comparisons/benchmarks/:accountId/positions 路由');
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;

      let statusCode = 200;
      let jsonBody = null;
      const req = { params: { accountId: hexId }, session: { user: 'tester' }, authUser: { permissions: ['benchmark.view'] } };
      const res = {
        setHeader: () => {},
        status(code) { statusCode = code; return this; },
        json(payload) { jsonBody = payload; return this; },
      };
      await handler(req, res, err => { if (err) throw err; });

      assert.strictEqual(statusCode, 200, '标杆持仓路由应返回 200 而非 500');
      assert.ok(jsonBody && jsonBody.accountId === hexId, '应返回正确 accountId');
      assert.strictEqual(jsonBody.positions.length, 1, '有价证券应进入 positions');
      assert.strictEqual(jsonBody.missingQuotes.length, 1, '无价证券应正确上报在 missingQuotes');
      assert.strictEqual(jsonBody.missingQuotes[0].code, '999999');
      assert.strictEqual(jsonBody.positions[0].quantity, undefined, '半公开脱敏必须物理删除 quantity');
      assert.strictEqual(jsonBody.positions[0].marketValue, undefined, '半公开脱敏必须物理删除 marketValue');
      assert.strictEqual(jsonBody.totalAsset, undefined, '半公开脱敏必须物理删除 totalAsset');
      assert.strictEqual(jsonBody.cash, undefined, '半公开脱敏必须物理删除 cash');
    } finally {
      keys.forEach(k => {
        if (origCache[k]) require.cache[k] = origCache[k];
        else delete require.cache[k];
      });
    }
  });

  // ---------- #207 ----------
  await test('#207 后台持仓分析行内填写「分析说明」、旧 v1 提示、通用弹框；会员端移除单股备注', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="view-holdings-review"></div><div id="holdings-review-page-body"></div></body></html>', {
      url: 'https://example.test/admin.html?view=holdings-review',
      runScripts: 'dangerously',
    });
    const win = dom.window;
    const modalCalls = [];
    let promptCalled = false;
    let lastDraftBody = null;
    let lastSubmitBody = null;

    const v1Detail = {
      request: {
        id: '1', status: 'submitted', coverage_year: 2026, member_label: '测试会员', username: 'tester',
        draft_revision: 0, draft_payload: {},
        snapshot_payload: {
          selectedAccountsCount: 1, cashRatio: 0.5, ratioBaseLabel: '占组合净资产比例',
          holdings: [{ secKey: '601766.SH', code: '601766.SH', name: '中国中车', assetType: '股权', anonymousAccounts: ['账户1'], ratio: 0.5, valuationStatus: 'ok' }],
        },
      },
      financialCheck: { hasAlert: false, items: [] },
    };
    const v2Detail = {
      request: {
        id: '2', status: 'in_review', coverage_year: 2026, member_label: '存在', username: 'daicunzai',
        draft_revision: 1,
        draft_payload: { overallJudgement: '整体稳健', stockAnalyses: [{ secKey: '00762.HK', commentary: '原有分析' }] },
        snapshot_payload: {
          schemaVersion: 2, selectedAccounts: ['港股主仓'], selectedAccountsCount: 1,
          totalNetAssetCny: 200000, totalSecuritiesMvCny: 100000, totalCashCny: 100000, cashRatio: 0.5,
          ratioBaseLabel: '占组合净资产比例',
          holdings: [{ secKey: '00762.HK', code: '00762.HK', name: '中国联通', assetType: '股权', accounts: ['港股主仓'], price: 9.25, currency: 'HKD', quantity: 10000, marketValueCny: 84000, ratio: 0.42, valuationStatus: 'ok' }],
        },
      },
      financialCheck: { hasAlert: false, items: [] },
    };

    let activeReqPayload = v1Detail;
    win.escapeHtml = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    win.showToast = () => {};
    win.adminProfile = { username: 'daicunzai' };
    win.prompt = () => { promptCalled = true; return 'bad'; };
    win.openAdminModal = (title, body, actions) => { modalCalls.push({ title, body, actions }); };
    win.closeAdminModal = () => {};
    win.siteApi = {
      jsonHeaders: () => ({ 'Content-Type': 'application/json' }),
      requestOrThrow: async (url, opts) => {
        if (url.includes('/api/admin/holdings-review/requests/1')) return activeReqPayload;
        if (url.includes('/api/admin/holdings-review/requests/2/draft') && opts.method === 'PUT') {
          lastDraftBody = JSON.parse(opts.body);
          return { draftRevision: 2 };
        }
        if (url.includes('/api/admin/holdings-review/requests/2')) return v2Detail;
        if (url.includes('/config/default-handler')) return { eligibleHandlers: [] };
        if (url.includes('/api/admin/holdings-review/requests')) return { items: [], pendingCounts: {}, canHandle: true };
        if (url === '/api/holdings-review/preview') {
          return {
            canSubmit: true, holdingsVersion: 'hv1', consentVersion: 'holdings_review_consent_v2', disclaimer: '免责',
            memberScope: { allAccounts: ['港股主仓'], selectedAccounts: ['港股主仓'] },
            snapshot: v2Detail.request.snapshot_payload,
          };
        }
        if (url === '/api/holdings-review/requests' && opts.method === 'POST') {
          lastSubmitBody = JSON.parse(opts.body);
          return { request: { id: '2' } };
        }
        if (url === '/api/holdings-review/requests/2') {
          return {
            request: v2Detail.request,
            financialCheck: { hasAlert: false, items: [] },
            latestReport: {
              version: 1, published_at: '2026-12-05T12:00:00.000Z',
              content_payload: { overallJudgement: '整体稳健', stockAnalyses: [{ secKey: '00762.HK', commentary: '高股息稳健持有' }] },
            },
          };
        }
        return { requests: [], canSubmit: true };
      },
      request: async (url, opts) => ({ ok: true, payload: await win.siteApi.requestOrThrow(url, opts) }),
    };

    win.eval(read('public/js/admin-holdings-review.js'));
    win.eval(read('public/js/holdings-review.js'));

    // 1. 后台打开 v1 旧单 → 必须展示旧版匿名快照提示
    win.history.pushState({}, '', '/admin.html?view=holdings-review&request=1');
    win.renderAdminHoldingsReview();
    await new Promise(r => setTimeout(r, 30));
    const rootHtmlV1 = win.document.getElementById('view-holdings-review').innerHTML;
    assert.ok(rootHtmlV1.includes('旧版匿名快照提示'), 'v1 旧快照须明确提示未采集现价/数量/市值');
    assert.ok(rootHtmlV1.includes('<th>分析说明</th>') && !rootHtmlV1.includes('<th>备注说明</th>'), '后台表头须为「分析说明」且无「备注说明」');
    assert.strictEqual(win.document.querySelectorAll('#view-holdings-review .hr-stock-card').length, 0, '后台不得在表格下方堆叠重复逐股卡片');

    // 2. 后台打开 v2 新单 → 现价/数量/市值显示 + 行内 textarea 读写 + 通用弹窗替代 window.prompt
    activeReqPayload = v2Detail;
    win.document.querySelector('[data-hr-wb="back"]').click();
    await new Promise(r => setTimeout(r, 20));
    win.history.pushState({}, '', '/admin.html?view=holdings-review&request=2');
    win.renderAdminHoldingsReview();
    await new Promise(r => setTimeout(r, 30));
    const rootHtmlV2 = win.document.getElementById('view-holdings-review').innerHTML;
    assert.ok(!rootHtmlV2.includes('旧版匿名快照提示'), 'v2 新单不得误报旧版快照提示');
    assert.ok(rootHtmlV2.includes('HK$9.250') && rootHtmlV2.includes('10,000') && rootHtmlV2.includes('¥84,000.00'), 'v2 须正确展示现价、数量与市值');
    const inlineTa = win.document.querySelector('table.hr-table textarea[data-hr-stock="00762.HK"]');
    assert.ok(inlineTa, '每只股票分析输入框必须位于持仓表行内');
    assert.strictEqual(inlineTa.value, '原有分析');
    inlineTa.value = '行内更新后的分析说明';
    win.document.querySelector('[data-hr-wb="save-draft"]').click();
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(lastDraftBody.draft.stockAnalyses[0].commentary, '行内更新后的分析说明', '保存草稿必须提交行内填写的分析说明');

    win.document.querySelector('[data-hr-wb="request-info"]').click();
    assert.strictEqual(promptCalled, false, '要求补说明不得使用浏览器原生 window.prompt');
    assert.ok(modalCalls.some(m => m.title.includes('要求会员补充说明')), '应使用后台通用弹窗 openAdminModal');

    // 3. 会员端预览页无单股备注列，已发布报告详情页行末直接展示「分析说明」
    win.history.pushState({}, '', '/?main=holdings-review');
    win.HoldingsReview.onPageEnter();
    await new Promise(r => setTimeout(r, 20));
    win.document.querySelector('[data-hr-act="start-new"]').click();
    await new Promise(r => setTimeout(r, 30));
    const memberNewHtml = win.document.getElementById('holdings-review-page-body').innerHTML;
    assert.ok(!memberNewHtml.includes('备注说明'), '会员发起页不提供单股备注说明列');
    assert.strictEqual(win.document.querySelectorAll('input[data-hr-stock-note]').length, 0, '会员发起页不得存在单股备注输入框');
    win.document.getElementById('hr-consent-check').checked = true;
    win.document.getElementById('hr-consent-check').dispatchEvent(new win.Event('change', { bubbles: true }));
    win.document.querySelector('[data-hr-act="submit"]').click();
    await new Promise(r => setTimeout(r, 40));
    assert.strictEqual(lastSubmitBody.stockNotes, undefined, '提交请求不再携带 stockNotes');
    const detailHtml = win.document.getElementById('holdings-review-page-body').innerHTML;
    assert.ok(detailHtml.includes('<th>分析说明</th>') && detailHtml.includes('高股息稳健持有'), '会员详情页须在持仓表最右侧直接展示每只股票的分析说明');
    assert.ok(!detailHtml.includes('<th>备注说明</th>'), '会员详情页不再展示冗余「备注说明」列');
  });

  // ---------- #208 & #209 ----------
  await test('#208/#209 分类下拉紧凑高度 + 编辑器纯 SVG 图标（零文字/零 Emoji）+ 网站通用弹框', async () => {
    const css = read('public/css/knowledge.css');
    assert.ok(/\.ks-edit-fields\s*\{[^}]*align-items:\s*center/.test(css), '#208 .ks-edit-fields 须垂直居中，防止被 26px 标题行拉高');
    assert.ok(/\.ks-edit-fields select\s*\{[^}]*height:\s*32px/.test(css), '#208 桌面端分类下拉框高度须收口为紧凑 32px');
    assert.ok(/@media\s*\(max-width:\s*760px\)[\s\S]*\.ks-edit-fields select\s*\{[^}]*min-height:\s*44px[^}]*font-size:\s*16px/.test(css), '#208 移动端分类下拉框须保持 44px 与 16px');

    const indexHtml = read('public/index.html');
    const htmlDom = new JSDOM(indexHtml);
    // #271：顶栏直接保留返回、抽屉与「更多工具」纯 SVG 图标按钮，其余次要工具收纳进 #ks-studio-more-menu 下拉菜单
    const topIconIds = ['ks-edit-cancel', 'ks-studio-drawer-toggle', 'ks-studio-more-btn'];
    for (const id of topIconIds) {
      const btn = htmlDom.window.document.getElementById(id);
      assert.ok(btn, `顶栏按钮 #${id} 应存在`);
      assert.ok(btn.querySelector('svg'), `顶栏辅助按钮 #${id} 须使用 SVG 图标`);
      assert.strictEqual(btn.textContent.trim(), '', `顶栏辅助按钮 #${id} 不得混排文字`);
      assert.ok(btn.getAttribute('title') && btn.getAttribute('aria-label'), `顶栏辅助按钮 #${id} 须具备 title 与 aria-label`);
    }
    const moreMenu = htmlDom.window.document.getElementById('ks-studio-more-menu');
    assert.ok(moreMenu && moreMenu.classList.contains('hidden'), '#271 更多工具菜单默认须折叠隐藏');
    const collapsedItemIds = [
      'ks-studio-wide-toggle', 'ks-studio-outline-toggle', 'ks-studio-fullscreen-toggle',
      'ks-export-pdf', 'ks-export-md',
    ];
    for (const id of collapsedItemIds) {
      const btn = moreMenu.querySelector('#' + id);
      assert.ok(btn, `次要工具按钮 #${id} 应收纳在 #ks-studio-more-menu 内`);
      assert.ok(btn.querySelector('svg'), `次要工具按钮 #${id} 须带 SVG 图标`);
      assert.ok(btn.getAttribute('title') && btn.getAttribute('aria-label'), `次要工具按钮 #${id} 须具备 title 与 aria-label`);
    }
    for (const id of ['ks-import-url', 'ks-import-file']) {
      const btn = htmlDom.window.document.querySelector('.ks-studio-topbar .ks-edit-actions #' + id);
      assert.ok(btn, `#284 导入按钮 #${id} 应置于发布文章所在顶栏行`);
      assert.ok(btn.querySelector('svg'), `导入按钮 #${id} 须带 SVG 图标`);
      assert.ok(btn.getAttribute('title') && btn.getAttribute('aria-label'), `导入按钮 #${id} 须具备 title 与 aria-label`);
    }
    assert.strictEqual(htmlDom.window.document.getElementById('ks-save-draft').textContent.trim(), '保存草稿', '保留主按钮文字：保存草稿');
    assert.strictEqual(htmlDom.window.document.getElementById('ks-publish').textContent.trim(), '发布文章', '保留主按钮文字：发布文章');

    // 在真实 JSDOM 中加载 dialog.js + cunzaimarkdown 同源单文件包（真实 Tiptap Headless，验证工具栏 DOM 与通用弹框闭环）
    const dom = new JSDOM('<!doctype html><html><body><div id="ed-host"></div></body></html>', { url: 'https://example.test/', runScripts: 'dangerously' });
    const win = dom.window;
    win.requestAnimationFrame = fn => setTimeout(fn, 0);
    win.cancelAnimationFrame = id => clearTimeout(id);
    let promptCalled = false;
    win.prompt = () => { promptCalled = true; return 'https://should-not-use-native.test'; };
    win.eval(read('public/shared/dialog.js'));
    win.eval(read('public/vendor/cunzaimarkdown/reader.iife.min.js'));
    win.eval(read('public/vendor/cunzaimarkdown/editor.iife.min.js'));

    const host = win.document.getElementById('ed-host');
    const editor = win.SiteMarkdownEditor.create(host, {
      preset: 'full',
      initialMode: 'wysiwyg',
      uiAdapter: { openModal: win.projectModal, prompt: win.projectPrompt },
    });

    const tbBtns = Array.from(host.querySelectorAll('.se-toolbar .se-tb-btn'));
    assert.ok(tbBtns.length >= 20, '编辑器工具栏应具备完整格式化按钮');
    const labeledDropdownTriggers = new Map([
      ['se-heading-trigger', '正文'],
      ['se-fs-trigger', '字号'],
    ]);
    for (const btn of tbBtns) {
      assert.ok(btn.querySelector('svg.se-ico'), `工具栏按钮 ${btn.getAttribute('data-se-cmd') || btn.className} 必须渲染 SVG 图标`);
      const matchedDropdown = Array.from(labeledDropdownTriggers.entries()).find(([cls]) => btn.classList.contains(cls));
      const text = btn.textContent.trim();
      if (matchedDropdown) {
        assert.strictEqual(text, matchedDropdown[1], `下拉选择触发器 .${matchedDropdown[0]} 应仅展示紧凑中文状态标签（无 Emoji）`);
      } else {
        assert.strictEqual(text, '', `工具栏图标按钮 ${btn.getAttribute('data-se-cmd') || btn.className} 不得包含文字或 Emoji`);
      }
      assert.ok(btn.getAttribute('title') && btn.getAttribute('aria-label'), `工具栏按钮 ${btn.getAttribute('data-se-cmd') || btn.className} 必须有 title 与 aria-label`);
    }
    assert.strictEqual(host.querySelector('.se-inline-modal'), null, '不得再使用散落的内嵌 .se-inline-modal 条');

    // 点击「表格」按钮 → 弹出网站通用弹框 #project-modal 并插入 4×4 表格
    host.querySelector('.se-toolbar [data-se-cmd="table"]').dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    const modal = win.document.getElementById('project-modal');
    assert.ok(modal && modal.classList.contains('show'), '表格弹窗必须复用网站通用弹框 #project-modal');
    modal.querySelector('[data-tbl-preset="4x4"]').click();
    assert.strictEqual(host.querySelectorAll('table tr').length, 4, '点击 4×4 预设应插入 4 行表格');
    assert.strictEqual(host.querySelectorAll('table tr')[0].children.length, 4, '点击 4×4 预设应插入 4 列表格');
    assert.ok(!modal.classList.contains('show'), '插入后通用弹框应自动关闭');

    // 点击「链接」按钮 → 走网站通用弹框而非 window.prompt
    editor.setMode('source');
    host.querySelector('.se-toolbar [data-se-cmd="link"]').dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    assert.strictEqual(promptCalled, false, '插入链接绝不得调用浏览器原生 window.prompt');
    assert.ok(modal.classList.contains('show'), '插入链接须打开网站通用弹框');
    modal.querySelector('#se-link-url').value = 'https://www.bilibili.com';
    modal.querySelector('#project-modal-confirm').click();
    await new Promise(r => setTimeout(r, 10));
    assert.ok(editor.getValue().includes('https://www.bilibili.com'), '确认后应写入链接');

    // 点击「视频」按钮 → 走网站通用弹框并插入 B 站视频原子节点
    editor.setMode('wysiwyg');
    host.querySelector('.se-toolbar [data-se-cmd="video"]').dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    assert.ok(modal.classList.contains('show'), '插入视频须打开网站通用弹框');
    modal.querySelector('#se-vid-url').value = 'https://www.bilibili.com/video/BV1xx411c7mD';
    modal.querySelector('#se-vid-title').value = '年报解读';
    modal.querySelector('#project-modal-confirm').click();
    await new Promise(r => setTimeout(r, 10));
    assert.ok(host.querySelector('.se-video-node'), '确认后应插入 videoEmbed 节点');
    assert.ok(editor.getValue().includes('@[video](https://www.bilibili.com/video/BV1xx411c7mD/ "年报解读")'), '应序列化标准 @[video] 指令');

    editor.destroy();
  });

  // ---------- #210 ----------
  await test('#210 港股 12 年季报不截断、分红历史完整、0 元占位过滤、重复事件去重与前端渲染闭环', () => {
    const hkSvc = require('../services/hkSecurityAnalysis');
    // 构造 12 年（2014–2025）港股季报数据（48 期）模拟 00762.HK 中国联通
    const reportFacts = [];
    const dividends = [];
    for (let yr = 2025; yr >= 2014; yr--) {
      for (const [md, pt] of [['12-31', 'annual'], ['09-30', 'q3'], ['06-30', 'semiannual'], ['03-31', 'q1']]) {
        reportFacts.push({
          period_end: `${yr}-${md}`, period_type: pt, announced_at: `${yr + 1}-03-20`,
          statement_scope: 'consolidated', currency: 'CNY', source_version: 'v1', company_id: 7226,
          report_ids: [{ kind: 'income', report_id: yr * 10 }],
          profit: pt === 'annual' ? 15e9 + (yr - 2014) * 1e9 : 8e9,
          revenue: 300e9, equity: 350e9, assets: 650e9, liabilities: 300e9,
          dividendAmount: pt === 'annual' ? 8e9 : null, payoutRatioSource: pt === 'annual' ? 0.55 : null,
          totalProfit: 22e9, interestExpense: 1e9, cash: 50e9, operating: 80e9, currency_unverified: false,
        });
      }
      // 真实官方分红（CNY）
      dividends.push({
        ts_code: '00762.HK', end_date: `${yr}1231`, ann_date: `${yr + 1}0319`, ex_date: `${yr + 1}0603`, pay_date: `${yr + 1}0625`,
        cash_div_tax: 0.25, total_cash_amount: 8e9, currency: 'CNY', div_proc: '实施',
      });
      // 毒性夹具 1：理杏仁无分红季度占位行（0 元、无 ex_date、无总额）且双份重复
      dividends.push({
        ts_code: '00762.HK', end_date: `${yr}1201`, ann_date: `${yr}0418`, ex_date: null, pay_date: null,
        cash_div_tax: 0, total_cash_amount: null, currency: 'HKD', div_proc: '实施',
      });
      dividends.push({
        ts_code: '00762.HK', end_date: `${yr}1201`, ann_date: `${yr}0418`, ex_date: null, pay_date: null,
        cash_div_tax: 0, total_cash_amount: null, currency: 'HKD', div_proc: '实施',
      });
    }
    // 毒性夹具 2：2026-06-03 同除权日跨来源裸 ID 重复行（fpe=null, total_cash_amount=null）
    dividends.push({ ts_code: '00762.HK', end_date: null, ex_date: '20260603', cash_div_tax: 0.25, total_cash_amount: null, currency: 'CNY', div_proc: '实施' });
    dividends.push({ ts_code: '00762.HK', end_date: null, ex_date: '20260603', cash_div_tax: 0.25, total_cash_amount: null, currency: 'CNY', div_proc: '实施' });

    const valuations = [
      { trade_date: '20250603', close: 8.5, pe_ttm: 11, pb: 0.8, total_mv: 26000000, total_share: 3059812, dv_ttm: 5.5, adj_factor: 1 },
      { trade_date: '20260603', close: 9.2, pe_ttm: 11.5, pb: 0.85, total_mv: 28150000, total_share: 3059812, dv_ttm: 5.2, adj_factor: 1 },
    ];
    const analysis = hkSvc.buildHkAnalysis(
      { meta: { name: '中国联通', list_date: '20000622' }, valuations, dividends, events: [], reportFacts, fxToCny: { HKD: 0.91 } },
      { tsCode: '00762.HK', today: '20261205', isoToday: '2026-12-05', fxToCny: { HKD: 0.91 } }
    );

    assert.strictEqual(analysis.stability.years.length, 12, '12 年年报必须完整保留，不得被 20 期硬截断成 5 年');
    assert.strictEqual(analysis.stability.dividend_history.length, 12, 'dividend_history 必须完整生成 12 条有效分红（过滤 0 元占位行与裸 ID 重复行）');
    assert.strictEqual(analysis.valuation.dividend_is_estimated, false, '0 元占位行不得将精确官方分红污染成估算');
    const yr2025 = analysis.stability.years.find(y => y.year === '2025');
    assert.strictEqual(yr2025.dividend_details.length, 1, '2025 年重复裸 ID 分红行必须去重为 1 条');
    assert.ok(yr2025.dividend_details[0].cash_div > 0, 'dividend_details 必须含 cash_div 供悬停提示渲染');

    // 验证 safeSnapshotOf 对存量空 dividend_history 的 hk-8 快照纯内存回填
    const legacyHk8 = JSON.parse(JSON.stringify(analysis));
    legacyHk8.stability.dividend_history = [];
    legacyHk8.stability.years.forEach(y => y.dividend_details.forEach(d => { delete d.cash_div; }));
    const patched = hkSvc.publicSnapshotOf(legacyHk8);
    assert.strictEqual(patched.stability.dividend_history.length, 12, '存量空 dividend_history 快照须纯内存回填');

    // 真实 JSDOM 渲染 stock-analysis-chart.js，验证顶部累计分红、累计分红率与历史分红表格均无「--」与误标「未分红」
    const dom = new JSDOM('<!doctype html><html><body><div id="stock-analysis-stability"></div></body></html>', { runScripts: 'dangerously' });
    const win = dom.window;
    win.escapeHtml = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    win.CoreDate = { todayInZone: () => '2026-12-05', subtractYears: (d, n) => `${Number(d.slice(0, 4)) - n}${d.slice(4)}` };
    win.DateRangeControl = { render: () => '<div id="stock-analysis-dividend-range"></div>', bind: () => {} };
    win.ChartInteraction = { bind: () => {} };
    win.stockAnalysisState = { data: { display: { currency: 'HKD' } } };
    win.stockAnalysisCurrencyName = () => '港元';
    win.stockAnalysisMoney = v => (Number(v) / 1e8).toFixed(2) + '亿港元';
    win.stockAnalysisNumber = (v, d = 2) => v == null ? '--' : Number(v).toFixed(d);
    win.stockAnalysisPercent = v => v == null ? '--' : (Number(v) * 100).toFixed(2) + '%';

    win.eval(read('public/js/stock-analysis-chart.js'));

    // 场景 A：新版完整快照
    win.stockAnalysisRenderStability(analysis.stability);
    const summaryNums = Array.from(win.document.querySelectorAll('.stock-analysis-period-summary strong')).map(el => el.textContent.trim());
    assert.ok(summaryNums[1].includes('亿港元') && summaryNums[1] !== '--', `累计分红金额不得为 --，实际：${summaryNums[1]}`);
    assert.ok(summaryNums[3].endsWith('%') && summaryNums[3] !== '--', `累计分红率不得为 --，实际：${summaryNums[3]}`);
    const histBody = win.document.querySelector('.stock-analysis-history tbody').textContent;
    assert.ok(!histBody.includes('未分红'), '有分红的港股年度不得在历史分红表中显示「未分红」');

    // 场景 B：未重算的存量快照（dividend_history: []）前端兜底也能正确显示累计分红与明细
    win.stockAnalysisRenderStability(legacyHk8.stability);
    const legacyNums = Array.from(win.document.querySelectorAll('.stock-analysis-period-summary strong')).map(el => el.textContent.trim());
    assert.ok(legacyNums[1].includes('亿港元') && legacyNums[1] !== '--', `存量空 dividend_history 快照累计分红也应正确计算，实际：${legacyNums[1]}`);
    assert.ok(legacyNums[3].endsWith('%') && legacyNums[3] !== '--', `存量空 dividend_history 快照累计分红率也应正确计算，实际：${legacyNums[3]}`);
    assert.ok(!win.document.querySelector('.stock-analysis-history tbody').textContent.includes('未分红'), '存量快照历史表回退 dividend_details 后不得显示「未分红」');
  });

  // ---------- #211 ----------
  await test('#211 港股利润表毛利缩进与顺序修正 + 全表零顶层 subtotal + 去绛红色', () => {
    const presentation = require('../domain/statementPresentation');
    const dict = require('../dataAccess/lixingerReportMetrics');
    const ruleText = fs.readFileSync(dict.HIERARCHY_RULE_FILE, 'utf8');
    const lines = ruleText.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#'));

    // 1. 全表不变量：所有市场/类型中不得存在顶层分组代表行被标成 subtotal（无 › 且 rep_group 非空）
    const badTopSubtotals = [];
    const hkNonFinIncomeRules = new Map();
    const hkOrder = [];
    for (const line of lines) {
      const [market, tableType, statement, code, groupPath, rowRole, parentCode, evidenceStatus, candidateParent, repGroup, ruleVersion] = line.split('|');
      if (rowRole === 'subtotal' && repGroup && !String(groupPath || '').includes('›')) {
        badTopSubtotals.push(`${market}|${tableType}|${statement}|${code}`);
      }
      if (market === 'HK' && tableType === 'non_financial' && statement === 'income') {
        hkOrder.push(code);
        hkNonFinIncomeRules.set(code, {
          group_path: groupPath, row_role: rowRole, parent_code: parentCode || null,
          evidence_status: evidenceStatus, candidate_parent: candidateParent || null,
          rep_group: repGroup || null, rule_version: ruleVersion,
        });
      }
    }
    assert.deepStrictEqual(badTopSubtotals, [], `全表不得残留顶层 subtotal 代表行，发现：${badTopSubtotals.join(', ')}`);

    // 2. 模拟 00762.HK 利润表通过真实 buildStatementPresentation 产出
    const sampleCodes = [
      ['ps.toi', '营业总收入'], ['ps.oi', '营业收入'], ['ps.oc', '营业成本'],
      ['ps.gp', '毛利'], ['ps.gp_m', '毛利率'], ['ps.ae', '管理费用'],
      ['ps.fe', '财务费用'], ['ps.fc', '(其中)融资成本'], ['ps.iiife', '(其中)利息收入'],
      ['ps.ooe', '其他业务成本'], ['ps.tp', '利润总额'], ['ps.ite', '所得税费用'], ['ps.np', '净利润'],
    ];
    const orderedSample = sampleCodes.slice().sort((a, b) => hkOrder.indexOf(a[0]) - hkOrder.indexOf(b[0]));
    const metrics = orderedSample.map(([code, name]) => ({
      code, name,
      context_rules: [{ context: 'HK|non_financial', rule: hkNonFinIncomeRules.get(code) }],
    }));
    const visibleFields = orderedSample.map(([code, label]) => ({
      code, label, section: hkNonFinIncomeRules.get(code).group_path,
      values: [{ value: 100, status: 'available' }],
    }));
    const built = presentation.buildStatementPresentation(visibleFields, { metrics, statement: 'income' });
    const idxOf = code => built.rows.findIndex(r => r.kind === 'field' && r.code === code);
    const rowOf = code => built.rows.find(r => r.kind === 'field' && r.code === code);

    const gpRow = rowOf('ps.gp');
    const tpRow = rowOf('ps.tp');
    const ooeRow = rowOf('ps.ooe');
    assert.strictEqual(gpRow.depth, 1, '毛利须为二级缩进（depth=1），不得与利润总额并排');
    assert.strictEqual(gpRow.row_role, 'total', '毛利归属二级结构行（total，青绿 #0f766e），不再误标为三级绛红 subtotal');
    assert.strictEqual(tpRow.depth, 0, '利润总额保持顶层（depth=0）');
    assert.strictEqual(gpRow.group_id, 'group:营业成本及费用', '毛利须归属「营业成本及费用」分组');
    assert.strictEqual(ooeRow.group_id, 'group:营业成本及费用', '其他业务成本须归属「营业成本及费用」，不得错排在营业收入下');
    assert.ok(idxOf('ps.oc') < idxOf('ps.gp') && idxOf('ps.gp') < idxOf('ps.ae'), '毛利必须紧随营业成本之后、管理费用之前展示');

    // 3. 配色层次：二级 total 为深青绿 #0f766e（毛利随之变青绿），同时保留现金流等三级小计 #9f1239 区分（#88/#161/#164）
    const css = read('public/css/stock-analysis.css');
    assert.match(css, /\.statement-role-total th[^{]*\{[^}]*color:#0f766e/, '二级 total 须为深青绿 #0f766e');
    assert.match(css, /\.statement-role-subtotal th\{[^}]*color:#9f1239/, '三级小计保持绛红 #9f1239 区分');
  });

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();

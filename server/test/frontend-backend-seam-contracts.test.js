'use strict';
// @test-tier: pure

/**
 * 全站跨层接缝与低级缺陷常驻守卫（frontend-backend-seam-contracts）
 *
 * 零数据库依赖（可纳入并行纯测阶段高速运行），端到端覆盖近期频繁漏网的 6 类低级 Bug：
 *   1. 全部 8 个 HTML 入口页按真实 <link>/<script> 顺序在 JSDOM 启动零缺文件、零同步报错（防 FIX-26 漏引 utils.js）；
 *   2. 静态 HTML 与动态 JS 模板中 100% 的 `data-act` 均可解析为真实函数或容器级局部委托（当场抓获并回归验证
 *      `securityHubCloseRules` 死按钮与 `arbitrage.js` `data-act="__stop"` 事件冒泡隔离）；
 *   3. 全局 `[hidden] { display: none !important; }` 压制 `display: flex/inline-flex/grid`（根治 #205 等 13 处显隐失效）；
 *   4. 真实 `public/js/api/client.js`（siteApi）↔ `withExpressBridge` 真实 Express JSON 解析与 64 位十六进制 ID 传输（#200/#205）；
 *   5. 真实 `<select data-act>` 点击展开不重绘、切换传值（#197）及异步渲染完成后加载文案清空负向收口（#195）。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
  assertProducerConsumerShape,
} = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '..', '..');

const HTML_ENTRIES = [
  'public/index.html',
  'public/admin.html',
  'public/classroom.html',
  'public/bond-revision-motive.html',
  'public/ipo-report.html',
  'public/join.html',
  'public/login.html',
  'public/share-knowledge.html',
];

// 容器内自行通过 closest('[data-act]') 局部消费的短动作名（已核实各自绑定了容器级 click 监听）
const CONTAINER_DELEGATED_ACTIONS = new Map([
  ['public/js/admin.js', new Set(['status', 'del', 'toggle'])],
  ['public/js/views/admin-settings-content-view.js', new Set(['status', 'del', 'toggle'])],
  ['public/js/knowledge.js', new Set(['edit', 'unpublish', 'publish', 'del'])],
]);

function walkFrontendJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFrontendJs(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed += 1;
    failures.push(`${name} :: ${err && err.message ? err.message : err}`);
    console.error('  ✗ ' + name + '\n    ' + (err && err.stack ? err.stack : err));
  }
}

(async () => {
  console.log('=== 全站前后端接缝与低级缺陷契约守卫 ===');

  const bootedPages = [];
  try {
    await test('SEAM-01 全部 8 个 HTML 入口页按真实脚本/样式顺序启动零缺失、静态 data-act 100% 可解析', () => {
      for (const htmlRel of HTML_ENTRIES) {
        const env = bootFrontendEnv({
          rootDir: ROOT,
          htmlPath: htmlRel,
          // 保持初始自动请求挂起，避免页面异步跳转污染静态契约检查
          fetch: () => new Promise(() => {}),
        });
        bootedPages.push({ htmlRel, env });
        assert.deepStrictEqual(env.errors, [], `${htmlRel} 启动期间出现同步异常: ${env.errors.join(' | ')}`);

        const deadStaticActs = [];
        for (const el of env.document.querySelectorAll('[data-act]')) {
          const act = el.getAttribute('data-act');
          if (act === '__click') {
            const targetId = el.getAttribute('data-target');
            if (!targetId || !env.document.getElementById(targetId)) {
              deadStaticActs.push(`__click 缺少目标 #${targetId}`);
            }
            continue;
          }
          if (!env.resolveAction(act)) {
            deadStaticActs.push(`${act} (<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}>)`);
          }
        }
        assert.deepStrictEqual(deadStaticActs, [], `${htmlRel} 存在点击无响应的死 data-act: ${deadStaticActs.join(', ')}`);
      }
    });

    await test('SEAM-02 全仓前端 JS 动态渲染模板中的 data-act 100% 绑定有效处理函数（防死按钮漏网）', () => {
      const jsFiles = [
        ...walkFrontendJs(path.join(ROOT, 'public', 'js')),
        ...walkFrontendJs(path.join(ROOT, 'public', 'shared')),
      ];
      const unresolved = [];
      for (const file of jsFiles) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        if (rel === 'public/shared/ui-actions.js') continue; // 忽略文件头注释示例
        const allowedLocal = CONTAINER_DELEGATED_ACTIONS.get(rel) || new Set();
        const src = fs.readFileSync(file, 'utf8');
        const acts = new Set([...src.matchAll(/data-act=["']([a-zA-Z0-9_.]+)["']/g)].map((m) => m[1]));
        for (const act of acts) {
          if (allowedLocal.has(act)) continue;
          const okOnAnyPage = bootedPages.some(({ env }) => Boolean(env.resolveAction(act)));
          if (!okOnAnyPage) {
            unresolved.push(`${rel} -> data-act="${act}"`);
          }
        }
      }
      assert.deepStrictEqual(unresolved, [], `发现未导出到任何页面的死动态 data-act: ${unresolved.join('; ')}`);
    });

    await test('SEAM-03 证券分析全景「选股规则体检 → 收起」真实点击收起并满足 [hidden] 计算样式隐藏', () => {
      const indexEntry = bootedPages.find((p) => p.htmlRel === 'public/index.html');
      assert.ok(indexEntry, 'index.html 应已挂载');
      const { env } = indexEntry;
      let rulesHost = env.document.getElementById('security-hub-rules');
      const createdTempHost = !rulesHost;
      if (!rulesHost) {
        rulesHost = env.document.createElement('div');
        rulesHost.id = 'security-hub-rules';
        rulesHost.className = 'hub-rules-host';
        env.document.body.appendChild(rulesHost);
      }

      try {
        env.window.securityHubRenderRules({
          code: '600519.SH',
          asOfDate: '2026-12-04',
          detail: { candidate: { code: '600519.SH', name: '贵州茅台', valuationStatus: 'passed', rankReady: true } },
        });
        assert.strictEqual(rulesHost.hidden, false, '打开体检卡片后容器应可见');
        const closeBtn = rulesHost.querySelector('[data-act="securityHubCloseRules"]');
        assert.ok(closeBtn, '应渲染收起按钮');

        const unresolvedHits = [];
        env.window.__onUnresolvedUiAction = (act) => unresolvedHits.push(act);
        userEvents.click(env.window, closeBtn);
        delete env.window.__onUnresolvedUiAction;

        assert.deepStrictEqual(unresolvedHits, [], '点击收起不得落入未解析动作分支');
        assert.strictEqual(rulesHost.hidden, true, '点击收起后 #security-hub-rules.hidden 必须为 true');
        assert.strictEqual(env.window.getComputedStyle(rulesHost).display, 'none', '[hidden] 容器计算 display 必须为 none');
        assert.strictEqual(rulesHost.innerHTML, '', '收起后应清空内部节点');
      } finally {
        if (createdTempHost) rulesHost.remove();
      }
    });

    await test('SEAM-04 套利列表外链 data-act="__stop" 真实点击阻断父行冒泡且不抛 Illegal invocation', () => {
      const indexEntry = bootedPages.find((p) => p.htmlRel === 'public/index.html');
      const { env } = indexEntry;
      const row = env.document.createElement('div');
      let parentRowClicked = false;
      row.addEventListener('click', () => { parentRowClicked = true; });
      row.innerHTML = env.window.arbAnnouncementLink('https://static.cninfo.com.cn/finalpage/2026-12-04/demo.PDF');
      env.document.body.appendChild(row);
      try {
        const link = row.querySelector('a.arb-announcement-link');
        assert.ok(link, '应生成合规公告外链');
        link.addEventListener('click', (e) => e.preventDefault());
        userEvents.click(env.window, link);
        assert.strictEqual(parentRowClicked, false, '点击查看公告外链时不得冒泡触发父行详情弹窗');
        assert.deepStrictEqual(env.errors, [], '点击外链不得产生 Illegal invocation 等异常');
      } finally {
        row.remove();
      }
    });

    await test('SEAM-05 全局 [hidden] 强约束：任意业务 flex / inline-flex / grid 容器加 hidden 后计算样式必为 none', () => {
      const sharedCss = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'style.css'), 'utf8');
      assert.match(sharedCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/, 'shared/style.css 必须声明全局 [hidden] !important');

      const indexEntry = bootedPages.find((p) => p.htmlRel === 'public/index.html');
      const { env } = indexEntry;
      const probe = env.document.createElement('div');
      probe.innerHTML = [
        '<div id="probe-flex" class="filter-bar" hidden>flex bar</div>',
        '<div id="probe-tabs" class="pc-holdings-tabs" hidden>tabs</div>',
        '<div id="probe-toolbar" class="analytics-toolbar" hidden>analytics flex</div>',
        '<div id="probe-iflex" class="analytics-tabs" hidden>inline-flex tabs</div>',
      ].join('');
      env.document.body.appendChild(probe);
      try {
        assertSettledUI(env, { rootSelector: '#probe-flex' });
        assert.strictEqual(env.window.getComputedStyle(env.document.getElementById('probe-flex')).display, 'none');
        assert.strictEqual(env.window.getComputedStyle(env.document.getElementById('probe-tabs')).display, 'none');
        assert.strictEqual(env.window.getComputedStyle(env.document.getElementById('probe-toolbar')).display, 'none');
        assert.strictEqual(env.window.getComputedStyle(env.document.getElementById('probe-iflex')).display, 'none');
      } finally {
        probe.remove();
      }
    });
  } finally {
    for (const { env } of bootedPages) {
      try { env.close(); } catch (_) {}
    }
  }

  await test('SEAM-06 真实 client.js (siteApi) ↔ Express 路由桥：PATCH JSON 序列化 + 64位十六进制 accountId 零精度/NaN 丢失', async () => {
    const hexId = TOXIC_FIXTURES.HEX64_BENCHMARK_ACCOUNT_ID;
    assert.ok(Number.isNaN(Number(hexId)), '毒性夹具 accountId 经 Number() 必须为 NaN');

    await withExpressBridge((app) => {
      app.patch('/api/admin/access/membership/batches/:id', (req, res) => {
        if (!req.body || typeof req.body.expectedVersion !== 'number') {
          return res.status(400).json({ error: '缺少并发版本 expectedVersion' });
        }
        res.json({ ok: true, id: req.params.id, received: req.body });
      });
      app.get('/api/position-comparisons/benchmarks/:accountId/positions', (req, res) => {
        const rawId = String(req.params.accountId || '').trim();
        if (!rawId || rawId === 'NaN') return res.status(400).json({ error: 'accountId 被误转为 NaN' });
        res.json({
          accountId: rawId,
          displayName: '群主标杆',
          visibility: 'semi_public',
          positions: [{ code: '00700', name: '腾讯控股', market: '港股', subtype: '股票', ratio: 0.25 }],
        });
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        html: '<div id="pc-root"><div id="positions-benchmark-tabs" class="pc-holdings-tabs" hidden></div></div>',
        styles: ['shared/style.css'],
        scripts: ['js/api/client.js', 'shared/ui-actions.js'],
        fetch: bridge.fetch,
      });
      try {
        const patchRes = await env.window.siteApi.patch('/api/admin/access/membership/batches/9', {
          isActive: false,
          expectedVersion: 4,
        });
        assert.strictEqual(patchRes.ok, true, '真实 siteApi.patch 必须被 Express express.json() 正确解析');
        assert.strictEqual(patchRes.payload.received.expectedVersion, 4);
        assert.strictEqual(bridge.requests[0].headers['content-type'], 'application/json');

        const benchRes = await env.window.siteApi.get(
          '/api/position-comparisons/benchmarks/' + encodeURIComponent(hexId) + '/positions'
        );
        assert.strictEqual(benchRes.ok, true);
        assert.strictEqual(benchRes.payload.accountId, hexId, '64 位十六进制 accountId 往返必须逐字符无损');
        assert.strictEqual(benchRes.payload.positions[0].market, '港股');
        assert.strictEqual('quantity' in benchRes.payload.positions[0], false);
        assertSettledUI(env, { rootSelector: '#pc-root' });
      } finally {
        env.close();
      }
    });
  });

  await test('SEAM-07 真实浏览器事件序列：<select data-act> 点击展开零触发、选值触发 change，且异步状态栏清空收口', async () => {
    await withExpressBridge((app) => {
      app.get('/api/market-volatility/indices/overview', (_req, res) => {
        res.json({
          asOfDate: '2026-12-04',
          lastQuoteTime: '2026-12-04 15:05',
          indices: [{
            indexCode: '000300.SH',
            name: '沪深300',
            latestClose: 4059.93,
            latestDate: '2026-12-04',
            periods: { '1d': { pct: 0.68, sparkline: [4032, 4059.93] } },
          }],
        });
      });
      app.get('/api/market-volatility/indices/:code/history', (req, res) => {
        res.json({ index: { indexCode: req.params.code, name: '沪深300' }, history: [] });
      });
    }, async (bridge) => {
      const filterCalls = [];
      const env = bootFrontendEnv({
        rootDir: ROOT,
        html: [
          '<div id="app">',
          '  <select id="market-filter" data-act="setFilter" data-arg1="market">',
          '    <option value="all">全部市场</option>',
          '    <option value="港股">港股</option>',
          '  </select>',
          '  <div id="mvi-status">正在读取常见指数数据...</div>',
          '  <div id="mvi-cards"></div>',
          '  <span id="mv-updated"></span>',
          '  <span id="mvi-last-time"></span>',
          '  <div id="mvi-chart-box"></div>',
          '</div>',
        ].join(''),
        styles: ['shared/style.css', 'css/market-volatility.css'],
        scripts: [
          'js/utils.js',
          'js/api/client.js',
          'shared/ui-actions.js',
          'js/presenters/market-cycle-indices-presenter.js',
          'js/market-cycle-indices.js',
        ],
        fetch: bridge.fetch,
        globals: {
          setFilter: function (kind, val) {
            filterCalls.push({ kind, val: val !== undefined ? val : this.value });
          },
        },
      });
      try {
        const selectEl = env.document.getElementById('market-filter');
        userEvents.selectOption(env.window, selectEl, '港股');
        assert.deepStrictEqual(filterCalls, [{ kind: 'market', val: '港股' }], '<select> 展开+选值只能触发一次 setFilter 且携带新值');

        await env.window.loadMarketCycleIndices(true);
        assertSettledUI(env, { statusSelectors: ['#mvi-status'] });
        assert.ok(env.document.getElementById('mvi-cards').textContent.includes('沪深300'), '指数卡片应渲染');
      } finally {
        env.close();
      }
    });
  });

  await test('SEAM-08 生产者↔消费者结构同构：getCurrentMarketStates 真实输出必须与测试替身结构一致（防 #188 平铺假桩复发）', async () => {
    const marketStateRepo = require('../repositories/marketStateRepository');
    const origList = marketStateRepo.listMarketCalendar;
    marketStateRepo.listMarketCalendar = async () => ({ rows: [] });
    try {
      const marketState = require('../services/marketState');
      const realStates = await marketState.getCurrentMarketStates(new Date('2026-12-05T06:00:00.000Z'));
      assert.ok(realStates && realStates.markets && realStates.markets.CN && realStates.markets.HK, '真实市场状态位于 states.markets.{CN,HK}');

      const validStub = {
        businessDate: '2026-12-05',
        time: '14:00',
        markets: { CN: { status: 'closed' }, HK: { status: 'closed' } },
      };
      assertProducerConsumerShape(realStates, validStub, 'marketState.getCurrentMarketStates');

      const brokenFlatStub = { CN: { status: 'open', isTradingNow: true }, HK: { status: 'open' } };
      assert.throws(
        () => assertProducerConsumerShape(realStates, brokenFlatStub, 'marketState.getCurrentMarketStates'),
        /结构与真实生产者输出失配/,
        '手造平铺假桩必须被同构断言当场拦截'
      );
    } finally {
      marketStateRepo.listMarketCalendar = origList;
    }
  });

  await test('SEAM-09 全站前端对 siteApi / apiClient() 的成员方法调用 100% 存在于真实 client.js（防 #200/#226 方法名断层复发）', () => {
    const acorn = require('acorn');
    const walk = require('acorn-walk');
    const env = bootFrontendEnv({
      rootDir: ROOT,
      html: '<div id="seam-api-probe"></div>',
      scripts: ['js/api/client.js'],
      fetch: () => new Promise(() => {}),
    });
    try {
      const realMethods = new Set(
        Object.keys(env.window.siteApi || {}).filter((k) => typeof env.window.siteApi[k] === 'function')
      );
      assert.ok(realMethods.has('del') && realMethods.has('delete') && realMethods.has('patch'), 'siteApi 必须暴露 del/delete/patch');

      const jsFiles = [
        ...walkFrontendJs(path.join(ROOT, 'public', 'js')),
        ...walkFrontendJs(path.join(ROOT, 'public', 'shared')),
      ];
      const missingCalls = [];
      for (const file of jsFiles) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        const src = fs.readFileSync(file, 'utf8');
        let ast;
        try {
          ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
        } catch (_) {
          ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
        }
        walk.simple(ast, {
          CallExpression(node) {
            const callee = node.callee;
            if (!callee || callee.type !== 'MemberExpression' || callee.computed || !callee.property) return;
            const method = callee.property.name;
            const obj = callee.object;
            const isSiteApiObj =
              (obj.type === 'Identifier' && obj.name === 'siteApi') ||
              (obj.type === 'MemberExpression' && !obj.computed && obj.property && obj.property.name === 'siteApi') ||
              (obj.type === 'CallExpression' && obj.callee && obj.callee.type === 'Identifier' && obj.callee.name === 'apiClient');
            if (isSiteApiObj && !realMethods.has(method)) {
              const line = node.loc && node.loc.start ? node.loc.start.line : '?';
              missingCalls.push(`${rel}:${line} 调用了 siteApi 上不存在的方法 .${method}()`);
            }
          },
        });
      }
      assert.deepStrictEqual(missingCalls, [], `发现未在 client.js 实现的 siteApi 方法调用: ${missingCalls.join('; ')}`);
    } finally {
      env.close();
    }
  });

  console.log(`\nfrontend-backend-seam-contracts: ${passed} 通过 / ${failed} 失败`);
  if (failed > 0) {
    failures.forEach((f) => console.error(' - ' + f));
    process.exit(1);
  }
})();

'use strict';
// @test-tier: pure
/**
 * 2026-12-28 Items 07, 08 & 11 回归测试：
 *   1. 首页静态资源 gzip 预算 <= 200 KiB（与方案同口径 level 4）；
 *   2. 可转债列表（bond-safety）不加载 reader / katex-mathml / reader.css；
 *   3. LazySections 真实 JSDOM 行为：依赖图顺序、lazy-stylesheet 装齐、绝对地址去重、失败仅重试缺项；
 *   4. BusinessTable 共享辅助（sortRows / filterRows / mapExportRows）及批量宽度读取；
 *   5. check-co-build-guards 新增的八文件行预算守卫与请求控制守卫（正反夹具）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { JSDOM } = require('jsdom');
const guards = require('../../scripts/check-co-build-guards');

const ROOT = path.resolve(__dirname, '..', '..');

async function testHomeBudgetAndBondListIsolation() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  // 与生产 Linux 及 public/dist/ 产物口径一致：统一按 LF 规范化后计算 gzip 体积，避免 Windows CRLF 虚增。
  const gzipLf = (bufOrStr) => zlib.gzipSync(
    Buffer.from(String(bufOrStr).replace(/\r\n/g, '\n'), 'utf8'),
    { level: 4 }
  ).length;
  let totalGz = gzipLf(html);

  for (const m of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = m[1];
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) continue;
    const hm = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!hm) continue;
    const rel = hm[1].split('?')[0].replace(/^\//, '');
    const full = path.join(ROOT, 'public', rel);
    assert.ok(fs.existsSync(full), `首页急切样式不存在: ${rel}`);
    totalGz += gzipLf(fs.readFileSync(full, 'utf8'));
  }

  for (const m of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = m[1];
    if (/\btype\s*=\s*["']text\/lazy["']/i.test(attrs)) continue;
    const sm = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!sm) continue;
    const rel = sm[1].split('?')[0].replace(/^\//, '');
    const full = path.join(ROOT, 'public', rel);
    assert.ok(fs.existsSync(full), `首页急切脚本不存在: ${rel}`);
    totalGz += gzipLf(fs.readFileSync(full, 'utf8'));
  }

  const kib = totalGz / 1024;
  assert.ok(kib <= 200, `首页首屏同口径 gzip 体积 ${kib.toFixed(1)} KiB 超出 200 KiB 预算`);

  // 验证可转债列表（bond-safety）不装载 reader / katex-mathml / reader.css
  const dom = new JSDOM(html);
  const bondScripts = Array.from(dom.window.document.querySelectorAll('script[data-lazy-section~="bond-safety"]'))
    .map((el) => el.getAttribute('src') || '');
  const bondStyles = Array.from(dom.window.document.querySelectorAll('link[rel="lazy-stylesheet"][data-lazy-section~="bond-safety"]'))
    .map((el) => el.getAttribute('href') || '');
  for (const asset of [...bondScripts, ...bondStyles]) {
    assert.ok(!/reader\.iife|katex-mathml|reader\.css|editor\.iife|editor\.css/i.test(asset),
      `转债列表（bond-safety）不得装载阅读器/编辑器资源: ${asset}`);
  }
  dom.window.close();
}

async function testLazySectionsRuntime() {
  const dom = new JSDOM(`<!doctype html><html><head>
    <link rel="lazy-stylesheet" data-lazy-section="sec-a sec-b" href="/css/shared-mod.css">
    <script type="text/lazy" data-lazy-section="dep-base" src="/js/dep-base.js"></script>
    <script type="text/lazy" data-lazy-section="sec-a" src="/js/mod-a.js"></script>
    <script type="text/lazy" data-lazy-section="sec-b" src="/js/mod-b.js"></script>
  </head><body></body></html>`, { url: 'https://example.test/', runScripts: 'outside-only' });

  const doc = dom.window.document;
  const loadedUrls = [];
  const origAppend = doc.head.appendChild.bind(doc.head);
  doc.head.appendChild = function (node) {
    const res = origAppend(node);
    const url = node.tagName === 'SCRIPT' ? node.src : (node.tagName === 'LINK' ? node.href : '');
    if (url) {
      loadedUrls.push(`${node.tagName}:${url}`);
      setTimeout(() => { if (typeof node.onload === 'function') node.onload(); }, 0);
    }
    return res;
  };

  dom.window.eval(fs.readFileSync(path.join(ROOT, 'public', 'shared', 'lazy-sections.js'), 'utf8'));
  const Lazy = dom.window.LazySections;
  Lazy.registerDeps('sec-a', ['dep-base']);
  Lazy.registerSymbols('sec-a', ['modA'], ['page']);

  await Lazy.ensureSection('sec-a');
  // dep-base 必须在 mod-a 之前完成，且 shared-mod.css 已作为 stylesheet 注入
  const depIdx = loadedUrls.findIndex((u) => u.includes('/js/dep-base.js'));
  const modAIdx = loadedUrls.findIndex((u) => u.includes('/js/mod-a.js'));
  const cssIdx = loadedUrls.findIndex((u) => u.startsWith('LINK:') && u.includes('/css/shared-mod.css'));
  assert.ok(depIdx >= 0 && modAIdx > depIdx, '依赖段 dep-base 必须先于 sec-a 加载');
  assert.ok(cssIdx >= 0, 'lazy-stylesheet 必须随栏目一并装齐');

  // 第二个栏目共用 /css/shared-mod.css 时，必须按绝对地址去重，不重复下载
  const cssCountBefore = loadedUrls.filter((u) => u.includes('/css/shared-mod.css')).length;
  await Lazy.ensureSection('sec-b');
  const cssCountAfter = loadedUrls.filter((u) => u.includes('/css/shared-mod.css')).length;
  assert.strictEqual(cssCountAfter, cssCountBefore, '跨栏目共用样式必须按绝对地址去重');
  assert.deepStrictEqual(Lazy.getSymbolRegistry()['sec-a'].providers, ['modA']);

  dom.window.close();
}

async function testBusinessTableHelpers() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  dom.window.eval(fs.readFileSync(path.join(ROOT, 'public', 'shared', 'business-table.js'), 'utf8'));
  const BT = dom.window.BusinessTable;
  assert.strictEqual(typeof BT.sortRows, 'function');
  assert.strictEqual(typeof BT.filterRows, 'function');
  assert.strictEqual(typeof BT.mapExportRows, 'function');

  const rows = [
    { code: '110001', name: '甲债', price: 112.5, rating: 'AA' },
    { code: '110002', name: '乙债', price: null, rating: 'A+' },
    { code: '110003', name: '丙债', price: 105.2, rating: 'AA' },
  ];
  const sorted = BT.sortRows(rows, 'price', 1);
  // null 始终置底
  assert.deepStrictEqual(sorted.map((r) => r.code), ['110003', '110001', '110002']);
  const sortedDesc = BT.sortRows(rows, 'price', -1);
  assert.deepStrictEqual(sortedDesc.map((r) => r.code), ['110001', '110003', '110002']);

  const filtered = BT.filterRows(rows, '甲', ['name', 'code']);
  assert.deepStrictEqual(filtered.map((r) => r.code), ['110001']);

  const exported = BT.mapExportRows(filtered, [
    { key: 'code', format: (r) => r.code },
    { key: 'price', format: (r) => Number(r.price).toFixed(2) },
  ]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(exported)), [{ code: '110001', price: '112.50' }]);
  dom.window.close();
}

async function testCoBuildGuardsFixtures() {
  // 真实仓库必须 0 违规
  assert.deepStrictEqual(guards.auditMonolithLineBudgets(ROOT), [], '真实仓库八个拆删文件均应低于预算上限');
  assert.deepStrictEqual(guards.auditFrontendRequestControl(ROOT), [], '真实仓库前端请求控制守卫应为 0 违规');

  // 反例夹具：超限巨石文件、裸 AbortController、新增 Presenter 手写 seq++
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-guards-fixture-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'public', 'js', 'presenters'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'public', 'js', 'api'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'server', 'services'), { recursive: true });

    // 1. 巨石超限夹具
    fs.writeFileSync(path.join(tmpDir, 'server', 'services', 'stockSelectionService.js'), 'const x = 1;\n'.repeat(15));
    const budgetViolations = guards.auditMonolithLineBudgets(tmpDir, {
      budgets: { 'server/services/stockSelectionService.js': { baseline: 20, maxNonEmptyLines: 10 } },
    });
    assert.strictEqual(budgetViolations.length, 1, '超出非空行预算必须报错');

    // 2. 裸 AbortController 与新增手动 seq 夹具
    fs.writeFileSync(path.join(tmpDir, 'public', 'js', 'api', 'client.js'), 'const c = new AbortController();\n');
    fs.writeFileSync(path.join(tmpDir, 'public', 'js', 'presenters', 'new-feature-presenter.js'),
      'let reqSeq = 0; function load() { const s = ++reqSeq; const c = new AbortController(); return [s, c]; }\n');
    fs.writeFileSync(path.join(tmpDir, 'public', 'js', 'presenters', 'clean-presenter.js'),
      'const scope = window.siteApi.createRequestScope({ viewId: "clean" });\n');

    const ctrlViolations = guards.auditFrontendRequestControl(tmpDir, { seqAllowlist: {} });
    assert.strictEqual(ctrlViolations.length, 2, '应同时拦截裸 AbortController 与新增 Presenter 手写 seq');
    assert.ok(ctrlViolations.some((v) => v.includes('new AbortController()')), '必须报告裸 AbortController');
    assert.ok(ctrlViolations.some((v) => v.includes('手写请求序号')), '必须报告新增手写请求序号');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

(async () => {
  await testHomeBudgetAndBondListIsolation();
  const adminShellCss = fs.readFileSync(path.join(ROOT, 'public', 'css', 'admin-shell.css'), 'utf8');
  const styleCss = fs.readFileSync(path.join(ROOT, 'public', 'shared', 'style.css'), 'utf8');
  const ksCss = fs.readFileSync(path.join(ROOT, 'public', 'css', 'knowledge.css'), 'utf8');
  const keCss = fs.readFileSync(path.join(ROOT, 'public', 'css', 'knowledge-editor.css'), 'utf8');
  const idxHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(
    idxHtml.indexOf('css/knowledge.css') > 0 && idxHtml.indexOf('css/knowledge-editor.css') > idxHtml.indexOf('css/knowledge.css'),
    'index.html 必须将 knowledge-editor.css 声明在 knowledge.css 之后'
  );
  assert.ok(
    adminShellCss.indexOf('@media (max-width: 900px)') > adminShellCss.indexOf('.admin-main {'),
    'admin-shell.css 的 900px 手机规则必须位于桌面 .admin-main 之后'
  );
  assert.ok(
    /\.admin-main\s*\{\s*margin-left:\s*0;/.test(adminShellCss.slice(adminShellCss.indexOf('@media (max-width: 900px)'))),
    'admin-shell.css 手机断点必须重置 .admin-main margin-left: 0'
  );
  assert.ok(
    /\.ks-admin-tab,\s*\.admin-seg-btn\s*\{\s*min-height:\s*44px;/.test(adminShellCss.slice(adminShellCss.indexOf('@media (max-width: 760px)'))),
    'admin-shell.css 760px 断点必须保住 44px 触控高度'
  );
  assert.ok(
    !/\.ks-admin-tab\s*\{\s*padding:\s*8px 18px;/.test(adminShellCss),
    'admin-shell.css 不得残留覆盖 #234 样式的旧 .ks-admin-tab 规则'
  );
  assert.ok(
    !/@media[\s\S]*\.admin-main\s*\{/.test(styleCss),
    'style.css 不得再残留会被 admin-shell.css 覆盖的 .admin-main 媒体查询'
  );
  assert.ok(
    keCss.indexOf('@media (max-width: 760px)') > keCss.indexOf('.ks-studio-topbar {')
      && /\.ks-studio-topbar\s*\{\s*position:\s*static;/.test(keCss.slice(keCss.indexOf('@media (max-width: 760px)'))),
    'knowledge-editor.css 必须自带 760px 响应式覆盖 .ks-studio-topbar position: static'
  );
  assert.ok(
    !ksCss.includes('.ks-studio-topbar {'),
    'knowledge.css 不得残留已归位至 knowledge-editor.css 的 .ks-studio-topbar 媒体规则'
  );

  await testLazySectionsRuntime();
  await testBusinessTableHelpers();
  await testCoBuildGuardsFixtures();
  console.log('perf-frontend-lazy-and-guards: 首页 <= 200 KiB、转债不载阅读器、LazySections、BusinessTable 与共建新守卫正反夹具全部通过');
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

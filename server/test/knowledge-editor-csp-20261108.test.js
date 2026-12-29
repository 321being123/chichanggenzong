// 2026-11-08 线上反馈 #26（2026-12-05 随 Tiptap Headless 同源编辑器重构同步升级）：
//   全站严格 CSP（script-src-attr 'none' / style-src-attr 'none'）下，编辑器必须完全同源无内联注入、
//   不放宽全站 CSP、并支持同源原生 @media print 导出 PDF，彻底移除失修的 Vditor。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const tests = [];
function check(name, fn) {
  try { fn(); tests.push(['PASS', name]); console.log('  [PASS] ' + name); }
  catch (error) { tests.push(['FAIL', name + ' :: ' + error.message]); console.log('  [FAIL] ' + name + ' :: ' + error.message); }
}

check('同源编辑器静态产物真实存在且已彻底移除 Vditor', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'public/vendor/cunzaimarkdown/editor.iife.min.js')),
    '缺少同源编辑器产物 public/vendor/cunzaimarkdown/editor.iife.min.js');
  assert.ok(fs.existsSync(path.join(ROOT, 'public/vendor/cunzaimarkdown/reader.iife.min.js')),
    '缺少同源阅读渲染产物 public/vendor/cunzaimarkdown/reader.iife.min.js');
  assert.ok(fs.existsSync(path.join(ROOT, 'public/vendor/cunzaimarkdown/katex-mathml.iife.min.js')),
    '缺少同源 MathML 公式产物 public/vendor/cunzaimarkdown/katex-mathml.iife.min.js');
  assert.ok(fs.existsSync(path.join(ROOT, 'public/vendor/cunzaimarkdown/manifest.json')),
    '缺少上游同步 SHA256 清单 public/vendor/cunzaimarkdown/manifest.json');
  assert.ok(!fs.existsSync(path.join(ROOT, 'public/vendor/vditor')),
    '废弃目录 public/vendor/vditor 必须已清退');
});

check('Tiptap Headless 强制 injectCSS: false，零动态内联样式或脚本注入', () => {
  const ed = read('public/vendor/cunzaimarkdown/editor.iife.min.js');
  assert.ok(/injectCSS:\s*!1|injectCSS:\s*false/.test(ed), 'Tiptap 必须显式关闭 injectCSS');
  assert.ok(!/setAttribute\(\s*['"]style['"]/.test(ed), '不得使用 setAttribute("style") 触发 style-src-attr 拦截');
  assert.ok(!/\bonclick\s*=/.test(ed), '不得拼接 HTML 内联 onclick 属性');
});

check('编辑器加载失败清理残留 DOM 并提供可点击重试按钮（#23/#26）', () => {
  const js = read('public/js/knowledge.js');
  const err = js.match(/function ksShowEditorError\(message, retry\) \{[\s\S]*?\n\}/);
  assert.ok(err, '缺少编辑器错误提示');
  assert.ok(/button\.textContent = '重试'/.test(err[0]) && /addEventListener\('click', retry\)/.test(err[0]),
    '提示必须带可点击的重试按钮');
  const ensure = js.match(/function ksEnsureEditor\(\) \{[\s\S]*?\n\}/);
  assert.ok(ensure && /ksState\.editorReady = null/.test(ensure[0]) && /host\.innerHTML = ''/.test(ensure[0]),
    '初始化失败时必须清空 Promise 缓存与容器 DOM');
});

check('导出 PDF 改走同源原生 @media print（零导出 iframe、零内联脚本）', () => {
  const safe = read('public/vendor/cunzaimarkdown/reader.iife.min.js');
  const css = read('public/css/knowledge.css') + '\n' + read('public/css/knowledge-editor.css');
  assert.ok(/printMarkdownArticle/.test(safe) && /\.print\(\)/.test(safe),
    'reader.iife.min.js 必须提供同源 printMarkdownArticle 打印导出');
  assert.ok(/@media print/.test(css) && /#md-print-stage/.test(css),
    'knowledge.css 必须提供 @media print 专用打印样式');
  assert.ok(!/#vditorExportIframe/.test(css), '不再残留废弃的 #vditorExportIframe');
});

check('全站严格 CSP 不放宽内联策略，仅开放四大视频白名单 frame-src 与同源 blob media-src', () => {
  const security = read('server/middleware/security.js');
  assert.ok(/script-src-attr 'none'/.test(security) && /style-src-attr 'none'/.test(security),
    '内联脚本与内联样式策略不得放开');
  assert.ok(!/'unsafe-inline'/.test(security), '不得给全站加 unsafe-inline');
  assert.ok(/const scriptSources = \["'self'", \.\.\.CSP_INLINE_SCRIPT_HASHES\]/.test(security),
    'script-src 仍只允许同源外部脚本与 HTML 内联哈希');
  assert.ok(/frame-src 'self' https:\/\/player\.bilibili\.com https:\/\/v\.qq\.com https:\/\/player\.youku\.com https:\/\/www\.youtube-nocookie\.com/.test(security),
    'frame-src 必须精确限定四大视频白名单');
  assert.ok(/"media-src 'self' blob:"/.test(security),
    'media-src 仅允许同源与本机课程音频 blob:，严禁放开第三方音视频源');
});

const failed = tests.filter(t => t[0] === 'FAIL');
console.log(`\n${tests.length - failed.length}/${tests.length} 通过`);
if (failed.length) process.exitCode = 1;

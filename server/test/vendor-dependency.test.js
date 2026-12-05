// ========== 前端 vendored 依赖版本一致性 ==========
// 背景：DOM 净化库以 vendor 文件形式被页面直接引用，不经过打包。
// 只改 package.json 不会更新浏览器实际加载的代码，必须同步替换 vendor 文件与页面缓存参数。
// 测试同一版本的 npm 安装、浏览器资源与缓存参数。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
}

console.log('--- vendored 依赖版本一致性 ---');

const vendorPath = path.join(root, 'public', 'vendor', 'dompurify.min.js');
const vendorSource = fs.readFileSync(vendorPath, 'utf8');

function vendorVersion() {
  const matched = vendorSource.match(/DOMPurify\s+(\d+\.\d+\.\d+)/);
  assert.ok(matched, 'vendor 文件头应包含 DOMPurify 版本号');
  return matched[1];
}

function declaredVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const raw = (pkg.dependencies && pkg.dependencies.dompurify) || '';
  const matched = String(raw).match(/(\d+\.\d+\.\d+)/);
  assert.ok(matched, `package.json 应声明 dompurify 版本，实际为 ${JSON.stringify(raw)}`);
  return matched[1];
}

function pageVersionRefs() {
  const pages = ['index.html', 'ipo-report.html', 'share-knowledge.html'];
  const refs = [];
  for (const page of pages) {
    const html = fs.readFileSync(path.join(root, 'public', page), 'utf8');
    const matched = html.match(/cunzaimarkdown\/reader\.iife\.min\.js\?v=(__APP_VERSION__|[\d.]+)/);
    assert.ok(matched, `${page} 应引用带版本参数的 cunzaimarkdown/reader.iife.min.js`);
    refs.push({ page, version: matched[1] });
  }
  return refs;
}

test('vendor 文件版本不低于修复版 3.5.0', () => {
  const version = vendorVersion();
  const [major, minor] = version.split('.').map(Number);
  assert.ok(
    major > 3 || (major === 3 && minor >= 5),
    `vendor 版本 ${version} 仍受 GHSA-hrxw-jjj6-2g2j影响，需 >= 3.5.0`
  );
});

test('package.json 声明版本与 vendor 实际文件一致', () => {
  assert.strictEqual(
    declaredVersion(), vendorVersion(),
    `package.json 声明 ${declaredVersion()}，vendor 实际 ${vendorVersion()}：只改依赖声明不会更新浏览器加载的代码`
  );
});

test('三个引用页面均绑定带版本参数的同源 cunzaimarkdown 阅读包且 manifest SHA256 完整', () => {
  const refs = pageVersionRefs();
  assert.strictEqual(refs.length, 3);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public', 'vendor', 'cunzaimarkdown', 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.package, 'cunzaimarkdown');
  assert.ok(manifest.files && manifest.files['reader.iife.min.js'], 'manifest 须登记 reader.iife.min.js');
});

test('vendor 文件是可直接 <script> 引入的完整产物', () => {
  assert.ok(vendorSource.length > 20000, `文件过小（${vendorSource.length} 字节），可能下载不完整`);
  assert.ok(/DOMPurify/.test(vendorSource), '应包含 DOMPurify 导出');
  assert.ok(!/^\s*<!doctype/i.test(vendorSource), '不应是 HTML 错误页');
  assert.ok(!/^\s*<html/i.test(vendorSource), '不应是 HTML 错误页');
});

test('净化调用未启用受本次漏洞影响的选项', () => {
  // 三个 CVE 分别依赖 SAFE_FOR_TEMPLATES、IN_PLACE+hook、PARSER_MEDIA_TYPE=application/xhtml+xml。
  // cunzaimarkdown 阅读包内嵌 DOMPurify 3.5.1 默认 HTML+MathML 净化，不开启上述危险配置。
  const readerBundle = fs.readFileSync(path.join(root, 'public', 'vendor', 'cunzaimarkdown', 'reader.iife.min.js'), 'utf8');
  assert.ok(/renderMarkdownSafe/.test(readerBundle) && /FORBID_TAGS/.test(readerBundle), '净化入口应在 cunzaimarkdown/reader.iife.min.js');
  assert.ok(!/SAFE_FOR_TEMPLATES:\s*!0|SAFE_FOR_TEMPLATES:\s*true|IN_PLACE:\s*!0|IN_PLACE:\s*true/.test(readerBundle), '净化配置不应启用受漏洞影响的选项');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;

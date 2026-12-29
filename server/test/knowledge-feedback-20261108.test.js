// 2026-11-08 线上反馈静态回归（2026-12-05 随 Tiptap 重构同步）：
//   #23 写文章时编辑器加载失败不缓存失败 Promise，可自动重试与点击重试；
//   #24 编辑器正文自适应高度、无冗余空占位框；
//   #25 提交反馈的输入框不被 Chrome 误判为登录表单。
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

check('#23 编辑器初始化失败不缓存失败结果并清理残留 DOM', () => {
  const js = read('public/js/knowledge.js');
  const block = js.match(/function ksEnsureEditor\(\) \{[\s\S]*?\n\}/);
  assert.ok(block, '缺少编辑器初始化函数 ksEnsureEditor');
  assert.ok(/\.catch\(function \(error\) \{/.test(block[0]), '必须在 Promise 外层统一清缓存');
  assert.ok(/ksState\.editorReady = null/.test(block[0]), '失败时要清空 Promise 缓存');
  assert.ok(/ksState\.editor = null/.test(block[0]), '失败时要清空实例引用');
  assert.ok(/if \(host\) host\.innerHTML = ''/.test(block[0]), '失败时要清空容器，避免留下空壳占位框');
});

check('#23 打开编辑器失败会重载编辑器懒加载段并显示可重试提示', () => {
  const js = read('public/js/knowledge.js');
  const fn = js.match(/async function ksPaintEditor\(article, openOpts\) \{[\s\S]*?\n\}/);
  assert.ok(fn, '缺少编辑器填充函数');
  assert.ok(/LazySections\.ensureSection\('knowledge-editor'\)/.test(fn[0]), '首次失败要重新加载编辑器脚本段');
  const attempts = (fn[0].match(/await ksEnsureEditor\(\)/g) || []).length;
  assert.ok(attempts >= 2, '首次失败后要再初始化一次，不能只提示刷新整页');
  assert.ok(/ksShowEditorError\(/.test(fn[0]) && /ksPaintEditor\(article, openOpts\)/.test(fn[0]),
    '两次都失败要显示带「重试」按钮的提示，点击能重新初始化');
  assert.ok(!/ksShowView\('list'\)/.test(fn[0]), '失败后不能跳回列表，否则看不到重试入口');
});

check('#24 编辑器高度由外部 CSS 自适应、无底部空占位框', () => {
  const css = read('public/css/knowledge.css') + '\n' + read('public/css/knowledge-editor.css');
  const rule = css.match(/\.se-prosemirror \{[^}]*\}/);
  assert.ok(rule, '缺少 .se-prosemirror 样式');
  assert.ok(/height:\s*auto/.test(rule[0]), '编辑区高度必须自适应');
  assert.ok(!/#vditorExportIframe/.test(css), '不再存在遗留的 Vditor 导出 iframe 占位');
});

check('#25 反馈表单文本框不再被当成登录账号', () => {
  const guard = read('public/shared/autofill-guard.js');
  const feedback = read('public/js/feedback.js');
  assert.ok(/FEEDBACK_FIELD_IDS = new Set\(\['fb-form-title-input', 'fb-form-page'\]\)/.test(guard),
    '守门器要精确列出反馈表单的两个文本框');
  assert.ok(/FEEDBACK_FIELD_IDS\.has\(el\.id\)\) autocompleteValue = 'new-password'/.test(guard),
    '普通 off 拦不住 Chrome 的保存密码判定，反馈字段必须用 new-password');
  assert.ok(feedback.includes('id="fb-form-title-input"') && feedback.includes('id="fb-form-page"'),
    '反馈表单字段名必须与守门器白名单一致');
  assert.ok(guard.includes("isPasswordField(el) ? 'new-password' : 'off'"),
    '其它普通输入框仍必须保持 off，不得全站改用 new-password');
});

const failed = tests.filter(t => t[0] === 'FAIL');
console.log(`\n${tests.length - failed.length}/${tests.length} 通过`);
if (failed.length) process.exitCode = 1;

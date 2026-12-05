'use strict';
// 构建同源零外链编辑器与公式静态产物 -> public/vendor/site-editor/
// 用法：npm.cmd run build:editor-vendor
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'vendor', 'site-editor');

async function build() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(__dirname, 'editor-vendor', 'entry.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020'],
    supported: { 'template-literal': false },
    outfile: path.join(OUT_DIR, 'site-editor.min.js'),
    legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  await esbuild.build({
    entryPoints: [path.join(__dirname, 'editor-vendor', 'katex-entry.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020'],
    outfile: path.join(OUT_DIR, 'katex-mathml.min.js'),
    legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  const licenseText = [
    'Site Editor 同源静态产物第三方开源许可声明（由 scripts/build-editor-vendor.js 生成）',
    '',
    '1. Tiptap (@tiptap/core, @tiptap/pm, @tiptap/starter-kit, @tiptap/extension-table,',
    '   @tiptap/extension-image, @tiptap/extension-highlight, @tiptap/extension-list)',
    '   License: MIT License (Copyright (c) Tiptap GmbH)',
    '',
    '2. ProseMirror (prosemirror-*)',
    '   License: MIT License (Copyright (c) Marijn Haverbeke and contributors)',
    '',
    '3. KaTeX (katex, MathML output mode)',
    '   License: MIT License (Copyright (c) Khan Academy)',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'LICENSE.txt'), licenseText, 'utf8');

  const edSize = fs.statSync(path.join(OUT_DIR, 'site-editor.min.js')).size;
  const kxSize = fs.statSync(path.join(OUT_DIR, 'katex-mathml.min.js')).size;
  console.log(
    `同源编辑器静态产物构建完成：\n` +
    `  - public/vendor/site-editor/site-editor.min.js (${(edSize / 1024).toFixed(1)} KB)\n` +
    `  - public/vendor/site-editor/katex-mathml.min.js (${(kxSize / 1024).toFixed(1)} KB)`
  );
}

build().catch((err) => {
  console.error('构建同源编辑器产物失败:', err);
  process.exit(1);
});

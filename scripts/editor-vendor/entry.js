'use strict';
// 站内同源 Tiptap Headless 编辑器依赖入口（由 scripts/build-editor-vendor.js 打包为 public/vendor/site-editor/site-editor.min.js）
// 严守 CSP：Tiptap 初始化固定 injectCSS: false，零外部 CDN、零内联 script/style 属性。
const tiptapCore = require('@tiptap/core');
const starterKitPkg = require('@tiptap/starter-kit');
const tablePkg = require('@tiptap/extension-table');
const imagePkg = require('@tiptap/extension-image');
const highlightPkg = require('@tiptap/extension-highlight');
const listPkg = require('@tiptap/extension-list');

const StarterKit = starterKitPkg.default || starterKitPkg.StarterKit || starterKitPkg;
const Image = imagePkg.default || imagePkg.Image || imagePkg;
const Highlight = highlightPkg.default || highlightPkg.Highlight || highlightPkg;

function renderKatexMathML(tex, displayMode) {
  if (typeof window !== 'undefined' && window.SiteKatex && typeof window.SiteKatex.renderMathML === 'function') {
    return window.SiteKatex.renderMathML(tex, displayMode);
  }
  return '';
}

const SiteEditorVendor = {
  version: '3.35.1',
  Editor: tiptapCore.Editor,
  Node: tiptapCore.Node,
  Mark: tiptapCore.Mark,
  Extension: tiptapCore.Extension,
  mergeAttributes: tiptapCore.mergeAttributes,
  StarterKit,
  Table: tablePkg.Table,
  TableRow: tablePkg.TableRow,
  TableCell: tablePkg.TableCell,
  TableHeader: tablePkg.TableHeader,
  Image,
  Highlight,
  TaskList: listPkg.TaskList,
  TaskItem: listPkg.TaskItem,
  renderKatexMathML,
};

if (typeof window !== 'undefined') {
  window.SiteEditorVendor = SiteEditorVendor;
  if (!window.SiteKatex) {
    window.SiteKatex = { renderMathML: renderKatexMathML };
  }
}

module.exports = SiteEditorVendor;

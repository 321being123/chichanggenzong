// 站内同源 Tiptap Headless 编辑器依赖入口（由 scripts/build-editor-vendor.js 打包为 public/vendor/site-editor/site-editor.min.js）
// 严守 CSP：Tiptap 初始化固定 injectCSS: false，零外部 CDN、零内联 script/style 属性。
import { Editor, Node, Mark, Extension, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Table, TableRow, TableCell, TableHeader } from '@tiptap/extension-table';
import Image from '@tiptap/extension-image';
import Highlight from '@tiptap/extension-highlight';
import { TaskList, TaskItem } from '@tiptap/extension-list';

function renderKatexMathML(tex, displayMode) {
  if (typeof window !== 'undefined' && window.SiteKatex && typeof window.SiteKatex.renderMathML === 'function') {
    return window.SiteKatex.renderMathML(tex, displayMode);
  }
  return '';
}

const SiteEditorVendor = {
  version: '3.35.1',
  Editor,
  Node,
  Mark,
  Extension,
  mergeAttributes,
  StarterKit,
  Table,
  TableRow,
  TableCell,
  TableHeader,
  Image,
  Highlight,
  TaskList,
  TaskItem,
  renderKatexMathML,
};

if (typeof window !== 'undefined') {
  window.SiteEditorVendor = SiteEditorVendor;
  if (!window.SiteKatex) {
    window.SiteKatex = { renderMathML: renderKatexMathML };
  }
}

export default SiteEditorVendor;

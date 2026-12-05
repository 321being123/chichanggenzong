'use strict';
// 站内同源轻量公式渲染入口（仅输出语义化 MathML，零内联 style 属性、零字体文件依赖、100% 符合 style-src-attr 'none'）
const katexPkg = require('katex');
const katex = katexPkg.default || katexPkg;

function renderMathML(tex, displayMode) {
  try {
    return katex.renderToString(String(tex || ''), {
      output: 'mathml',
      displayMode: !!displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  } catch (e) {
    return '';
  }
}

const SiteKatex = { renderMathML };

if (typeof window !== 'undefined') {
  window.SiteKatex = SiteKatex;
}
if (typeof module === 'object' && module.exports) {
  module.exports = SiteKatex;
}

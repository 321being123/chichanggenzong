// ========== 全站统一 Markdown 安全渲染与阅读增强引擎（2026-12-05） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §1/§4.2/§5.3/§7.1/§7.2。
// 覆盖四处阅读面：主站阅读页、公开分享页、证券全景内联阅读、IPO 研报。
// 原则：
//   1. 彻底移除 Vditor.preview 二次重绘与 lute.min.js，单次渲染成型（零闪屏、单一 DOMPurify 防线）；
//   2. 严格遵守 CSP（script-src-attr 'none' / style-src-attr 'none'），零内联事件、零内联 style 属性；
//   3. 支持数学公式（KaTeX MathML 零内联样式）、脚注、高亮 ==...==、GFM Callout、精确表格行加粗归一、
//      代码块一键复制、图片点击灯箱、第三方视频 Click-to-Play 门面与常驻原站兜底栏、原生目录大纲与同源打印导出。
(function (global) {
  'use strict';

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  var WORD_OR_CJK_RE = /[A-Za-z0-9_\u3400-\u9fff\uF900-\uFAFF]/;
  var CODE_TOKEN_RE = /\uE000(\d+)\uE001/g;

  function isWordOrCjk(ch) {
    return !!ch && WORD_OR_CJK_RE.test(ch);
  }

  function isPunctOrSymbol(ch) {
    return !!ch && !/\s/.test(ch) && !WORD_OR_CJK_RE.test(ch);
  }

  function isTableDelimiterLine(line) {
    var t = String(line || '').trim();
    if (!t || t.indexOf('|') < 0) return false;
    var stripped = t.replace(/^\|/, '').replace(/\|$/, '');
    var parts = stripped.split('|');
    if (!parts.length) return false;
    return parts.every(function (cell) { return /^\s*:?-{3,}:?\s*$/.test(cell); });
  }

  function computeGfmTableLineFlags(lines) {
    var flags = new Array(lines.length);
    var fenceChar = '';
    var fenceLen = 0;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceMatch) {
        var mark = fenceMatch[1];
        if (!fenceChar) {
          fenceChar = mark[0];
          fenceLen = mark.length;
        } else if (mark[0] === fenceChar && mark.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
          fenceChar = '';
          fenceLen = 0;
        }
        continue;
      }
      if (fenceChar) continue;
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableDelimiterLine(lines[i + 1])) {
        flags[i] = true;
        flags[i + 1] = true;
        var j = i + 2;
        while (j < lines.length && lines[j].trim() && lines[j].indexOf('|') >= 0) {
          flags[j] = true;
          j += 1;
        }
        i = j - 1;
      }
    }
    return flags;
  }

  function normalizeEmphasisSegment(seg) {
    if (!seg || seg.indexOf('**') < 0) return seg;
    // 同时保护行内代码 `...` 与行内公式 $...$，避免误改代码或公式里的星号
    var protectedTokens = [];
    var masked = seg.replace(/(`+)([\s\S]*?)\1|\$(?!\s)(?:\\.|[^$\n])+?(?<!\s)\$/g, function (m) {
      var idx = protectedTokens.length;
      protectedTokens.push(m);
      return '\uE000' + idx + '\uE001';
    });

    var positions = [];
    for (var i = 0; i < masked.length - 1; i++) {
      if (masked[i] === '\\') { i += 1; continue; }
      if (masked[i] === '*' && masked[i + 1] === '*') {
        var runEnd = i + 2;
        while (runEnd < masked.length && masked[runEnd] === '*') runEnd += 1;
        if (runEnd - i === 2) positions.push(i);
        i = runEnd - 1;
      }
    }
    if (positions.length < 2) {
      return masked.replace(CODE_TOKEN_RE, function (_, idx) { return protectedTokens[Number(idx)]; });
    }

    var out = '';
    var cursor = 0;
    for (var p = 0; p + 1 < positions.length; ) {
      var openPos = positions[p];
      var closePos = positions[p + 1];
      var rawInner = masked.slice(openPos + 2, closePos);
      if (!rawInner.trim() || rawInner.indexOf('\n') >= 0) {
        p += 1;
        continue;
      }
      var trimmed = rawInner.replace(/^[ \t]+|[ \t]+$/g, '');
      var before = masked.slice(cursor, openPos);
      var prevChar = openPos > 0 ? masked[openPos - 1] : '';
      var nextChar = closePos + 2 < masked.length ? masked[closePos + 2] : '';
      var firstInner = trimmed[0] || '';
      var lastInner = trimmed[trimmed.length - 1] || '';

      var needLeadingSpace = isWordOrCjk(prevChar) && (firstInner === '\uE000' || isPunctOrSymbol(firstInner));
      var needTrailingSpace = (lastInner === '\uE001' || isPunctOrSymbol(lastInner)) && isWordOrCjk(nextChar);

      out += before + (needLeadingSpace ? ' ' : '') + '**' + trimmed + '**' + (needTrailingSpace ? ' ' : '');
      cursor = closePos + 2;
      p += 2;
    }
    out += masked.slice(cursor);
    return out.replace(CODE_TOKEN_RE, function (_, idx) { return protectedTokens[Number(idx)]; });
  }

  // BUG-15 修复：严格仅对真实 GFM 表格行按 | 切分，普通段落含 |（如 **PE | PB 估值**）保持完整配对；
  // 同时跳过围栏代码块与 $$...$$ 块级数学公式。
  function normalizeInlineEmphasis(md) {
    var src = String(md == null ? '' : md);
    if (src.indexOf('**') < 0) return src;
    var lines = src.split('\n');
    var tableFlags = computeGfmTableLineFlags(lines);
    var fenceChar = '';
    var fenceLen = 0;
    var inMathBlock = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceMatch && !inMathBlock) {
        var mark = fenceMatch[1];
        if (!fenceChar) {
          fenceChar = mark[0];
          fenceLen = mark.length;
        } else if (mark[0] === fenceChar && mark.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
          fenceChar = '';
          fenceLen = 0;
        }
        continue;
      }
      if (fenceChar) continue;
      if (/^\s{0,3}\$\$/.test(line)) {
        var t = line.trim();
        if (!(t.length >= 4 && t.endsWith('$$'))) {
          inMathBlock = !inMathBlock;
        }
        continue;
      }
      if (inMathBlock || line.indexOf('**') < 0) continue;
      if (tableFlags[i]) {
        lines[i] = line.split('|').map(normalizeEmphasisSegment).join('|');
      } else {
        lines[i] = normalizeEmphasisSegment(line);
      }
    }
    return lines.join('\n');
  }

  // ---------- 扩展 Markdown 预处理（数学公式 / 脚注 / 高亮 / Callout / 第三方视频门面） ----------
  var CALLOUT_META = {
    TIP: { cls: 'is-tip', label: '💡 核心逻辑' },
    NOTE: { cls: 'is-note', label: '📌 纪要摘录' },
    IMPORTANT: { cls: 'is-tip', label: '📌 重要提示' },
    WARNING: { cls: 'is-warning', label: '⚠️ 风险提示' },
    CAUTION: { cls: 'is-caution', label: '🚨 排雷警示' },
  };

  function renderMathHtml(tex, displayMode) {
    if (global.SiteKatex && typeof global.SiteKatex.renderMathML === 'function') {
      var rendered = global.SiteKatex.renderMathML(tex, !!displayMode);
      if (rendered) {
        return displayMode
          ? '<div class="md-math-block">' + rendered + '</div>'
          : '<span class="md-math-inline">' + rendered + '</span>';
      }
    }
    return displayMode
      ? '<div class="md-math-block"><code class="md-math-fallback">' + escapeHtml(tex) + '</code></div>'
      : '<code class="md-math-fallback">' + escapeHtml(tex) + '</code>';
  }

  function buildVideoCardHtml(parsedLine) {
    var media = parsedLine.media;
    var title = parsedLine.title || (media.providerLabel + '视频');
    if (media.kind === 'embed' && media.embedUrl) {
      var metaParts = [media.providerLabel];
      if (media.page > 1) metaParts.push('P' + media.page);
      if (media.startSec > 0) metaParts.push('从 ' + media.startSec + 's 开始');
      return (
        '<div class="md-video-box" data-video-provider="' + escapeHtml(media.provider) + '" data-video-url="' + escapeHtml(media.canonicalUrl) + '" data-video-title="' + escapeHtml(title) + '">' +
          '<div class="md-video-stage">' +
            '<div class="md-video-facade">' +
              '<div class="md-video-badge">' + escapeHtml(metaParts.join(' · ')) + '</div>' +
              '<div class="md-video-title">' + escapeHtml(title) + '</div>' +
              '<button type="button" class="md-video-play-btn" data-video-play="1">▶ 点击站内播放</button>' +
            '</div>' +
          '</div>' +
          '<div class="md-video-footer">' +
            '<span class="md-video-footer-title">' + escapeHtml(media.providerLabel + ' · ' + title) + '</span>' +
            '<a class="md-video-origin-link" href="' + escapeHtml(media.watchUrl) + '" target="_blank" rel="noopener noreferrer">无法播放？↗ 前往原站观看</a>' +
          '</div>' +
        '</div>'
      );
    }
    return (
      '<div class="md-media-link-card">' +
        '<div class="md-media-link-meta">' + escapeHtml(media.providerLabel) + '</div>' +
        '<div class="md-media-link-title">' + escapeHtml(title) + '</div>' +
        '<a class="md-media-link-btn" href="' + escapeHtml(media.watchUrl) + '" target="_blank" rel="noopener noreferrer">↗ 前往原站查看</a>' +
      '</div>'
    );
  }

  function preprocessMarkdownExtensions(md) {
    var tokens = [];
    function stash(html) {
      var idx = tokens.length;
      tokens.push(html);
      return '@@MDTOKEN_' + idx + '@@';
    }

    var lines = String(md == null ? '' : md).split('\n');
    var outLines = [];
    var footnoteDefs = Object.create(null);
    var footnoteOrder = [];
    var fenceChar = '';
    var fenceLen = 0;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fenceM = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceM) {
        var mk = fenceM[1];
        if (!fenceChar) {
          fenceChar = mk[0];
          fenceLen = mk.length;
        } else if (mk[0] === fenceChar && mk.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
          fenceChar = '';
          fenceLen = 0;
        }
        outLines.push(line);
        continue;
      }
      if (fenceChar) {
        outLines.push(line);
        continue;
      }

      // 块级公式 $$...$$
      if (/^\s{0,3}\$\$/.test(line)) {
        var trimmed = line.trim();
        var latex = '';
        if (trimmed.length >= 4 && trimmed.endsWith('$$')) {
          latex = trimmed.slice(2, -2).trim();
        } else {
          var buf = [];
          var firstRest = trimmed.slice(2).trim();
          if (firstRest) buf.push(firstRest);
          i += 1;
          while (i < lines.length && !/^\s{0,3}\$\$\s*$/.test(lines[i])) {
            buf.push(lines[i]);
            i += 1;
          }
          latex = buf.join('\n').trim();
        }
        outLines.push('\n' + stash(renderMathHtml(latex, true)) + '\n');
        continue;
      }

      // 视频指令 @[video](https://... "可选标题")
      var tLine = line.trim();
      if (tLine.indexOf('@[video](') === 0 && global.MdMedia && typeof global.MdMedia.parseVideoDirectiveLine === 'function') {
        var parsedVid = global.MdMedia.parseVideoDirectiveLine(tLine);
        if (parsedVid) {
          outLines.push('\n' + stash(buildVideoCardHtml(parsedVid)) + '\n');
          continue;
        }
      }

      // 脚注定义 [^id]: 内容
      var fnDef = line.match(/^\[\^([A-Za-z0-9_-]+)\]:\s*(.*)$/);
      if (fnDef) {
        var fnId = fnDef[1];
        var fnBody = [fnDef[2]];
        while (i + 1 < lines.length && (/^\s{2,}|\t/.test(lines[i + 1]))) {
          i += 1;
          fnBody.push(lines[i].trim());
        }
        if (!footnoteDefs[fnId]) footnoteOrder.push(fnId);
        footnoteDefs[fnId] = fnBody.join(' ');
        continue;
      }

      // 非代码块内的行内扩展：行内公式 $...$、高亮 ==...==、脚注引用 [^id]
      var processed = processInlineExtensions(line, stash);
      outLines.push(processed);
    }

    var transformed = outLines.join('\n');

    // 底部脚注区
    if (footnoteOrder.length) {
      var fnItems = footnoteOrder.map(function (id) {
        var safeId = encodeURIComponent(id);
        var bodyHtml = global.marked ? global.marked.parseInline(footnoteDefs[id] || '') : escapeHtml(footnoteDefs[id] || '');
        return '<li id="fn-' + safeId + '">' + bodyHtml + ' <a class="md-fn-back" href="#fnref-' + safeId + '" title="返回正文">↩</a></li>';
      }).join('');
      transformed += '\n\n' + stash('<section class="md-footnotes"><ol>' + fnItems + '</ol></section>');
    }

    return { text: transformed, tokens: tokens };
  }

  function processInlineExtensions(line, stash) {
    if (!line || (line.indexOf('$') < 0 && line.indexOf('==') < 0 && line.indexOf('[^') < 0)) {
      return line;
    }
    // 先把行内代码 `...` 临时保护起来，避免在代码内触发公式/高亮/脚注
    var codeHolders = [];
    var s = line.replace(/(`+)([\s\S]*?)\1/g, function (m) {
      var idx = codeHolders.length;
      codeHolders.push(m);
      return '\uE010' + idx + '\uE011';
    });

    // 行内数学公式 $...$
    s = s.replace(/\$(?!\$)(?!\s)((?:\\.|[^$\n])+?)(?<!\s)\$(?!\$)/g, function (_, tex) {
      return stash(renderMathHtml(tex, false));
    });

    // 高亮 ==...==
    s = s.replace(/==([^=\n]+?)==/g, function (_, inner) {
      return '<mark class="md-mark">' + inner + '</mark>';
    });

    // 脚注引用 [^id]
    s = s.replace(/\[\^([A-Za-z0-9_-]+)\]/g, function (_, id) {
      var safeId = encodeURIComponent(id);
      return stash('<sup class="md-fn-ref"><a id="fnref-' + safeId + '" href="#fn-' + safeId + '">[' + escapeHtml(id) + ']</a></sup>');
    });

    return s.replace(/\uE010(\d+)\uE011/g, function (_, idx) { return codeHolders[Number(idx)]; });
  }

  function restoreTokens(html, tokens) {
    if (!tokens.length) return html;
    // marked 会把独占一行的占位符包在 <p>@@MDTOKEN_N@@</p> 中，先解包避免块级元素套在 <p> 内
    var out = html.replace(/<p>\s*@@MDTOKEN_(\d+)@@\s*<\/p>/g, function (_, idx) {
      return tokens[Number(idx)] || '';
    });
    return out.replace(/@@MDTOKEN_(\d+)@@/g, function (_, idx) {
      return tokens[Number(idx)] || '';
    });
  }

  function transformCalloutBlockquotes(html) {
    return html.replace(/<blockquote>\s*<p>\s*\[!(TIP|NOTE|WARNING|CAUTION|IMPORTANT)\]\s*(?:<br\s*\/?>|\n)?([\s\S]*?)<\/blockquote>/gi, function (_, typeKey, rest) {
      var meta = CALLOUT_META[String(typeKey || 'TIP').toUpperCase()] || CALLOUT_META.TIP;
      return '<div class="md-callout ' + meta.cls + '"><div class="md-callout-title">' + meta.label + '</div><div class="md-callout-body"><p>' + rest + '</div></div>';
    });
  }

  // marked + 扩展预处理 + DOMPurify 单一安全防线（始终剥离裸 <iframe>/<script>/<svg>/事件与内联 style）
  function sanitizedMarkdown(md) {
    var text = String(md == null ? '' : md);
    if (global.marked && global.DOMPurify) {
      var pre = preprocessMarkdownExtensions(text);
      var parsed = global.marked.parse(pre.text);
      parsed = transformCalloutBlockquotes(parsed);
      parsed = restoreTokens(parsed, pre.tokens);
      return global.DOMPurify.sanitize(parsed, {
        USE_PROFILES: { html: true, mathMl: true },
        FORBID_TAGS: ['iframe', 'script', 'object', 'embed', 'style', 'svg', 'form'],
        FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick', 'onmouseover', 'srcdoc'],
        ADD_ATTR: ['target', 'rel', 'data-video-url', 'data-video-provider', 'data-video-title', 'data-video-play', 'colspan', 'rowspan'],
      });
    }
    return '<pre>' + escapeHtml(text) + '</pre>';
  }

  // ---------- 宽表横滑增强 ----------
  function enhanceArticleTables(el) {
    if (!el || typeof document === 'undefined' || !el.querySelectorAll) return;
    var tables = el.querySelectorAll('table');
    Array.prototype.forEach.call(tables, function (table) {
      var wrap = table.parentElement;
      if (!wrap || !wrap.classList || !wrap.classList.contains('md-table-scroll')) {
        wrap = document.createElement('div');
        wrap.className = 'md-table-scroll';
        wrap.setAttribute('tabindex', '0');
        if (table.parentNode) {
          table.parentNode.insertBefore(wrap, table);
          wrap.appendChild(table);
        }
      }
      var syncScrollable = function () {
        if (!wrap.classList) return;
        wrap.classList.toggle('is-scrollable', wrap.scrollWidth > wrap.clientWidth + 1);
      };
      syncScrollable();
      if (typeof global.requestAnimationFrame === 'function') {
        global.requestAnimationFrame(syncScrollable);
      }
      if (wrap.dataset && wrap.dataset.mdDragBound === '1') return;
      if (wrap.dataset) wrap.dataset.mdDragBound = '1';
      wrap.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('a,button,input,select,textarea')) return;
        if (wrap.scrollWidth <= wrap.clientWidth + 1) return;
        var startX = e.clientX;
        var startScroll = wrap.scrollLeft;
        var dragging = false;
        var onMove = function (ev) {
          var dx = ev.clientX - startX;
          if (!dragging && Math.abs(dx) <= 5) return;
          dragging = true;
          wrap.classList.add('is-dragging');
          wrap.scrollLeft = startScroll - dx;
          ev.preventDefault();
        };
        var onUp = function () {
          wrap.classList.remove('is-dragging');
          global.removeEventListener('mousemove', onMove);
          global.removeEventListener('mouseup', onUp);
        };
        global.addEventListener('mousemove', onMove);
        global.addEventListener('mouseup', onUp);
      });
    });
  }

  // ---------- 代码块一键复制（CSP 合规，零 onclick 属性） ----------
  function enhanceCodeBlocks(el) {
    if (!el || typeof document === 'undefined' || !el.querySelectorAll) return;
    var pres = el.querySelectorAll('pre');
    Array.prototype.forEach.call(pres, function (pre) {
      if (pre.parentElement && pre.parentElement.classList.contains('md-code-wrap')) return;
      var wrap = document.createElement('div');
      wrap.className = 'md-code-wrap';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'md-code-copy';
      btn.textContent = '复制';
      btn.setAttribute('aria-label', '复制代码');
      if (pre.parentNode) {
        pre.parentNode.insertBefore(wrap, pre);
        wrap.appendChild(btn);
        wrap.appendChild(pre);
      }
    });
  }

  // ---------- 图片灯箱（CSP 合规，Esc/遮罩/关闭按钮均正常释放焦点与滚动） ----------
  function openImageLightbox(imgEl) {
    if (!imgEl || typeof document === 'undefined') return;
    var src = imgEl.getAttribute('src') || '';
    if (!src) return;
    var prevFocus = document.activeElement;
    var existing = document.querySelector('.md-lightbox');
    if (existing) existing.remove();

    var overlay = document.createElement('div');
    overlay.className = 'md-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '图片预览');

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'md-lightbox-close';
    closeBtn.textContent = '× 关闭';

    var fullImg = document.createElement('img');
    fullImg.className = 'md-lightbox-img';
    fullImg.src = src;
    fullImg.alt = imgEl.getAttribute('alt') || '图片预览';

    overlay.appendChild(closeBtn);
    overlay.appendChild(fullImg);
    document.body.appendChild(overlay);
    document.body.classList.add('md-lightbox-open');

    function close() {
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('md-lightbox-open');
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus(); } catch (e) {}
      }
    }
    function onKey(e) {
      if (e.key === 'Escape') close();
    }
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    try { closeBtn.focus(); } catch (e) {}
  }

  // ---------- 第三方视频门面点击按需挂载受控沙箱 iframe（零首屏请求 + 底部原站兜底常驻） ----------
  function mountVideoIframe(videoBox) {
    if (!videoBox || !global.MdMedia || typeof global.MdMedia.parseVideoUrl !== 'function') return false;
    var rawUrl = videoBox.getAttribute('data-video-url') || '';
    var parsed = global.MdMedia.parseVideoUrl(rawUrl, { embedOnly: true });
    if (!parsed || !parsed.embedUrl) return false;
    var stage = videoBox.querySelector('.md-video-stage');
    if (!stage) return false;
    var iframe = document.createElement('iframe');
    iframe.className = 'md-video-iframe';
    iframe.src = parsed.embedUrl;
    iframe.title = videoBox.getAttribute('data-video-title') || (parsed.providerLabel + '视频播放器');
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups');
    iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    iframe.setAttribute('allow', 'fullscreen; picture-in-picture; encrypted-media');
    iframe.setAttribute('allowfullscreen', 'true');
    iframe.setAttribute('loading', 'lazy');
    stage.innerHTML = '';
    stage.appendChild(iframe);
    videoBox.classList.add('is-playing');
    return true;
  }

  function bindContainerDelegation(el) {
    if (!el || !el.addEventListener || (el.dataset && el.dataset.mdInteractiveBound === '1')) return;
    if (el.dataset) el.dataset.mdInteractiveBound = '1';
    el.addEventListener('click', function (e) {
      var target = e.target;
      if (!target || !target.closest) return;

      // 1. 代码块一键复制
      var copyBtn = target.closest('.md-code-copy');
      if (copyBtn && el.contains(copyBtn)) {
        var wrap = copyBtn.closest('.md-code-wrap');
        var codeEl = wrap && wrap.querySelector('pre code, pre');
        var text = codeEl ? (codeEl.textContent || '') : '';
        var markCopied = function () {
          copyBtn.textContent = '✓ 已复制';
          setTimeout(function () { copyBtn.textContent = '复制'; }, 1600);
        };
        if (global.navigator && global.navigator.clipboard && typeof global.navigator.clipboard.writeText === 'function') {
          global.navigator.clipboard.writeText(text).then(markCopied, function () { fallbackCopy(text, markCopied); });
        } else {
          fallbackCopy(text, markCopied);
        }
        return;
      }

      // 2. 点击视频门面播放按钮
      var playBtn = target.closest('[data-video-play]');
      if (playBtn && el.contains(playBtn)) {
        var box = playBtn.closest('.md-video-box');
        if (box) mountVideoIframe(box);
        return;
      }

      // 3. 点击正文图片打开灯箱
      var img = target.closest('img');
      if (img && el.contains(img) && !img.closest('a')) {
        openImageLightbox(img);
      }
    });
  }

  function fallbackCopy(text, onDone) {
    try {
      var ta = document.createElement('textarea');
      ta.className = 'md-copy-helper';
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      if (onDone) onDone();
    } catch (e) {}
  }

  // ---------- 原生轻量目录大纲生成（零 Vditor、零内联 style、支持折叠与点击定位） ----------
  function buildMarkdownOutline(contentEl, outlineEl) {
    if (!contentEl || !outlineEl || typeof document === 'undefined') return 0;
    var headings = contentEl.querySelectorAll('h1, h2, h3, h4');
    outlineEl.innerHTML = '';
    if (!headings || !headings.length) return 0;

    var list = document.createElement('ul');
    list.className = 'md-outline-list';
    Array.prototype.forEach.call(headings, function (h, idx) {
      var text = (h.textContent || '').trim();
      if (!text) return;
      if (!h.id) h.id = 'md-sec-' + (idx + 1);
      var level = parseInt(h.tagName.slice(1), 10) || 2;
      var li = document.createElement('li');
      li.className = 'md-outline-item md-outline-lv' + Math.min(Math.max(level, 1), 4);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'md-outline-btn';
      btn.textContent = text;
      btn.setAttribute('data-target-id', h.id);
      btn.addEventListener('click', function () {
        var target = document.getElementById(h.id);
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        outlineEl.querySelectorAll('.md-outline-btn.is-active').forEach(function (b) { b.classList.remove('is-active'); });
        btn.classList.add('is-active');
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
    outlineEl.appendChild(list);
    return list.children.length;
  }

  // ---------- 同源原生导出 PDF / 打印（替代旧 Vditor.preview iframe 桥接，零内联脚本、零固定死等） ----------
  function printMarkdownArticle(opts) {
    if (typeof document === 'undefined' || typeof global.print !== 'function') return Promise.resolve(false);
    var cfg = opts || {};
    var title = String(cfg.title || '无标题');
    var markdown = cfg.markdown;
    var existing = document.getElementById('md-print-stage');
    if (existing) existing.remove();

    var stage = document.createElement('div');
    stage.id = 'md-print-stage';
    stage.className = 'md-print-stage ks-content';

    var h1 = document.createElement('h1');
    h1.className = 'md-print-title';
    h1.textContent = title;
    stage.appendChild(h1);

    if (cfg.metaText) {
      var meta = document.createElement('div');
      meta.className = 'md-print-meta';
      meta.textContent = String(cfg.metaText);
      stage.appendChild(meta);
    }

    var body = document.createElement('div');
    body.className = 'md-print-body';
    if (typeof markdown === 'string') {
      body.innerHTML = sanitizedMarkdown(normalizeInlineEmphasis(markdown));
    } else if (cfg.contentEl) {
      body.innerHTML = cfg.contentEl.innerHTML;
    }
    stage.appendChild(body);
    document.body.appendChild(stage);
    document.body.classList.add('is-md-printing');

    var imgs = Array.prototype.slice.call(stage.querySelectorAll('img'));
    var waitImgs = imgs.map(function (img) {
      if (img.complete) return Promise.resolve();
      return new Promise(function (resolve) {
        var done = function () { resolve(); };
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
        setTimeout(done, 2500);
      });
    });

    return Promise.all(waitImgs).then(function () {
      var cleanup = function () {
        document.body.classList.remove('is-md-printing');
        if (stage.parentNode) stage.parentNode.removeChild(stage);
      };
      global.addEventListener('afterprint', cleanup, { once: true });
      try { global.print(); } catch (e) { cleanup(); return false; }
      setTimeout(cleanup, 1500);
      return true;
    });
  }

  var renderSeq = 0;

  // 单次渲染成型（零 Vditor 后台覆盖闪屏）
  function renderMarkdownSafe(el, md, opts) {
    if (!el) return Promise.resolve();
    var text = normalizeInlineEmphasis(md || '');
    var onUpdate = opts && typeof opts.onUpdate === 'function' ? opts.onUpdate : null;
    var seq = ++renderSeq;
    el.dataset.mdSeq = String(seq);
    el.dataset.mdRenderCount = String(Number(el.dataset.mdRenderCount || '0') + 1);

    try { el.innerHTML = sanitizedMarkdown(text); }
    catch (e) { el.innerHTML = '<pre>' + escapeHtml(text) + '</pre>'; }

    try { enhanceArticleTables(el); } catch (e) {}
    try { enhanceCodeBlocks(el); } catch (e) {}
    try { bindContainerDelegation(el); } catch (e) {}

    if (onUpdate) { try { onUpdate(el); } catch (e) {} }
    return Promise.resolve(el);
  }

  global.renderMarkdownSafe = renderMarkdownSafe;
  global.sanitizedMarkdown = sanitizedMarkdown;
  global.normalizeInlineEmphasis = normalizeInlineEmphasis;
  global.enhanceArticleTables = enhanceArticleTables;
  global.buildMarkdownOutline = buildMarkdownOutline;
  global.printMarkdownArticle = printMarkdownArticle;
  global.openMarkdownLightbox = openImageLightbox;
  global.mountMarkdownVideoIframe = mountVideoIframe;
})(typeof window !== 'undefined' ? window : globalThis);

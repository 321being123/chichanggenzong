// ========== 公共 Markdown 安全渲染 ==========
// 主站阅读页与公开分享页共用，避免两份逻辑漂移。
// 渲染策略（快显优先）：先用 marked+DOMPurify 立即渲染出内容；
// 若 Vditor 可用则在后台影子容器渲染，完成后无缝替换为更精细的排版。
// marked/DOMPurify 缺失时退化为转义纯文本。
(function (global) {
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

  function normalizeEmphasisSegment(seg) {
    if (!seg || seg.indexOf('**') < 0) return seg;
    // 先把行内代码 `...` 替换成占位符，避免破坏代码内容，也不拆断 **`+14.64%`** 这类跨代码加粗
    var codes = [];
    var masked = seg.replace(/(`+)([\s\S]*?)\1/g, function (m) {
      var idx = codes.length;
      codes.push(m);
      return '\uE000' + idx + '\uE001';
    });

    // 扫描同段内成对的 **（跳过转义 \** 以及 *** 及以上连续星号）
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
      return masked.replace(CODE_TOKEN_RE, function (_, idx) { return codes[Number(idx)]; });
    }

    var out = '';
    var cursor = 0;
    for (var p = 0; p + 1 < positions.length; ) {
      var openPos = positions[p];
      var closePos = positions[p + 1];
      var rawInner = masked.slice(openPos + 2, closePos);
      // 空内容、含换行或含孤立单星号时不强行配对，推进一个标记继续向后匹配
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

      // CommonMark：左侧紧贴非标点字符且加粗内容以标点/符号/行内代码开头时，** 不被识别为左定界符
      var needLeadingSpace = isWordOrCjk(prevChar) && (firstInner === '\uE000' || isPunctOrSymbol(firstInner));
      // CommonMark：加粗内容以标点/符号/行内代码结尾且右侧紧贴字母/数字/汉字时，** 不被识别为右定界符
      var needTrailingSpace = (lastInner === '\uE001' || isPunctOrSymbol(lastInner)) && isWordOrCjk(nextChar);

      out += before + (needLeadingSpace ? ' ' : '') + '**' + trimmed + '**' + (needTrailingSpace ? ' ' : '');
      cursor = closePos + 2;
      p += 2;
    }
    out += masked.slice(cursor);
    return out.replace(CODE_TOKEN_RE, function (_, idx) { return codes[Number(idx)]; });
  }

  // 标准 Markdown（CommonMark）规则下，以下几种中文常见写法会被 marked 与 lute 判定为
  // 非有效定界符而把 ** 原样显示：
  // 1) 非标点字符紧接 ** + 标点/符号开头，如「涨停**+10.03%**」「看看**“真正流通盘”**」；
  // 2) 开合 ** 内侧误带空格，如「** 5日累跌 -9.33%**」；
  // 3) 标点结尾 + ** 紧接汉字/字母/数字，如「**结论。**ST新潮」。
  // 本函数跳过围栏代码块与行内代码，按行与表格单元格安全归一，幂等可重复调用。
  function normalizeInlineEmphasis(md) {
    var src = String(md == null ? '' : md);
    if (src.indexOf('**') < 0) return src;
    var lines = src.split('\n');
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
      if (fenceChar || line.indexOf('**') < 0) continue;
      // Markdown 表格行按 | 切分单元格处理，防止跨列误配对
      if (line.indexOf('|') >= 0) {
        lines[i] = line.split('|').map(normalizeEmphasisSegment).join('|');
      } else {
        lines[i] = normalizeEmphasisSegment(line);
      }
    }
    return lines.join('\n');
  }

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

  // marked + DOMPurify 兜底净化；两者缺一则退化为转义纯文本
  function sanitizedMarkdown(md) {
    var text = md || '';
    if (global.marked && global.DOMPurify) {
      return global.DOMPurify.sanitize(global.marked.parse(text), { USE_PROFILES: { html: true } });
    }
    return '<pre>' + escapeHtml(text) + '</pre>';
  }

  // 渲染序号：同一容器再次渲染新内容时，作废上一次的后台 Vditor 替换
  var renderSeq = 0;

  // opts.onUpdate(el)：每次内容落到容器后调用（备用快显一次；Vditor 后台替换完成再一次），
  // 供调用方在替换后重建依赖正文 DOM 的内容（如大纲）。
  function renderMarkdownSafe(el, md, opts) {
    if (!el) return Promise.resolve();
    var text = normalizeInlineEmphasis(md || '');
    var onUpdate = opts && typeof opts.onUpdate === 'function' ? opts.onUpdate : null;
    var seq = ++renderSeq;
    el.dataset.mdSeq = String(seq);

    // 第一步：备用方式立即渲染，内容马上可见
    try { el.innerHTML = sanitizedMarkdown(text); }
    catch (e) { el.innerHTML = '<pre>' + escapeHtml(text) + '</pre>'; }
    try { enhanceArticleTables(el); } catch (e) {}
    if (onUpdate) { try { onUpdate(el); } catch (e) {} }

    // 第二步：Vditor 可用则后台渲染，完成后替换（容器已渲染新内容则放弃）
    try {
      if (typeof global.Vditor !== 'undefined' && global.Vditor.preview) {
        var shadow = document.createElement('div');
        shadow.style.cssText = 'position:absolute;left:-99999px;top:0;width:720px;visibility:hidden;';
        document.body.appendChild(shadow);
        var cleanup = function () { try { shadow.remove(); } catch (e) {} };
        Promise.resolve(global.Vditor.preview(shadow, text, { mode: 'light', cdn: '/vendor/vditor' }))
          .then(function () {
            var stale = el.dataset.mdSeq !== String(seq) || !document.body.contains(el);
            var empty = !shadow.textContent.trim() && !shadow.querySelector('img, table, pre, blockquote, ul, ol');
            if (!stale && !empty) {
              el.innerHTML = shadow.innerHTML;
              try { enhanceArticleTables(el); } catch (e) {}
              if (onUpdate) { try { onUpdate(el); } catch (e) {} }
            }
            cleanup();
          })
          .catch(cleanup);
      }
    } catch (e) { /* 后台升级失败不影响已显示的备用渲染 */ }

    return Promise.resolve(el);
  }

  global.renderMarkdownSafe = renderMarkdownSafe;
  global.normalizeInlineEmphasis = normalizeInlineEmphasis;
  global.enhanceArticleTables = enhanceArticleTables;
})(window);

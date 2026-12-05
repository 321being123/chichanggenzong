// ========== Markdown 三态往返逐字保真引擎（Node / 浏览器同源，shared_pure） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §4.2。
// 硬性保障：
//   1. 原始 Markdown 为唯一存储格式；无编辑时往返 100% 字节级一致（output === input）；
//   2. 顶层块级源码切片锚定（rawLead + rawSlice + rawTrail + cleanHash）：局部修改单段时，
//      所有未触碰块原样回放其原始片段（含列表符、缩进、对齐、空行与换行符）；
//   3. 显式支持：公式（$...$ / $$...$$）、脚注（[^id] / [^id]:）、高亮（==...== / <mark>）、
//      Callout（> [!TIP|NOTE|WARNING|CAUTION|IMPORTANT]）、历史 Base64 图片、@[video]、
//      以及含合并单元格（rowspan/colspan）的 HTML <table> 等复杂块封装入 rawMarkdownBlock 原样保护盒。
(function (root, factory) {
  var mdMedia = null;
  if (typeof module === 'object' && module.exports) {
    try { mdMedia = require('./md-media'); } catch (e) { mdMedia = null; }
  } else if (root && root.MdMedia) {
    mdMedia = root.MdMedia;
  }
  var api = factory(mdMedia);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.MdRoundtrip = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (mdMedia) {
  'use strict';

  var CALLOUT_TYPES = { TIP: 'tip', NOTE: 'note', WARNING: 'warning', CAUTION: 'caution', IMPORTANT: 'important' };
  var RAW_HTML_BLOCK_START_RE = /^\s{0,3}<(table|details|summary|div|section|article|aside|figure|figcaption|iframe|style|script|pre|dl|form|fieldset|svg|math)\b/i;

  // ---------- 稳定轻量内容指纹（FNV-1a 64-bit 双 32 位拼接，零依赖、跨 Node/浏览器一致） ----------
  function fnv1aHash(str) {
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    var s = String(str || '');
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= (c + i);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return ((h1 >>> 0).toString(16).padStart(8, '0')) + ((h2 >>> 0).toString(16).padStart(8, '0'));
  }

  function stripMetaFromNode(node) {
    if (!node || typeof node !== 'object') return node;
    var out = { type: node.type };
    if (node.text !== undefined) out.text = node.text;
    if (node.attrs && typeof node.attrs === 'object') {
      var keys = Object.keys(node.attrs).filter(function (k) {
        return k !== 'rawSlice' && k !== 'rawLead' && k !== 'rawTrail' && k !== 'cleanHash';
      }).sort();
      if (keys.length) {
        out.attrs = {};
        for (var i = 0; i < keys.length; i++) {
          var v = node.attrs[keys[i]];
          if (v !== undefined) out.attrs[keys[i]] = v;
        }
      }
    }
    if (Array.isArray(node.marks) && node.marks.length) {
      out.marks = node.marks.map(function (m) {
        var mk = { type: m.type };
        if (m.attrs && Object.keys(m.attrs).length) mk.attrs = m.attrs;
        return mk;
      }).sort(function (a, b) { return a.type < b.type ? -1 : (a.type > b.type ? 1 : 0); });
    }
    if (Array.isArray(node.content)) {
      out.content = node.content.map(stripMetaFromNode);
    }
    return out;
  }

  function computeNodeContentHash(node) {
    return fnv1aHash(JSON.stringify(stripMetaFromNode(node)));
  }

  function attachRawAnchor(node, leadSep, body, trailSep) {
    var attrs = Object.assign({}, node.attrs || {});
    node.attrs = attrs;
    var hash = computeNodeContentHash(node);
    attrs.rawLead = leadSep || '';
    attrs.rawSlice = body || '';
    attrs.rawTrail = trailSep || '';
    attrs.cleanHash = hash;
    return node;
  }

  // ---------- 1. 无损行切片与顶层块词法分析（拼接所有 raw === 原文 100% 字节相等） ----------
  function splitLinesLossless(md) {
    var s = String(md == null ? '' : md);
    if (!s) return [];
    var out = [];
    var re = /([^\r\n]*)(\r\n|\n|\r|$)/g;
    var m;
    while ((m = re.exec(s)) !== null) {
      if (m[0] === '' && m.index >= s.length) break;
      out.push({ text: m[1], eol: m[2], raw: m[0] });
      if (m.index >= s.length) break;
    }
    return out;
  }

  function isBlankLine(line) {
    return /^\s*$/.test(line.text);
  }

  function isFenceStart(text) {
    var m = text.match(/^(\s{0,3})(`{3,}|~{3,})(.*)$/);
    if (!m) return null;
    if (m[2][0] === '`' && m[3].indexOf('`') >= 0) return null;
    return { ch: m[2][0], len: m[2].length, info: m[3].trim() };
  }

  function isFenceEnd(text, ch, len) {
    var re = new RegExp('^\\s{0,3}' + (ch === '`' ? '`' : '~') + '{' + len + ',}\\s*$');
    return re.test(text);
  }

  function isTableDelimiterLine(text) {
    var t = text.trim();
    if (!t || t.indexOf('|') < 0) return false;
    var stripped = t.replace(/^\|/, '').replace(/\|$/, '');
    var parts = stripped.split('|');
    if (!parts.length) return false;
    return parts.every(function (cell) {
      return /^\s*:?-{3,}:?\s*$/.test(cell);
    });
  }

  function splitTableRow(text) {
    var s = text.trim();
    if (s[0] === '|') s = s.slice(1);
    if (s.length && s[s.length - 1] === '|' && s[s.length - 2] !== '\\') s = s.slice(0, -1);
    var cells = [];
    var cur = '';
    var inCode = false;
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
        cur += '|';
        i += 1;
        continue;
      }
      if (ch === '`') {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === '|' && !inCode) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function isHrLine(text) {
    return /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(text);
  }

  function isHeadingLine(text) {
    return /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*$/.test(text);
  }

  function isListLine(text) {
    return /^\s*(?:[-*+]|\d{1,9}[.)])\s+/.test(text);
  }

  function isTaskListLine(text) {
    return /^\s*[-*+]\s+\[([ xX])\]\s+/.test(text);
  }

  function isBlockquoteLine(text) {
    return /^\s{0,3}>/.test(text);
  }

  function isFootnoteDefLine(text) {
    return /^\[\^([A-Za-z0-9_-]+)\]:\s*(.*)$/.test(text);
  }

  function isMathBlockStart(text) {
    return /^\s{0,3}\$\$/.test(text);
  }

  function isVideoLine(text) {
    var t = text.trim();
    if (t.indexOf('@[video](') !== 0) return false;
    if (mdMedia && typeof mdMedia.parseVideoDirectiveLine === 'function') {
      return !!mdMedia.parseVideoDirectiveLine(t);
    }
    return /^@\[video\]\(\s*https:\/\/\S+(?:\s+"[^"\r\n]*")?\s*\)$/.test(t);
  }

  function isHtmlBlockStart(text) {
    return RAW_HTML_BLOCK_START_RE.test(text) || /^\s{0,3}<!--/.test(text);
  }

  function tokenizeTopLevelBlocks(md) {
    var lines = splitLinesLossless(md);
    var blocks = [];
    var i = 0;
    var pendingLead = '';

    function collectBlanks() {
      var s = '';
      while (i < lines.length && isBlankLine(lines[i])) {
        s += lines[i].raw;
        i += 1;
      }
      return s;
    }

    pendingLead = collectBlanks();

    while (i < lines.length) {
      var line = lines[i];
      var lead = pendingLead;
      pendingLead = '';
      var start = i;
      var kind = 'paragraph';

      // 1. 围栏代码块
      var fence = isFenceStart(line.text);
      if (fence) {
        kind = 'code_fence';
        i += 1;
        while (i < lines.length && !isFenceEnd(lines[i].text, fence.ch, fence.len)) {
          i += 1;
        }
        if (i < lines.length) i += 1;
      }
      // 2. 块级数学公式 $$...$$
      else if (isMathBlockStart(line.text)) {
        kind = 'math_block';
        var trimmedMath = line.text.trim();
        if (trimmedMath.length >= 4 && trimmedMath.endsWith('$$')) {
          i += 1;
        } else {
          i += 1;
          while (i < lines.length && !/^\s{0,3}\$\$\s*$/.test(lines[i].text)) {
            i += 1;
          }
          if (i < lines.length) i += 1;
        }
      }
      // 3. 自定义视频块 @[video](...)
      else if (isVideoLine(line.text)) {
        kind = 'video_embed';
        i += 1;
      }
      // 4. 脚注定义 [^id]: ...
      else if (isFootnoteDefLine(line.text)) {
        kind = 'footnote_def';
        i += 1;
        while (i < lines.length && !isBlankLine(lines[i]) && /^\s{2,}|\t/.test(lines[i].text)) {
          i += 1;
        }
      }
      // 5. 原始 HTML 复杂块（如含 rowspan/colspan 合并单元格的 <table>）
      else if (isHtmlBlockStart(line.text)) {
        kind = 'raw_block';
        var tagMatch = line.text.match(/^\s{0,3}<([a-zA-Z][a-zA-Z0-9-]*)\b/);
        var closeRe = tagMatch ? new RegExp('</' + tagMatch[1] + '\\s*>', 'i') : /-->/;
        if (closeRe.test(line.text)) {
          i += 1;
        } else {
          i += 1;
          while (i < lines.length) {
            var hitClose = closeRe.test(lines[i].text);
            i += 1;
            if (hitClose) break;
          }
        }
      }
      // 6. 标题
      else if (isHeadingLine(line.text)) {
        kind = 'heading';
        i += 1;
      }
      // 7. 分割线
      else if (isHrLine(line.text)) {
        kind = 'hr';
        i += 1;
      }
      // 8. GFM 表格（含标准对齐分隔行）
      else if (line.text.indexOf('|') >= 0 && i + 1 < lines.length && isTableDelimiterLine(lines[i + 1].text)) {
        kind = 'gfm_table';
        i += 2;
        while (i < lines.length && !isBlankLine(lines[i]) && lines[i].text.indexOf('|') >= 0) {
          i += 1;
        }
      }
      // 9. 引用块 / GFM Callout (> [!TIP])
      else if (isBlockquoteLine(line.text)) {
        var alertMatch = line.text.match(/^\s{0,3}>\s*\[!(TIP|NOTE|WARNING|CAUTION|IMPORTANT)\]\s*$/i);
        kind = alertMatch ? 'callout' : 'blockquote';
        i += 1;
        while (i < lines.length && !isBlankLine(lines[i]) && isBlockquoteLine(lines[i].text)) {
          i += 1;
        }
      }
      // 10. 列表（无序 / 有序 / 待办）
      else if (isListLine(line.text)) {
        if (isTaskListLine(line.text)) kind = 'task_list';
        else if (/^\s*\d{1,9}[.)]\s+/.test(line.text)) kind = 'ordered_list';
        else kind = 'bullet_list';
        i += 1;
        while (i < lines.length && !isBlankLine(lines[i])) {
          if (isFenceStart(lines[i].text) || isHeadingLine(lines[i].text) || isHrLine(lines[i].text)) break;
          if (isListLine(lines[i].text) || /^\s{2,}|\t/.test(lines[i].text)) {
            i += 1;
            continue;
          }
          break;
        }
      }
      // 11. 普通段落
      else {
        kind = 'paragraph';
        i += 1;
        while (i < lines.length && !isBlankLine(lines[i])) {
          var nextText = lines[i].text;
          if (isFenceStart(nextText) || isMathBlockStart(nextText) || isHeadingLine(nextText)
            || isHrLine(nextText) || isBlockquoteLine(nextText) || isListLine(nextText)
            || isVideoLine(nextText) || isFootnoteDefLine(nextText) || isHtmlBlockStart(nextText)) {
            break;
          }
          if (nextText.indexOf('|') >= 0 && i + 1 < lines.length && isTableDelimiterLine(lines[i + 1].text)) {
            break;
          }
          i += 1;
        }
      }

      var blockLines = lines.slice(start, i);
      var bodyWithLastEol = blockLines.map(function (l) { return l.raw; }).join('');
      var lastLine = blockLines[blockLines.length - 1];
      var lastEol = lastLine ? lastLine.eol : '';
      var body = lastEol ? bodyWithLastEol.slice(0, -lastEol.length) : bodyWithLastEol;
      var trail = lastEol + collectBlanks();

      blocks.push({
        kind: kind,
        lead: lead,
        body: body,
        trail: trail,
        raw: lead + body + trail,
      });
    }

    // 仅含空白字符的纯空文档
    if (!blocks.length && pendingLead) {
      blocks.push({ kind: 'empty', lead: '', body: pendingLead, trail: '', raw: pendingLead });
    }
    return blocks;
  }

  // ---------- 2. 行内 Markdown -> Tiptap JSON 节点 ----------
  function makeTextNode(text, marks) {
    if (!text) return null;
    var n = { type: 'text', text: text };
    if (marks && marks.length) n.marks = marks.slice();
    return n;
  }

  function pushText(arr, text, marks) {
    if (!text) return;
    var prev = arr.length ? arr[arr.length - 1] : null;
    if (prev && prev.type === 'text' && JSON.stringify(prev.marks || []) === JSON.stringify(marks || [])) {
      prev.text += text;
      return;
    }
    arr.push(makeTextNode(text, marks));
  }

  function parseInlineToTiptap(src, activeMarks) {
    var s = String(src == null ? '' : src);
    var marks = activeMarks ? activeMarks.slice() : [];
    var out = [];
    var i = 0;

    while (i < s.length) {
      // 转义字符
      if (s[i] === '\\' && i + 1 < s.length && /[\\`*_{}[\]()#+\-.!|=$~<>]/.test(s[i + 1])) {
        pushText(out, s[i + 1], marks);
        i += 2;
        continue;
      }

      // 显式软/硬换行
      if (s[i] === '\n') {
        out.push({ type: 'hardBreak' });
        i += 1;
        continue;
      }

      // 行内代码 `...`
      if (s[i] === '`') {
        var tickEnd = i;
        while (tickEnd < s.length && s[tickEnd] === '`') tickEnd += 1;
        var tickLen = tickEnd - i;
        var closeTick = s.indexOf('`'.repeat(tickLen), tickEnd);
        if (closeTick > tickEnd) {
          var codeText = s.slice(tickEnd, closeTick);
          pushText(out, codeText, marks.concat([{ type: 'code' }]));
          i = closeTick + tickLen;
          continue;
        }
      }

      // 行内数学公式 $...$（紧贴非空白边界，避免误伤价格如 $100）
      if (s[i] === '$' && s[i + 1] !== '$' && s[i + 1] && !/\s/.test(s[i + 1])) {
        var j = i + 1;
        var foundMath = -1;
        while (j < s.length) {
          if (s[j] === '\\') { j += 2; continue; }
          if (s[j] === '$' && s[j - 1] !== ' ' && s[j + 1] !== '$') {
            foundMath = j;
            break;
          }
          j += 1;
        }
        if (foundMath > i + 1) {
          var latex = s.slice(i + 1, foundMath);
          if (latex.indexOf('\n') < 0) {
            out.push({ type: 'mathInline', attrs: { latex: latex } });
            i = foundMath + 1;
            continue;
          }
        }
      }

      // 脚注引用 [^id]
      if (s[i] === '[' && s[i + 1] === '^') {
        var fnMatch = s.slice(i).match(/^\[\^([A-Za-z0-9_-]+)\]/);
        if (fnMatch) {
          out.push({ type: 'footnoteRef', attrs: { id: fnMatch[1] } });
          i += fnMatch[0].length;
          continue;
        }
      }

      // 图片 ![alt](src "title")（含完整历史 Base64）
      if (s[i] === '!' && s[i + 1] === '[') {
        var closeAlt = s.indexOf('](', i + 2);
        if (closeAlt > i + 1) {
          var closeUrl = findMatchingParen(s, closeAlt + 1);
          if (closeUrl > closeAlt + 1) {
            var alt = s.slice(i + 2, closeAlt);
            var rawTarget = s.slice(closeAlt + 2, closeUrl).trim();
            var urlParts = splitLinkTarget(rawTarget);
            if (urlParts.href) {
              out.push({
                type: 'image',
                attrs: { src: urlParts.href, alt: alt || null, title: urlParts.title || null },
              });
              i = closeUrl + 1;
              continue;
            }
          }
        }
      }

      // 链接 [text](href "title")
      if (s[i] === '[') {
        var closeText = s.indexOf('](', i + 1);
        if (closeText > i) {
          var closeHref = findMatchingParen(s, closeText + 1);
          if (closeHref > closeText + 1) {
            var linkLabel = s.slice(i + 1, closeText);
            var linkTarget = splitLinkTarget(s.slice(closeText + 2, closeHref).trim());
            if (linkTarget.href && !/^\s*javascript:/i.test(linkTarget.href)) {
              var linkMark = { type: 'link', attrs: { href: linkTarget.href, target: '_blank', rel: 'noopener noreferrer' } };
              var innerNodes = parseInlineToTiptap(linkLabel, marks.concat([linkMark]));
              out = out.concat(innerNodes);
              i = closeHref + 1;
              continue;
            }
          }
        }
      }

      // 高亮 ==text==
      if (s[i] === '=' && s[i + 1] === '=') {
        var closeHl = s.indexOf('==', i + 2);
        if (closeHl > i + 2 && s.slice(i + 2, closeHl).indexOf('\n') < 0) {
          var hlNodes = parseInlineToTiptap(s.slice(i + 2, closeHl), marks.concat([{ type: 'highlight' }]));
          out = out.concat(hlNodes);
          i = closeHl + 2;
          continue;
        }
      }

      // 兼容读取历史 <mark>...</mark>
      if (s[i] === '<' && /^<mark(?:\s+[^>]*)?>/i.test(s.slice(i))) {
        var openMarkM = s.slice(i).match(/^<mark(?:\s+[^>]*)?>([\s\S]*?)<\/mark>/i);
        if (openMarkM) {
          var markNodes = parseInlineToTiptap(openMarkM[1], marks.concat([{ type: 'highlight' }]));
          out = out.concat(markNodes);
          i += openMarkM[0].length;
          continue;
        }
      }

      // 删除线 ~~text~~
      if (s[i] === '~' && s[i + 1] === '~') {
        var closeStrike = s.indexOf('~~', i + 2);
        if (closeStrike > i + 2 && s.slice(i + 2, closeStrike).indexOf('\n') < 0) {
          var stNodes = parseInlineToTiptap(s.slice(i + 2, closeStrike), marks.concat([{ type: 'strike' }]));
          out = out.concat(stNodes);
          i = closeStrike + 2;
          continue;
        }
      }

      // 加粗 **text**
      if (s[i] === '*' && s[i + 1] === '*' && s[i + 2] !== '*') {
        var closeBold = s.indexOf('**', i + 2);
        if (closeBold > i + 2 && s.slice(i + 2, closeBold).indexOf('\n') < 0) {
          var bNodes = parseInlineToTiptap(s.slice(i + 2, closeBold), marks.concat([{ type: 'bold' }]));
          out = out.concat(bNodes);
          i = closeBold + 2;
          continue;
        }
      }

      // 斜体 *text*
      if (s[i] === '*' && s[i + 1] !== '*' && s[i + 1] && !/\s/.test(s[i + 1])) {
        var closeIt = findSingleDelim(s, '*', i + 1);
        if (closeIt > i + 1 && s.slice(i + 1, closeIt).indexOf('\n') < 0) {
          var itNodes = parseInlineToTiptap(s.slice(i + 1, closeIt), marks.concat([{ type: 'italic' }]));
          out = out.concat(itNodes);
          i = closeIt + 1;
          continue;
        }
      }

      pushText(out, s[i], marks);
      i += 1;
    }

    return out;
  }

  function findMatchingParen(s, openIdx) {
    var depth = 0;
    for (var i = openIdx; i < s.length; i++) {
      if (s[i] === '\\') { i += 1; continue; }
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') {
        depth -= 1;
        if (depth === 0) return i;
      } else if (s[i] === '\n') {
        return -1;
      }
    }
    return -1;
  }

  function findSingleDelim(s, ch, startIdx) {
    for (var i = startIdx; i < s.length; i++) {
      if (s[i] === '\\') { i += 1; continue; }
      if (s[i] === ch && s[i - 1] !== ch && s[i + 1] !== ch && !/\s/.test(s[i - 1])) {
        return i;
      }
    }
    return -1;
  }

  function splitLinkTarget(raw) {
    var m = raw.match(/^(\S+?)(?:\s+"([^"]*)")?$/);
    if (!m) return { href: raw, title: '' };
    return { href: m[1].replace(/^<|>$/g, ''), title: m[2] || '' };
  }

  // ---------- 3. Markdown -> Tiptap Document JSON（含顶层块切片锚定） ----------
  function blockToTiptapNode(blk) {
    var body = blk.body;
    var node = null;

    if (blk.kind === 'empty') {
      node = { type: 'paragraph', content: [] };
    } else if (blk.kind === 'heading') {
      var hm = body.match(/^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*$/);
      var level = hm ? Math.min(Math.max(hm[1].length, 1), 6) : 1;
      var text = hm && hm[2] ? hm[2].replace(/\s+#+\s*$/, '') : '';
      var content = parseInlineToTiptap(text);
      node = { type: 'heading', attrs: { level: level }, content: content };
    } else if (blk.kind === 'hr') {
      node = { type: 'horizontalRule' };
    } else if (blk.kind === 'code_fence') {
      var codeLines = body.split(/\r?\n/);
      var first = codeLines[0] || '';
      var fm = first.match(/^\s{0,3}(?:`{3,}|~{3,})(.*)$/);
      var lang = fm ? fm[1].trim().split(/\s+/)[0] : '';
      var lastIdx = codeLines.length - 1;
      var hasClose = lastIdx > 0 && /^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(codeLines[lastIdx]);
      var inner = codeLines.slice(1, hasClose ? lastIdx : codeLines.length).join('\n');
      node = {
        type: 'codeBlock',
        attrs: { language: lang || null },
        content: inner ? [{ type: 'text', text: inner }] : [],
      };
    } else if (blk.kind === 'math_block') {
      var trimmed = body.trim();
      var latex = trimmed.replace(/^\$\$\s*/, '').replace(/\s*\$\$$/, '');
      node = { type: 'mathBlock', attrs: { latex: latex } };
    } else if (blk.kind === 'video_embed') {
      var parsedVid = mdMedia && mdMedia.parseVideoDirectiveLine ? mdMedia.parseVideoDirectiveLine(body.trim()) : null;
      node = {
        type: 'videoEmbed',
        attrs: {
          url: parsedVid ? parsedVid.url : body.trim(),
          title: parsedVid ? parsedVid.title : '',
          provider: parsedVid && parsedVid.media ? parsedVid.media.provider : 'external',
          providerLabel: parsedVid && parsedVid.media ? parsedVid.media.providerLabel : '外部视频',
        },
      };
    } else if (blk.kind === 'footnote_def') {
      var fnM = body.match(/^\[\^([A-Za-z0-9_-]+)\]:\s*([\s\S]*)$/);
      node = {
        type: 'footnoteDef',
        attrs: {
          id: fnM ? fnM[1] : '1',
          text: fnM ? fnM[2] : body,
        },
      };
    } else if (blk.kind === 'raw_block') {
      node = { type: 'rawMarkdownBlock', attrs: { rawText: body } };
    } else if (blk.kind === 'callout') {
      var cLines = body.split(/\r?\n/);
      var headM = cLines[0].match(/^\s{0,3}>\s*\[!(TIP|NOTE|WARNING|CAUTION|IMPORTANT)\]\s*$/i);
      var calloutType = headM ? (CALLOUT_TYPES[headM[1].toUpperCase()] || 'tip') : 'tip';
      var innerText = cLines.slice(1).map(function (l) { return l.replace(/^\s{0,3}>\s?/, ''); }).join('\n');
      var paras = innerText.split(/\n{2,}/).map(function (p) {
        return { type: 'paragraph', content: parseInlineToTiptap(p) };
      });
      if (!paras.length) paras.push({ type: 'paragraph', content: [] });
      node = { type: 'callout', attrs: { calloutType: calloutType }, content: paras };
    } else if (blk.kind === 'blockquote') {
      var bqText = body.split(/\r?\n/).map(function (l) { return l.replace(/^\s{0,3}>\s?/, ''); }).join('\n');
      var bqParas = bqText.split(/\n{2,}/).map(function (p) {
        return { type: 'paragraph', content: parseInlineToTiptap(p) };
      });
      if (!bqParas.length) bqParas.push({ type: 'paragraph', content: [] });
      node = { type: 'blockquote', content: bqParas };
    } else if (blk.kind === 'gfm_table') {
      var tLines = body.split(/\r?\n/);
      var headerCells = splitTableRow(tLines[0]);
      var colCount = headerCells.length;
      var rows = [];
      rows.push({
        type: 'tableRow',
        content: headerCells.map(function (c) {
          return { type: 'tableHeader', content: [{ type: 'paragraph', content: parseInlineToTiptap(c) }] };
        }),
      });
      for (var r = 2; r < tLines.length; r++) {
        var cells = splitTableRow(tLines[r]);
        while (cells.length < colCount) cells.push('');
        rows.push({
          type: 'tableRow',
          content: cells.slice(0, colCount).map(function (c) {
            return { type: 'tableCell', content: [{ type: 'paragraph', content: parseInlineToTiptap(c) }] };
          }),
        });
      }
      node = { type: 'table', content: rows };
    } else if (blk.kind === 'task_list' || blk.kind === 'bullet_list' || blk.kind === 'ordered_list') {
      var lLines = body.split(/\r?\n/);
      var items = [];
      var curItem = null;
      for (var li = 0; li < lLines.length; li++) {
        var lt = lLines[li];
        var itemM = blk.kind === 'task_list'
          ? lt.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/)
          : (blk.kind === 'ordered_list' ? lt.match(/^\s*\d{1,9}[.)]\s+(.*)$/) : lt.match(/^\s*[-*+]\s+(.*)$/));
        if (itemM) {
          if (curItem) items.push(curItem);
          if (blk.kind === 'task_list') {
            curItem = { checked: itemM[1].toLowerCase() === 'x', text: itemM[2] };
          } else {
            curItem = { checked: false, text: itemM[1] };
          }
        } else if (curItem) {
          curItem.text += '\n' + lt.replace(/^\s{2,4}/, '');
        }
      }
      if (curItem) items.push(curItem);
      if (blk.kind === 'task_list') {
        node = {
          type: 'taskList',
          content: items.map(function (it) {
            return {
              type: 'taskItem',
              attrs: { checked: !!it.checked },
              content: [{ type: 'paragraph', content: parseInlineToTiptap(it.text) }],
            };
          }),
        };
      } else {
        node = {
          type: blk.kind === 'ordered_list' ? 'orderedList' : 'bulletList',
          content: items.map(function (it) {
            return {
              type: 'listItem',
              content: [{ type: 'paragraph', content: parseInlineToTiptap(it.text) }],
            };
          }),
        };
      }
    } else {
      node = { type: 'paragraph', content: parseInlineToTiptap(body) };
    }

    return attachRawAnchor(node, blk.lead, blk.body, blk.trail);
  }

  function markdownToTiptapDoc(md) {
    var src = String(md == null ? '' : md);
    if (!src) {
      return { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
    }
    var blocks = tokenizeTopLevelBlocks(src);
    var content = blocks.map(blockToTiptapNode);
    if (!content.length) content.push({ type: 'paragraph', content: [] });
    return { type: 'doc', content: content };
  }

  // ---------- 4. Tiptap JSON -> Markdown（未触碰块 100% 回放原切片，仅重序列化改动块） ----------
  function serializeInlineNodes(nodes) {
    if (!Array.isArray(nodes) || !nodes.length) return '';
    var out = '';
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      if (n.type === 'hardBreak') {
        out += '\n';
      } else if (n.type === 'mathInline') {
        out += '$' + String((n.attrs && n.attrs.latex) || '') + '$';
      } else if (n.type === 'footnoteRef') {
        out += '[^' + String((n.attrs && n.attrs.id) || '1') + ']';
      } else if (n.type === 'image') {
        var alt = String((n.attrs && n.attrs.alt) || '');
        var src = String((n.attrs && n.attrs.src) || '');
        var title = n.attrs && n.attrs.title ? ' "' + String(n.attrs.title).replace(/"/g, '\\"') + '"' : '';
        out += '![' + alt + '](' + src + title + ')';
      } else if (n.type === 'text') {
        out += applyMarks(n.text || '', n.marks || []);
      }
    }
    return out;
  }

  function applyMarks(text, marks) {
    if (!marks || !marks.length) return text;
    var s = String(text);
    var hasCode = marks.some(function (m) { return m.type === 'code'; });
    if (hasCode) {
      var fence = s.indexOf('`') >= 0 ? '``' : '`';
      s = fence + s + fence;
    }
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      if (m.type === 'code') continue;
      if (m.type === 'bold') s = '**' + s + '**';
      else if (m.type === 'italic') s = '*' + s + '*';
      else if (m.type === 'strike') s = '~~' + s + '~~';
      else if (m.type === 'highlight') s = '==' + s + '==';
      else if (m.type === 'link') {
        var href = (m.attrs && m.attrs.href) || '';
        s = '[' + s + '](' + href + ')';
      }
    }
    return s;
  }

  function serializeBlockNode(node) {
    if (!node) return '';
    switch (node.type) {
      case 'paragraph':
        return serializeInlineNodes(node.content || []);
      case 'heading': {
        var lv = Math.min(Math.max(Number((node.attrs && node.attrs.level) || 1), 1), 6);
        return '#'.repeat(lv) + ' ' + serializeInlineNodes(node.content || []);
      }
      case 'horizontalRule':
        return '---';
      case 'codeBlock': {
        var lang = (node.attrs && node.attrs.language) || '';
        var code = (node.content || []).map(function (c) { return c.text || ''; }).join('');
        var tick = code.indexOf('```') >= 0 ? '~~~~' : '```';
        return tick + lang + '\n' + code + '\n' + tick;
      }
      case 'mathBlock': {
        var latex = String((node.attrs && node.attrs.latex) || '').trim();
        return '$$\n' + latex + '\n$$';
      }
      case 'videoEmbed': {
        var url = String((node.attrs && node.attrs.url) || '').trim();
        var title = String((node.attrs && node.attrs.title) || '').trim();
        if (mdMedia && typeof mdMedia.formatVideoDirective === 'function') {
          var formatted = mdMedia.formatVideoDirective(url, title);
          if (formatted) return formatted;
        }
        return title ? '@[video](' + url + ' "' + title + '")' : '@[video](' + url + ')';
      }
      case 'footnoteDef': {
        var fid = String((node.attrs && node.attrs.id) || '1');
        var ftext = String((node.attrs && node.attrs.text) || '');
        return '[^' + fid + ']: ' + ftext;
      }
      case 'rawMarkdownBlock':
        return String((node.attrs && node.attrs.rawText) || '');
      case 'callout': {
        var ct = String((node.attrs && node.attrs.calloutType) || 'tip').toUpperCase();
        var innerParas = (node.content || []).map(function (p) { return serializeBlockNode(p); });
        var innerLines = innerParas.join('\n\n').split('\n').map(function (l) { return '> ' + l; });
        return '> [!' + ct + ']\n' + innerLines.join('\n');
      }
      case 'blockquote': {
        var bqParas = (node.content || []).map(function (p) { return serializeBlockNode(p); });
        return bqParas.join('\n\n').split('\n').map(function (l) { return '> ' + l; }).join('\n');
      }
      case 'bulletList': {
        return (node.content || []).map(function (item) {
          var text = (item.content || []).map(serializeBlockNode).join('\n  ');
          return '- ' + text;
        }).join('\n');
      }
      case 'orderedList': {
        return (node.content || []).map(function (item, idx) {
          var text = (item.content || []).map(serializeBlockNode).join('\n   ');
          return (idx + 1) + '. ' + text;
        }).join('\n');
      }
      case 'taskList': {
        return (node.content || []).map(function (item) {
          var mark = item.attrs && item.attrs.checked ? '[x]' : '[ ]';
          var text = (item.content || []).map(serializeBlockNode).join('\n  ');
          return '- ' + mark + ' ' + text;
        }).join('\n');
      }
      case 'table': {
        var rows = (node.content || []).map(function (row) {
          return (row.content || []).map(function (cell) {
            return (cell.content || []).map(serializeBlockNode).join(' ').replace(/\|/g, '\\|');
          });
        });
        if (!rows.length) return '';
        var cols = rows[0].length || 1;
        var sep = [];
        for (var c = 0; c < cols; c++) sep.push('---');
        var outRows = ['| ' + rows[0].join(' | ') + ' |', '| ' + sep.join(' | ') + ' |'];
        for (var r = 1; r < rows.length; r++) {
          var padded = rows[r].slice();
          while (padded.length < cols) padded.push('');
          outRows.push('| ' + padded.slice(0, cols).join(' | ') + ' |');
        }
        return outRows.join('\n');
      }
      default:
        return serializeInlineNodes(node.content || []);
    }
  }

  function tiptapDocToMarkdown(docJson, originalRawMarkdown, isDirty) {
    if (!isDirty && typeof originalRawMarkdown === 'string') {
      return originalRawMarkdown;
    }
    var blocks = (docJson && Array.isArray(docJson.content)) ? docJson.content : [];
    if (!blocks.length) return '';

    var parts = [];
    for (var i = 0; i < blocks.length; i++) {
      var node = blocks[i];
      var attrs = node.attrs || {};
      var hasAnchor = typeof attrs.rawSlice === 'string' && typeof attrs.cleanHash === 'string';
      var untouched = hasAnchor && computeNodeContentHash(node) === attrs.cleanHash;

      var lead = hasAnchor ? (attrs.rawLead || '') : '';
      var trail = hasAnchor ? (attrs.rawTrail || '') : (i < blocks.length - 1 ? '\n\n' : '');
      var body = untouched ? attrs.rawSlice : serializeBlockNode(node);

      // 若前一块尾部没换行且当前块前导也没换行，则补标准段落间隔
      if (i > 0 && parts.length) {
        var prev = parts[parts.length - 1];
        if (prev && !/\n$/.test(prev) && !/^\n/.test(lead)) {
          lead = '\n\n' + lead;
        }
      }
      parts.push(lead + body + trail);
    }
    return parts.join('');
  }

  return {
    tokenizeTopLevelBlocks: tokenizeTopLevelBlocks,
    markdownToTiptapDoc: markdownToTiptapDoc,
    tiptapDocToMarkdown: tiptapDocToMarkdown,
    computeNodeContentHash: computeNodeContentHash,
    parseInlineToTiptap: parseInlineToTiptap,
  };
});

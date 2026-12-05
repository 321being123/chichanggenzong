// ========== 全站共享双模 Markdown 编辑器（Tiptap Headless + 分屏/源码，2026-12-05） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §4.1–§4.4、§5.1、§7.2。
// 架构职责：shared_render（allowDom: true, allowNetwork: false, allowSql: false）。
// 所有网络请求（图片上传/外链转存/b23短链解析）通过 options 回调注入，严禁在模块内直接 fetch。
// 支持 preset: 'full'（长文工作台）与 'compact'（轻量内嵌复用）。
(function (global) {
  'use strict';

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function buildCustomExtensions(vendor) {
    var Node = vendor.Node;
    var Extension = vendor.Extension;
    var mergeAttributes = vendor.mergeAttributes;

    // 1. 顶层块源码切片锚定扩展：保留未修改块的原始 Markdown 片段与内容指纹
    var RawAnchorExtension = Extension.create({
      name: 'rawAnchor',
      addGlobalAttributes: function () {
        return [{
          types: [
            'paragraph', 'heading', 'blockquote', 'codeBlock',
            'bulletList', 'orderedList', 'taskList', 'table', 'horizontalRule',
            'callout', 'mathBlock', 'videoEmbed', 'footnoteDef', 'rawMarkdownBlock',
          ],
          attributes: {
            rawSlice: { default: null, rendered: false },
            rawLead: { default: null, rendered: false },
            rawTrail: { default: null, rendered: false },
            cleanHash: { default: null, rendered: false },
          },
        }];
      },
    });

    // 2. 行内公式原子节点 $...$
    var MathInlineNode = Node.create({
      name: 'mathInline',
      group: 'inline',
      inline: true,
      atom: true,
      selectable: true,
      addAttributes: function () {
        return { latex: { default: '' } };
      },
      parseHTML: function () {
        return [{ tag: 'span[data-math-inline]' }];
      },
      renderHTML: function (args) {
        return ['span', mergeAttributes(args.HTMLAttributes, { 'data-math-inline': args.node.attrs.latex, class: 'se-math-inline' }), '$' + args.node.attrs.latex + '$'];
      },
      addNodeView: function () {
        return function (ctx) {
          var dom = document.createElement('span');
          dom.className = 'se-math-inline';
          dom.setAttribute('title', '点击编辑行内公式');
          function render(latex) {
            if (vendor.renderKatexMathML) {
              var m = vendor.renderKatexMathML(latex, false);
              if (m) { dom.innerHTML = m; return; }
            }
            dom.textContent = '$' + (latex || '') + '$';
          }
          render(ctx.node.attrs.latex);
          dom.addEventListener('click', function () {
            var cur = ctx.node.attrs.latex || '';
            var next = global.prompt ? global.prompt('编辑行内 LaTeX 公式（无需外层 $）', cur) : null;
            if (next !== null && next.trim() !== cur && typeof ctx.getPos === 'function') {
              var pos = ctx.getPos();
              if (typeof pos === 'number') {
                ctx.editor.chain().focus().command(function (c) {
                  c.tr.setNodeMarkup(pos, undefined, Object.assign({}, ctx.node.attrs, { latex: next.trim() }));
                  return true;
                }).run();
              }
            }
          });
          return {
            dom: dom,
            update: function (updated) {
              if (updated.type !== ctx.node.type) return false;
              ctx.node = updated;
              render(updated.attrs.latex);
              return true;
            },
          };
        };
      },
    });

    // 3. 块级公式原子节点 $$...$$
    var MathBlockNode = Node.create({
      name: 'mathBlock',
      group: 'block',
      atom: true,
      selectable: true,
      addAttributes: function () {
        return { latex: { default: '' } };
      },
      parseHTML: function () {
        return [{ tag: 'div[data-math-block]' }];
      },
      renderHTML: function (args) {
        return ['div', mergeAttributes(args.HTMLAttributes, { 'data-math-block': args.node.attrs.latex, class: 'se-math-block' }), '$$\n' + args.node.attrs.latex + '\n$$'];
      },
      addNodeView: function () {
        return function (ctx) {
          var dom = document.createElement('div');
          dom.className = 'se-math-block';
          var head = document.createElement('div');
          head.className = 'se-atom-bar';
          head.innerHTML = '<span>∑ 公式块</span>';
          var editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'se-atom-btn';
          editBtn.textContent = '编辑公式';
          head.appendChild(editBtn);
          var preview = document.createElement('div');
          preview.className = 'se-math-preview';
          var srcArea = document.createElement('textarea');
          srcArea.className = 'se-raw-textarea hidden';
          srcArea.rows = 3;
          dom.appendChild(head);
          dom.appendChild(preview);
          dom.appendChild(srcArea);

          function paint(latex) {
            srcArea.value = latex || '';
            if (vendor.renderKatexMathML) {
              var m = vendor.renderKatexMathML(latex, true);
              if (m) { preview.innerHTML = m; return; }
            }
            preview.textContent = '$$ ' + (latex || '') + ' $$';
          }
          paint(ctx.node.attrs.latex);

          editBtn.addEventListener('click', function () {
            var opening = srcArea.classList.contains('hidden');
            srcArea.classList.toggle('hidden', !opening);
            editBtn.textContent = opening ? '完成' : '编辑公式';
            if (opening) {
              srcArea.focus();
            } else if (typeof ctx.getPos === 'function') {
              var pos = ctx.getPos();
              if (typeof pos === 'number') {
                ctx.editor.chain().command(function (c) {
                  c.tr.setNodeMarkup(pos, undefined, Object.assign({}, ctx.node.attrs, { latex: srcArea.value.trim(), cleanHash: null }));
                  return true;
                }).run();
              }
            }
          });
          srcArea.addEventListener('input', function () {
            if (typeof ctx.getPos === 'function') {
              var pos = ctx.getPos();
              if (typeof pos === 'number') {
                ctx.editor.chain().command(function (c) {
                  c.tr.setNodeMarkup(pos, undefined, Object.assign({}, ctx.node.attrs, { latex: srcArea.value, cleanHash: null }));
                  return true;
                }).run();
              }
            }
          });

          return {
            dom: dom,
            stopEvent: function (ev) { return ev.target === srcArea || ev.target === editBtn; },
            update: function (updated) {
              if (updated.type !== ctx.node.type) return false;
              ctx.node = updated;
              if (document.activeElement !== srcArea) paint(updated.attrs.latex);
              else {
                var m = vendor.renderKatexMathML ? vendor.renderKatexMathML(updated.attrs.latex, true) : '';
                if (m) preview.innerHTML = m;
              }
              return true;
            },
          };
        };
      },
    });

    // 4. 脚注引用 [^id] 与脚注定义 [^id]: ...
    var FootnoteRefNode = Node.create({
      name: 'footnoteRef',
      group: 'inline',
      inline: true,
      atom: true,
      addAttributes: function () { return { id: { default: '1' } }; },
      parseHTML: function () { return [{ tag: 'sup[data-fn-ref]' }]; },
      renderHTML: function (args) {
        return ['sup', mergeAttributes(args.HTMLAttributes, { 'data-fn-ref': args.node.attrs.id, class: 'se-fn-ref' }), '[' + args.node.attrs.id + ']'];
      },
    });

    var FootnoteDefNode = Node.create({
      name: 'footnoteDef',
      group: 'block',
      atom: true,
      addAttributes: function () { return { id: { default: '1' }, text: { default: '' } }; },
      parseHTML: function () { return [{ tag: 'div[data-fn-def]' }]; },
      renderHTML: function (args) {
        return ['div', mergeAttributes(args.HTMLAttributes, { 'data-fn-def': args.node.attrs.id, class: 'se-fn-def' }), '[^' + args.node.attrs.id + ']: ' + args.node.attrs.text];
      },
      addNodeView: function () {
        return function (ctx) {
          var dom = document.createElement('div');
          dom.className = 'se-fn-def';
          var badge = document.createElement('span');
          badge.className = 'se-fn-badge';
          badge.textContent = '脚注 [^' + (ctx.node.attrs.id || '1') + ']';
          var input = document.createElement('input');
          input.type = 'text';
          input.className = 'se-fn-input';
          input.value = ctx.node.attrs.text || '';
          input.placeholder = '输入脚注说明…';
          dom.appendChild(badge);
          dom.appendChild(input);
          input.addEventListener('input', function () {
            if (typeof ctx.getPos === 'function') {
              var pos = ctx.getPos();
              if (typeof pos === 'number') {
                ctx.editor.chain().command(function (c) {
                  c.tr.setNodeMarkup(pos, undefined, Object.assign({}, ctx.node.attrs, { text: input.value, cleanHash: null }));
                  return true;
                }).run();
              }
            }
          });
          return {
            dom: dom,
            stopEvent: function (ev) { return ev.target === input; },
            update: function (updated) {
              if (updated.type !== ctx.node.type) return false;
              ctx.node = updated;
              badge.textContent = '脚注 [^' + (updated.attrs.id || '1') + ']';
              if (document.activeElement !== input) input.value = updated.attrs.text || '';
              return true;
            },
          };
        };
      },
    });

    // 5. 投研 Callout 提示块 (> [!TIP|NOTE|WARNING|CAUTION])
    var CalloutNode = Node.create({
      name: 'callout',
      group: 'block',
      content: 'block+',
      addAttributes: function () {
        return { calloutType: { default: 'tip' } };
      },
      parseHTML: function () {
        return [{ tag: 'div[data-callout]' }];
      },
      renderHTML: function (args) {
        var t = args.node.attrs.calloutType || 'tip';
        return ['div', mergeAttributes(args.HTMLAttributes, { 'data-callout': t, class: 'md-callout is-' + t }), 0];
      },
    });

    // 6. 第三方视频流原子节点 @[video](...)（编辑态显示轻量控制卡，绝不加载重型播放器）
    var VideoEmbedNode = Node.create({
      name: 'videoEmbed',
      group: 'block',
      atom: true,
      selectable: true,
      addAttributes: function () {
        return {
          url: { default: '' },
          title: { default: '' },
          provider: { default: 'bilibili' },
          providerLabel: { default: '哔哩哔哩' },
        };
      },
      parseHTML: function () { return [{ tag: 'div[data-video-node]' }]; },
      renderHTML: function (args) {
        return ['div', mergeAttributes(args.HTMLAttributes, { 'data-video-node': args.node.attrs.url, class: 'se-video-node' }), args.node.attrs.title || args.node.attrs.url];
      },
      addNodeView: function () {
        return function (ctx) {
          var dom = document.createElement('div');
          dom.className = 'se-video-node';
          var info = document.createElement('div');
          info.className = 'se-video-node-info';
          var ops = document.createElement('div');
          ops.className = 'se-video-node-ops';
          var rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'se-atom-btn';
          rmBtn.textContent = '移除';
          ops.appendChild(rmBtn);
          dom.appendChild(info);
          dom.appendChild(ops);

          function paint(attrs) {
            var lbl = attrs.providerLabel || '外部视频';
            var title = attrs.title || attrs.url || '';
            info.innerHTML = '<span class="se-video-pill">🎬 ' + escapeHtml(lbl) + '</span>' +
              '<strong>' + escapeHtml(title) + '</strong>' +
              '<small>' + escapeHtml(attrs.url || '') + '</small>';
          }
          paint(ctx.node.attrs);

          rmBtn.addEventListener('click', function () {
            if (typeof ctx.getPos === 'function') {
              var pos = ctx.getPos();
              if (typeof pos === 'number') {
                ctx.editor.chain().focus().deleteRange({ from: pos, to: pos + ctx.node.nodeSize }).run();
              }
            }
          });
          return {
            dom: dom,
            stopEvent: function (ev) { return ev.target === rmBtn; },
            update: function (updated) {
              if (updated.type !== ctx.node.type) return false;
              ctx.node = updated;
              paint(updated.attrs);
              return true;
            },
          };
        };
      },
    });

    // 7. 原样保护盒 RawMarkdownBlock（合并单元格 HTML <table> 等复杂语法原样保存与源码编辑）
    var RawMarkdownBlockNode = Node.create({
      name: 'rawMarkdownBlock',
      group: 'block',
      atom: true,
      selectable: true,
      addAttributes: function () { return { rawText: { default: '' } }; },
      parseHTML: function () { return [{ tag: 'div[data-raw-md-block]' }]; },
      renderHTML: function (args) {
        return ['div', mergeAttributes(args.HTMLAttributes, { 'data-raw-md-block': '1', class: 'se-raw-block' }), args.node.attrs.rawText];
      },
      addNodeView: function () {
        return function (ctx) {
          var dom = document.createElement('div');
          dom.className = 'se-raw-block';
          var bar = document.createElement('div');
          bar.className = 'se-atom-bar';
          bar.innerHTML = '<span>🧩 复杂源码块（原样保留）</span>';
          var editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'se-atom-btn';
          editBtn.textContent = '编辑源码';
          bar.appendChild(editBtn);
          var preview = document.createElement('div');
          preview.className = 'se-raw-preview ks-content';
          var ta = document.createElement('textarea');
          ta.className = 'se-raw-textarea hidden';
          ta.rows = 5;
          dom.appendChild(bar);
          dom.appendChild(preview);
          dom.appendChild(ta);

          function paint(rawText) {
            ta.value = rawText || '';
            if (typeof global.renderMarkdownSafe === 'function') {
              global.renderMarkdownSafe(preview, rawText || '');
            } else {
              preview.textContent = rawText || '';
            }
          }
          paint(ctx.node.attrs.rawText);

          editBtn.addEventListener('click', function () {
            var opening = ta.classList.contains('hidden');
            ta.classList.toggle('hidden', !opening);
            editBtn.textContent = opening ? '收起源码' : '编辑源码';
            if (opening) ta.focus();
          });
          ta.addEventListener('input', function () {
            if (typeof ctx.getPos === 'function') {
              var pos = ctx.getPos();
              if (typeof pos === 'number') {
                ctx.editor.chain().command(function (c) {
                  c.tr.setNodeMarkup(pos, undefined, Object.assign({}, ctx.node.attrs, { rawText: ta.value, cleanHash: null }));
                  return true;
                }).run();
              }
            }
          });

          return {
            dom: dom,
            stopEvent: function (ev) { return ev.target === ta || ev.target === editBtn; },
            update: function (updated) {
              if (updated.type !== ctx.node.type) return false;
              ctx.node = updated;
              if (document.activeElement !== ta) paint(updated.attrs.rawText);
              else if (typeof global.renderMarkdownSafe === 'function') {
                global.renderMarkdownSafe(preview, updated.attrs.rawText || '');
              }
              return true;
            },
          };
        };
      },
    });

    return [
      RawAnchorExtension,
      MathInlineNode,
      MathBlockNode,
      FootnoteRefNode,
      FootnoteDefNode,
      CalloutNode,
      VideoEmbedNode,
      RawMarkdownBlockNode,
    ];
  }

  // ---------- 浏览器端 WebP 轻量压缩（≤1600px，质量 0.80；非静态图或不支持 canvas 时回退原文件） ----------
  function compressImageForUpload(file) {
    return new Promise(function (resolve) {
      if (!file || !file.type || file.type === 'image/gif' || typeof document === 'undefined' || typeof Image === 'undefined') {
        resolve(file);
        return;
      }
      if (file.size <= 120 * 1024 && file.type === 'image/webp') {
        resolve(file);
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth || img.width || 0;
        var h = img.naturalHeight || img.height || 0;
        if (!w || !h) { resolve(file); return; }
        var maxEdge = 1600;
        var scale = Math.min(1, maxEdge / Math.max(w, h));
        var tw = Math.max(1, Math.round(w * scale));
        var th = Math.max(1, Math.round(h * scale));
        try {
          var canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, tw, th);
          canvas.toBlob(function (blob) {
            if (!blob || blob.size >= file.size) { resolve(file); return; }
            var name = (file.name || 'image').replace(/\.[^.]+$/, '') + '.webp';
            try { resolve(new File([blob], name, { type: 'image/webp' })); }
            catch (e) { blob.name = name; resolve(blob); }
          }, 'image/webp', 0.80);
        } catch (e) {
          resolve(file);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        resolve(file);
      };
      img.src = url;
    });
  }

  // ---------- 斜杠指令定义（支持中文与拼音首字母过滤） ----------
  var SLASH_COMMANDS = [
    { id: 'h1', label: '一级标题', keys: 'h1 bt biaoti title', icon: 'H1' },
    { id: 'h2', label: '二级标题', keys: 'h2 bt biaoti', icon: 'H2' },
    { id: 'h3', label: '三级标题', keys: 'h3 bt biaoti', icon: 'H3' },
    { id: 'bullet', label: '无序列表', keys: 'ul lb liebiao list', icon: '•' },
    { id: 'ordered', label: '有序列表', keys: 'ol lb liebiao', icon: '1.' },
    { id: 'task', label: '待办清单', keys: 'todo task db daiban', icon: '☑' },
    { id: 'callout-tip', label: '核心逻辑提示块', keys: 'tip callout tishi luoji', icon: '💡' },
    { id: 'callout-warning', label: '风险提示块', keys: 'warn warning fengxian fx', icon: '⚠️' },
    { id: 'table', label: '插入表格', keys: 'table bg biaoge', icon: '⊞' },
    { id: 'image', label: '上传图片', keys: 'img image tp tupian', icon: '🖼️' },
    { id: 'video', label: '插入第三方视频流（B站等）', keys: 'video sp shipin bilibili bzhan', icon: '🎬' },
    { id: 'math', label: '数学公式块', keys: 'math gs gongshi latex', icon: '∑' },
    { id: 'code', label: '代码块', keys: 'code dm daima', icon: '</>' },
    { id: 'quote', label: '引用块', keys: 'quote yy yinyong', icon: '❝' },
    { id: 'hr', label: '分割线', keys: 'hr fgx fengexian', icon: '―' },
  ];

  // ---------- 编辑器工厂：createSiteMarkdownEditor(hostEl, options) ----------
  function createSiteMarkdownEditor(hostEl, options) {
    if (!hostEl) throw new Error('缺少编辑器挂载容器');
    var vendor = global.SiteEditorVendor;
    var rt = global.MdRoundtrip;
    if (!vendor || !vendor.Editor) throw new Error('同源编辑器包 SiteEditorVendor 未加载');
    if (!rt) throw new Error('往返保真引擎 MdRoundtrip 未加载');

    var opts = options || {};
    var preset = opts.preset === 'compact' ? 'compact' : 'full';
    var mode = opts.initialMode || 'wysiwyg'; // 'wysiwyg' | 'split' | 'source'
    var rawMarkdown = '';
    var loadedSeq = 0;
    var docChangeSeq = 0;
    var isComposing = false;
    var pendingSyncAfterCompose = false;
    var suppressChange = false;
    var destroyed = false;
    var splitPreviewTimer = null;

    hostEl.innerHTML = '';
    hostEl.classList.add('se-host', 'se-preset-' + preset);

    // 1. 顶部 5 组精简吸顶工具栏
    var toolbar = document.createElement('div');
    toolbar.className = 'se-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Markdown 编辑工具栏');
    toolbar.innerHTML =
      '<div class="se-tb-group">' +
        '<button type="button" class="se-tb-btn" data-se-cmd="undo" title="撤销 Ctrl+Z">↶</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="redo" title="重做 Ctrl+Y">↷</button>' +
      '</div>' +
      '<div class="se-tb-group">' +
        '<button type="button" class="se-tb-btn" data-se-cmd="h1" title="一级标题">H1</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="h2" title="二级标题">H2</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="h3" title="三级标题">H3</button>' +
      '</div>' +
      '<div class="se-tb-group">' +
        '<button type="button" class="se-tb-btn" data-se-cmd="bold" title="加粗 Ctrl+B"><b>B</b></button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="italic" title="斜体 Ctrl+I"><i>I</i></button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="strike" title="删除线"><s>S</s></button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="highlight" title="高亮 ==文字==">高亮</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="inlineCode" title="行内代码">`</button>' +
      '</div>' +
      '<div class="se-tb-group">' +
        '<button type="button" class="se-tb-btn" data-se-cmd="bullet" title="无序列表">• 列表</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="ordered" title="有序列表">1. 编号</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="task" title="待办清单">☑ 待办</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="quote" title="引用">❝</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="callout" title="投研提示块">💡 提示块</button>' +
      '</div>' +
      '<div class="se-tb-group">' +
        '<button type="button" class="se-tb-btn" data-se-cmd="link" title="插入链接">🔗</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="image" title="上传图片（自动 WebP 压缩）">🖼️ 图片</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="table" title="插入表格">⊞ 表格</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="video" title="插入 B站/腾讯/优酷/YouTube 视频流">🎬 视频</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="math" title="插入数学公式">∑</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="code" title="代码块">&lt;/&gt;</button>' +
        '<button type="button" class="se-tb-btn" data-se-cmd="help" title="快捷键与语法速查">?</button>' +
      '</div>';

    // 表格上下文操作条（仅光标落入表格时显示）
    var tableBar = document.createElement('div');
    tableBar.className = 'se-table-bar hidden';
    tableBar.innerHTML =
      '<span>表格操作：</span>' +
      '<button type="button" class="se-tb-btn" data-se-tbl="addRowBefore">+上方插行</button>' +
      '<button type="button" class="se-tb-btn" data-se-tbl="addRowAfter">+下方插行</button>' +
      '<button type="button" class="se-tb-btn" data-se-tbl="deleteRow">删行</button>' +
      '<button type="button" class="se-tb-btn" data-se-tbl="addColBefore">+左侧插列</button>' +
      '<button type="button" class="se-tb-btn" data-se-tbl="addColAfter">+右侧插列</button>' +
      '<button type="button" class="se-tb-btn" data-se-tbl="deleteCol">删列</button>' +
      '<button type="button" class="se-tb-btn is-danger" data-se-tbl="deleteTable">删表</button>';

    // 2. 编辑主体区（所见即所得 / 分屏 / 纯源码）
    var stage = document.createElement('div');
    stage.className = 'se-stage se-mode-' + mode;

    var wysiwygWrap = document.createElement('div');
    wysiwygWrap.className = 'se-wysiwyg-wrap';
    var wysiwygMount = document.createElement('div');
    wysiwygMount.className = 'se-wysiwyg-mount ks-content';
    wysiwygWrap.appendChild(wysiwygMount);

    var sourceWrap = document.createElement('div');
    sourceWrap.className = 'se-source-wrap hidden';
    var sourceTextarea = document.createElement('textarea');
    sourceTextarea.className = 'se-source-textarea';
    sourceTextarea.spellcheck = false;
    sourceTextarea.placeholder = '输入 Markdown 原文…';
    sourceWrap.appendChild(sourceTextarea);

    var splitPreviewWrap = document.createElement('div');
    splitPreviewWrap.className = 'se-split-preview ks-content hidden';

    stage.appendChild(wysiwygWrap);
    stage.appendChild(sourceWrap);
    stage.appendChild(splitPreviewWrap);

    // 隐藏图片文件选择器
    var fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
    fileInput.className = 'hidden';

    // 3. 划词浮动气泡栏（CSSOM transform 定位，严守 style-src-attr 'none'）
    var bubbleMenu = document.createElement('div');
    bubbleMenu.className = 'se-bubble hidden';
    bubbleMenu.innerHTML =
      '<button type="button" data-se-cmd="bold" title="加粗"><b>B</b></button>' +
      '<button type="button" data-se-cmd="italic" title="斜体"><i>I</i></button>' +
      '<button type="button" data-se-cmd="strike" title="删除线"><s>S</s></button>' +
      '<button type="button" data-se-cmd="highlight" title="高亮">高亮</button>' +
      '<button type="button" data-se-cmd="inlineCode" title="行内代码">`</button>' +
      '<button type="button" data-se-cmd="link" title="链接">🔗</button>';

    // 4. 斜杠指令菜单
    var slashMenu = document.createElement('div');
    slashMenu.className = 'se-slash-menu hidden';
    slashMenu.setAttribute('role', 'listbox');

    // 5. 内嵌辅助浮层（表格步进器 / 视频插入 / 快捷键速查）
    var modalBar = document.createElement('div');
    modalBar.className = 'se-inline-modal hidden';

    // 6. 移动端软键盘伴随快捷条
    var mobileBar = document.createElement('div');
    mobileBar.className = 'se-mobile-bar hidden';
    mobileBar.innerHTML =
      '<button type="button" data-se-cmd="h2">H2</button>' +
      '<button type="button" data-se-cmd="bold"><b>B</b></button>' +
      '<button type="button" data-se-cmd="bullet">列表</button>' +
      '<button type="button" data-se-cmd="image">图片</button>' +
      '<button type="button" data-se-cmd="video">视频</button>' +
      '<button type="button" data-se-cmd="table">表格</button>' +
      '<button type="button" data-se-cmd="undo">撤销</button>';

    hostEl.appendChild(toolbar);
    hostEl.appendChild(tableBar);
    hostEl.appendChild(modalBar);
    hostEl.appendChild(stage);
    hostEl.appendChild(bubbleMenu);
    hostEl.appendChild(slashMenu);
    hostEl.appendChild(mobileBar);
    hostEl.appendChild(fileInput);

    // 初始化 Tiptap Headless（injectCSS: false 严守全站严格 CSP）
    var customExts = buildCustomExtensions(vendor);
    var tiptap = new vendor.Editor({
      element: wysiwygMount,
      injectCSS: false,
      extensions: [
        vendor.StarterKit.configure({
          heading: { levels: [1, 2, 3, 4] },
          link: { openOnClick: false, autolink: true },
        }),
        vendor.TaskList,
        vendor.TaskItem.configure({ nested: true }),
        vendor.Table.configure({ resizable: false }),
        vendor.TableRow,
        vendor.TableHeader,
        vendor.TableCell,
        vendor.Image.configure({ allowBase64: true }),
        vendor.Highlight,
      ].concat(customExts),
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      editorProps: {
        attributes: {
          class: 'se-prosemirror',
          'data-placeholder': opts.placeholder || '开始写作… 输入 / 唤出指令菜单，支持直接粘贴图片与 B站视频链接',
        },
        handlePaste: function (view, event) {
          return handleEditorPaste(event);
        },
        handleDrop: function (view, event) {
          return handleEditorDrop(event);
        },
      },
      onUpdate: function () {
        if (suppressChange || destroyed) return;
        if (isComposing) {
          pendingSyncAfterCompose = true;
          return;
        }
        markDirtyAndNotify();
        updateSlashMenu();
      },
      onSelectionUpdate: function () {
        if (destroyed) return;
        updateContextualBars();
        updateSlashMenu();
      },
    });

    function markDirtyAndNotify() {
      docChangeSeq += 1;
      if (mode === 'wysiwyg') {
        rawMarkdown = rt.tiptapDocToMarkdown(tiptap.getJSON(), rawMarkdown, true);
      } else {
        rawMarkdown = sourceTextarea.value;
      }
      if (typeof opts.onChange === 'function') {
        opts.onChange({ seq: docChangeSeq, isDirty: docChangeSeq > loadedSeq, mode: mode });
      }
      if (typeof opts.onOutlineChange === 'function') {
        opts.onOutlineChange(extractHeadings());
      }
    }

    function extractHeadings() {
      var headings = [];
      if (mode === 'wysiwyg') {
        var nodes = wysiwygMount.querySelectorAll('h1, h2, h3, h4');
        Array.prototype.forEach.call(nodes, function (h, idx) {
          var text = (h.textContent || '').trim();
          if (!text) return;
          if (!h.id) h.id = 'se-h-' + (idx + 1);
          headings.push({ id: h.id, level: parseInt(h.tagName.slice(1), 10) || 2, text: text, el: h });
        });
      } else {
        var lines = String(rawMarkdown || '').split('\n');
        var inCode = false;
        lines.forEach(function (l, idx) {
          if (/^\s{0,3}(`{3,}|~{3,})/.test(l)) { inCode = !inCode; return; }
          if (inCode) return;
          var m = l.match(/^\s{0,3}(#{1,4})\s+(.+)$/);
          if (m) headings.push({ id: 'se-line-' + idx, level: m[1].length, text: m[2].trim(), line: idx });
        });
      }
      return headings;
    }

    // ---------- IME 组合期保护（AC-14） ----------
    function bindIme(targetEl) {
      if (!targetEl) return;
      targetEl.addEventListener('compositionstart', function () {
        isComposing = true;
      });
      targetEl.addEventListener('compositionend', function () {
        isComposing = false;
        if (pendingSyncAfterCompose) {
          pendingSyncAfterCompose = false;
          markDirtyAndNotify();
        }
      });
    }
    bindIme(tiptap.view && tiptap.view.dom);
    bindIme(sourceTextarea);

    // ---------- 源码模式输入与分屏预览 ----------
    function scheduleSplitPreview() {
      if (mode !== 'split') return;
      clearTimeout(splitPreviewTimer);
      splitPreviewTimer = setTimeout(function () {
        if (destroyed || mode !== 'split') return;
        if (typeof global.renderMarkdownSafe === 'function') {
          global.renderMarkdownSafe(splitPreviewWrap, sourceTextarea.value || '');
        }
      }, 120);
    }

    sourceTextarea.addEventListener('input', function () {
      if (suppressChange || destroyed) return;
      if (isComposing) {
        pendingSyncAfterCompose = true;
        return;
      }
      markDirtyAndNotify();
      scheduleSplitPreview();
    });

    // ---------- 粘贴图片 / 外链图 / 视频链接 / 官方 iframe 归一化 ----------
    async function uploadAndInsertImage(file) {
      if (!file) return;
      if (typeof opts.onUploadImage !== 'function') return;
      try {
        var compressed = await compressImageForUpload(file);
        var res = await opts.onUploadImage(compressed);
        if (res && res.url) {
          var alt = (file.name || '图片').replace(/\.[^.]+$/, '');
          if (mode === 'wysiwyg') {
            tiptap.chain().focus().setImage({ src: res.url, alt: alt }).run();
          } else {
            insertTextInTextarea('\n![' + alt + '](' + res.url + ')\n');
          }
        }
      } catch (e) {
        if (typeof opts.onNotify === 'function') opts.onNotify((e && e.message) || '图片上传失败');
      }
    }

    function insertVideoNodeOrSyntax(url, title) {
      var parsed = global.MdMedia && global.MdMedia.parseVideoUrl ? global.MdMedia.parseVideoUrl(url) : null;
      if (!parsed) {
        if (typeof opts.onNotify === 'function') opts.onNotify('不支持该视频链接，请使用 B站/腾讯/优酷/YouTube 或公开 https 链接');
        return false;
      }
      if (mode === 'wysiwyg') {
        tiptap.chain().focus().insertContent([
          {
            type: 'videoEmbed',
            attrs: {
              url: parsed.canonicalUrl,
              title: title || '',
              provider: parsed.provider,
              providerLabel: parsed.providerLabel,
            },
          },
          { type: 'paragraph' },
        ]).run();
      } else {
        var line = global.MdMedia.formatVideoDirective(parsed.canonicalUrl, title || '');
        insertTextInTextarea('\n\n' + line + '\n\n');
      }
      return true;
    }

    function handleEditorPaste(event) {
      var cd = event && event.clipboardData;
      if (!cd) return false;

      // 1. 剪贴板图片文件
      if (cd.files && cd.files.length) {
        var imgs = Array.prototype.filter.call(cd.files, function (f) { return f.type && f.type.indexOf('image/') === 0; });
        if (imgs.length) {
          event.preventDefault();
          imgs.forEach(uploadAndInsertImage);
          return true;
        }
      }

      var plain = (cd.getData('text/plain') || '').trim();
      var html = (cd.getData('text/html') || '').trim();

      // 2. 粘贴官方 <iframe> 嵌入代码 -> 自动转为 @[video]
      if (plain && global.MdMedia && typeof global.MdMedia.extractFromIframeHtml === 'function') {
        var fromIframe = global.MdMedia.extractFromIframeHtml(plain);
        if (fromIframe) {
          event.preventDefault();
          insertVideoNodeOrSyntax(fromIframe.canonicalUrl, '');
          return true;
        }
      }

      // 3. 粘贴含 b23.tv 短链的手机分享口令
      if (plain && global.MdMedia && typeof global.MdMedia.extractShortVideoUrl === 'function') {
        var shortUrl = global.MdMedia.extractShortVideoUrl(plain);
        if (shortUrl && typeof opts.onResolveShortVideoUrl === 'function') {
          event.preventDefault();
          opts.onResolveShortVideoUrl(shortUrl).then(function (resolved) {
            if (resolved && resolved.canonicalUrl) {
              var guessTitle = plain.replace(shortUrl, '').replace(/【|】/g, ' ').trim().slice(0, 60);
              insertVideoNodeOrSyntax(resolved.canonicalUrl, guessTitle);
            } else if (typeof opts.onNotify === 'function') {
              opts.onNotify('短链解析失败，请直接粘贴网页版视频链接');
            }
          }).catch(function () {
            if (typeof opts.onNotify === 'function') opts.onNotify('短链解析失败，请直接粘贴网页版视频链接');
          });
          return true;
        }
      }

      // 4. 粘贴独立视频网页链接（B站/腾讯/优酷/YouTube）
      if (plain && !/\s/.test(plain) && global.MdMedia && typeof global.MdMedia.parseVideoUrl === 'function') {
        var parsedVid = global.MdMedia.parseVideoUrl(plain, { embedOnly: true });
        if (parsedVid) {
          event.preventDefault();
          insertVideoNodeOrSyntax(parsedVid.canonicalUrl, '');
          return true;
        }
      }

      // 5. 从语雀/微信/飞书粘贴富文本含防盗链外链图 -> 后台异步转存并原地替换
      if (html && typeof opts.onUploadRemoteImage === 'function' && /<img\b[^>]+src=["']https?:\/\//i.test(html)) {
        setTimeout(function () {
          rehostExternalImagesInEditor();
        }, 150);
      }

      return false;
    }

    function rehostExternalImagesInEditor() {
      if (destroyed || mode !== 'wysiwyg' || typeof opts.onUploadRemoteImage !== 'function') return;
      var targets = [];
      tiptap.state.doc.descendants(function (node, pos) {
        if (node.type.name === 'image' && node.attrs && typeof node.attrs.src === 'string' && /^https?:\/\//i.test(node.attrs.src)) {
          targets.push({ src: node.attrs.src });
        }
      });
      var seen = Object.create(null);
      targets.forEach(function (t) {
        if (seen[t.src]) return;
        seen[t.src] = true;
        opts.onUploadRemoteImage(t.src).then(function (uploaded) {
          if (!uploaded || !uploaded.url || destroyed) return;
          var tr = tiptap.state.tr;
          var changed = false;
          tiptap.state.doc.descendants(function (node, pos) {
            if (node.type.name === 'image' && node.attrs && node.attrs.src === t.src) {
              tr.setNodeMarkup(pos, undefined, Object.assign({}, node.attrs, { src: uploaded.url }));
              changed = true;
            }
          });
          if (changed) tiptap.view.dispatch(tr);
        }).catch(function () {});
      });
    }

    function handleEditorDrop(event) {
      var dt = event && event.dataTransfer;
      if (!dt || !dt.files || !dt.files.length) return false;
      var imgs = Array.prototype.filter.call(dt.files, function (f) { return f.type && f.type.indexOf('image/') === 0; });
      if (!imgs.length) return false;
      event.preventDefault();
      imgs.forEach(uploadAndInsertImage);
      return true;
    }

    // ---------- 划词气泡栏与表格操作条 ----------
    function updateContextualBars() {
      if (mode !== 'wysiwyg') {
        bubbleMenu.classList.add('hidden');
        tableBar.classList.add('hidden');
        return;
      }
      var inTable = tiptap.isActive('table');
      tableBar.classList.toggle('hidden', !inTable);

      var sel = tiptap.state.selection;
      if (sel.empty || !tiptap.isFocused) {
        bubbleMenu.classList.add('hidden');
        return;
      }
      try {
        var coords = tiptap.view.coordsAtPos(sel.from);
        var hostRect = hostEl.getBoundingClientRect();
        var x = Math.max(8, Math.min(hostRect.width - 240, coords.left - hostRect.left));
        var y = Math.max(4, coords.top - hostRect.top - 42);
        bubbleMenu.classList.remove('hidden');
        bubbleMenu.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
      } catch (e) {
        bubbleMenu.classList.add('hidden');
      }
    }

    // ---------- 斜杠指令菜单 ----------
    var slashState = { open: false, query: '', from: 0, activeIndex: 0, items: [] };

    function closeSlashMenu() {
      slashState.open = false;
      slashMenu.classList.add('hidden');
    }

    function updateSlashMenu() {
      if (mode !== 'wysiwyg' || isComposing) { closeSlashMenu(); return; }
      var sel = tiptap.state.selection;
      if (!sel.empty) { closeSlashMenu(); return; }
      var $from = sel.$from;
      var parentText = $from.parent.textBetween(0, $from.parentOffset, '\uFFFC', '\uFFFC');
      var m = parentText.match(/(?:^|\s)\/([A-Za-z0-9\u4e00-\u9fff-]{0,16})$/);
      if (!m) { closeSlashMenu(); return; }
      var q = (m[1] || '').toLowerCase();
      var matched = SLASH_COMMANDS.filter(function (c) {
        return !q || c.label.toLowerCase().indexOf(q) >= 0 || c.keys.indexOf(q) >= 0;
      });
      if (!matched.length) { closeSlashMenu(); return; }
      slashState.open = true;
      slashState.query = q;
      slashState.from = sel.from - m[1].length - 1;
      slashState.items = matched;
      slashState.activeIndex = Math.min(slashState.activeIndex, matched.length - 1);
      renderSlashMenu();
    }

    function renderSlashMenu() {
      slashMenu.innerHTML = slashState.items.map(function (it, idx) {
        return '<button type="button" class="se-slash-item' + (idx === slashState.activeIndex ? ' is-active' : '') + '" data-slash-idx="' + idx + '">' +
          '<span class="se-slash-icon">' + it.icon + '</span><span>' + escapeHtml(it.label) + '</span></button>';
      }).join('');
      slashMenu.classList.remove('hidden');
      try {
        var coords = tiptap.view.coordsAtPos(tiptap.state.selection.from);
        var hostRect = hostEl.getBoundingClientRect();
        var x = Math.max(8, Math.min(hostRect.width - 240, coords.left - hostRect.left));
        var y = Math.max(40, coords.bottom - hostRect.top + 6);
        slashMenu.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
      } catch (e) {}
    }

    function runSlashItem(idx) {
      var item = slashState.items[idx];
      if (!item) return;
      var from = slashState.from;
      var to = tiptap.state.selection.from;
      closeSlashMenu();
      tiptap.chain().focus().deleteRange({ from: from, to: to }).run();
      execCommand(item.id);
    }

    slashMenu.addEventListener('mousedown', function (e) {
      var btn = e.target.closest('[data-slash-idx]');
      if (!btn) return;
      e.preventDefault();
      runSlashItem(parseInt(btn.getAttribute('data-slash-idx'), 10));
    });

    if (tiptap.view && tiptap.view.dom) {
      tiptap.view.dom.addEventListener('keydown', function (e) {
        if (!slashState.open) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          slashState.activeIndex = (slashState.activeIndex + 1) % slashState.items.length;
          renderSlashMenu();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          slashState.activeIndex = (slashState.activeIndex - 1 + slashState.items.length) % slashState.items.length;
          renderSlashMenu();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          runSlashItem(slashState.activeIndex);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeSlashMenu();
        }
      });
    }

    // ---------- 内嵌辅助弹窗（表格行列步进器 / 视频插入 / 快捷键帮助） ----------
    function closeModal() {
      modalBar.classList.add('hidden');
      modalBar.innerHTML = '';
    }

    function openTableModal() {
      modalBar.classList.remove('hidden');
      modalBar.innerHTML =
        '<div class="se-modal-row">' +
          '<strong>插入表格</strong>' +
          '<button type="button" class="se-chip-btn" data-tbl-preset="3x3">3×3</button>' +
          '<button type="button" class="se-chip-btn" data-tbl-preset="4x4">4×4</button>' +
          '<label>行 <input type="number" id="se-tbl-rows" min="2" max="20" value="3"></label>' +
          '<label>列 <input type="number" id="se-tbl-cols" min="2" max="12" value="3"></label>' +
          '<button type="button" class="ks-btn ks-btn-primary" data-tbl-confirm="1">插入</button>' +
          '<button type="button" class="ks-btn" data-modal-close="1">取消</button>' +
        '</div>';
    }

    function openVideoModal() {
      modalBar.classList.remove('hidden');
      modalBar.innerHTML =
        '<div class="se-modal-row">' +
          '<strong>🎬 插入第三方视频流（B站/腾讯/优酷/YouTube 或公开播客外链）</strong>' +
          '<input type="url" id="se-vid-url" class="se-modal-input" placeholder="粘贴视频链接、b23.tv 短链或官方 iframe 嵌入代码">' +
          '<input type="text" id="se-vid-title" class="se-modal-input se-modal-input-sm" placeholder="可选标题（如：业绩会解读）">' +
          '<button type="button" class="ks-btn ks-btn-primary" data-vid-confirm="1">插入视频</button>' +
          '<button type="button" class="ks-btn" data-modal-close="1">取消</button>' +
        '</div>';
      var inp = modalBar.querySelector('#se-vid-url');
      if (inp) inp.focus();
    }

    function openHelpModal() {
      modalBar.classList.remove('hidden');
      modalBar.innerHTML =
        '<div class="se-modal-help">' +
          '<div><strong>快捷键与语法速查</strong> · <code>Ctrl+S</code> 原地保存草稿 · <code>/</code> 唤出斜杠菜单 · <code>**加粗**</code> · <code>==高亮==</code> · <code>$公式$</code> · <code>[^1]</code> 脚注 · <code>@[video](链接)</code> 视频流</div>' +
          '<button type="button" class="ks-btn" data-modal-close="1">关闭</button>' +
        '</div>';
    }

    modalBar.addEventListener('click', function (e) {
      if (e.target.closest('[data-modal-close]')) { closeModal(); return; }
      var presetBtn = e.target.closest('[data-tbl-preset]');
      if (presetBtn) {
        var parts = presetBtn.getAttribute('data-tbl-preset').split('x');
        insertTableBySize(parseInt(parts[0], 10), parseInt(parts[1], 10));
        closeModal();
        return;
      }
      if (e.target.closest('[data-tbl-confirm]')) {
        var r = parseInt((modalBar.querySelector('#se-tbl-rows') || {}).value, 10) || 3;
        var c = parseInt((modalBar.querySelector('#se-tbl-cols') || {}).value, 10) || 3;
        insertTableBySize(Math.min(Math.max(r, 2), 20), Math.min(Math.max(c, 2), 12));
        closeModal();
        return;
      }
      if (e.target.closest('[data-vid-confirm]')) {
        var raw = ((modalBar.querySelector('#se-vid-url') || {}).value || '').trim();
        var title = ((modalBar.querySelector('#se-vid-title') || {}).value || '').trim();
        if (!raw) return;
        if (global.MdMedia && global.MdMedia.extractFromIframeHtml) {
          var fromIf = global.MdMedia.extractFromIframeHtml(raw);
          if (fromIf) {
            insertVideoNodeOrSyntax(fromIf.canonicalUrl, title);
            closeModal();
            return;
          }
        }
        if (global.MdMedia && global.MdMedia.extractShortVideoUrl) {
          var shortU = global.MdMedia.extractShortVideoUrl(raw);
          if (shortU && typeof opts.onResolveShortVideoUrl === 'function') {
            opts.onResolveShortVideoUrl(shortU).then(function (resolved) {
              if (resolved && resolved.canonicalUrl) {
                insertVideoNodeOrSyntax(resolved.canonicalUrl, title);
                closeModal();
              } else if (typeof opts.onNotify === 'function') {
                opts.onNotify('短链解析失败，请改贴网页链接');
              }
            }).catch(function () {
              if (typeof opts.onNotify === 'function') opts.onNotify('短链解析失败，请改贴网页链接');
            });
            return;
          }
        }
        if (insertVideoNodeOrSyntax(raw, title)) closeModal();
      }
    });

    function insertTableBySize(rows, cols) {
      if (mode === 'wysiwyg') {
        tiptap.chain().focus().insertTable({ rows: rows, cols: cols, withHeaderRow: true }).run();
      } else {
        var header = '| ' + Array.from({ length: cols }, function (_, i) { return '列' + (i + 1); }).join(' | ') + ' |';
        var sep = '| ' + Array.from({ length: cols }, function () { return '---'; }).join(' | ') + ' |';
        var body = Array.from({ length: Math.max(1, rows - 1) }, function () {
          return '| ' + Array.from({ length: cols }, function () { return ' '; }).join(' | ') + ' |';
        }).join('\n');
        // BUG-17 修复：源码插入表格自动保证前后空行
        insertTextInTextarea('\n\n' + header + '\n' + sep + '\n' + body + '\n\n');
      }
    }

    function insertTextInTextarea(text) {
      var start = sourceTextarea.selectionStart || 0;
      var end = sourceTextarea.selectionEnd || 0;
      var val = sourceTextarea.value || '';
      sourceTextarea.value = val.slice(0, start) + text + val.slice(end);
      sourceTextarea.selectionStart = sourceTextarea.selectionEnd = start + text.length;
      sourceTextarea.focus();
      markDirtyAndNotify();
      scheduleSplitPreview();
    }

    // ---------- 统一工具栏命令分发 ----------
    function execCommand(cmd) {
      if (cmd === 'image') { fileInput.value = ''; fileInput.click(); return; }
      if (cmd === 'table') { openTableModal(); return; }
      if (cmd === 'video') { openVideoModal(); return; }
      if (cmd === 'help') { openHelpModal(); return; }

      if (mode !== 'wysiwyg') {
        var snippets = {
          h1: '\n# ', h2: '\n## ', h3: '\n### ',
          bold: '**加粗文字**', italic: '*斜体文字*', strike: '~~删除线~~',
          highlight: '==高亮重点==', inlineCode: '`代码`',
          bullet: '\n- 列表项', ordered: '\n1. 列表项', task: '\n- [ ] 待办事项',
          quote: '\n> 引用内容', callout: '\n> [!TIP]\n> 核心观点\n',
          'callout-tip': '\n> [!TIP]\n> 核心逻辑\n', 'callout-warning': '\n> [!WARNING]\n> 风险提示\n',
          math: '\n$$\nPE = \\frac{P}{EPS}\n$$\n', code: '\n```\n代码内容\n```\n',
          hr: '\n---\n', link: '[链接文字](https://)',
        };
        if (snippets[cmd]) insertTextInTextarea(snippets[cmd]);
        return;
      }

      var ch = tiptap.chain().focus();
      switch (cmd) {
        case 'undo': ch.undo().run(); break;
        case 'redo': ch.redo().run(); break;
        case 'h1': ch.toggleHeading({ level: 1 }).run(); break;
        case 'h2': ch.toggleHeading({ level: 2 }).run(); break;
        case 'h3': ch.toggleHeading({ level: 3 }).run(); break;
        case 'bold': ch.toggleBold().run(); break;
        case 'italic': ch.toggleItalic().run(); break;
        case 'strike': ch.toggleStrike().run(); break;
        case 'highlight': ch.toggleHighlight().run(); break;
        case 'inlineCode': ch.toggleCode().run(); break;
        case 'bullet': ch.toggleBulletList().run(); break;
        case 'ordered': ch.toggleOrderedList().run(); break;
        case 'task': ch.toggleTaskList().run(); break;
        case 'quote': ch.toggleBlockquote().run(); break;
        case 'code': ch.toggleCodeBlock().run(); break;
        case 'hr': ch.setHorizontalRule().run(); break;
        case 'callout':
        case 'callout-tip':
          ch.insertContent({ type: 'callout', attrs: { calloutType: 'tip' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '核心逻辑：' }] }] }).run();
          break;
        case 'callout-warning':
          ch.insertContent({ type: 'callout', attrs: { calloutType: 'warning' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '风险提示：' }] }] }).run();
          break;
        case 'math':
          ch.insertContent([{ type: 'mathBlock', attrs: { latex: 'PE = \\frac{P}{EPS}' } }, { type: 'paragraph' }]).run();
          break;
        case 'link': {
          var href = global.prompt ? global.prompt('输入超链接地址（https://...）', 'https://') : '';
          if (href && /^https?:\/\//i.test(href.trim())) {
            ch.extendMarkRange('link').setLink({ href: href.trim(), target: '_blank', rel: 'noopener noreferrer' }).run();
          }
          break;
        }
      }
    }

    function bindToolbarClicks(container) {
      container.addEventListener('mousedown', function (e) {
        var btn = e.target.closest('[data-se-cmd]');
        if (!btn) return;
        e.preventDefault();
        execCommand(btn.getAttribute('data-se-cmd'));
      });
    }
    bindToolbarClicks(toolbar);
    bindToolbarClicks(bubbleMenu);
    bindToolbarClicks(mobileBar);

    tableBar.addEventListener('mousedown', function (e) {
      var btn = e.target.closest('[data-se-tbl]');
      if (!btn) return;
      e.preventDefault();
      var act = btn.getAttribute('data-se-tbl');
      var ch = tiptap.chain().focus();
      if (act === 'addRowBefore') ch.addRowBefore().run();
      else if (act === 'addRowAfter') ch.addRowAfter().run();
      else if (act === 'deleteRow') ch.deleteRow().run();
      else if (act === 'addColBefore') ch.addColumnBefore().run();
      else if (act === 'addColAfter') ch.addColumnAfter().run();
      else if (act === 'deleteCol') ch.deleteColumn().run();
      else if (act === 'deleteTable') ch.deleteTable().run();
    });

    fileInput.addEventListener('change', function () {
      if (fileInput.files && fileInput.files[0]) {
        uploadAndInsertImage(fileInput.files[0]);
      }
    });

    // ---------- 移动端软键盘伴随条（window.visualViewport） ----------
    function syncMobileViewportBar() {
      if (destroyed || !global.visualViewport) return;
      var isNarrow = global.innerWidth <= 760;
      var keyboardHeight = global.innerHeight - global.visualViewport.height;
      var show = isNarrow && keyboardHeight > 120;
      mobileBar.classList.toggle('hidden', !show);
      if (show) {
        var bottomOffset = Math.max(0, global.innerHeight - (global.visualViewport.offsetTop + global.visualViewport.height));
        mobileBar.style.transform = 'translate3d(0,' + (-Math.round(bottomOffset)) + 'px,0)';
      } else {
        mobileBar.style.transform = '';
      }
    }
    if (global.visualViewport && typeof global.visualViewport.addEventListener === 'function') {
      global.visualViewport.addEventListener('resize', syncMobileViewportBar);
      global.visualViewport.addEventListener('scroll', syncMobileViewportBar);
    }

    // ---------- 对外标准 API（遵守往返保真合同与光标插入合同） ----------
    function getValue() {
      if (docChangeSeq === loadedSeq) {
        // 无编辑时 100% 字节级返回原始 Markdown
        return rawMarkdown;
      }
      if (mode === 'wysiwyg') {
        return rt.tiptapDocToMarkdown(tiptap.getJSON(), rawMarkdown, true);
      }
      return sourceTextarea.value;
    }

    function setValue(md, setOpts) {
      var text = String(md == null ? '' : md);
      var keepDirty = !!(setOpts && setOpts.markDirty);
      suppressChange = true;
      try {
        rawMarkdown = text;
        sourceTextarea.value = text;
        var doc = rt.markdownToTiptapDoc(text);
        tiptap.commands.setContent(doc, { emitUpdate: false });
        if (keepDirty) {
          docChangeSeq += 1;
        } else {
          loadedSeq = docChangeSeq;
        }
        if (mode === 'split') scheduleSplitPreview();
      } finally {
        suppressChange = false;
      }
      if (typeof opts.onOutlineChange === 'function') {
        opts.onOutlineChange(extractHeadings());
      }
    }

    function setMode(nextMode) {
      if (isComposing) return mode;
      if (nextMode !== 'wysiwyg' && nextMode !== 'split' && nextMode !== 'source') return mode;
      if (nextMode === mode) return mode;

      // 切换前先按保真规则提取当前唯一权威原文
      var currentMd = getValue();
      rawMarkdown = currentMd;

      mode = nextMode;
      stage.className = 'se-stage se-mode-' + mode;
      wysiwygWrap.classList.toggle('hidden', mode !== 'wysiwyg');
      sourceWrap.classList.toggle('hidden', mode === 'wysiwyg');
      splitPreviewWrap.classList.toggle('hidden', mode !== 'split');
      bubbleMenu.classList.add('hidden');
      closeSlashMenu();
      tableBar.classList.add('hidden');

      suppressChange = true;
      try {
        if (mode === 'wysiwyg') {
          var doc = rt.markdownToTiptapDoc(currentMd);
          tiptap.commands.setContent(doc, { emitUpdate: false });
        } else {
          sourceTextarea.value = currentMd;
          if (mode === 'split' && typeof global.renderMarkdownSafe === 'function') {
            global.renderMarkdownSafe(splitPreviewWrap, currentMd);
          }
        }
      } finally {
        suppressChange = false;
      }
      if (typeof opts.onModeChange === 'function') opts.onModeChange(mode);
      if (typeof opts.onOutlineChange === 'function') opts.onOutlineChange(extractHeadings());
      return mode;
    }

    // 光标处事务级插入 Markdown（保留 Undo 撤销栈，修复 BUG-14）
    function insertMarkdownAtCursor(mdSnippet) {
      var snippet = String(mdSnippet || '');
      if (!snippet) return;
      if (mode === 'wysiwyg') {
        var parsed = rt.markdownToTiptapDoc(snippet);
        var nodes = (parsed && Array.isArray(parsed.content)) ? parsed.content : [];
        if (nodes.length) {
          tiptap.chain().focus().insertContent(nodes).run();
        }
      } else {
        insertTextInTextarea('\n' + snippet + '\n');
      }
    }

    function markSavedAt(seq) {
      if (typeof seq === 'number' && seq >= loadedSeq) {
        loadedSeq = seq;
      } else {
        loadedSeq = docChangeSeq;
      }
    }

    function destroy() {
      destroyed = true;
      clearTimeout(splitPreviewTimer);
      if (global.visualViewport && typeof global.visualViewport.removeEventListener === 'function') {
        global.visualViewport.removeEventListener('resize', syncMobileViewportBar);
        global.visualViewport.removeEventListener('scroll', syncMobileViewportBar);
      }
      try { tiptap.destroy(); } catch (e) {}
      hostEl.innerHTML = '';
    }

    return {
      getValue: getValue,
      setValue: setValue,
      setMode: setMode,
      getMode: function () { return mode; },
      insertMarkdownAtCursor: insertMarkdownAtCursor,
      getChangeSeq: function () { return docChangeSeq; },
      isDirty: function () { return docChangeSeq > loadedSeq; },
      isComposing: function () { return isComposing; },
      markSavedAt: markSavedAt,
      extractHeadings: extractHeadings,
      focus: function () {
        if (mode === 'wysiwyg') tiptap.commands.focus();
        else sourceTextarea.focus();
      },
      destroy: destroy,
      _tiptap: tiptap,
    };
  }

  global.SiteMarkdownEditor = {
    create: createSiteMarkdownEditor,
    compressImageForUpload: compressImageForUpload,
    SLASH_COMMANDS: SLASH_COMMANDS,
  };
})(typeof window !== 'undefined' ? window : globalThis);

// ========== 在线课程 Markdown 编辑器与阅读净化薄适配层（role: shared_render，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §2、§4.1。
// 硬解耦边界：零侵入 public/js/knowledge.js 与 public/vendor/cunzaimarkdown/ 生成物；
// 优先挂载本站现役同源编辑器 window.SiteMarkdownEditor（compact 预设）与阅读器 window.renderMarkdownSafe，
// 并对渲染输出的图片统一补齐 loading="lazy" decoding="async" 与点击灯箱放大。
(function (global) {
  'use strict';

  function openImageLightbox(src, alt) {
    if (!src || typeof document === 'undefined') return;
    var existing = document.getElementById('crs-img-lightbox');
    if (existing) existing.remove();
    var overlay = document.createElement('div');
    overlay.id = 'crs-img-lightbox';
    overlay.className = 'crs-lightbox-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', '放大查看图片');
    var img = document.createElement('img');
    img.className = 'crs-lightbox-img';
    img.src = src;
    img.alt = alt || '作业图片';
    overlay.appendChild(img);
    function close() { overlay.remove(); }
    overlay.addEventListener('click', close);
    document.body.appendChild(overlay);
  }

  function enhanceImages(container) {
    if (!container || !container.querySelectorAll) return;
    var imgs = container.querySelectorAll('img');
    imgs.forEach(function (img) {
      if (!img.getAttribute('loading')) img.setAttribute('loading', 'lazy');
      if (!img.getAttribute('decoding')) img.setAttribute('decoding', 'async');
    });
    if (!container.__crsLightboxBound) {
      container.__crsLightboxBound = true;
      container.addEventListener('click', function (e) {
        var target = e.target;
        if (target && target.tagName === 'IMG' && target.src) {
          openImageLightbox(target.src, target.alt);
        }
      });
    }
  }

  function renderMarkdown(container, markdown) {
    if (!container) return;
    var md = String(markdown || '');
    if (typeof global.renderMarkdownSafe === 'function') {
      global.renderMarkdownSafe(container, md, {
        onUpdate: function () { enhanceImages(container); },
      });
      enhanceImages(container);
      return;
    }
    // 兜底纯文本安全渲染（如测试环境未加载完整 reader bundle）
    container.textContent = md;
  }

  var editorLoadPromise = null;

  function resolveSameOriginEditorScriptSrc() {
    if (typeof document === 'undefined' || !document.querySelector) return '';
    var readerScript = document.querySelector('script[src*="vendor/cunzaimarkdown/reader.iife.min.js"]');
    if (!readerScript) return '';
    var src = readerScript.getAttribute('src') || '';
    if (!src) return '';
    return src.replace('reader.iife.min.js', 'editor.iife.min.js');
  }

  async function ensureEditorBundle() {
    if (global.SiteMarkdownEditor && global.SiteEditorVendor) return true;
    if (global.LazySections && typeof global.LazySections.ensureSection === 'function') {
      try {
        await global.LazySections.ensureSection('knowledge-editor');
      } catch (_) {}
      return !!(global.SiteMarkdownEditor && global.SiteEditorVendor);
    }
    var scriptSrc = resolveSameOriginEditorScriptSrc();
    if (!scriptSrc || typeof document === 'undefined' || !document.head) return false;
    if (!editorLoadPromise) {
      editorLoadPromise = new Promise(function (resolve) {
        var settled = false;
        function finish() {
          if (settled) return;
          settled = true;
          resolve(!!(global.SiteMarkdownEditor && global.SiteEditorVendor));
        }
        var timer = setTimeout(finish, 10000);
        var existing = document.querySelector('script[src*="vendor/cunzaimarkdown/editor.iife.min.js"]');
        if (existing) {
          if (global.SiteMarkdownEditor && global.SiteEditorVendor) {
            clearTimeout(timer);
            finish();
            return;
          }
          existing.addEventListener('load', function () { clearTimeout(timer); finish(); }, { once: true });
          existing.addEventListener('error', function () { clearTimeout(timer); finish(); }, { once: true });
          return;
        }
        var el = document.createElement('script');
        el.src = scriptSrc;
        el.async = true;
        el.addEventListener('load', function () { clearTimeout(timer); finish(); }, { once: true });
        el.addEventListener('error', function () { clearTimeout(timer); finish(); }, { once: true });
        document.head.appendChild(el);
      });
    }
    try {
      return await editorLoadPromise;
    } catch (_) {
      return false;
    }
  }

  function mountFallbackTextarea(hostEl, opts) {
    hostEl.innerHTML = '';
    var ta = document.createElement('textarea');
    ta.className = 'crs-fallback-textarea';
    ta.placeholder = opts.placeholder || '请输入 Markdown 内容…';
    ta.value = String(opts.initialMarkdown || '');
    ta.readOnly = !!opts.readOnly;
    if (typeof opts.onChange === 'function') {
      ta.addEventListener('input', function () { opts.onChange(ta.value); });
    }
    hostEl.appendChild(ta);

    // 附带本地图片上传按钮，确保无富文本包时也能顺畅插图
    if (!opts.readOnly && typeof opts.onUploadImage === 'function') {
      var bar = document.createElement('div');
      bar.className = 'crs-actions-row';
      var input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/png,image/jpeg,image/webp';
      input.hidden = true;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crs-pill-btn';
      btn.textContent = '插入图片（自动压缩 WebP）';
      btn.addEventListener('click', function () { input.click(); });
      input.addEventListener('change', async function () {
        var f = input.files && input.files[0];
        input.value = '';
        if (!f) return;
        btn.disabled = true;
        try {
          var uploaded = await opts.onUploadImage(f);
          if (uploaded && uploaded.url) {
            var snippet = '\n![图片](' + uploaded.url + ')\n';
            ta.value = ta.value + snippet;
            if (typeof opts.onChange === 'function') opts.onChange(ta.value);
          }
        } catch (err) {
          if (typeof global.showToast === 'function') global.showToast(err.message || '图片上传失败');
        } finally {
          btn.disabled = false;
        }
      });
      bar.appendChild(btn);
      bar.appendChild(input);
      hostEl.appendChild(bar);
    }

    return {
      getValue: function () { return ta.value; },
      setValue: function (v) { ta.value = String(v == null ? '' : v); },
      destroy: function () { hostEl.innerHTML = ''; },
    };
  }

  // 前端 Canvas 预压：长边 <= 1600px、WebP 质量 0.78（位于 shared_render 层，失败则回退原图由后端 sharp 转码）
  async function precompressImageFile(file) {
    if (!file || typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
      return file;
    }
    try {
      var bitmap = await createImageBitmap(file);
      var w = bitmap.width;
      var h = bitmap.height;
      var maxEdge = 1600;
      if (w > maxEdge || h > maxEdge) {
        var scale = maxEdge / Math.max(w, h);
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
      }
      var canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      var ctx = canvas.getContext('2d');
      if (!ctx) return file;
      ctx.drawImage(bitmap, 0, 0, w, h);
      if (typeof bitmap.close === 'function') bitmap.close();
      var blob = await new Promise(function (resolve) {
        canvas.toBlob(resolve, 'image/webp', 0.78);
      });
      if (blob && blob.size > 0 && blob.size <= 2.4 * 1024 * 1024) {
        return new File([blob], (file.name || 'image').replace(/\.[^.]+$/, '') + '.webp', { type: 'image/webp' });
      }
      return file;
    } catch (_) {
      return file;
    }
  }

  async function mount(hostEl, options) {
    var opts = options || {};
    if (!hostEl) throw new Error('缺少课程编辑器挂载容器');

    var uploadFn = typeof opts.onUploadImage === 'function'
      ? opts.onUploadImage
      : (global.CoursesApi && typeof global.CoursesApi.uploadAttachment === 'function'
          ? async function (file) {
              var ready = await precompressImageFile(file);
              return global.CoursesApi.uploadAttachment(ready);
            }
          : null);

    var hasEditor = await ensureEditorBundle();
    if (!hasEditor || opts.forceFallback) {
      return mountFallbackTextarea(hostEl, Object.assign({}, opts, { onUploadImage: uploadFn }));
    }

    hostEl.innerHTML = '';
    try {
      var editor = global.SiteMarkdownEditor.create(hostEl, {
        preset: 'compact',
        initialMode: 'wysiwyg',
        initialValue: String(opts.initialMarkdown || ''),
        placeholder: opts.placeholder || '请输入内容，支持粘贴截图与 Markdown 排版…',
        readOnly: !!opts.readOnly,
        uiAdapter: {
          openModal: typeof global.projectModal === 'function' ? global.projectModal : undefined,
          prompt: typeof global.projectPrompt === 'function' ? global.projectPrompt : undefined,
          notify: function (msg) { if (msg && typeof global.showToast === 'function') global.showToast(msg); },
        },
        onChange: function () {
          if (typeof opts.onChange === 'function') {
            opts.onChange(editor.getValue());
          }
        },
        onUploadImage: uploadFn ? async function (file) {
          var uploaded = await uploadFn(file);
          return uploaded && uploaded.url ? { url: uploaded.url, alt: file.name || 'image' } : null;
        } : undefined,
        onNotify: function (msg) { if (msg && typeof global.showToast === 'function') global.showToast(msg); },
      });
      if (typeof editor.setValue === 'function' && opts.initialMarkdown) {
        editor.setValue(String(opts.initialMarkdown));
      }
      return {
        getValue: function () { return typeof editor.getValue === 'function' ? editor.getValue() : ''; },
        setValue: function (v) { if (typeof editor.setValue === 'function') editor.setValue(String(v == null ? '' : v)); },
        destroy: function () {
          try { if (typeof editor.destroy === 'function') editor.destroy(); } catch (_) {}
          hostEl.innerHTML = '';
        },
      };
    } catch (_) {
      return mountFallbackTextarea(hostEl, Object.assign({}, opts, { onUploadImage: uploadFn }));
    }
  }

  global.CourseEditor = {
    mount: mount,
    renderMarkdown: renderMarkdown,
    enhanceImages: enhanceImages,
  };
})(window);

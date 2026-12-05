(function () {
  let resolver = null;
  let dialogMode = 'confirm';

  function ensureDialog() {
    let overlay = document.getElementById('project-dialog');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'project-dialog';
    overlay.className = 'modal-overlay project-dialog-overlay';
    overlay.innerHTML =
      '<div class="modal project-dialog-box" role="dialog" aria-modal="true" aria-labelledby="project-dialog-title">' +
        '<h2 id="project-dialog-title">提示</h2>' +
        '<button type="button" class="modal-close" id="project-dialog-close" aria-label="关闭">&times;</button>' +
        '<p class="project-dialog-message" id="project-dialog-message"></p>' +
        '<input class="project-dialog-input" id="project-dialog-input" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true">' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-outline" id="project-dialog-cancel">取消</button>' +
          '<button type="button" class="btn btn-primary" id="project-dialog-confirm">确定</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    overlay.querySelector('#project-dialog-close').addEventListener('click', function () { settle(null); });
    overlay.querySelector('#project-dialog-cancel').addEventListener('click', function () { settle(null); });
    overlay.querySelector('#project-dialog-confirm').addEventListener('click', function () {
      const input = overlay.querySelector('#project-dialog-input');
      settle(dialogMode === 'prompt' ? input.value : true);
    });
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) settle(null);
    });
    document.addEventListener('keydown', function (event) {
      if (!overlay.classList.contains('show')) return;
      if (event.key === 'Escape') settle(null);
      // 按钮由浏览器处理 Enter，不能把取消/关闭按钮的 Enter 转成确认。
      if (event.key === 'Enter' && dialogMode !== 'prompt' && event.target === overlay) settle(true);
    });
    return overlay;
  }

  function settle(value) {
    const overlay = document.getElementById('project-dialog');
    if (overlay) overlay.classList.remove('show');
    const done = resolver;
    resolver = null;
    if (done) done(value);
  }

  function openDialog(mode, message, options) {
    const opts = options || {};
    const overlay = ensureDialog();
    if (resolver) settle(null);
    dialogMode = mode;
    overlay.querySelector('#project-dialog-title').textContent = opts.title || (mode === 'alert' ? '提示' : '请确认');
    overlay.querySelector('#project-dialog-message').textContent = String(message || '');
    const input = overlay.querySelector('#project-dialog-input');
    input.classList.toggle('hidden', mode !== 'prompt');
    input.value = mode === 'prompt' ? String(opts.value || '') : '';
    const cancel = overlay.querySelector('#project-dialog-cancel');
    cancel.classList.toggle('hidden', mode === 'alert');
    const confirm = overlay.querySelector('#project-dialog-confirm');
    confirm.textContent = opts.confirmText || (mode === 'alert' ? '知道了' : '确定');
    confirm.classList.toggle('btn-danger', !!opts.danger);
    confirm.classList.toggle('btn-primary', !opts.danger);
    overlay.classList.add('show');
    setTimeout(function () {
      if (mode === 'prompt') input.select();
      else confirm.focus();
    }, 0);
    return new Promise(function (resolve) { resolver = resolve; });
  }

  window.projectConfirm = function (message, options) {
    return openDialog('confirm', message, options).then(function (value) { return value === true; });
  };
  window.projectAlert = function (message, options) {
    return openDialog('alert', message, options);
  };
  window.projectPrompt = function (message, options) {
    return openDialog('prompt', message, options);
  };

  // 全站通用表单/内容弹框（#209）：统一复用 .modal-overlay / .modal，避免原生 window.prompt 或散落内嵌条
  let modalResolver = null;
  let modalCleanup = null;

  function ensureCustomModal() {
    let overlay = document.getElementById('project-modal');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'project-modal';
    overlay.className = 'modal-overlay project-dialog-overlay';
    overlay.innerHTML =
      '<div class="modal project-dialog-box" id="project-modal-box" role="dialog" aria-modal="true" aria-labelledby="project-modal-title">' +
        '<h2 id="project-modal-title">提示</h2>' +
        '<button type="button" class="modal-close" id="project-modal-close" aria-label="关闭">&times;</button>' +
        '<div class="project-modal-body" id="project-modal-body"></div>' +
        '<div class="modal-actions" id="project-modal-actions">' +
          '<button type="button" class="btn btn-outline" id="project-modal-cancel">取消</button>' +
          '<button type="button" class="btn btn-primary" id="project-modal-confirm">确定</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    overlay.querySelector('#project-modal-close').addEventListener('click', function () { closeCustomModal(null); });
    overlay.querySelector('#project-modal-cancel').addEventListener('click', function () { closeCustomModal(null); });
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closeCustomModal(null);
    });
    document.addEventListener('keydown', function (event) {
      if (!overlay.classList.contains('show')) return;
      if (event.key === 'Escape') closeCustomModal(null);
    });
    return overlay;
  }

  function closeCustomModal(value) {
    const overlay = document.getElementById('project-modal');
    if (overlay) overlay.classList.remove('show');
    if (typeof modalCleanup === 'function') {
      try { modalCleanup(); } catch (e) {}
      modalCleanup = null;
    }
    const done = modalResolver;
    modalResolver = null;
    if (done) done(value);
  }

  window.projectModal = function (options) {
    const opts = options || {};
    const overlay = ensureCustomModal();
    if (modalResolver) closeCustomModal(null);
    const box = overlay.querySelector('#project-modal-box');
    const titleEl = overlay.querySelector('#project-modal-title');
    const bodyEl = overlay.querySelector('#project-modal-body');
    const cancelBtn = overlay.querySelector('#project-modal-cancel');
    const confirmBtn = overlay.querySelector('#project-modal-confirm');

    box.classList.toggle('is-wide', !!opts.wide);
    titleEl.textContent = opts.title || '提示';
    bodyEl.innerHTML = '';
    if (opts.contentHtml) bodyEl.innerHTML = String(opts.contentHtml);

    cancelBtn.textContent = opts.cancelText || '取消';
    cancelBtn.classList.toggle('hidden', !!opts.hideCancel);
    confirmBtn.textContent = opts.confirmText || '确定';
    confirmBtn.classList.toggle('hidden', !!opts.hideConfirm);
    confirmBtn.classList.toggle('btn-danger', !!opts.danger);
    confirmBtn.classList.toggle('btn-primary', !opts.danger);
    confirmBtn.disabled = false;

    const ctx = {
      overlay: overlay,
      body: bodyEl,
      confirmBtn: confirmBtn,
      cancelBtn: cancelBtn,
      close: function (val) { closeCustomModal(val === undefined ? null : val); },
    };

    const handleConfirm = async function () {
      if (confirmBtn.disabled) return;
      if (typeof opts.onConfirm === 'function') {
        confirmBtn.disabled = true;
        try {
          const res = await opts.onConfirm(bodyEl, ctx);
          if (res === false) {
            confirmBtn.disabled = false;
            return;
          }
          closeCustomModal(res === undefined ? true : res);
        } catch (e) {
          confirmBtn.disabled = false;
        }
        return;
      }
      closeCustomModal(true);
    };

    const onKeyDown = function (event) {
      if (event.key === 'Enter' && event.target && event.target.tagName === 'INPUT' && !opts.hideConfirm) {
        event.preventDefault();
        handleConfirm();
      }
    };
    confirmBtn.addEventListener('click', handleConfirm);
    bodyEl.addEventListener('keydown', onKeyDown);
    modalCleanup = function () {
      confirmBtn.removeEventListener('click', handleConfirm);
      bodyEl.removeEventListener('keydown', onKeyDown);
    };

    if (typeof opts.buildContent === 'function') {
      opts.buildContent(bodyEl, ctx);
    }

    overlay.classList.add('show');
    setTimeout(function () {
      const firstInput = bodyEl.querySelector('input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled])');
      if (firstInput && typeof firstInput.focus === 'function') {
        firstInput.focus();
        if (firstInput.tagName === 'INPUT' && typeof firstInput.select === 'function' && firstInput.type !== 'file') {
          firstInput.select();
        }
      } else if (!opts.hideConfirm) {
        confirmBtn.focus();
      }
    }, 0);

    return new Promise(function (resolve) { modalResolver = resolve; });
  };
})();

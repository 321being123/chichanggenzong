// ========== 个人中心：外部发文 API 密钥管理（仅对具备文章写作权限的账号展示） ==========
(function (global) {
  'use strict';

  var tokenState = {
    seq: 0,
    canManage: false,
    availableScopes: [],
    items: [],
    maxActiveTokens: 10,
    loadedIdentity: '',
  };

  function el(id) {
    return document.getElementById(id);
  }

  function currentIdentity() {
    if (global.SiteAuth && typeof global.SiteAuth.getAccountIdentity === 'function') {
      return String(global.SiteAuth.getAccountIdentity() || '');
    }
    return typeof global.accountIdentity === 'string' ? global.accountIdentity : '';
  }

  function fmtDateTime(iso) {
    if (!iso) return '尚未使用';
    try {
      var d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      var parts = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(d);
      var map = {};
      parts.forEach(function (p) { map[p.type] = p.value; });
      return map.year + '-' + map.month + '-' + map.day + ' ' + map.hour + ':' + map.minute;
    } catch (_) {
      return String(iso).replace('T', ' ').slice(0, 16);
    }
  }

  function statusMeta(status) {
    if (status === 'revoked') return { text: '已吊销', cls: 'is-revoked' };
    if (status === 'expired') return { text: '已过期', cls: 'is-expired' };
    return { text: '有效', cls: 'is-active' };
  }

  function toast(msg) {
    if (typeof global.showToast === 'function') global.showToast(msg);
  }

  function clearProfileApiTokens() {
    tokenState.seq += 1;
    tokenState.canManage = false;
    tokenState.availableScopes = [];
    tokenState.items = [];
    tokenState.loadedIdentity = '';
    var card = el('profile-api-tokens-card');
    if (card) card.hidden = true;
    var list = el('profile-api-tokens-list');
    if (list) list.textContent = '';
    var statusEl = el('profile-api-tokens-status');
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.hidden = true;
    }
  }

  function setStatus(text) {
    var statusEl = el('profile-api-tokens-status');
    if (!statusEl) return;
    if (!text) {
      statusEl.textContent = '';
      statusEl.hidden = true;
      return;
    }
    statusEl.textContent = text;
    statusEl.hidden = false;
  }

  function renderProfileApiTokens() {
    var card = el('profile-api-tokens-card');
    var list = el('profile-api-tokens-list');
    if (!card || !list) return;

    if (!tokenState.canManage) {
      card.hidden = true;
      list.textContent = '';
      setStatus('');
      return;
    }

    card.hidden = false;
    list.textContent = '';
    setStatus('');

    if (!tokenState.items.length) {
      var empty = document.createElement('div');
      empty.className = 'acct-empty';
      empty.textContent = '暂无外部发文密钥。点击右上角「生成新密钥」，复制到本地自动发文脚本的环境变量配置后即可一键推送文章。';
      list.appendChild(empty);
      return;
    }

    tokenState.items.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'profile-token-item' + (item.status !== 'active' ? ' is-inactive' : '');
      row.dataset.tokenId = item.token_id;

      var main = document.createElement('div');
      main.className = 'profile-token-main';

      var head = document.createElement('div');
      head.className = 'profile-token-head';

      var nameEl = document.createElement('span');
      nameEl.className = 'profile-token-name';
      nameEl.textContent = item.name || '未命名密钥';
      head.appendChild(nameEl);

      var st = statusMeta(item.status);
      var badge = document.createElement('span');
      badge.className = 'profile-token-badge ' + st.cls;
      badge.textContent = st.text;
      head.appendChild(badge);

      main.appendChild(head);

      var meta = document.createElement('div');
      meta.className = 'profile-token-meta';
      var prefixCode = document.createElement('code');
      prefixCode.className = 'profile-token-prefix';
      prefixCode.textContent = (item.token_prefix || '') + '…';
      meta.appendChild(prefixCode);

      var infoText = document.createElement('span');
      var parts = ['创建于 ' + fmtDateTime(item.created_at)];
      if (item.last_used_at) parts.push('最近使用 ' + fmtDateTime(item.last_used_at));
      else parts.push('尚未使用');
      if (item.expires_at) parts.push('有效期至 ' + fmtDateTime(item.expires_at));
      else parts.push('长期有效');
      infoText.textContent = parts.join(' · ');
      meta.appendChild(infoText);
      main.appendChild(meta);

      var labels = Array.isArray(item.scope_labels) && item.scope_labels.length
        ? item.scope_labels
        : (Array.isArray(item.scopes) ? item.scopes : []);
      if (labels.length) {
        var scopesWrap = document.createElement('div');
        scopesWrap.className = 'profile-token-scopes';
        labels.forEach(function (label) {
          var tag = document.createElement('span');
          tag.className = 'profile-token-scope-tag';
          tag.textContent = label;
          scopesWrap.appendChild(tag);
        });
        main.appendChild(scopesWrap);
      }

      if (item.status === 'active' && !item.can_copy) {
        var legacyHint = document.createElement('div');
        legacyHint.className = 'profile-token-legacy-hint';
        legacyHint.textContent = '该历史密钥创建于加密留存上线前，无法直接再次复制；点击右侧「重新生成」将换发支持随时复制的新密钥并自动吊销旧密钥。';
        main.appendChild(legacyHint);
      }

      row.appendChild(main);

      if (item.status === 'active') {
        var actionsWrap = document.createElement('div');
        actionsWrap.className = 'profile-token-actions';

        if (item.can_copy) {
          var copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'btn btn-outline btn-sm profile-token-copy-btn';
          copyBtn.textContent = '复制密钥';
          copyBtn.addEventListener('click', function () {
            copyExistingProfileApiToken(item.token_id, item.name, copyBtn);
          });
          actionsWrap.appendChild(copyBtn);
        } else {
          var rotateBtn = document.createElement('button');
          rotateBtn.type = 'button';
          rotateBtn.className = 'btn btn-primary btn-sm profile-token-rotate-btn';
          rotateBtn.textContent = '重新生成';
          rotateBtn.addEventListener('click', function () {
            rotateProfileApiToken(item.token_id, item.name, rotateBtn);
          });
          actionsWrap.appendChild(rotateBtn);
        }

        var renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.className = 'btn btn-outline btn-sm profile-token-rename-btn';
        renameBtn.textContent = '重命名';
        renameBtn.addEventListener('click', function () {
          openRenameProfileApiTokenModal(item.token_id, item.name);
        });
        actionsWrap.appendChild(renameBtn);

        var revokeBtn = document.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'btn btn-outline btn-sm profile-token-revoke-btn';
        revokeBtn.textContent = '吊销';
        revokeBtn.addEventListener('click', function () {
          revokeProfileApiToken(item.token_id, item.name);
        });
        actionsWrap.appendChild(revokeBtn);
        row.appendChild(actionsWrap);
      }

      list.appendChild(row);
    });
  }

  async function loadProfileApiTokens() {
    var card = el('profile-api-tokens-card');
    if (!card || !global.siteApi) return;
    var reqSeq = ++tokenState.seq;
    var startIdentity = currentIdentity();
    setStatus('正在读取密钥列表…');
    try {
      var res = await global.siteApi.get('/api/profile/api-tokens', { cache: 'no-store' });
      if (reqSeq !== tokenState.seq || currentIdentity() !== startIdentity) return;
      if (!res || !res.ok || !res.payload) {
        tokenState.canManage = false;
        card.hidden = true;
        setStatus('');
        return;
      }
      tokenState.canManage = !!res.payload.canManage;
      tokenState.availableScopes = Array.isArray(res.payload.availableScopes) ? res.payload.availableScopes : [];
      tokenState.items = Array.isArray(res.payload.items) ? res.payload.items : [];
      tokenState.maxActiveTokens = Number(res.payload.maxActiveTokens || 10);
      tokenState.loadedIdentity = startIdentity;
      renderProfileApiTokens();
    } catch (_) {
      if (reqSeq !== tokenState.seq) return;
      setStatus('');
    }
  }

  function copyText(text, okMsg) {
    if (global.navigator && global.navigator.clipboard && typeof global.navigator.clipboard.writeText === 'function') {
      return global.navigator.clipboard.writeText(text).then(function () {
        toast(okMsg || '已复制到剪贴板');
        return true;
      }).catch(function () {
        toast('复制失败，请手动选中复制');
        return false;
      });
    }
    toast('请手动选中文本框内容复制');
    return Promise.resolve(false);
  }

  function showCreatedTokenModal(rawToken, item, options) {
    if (typeof global.projectModal !== 'function') return;
    var isReveal = Boolean(options && options.isReveal);
    var origin = (global.location && global.location.origin) ? global.location.origin : 'https://cunzaitouzi.cn';
    var envSnippet = 'CUNZAI_SITE_URL=' + origin + '\nCUNZAI_SITE_TOKEN=' + rawToken;

    global.projectModal({
      title: isReveal ? '外部发文密钥详情' : '外部发文密钥已生成',
      wide: true,
      hideCancel: true,
      confirmText: '我已复制，关闭',
      buildContent: function (body) {
        var warn = document.createElement('p');
        warn.className = 'profile-token-once-warn';
        warn.textContent = '请妥善保管密钥，不要泄露给他人；如遗忘可随时在列表中重新复制，若怀疑泄露请立即吊销。';
        body.appendChild(warn);

        var field1 = document.createElement('div');
        field1.className = 'project-modal-field';
        var label1 = document.createElement('label');
        label1.textContent = '密钥明文（' + (item && item.name ? item.name : '外部发文密钥') + '）';
        var tokenInput = document.createElement('input');
        tokenInput.type = 'text';
        tokenInput.readOnly = true;
        tokenInput.value = rawToken;
        tokenInput.className = 'share-manual-text profile-token-copy-input';
        var copyTokenBtn = document.createElement('button');
        copyTokenBtn.type = 'button';
        copyTokenBtn.className = 'btn btn-outline btn-sm';
        copyTokenBtn.textContent = '复制密钥';
        copyTokenBtn.addEventListener('click', function () { copyText(rawToken, '已复制密钥明文'); });
        field1.appendChild(label1);
        field1.appendChild(tokenInput);
        field1.appendChild(copyTokenBtn);
        body.appendChild(field1);

        var field2 = document.createElement('div');
        field2.className = 'project-modal-field';
        var label2 = document.createElement('label');
        label2.textContent = '环境变量（.env）配置片段';
        var envArea = document.createElement('textarea');
        envArea.readOnly = true;
        envArea.rows = 3;
        envArea.value = envSnippet;
        envArea.className = 'share-manual-text profile-token-copy-input';
        var copyEnvBtn = document.createElement('button');
        copyEnvBtn.type = 'button';
        copyEnvBtn.className = 'btn btn-outline btn-sm';
        copyEnvBtn.textContent = '复制 .env 配置';
        copyEnvBtn.addEventListener('click', function () { copyText(envSnippet, '已复制 .env 配置片段'); });
        field2.appendChild(label2);
        field2.appendChild(envArea);
        field2.appendChild(copyEnvBtn);
        body.appendChild(field2);
      },
    });
  }

  async function copyExistingProfileApiToken(tokenId, tokenName, triggerBtn) {
    if (!global.siteApi) return;
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      var res = await global.siteApi.post('/api/profile/api-tokens/' + encodeURIComponent(tokenId) + '/reveal', {});
      if (!res || !res.ok || !res.payload || !res.payload.token) {
        toast((res && res.payload && res.payload.error) || '读取密钥失败，请稍后重试');
        return;
      }
      var copied = await copyText(res.payload.token, '已复制密钥明文');
      if (!copied) {
        showCreatedTokenModal(res.payload.token, { name: res.payload.name || tokenName }, { isReveal: true });
      }
    } catch (_) {
      toast('读取密钥失败，请稍后重试');
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function openCreateApiTokenModal() {
    if (!tokenState.canManage) {
      toast('当前账号没有文章写作权限');
      return;
    }
    if (typeof global.projectModal !== 'function') return;

    var createdResult = await global.projectModal({
      title: '生成外部发文密钥',
      confirmText: '立即生成',
      buildContent: function (body) {
        var nameField = document.createElement('div');
        nameField.className = 'project-modal-field';
        var nameLabel = document.createElement('label');
        nameLabel.setAttribute('for', 'api-token-name-input');
        nameLabel.textContent = '密钥用途名称';
        var nameInput = document.createElement('input');
        nameInput.id = 'api-token-name-input';
        nameInput.type = 'text';
        nameInput.maxLength = 80;
        nameInput.placeholder = '例如：本地自动发文脚本';
        nameInput.value = '本地发文脚本';
        nameField.appendChild(nameLabel);
        nameField.appendChild(nameInput);
        body.appendChild(nameField);

        var expField = document.createElement('div');
        expField.className = 'project-modal-field';
        var expLabel = document.createElement('label');
        expLabel.setAttribute('for', 'api-token-expires-select');
        expLabel.textContent = '有效期';
        var expSelect = document.createElement('select');
        expSelect.id = 'api-token-expires-select';
        [
          { value: '', text: '长期有效（推荐，随时可手动吊销）' },
          { value: '90', text: '90 天' },
          { value: '180', text: '180 天' },
          { value: '365', text: '365 天' },
        ].forEach(function (opt) {
          var o = document.createElement('option');
          o.value = opt.value;
          o.textContent = opt.text;
          expSelect.appendChild(o);
        });
        expField.appendChild(expLabel);
        expField.appendChild(expSelect);
        body.appendChild(expField);

        var scopeField = document.createElement('div');
        scopeField.className = 'project-modal-field';
        var scopeTitle = document.createElement('label');
        scopeTitle.textContent = '包含权限范围（自动按你当前写作/发布权限授予）';
        scopeField.appendChild(scopeTitle);
        var scopeBox = document.createElement('div');
        scopeBox.className = 'profile-token-scope-checks';
        tokenState.availableScopes.forEach(function (s) {
          var wrap = document.createElement('label');
          wrap.className = 'profile-token-scope-check';
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.name = 'api-token-scope';
          cb.value = s.scope;
          cb.checked = true;
          var text = document.createElement('span');
          text.textContent = s.label;
          wrap.appendChild(cb);
          wrap.appendChild(text);
          scopeBox.appendChild(wrap);
        });
        scopeField.appendChild(scopeBox);
        body.appendChild(scopeField);

        var errBox = document.createElement('div');
        errBox.id = 'api-token-form-error';
        errBox.className = 'profile-token-form-error';
        errBox.hidden = true;
        body.appendChild(errBox);
      },
      onConfirm: async function (body) {
        var nameInput = body.querySelector('#api-token-name-input');
        var expSelect = body.querySelector('#api-token-expires-select');
        var errBox = body.querySelector('#api-token-form-error');
        var checked = Array.prototype.slice.call(body.querySelectorAll('input[name="api-token-scope"]:checked'))
          .map(function (cb) { return cb.value; });

        var name = nameInput ? nameInput.value.trim() : '';
        if (!name) {
          if (errBox) { errBox.textContent = '请填写密钥用途名称'; errBox.hidden = false; }
          return false;
        }
        if (!checked.length) {
          if (errBox) { errBox.textContent = '请至少勾选一项权限范围'; errBox.hidden = false; }
          return false;
        }
        if (errBox) { errBox.textContent = ''; errBox.hidden = true; }

        var payload = { name: name, scopes: checked };
        if (expSelect && expSelect.value) {
          payload.expiresInDays = Number(expSelect.value);
        }
        var res = await global.siteApi.post('/api/profile/api-tokens', payload);
        if (!res || !res.ok || !res.payload || !res.payload.token) {
          var msg = (res && res.payload && res.payload.error) || '生成密钥失败，请稍后重试';
          if (errBox) { errBox.textContent = msg; errBox.hidden = false; }
          return false;
        }
        return res.payload;
      },
    });

    if (createdResult && createdResult.token) {
      await loadProfileApiTokens();
      showCreatedTokenModal(createdResult.token, createdResult.item);
    }
  }

  async function openRenameProfileApiTokenModal(tokenId, currentName) {
    if (typeof global.projectModal !== 'function' || !global.siteApi) return;
    var defaultName = String(currentName || '').replace(/语雀/g, '').replace(/\s+/g, ' ').trim() || '本地发文脚本';
    var renamed = await global.projectModal({
      title: '重命名外部发文密钥',
      confirmText: '保存名称',
      buildContent: function (body) {
        var field = document.createElement('div');
        field.className = 'project-modal-field';
        var label = document.createElement('label');
        label.setAttribute('for', 'api-token-rename-input');
        label.textContent = '密钥用途名称';
        var input = document.createElement('input');
        input.id = 'api-token-rename-input';
        input.type = 'text';
        input.maxLength = 80;
        input.placeholder = '例如：本地自动发文脚本';
        input.value = defaultName;
        field.appendChild(label);
        field.appendChild(input);
        body.appendChild(field);

        var errBox = document.createElement('div');
        errBox.id = 'api-token-rename-error';
        errBox.className = 'profile-token-form-error';
        errBox.hidden = true;
        body.appendChild(errBox);
      },
      onConfirm: async function (body) {
        var input = body.querySelector('#api-token-rename-input');
        var errBox = body.querySelector('#api-token-rename-error');
        var nextName = input ? input.value.trim() : '';
        if (!nextName) {
          if (errBox) { errBox.textContent = '请填写密钥用途名称'; errBox.hidden = false; }
          return false;
        }
        if (errBox) { errBox.textContent = ''; errBox.hidden = true; }
        var res = await global.siteApi.patch('/api/profile/api-tokens/' + encodeURIComponent(tokenId), { name: nextName });
        if (!res || !res.ok) {
          if (errBox) { errBox.textContent = (res && res.payload && res.payload.error) || '保存名称失败，请稍后重试'; errBox.hidden = false; }
          return false;
        }
        return res.payload;
      },
    });
    if (renamed && renamed.ok) {
      toast('密钥名称已更新');
      await loadProfileApiTokens();
    }
  }

  async function rotateProfileApiToken(tokenId, currentName, triggerBtn) {
    if (typeof global.projectConfirm !== 'function' || !global.siteApi) return;
    var suggestedName = String(currentName || '').replace(/语雀/g, '').replace(/\s+/g, ' ').trim() || '本地发文脚本';
    var confirmed = await global.projectConfirm(
      '重新生成将自动吊销当前旧密钥，并沿用原权限生成支持随时复制的新密钥（名称将更新为「' + suggestedName + '」）。确定继续吗？',
      { title: '重新生成外部发文密钥', confirmText: '确认重新生成' }
    );
    if (!confirmed) return;
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      var res = await global.siteApi.post('/api/profile/api-tokens/' + encodeURIComponent(tokenId) + '/rotate', { name: suggestedName });
      if (!res || !res.ok || !res.payload || !res.payload.token) {
        toast((res && res.payload && res.payload.error) || '重新生成失败，请稍后重试');
        return;
      }
      await loadProfileApiTokens();
      showCreatedTokenModal(res.payload.token, res.payload.item);
    } catch (_) {
      toast('重新生成失败，请稍后重试');
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function revokeProfileApiToken(tokenId, tokenName) {
    if (typeof global.projectConfirm !== 'function') return;
    var confirmed = await global.projectConfirm(
      '确定要吊销密钥「' + (tokenName || '外部发文密钥') + '」吗？吊销后使用该密钥的本地脚本将立即无法推送文章。',
      { title: '吊销外部发文密钥', confirmText: '确认吊销', danger: true }
    );
    if (!confirmed) return;

    var res = await global.siteApi.del('/api/profile/api-tokens/' + encodeURIComponent(tokenId));
    if (!res || !res.ok) {
      toast((res && res.payload && res.payload.error) || '吊销失败，请稍后重试');
      return;
    }
    toast('密钥已吊销');
    await loadProfileApiTokens();
  }

  if (typeof global.addEventListener === 'function') {
    global.addEventListener('site:permission-refreshed', function () {
      var page = el('main-profile');
      if (page && page.classList.contains('active')) {
        loadProfileApiTokens();
      }
    });
  }

  global.loadProfileApiTokens = loadProfileApiTokens;
  global.clearProfileApiTokens = clearProfileApiTokens;
  global.openCreateApiTokenModal = openCreateApiTokenModal;
  global.openRenameProfileApiTokenModal = openRenameProfileApiTokenModal;
  global.rotateProfileApiToken = rotateProfileApiToken;
  global.copyExistingProfileApiToken = copyExistingProfileApiToken;
  global.revokeProfileApiToken = revokeProfileApiToken;
})(window);

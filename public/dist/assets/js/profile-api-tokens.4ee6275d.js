// ========== 个人中心：API 密钥管理（按用途分组，发文权限与本人账户持仓授权独立控制） ==========
(function (global) {
  'use strict';

  var PORTFOLIO_READ_SCOPE = 'portfolio.accounts.read';

  var tokenState = {
    seq: 0,
    canManage: false,
    availableScopes: [],
    ownedAccounts: [],
    items: [],
    recentLogs: [],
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

  function scopeGroupOf(item) {
    if (item && item.group) return String(item.group);
    return (item && item.scope === PORTFOLIO_READ_SCOPE) ? 'portfolio' : 'knowledge';
  }

  function buildAccountGrantEditor(accounts, initialGrants, options) {
    var wrap = document.createElement('div');
    wrap.className = 'profile-token-account-list';
    var grantMap = {};
    (Array.isArray(initialGrants) ? initialGrants : []).forEach(function (g) {
      if (g && g.account_id) grantMap[String(g.account_id)] = String(g.access || '');
    });

    if (!Array.isArray(accounts) || !accounts.length) {
      var emptyNote = document.createElement('div');
      emptyNote.className = 'u-fs-12 u-c-muted';
      emptyNote.textContent = '当前账号暂无可授权的持仓账户，创建账户后可随时回来配置。';
      wrap.appendChild(emptyNote);
      return {
        element: wrap,
        confirmWrap: null,
        readGrants: function () { return []; },
        isFullConfirmed: function () { return true; },
        syncConfirmVisibility: function () {},
      };
    }

    var confirmWrap = document.createElement('div');
    confirmWrap.className = 'profile-token-full-confirm';
    confirmWrap.hidden = true;

    var confirmWarn = document.createElement('p');
    confirmWarn.className = 'profile-token-full-confirm-warn';
    confirmWarn.textContent = '完整读取将允许持有该密钥的脚本获取所选账户的持有数量、人民币市值和现金金额（不含其他账户、交易明细、成本、盈亏和内部备注）。';
    confirmWrap.appendChild(confirmWarn);

    var confirmLabel = document.createElement('label');
    confirmLabel.className = 'profile-token-scope-check';
    var confirmCb = document.createElement('input');
    confirmCb.type = 'checkbox';
    confirmCb.id = (options && options.confirmId) ? options.confirmId : 'api-token-confirm-full';
    confirmCb.className = 'profile-token-confirm-full-cb';
    var confirmText = document.createElement('span');
    confirmText.textContent = '我已确认允许上述完整读取授权';
    confirmLabel.appendChild(confirmCb);
    confirmLabel.appendChild(confirmText);
    confirmWrap.appendChild(confirmLabel);

    var selects = [];
    accounts.forEach(function (acct) {
      var row = document.createElement('div');
      row.className = 'profile-token-account-row';
      var nameEl = document.createElement('span');
      nameEl.className = 'profile-token-account-name';
      nameEl.textContent = acct.account_name || acct.account_id;
      var select = document.createElement('select');
      select.className = 'profile-token-account-select';
      select.dataset.accountId = String(acct.account_id);
      select.setAttribute('aria-label', (acct.account_name || acct.account_id) + ' 读取级别');
      [
        { value: '', text: '禁止（不授权）' },
        { value: 'desensitized', text: '仅脱敏读取' },
        { value: 'full', text: '完整读取（含数量、市值、现金）' },
      ].forEach(function (opt) {
        var o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.text;
        select.appendChild(o);
      });
      var initialLevel = grantMap[String(acct.account_id)] || '';
      select.value = (initialLevel === 'desensitized' || initialLevel === 'full') ? initialLevel : '';
      select.addEventListener('change', function () {
        if (options && typeof options.onChange === 'function') options.onChange(select.value, String(acct.account_id));
        syncConfirmVisibility();
      });
      row.appendChild(nameEl);
      row.appendChild(select);
      wrap.appendChild(row);
      selects.push(select);
    });

    wrap.appendChild(confirmWrap);

    function readGrants() {
      var result = [];
      selects.forEach(function (sel) {
        if (sel.value === 'desensitized' || sel.value === 'full') {
          result.push({ account_id: sel.dataset.accountId, access: sel.value });
        }
      });
      return result;
    }

    function syncConfirmVisibility() {
      var hasFull = selects.some(function (sel) { return sel.value === 'full'; });
      confirmWrap.hidden = !hasFull;
      if (!hasFull) confirmCb.checked = false;
    }

    syncConfirmVisibility();

    return {
      element: wrap,
      confirmWrap: confirmWrap,
      readGrants: readGrants,
      isFullConfirmed: function () {
        var hasFull = selects.some(function (sel) { return sel.value === 'full'; });
        return !hasFull || Boolean(confirmCb.checked);
      },
      syncConfirmVisibility: syncConfirmVisibility,
    };
  }

  function clearProfileApiTokens() {
    tokenState.seq += 1;
    tokenState.canManage = false;
    tokenState.availableScopes = [];
    tokenState.ownedAccounts = [];
    tokenState.items = [];
    tokenState.recentLogs = [];
    tokenState.loadedIdentity = '';
    var card = el('profile-api-tokens-card');
    if (card) card.hidden = true;
    var list = el('profile-api-tokens-list');
    if (list) list.textContent = '';
    var logs = el('profile-api-tokens-logs');
    if (logs) {
      logs.textContent = '';
      logs.hidden = true;
    }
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

  function renderRecentLogs() {
    var logsEl = el('profile-api-tokens-logs');
    if (!logsEl) return;
    logsEl.textContent = '';
    if (!tokenState.recentLogs.length) {
      logsEl.hidden = true;
      return;
    }
    logsEl.hidden = false;
    var details = document.createElement('details');
    var summary = document.createElement('summary');
    summary.className = 'profile-token-logs-summary';
    summary.textContent = '最近管理与读取记录（' + tokenState.recentLogs.length + ' 条，不含金额与明文密钥）';
    details.appendChild(summary);

    var wrap = document.createElement('div');
    wrap.className = 'profile-token-log-list';
    tokenState.recentLogs.forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'profile-token-log-row';
      var action = document.createElement('span');
      action.className = 'profile-token-log-action';
      action.textContent = entry.action_label || entry.action || '操作';
      var time = document.createElement('span');
      time.textContent = fmtDateTime(entry.created_at);
      var detail = document.createElement('span');
      detail.textContent = entry.detail || '';
      row.appendChild(action);
      row.appendChild(time);
      if (detail.textContent) row.appendChild(detail);
      wrap.appendChild(row);
    });
    details.appendChild(wrap);
    logsEl.appendChild(details);
  }

  function renderProfileApiTokens() {
    var card = el('profile-api-tokens-card');
    var list = el('profile-api-tokens-list');
    if (!card || !list) return;

    if (!tokenState.canManage) {
      card.hidden = true;
      list.textContent = '';
      var logsHide = el('profile-api-tokens-logs');
      if (logsHide) {
        logsHide.textContent = '';
        logsHide.hidden = true;
      }
      setStatus('');
      return;
    }

    card.hidden = false;
    list.textContent = '';
    setStatus('');

    if (!tokenState.items.length) {
      var empty = document.createElement('div');
      empty.className = 'acct-empty';
      empty.textContent = '暂无 API 密钥。点击右上角「生成新密钥」，可按用途独立勾选发文权限或本人账户持仓读取授权（默认不勾选、不授权任何账户）。';
      list.appendChild(empty);
      renderRecentLogs();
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
      var accountGrants = Array.isArray(item.account_grants) ? item.account_grants : [];
      if (labels.length || accountGrants.length) {
        var scopesWrap = document.createElement('div');
        scopesWrap.className = 'profile-token-scopes';
        labels.forEach(function (label) {
          var tag = document.createElement('span');
          tag.className = 'profile-token-scope-tag';
          tag.textContent = label;
          scopesWrap.appendChild(tag);
        });
        accountGrants.forEach(function (g) {
          var gTag = document.createElement('span');
          var isFull = g.access === 'full';
          gTag.className = 'profile-token-scope-tag ' + (isFull ? 'is-grant-full' : 'is-grant-desensitized');
          gTag.textContent = (g.account_name || g.account_id) + ' · ' + (isFull ? '完整读取' : '仅脱敏读取');
          scopesWrap.appendChild(gTag);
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

        var grantsBtn = document.createElement('button');
        grantsBtn.type = 'button';
        grantsBtn.className = 'btn btn-outline btn-sm profile-token-grants-btn';
        grantsBtn.textContent = '账户授权';
        grantsBtn.addEventListener('click', function () {
          openEditTokenGrantsModal(item);
        });
        actionsWrap.appendChild(grantsBtn);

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

    renderRecentLogs();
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
      tokenState.ownedAccounts = Array.isArray(res.payload.ownedAccounts) ? res.payload.ownedAccounts : [];
      tokenState.items = Array.isArray(res.payload.items) ? res.payload.items : [];
      tokenState.recentLogs = Array.isArray(res.payload.recentLogs) ? res.payload.recentLogs : [];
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

  function buildEnvSnippet(origin, rawToken, item) {
    var scopes = (item && Array.isArray(item.scopes)) ? item.scopes : [];
    var hasPortfolio = scopes.indexOf(PORTFOLIO_READ_SCOPE) >= 0;
    var hasKnowledge = scopes.some(function (s) { return String(s || '').indexOf('knowledge.') === 0; });
    var lines = ['CUNZAI_SITE_URL=' + origin];
    if (hasPortfolio && !hasKnowledge) {
      lines.push('CUNZAI_PORTFOLIO_TOKEN=' + rawToken);
    } else if (hasKnowledge && !hasPortfolio) {
      lines.push('CUNZAI_SITE_TOKEN=' + rawToken);
    } else if (hasPortfolio && hasKnowledge) {
      lines.push('# 知识分享发文脚本使用');
      lines.push('CUNZAI_SITE_TOKEN=' + rawToken);
      lines.push('# 投资社群报表脚本使用（建议为两类用途分别创建独立密钥）');
      lines.push('CUNZAI_PORTFOLIO_TOKEN=' + rawToken);
    } else {
      lines.push('CUNZAI_SITE_TOKEN=' + rawToken);
    }
    return lines.join('\n');
  }

  function showCreatedTokenModal(rawToken, item, options) {
    if (typeof global.projectModal !== 'function') return;
    var isReveal = Boolean(options && options.isReveal);
    var origin = (global.location && global.location.origin) ? global.location.origin : 'https://cunzaitouzi.cn';
    var envSnippet = buildEnvSnippet(origin, rawToken, item);

    global.projectModal({
      title: isReveal ? 'API 密钥详情' : 'API 密钥已生成',
      wide: true,
      hideCancel: true,
      confirmText: '我已复制，关闭',
      buildContent: function (body) {
        var warn = document.createElement('p');
        warn.className = 'profile-token-once-warn';
        warn.textContent = '请妥善保管密钥，不要泄露给他人；发文与报表脚本建议分别使用独立密钥。有效期内可在列表中复制密钥，怀疑泄露请立即吊销。';
        body.appendChild(warn);

        var field1 = document.createElement('div');
        field1.className = 'project-modal-field';
        var label1 = document.createElement('label');
        label1.textContent = '密钥明文（' + (item && item.name ? item.name : 'API 密钥') + '）';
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
        showCreatedTokenModal(
          res.payload.token,
          { name: res.payload.name || tokenName, scopes: res.payload.scopes || [] },
          { isReveal: true },
        );
      }
    } catch (_) {
      toast('读取密钥失败，请稍后重试');
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function openCreateApiTokenModal() {
    if (!tokenState.canManage) {
      toast('请先登录后管理密钥');
      return;
    }
    if (typeof global.projectModal !== 'function') return;

    var knowledgeScopes = tokenState.availableScopes.filter(function (s) { return scopeGroupOf(s) === 'knowledge'; });
    var hasPortfolioScope = tokenState.availableScopes.some(function (s) { return s.scope === PORTFOLIO_READ_SCOPE; });
    var grantEditor = null;

    var createdResult = await global.projectModal({
      title: '生成 API 密钥',
      wide: true,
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
        nameInput.placeholder = '例如：本地社群周报脚本';
        nameInput.value = '';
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
          { value: '180', text: '180 天（推荐）' },
          { value: '90', text: '90 天' },
          { value: '365', text: '365 天' },
          { value: '', text: '长期有效（随时可手动吊销）' },
        ].forEach(function (opt) {
          var o = document.createElement('option');
          o.value = opt.value;
          o.textContent = opt.text;
          expSelect.appendChild(o);
        });
        expSelect.value = '180';
        expField.appendChild(expLabel);
        expField.appendChild(expSelect);
        body.appendChild(expField);

        if (knowledgeScopes.length) {
          var ksGroup = document.createElement('div');
          ksGroup.className = 'profile-token-scope-group';
          var ksTitle = document.createElement('p');
          ksTitle.className = 'profile-token-scope-group-title';
          ksTitle.textContent = '知识分享发文（默认不勾选，仅用于发文脚本）';
          ksGroup.appendChild(ksTitle);
          var ksBox = document.createElement('div');
          ksBox.className = 'profile-token-scope-checks';
          knowledgeScopes.forEach(function (s) {
            var wrap = document.createElement('label');
            wrap.className = 'profile-token-scope-check';
            var cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.name = 'api-token-scope';
            cb.value = s.scope;
            cb.checked = false;
            var text = document.createElement('span');
            text.textContent = s.label;
            wrap.appendChild(cb);
            wrap.appendChild(text);
            ksBox.appendChild(wrap);
          });
          ksGroup.appendChild(ksBox);
          body.appendChild(ksGroup);
        }

        if (hasPortfolioScope) {
          var pfGroup = document.createElement('div');
          pfGroup.className = 'profile-token-scope-group';
          var pfTitle = document.createElement('p');
          pfTitle.className = 'profile-token-scope-group-title';
          pfTitle.textContent = '本人持仓读取（按账户独立授权，默认全部禁止）';
          pfGroup.appendChild(pfTitle);

          var pfWrap = document.createElement('label');
          pfWrap.className = 'profile-token-scope-check';
          var pfCb = document.createElement('input');
          pfCb.type = 'checkbox';
          pfCb.id = 'api-token-portfolio-scope';
          pfCb.name = 'api-token-scope';
          pfCb.value = PORTFOLIO_READ_SCOPE;
          pfCb.checked = false;
          var pfText = document.createElement('span');
          pfText.textContent = '启用本人持仓只读（需在下方至少授权一个账户）';
          pfWrap.appendChild(pfCb);
          pfWrap.appendChild(pfText);
          pfGroup.appendChild(pfWrap);

          grantEditor = buildAccountGrantEditor(tokenState.ownedAccounts, [], {
            confirmId: 'api-token-confirm-full',
            onChange: function (level) {
              if (level === 'desensitized' || level === 'full') {
                pfCb.checked = true;
              }
            },
          });
          pfGroup.appendChild(grantEditor.element);
          body.appendChild(pfGroup);
        }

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

        var showErr = function (msg) {
          if (errBox) { errBox.textContent = msg; errBox.hidden = false; }
          return false;
        };

        var name = nameInput ? nameInput.value.trim() : '';
        if (!name) return showErr('请填写密钥用途名称');
        if (!checked.length) return showErr('请至少勾选一项权限范围');

        var payload = { name: name, scopes: checked };
        if (expSelect && expSelect.value) {
          payload.expiresInDays = Number(expSelect.value);
        }

        if (checked.indexOf(PORTFOLIO_READ_SCOPE) >= 0) {
          var grants = grantEditor ? grantEditor.readGrants() : [];
          if (!grants.length) return showErr('启用本人持仓读取时，请至少为一个账户设置仅脱敏或完整读取');
          var hasFull = grants.some(function (g) { return g.access === 'full'; });
          if (hasFull && (!grantEditor || !grantEditor.isFullConfirmed())) {
            return showErr('授予完整读取权限必须明确勾选确认');
          }
          payload.account_grants = grants;
          if (hasFull) payload.confirm_full_access = true;
        }

        if (errBox) { errBox.textContent = ''; errBox.hidden = true; }

        var res = await global.siteApi.post('/api/profile/api-tokens', payload);
        if (!res || !res.ok || !res.payload || !res.payload.token) {
          return showErr((res && res.payload && res.payload.error) || '生成密钥失败，请稍后重试');
        }
        return res.payload;
      },
    });

    if (createdResult && createdResult.token) {
      await loadProfileApiTokens();
      showCreatedTokenModal(createdResult.token, createdResult.item);
    }
  }

  async function openEditTokenGrantsModal(item) {
    if (!item || typeof global.projectModal !== 'function' || !global.siteApi) return;
    var grantEditor = null;
    var updated = await global.projectModal({
      title: '账户授权 · ' + (item.name || 'API 密钥'),
      wide: true,
      confirmText: '保存授权',
      buildContent: function (body) {
        var note = document.createElement('p');
        note.className = 'u-fs-12 u-c-muted u-m-0';
        note.textContent = '修改立即生效。设为「禁止」或全部清空后，该密钥将立即失去对应账户读取权限。';
        body.appendChild(note);

        grantEditor = buildAccountGrantEditor(tokenState.ownedAccounts, item.account_grants || [], {
          confirmId: 'api-token-grants-confirm-full',
        });
        body.appendChild(grantEditor.element);

        var errBox = document.createElement('div');
        errBox.id = 'api-token-grants-error';
        errBox.className = 'profile-token-form-error';
        errBox.hidden = true;
        body.appendChild(errBox);
      },
      onConfirm: async function (body) {
        var errBox = body.querySelector('#api-token-grants-error');
        var showErr = function (msg) {
          if (errBox) { errBox.textContent = msg; errBox.hidden = false; }
          return false;
        };
        var grants = grantEditor ? grantEditor.readGrants() : [];
        var hasFull = grants.some(function (g) { return g.access === 'full'; });
        if (hasFull && (!grantEditor || !grantEditor.isFullConfirmed())) {
          return showErr('授予完整读取权限必须明确勾选确认');
        }
        if (errBox) { errBox.textContent = ''; errBox.hidden = true; }
        var bodyPayload = { account_grants: grants };
        if (hasFull) bodyPayload.confirm_full_access = true;
        var res = await global.siteApi.put('/api/profile/api-tokens/' + encodeURIComponent(item.token_id) + '/grants', bodyPayload);
        if (!res || !res.ok) {
          return showErr((res && res.payload && res.payload.error) || '保存账户授权失败，请稍后重试');
        }
        return res.payload;
      },
    });
    if (updated && updated.ok) {
      toast('账户授权已更新并立即生效');
      await loadProfileApiTokens();
    }
  }

  async function openRenameProfileApiTokenModal(tokenId, currentName) {
    if (typeof global.projectModal !== 'function' || !global.siteApi) return;
    var defaultName = String(currentName || '').replace(/语雀/g, '').replace(/\s+/g, ' ').trim() || '本地 API 脚本';
    var renamed = await global.projectModal({
      title: '重命名 API 密钥',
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
        input.placeholder = '例如：本地社群周报脚本';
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
    var suggestedName = String(currentName || '').replace(/语雀/g, '').replace(/\s+/g, ' ').trim() || '本地 API 脚本';
    var confirmed = await global.projectConfirm(
      '重新生成将自动吊销当前旧密钥，并仅继承仍然有效的原权限和原账户授权（名称将更新为「' + suggestedName + '」）。确定继续吗？',
      { title: '重新生成 API 密钥', confirmText: '确认重新生成' }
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
      '确定要吊销密钥「' + (tokenName || 'API 密钥') + '」吗？吊销后使用该密钥的本地脚本将立即失效。',
      { title: '吊销 API 密钥', confirmText: '确认吊销', danger: true }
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
  global.openEditTokenGrantsModal = openEditTokenGrantsModal;
  global.openRenameProfileApiTokenModal = openRenameProfileApiTokenModal;
  global.rotateProfileApiToken = rotateProfileApiToken;
  global.copyExistingProfileApiToken = copyExistingProfileApiToken;
  global.revokeProfileApiToken = revokeProfileApiToken;
})(window);

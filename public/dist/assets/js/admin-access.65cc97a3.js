// ========== 后台权限管理视图（2026-11-29）==========
// 契约见 docs/后台功能权限研发方案_20261129.md 第 4.1 节。
// 职责：内置角色说明、账号角色分配、只读权限反查、反馈收件设置。
// 边界：本文件只渲染与提交，权限裁决全部在服务端（access.manage）。
// 并发：成员分配与收件设置都带 config_version，冲突时提示刷新核对再保存，不静默覆盖他人修改。
var accessState = {
  roles: [],
  permissions: {},
  ownerRole: 'role.site_owner',
  members: { total: 0, list: [], limit: 20, offset: 0, search: '' },
  routing: null,
  reversePermission: '',
  loading: false,
};

function accessEscape(value) {
  return typeof escapeHtml === 'function' ? escapeHtml(value) : String(value == null ? '' : value);
}

async function renderAccess() {
  const el = document.getElementById('view-access');
  if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="icon">⏳</div>加载权限配置...</div>';
  try {
    const [rolesRes, membersRes, routingRes] = await Promise.all([
      window.siteApi.get('/api/admin/access/roles'),
      window.siteApi.get('/api/admin/access/members?limit=' + accessState.members.limit
        + '&offset=' + accessState.members.offset
        + (accessState.members.search ? '&search=' + encodeURIComponent(accessState.members.search) : '')),
      window.siteApi.get('/api/admin/access/routing'),
    ]);
    if (!rolesRes.ok || !membersRes.ok || !routingRes.ok) {
      el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>'
        + (rolesRes.status === 403 ? '没有权限管理授权' : '加载失败，请刷新') + '</div>';
      return;
    }
    accessState.roles = rolesRes.payload.roles || [];
    accessState.permissions = rolesRes.payload.permissions || {};
    accessState.ownerRole = rolesRes.payload.ownerRole || 'role.site_owner';
    accessState.members = Object.assign(accessState.members, membersRes.payload);
    accessState.routing = routingRes.payload;
    paintAccessView();
  } catch (e) {
    el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载失败，请刷新</div>';
  }
}

function accessPermissionLabel(code) {
  const meta = accessState.permissions[code];
  return meta ? meta.label : code;
}

function paintAccessView() {
  const el = document.getElementById('view-access');
  if (!el) return;
  el.innerHTML =
    '<div class="filter-bar">' +
      '<input id="access-members-search" placeholder="搜索账号" value="' + accessEscape(accessState.members.search) + '" ' +
        'data-style="padding:5px 9px;border:1px solid #e0e0e0;border-radius:6px;font-size:13px;min-width:180px;">' +
      '<button class="btn btn-primary btn-sm" data-access="search">搜索</button>' +
      '<button class="btn btn-outline btn-sm" data-access="reset">重置</button>' +
    '</div>' +
    accessMembersHtml() +
    '<div class="earnings-pager" id="access-members-pager"></div>' +
    accessRolesHtml() +
    accessReverseHtml() +
    accessRoutingHtml();

  const tbody = document.getElementById('access-members-tbody');
  if (tbody) {
    tbody.addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-access-assign]');
      if (!btn) return;
      openAccessAssign(btn.getAttribute('data-access-assign'));
    });
  }
  const search = document.getElementById('access-members-search');
  if (search) {
    search.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { accessState.members.search = search.value.trim(); accessState.members.offset = 0; renderAccess(); }
    });
  }
  el.querySelectorAll('[data-access]').forEach(function (node) {
    node.addEventListener('click', function () {
      const act = node.getAttribute('data-access');
      if (act === 'search') {
        const input = document.getElementById('access-members-search');
        accessState.members.search = input ? input.value.trim() : '';
        accessState.members.offset = 0;
        renderAccess();
      } else if (act === 'reset') {
        accessState.members.search = '';
        accessState.members.offset = 0;
        renderAccess();
      } else if (act === 'reverse') {
        accessState.reversePermission = document.getElementById('access-reverse-select').value;
        renderReverseResult();
      } else if (act === 'routing-save') {
        saveAccessRouting();
      }
    });
  });
  paintMembersPager();
  renderReverseResult();
}

function accessMembersHtml() {
  const list = accessState.members.list || [];
  const roleNames = {};
  accessState.roles.forEach(function (r) { roleNames[r.code] = r.name; });
  const rows = list.length
    ? list.map(function (m) {
      const tags = (m.roles || []).length
        ? m.roles.map(function (code) {
          const isOwner = code === accessState.ownerRole;
          return '<span class="tag ' + (isOwner ? 'tag-a' : 'tag-ok') + '">' + accessEscape(roleNames[code] || code) + '</span>';
        }).join(' ')
        : '<span class="tag">未分配后台角色</span>';
      const disabled = m.status && m.status !== 'active';
      return '<tr>' +
        '<td>' + accessEscape(m.username) + (disabled ? ' <span class="tag tag-over">已禁用</span>' : '') + '</td>' +
        '<td>' + tags + '</td>' +
        '<td class="biz-table-nowrap">' +
          '<button class="btn btn-sm btn-outline" data-access-assign="' + accessEscape(m.username) + '">分配角色</button>' +
        '</td>' +
      '</tr>';
    }).join('')
    : '<tr><td colspan="3" class="biz-table-state-cell">没有匹配的账号</td></tr>';
  return '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
    '<thead><tr><th>账号</th><th>已分配角色</th><th>操作</th></tr></thead>' +
    '<tbody id="access-members-tbody">' + rows + '</tbody></table></div>';
}

function paintMembersPager() {
  const el = document.getElementById('access-members-pager');
  if (!el) return;
  const total = Number(accessState.members.total || 0);
  const limit = Number(accessState.members.limit || 20);
  const offset = Number(accessState.members.offset || 0);
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(Math.ceil(total / limit), 1);
  el.innerHTML = '<span>共 ' + total + ' 个账号 · 第 ' + page + '/' + pages + ' 页</span>' +
    '<span>' +
      '<button class="btn btn-sm btn-outline" data-access="prev"' + (offset <= 0 ? ' disabled' : '') + '>上一页</button> ' +
      '<button class="btn btn-sm btn-outline" data-access="next"' + (offset + limit >= total ? ' disabled' : '') + '>下一页</button>' +
    '</span>';
  el.querySelectorAll('[data-access]').forEach(function (node) {
    node.addEventListener('click', function () {
      const act = node.getAttribute('data-access');
      if (act === 'prev') accessState.members.offset = Math.max(offset - limit, 0);
      if (act === 'next') accessState.members.offset = offset + limit;
      renderAccess();
    });
  });
}

function accessRolesHtml() {
  const rows = accessState.roles.map(function (r) {
    const perms = (r.permissions || []).map(function (code) {
      return '<div class="sub">' + accessEscape(accessPermissionLabel(code)) + '</div>';
    }).join('') || '<div class="sub">无后台动作权限</div>';
    return '<tr>' +
      '<td>' + accessEscape(r.name) + '<div class="sub">' + accessEscape(r.code) + '</div></td>' +
      '<td>' + accessEscape(r.description) + '</td>' +
      '<td>' + perms + '</td>' +
    '</tr>';
  }).join('');
  return '<h3 class="admin-section-title">内置角色</h3>' +
    '<div class="sub">首期使用内置角色，权限由服务端登记；自定义角色与批量影响预览延后。</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>角色</th><th>说明</th><th>包含的权限</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="3" class="biz-table-state-cell">暂无角色</td></tr>') + '</tbody>' +
    '</table></div>';
}

function accessReverseHtml() {
  const options = Object.keys(accessState.permissions).map(function (code) {
    return '<option value="' + accessEscape(code) + '">' + accessEscape(code + ' · ' + accessState.permissions[code].label) + '</option>';
  }).join('');
  return '<h3 class="admin-section-title">权限反查</h3>' +
    '<div class="filter-bar">' +
      '<select id="access-reverse-select" data-style="padding:5px 9px;border:1px solid #e0e0e0;border-radius:6px;font-size:13px;max-width:520px;">' +
        options + '</select>' +
      '<button class="btn btn-primary btn-sm" data-access="reverse">反查</button>' +
    '</div>' +
    '<div id="access-reverse-result" class="sub">选择一项动作，查看哪些角色与账号实际拥有它。</div>';
}

function renderReverseResult() {
  const el = document.getElementById('access-reverse-result');
  if (!el) return;
  const code = accessState.reversePermission;
  if (!code) return;
  window.siteApi.get('/api/admin/access/reverse?permission=' + encodeURIComponent(code)).then(function (res) {
    if (!res.ok) { el.textContent = '反查失败：' + ((res.payload && res.payload.error) || res.status); return; }
    const roles = (res.payload.roles || []).map(function (r) { return r.name; });
    const members = (res.payload.members || []).map(function (m) { return m.username + '（' + m.role_code + '）'; });
    el.innerHTML =
      '<div><strong>' + accessEscape(code) + '</strong> · ' + accessEscape(accessPermissionLabel(code)) + '</div>' +
      '<div class="sub">角色：' + (roles.length ? accessEscape(roles.join('、')) : '无') + '</div>' +
      '<div class="sub">账号：' + (members.length ? accessEscape(members.join('、')) : '无') + '</div>';
  });
}

function accessRoutingHtml() {
  const payload = accessState.routing || { setting: {}, preview: {} };
  const setting = payload.setting || {};
  const preview = payload.preview || {};
  // 可选收件人：当前具备反馈处理能力、且账号有效的成员
  const candidates = (accessState.members.list || []).filter(function (m) { return m.status === 'active'; });
  const selected = {};
  ((setting.recipients || [])).forEach(function (r) { selected[r.username] = true; });
  const options = candidates.map(function (m) {
    return '<label class="sub" data-style="display:inline-flex;align-items:center;gap:6px;margin-right:14px;">' +
      '<input type="checkbox" value="' + accessEscape(m.username) + '"' + (selected[m.username] ? ' checked' : '') + '>' +
      accessEscape(m.username) + '</label>';
  }).join('') || '<div class="sub">当前页没有可选账号，请先搜索并给账号分配反馈处理能力。</div>';
  return '<h3 class="admin-section-title">反馈待领收件设置</h3>' +
    '<div class="sub">只有具备「领取与官方回复」能力的有效账号才会真正收到待办提醒；' +
      '当前有效收件 ' + Number(preview.effectiveCount || 0) + ' 人，配置版本 ' + accessEscape(setting.configVersion || '1') + '。</div>' +
    '<div id="access-routing-options" class="filter-bar">' + options + '</div>' +
    '<div class="filter-bar">' +
      '<label class="sub" data-style="display:inline-flex;align-items:center;gap:6px;">' +
        '<input type="checkbox" id="access-routing-private"' + (setting.includePrivate ? ' checked' : '') + '>' +
        '把私密反馈也纳入待领</label>' +
      '<button class="btn btn-primary btn-sm" data-access="routing-save">保存收件设置</button>' +
    '</div>';
}

async function saveAccessRouting() {
  const payload = accessState.routing || { setting: {} };
  const box = document.getElementById('access-routing-options');
  const recipients = box ? Array.from(box.querySelectorAll('input[type=checkbox]:checked')).map(function (n) { return n.value; }) : [];
  const includePrivate = !!(document.getElementById('access-routing-private') || {}).checked;
  const res = await window.siteApi.put('/api/admin/access/routing', {
    recipients: recipients,
    includePrivate: includePrivate,
    expectedVersion: (payload.setting || {}).configVersion,
  });
  if (res.status === 409) {
    if (typeof showToast === 'function') showToast('收件设置已被其他操作修改，已重新载入，请核对后再保存');
    return renderAccess();
  }
  if (!res.ok) {
    if (typeof showToast === 'function') showToast((res.payload && res.payload.error) || '保存失败');
    return;
  }
  if (typeof showToast === 'function') showToast('收件设置已保存');
  renderAccess();
}

async function openAccessAssign(username) {
  const res = await window.siteApi.get('/api/admin/access/members/' + encodeURIComponent(username));
  if (!res.ok) {
    if (typeof showToast === 'function') showToast((res.payload && res.payload.error) || '读取账号角色失败');
    return;
  }
  const detail = res.payload;
  const owned = {};
  (detail.roles || []).forEach(function (code) { owned[code] = true; });
  const boxes = accessState.roles.map(function (r) {
    return '<label data-style="display:flex;gap:8px;align-items:flex-start;padding:6px 0;">' +
      '<input type="checkbox" value="' + accessEscape(r.code) + '"' + (owned[r.code] ? ' checked' : '') + '>' +
      '<span><strong>' + accessEscape(r.name) + '</strong><div class="sub">' + accessEscape(r.description) + '</div></span>' +
      '</label>';
  }).join('');
  if (typeof openAdminModal !== 'function') return;
  openAdminModal('分配角色：' + username,
    '<div id="access-assign-box">' + boxes + '</div>',
    '<button class="btn btn-outline" data-access-assign-cancel>取消</button>' +
    '<button class="btn btn-primary" data-access-assign-save="' + accessEscape(username) + '">保存</button>',
    { wide: true });
  const saveBtn = document.querySelector('[data-access-assign-save]');
  if (saveBtn) {
    saveBtn.addEventListener('click', async function () {
      const picked = Array.from(document.querySelectorAll('#access-assign-box input[type=checkbox]:checked'))
        .map(function (n) { return n.value; });
      const out = await window.siteApi.put(
        '/api/admin/access/members/' + encodeURIComponent(username) + '/roles',
        { roleCodes: picked, expectedVersion: detail.config_version }
      );
      if (out.status === 409) {
        if (typeof closeAdminModal === 'function') closeAdminModal();
        if (typeof showToast === 'function') showToast('该账号授权已被其他操作修改，已重新载入，请核对后再保存');
        return renderAccess();
      }
      if (!out.ok) {
        if (typeof showToast === 'function') showToast((out.payload && out.payload.error) || '保存失败');
        return;
      }
      if (typeof closeAdminModal === 'function') closeAdminModal();
      if (typeof showToast === 'function') showToast('角色已保存，该账号下次操作即按新权限判定');
      renderAccess();
    });
  }
  const cancelBtn = document.querySelector('[data-access-assign-cancel]');
  if (cancelBtn && typeof closeAdminModal === 'function') cancelBtn.addEventListener('click', closeAdminModal);
}

// 撤权后自动重绘：请求层刷新权限成功后派发该事件
document.addEventListener('site:permission-refreshed', function () {
  if (typeof applyMenuPermissions === 'function') applyMenuPermissions();
  const view = document.getElementById('view-access');
  if (view && view.classList.contains('active') && typeof adminCanPermission === 'function' && adminCanPermission('access.manage')) {
    renderAccess();
  }
});

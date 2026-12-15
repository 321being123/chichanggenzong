// ========== 后台「用户与权限」统一视图（2026-11-30 权限二期 §9.1）==========
// 契约见 docs/后台功能权限研发方案_20261129.md §9.1、§9.2、§9.3.1。
// 职责：合并原「用户管理」与「权限管理」为单一入口，含四个子页：
//   1) 用户：搜索账号、查看状态/已分配角色/有效权限与来源（含仓位对比、发布持仓标杆、模拟沙盘教师），
//      按操作者权限分别开放角色分配、启停、重置密码与删号。
//   2) 角色：内置角色查看/复制，自定义角色新建/编辑/复制/停用/重启用，保存与启停前强制执行影响预览。
//   3) 功能权限：按动作反查角色、账号与授权来源。
//   4) 授权记录：查看角色定义/成员分配/启停/标杆撤回/课堂接管审计，并提供失管模拟沙盘课堂接管。
// 边界：所有权限裁决与版本/预览摘要校验均在服务端执行；本视图仅通过 window.siteApi 交互。
var accessState = {
  tab: 'users', // users | roles | permissions | audit
  roles: [],
  permissions: {},
  assignablePermissions: [],
  ownerRole: 'role.site_owner',
  members: { total: 0, list: [], limit: 20, offset: 0, search: '' },
  reversePermission: 'benchmark.publish',
  auditList: [],
  classrooms: { items: [], total: 0 },
  roleEditor: null,
  loading: false,
};

function accessEscape(value) {
  return typeof escapeHtml === 'function' ? escapeHtml(value) : String(value == null ? '' : value);
}

function accessHas(perm) {
  return typeof adminCanPermission === 'function' ? adminCanPermission(perm) : false;
}

function accessPermissionMeta(code) {
  return (accessState.permissions && accessState.permissions[code]) || { feature: '其他', scope: 'admin', label: '后台操作权限' };
}

function accessPermissionLabel(code) {
  var meta = accessPermissionMeta(code);
  if (meta && meta.label && /[\u4e00-\u9fa5]/.test(meta.label)) return meta.label;
  return (meta && meta.feature ? (meta.feature + '权限') : '功能操作权限');
}

var ACCESS_VISIBILITY_LABELS = {
  public: '完全公开',
  semi_public: '半公开',
  private: '不公开'
};

var ACCESS_CLASSROOM_STATUS_LABELS = {
  lobby: '准备大厅',
  configuring: '配置中',
  open: '交易进行中',
  running: '进行中',
  active: '进行中',
  paused: '已暂停',
  locked: '已封盘',
  revealed: '已揭晓',
  settled: '已结算',
  ended: '已结束',
  closed: '已关闭',
  archived: '已归档'
};

function accessAuditActionText(action) {
  if (typeof window.adminAuditActionLabel === 'function') return window.adminAuditActionLabel(action);
  var raw = String(action || '');
  if (/[\u4e00-\u9fa5]/.test(raw)) return raw;
  return '授权变更操作';
}

function accessFormatTime(ts) {
  if (!ts) return '—';
  return typeof fmtTime === 'function' ? fmtTime(ts) : String(ts).slice(0, 19).replace('T', ' ');
}

function accessAvailableTabs() {
  var tabs = [];
  if (accessHas('access.manage') || accessHas('users.read') || accessHas('users.status')
      || accessHas('users.reset_password') || accessHas('users.delete')) {
    tabs.push({ id: 'users', label: '用户' });
  }
  if (accessHas('access.manage')) {
    tabs.push({ id: 'roles', label: '角色' });
    tabs.push({ id: 'permissions', label: '功能权限' });
    tabs.push({ id: 'audit', label: '授权记录' });
  }
  return tabs;
}

async function renderAccess() {
  var el = document.getElementById('view-access');
  if (!el) return;
  var tabs = accessAvailableTabs();
  if (!tabs.length) {
    el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>当前账号没有用户或权限管理授权</div>';
    return;
  }
  if (!tabs.some(function (t) { return t.id === accessState.tab; })) {
    accessState.tab = tabs[0].id;
  }
  el.innerHTML = '<div class="admin-placeholder"><div class="icon">⏳</div>加载用户与权限数据...</div>';

  try {
    var canAccessManage = accessHas('access.manage');
    var tasks = [];
    if (canAccessManage) {
      tasks.push(window.siteApi.get('/api/admin/access/roles?include_inactive=1'));
    } else {
      tasks.push(Promise.resolve({ ok: true, payload: { roles: [], permissions: {}, assignablePermissions: [] } }));
    }

    if (accessState.tab === 'users') {
      var qs = 'limit=' + accessState.members.limit + '&offset=' + accessState.members.offset
        + (accessState.members.search ? '&search=' + encodeURIComponent(accessState.members.search) : '');
      tasks.push(window.siteApi.get(canAccessManage ? ('/api/admin/access/members?' + qs) : ('/api/admin/users?' + qs)));
    } else if (accessState.tab === 'audit' && canAccessManage) {
      tasks.push(window.siteApi.get('/api/admin/access/audit?limit=80'));
      tasks.push(window.siteApi.get('/api/admin/access/classrooms?page=1&pageSize=30'));
    }

    var results = await Promise.all(tasks);
    var rolesRes = results[0];
    if (canAccessManage && !rolesRes.ok) {
      el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>'
        + (rolesRes.status === 403 ? '没有权限管理授权' : '加载角色失败，请刷新') + '</div>';
      return;
    }
    if (canAccessManage) {
      accessState.roles = rolesRes.payload.roles || [];
      accessState.permissions = rolesRes.payload.permissions || {};
      accessState.assignablePermissions = rolesRes.payload.assignablePermissions || [];
      accessState.ownerRole = rolesRes.payload.ownerRole || 'role.site_owner';
    }

    if (accessState.tab === 'users' && results[1]) {
      if (!results[1].ok) {
        el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载用户列表失败（' + results[1].status + '）</div>';
        return;
      }
      accessState.members = Object.assign(accessState.members, results[1].payload);
    } else if (accessState.tab === 'audit' && canAccessManage) {
      accessState.auditList = (results[1] && results[1].ok && results[1].payload.list) || [];
      accessState.classrooms = (results[2] && results[2].ok && results[2].payload) || { items: [], total: 0 };
    }

    paintAccessView(tabs);
  } catch (e) {
    el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载失败，请刷新重试</div>';
  }
}

function paintAccessView(tabs) {
  var el = document.getElementById('view-access');
  if (!el) return;
  var tabBar = '<div class="admin-segmented" role="tablist" aria-label="账号与权限子页">' +
    tabs.map(function (t) {
      var active = t.id === accessState.tab;
      return '<button type="button" role="tab" aria-selected="' + (active ? 'true' : 'false') + '" ' +
        'class="admin-seg-btn' + (active ? ' active' : '') + '" data-access-tab="' + t.id + '">' +
        accessEscape(t.label) + '</button>';
    }).join('') +
  '</div>';

  var content = '';
  if (accessState.tab === 'users') content = accessUsersTabHtml();
  else if (accessState.tab === 'roles') content = accessRolesTabHtml();
  else if (accessState.tab === 'permissions') content = accessPermissionsTabHtml();
  else if (accessState.tab === 'audit') content = accessAuditTabHtml();

  el.innerHTML = tabBar + content;
  bindAccessEvents(el);
}

function bindAccessEvents(el) {
  el.querySelectorAll('[data-access-tab]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      accessState.tab = btn.getAttribute('data-access-tab');
      accessState.roleEditor = null;
      renderAccess();
    });
  });

  if (accessState.tab === 'users') {
    var searchInput = document.getElementById('access-members-search');
    if (searchInput) {
      searchInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          accessState.members.search = searchInput.value.trim();
          accessState.members.offset = 0;
          renderAccess();
        }
      });
    }
    el.querySelectorAll('[data-access-action]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var act = btn.getAttribute('data-access-action');
        var uname = btn.getAttribute('data-username') || '';
        if (act === 'search') {
          var inp = document.getElementById('access-members-search');
          accessState.members.search = inp ? inp.value.trim() : '';
          accessState.members.offset = 0;
          renderAccess();
        } else if (act === 'reset') {
          accessState.members.search = '';
          accessState.members.offset = 0;
          renderAccess();
        } else if (act === 'detail') {
          openAccessMemberDetail(uname);
        } else if (act === 'assign') {
          openAccessAssign(uname);
        } else if (act === 'toggle-status') {
          var nextStatus = btn.getAttribute('data-next-status');
          handleAccessUserStatus(uname, nextStatus);
        } else if (act === 'reset-password') {
          openAccessResetPassword(uname);
        } else if (act === 'delete-user') {
          handleAccessDeleteUser(uname);
        }
      });
    });
    paintMembersPager();
  } else if (accessState.tab === 'roles') {
    if (accessState.roleEditor) {
      bindRoleEditorEvents(el);
    } else {
      el.querySelectorAll('[data-role-action]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var act = btn.getAttribute('data-role-action');
          var code = btn.getAttribute('data-role-code') || '';
          if (act === 'create') openCustomRoleEditor(null);
          else if (act === 'edit') openCustomRoleEditor(code);
          else if (act === 'clone') openCloneRoleModal(code);
          else if (act === 'toggle') openToggleRolePreview(code, btn.getAttribute('data-next-active') === '1');
        });
      });
    }
  } else if (accessState.tab === 'permissions') {
    var sel = document.getElementById('access-reverse-select');
    if (sel) {
      sel.value = accessState.reversePermission || sel.value;
      sel.addEventListener('change', function () {
        accessState.reversePermission = sel.value;
        renderReverseResult();
      });
    }
    var btn = el.querySelector('[data-access="reverse"]');
    if (btn) {
      btn.addEventListener('click', function () {
        if (sel) accessState.reversePermission = sel.value;
        renderReverseResult();
      });
    }
    renderReverseResult();
  } else if (accessState.tab === 'audit') {
    el.querySelectorAll('[data-handover-id]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openClassroomHandoverModal(
          btn.getAttribute('data-handover-id'),
          btn.getAttribute('data-handover-title') || '',
          btn.getAttribute('data-handover-owner') || ''
        );
      });
    });
  }
}

// ---------- 子页 1：用户 ----------
function accessUsersTabHtml() {
  var list = accessState.members.list || [];
  var roleNames = {};
  accessState.roles.forEach(function (r) { roleNames[r.code] = r.name; });
  var currentUser = (typeof adminProfile === 'object' && adminProfile && adminProfile.username) || '';
  var canAssign = accessHas('access.manage');
  var canStatus = accessHas('users.status');
  var canPwd = accessHas('users.reset_password');
  var canDel = accessHas('users.delete');

  var rows = list.length ? list.map(function (m) {
    var activeRoles = m.roles || [];
    var inactiveRoles = m.inactive_roles || [];
    var expiredRoles = m.expired_roles || [];
    var roleExps = m.role_expirations || {};
    var perms = m.permissions || [];
    var roleTags = activeRoles.map(function (code) {
      var isOwner = code === accessState.ownerRole;
      var expTxt = roleExps[code] && typeof membershipDateStr === 'function' ? (' · 至 ' + membershipDateStr(roleExps[code])) : '';
      return '<span class="tag ' + (isOwner ? 'tag-a' : 'tag-ok') + '">' + accessEscape((roleNames[code] || code) + expTxt) + '</span>';
    }).concat(expiredRoles.map(function (code) {
      return '<span class="tag tag-over">' + accessEscape((roleNames[code] || code) + '（已过期）') + '</span>';
    })).concat(inactiveRoles.map(function (code) {
      return '<span class="tag">' + accessEscape((roleNames[code] || code) + '（已停用）') + '</span>';
    })).join(' ') || '<span class="tag">普通用户</span>';

    var frontTags = [];
    if (perms.indexOf('benchmark.view') >= 0) frontTags.push('<span class="tag tag-ok">仓位对比</span>');
    if (perms.indexOf('benchmark.publish') >= 0) frontTags.push('<span class="tag tag-a">发布标杆</span>');
    if (perms.indexOf('classroom.teach') >= 0) frontTags.push('<span class="tag tag-ok">沙盘教师</span>');
    if (perms.indexOf('notes.write_own') >= 0) frontTags.push('<span class="tag">投资笔记</span>');
    if (perms.indexOf('research.write_own') >= 0) frontTags.push('<span class="tag">研究讨论</span>');

    var disabled = m.status && m.status !== 'active';
    var self = m.username === currentUser;
    var ops = [];
    if (canAssign) {
      ops.push('<button type="button" class="btn btn-sm btn-outline" data-access-action="detail" data-username="' + accessEscape(m.username) + '">权限详情</button>');
      ops.push('<button type="button" class="btn btn-sm btn-primary" data-access-action="assign" data-username="' + accessEscape(m.username) + '">分配角色</button>');
    }
    if (canStatus) {
      ops.push('<button type="button" class="btn btn-sm btn-outline" data-access-action="toggle-status" data-username="' + accessEscape(m.username) + '" data-next-status="' + (disabled ? 'active' : 'disabled') + '"' + (self && !disabled ? ' disabled' : '') + '>' + (disabled ? '启用' : '停用') + '</button>');
    }
    if (canPwd) {
      ops.push('<button type="button" class="btn btn-sm btn-outline" data-access-action="reset-password" data-username="' + accessEscape(m.username) + '">重置密码</button>');
    }
    if (canDel) {
      ops.push('<button type="button" class="btn btn-sm btn-danger" data-access-action="delete-user" data-username="' + accessEscape(m.username) + '"' + (self ? ' disabled' : '') + '>删除</button>');
    }

    return '<tr>' +
      '<td><strong>' + accessEscape(m.username) + '</strong>' + (disabled ? ' <span class="tag tag-over">已禁用</span>' : '') +
        (m.nickname ? '<div class="sub">昵称：' + accessEscape(m.nickname) + '</div>' : '') +
        (m.phone ? '<div class="sub">手机：' + accessEscape(m.phone) + '</div>' : '') +
        (m.email ? '<div class="sub">' + accessEscape(m.email) + '</div>' : '') + '</td>' +
      '<td>' + roleTags + '</td>' +
      '<td>' + (frontTags.join(' ') || '<span class="sub">普通用户范围</span>') + '</td>' +
      '<td class="biz-table-nowrap">' + (ops.join(' ') || '<span class="sub">只读</span>') + '</td>' +
    '</tr>';
  }).join('') : '<tr><td colspan="4" class="biz-table-state-cell">没有匹配的账号</td></tr>';

  return '<div class="filter-bar">' +
    '<input id="access-members-search" placeholder="搜索登录账号 / 昵称 / 手机号" value="' + accessEscape(accessState.members.search) + '" class="u-input-sm">' +
    '<button type="button" class="btn btn-primary btn-sm" data-access-action="search">搜索</button>' +
    '<button type="button" class="btn btn-outline btn-sm" data-access-action="reset">重置</button>' +
  '</div>' +
  '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
    '<thead><tr><th>登录账号</th><th>已分配角色</th><th>前台关键授权</th><th>操作</th></tr></thead>' +
    '<tbody>' + rows + '</tbody>' +
  '</table></div>' +
  '<div class="earnings-pager" id="access-members-pager"></div>';
}

function paintMembersPager() {
  var el = document.getElementById('access-members-pager');
  if (!el) return;
  var total = Number(accessState.members.total || 0);
  var limit = Number(accessState.members.limit || 20);
  var offset = Number(accessState.members.offset || 0);
  var page = Math.floor(offset / limit) + 1;
  var pages = Math.max(Math.ceil(total / limit), 1);
  el.innerHTML = '<span>共 ' + total + ' 个账号 · 第 ' + page + '/' + pages + ' 页</span>' +
    '<span>' +
      '<button type="button" class="btn btn-sm btn-outline" data-pager="prev"' + (offset <= 0 ? ' disabled' : '') + '>上一页</button> ' +
      '<button type="button" class="btn btn-sm btn-outline" data-pager="next"' + (offset + limit >= total ? ' disabled' : '') + '>下一页</button>' +
    '</span>';
  el.querySelectorAll('[data-pager]').forEach(function (node) {
    node.addEventListener('click', function () {
      if (node.getAttribute('data-pager') === 'prev') accessState.members.offset = Math.max(offset - limit, 0);
      else accessState.members.offset = offset + limit;
      renderAccess();
    });
  });
}

async function openAccessMemberDetail(username) {
  var res = await window.siteApi.get('/api/admin/access/members/' + encodeURIComponent(username));
  if (!res.ok) {
    if (typeof showToast === 'function') showToast((res.payload && res.payload.error) || '读取账号详情失败');
    return;
  }
  var d = res.payload;
  var sources = d.permissionSources || {};
  var permRows = (d.permissions || []).map(function (code) {
    var meta = accessPermissionMeta(code);
    var from = (sources[code] || []).map(function (s) {
      return accessEscape(s.roleName) + (s.source === 'bootstrap' ? '（引导）' : '');
    }).join('、');
    return '<tr>' +
      '<td><span class="tag ' + (meta.scope === 'frontend' ? 'tag-ok' : 'tag-a') + '">' + (meta.scope === 'frontend' ? '前台' : '后台') + '</span> ' + accessEscape(meta.feature) + '</td>' +
      '<td title="' + accessEscape(code) + '"><strong>' + accessEscape(accessPermissionLabel(code)) + '</strong></td>' +
      '<td>' + (from || '—') + '</td>' +
    '</tr>';
  }).join('') || '<tr><td colspan="3" class="biz-table-state-cell">当前账号仅拥有普通用户基础范围，无附加角色权限</td></tr>';

  var highlight = '<div class="u-tip-box">' +
    '仓位对比：<b>' + ((d.permissions || []).indexOf('benchmark.view') >= 0 ? '已授权' : '未授权') + '</b> · ' +
    '发布持仓标杆：<b>' + ((d.permissions || []).indexOf('benchmark.publish') >= 0 ? '已授权' : '未授权') + '</b> · ' +
    '模拟沙盘教师：<b>' + ((d.permissions || []).indexOf('classroom.teach') >= 0 ? '已授权' : '未授权') + '</b>' +
    ((d.roles || []).indexOf(accessState.ownerRole) >= 0 ? '<br>个人行为轨迹：<b>' + ((d.permissions || []).indexOf('analytics.journey_read') >= 0 && (d.permissions || []).indexOf('analytics.read') >= 0 ? '已同时具备轨迹与数据看板权限' : '需同时持有「查看个人行为轨迹」与「查看网站数据看板」权限') + '</b>' : '') +
  '</div>';

  openAdminModal('账号有效权限与来源：' + username,
    highlight +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>模块</th><th>有效权限</th><th>来源角色</th></tr></thead>' +
      '<tbody>' + permRows + '</tbody>' +
    '</table></div>',
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">关闭</button>',
    { wide: true }
  );
}

async function openAccessAssign(username) {
  var res = await window.siteApi.get('/api/admin/access/members/' + encodeURIComponent(username));
  if (!res.ok) {
    if (typeof showToast === 'function') showToast((res.payload && res.payload.error) || '读取账号角色失败');
    return;
  }
  var detail = res.payload;
  var owned = {};
  (detail.roles || []).forEach(function (code) { owned[code] = true; });
  var roleVersions = {};
  var activeRoles = accessState.roles.filter(function (r) { return r.is_active !== false; });
  var boxes = activeRoles.map(function (r) {
    roleVersions[r.code] = r.config_version;
    return '<label data-style="display:flex;gap:8px;align-items:flex-start;padding:8px 0;min-height:44px;">' +
      '<input type="checkbox" value="' + accessEscape(r.code) + '"' + (owned[r.code] ? ' checked' : '') + '>' +
      '<span><strong>' + accessEscape(r.name) + '</strong> ' +
        '<span class="tag">' + (r.kind === 'custom' ? '自定义' : '内置') + '</span>' +
        '<div class="sub">' + accessEscape(r.description || '') + '</div></span>' +
      '</label>';
  }).join('');

  openAdminModal('分配角色：' + username,
    '<div class="sub">角色变更即时生效且保留账号当前登录会话；失去最后一个「发布持仓标杆」权限时将同步撤回已公开标杆。</div>' +
    '<div id="access-assign-box">' + boxes + '</div>',
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="access-assign-save-btn">保存分配</button>',
    { wide: true }
  );
  var saveBtn = document.getElementById('access-assign-save-btn');
  if (saveBtn) {
    saveBtn.addEventListener('click', async function () {
      var picked = Array.from(document.querySelectorAll('#access-assign-box input[type=checkbox]:checked'))
        .map(function (n) { return n.value; });
      var pickedVersions = {};
      picked.forEach(function (c) { if (roleVersions[c] !== undefined) pickedVersions[c] = roleVersions[c]; });
      var out = await window.siteApi.put(
        '/api/admin/access/members/' + encodeURIComponent(username) + '/roles',
        { roleCodes: picked, expectedVersion: detail.config_version, expectedRoleVersions: pickedVersions }
      );
      if (out.status === 409) {
        closeAdminModal();
        showToast((out.payload && out.payload.error) || '授权配置已被修改，请刷新核对后再保存');
        return renderAccess();
      }
      if (!out.ok) {
        showToast((out.payload && out.payload.error) || '保存失败');
        return;
      }
      closeAdminModal();
      var privCnt = (out.payload && out.payload.privatizedBenchmarks && out.payload.privatizedBenchmarks.length) || 0;
      showToast('角色已保存' + (privCnt ? '（已同步撤回 ' + privCnt + ' 个公开标杆）' : ''));
      renderAccess();
      if (window.SiteSession && typeof window.SiteSession.refreshProfile === 'function') {
        window.SiteSession.refreshProfile({ reason: 'access-member-roles-saved' });
      }
    });
  }
}

async function handleAccessUserStatus(username, nextStatus) {
  var tip = nextStatus === 'disabled'
    ? '确定停用账号「' + username + '」？停用后该账号登录态将立即失效，已公开标杆将同步撤回。'
    : '确定重新启用账号「' + username + '」？';
  if (typeof window.projectConfirm === 'function') {
    var ok = await window.projectConfirm(tip, { title: '账号状态变更确认' });
    if (!ok) return;
  }
  var r = await window.siteApi.post('/api/admin/users/' + encodeURIComponent(username) + '/status', { status: nextStatus });
  if (!r.ok) { showToast((r.payload && r.payload.error) || '操作失败'); return; }
  showToast(nextStatus === 'disabled' ? '账号已停用' : '账号已启用');
  renderAccess();
}

function openAccessResetPassword(username) {
  openAdminModal('重置密码：' + username,
    '<div class="form-group"><label for="access-reset-pwd-input">新密码（至少 6 位）</label>' +
    '<input type="text" id="access-reset-pwd-input" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="输入新密码" class="u-input ui-secret-input"></div>',
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="access-reset-pwd-save">确认重置</button>'
  );
  var btn = document.getElementById('access-reset-pwd-save');
  if (btn) {
    btn.addEventListener('click', async function () {
      var pwd = (document.getElementById('access-reset-pwd-input') || {}).value || '';
      if (pwd.length < 6) { showToast('新密码至少 6 位'); return; }
      var r = await window.siteApi.post('/api/admin/users/' + encodeURIComponent(username) + '/password', { password: pwd });
      if (!r.ok) { showToast((r.payload && r.payload.error) || '重置密码失败'); return; }
      closeAdminModal();
      showToast('密码已重置，该账号旧登录会话已失效');
    });
  }
}

async function handleAccessDeleteUser(username) {
  if (typeof window.projectConfirm === 'function') {
    var ok = await window.projectConfirm('确定永久删除账号「' + username + '」及其全部持仓与公开标杆？此操作不可撤销。', { title: '删除账号确认' });
    if (!ok) return;
  }
  var r = await window.siteApi.del('/api/admin/users/' + encodeURIComponent(username));
  if (!r.ok) { showToast((r.payload && r.payload.error) || '删除账号失败'); return; }
  showToast('账号已删除');
  renderAccess();
}

// ---------- 子页 2：角色（内置 + 自定义角色新建/复制/编辑/启停 + 保存前影响预览）----------
function accessRolesTabHtml() {
  if (accessState.roleEditor) {
    return accessRoleEditorPanelHtml(accessState.roleEditor);
  }
  var rows = accessState.roles.map(function (r) {
    var isCustom = r.kind === 'custom';
    var active = r.is_active !== false;
    var permBadges = (r.permissions || []).map(function (code) {
      var meta = accessPermissionMeta(code);
      return '<span class="tag ' + (meta.scope === 'frontend' ? 'tag-ok' : '') + '" title="' + accessEscape(code) + '">' +
        accessEscape(accessPermissionLabel(code)) + '</span>';
    }).join(' ') || '<span class="sub">无附加权限</span>';

    var actions = [
      '<button type="button" class="btn btn-sm btn-outline" data-role-action="clone" data-role-code="' + accessEscape(r.code) + '">复制</button>',
    ];
    if (isCustom) {
      actions.push('<button type="button" class="btn btn-sm btn-primary" data-role-action="edit" data-role-code="' + accessEscape(r.code) + '">编辑</button>');
      actions.push('<button type="button" class="btn btn-sm ' + (active ? 'btn-danger' : 'btn-outline') + '" data-role-action="toggle" data-role-code="' + accessEscape(r.code) + '" data-next-active="' + (active ? '0' : '1') + '">' + (active ? '停用' : '重新启用') + '</button>');
    }
    return '<tr>' +
      '<td title="' + accessEscape(r.code) + '"><strong>' + accessEscape(r.name) + '</strong> ' +
        '<span class="tag ' + (isCustom ? 'tag-a' : '') + '">' + (isCustom ? '自定义' : '内置') + '</span> ' +
        (!active ? '<span class="tag tag-over">已停用</span>' : '') +
        '<div class="sub">绑定 ' + Number(r.member_count || 0) + ' 人 · 第 ' + accessEscape(r.config_version || '1') + ' 版</div>' +
      '</td>' +
      '<td>' + accessEscape(r.description || '') + '</td>' +
      '<td>' + permBadges + '</td>' +
      '<td class="biz-table-nowrap">' + actions.join(' ') + '</td>' +
    '</tr>';
  }).join('');

  var canJourneyJump = accessHas('analytics.read') && accessHas('analytics.journey_read') && (typeof adminProfile === 'object' && adminProfile && Array.isArray(adminProfile.roles) && adminProfile.roles.indexOf(accessState.ownerRole) >= 0);
  return '<div class="filter-bar">' +
    '<button type="button" class="btn btn-primary btn-sm" data-role-action="create">+ 新建自定义角色</button>' +
    (canJourneyJump ? '<button type="button" class="btn btn-outline btn-sm" data-act="adminOpenAnalyticsFilter" data-arg1="journey" data-arg2="">前往数据分析 · 用户行为轨迹</button>' : '') +
    '<span class="sub">内置角色不可直接修改，可复制为自定义角色；受保护权限（授权管理、全站群发、个人行为轨迹）不可加入自定义角色。个人行为轨迹仅限「网站所有者」且同时持有网站数据看板查看权限时访问。</span>' +
  '</div>' +
  '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
    '<thead><tr><th>角色</th><th>说明</th><th>包含动作</th><th>操作</th></tr></thead>' +
    '<tbody>' + (rows || '<tr><td colspan="4" class="biz-table-state-cell">暂无角色</td></tr>') + '</tbody>' +
  '</table></div>';
}

function buildAssignablePermissionGroupsHtml(selectedPerms) {
  var selected = {};
  (selectedPerms || []).forEach(function (c) { selected[c] = true; });
  var groups = {};
  accessState.assignablePermissions.forEach(function (code) {
    var meta = accessPermissionMeta(code);
    var groupKey = (meta.scope === 'frontend' ? '【前台】' : '【后台】') + meta.feature;
    if (!groups[groupKey]) groups[groupKey] = [];
    groups[groupKey].push({ code: code, meta: meta });
  });
  return '<div class="role-editor-perm-grid">' + Object.keys(groups).map(function (groupKey) {
    var items = groups[groupKey].map(function (item) {
      return '<label class="role-editor-perm-item" title="' + accessEscape(item.code) + '">' +
        '<input type="checkbox" value="' + accessEscape(item.code) + '"' + (selected[item.code] ? ' checked' : '') + '>' +
        '<span><strong>' + accessEscape(accessPermissionLabel(item.code)) + '</strong></span>' +
      '</label>';
    }).join('');
    return '<div class="role-editor-perm-group">' +
      '<div class="role-editor-perm-group-title">' + accessEscape(groupKey) + '</div>' + items +
    '</div>';
  }).join('') + '</div>';
}

function accessRoleEditorPanelHtml(editor) {
  var isEdit = editor.mode === 'edit' && !!editor.roleCode;
  var title = isEdit ? ('编辑自定义角色：' + editor.name) : '新建自定义角色';
  return '<div class="role-editor-panel">' +
    '<div class="role-editor-head">' +
      '<div>' +
        '<h3 class="role-editor-title">' + accessEscape(title) + '</h3>' +
        '<div class="sub">仅勾选前台能力时不会开放管理后台入口；受保护权限（授权管理、全站群发）不可加入自定义角色。</div>' +
      '</div>' +
      '<button type="button" class="btn btn-outline btn-sm" id="role-edit-back">返回角色列表</button>' +
    '</div>' +
    '<div class="role-editor-fields">' +
      '<div class="form-group"><label for="role-edit-name">角色名称</label>' +
        '<input id="role-edit-name" type="text" value="' + accessEscape(editor.name || '') + '" placeholder="如：研究协作者 / 标杆发布者"></div>' +
      '<div class="form-group"><label for="role-edit-desc">角色说明</label>' +
        '<input id="role-edit-desc" type="text" value="' + accessEscape(editor.description || '') + '" placeholder="简述该角色的适用职责"></div>' +
    '</div>' +
    '<div class="form-group">' +
      '<label>勾选可执行动作（已按前台/后台与模块分组铺开）</label>' +
      '<div id="role-edit-perms">' +
        buildAssignablePermissionGroupsHtml(editor.permissions || []) +
      '</div>' +
    '</div>' +
    '<div class="role-editor-actions">' +
      '<button type="button" class="btn btn-outline" id="role-edit-cancel">取消</button>' +
      '<button type="button" class="btn btn-primary" id="role-edit-submit">' + (isEdit ? '下一步：预览影响' : '创建角色') + '</button>' +
    '</div>' +
  '</div>';
}

function openCustomRoleEditor(roleCode) {
  var existing = roleCode ? accessState.roles.find(function (r) { return r.code === roleCode; }) : null;
  accessState.roleEditor = {
    mode: existing ? 'edit' : 'create',
    roleCode: existing ? existing.code : null,
    name: existing ? existing.name : '',
    description: existing ? (existing.description || '') : '',
    permissions: existing ? (existing.permissions || []).slice() : [],
  };
  paintAccessView(accessAvailableTabs());
}

function bindRoleEditorEvents(el) {
  var editor = accessState.roleEditor;
  if (!editor) return;
  var existing = editor.roleCode ? accessState.roles.find(function (r) { return r.code === editor.roleCode; }) : null;
  var closeEditor = function () {
    accessState.roleEditor = null;
    paintAccessView(accessAvailableTabs());
  };
  var backBtn = el.querySelector('#role-edit-back');
  if (backBtn) backBtn.addEventListener('click', closeEditor);
  var cancelBtn = el.querySelector('#role-edit-cancel');
  if (cancelBtn) cancelBtn.addEventListener('click', closeEditor);

  var btn = el.querySelector('#role-edit-submit');
  if (!btn) return;
  btn.addEventListener('click', async function () {
    var name = (document.getElementById('role-edit-name') || {}).value.trim();
    var description = (document.getElementById('role-edit-desc') || {}).value.trim();
    var permissions = Array.from(document.querySelectorAll('#role-edit-perms input[type=checkbox]:checked'))
      .map(function (n) { return n.value; });
    editor.name = name;
    editor.description = description;
    editor.permissions = permissions;
    if (name.length < 2) { showToast('角色名称至少 2 个字符'); return; }
    if (!existing) {
      var created = await window.siteApi.post('/api/admin/access/roles', {
        name: name, description: description, permissions: permissions,
      });
      if (!created.ok) { showToast((created.payload && created.payload.error) || '创建失败'); return; }
      accessState.roleEditor = null;
      showToast('自定义角色已创建');
      renderAccess();
      return;
    }
    var previewRes = await window.siteApi.post('/api/admin/access/roles/' + encodeURIComponent(existing.code) + '/preview', {
      permissions: permissions,
    });
    if (!previewRes.ok) { showToast((previewRes.payload && previewRes.payload.error) || '生成影响预览失败'); return; }
    openRoleImpactConfirmModal({
      mode: 'update',
      role: existing,
      name: name,
      description: description,
      permissions: permissions,
      impact: previewRes.payload,
    });
  });
}

function openCloneRoleModal(sourceCode) {
  var source = accessState.roles.find(function (r) { return r.code === sourceCode; });
  if (!source) return;
  openAdminModal('复制角色为自定义角色：' + source.name,
    '<div class="form-row"><label>新角色名称</label>' +
      '<input id="role-clone-name" type="text" value="' + accessEscape(source.name + '（副本）') + '" data-style="width:100%;padding:8px;font-size:16px;"></div>' +
    '<div class="form-row"><label>新角色说明</label>' +
      '<input id="role-clone-desc" type="text" value="' + accessEscape(source.description || '') + '" data-style="width:100%;padding:8px;font-size:16px;"></div>' +
    '<div class="sub">复制时自动过滤受保护的所有者专属动作，创建后可继续按需增减权限。</div>',
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="role-clone-save">确认复制</button>'
  );
  var btn = document.getElementById('role-clone-save');
  if (btn) {
    btn.addEventListener('click', async function () {
      var name = (document.getElementById('role-clone-name') || {}).value.trim();
      var description = (document.getElementById('role-clone-desc') || {}).value.trim();
      var r = await window.siteApi.post('/api/admin/access/roles/' + encodeURIComponent(sourceCode) + '/clone', {
        name: name, description: description,
      });
      if (!r.ok) { showToast((r.payload && r.payload.error) || '复制失败'); return; }
      closeAdminModal();
      showToast('已复制为自定义角色');
      renderAccess();
    });
  }
}

async function openToggleRolePreview(code, nextIsActive) {
  var role = accessState.roles.find(function (r) { return r.code === code; });
  if (!role) return;
  var previewRes = await window.siteApi.post('/api/admin/access/roles/' + encodeURIComponent(code) + '/preview', {
    isActive: nextIsActive,
  });
  if (!previewRes.ok) { showToast((previewRes.payload && previewRes.payload.error) || '生成影响预览失败'); return; }
  openRoleImpactConfirmModal({
    mode: 'toggle',
    role: role,
    isActive: nextIsActive,
    impact: previewRes.payload,
  });
}

function openRoleImpactConfirmModal(ctx) {
  var imp = ctx.impact || {};
  var members = imp.affectedMembers || [];
  var benchmarks = imp.affectedBenchmarks || [];
  var classrooms = imp.affectedClassrooms || [];

  var memberRows = members.length ? members.map(function (m) {
    return '<tr>' +
      '<td><strong>' + accessEscape(m.username) + '</strong></td>' +
      '<td>' + (m.gained.length ? m.gained.map(function (c) { return '<span class="tag tag-ok" title="' + accessEscape(c) + '">新增：' + accessEscape(accessPermissionLabel(c)) + '</span>'; }).join(' ') : '—') + '</td>' +
      '<td>' + (m.lost.length ? m.lost.map(function (c) { return '<span class="tag tag-over" title="' + accessEscape(c) + '">移除：' + accessEscape(accessPermissionLabel(c)) + '</span>'; }).join(' ') : '—') + '</td>' +
    '</tr>';
  }).join('') : '<tr><td colspan="3" class="biz-table-state-cell">本次变更不会改变任何成员的最终有效权限并集（其他角色已覆盖或暂无绑定成员）</td></tr>';

  var benchNotice = benchmarks.length
    ? '<div class="u-tip-box"><strong>受影响的已发布持仓标杆（将同步撤回为不公开）：</strong>' +
        benchmarks.map(function (b) {
          var visLabel = ACCESS_VISIBILITY_LABELS[b.position_visibility] || '已公开';
          return accessEscape(b.username + ' · ' + b.account_name + '（' + visLabel + '）');
        }).join('、') +
      '</div>'
    : '';
  var classNotice = classrooms.length
    ? '<div class="u-tip-box"><strong>受影响的模拟沙盘课堂（原负责教师将立即退出教师通道）：</strong>' +
        classrooms.map(function (c) { return accessEscape(c.classroom_code + ' ' + c.title + '（' + c.owner_username + '）'); }).join('、') +
      '</div>'
    : '';

  var heading = ctx.mode === 'toggle'
    ? ((ctx.isActive ? '确认重新启用角色：' : '确认停用角色：') + ctx.role.name)
    : ('确认保存角色变更：' + ctx.name);

  openAdminModal(heading,
    '<div class="sub">共绑定 ' + Number(imp.boundMemberCount || 0) + ' 个账号，本次影响 ' + members.length + ' 个账号的实际有效权限（已合并其他有效角色）。</div>' +
    benchNotice + classNotice +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>受影响账号</th><th>将获得权限</th><th>将失去权限</th></tr></thead>' +
      '<tbody>' + memberRows + '</tbody>' +
    '</table></div>',
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="role-impact-confirm-btn">确认提交</button>',
    { wide: true }
  );

  var btn = document.getElementById('role-impact-confirm-btn');
  if (!btn) return;
  btn.addEventListener('click', async function () {
    var out;
    if (ctx.mode === 'toggle') {
      out = await window.siteApi.post('/api/admin/access/roles/' + encodeURIComponent(ctx.role.code) + '/toggle', {
        isActive: ctx.isActive,
        expectedVersion: imp.roleConfigVersion,
        expectedPreviewDigest: imp.previewDigest,
      });
    } else {
      out = await window.siteApi.put('/api/admin/access/roles/' + encodeURIComponent(ctx.role.code), {
        name: ctx.name,
        description: ctx.description,
        permissions: ctx.permissions,
        expectedVersion: imp.roleConfigVersion,
        expectedPreviewDigest: imp.previewDigest,
      });
    }
    if (out.status === 409) {
      closeAdminModal();
      showToast((out.payload && out.payload.error) || '授权状态已变化，预览结果已过期，请刷新后重新预览');
      return renderAccess();
    }
    if (!out.ok) {
      showToast((out.payload && out.payload.error) || '提交失败');
      return;
    }
    closeAdminModal();
    if (ctx.mode === 'update') accessState.roleEditor = null;
    showToast(ctx.mode === 'toggle' ? (ctx.isActive ? '角色已重新启用' : '角色已停用（成员绑定已保留）') : '角色变更已保存');
    renderAccess();
    if (window.SiteSession && typeof window.SiteSession.refreshProfile === 'function') {
      window.SiteSession.refreshProfile({ reason: 'access-role-saved' });
    }
  });
}

// ---------- 子页 3：功能权限反查 ----------
function accessPermissionsTabHtml() {
  var options = Object.keys(accessState.permissions).map(function (code) {
    var meta = accessPermissionMeta(code);
    return '<option value="' + accessEscape(code) + '">' +
      accessEscape((meta.scope === 'frontend' ? '【前台】' : '【后台】') + meta.feature + ' · ' + accessPermissionLabel(code)) +
    '</option>';
  }).join('');
  return '<div class="filter-bar">' +
    '<select id="access-reverse-select" class="u-input-sm">' +
      options + '</select>' +
    '<button type="button" class="btn btn-primary btn-sm" data-access="reverse">反查</button>' +
  '</div>' +
  '<div id="access-reverse-result" class="sub">选择任意功能动作，反查拥有该权限的角色、登录账号与授权来源。</div>';
}

function renderReverseResult() {
  var el = document.getElementById('access-reverse-result');
  if (!el) return;
  var code = accessState.reversePermission;
  if (!code) return;
  window.siteApi.get('/api/admin/access/reverse?permission=' + encodeURIComponent(code)).then(function (res) {
    if (!res.ok) { el.textContent = '反查失败：' + ((res.payload && res.payload.error) || res.status); return; }
    var meta = accessPermissionMeta(code);
    var roles = (res.payload.roles || []).map(function (r) {
      return '<span class="tag ' + (r.kind === 'custom' ? 'tag-a' : 'tag-ok') + '">' + accessEscape(r.name) + '</span>';
    }).join(' ') || '<span class="sub">无</span>';
    var memberRows = (res.payload.members || []).map(function (m) {
      return '<tr>' +
        '<td>' + accessEscape(m.username) + (m.status !== 'active' ? ' <span class="tag tag-over">已禁用</span>' : '') + '</td>' +
        '<td title="' + accessEscape(m.role_code || '') + '">' + accessEscape(m.role_name || '已分配角色') + '</td>' +
        '<td>' + (m.source === 'bootstrap' ? '系统初始授权' : '后台手动分配') + '</td>' +
      '</tr>';
    }).join('') || '<tr><td colspan="3" class="biz-table-state-cell">当前没有任何账号拥有该权限</td></tr>';

    el.innerHTML =
      '<div class="u-tip-box" title="' + accessEscape(code) + '"><strong>' + accessEscape(accessPermissionLabel(code)) + '</strong>（' +
        (meta.scope === 'frontend' ? '前台能力' : '后台能力') + ' · ' + accessEscape(meta.feature) + '）' +
        '<div class="sub">关联角色：' + roles + '</div></div>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
        '<thead><tr><th>获权账号</th><th>来源角色</th><th>授权方式</th></tr></thead>' +
        '<tbody>' + memberRows + '</tbody>' +
      '</table></div>';
  });
}

// ---------- 子页 4：授权记录与失管课堂接管 ----------
function accessAuditTabHtml() {
  var auditRows = (accessState.auditList || []).map(function (a) {
    return '<tr>' +
      '<td class="biz-table-nowrap">' + accessEscape(accessFormatTime(a.created_at)) + '</td>' +
      '<td>' + accessEscape(a.actor) + '</td>' +
      '<td><span class="tag" title="' + accessEscape(a.action || '') + '">' + accessEscape(accessAuditActionText(a.action)) + '</span></td>' +
      '<td>' + accessEscape(a.target) + '</td>' +
      '<td class="biz-table-note-cell biz-table-note-cell--320">' + accessEscape(a.detail) + '</td>' +
    '</tr>';
  }).join('') || '<tr><td colspan="5" class="biz-table-state-cell">暂无授权记录</td></tr>';

  var classroomRows = ((accessState.classrooms && accessState.classrooms.items) || []).map(function (c) {
    var stKey = String(c.status || '').toLowerCase();
    var stLabel = ACCESS_CLASSROOM_STATUS_LABELS[stKey] || (c.status || '—');
    return '<tr>' +
      '<td><strong>' + accessEscape(c.classroom_code) + '</strong></td>' +
      '<td>' + accessEscape(c.title) + '</td>' +
      '<td>' + accessEscape(c.created_by_username || '—') + '</td>' +
      '<td><strong>' + accessEscape(c.owner_username || c.created_by_username || '—') + '</strong></td>' +
      '<td><span class="tag">' + accessEscape(stLabel) + '</span></td>' +
      '<td class="biz-table-nowrap">' +
        '<button type="button" class="btn btn-sm btn-outline" data-handover-id="' + accessEscape(c.classroom_id) + '" ' +
          'data-handover-title="' + accessEscape(c.title) + '" ' +
          'data-handover-owner="' + accessEscape(c.owner_username || c.created_by_username || '') + '">移交负责教师</button>' +
      '</td>' +
    '</tr>';
  }).join('') || '<tr><td colspan="6" class="biz-table-state-cell">暂无模拟沙盘课堂</td></tr>';

  return '<h3 class="admin-section-title">授权与角色变更记录</h3>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>目标</th><th>详情</th></tr></thead>' +
      '<tbody>' + auditRows + '</tbody>' +
    '</table></div>' +
    '<h3 class="admin-section-title">模拟沙盘失管课堂接管</h3>' +
    '<div class="sub">站点所有者可将失管课堂移交给其他具备「模拟沙盘教师」权限的有效账号；原创建记录永久保留，原负责人的教师实时通道立即关闭。</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>场次码</th><th>标题</th><th>原创建人</th><th>当前负责教师</th><th>状态</th><th>操作</th></tr></thead>' +
      '<tbody>' + classroomRows + '</tbody>' +
    '</table></div>';
}

function openClassroomHandoverModal(classroomId, title, currentOwner) {
  openAdminModal('移交课堂负责教师：' + title,
    '<div class="sub">当前负责教师：<strong>' + accessEscape(currentOwner) + '</strong></div>' +
    '<div class="form-group u-mt-10"><label for="handover-target-user">接管教师登录账号（须为有效账号且拥有「模拟沙盘教师」权限）</label>' +
      '<input id="handover-target-user" type="text" placeholder="输入目标教师用户名" class="u-input"></div>' +
    '<div class="form-group"><label for="handover-reason">接管原因（写入不可篡改授权审计）</label>' +
      '<input id="handover-reason" type="text" placeholder="如：原讲师离任，移交助教接管" class="u-input"></div>',
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="handover-confirm-btn">确认移交</button>'
  );
  var btn = document.getElementById('handover-confirm-btn');
  if (btn) {
    btn.addEventListener('click', async function () {
      var targetUsername = (document.getElementById('handover-target-user') || {}).value.trim();
      var reason = (document.getElementById('handover-reason') || {}).value.trim();
      if (!targetUsername || !reason) { showToast('请填写接管教师账号和原因'); return; }
      var r = await window.siteApi.post('/api/admin/access/classrooms/' + encodeURIComponent(classroomId) + '/handover', {
        targetUsername: targetUsername, reason: reason,
      });
      if (!r.ok) { showToast((r.payload && r.payload.error) || '课堂接管失败'); return; }
      closeAdminModal();
      showToast('课堂已移交给 ' + targetUsername);
      renderAccess();
    });
  }
}

// 撤权后自动重绘：请求层刷新权限成功后派发该事件
window.addEventListener('site:permission-refreshed', function () {
  if (typeof applyMenuPermissions === 'function') applyMenuPermissions();
  var view = document.getElementById('view-access');
  if (view && view.classList.contains('active') && accessAvailableTabs().length) {
    renderAccess();
  }
});

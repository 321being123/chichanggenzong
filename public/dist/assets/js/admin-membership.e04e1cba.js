// ========== 后台一级菜单「社群会员」视图（2026-12-01 独立菜单拆分）==========
// 职责：年度群登记链接 / 单人免审激活码管理、微信扫码图生成、待核对列表搜索、
// 粘贴已缴费手机号一键匹配勾选、批量通过/驳回/误批撤回与已通过名单 CSV 导出。
var membershipAdminState = {
  batches: [],
  defaultRoleCode: 'custom.paid_member',
  defaultExpiresDate: '',
  claims: { total: 0, list: [] },
  filterBatchId: '',
  filterStatus: 'pending',
  filterSearch: '',
  selectedIds: {},
  showInactiveBatches: false,
};

function membershipEsc(v) {
  return typeof escapeHtml === 'function' ? escapeHtml(v) : String(v == null ? '' : v);
}

function membershipDateStr(ts) {
  if (!ts) return '—';
  var d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts).slice(0, 10);
  var parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  var m = {};
  parts.forEach(function (p) { m[p.type] = p.value; });
  return m.year + '-' + m.month + '-' + m.day;
}

function membershipStatusTag(status) {
  if (status === 'approved') return '<span class="tag tag-ok">已通过</span>';
  if (status === 'pending') return '<span class="tag tag-a">待核对</span>';
  if (status === 'rejected') return '<span class="tag tag-over">已驳回</span>';
  if (status === 'revoked') return '<span class="tag">已撤回</span>';
  return '<span class="tag">' + membershipEsc(status) + '</span>';
}

async function renderAdminMembership() {
  var el = document.getElementById('view-membership');
  if (!el) return;
  if (typeof adminCanPermission === 'function' && !adminCanPermission('access.manage')) {
    el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>当前账号没有社群会员管理授权</div>';
    return;
  }
  el.innerHTML = '<div class="admin-placeholder"><div class="icon">⏳</div>加载社群会员数据...</div>';
  try {
    await loadMembershipAdminData();
    el.innerHTML = membershipAdminTabHtml();
    bindMembershipAdminEvents(el);
  } catch (e) {
    el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载社群会员数据失败，请刷新重试</div>';
  }
}

function membershipRefreshView() {
  if (document.getElementById('view-membership')) {
    return renderAdminMembership();
  }
  if (typeof renderAccess === 'function') return renderAccess();
}

window.adminMembershipPreparePendingFilter = function () {
  membershipAdminState.filterStatus = 'pending';
  membershipAdminState.filterBatchId = '';
  membershipAdminState.filterSearch = '';
  membershipAdminState.selectedIds = {};
};

async function loadMembershipAdminData() {
  var qs = 'limit=100&offset=0'
    + (membershipAdminState.filterBatchId ? '&batchId=' + encodeURIComponent(membershipAdminState.filterBatchId) : '')
    + (membershipAdminState.filterStatus ? '&status=' + encodeURIComponent(membershipAdminState.filterStatus) : '')
    + (membershipAdminState.filterSearch ? '&search=' + encodeURIComponent(membershipAdminState.filterSearch) : '');
  var results = await Promise.all([
    window.siteApi.get('/api/admin/access/membership/batches'),
    window.siteApi.get('/api/admin/access/membership/claims?' + qs),
  ]);
  if (results[0] && results[0].ok) {
    membershipAdminState.batches = results[0].payload.list || [];
    membershipAdminState.defaultRoleCode = results[0].payload.defaultRoleCode || 'custom.paid_member';
    membershipAdminState.defaultExpiresDate = results[0].payload.defaultExpiresDate || '';
    syncMembershipSidebarBadge(membershipAdminState.batches);
  }
  if (results[1] && results[1].ok) {
    membershipAdminState.claims = results[1].payload || { total: 0, list: [] };
  }
  membershipAdminState.selectedIds = {};
}

// 线上反馈 #231：每次加载或审批/驳回/撤回后立即同步左侧「社群会员」角标（仅统计需审批批次的待核对人数，0 则隐藏）
function syncMembershipSidebarBadge(batches) {
  var list = Array.isArray(batches) ? batches : [];
  var pending = list.reduce(function (sum, b) {
    return sum + (b && b.require_approval !== false ? Number(b.pending_count || 0) : 0);
  }, 0);
  if (typeof window.adminPaintSidebarBadges === 'function') {
    var last = window.__adminLastBadges || { badges: {}, jobsOverview: null };
    var nextBadges = Object.assign({}, last.badges || {}, { membership: pending });
    window.adminPaintSidebarBadges(nextBadges, last.jobsOverview || null);
  }
}

function membershipAdminTabHtml() {
  var batches = membershipAdminState.batches || [];
  var activeBatches = batches.filter(function (b) { return b && b.is_active !== false; });
  var inactiveCount = batches.length - activeBatches.length;
  var visibleBatches = (membershipAdminState.showInactiveBatches || !activeBatches.length) ? batches : activeBatches;
  var claims = (membershipAdminState.claims && membershipAdminState.claims.list) || [];

  var batchRows = visibleBatches.length ? visibleBatches.map(function (b) {
    var modeTag = b.require_approval ? '<span class="tag tag-a">需核对</span>' : '<span class="tag tag-ok">免审即通</span>';
    var activeTag = b.is_active ? '<span class="tag tag-ok">启用中</span>' : '<span class="tag">已停用</span>';
    var joinUrl = window.location.origin + '/join.html?code=' + encodeURIComponent(b.batch_code);
    var roleDisplay = b.role_name || (b.role_code === 'custom.paid_member' ? '付费社群会员' : '社群会员角色');
    return '<tr>' +
      '<td><strong>' + membershipEsc(b.title) + '</strong><div class="sub">' + membershipEsc(roleDisplay) + '</div></td>' +
      '<td>' + modeTag + ' ' + activeTag + '</td>' +
      '<td>' + membershipEsc(membershipDateStr(b.membership_expires_at)) + '</td>' +
      '<td>' + Number(b.claimed_count || 0) + ' / ' + Number(b.max_uses || 0) +
        '<div class="sub">待核 ' + Number(b.pending_count || 0) + ' · 已过 ' + Number(b.approved_count || 0) + '</div></td>' +
      '<td>' + membershipEsc(membershipDateStr(b.link_expires_at)) + '</td>' +
      '<td class="biz-table-nowrap">' +
        '<button type="button" class="btn btn-sm btn-primary" data-ms-act="copy" data-url="' + membershipEsc(joinUrl) + '">复制链接</button> ' +
        '<button type="button" class="btn btn-sm btn-outline" data-ms-act="qr" data-id="' + membershipEsc(b.id) + '" data-title="' + membershipEsc(b.title) + '">二维码</button> ' +
        '<button type="button" class="btn btn-sm btn-outline" data-ms-act="toggle-batch" data-id="' + membershipEsc(b.id) + '" data-ver="' + membershipEsc(b.config_version) + '" data-next="' + (b.is_active ? '0' : '1') + '">' + (b.is_active ? '停用' : '启用') + '</button>' +
      '</td>' +
    '</tr>';
  }).join('') : '<tr><td colspan="6" class="biz-table-state-cell">尚未创建会员登记批次，点击上方按钮新建</td></tr>';

  var batchOptions = '<option value="">全部批次</option>' + batches.map(function (b) {
    var sel = String(membershipAdminState.filterBatchId) === String(b.id) ? ' selected' : '';
    return '<option value="' + membershipEsc(b.id) + '"' + sel + '>' + membershipEsc(b.title) + '</option>';
  }).join('');

  var claimRows = claims.length ? claims.map(function (c) {
    var isPending = c.status === 'pending';
    var isApproved = c.status === 'approved';
    var dupUsers = c.duplicate_phone_usernames || [];
    var dupHint = dupUsers.length
      ? '<div class="sub"><span class="tag tag-over">同号关联: ' + membershipEsc(dupUsers.join('、')) + '</span></div>'
      : '';
    var ops = [];
    if (isPending) {
      ops.push('<button type="button" class="btn btn-sm btn-primary" data-ms-act="approve-one" data-id="' + membershipEsc(c.id) + '">通过</button>');
      ops.push('<button type="button" class="btn btn-sm btn-outline" data-ms-act="reject-one" data-id="' + membershipEsc(c.id) + '">驳回</button>');
    } else if (isApproved) {
      ops.push('<button type="button" class="btn btn-sm btn-danger" data-ms-act="revoke-one" data-id="' + membershipEsc(c.id) + '" data-user="' + membershipEsc(c.username) + '">撤回</button>');
    }
    return '<tr>' +
      '<td>' + (isPending
        ? '<input type="checkbox" class="ms-claim-chk" data-claim-id="' + membershipEsc(c.id) + '" data-phone="' + membershipEsc(c.submitted_phone) + '">'
        : '') + '</td>' +
      '<td><strong>' + membershipEsc(c.submitted_nickname) + '</strong><div class="sub">' + membershipEsc(c.batch_title || '') + '</div></td>' +
      '<td>' + membershipEsc(c.submitted_phone) + dupHint + '</td>' +
      '<td>' + membershipEsc(c.username) + '<div class="sub">' + (c.registration_mode === 'new_user' ? '新注册' : '老号续期') + '</div></td>' +
      '<td>' + membershipStatusTag(c.status) + (c.granted_expires_at ? '<div class="sub">至 ' + membershipEsc(membershipDateStr(c.granted_expires_at)) + '</div>' : '') + '</td>' +
      '<td>' + membershipEsc(membershipDateStr(c.created_at)) + '</td>' +
      '<td class="biz-table-nowrap">' + (ops.join(' ') || '<span class="sub">—</span>') + '</td>' +
    '</tr>';
  }).join('') : '<tr><td colspan="7" class="biz-table-state-cell">当前筛选条件下暂无登记记录</td></tr>';

  var inactiveToggleBtn = (inactiveCount > 0 && activeBatches.length > 0)
    ? ('<button type="button" class="btn btn-ghost btn-sm u-ml-auto" data-ms-act="toggle-show-inactive">' +
        (membershipAdminState.showInactiveBatches ? ('收起已停用批次（' + inactiveCount + '）') : ('显示已停用批次（' + inactiveCount + '）')) +
      '</button>')
    : '';

  return '<div class="filter-bar">' +
    '<button type="button" class="btn btn-primary btn-sm" data-ms-act="new-group-batch">+ 新建年度群登记链接</button>' +
    '<button type="button" class="btn btn-outline btn-sm" data-ms-act="new-single-batch">+ 生成单人免审激活链接</button>' +
    '<button type="button" class="btn btn-outline btn-sm" data-ms-act="export-csv">导出已通过名单（表格）</button>' +
    inactiveToggleBtn +
  '</div>' +
  '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
    '<thead><tr><th>登记批次</th><th>模式与状态</th><th>会员到期日</th><th>已登记 / 上限</th><th>链接截止</th><th>操作</th></tr></thead>' +
    '<tbody>' + batchRows + '</tbody>' +
  '</table></div>' +
  '<div class="filter-bar">' +
    '<select id="ms-filter-batch">' + batchOptions + '</select>' +
    '<select id="ms-filter-status">' +
      '<option value="pending"' + (membershipAdminState.filterStatus === 'pending' ? ' selected' : '') + '>待核对</option>' +
      '<option value="approved"' + (membershipAdminState.filterStatus === 'approved' ? ' selected' : '') + '>已通过</option>' +
      '<option value="rejected"' + (membershipAdminState.filterStatus === 'rejected' ? ' selected' : '') + '>已驳回</option>' +
      '<option value="revoked"' + (membershipAdminState.filterStatus === 'revoked' ? ' selected' : '') + '>已撤回</option>' +
      '<option value="all"' + (membershipAdminState.filterStatus === 'all' ? ' selected' : '') + '>全部状态</option>' +
    '</select>' +
    '<input id="ms-filter-search" placeholder="搜索手机号 / 群昵称 / 账号" value="' + membershipEsc(membershipAdminState.filterSearch) + '">' +
    '<button type="button" class="btn btn-primary btn-sm" data-ms-act="search-claims">查询</button>' +
    '<button type="button" class="btn btn-outline btn-sm" data-ms-act="match-phones">粘贴手机号批量勾选</button>' +
    '<button type="button" class="btn btn-primary btn-sm" data-ms-act="approve-selected">批量通过已勾选</button>' +
  '</div>' +
  '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
    '<thead><tr><th><input type="checkbox" id="ms-select-all" aria-label="全选待核对"></th><th>微信群昵称</th><th>手机号</th><th>登录账号</th><th>状态</th><th>提交日期</th><th>操作</th></tr></thead>' +
    '<tbody>' + claimRows + '</tbody>' +
  '</table></div>';
}

function bindMembershipAdminEvents(el) {
  var selectAll = document.getElementById('ms-select-all');
  if (selectAll) {
    selectAll.addEventListener('change', function () {
      el.querySelectorAll('.ms-claim-chk').forEach(function (chk) {
        chk.checked = selectAll.checked;
        var id = chk.getAttribute('data-claim-id');
        if (selectAll.checked) membershipAdminState.selectedIds[id] = true;
        else delete membershipAdminState.selectedIds[id];
      });
    });
  }
  el.querySelectorAll('.ms-claim-chk').forEach(function (chk) {
    chk.addEventListener('change', function () {
      var id = chk.getAttribute('data-claim-id');
      if (chk.checked) membershipAdminState.selectedIds[id] = true;
      else delete membershipAdminState.selectedIds[id];
    });
  });

  var batchSel = document.getElementById('ms-filter-batch');
  if (batchSel) {
    batchSel.addEventListener('change', function () {
      membershipAdminState.filterBatchId = batchSel.value;
      membershipRefreshView();
    });
  }
  var statusSel = document.getElementById('ms-filter-status');
  if (statusSel) {
    statusSel.addEventListener('change', function () {
      membershipAdminState.filterStatus = statusSel.value;
      membershipRefreshView();
    });
  }

  var searchInp = document.getElementById('ms-filter-search');
  if (searchInp) {
    searchInp.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        membershipAdminState.filterSearch = searchInp.value.trim();
        membershipRefreshView();
      }
    });
  }

  el.querySelectorAll('[data-ms-act]').forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var act = btn.getAttribute('data-ms-act');
      if (act === 'toggle-show-inactive') {
        membershipAdminState.showInactiveBatches = !membershipAdminState.showInactiveBatches;
        el.innerHTML = membershipAdminTabHtml();
        bindMembershipAdminEvents(el);
        return;
      }
      if (act === 'new-group-batch') {
        openCreateMembershipBatchModal(true);
      } else if (act === 'new-single-batch') {
        openCreateMembershipBatchModal(false);
      } else if (act === 'copy') {
        var url = btn.getAttribute('data-url') || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(function () { showToast('已复制登记链接'); }).catch(function () { showToast(url); });
        } else {
          showToast(url);
        }
      } else if (act === 'qr') {
        openMembershipQrModal(btn.getAttribute('data-id'), btn.getAttribute('data-title') || '');
      } else if (act === 'toggle-batch') {
        var r = await window.siteApi.patch('/api/admin/access/membership/batches/' + encodeURIComponent(btn.getAttribute('data-id')), {
          isActive: btn.getAttribute('data-next') === '1',
          expectedVersion: btn.getAttribute('data-ver'),
        });
        if (!r.ok) return showToast((r.payload && r.payload.error) || '操作失败');
        showToast('批次状态已更新');
        membershipRefreshView();
      } else if (act === 'search-claims') {
        var inp = document.getElementById('ms-filter-search');
        membershipAdminState.filterSearch = inp ? inp.value.trim() : '';
        membershipRefreshView();
      } else if (act === 'match-phones') {
        openMatchPhonesModal(el);
      } else if (act === 'approve-selected') {
        var ids = Object.keys(membershipAdminState.selectedIds);
        if (!ids.length) return showToast('请先勾选待核对记录');
        var ar = await window.siteApi.post('/api/admin/access/membership/claims/approve', { claimIds: ids });
        if (!ar.ok) return showToast((ar.payload && ar.payload.error) || '批量通过失败');
        showToast('已通过 ' + ((ar.payload.approved && ar.payload.approved.length) || 0) + ' 人');
        membershipRefreshView();
      } else if (act === 'approve-one') {
        var r1 = await window.siteApi.post('/api/admin/access/membership/claims/approve', { claimIds: [btn.getAttribute('data-id')] });
        if (!r1.ok) return showToast((r1.payload && r1.payload.error) || '通过失败');
        showToast('已核对通过并开通会员');
        membershipRefreshView();
      } else if (act === 'reject-one') {
        var r2 = await window.siteApi.post('/api/admin/access/membership/claims/' + encodeURIComponent(btn.getAttribute('data-id')) + '/reject', { reviewNote: '核对未通过' });
        if (!r2.ok) return showToast((r2.payload && r2.payload.error) || '驳回失败');
        showToast('已驳回');
        membershipRefreshView();
      } else if (act === 'revoke-one') {
        var ok = typeof adminConfirm === 'function'
          ? await adminConfirm('确认撤回「' + (btn.getAttribute('data-user') || '') + '」的本次会员开通？撤回后将恢复其原角色状态。')
          : true;
        if (!ok) return;
        var r3 = await window.siteApi.post('/api/admin/access/membership/claims/' + encodeURIComponent(btn.getAttribute('data-id')) + '/revoke', { reviewNote: '后台人工撤回' });
        if (!r3.ok) return showToast((r3.payload && r3.payload.error) || '撤回失败');
        showToast('已撤回并恢复原授权');
        membershipRefreshView();
      } else if (act === 'export-csv') {
        var urlCsv = '/api/admin/access/membership/claims/export' + (membershipAdminState.filterBatchId ? '?batchId=' + encodeURIComponent(membershipAdminState.filterBatchId) : '');
        window.location.href = api(urlCsv);
      }
    });
  });
}

function openCreateMembershipBatchModal(requireApproval) {
  var defaultExp = membershipAdminState.defaultExpiresDate || '';
  var defaultTitle = requireApproval
    ? (defaultExp.slice(0, 4) ? (Number(defaultExp.slice(0, 4)) - 1) + '年度付费社群会员登记' : '年度付费社群会员登记')
    : '单人付费会员激活码';
  var html = '<div class="form-group"><label>批次名称</label><input id="ms-new-title" value="' + membershipEsc(defaultTitle) + '" maxlength="80"></div>' +
    '<div class="form-group"><label>会员统一到期日（上海时区当日 23:59:59 失效）</label><input id="ms-new-exp" type="date" value="' + membershipEsc(defaultExp) + '"></div>' +
    '<div class="form-group"><label>名额上限</label><input id="ms-new-max" type="number" min="1" max="10000" value="' + (requireApproval ? '500' : '1') + '"></div>' +
    '<div class="form-group"><label>链接开放天数（1~90 天）</label><input id="ms-new-days" type="number" min="1" max="90" value="' + (requireApproval ? '14' : '7') + '"></div>';
  openAdminModal(
    requireApproval ? '新建年度群登记链接（需后台核对）' : '生成单人免审激活链接（提交即通）',
    html,
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="ms-create-confirm">生成链接</button>'
  );
  var saveBtn = document.getElementById('ms-create-confirm');
  if (saveBtn) {
    saveBtn.addEventListener('click', async function () {
      var res = await window.siteApi.post('/api/admin/access/membership/batches', {
        title: (document.getElementById('ms-new-title').value || '').trim(),
        roleCode: membershipAdminState.defaultRoleCode || 'custom.paid_member',
        membershipExpiresDate: document.getElementById('ms-new-exp').value,
        requireApproval: requireApproval,
        maxUses: parseInt(document.getElementById('ms-new-max').value, 10) || (requireApproval ? 500 : 1),
        linkValidDays: parseInt(document.getElementById('ms-new-days').value, 10) || 14,
      });
      if (!res.ok) return showToast((res.payload && res.payload.error) || '创建失败');
      closeAdminModal();
      showToast('已生成登记链接');
      membershipRefreshView();
    });
  }
}

async function openMembershipQrModal(batchId, title) {
  var r = await window.siteApi.get('/api/admin/access/membership/batches/' + encodeURIComponent(batchId) + '/qrcode');
  if (!r.ok) return showToast((r.payload && r.payload.error) || '生成二维码失败');
  var body = '<div class="u-ta-center">' +
    '<p class="sub">' + membershipEsc(title) + '</p>' +
    '<img src="' + membershipEsc(r.payload.dataUrl) + '" alt="会员登记二维码">' +
    '<div class="form-group"><input type="text" readonly class="share-manual-text" value="' + membershipEsc(r.payload.url) + '"></div>' +
  '</div>';
  openAdminModal('微信群登记二维码', body, '<button type="button" class="btn btn-primary" data-act="closeAdminModal">关闭</button>');
}

function openMatchPhonesModal(containerEl) {
  var body = '<div class="form-group"><label>粘贴已缴费手机号（每行一个，或逗号/空格分隔）</label>' +
    '<textarea id="ms-match-input" rows="6" placeholder="13800138000&#10;13900139000"></textarea></div>';
  openAdminModal(
    '按已缴费手机号自动勾选',
    body,
    '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button type="button" class="btn btn-primary" id="ms-match-apply">自动勾选匹配项</button>'
  );
  var btn = document.getElementById('ms-match-apply');
  if (btn) {
    btn.addEventListener('click', function () {
      var raw = (document.getElementById('ms-match-input').value || '');
      var matches = raw.match(/1[3-9]\d{9}/g) || [];
      var set = {};
      matches.forEach(function (p) { set[p] = true; });
      var hit = 0;
      containerEl.querySelectorAll('.ms-claim-chk').forEach(function (chk) {
        var phone = chk.getAttribute('data-phone') || '';
        var id = chk.getAttribute('data-claim-id');
        if (set[phone]) {
          chk.checked = true;
          membershipAdminState.selectedIds[id] = true;
          hit += 1;
        }
      });
      closeAdminModal();
      showToast('已自动勾选 ' + hit + ' 条匹配待核对记录');
    });
  }
}

window.addEventListener('site:permission-refreshed', function () {
  var view = document.getElementById('view-membership');
  if (view && view.classList.contains('active')) {
    renderAdminMembership();
  }
});

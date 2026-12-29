// 管理后台全局参数、节假日、数据运维、AI 模型、知识运营与套利审核视图（2026-12-28 Item 11 拆分自 public/js/admin.js）
// ====== 全局参数 ======
function renderSettings() {
  const el = document.getElementById('view-settings'); if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="spinner u-mx-auto-12" ></div>加载中...</div>';
  window.adminLoadSettings();
}
function adminPaintSettings(data) {
  const el = document.getElementById('view-settings'); if (el) renderSettingsTabs(el, data);
}
function adminPaintSettingsError() {
  const el = document.getElementById('view-settings'); if (el) el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载失败</div>';
}

function renderSettingsTabs(el, s) {
  const o = s.register_open === '1' ? 'checked' : '', e = s.require_email === '1' ? 'checked' : '';
  const coursesPublic = s.courses_public === '1' ? 'checked' : '';
  const apiSettings = s.external_apis && s.external_apis.tushare || {};
  const apiPrimary = apiSettings.primary || {}, apiBackup = apiSettings.backup || {};
  const apiTests = apiSettings.test_results || {};
  const apiMode = ['auto', 'primary', 'backup'].indexOf(apiSettings.mode) >= 0 ? apiSettings.mode : 'auto';
  const apiSwitch = apiSettings.last_switch || null;
  const modeLabel = apiMode === 'primary' ? '固定使用主密钥' : apiMode === 'backup' ? '固定使用备用密钥' : '主备自动切换';
  const option = function (value, label) { return '<option value="' + value + '"' + (apiMode === value ? ' selected' : '') + '>' + label + '</option>'; };
  el.innerHTML = '<div class="admin-segmented" role="tablist">' +
    '<button type="button" class="admin-seg-btn settings-tab active" data-tab="site" data-act="switchSettingsTab" data-arg1="site">站点参数</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="market" data-act="switchSettingsTab" data-arg1="market">市场数据</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="models" data-act="switchSettingsTab" data-arg1="models">大模型配置</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="external-api" data-act="switchSettingsTab" data-arg1="external-api">外部数据源凭据</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="brokers" data-act="switchSettingsTab" data-arg1="brokers">券商管理</button>' +
    '<button type="button" class="admin-seg-btn settings-tab" data-tab="holidays" data-act="switchSettingsTab" data-arg1="holidays">休市日历</button></div>' +
    '<div class="settings-panel" data-panel="site"><div class="u-note u-mb-10">控制用户注册、邮箱验证与前台栏目展示；保存后即时生效。</div><div class="admin-settings-card">' +
    '<div class="u-flex-center u-mb-12"><input type="checkbox" id="set-register-open" ' + o + '><label for="set-register-open">开放新用户注册</label></div>' +
    '<div class="u-mb-12"><div class="u-note55 u-mb-6">注册邀请码</div><input id="set-register-code" value="' + escapeHtml(s.register_code || '') + '" placeholder="留空则无需邀请码" class="u-input-lg"></div>' +
    '<div class="u-flex-center u-mb-12"><input type="checkbox" id="set-require-email" ' + e + '><label for="set-require-email">注册时强制邮箱验证码校验</label></div>' +
    '<div class="u-flex-center u-mb-6"><input type="checkbox" id="set-courses-public" ' + coursesPublic + '><label for="set-courses-public">全站展示在线课程</label></div>' +
    '<div class="u-fs-12 u-c-muted u-mb-16">开启后，所有访客与注册用户均可在前台导航看到并浏览「在线课程」（单门课程的公开免费、登录免费、社群会员与白名单门槛仍照常生效）；关闭时仅对已授予在线课程权限的角色展示。</div>' +
    '<button class="btn btn-primary btn-sm" data-act="submitSettings">保存站点参数</button></div></div>' +
    '<div class="settings-panel" data-panel="market" hidden><div class="u-note u-mb-10">港股格雷厄姆指数采用美国十年期国债收益率作为无风险利率基准，由外部数据源每日自动同步。</div><div class="admin-settings-card">市场周期同步任务会在每个交易日自动拉取并更新该指标，无需手工导入文件。</div></div>' +
    '<div class="settings-panel" data-panel="models" hidden><div id="settings-models"></div></div>' +
    '<div class="settings-panel" data-panel="external-api" hidden><div class="u-note u-mb-10">统一管理外部行情与财务数据源的主备接口密钥。密钥加密保存在服务端，页面只显示掩码；留空表示保留原密钥。</div>' +
    '<div class="admin-settings-split">' +
      '<div class="admin-settings-card">' +
        '<div class="admin-settings-card-title">' + escapeHtml(apiSettings.label || 'Tushare Pro 数据源') + ' · 主备密钥配置</div>' +
        '<div class="admin-kv-grid">' +
          '<label for="set-tushare-primary">主接口密钥</label><div><input id="set-tushare-primary" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="' + (apiPrimary.configured ? '当前已配置：' + escapeHtml(apiPrimary.masked || '已配置') : '尚未配置') + '" class="u-input ui-secret-input"></div>' +
          '<label for="set-tushare-backup">备用接口密钥</label><div><input id="set-tushare-backup" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="' + (apiBackup.configured ? '当前已配置：' + escapeHtml(apiBackup.masked || '已配置') : '尚未配置') + '" class="u-input ui-secret-input"></div>' +
          '<label for="set-tushare-mode">运行模式</label><select id="set-tushare-mode" class="u-input">' + option('auto', '主备自动切换') + option('primary', '固定使用主密钥') + option('backup', '固定使用备用密钥') + '</select>' +
          '<label>切换通知</label><label class="u-flex-center u-gap-6"><input id="set-tushare-notify" type="checkbox" ' + (apiSettings.notify_on_switch !== false ? 'checked' : '') + '>主备切换时发送后台告警</label>' +
        '</div>' +
        '<div class="u-fs-12 u-c-muted u-mt-10">当前模式：' + modeLabel + (apiSwitch ? '；最近切换：' + escapeHtml(apiSwitch.switched_at || '') + '（' + escapeHtml(apiSwitch.reason || '') + '）' : '') + '</div>' +
        '<div class="filter-bar u-mt-12"><button class="btn btn-primary btn-sm" data-act="saveExternalApiSettings">保存数据源参数</button><button class="btn btn-outline btn-sm" data-act="switchExternalApiMode" data-arg1="tushare">手动应用当前模式</button></div>' +
      '</div>' +
      '<div class="admin-settings-card">' +
        '<div class="admin-settings-card-title">数据源连通性与权限测试</div>' +
        '<div class="u-fs-12 u-c-muted u-mb-10">选择业务接口测试指定密钥是否可用（测试不会自动切换主备）。注意：基础交易日历可用不代表高权限行情接口已开通，请按实际业务接口验证。</div>' +
        '<div class="filter-bar">' +
          '<label for="set-tushare-test-api">测试接口</label>' +
          '<select id="set-tushare-test-api" class="u-input-sm">' +
            '<option value="trade_cal">交易日历基础接口（trade_cal）</option>' +
            '<option value="rt_min">实时分钟行情接口（rt_min）</option>' +
            '<option value="new_share">新股发行接口（new_share）</option>' +
            '<option value="cb_daily">可转债日线接口（cb_daily）</option>' +
          '</select>' +
          '<button id="test-tushare-primary" class="btn btn-outline btn-sm" data-act="testExternalApiAvailability" data-arg1="tushare" data-arg2="primary">测试主密钥</button>' +
          '<button id="test-tushare-backup" class="btn btn-outline btn-sm" data-act="testExternalApiAvailability" data-arg1="tushare" data-arg2="backup">测试备用密钥</button>' +
          '<button id="test-tushare-current" class="btn btn-outline btn-sm" data-act="testExternalApiAvailability" data-arg1="tushare" data-arg2="current">测试当前生效密钥</button>' +
        '</div>' +
        '<div class="admin-test-grid">' + renderExternalApiTestResult(getLatestExternalApiTest(apiTests, 'primary'), '主密钥') + renderExternalApiTestResult(getLatestExternalApiTest(apiTests, 'backup'), '备用密钥') + '</div>' +
        renderExternalApiCircuits(apiSettings.circuits) +
      '</div>' +
    '</div>' +
    renderEndpointPolicyPanel(apiSettings.endpoint_policies) +
    '</div>';
  el.insertAdjacentHTML('beforeend', '<div class="settings-panel" data-panel="brokers" id="view-brokers" hidden></div><div class="settings-panel" data-panel="holidays" id="view-holidays" hidden></div>');
  switchSettingsTab(settingsTab);
}
const EXTERNAL_API_NAME_LABELS = {
  '*': '全部接口（默认）',
  trade_cal: '交易日历（trade_cal）',
  rt_min: '实时分钟行情（rt_min）',
  new_share: '新股发行（new_share）',
  cb_daily: '可转债日线（cb_daily）',
  cb_basic: '可转债基础信息（cb_basic）',
  daily: '股票日线（daily）',
  daily_basic: '每日估值指标（daily_basic）',
  us_tycr: '美债收益率（us_tycr）'
};
function formatExternalApiName(name) {
  const key = String(name || '*').trim() || '*';
  return EXTERNAL_API_NAME_LABELS[key] || key;
}
function formatEndpointPermissionLabel(status) {
  const key = String(status || 'unknown').trim().toLowerCase();
  return {
    granted: '已开通', available: '已开通', ok: '已开通', active: '已开通',
    denied: '无权限', forbidden: '无权限', unauthorized: '无权限',
    blocked: '已停用', circuit_open: '临时保护中', unknown: '待验证'
  }[key] || '待验证';
}
function renderExternalApiTestResult(result, label) {
  if (!result) return '<div class="admin-test-box u-c-muted">' + label + '：尚未测试</div>';
  const status = result.status === 'available' ? '可用' : result.status === 'not_configured' ? '未配置' : '不可用';
  const cls = result.ok ? 'u-c-good' : 'u-c-danger';
  const latency = result.latency_ms == null ? '' : ' · 耗时 ' + Number(result.latency_ms) + ' 毫秒';
  return '<div class="admin-test-box"><div>' + label + ' · ' + escapeHtml(formatExternalApiName(result.api_name || '未知接口')) + '：<strong class="' + cls + '">' + status + '</strong>' + latency + '</div><div class="u-c-muted u-mt-4 biz-table-break-all">' + escapeHtml(result.message || '') + (result.checked_at ? ' · ' + escapeHtml(result.checked_at) : '') + '</div>' + renderExternalApiReturnedData(result.returned_data) + '</div>';
}
function getLatestExternalApiTest(tests, role) {
  if (!tests) return null;
  if (tests[role] && tests[role].api_name) return tests[role];
  const values = Object.keys(tests).filter(function (key) { return key.indexOf(role + ':') === 0; }).map(function (key) { return tests[key]; }).filter(Boolean);
  values.sort(function (a, b) { return String(b.checked_at || '').localeCompare(String(a.checked_at || '')); });
  return values[0] || null;
}
function renderExternalApiCircuits(circuits) {
  if (!Array.isArray(circuits) || !circuits.length) return '<div class="u-fs-12 u-c-muted u-mt-10">当前没有触发临时保护（熔断）的接口。</div>';
  let html = '<div class="u-mt-12"><div class="u-fs-12 u-fw-600">当前触发保护的接口</div>';
  circuits.forEach(function (item) {
    const role = item.source_role === 'primary' ? '主密钥' : item.source_role === 'backup' ? '备用密钥' : (item.source_role || '默认凭据');
    const recovery = item.recover_at ? new Date(item.recover_at).toLocaleString('zh-CN', { hour12: false }) : '更换密钥配置后重新测试';
    const reason = translateJobText(item.detail || item.error_code || '上游接口返回异常');
    html += '<div class="admin-circuit-alert">' + escapeHtml(formatExternalApiName(item.api_name || '*')) + '：' + escapeHtml(role) + '暂停请求；原因：' + escapeHtml(reason) + '；预计恢复：' + escapeHtml(recovery) + '</div>';
  });
  return html + '</div>';
}
function renderExternalApiReturnedData(data) {
  if (!data || !Array.isArray(data.fields)) return '';
  const fields = data.fields.slice(0, 20), rows = Array.isArray(data.items) ? data.items.slice(0, 5) : [];
  let html = '<div class="u-mt-8 u-fs-12">接口返回数据预览：</div>';
  if (!fields.length) return html + '<div class="u-c-muted u-mt-4">0 个字段，0 行</div>';
  html += '<div class="biz-table-scroll u-mt-4" ><table class="biz-table biz-table--preview"><thead><tr>';
  fields.forEach(function (field) { html += '<th>' + escapeHtml(field) + '</th>'; });
  html += '</tr></thead><tbody>';
  rows.forEach(function (row) {
    html += '<tr>';
    fields.forEach(function (field, index) { const value = !row || row[index] == null ? '-' : row[index]; html += '<td>' + escapeHtml(String(value)) + '</td>'; });
    html += '</tr>';
  });
  html += '</tbody></table></div>';
  if (!rows.length) html += '<div class="u-c-muted u-mt-4">0 行</div>';
  if (data.truncated) html += '<div class="u-c-muted u-mt-4">仅展示前 5 行</div>';
  return html;
}
function renderEndpointPolicyPanel(policies) {
  const values = Array.isArray(policies) ? policies.filter(function (p) { return p.source_code === 'tushare'; }) : [];
  window.__externalEndpointPolicies = values;
  if (!values.length) return '<div class="admin-settings-card u-fs-12 u-c-muted">接口限流策略尚未初始化。</div>';
  let html = '<div class="admin-settings-card"><div class="admin-settings-card-title">接口限流与并发策略</div><div class="u-fs-12 u-c-muted u-mb-8">限额按“数据源 + 接口 + 主备密钥”独立计数；修改保存后即时生效。</div><div class="biz-table-scroll"><table class="biz-table biz-table--preview u-fs-12"><thead><tr><th>接口</th><th>凭据角色</th><th>开通状态</th><th>每分钟上限</th><th>每日上限</th><th>最大并发</th><th>最小间隔（毫秒）</th><th>启用</th></tr></thead><tbody>';
  values.forEach(function (p, index) {
    const roleLabel = p.credential_profile === 'primary' ? '主密钥' : p.credential_profile === 'backup' ? '备用密钥' : '公共通道';
    html += '<tr data-policy-index="' + index + '"><td title="' + escapeHtml(p.api_name || '*') + '">' + escapeHtml(formatExternalApiName(p.api_name || '*')) + '</td><td>' + roleLabel + '</td><td>' + escapeHtml(formatEndpointPermissionLabel(p.permission_status)) + '</td>';
    html += '<td><input data-policy-field="internal_per_minute_limit" value="' + (p.internal_per_minute_limit == null ? '' : p.internal_per_minute_limit) + '" class="u-w-62"></td><td><input data-policy-field="internal_daily_limit" value="' + (p.internal_daily_limit == null ? '' : p.internal_daily_limit) + '" class="u-w-62"></td><td><input data-policy-field="max_concurrency" value="' + (p.max_concurrency == null ? 1 : p.max_concurrency) + '" class="u-w-62"></td><td><input data-policy-field="min_interval_ms" value="' + (p.min_interval_ms == null ? 0 : p.min_interval_ms) + '" class="u-w-62"></td><td><input type="checkbox" data-policy-field="enabled" ' + (p.enabled !== false ? 'checked' : '') + '></td></tr>';
  });
  return html + '</tbody></table></div><button class="btn btn-primary btn-sm u-mt-10" data-act="saveEndpointPolicies">保存接口策略</button></div>';
}
async function saveEndpointPolicies() {
  const values = Array.isArray(window.__externalEndpointPolicies) ? window.__externalEndpointPolicies : [];
  const policies = values.map(function (p, index) {
    const row = document.querySelector('[data-policy-index="' + index + '"]');
    const copy = Object.assign({}, p);
    if (!row) return copy;
    row.querySelectorAll('[data-policy-field]').forEach(function (input) {
      const field = input.dataset.policyField;
      copy[field] = input.type === 'checkbox' ? input.checked : (input.value === '' ? null : Number(input.value));
    });
    return copy;
  });
  return window.adminSaveEndpointPolicies(policies);
}

function switchSettingsTab(tab) {
  settingsTab = tab;
  document.querySelectorAll('.settings-tab').forEach(function (button) {
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
  });
  document.querySelectorAll('.settings-panel').forEach(function (panel) { panel.hidden = panel.dataset.panel !== tab; });
  if (tab === 'models') { const target = document.getElementById('settings-models'); if (target && !target.dataset.loaded) { target.dataset.loaded = '1'; renderAimodels(target); } }
  if (tab === 'brokers' || tab === 'holidays') {
    const target = document.getElementById('view-' + tab);
    if (target && !target.innerHTML) {
      if (tab === 'brokers') renderBrokers();
      else renderHolidays();
    }
  }
}
async function saveExternalApiSettings() {
  const body = { external_api: { provider: 'tushare', primary_token: document.getElementById('set-tushare-primary').value || '', backup_token: document.getElementById('set-tushare-backup').value || '', mode: document.getElementById('set-tushare-mode').value, notify_on_switch: document.getElementById('set-tushare-notify').checked } };
  return window.adminSaveExternalApiSettings(body);
}

async function switchExternalApiMode(provider) {
  const mode = document.getElementById('set-tushare-mode').value;
  return window.adminApplyExternalApiMode(provider, mode);
}

function adminRestoreExternalTestButton(provider, role, text) {
  const button = document.getElementById('test-' + provider + '-' + role);
  if (button) { button.disabled = false; button.textContent = text; }
}
async function testExternalApiAvailability(provider, role) {
  const button = document.getElementById('test-' + provider + '-' + role);
  const originalText = button ? button.textContent : '';
  if (button) { button.disabled = true; button.textContent = '测试中...'; }
  const label = role === 'primary' ? '主' : role === 'backup' ? '备用' : '当前';
  const apiName = (document.getElementById('set-tushare-test-api') || {}).value || 'trade_cal';
  return window.adminTestExternalAvailability(provider, role, apiName, originalText);
}

async function submitSettings() {
  const coursesPublicEl = document.getElementById('set-courses-public');
  const body = {
    register_open: document.getElementById('set-register-open').checked,
    register_code: document.getElementById('set-register-code').value || '',
    require_email: document.getElementById('set-require-email').checked,
    courses_public: Boolean(coursesPublicEl && coursesPublicEl.checked),
  };
  return window.adminSubmitSettings(body);
}

// ====== 休市日历（日历视图）======
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtDate(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(d); }

function renderHolidays() {
  const el = document.getElementById('view-holidays'); if (!el) return;
  el.innerHTML = '<div class="admin-placeholder"><div class="spinner u-mx-auto-12" ></div>加载中...</div>';
  window.adminLoadHolidays();
}
function adminPaintHolidays(years) {
  const el = document.getElementById('view-holidays'); if (!el) return;
  if (!years.length) { el.innerHTML = '<div class="admin-placeholder">暂无休市数据</div>'; return; }
    let opts = ''; years.forEach(function (y) { opts += '<option value="' + y + '"' + (y === holidayYear ? ' selected' : '') + '>' + y + '年</option>'; });
    el.innerHTML =
      '<div class="filter-bar">' +
      '<select id="holiday-year" data-act="adminHolidayYearChange" data-use-value class="u-input-sm">' + opts + '</select>' +
       '<input id="holiday-new" type="date" class="u-input-sm">' +
       '<button class="btn btn-primary btn-sm" data-act="addHolidayByInput">添加休市日</button>' +
       '<button class="btn btn-outline btn-sm" data-act="saveHolidays">保存' + holidayYear + '年</button>' +
       '<button class="btn btn-info btn-sm" id="holiday-btn-sync" data-act="runJobHolidaySync">从交易所核对本年休市日</button>' +
       '<button class="btn btn-outline btn-sm" data-act="renderHolidays">刷新</button>' +
       '</div>' +
       '<div class="u-tip-box">休市日（法定节假日，不含周末）影响收盘数据抓取与交易日判断；修改即时生效，无需部署。可点击「从交易所核对本年休市日」立即同步，也可<b>点击日历格手动增删</b>：橙色=休市日（点它移除），空白格（点它添加），灰色=周末。</div>' +
      '<div id="holiday-calendar" class="holiday-calendar"></div>';
    renderHolidayCalendar();
}
function adminPaintHolidaysError() {
  const el = document.getElementById('view-holidays'); if (el) el.innerHTML = '<div class="admin-placeholder"><div class="icon">⚠️</div>加载失败</div>';
}

function renderHolidayCalendar() {
  const box = document.getElementById('holiday-calendar'); if (!box || !holidayEditSet) return;
  const y = parseInt(holidayYear, 10);
  const wd = ['日', '一', '二', '三', '四', '五', '六'];
  let html = '<div class="holiday-grid">';
  for (let m = 1; m <= 12; m++) {
    const startW = new Date(y, m - 1, 1).getDay();
    const days = new Date(y, m, 0).getDate();
    html += '<div class="holiday-month"><div class="holiday-month-title">' + y + '年' + m + '月</div>';
    html += '<div class="holiday-week">' + wd.map(function (w) { return '<span>' + w + '</span>'; }).join('') + '</div>';
    html += '<div class="holiday-days">';
    for (let i = 0; i < startW; i++) html += '<span class="holiday-cell empty"></span>';
    for (let d = 1; d <= days; d++) {
      const ds = fmtDate(y, m, d);
      const isH = holidayEditSet.has(ds);
      const wknd = (new Date(y, m - 1, d).getDay() === 0 || new Date(y, m - 1, d).getDay() === 6);
      const cls = 'holiday-cell' + (isH ? ' holiday-on' : '') + (wknd && !isH ? ' holiday-weekend' : '');
      const act = isH
        ? ('data-act="removeHoliday" data-arg1="' + ds + '" title="点击移除 ' + ds + '"')
        : ('data-act="addHoliday" data-arg1="' + ds + '" title="点击添加 ' + ds + '"');
      html += '<span class="' + cls + '" ' + act + '>' + d + (isH ? '<i class="holiday-x">×</i>' : '') + '</span>';
    }
    html += '</div></div>';
  }
  html += '</div>';
  box.innerHTML = html;
}


function addHolidayByInput() {
  const inp = document.getElementById('holiday-new');
  const v = inp && inp.value;
  if (!v) { showToast('请选择日期'); return; }
  addHoliday(v);
  if (inp) inp.value = '';
}

// ====== 数据运维（OPS-01：共享数据刷新/导入统一迁入后台，紧凑双列横排操作条）======
function renderOps() {
  const el = document.getElementById('view-ops'); if (!el) return;
  el.innerHTML =
    '<div class="ops-grid">' +
      opsCard('可转债安全性刷新', '手动触发全部可转债安全评分快照刷新（每日自动执行，此处用于立即生效或异常补救）。',
        '<button class="btn btn-primary btn-sm" id="ops-bond-safety-refresh" data-act="opsRefreshBondSafety">立即刷新</button>') +
      opsCard('可转债估值刷新', '手动触发估值与预警模型重算（每日行情同步完成后自动执行）。',
        '<button class="btn btn-primary btn-sm" id="ops-bond-valuation-refresh" data-act="opsRefreshBondValuation">立即刷新</button>') +
      opsCard('美国十年期国债收益率', '由外部数据源每日自动同步，用于港股格雷厄姆指数无风险利率测算。',
        '<span class="tag tag-ok">自动同步中</span>') +
      (adminCanPermission('jobs.backfill')
        ? opsCard('沙盘历史窗口补齐', '可仅用已入库数据生成候选池，也可排队补齐指定起始年份的历史行情与停牌日历。',
            '<input id="ops-classroom-start-year" type="number" min="1995" max="2020" value="2011" class="u-input-sm u-w-62" aria-label="起始年份">' +
            '<button class="btn btn-primary btn-sm" id="ops-classroom-backfill" data-act="opsQueueClassroomBackfill">排队补齐</button>' +
            '<button class="btn btn-outline btn-sm" id="ops-classroom-candidate-pool" data-act="opsQueueClassroomBackfill" data-args="[true]">仅生成候选池</button>')
        : '') +
    '</div>' +
    '<div class="ops-jobs"><div class="ops-jobs-head"><span>最近任务执行记录</span><div class="u-flex-center u-gap-6"><button class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="jobs">查看自动任务排程 →</button><button class="btn btn-outline btn-sm" data-act="opsLoadJobs">刷新</button></div></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>状态</th><th>开始</th><th>结束</th><th>结果</th></tr></thead>' +
    '<tbody id="ops-jobs-tbody"><tr><td colspan="5" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div></div>';
  opsLoadJobs();
}
function opsCard(title, desc, actionHtml) {
  return '<div class="ops-card"><div class="ops-card-info"><div class="ops-card-title">' + title + '</div><div class="ops-card-desc">' + desc + '</div></div><div class="ops-card-action">' + actionHtml + '</div></div>';
}
function adminSetOpsBusy(id, busy) {
  const btn = document.getElementById(id); if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? (id === 'ops-fed-import' ? '导入中...' : '刷新中...') : (id === 'ops-fed-import' ? '导入文件' : '立即刷新');
}
function opsImportFederalFunds() {
  const input = document.getElementById('ops-fed-file');
  const file = input && input.files && input.files[0];
  const form = file ? new FormData() : null;
  if (form) form.append('file', file);
  return window.adminOpsImportFederalFunds(form);
}
function opsQueueClassroomBackfill(candidatePoolOnly) {
  const input = document.getElementById('ops-classroom-start-year');
  const startYear = Number(input && input.value ? input.value : 2011);
  return window.adminOpsQueueClassroomBackfill(startYear, candidatePoolOnly === true);
}
function adminPaintOpsJobs(payload) {
  const tb = document.getElementById('ops-jobs-tbody'); if (!tb) return;
  const list = payload.list || [];
    if (!list.length) { tb.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell">暂无任务记录</td></tr>'; return; }
    tb.innerHTML = list.map(function (j) {
      return '<tr><td>' + escapeHtml(jobLabel(j.job)) + '</td><td>' + jobStatusTag(j.status) + '</td><td>' + fmtTime(j.started_at) + '</td><td>' + fmtTime(j.finished_at) + '</td><td class="biz-table-note-cell biz-table-note-cell--320 biz-table-break-all">' + escapeHtml(jobDisplayText(j.detail || '', 500)) + '</td></tr>';
    }).join('');
}
function adminPaintOpsJobsError(network) {
  const tb = document.getElementById('ops-jobs-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误' : '加载失败') + '</td></tr>';
}

// ====== 大模型配置 ======
function renderAimodels(target) {
  const el = target || document.getElementById('settings-models'); if (!el) return;
  el.innerHTML =
    '<div class="u-tip-box">图片与表格识别会按顺序依次调用已启用的模型：排在最前的是<b>默认模型</b>，前一个不可用时自动切换到下一个。状态灯反映最近一次真实调用结果。</div>' +
    '<div class="filter-bar">' +
      '<button class="btn btn-outline btn-sm" data-act="loadAimodelsData">刷新</button>' +
      '<button class="btn btn-success btn-sm u-ml-auto" data-act="openModelForm">+ 新增模型</button>' +
    '</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>名称</th><th>模型标识</th><th>接口地址</th><th>接口密钥</th><th>状态</th><th>操作</th></tr></thead>' +
      '<tbody id="aimodels-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody>' +
    '</table></div>';
  const tb = document.getElementById('aimodels-tbody');
  if (tb) tb.addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-action]'); if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;
    if (action === 'edit') openModelForm(id);
    else if (action === 'del') deleteModelConfirm(id);
    else if (action === 'test') testModel(id);
    else if (action === 'default') setDefaultModel(id);
    else if (action === 'up') moveModel(id, 'up');
    else if (action === 'down') moveModel(id, 'down');
  });
  loadAimodelsData();
}

function aimodelStatusHtml(st) {
  if (!st) return '<span class="tag">未调用</span>';
  const dot = st.ok ? '<span class="admin-status-dot"></span> ' : '<span class="admin-status-dot admin-status-dot--danger"></span> ';
  const time = st.at ? new Date(st.at).toLocaleString('zh-CN', { hour12: false }) : '';
  const detail = st.ok ? ('耗时 ' + (st.ms || 0) + ' 毫秒') : ('失败：' + escapeHtml((st.error || '').slice(0, 40)));
  return '<div class="u-fs-12">' + dot + (st.ok ? '正常' : '异常') + '<div class="u-c-muted">' + time + ' · ' + detail + '</div></div>';
}

function adminPaintAimodels(d) {
  const tb = document.getElementById('aimodels-tbody'); if (!tb) return;
    const list = d.list || [];
    if (!list.length) { tb.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无模型，点击右上角「新增模型」</td></tr>'; return; }
    const minOrder = Math.min.apply(null, list.map(function (m) { return m.order || 0; }));
    tb.innerHTML = list.map(function (m) {
      const isDefault = (m.order || 0) === minOrder;
      const defTag = isDefault ? '<span class="tag tag-a">默认</span> ' : '';
      const enTag = m.enabled ? '<span class="tag tag-ok">启用</span>' : '<span class="tag tag-over">停用</span>';
      return '<tr>' +
        '<td>' + defTag + escapeHtml(m.name) + '</td>' +
        '<td>' + escapeHtml(m.model) + '</td>' +
        '<td class="biz-table-note-cell biz-table-note-cell--240 biz-table-break-all">' + escapeHtml(m.apiUrl) + '</td>' +
        '<td class="biz-table-mono-cell">' + escapeHtml(m.apiKey || '') + '</td>' +
        '<td>' + enTag + '<div class="u-mt-4">' + aimodelStatusHtml(m.status) + '</div></td>' +
        '<td class="biz-table-nowrap">' +
          '<button class="btn btn-sm btn-info" data-action="test" data-id="' + escapeHtml(m.id) + '">测试</button> ' +
          '<button class="btn btn-sm btn-outline" data-action="edit" data-id="' + escapeHtml(m.id) + '">编辑</button> ' +
          (isDefault ? '' : '<button class="btn btn-sm btn-ghost" data-action="default" data-id="' + escapeHtml(m.id) + '">设默认</button> ') +
          (isDefault ? '' : '<button class="btn btn-sm btn-ghost" data-action="up" data-id="' + escapeHtml(m.id) + '" title="上移">↑</button> ') +
          '<button class="btn btn-sm btn-ghost" data-action="down" data-id="' + escapeHtml(m.id) + '" title="下移">↓</button> ' +
          '<button class="btn btn-sm btn-danger" data-action="del" data-id="' + escapeHtml(m.id) + '">删除</button>' +
        '</td>' +
      '</tr>';
    }).join('');
}
function adminPaintAimodelsError(network) {
  const tb = document.getElementById('aimodels-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误，请重试' : '加载失败') + '</td></tr>';
}

function openModelForm(id) {
  window.adminInvalidateModelDetail();
  const isEdit = !!id;
  let body = '<input type="hidden" id="model-id" value="' + (isEdit ? escapeHtml(id) : '') + '">' +
    '<div class="form-group"><label>名称（便于区分，如「默认模型」）</label><input id="model-name" placeholder="如 默认模型" class="u-input"></div>' +
    '<div class="form-group"><label>模型标识（如 agnes-2.5-flash）</label><input id="model-model" placeholder="如 agnes-2.5-flash" class="u-input"></div>' +
    '<div class="form-group"><label>接口地址（需以 https:// 开头，如 https://apihub.agnes-ai.com/v1/chat/completions）</label><input id="model-url" placeholder="https://..." class="u-input"></div>' +
    '<div class="form-group"><label>接口密钥' + (isEdit ? '（留空或保留掩码表示不修改）' : '') + '</label><input id="model-key" type="text" autocomplete="off" data-autofill-secret="true" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="粘贴接口密钥" class="u-input ui-secret-input"></div>' +
    '<label data-style="display:flex;align-items:center;gap:8px;font-size:13px;color:#555;"><input type="checkbox" id="model-enabled" checked> 启用（参与识别兜底）</label>';
  openAdminModal(isEdit ? '编辑模型' : '新增模型', body,
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-primary" data-act="submitModel">保存</button>'
  );
  if (isEdit) window.adminLoadModelDetail(id);
}
function adminPaintModelDetail(m) {
  const n = document.getElementById('model-name'); if (n) n.value = m.name || '';
  const md = document.getElementById('model-model'); if (md) md.value = m.model || '';
  const u = document.getElementById('model-url'); if (u) u.value = m.apiUrl || '';
  const k = document.getElementById('model-key'); if (k) k.value = m.apiKey || '';
  const en = document.getElementById('model-enabled'); if (en) en.checked = m.enabled !== false;

}

async function submitModel() {
  const id = document.getElementById('model-id').value;
  const isEdit = !!id;
  const name = (document.getElementById('model-name').value || '').trim();
  const model = (document.getElementById('model-model').value || '').trim();
  const apiUrl = (document.getElementById('model-url').value || '').trim();
  const apiKey = (document.getElementById('model-key').value || '').trim();
  const enabled = document.getElementById('model-enabled').checked;
  return window.adminSubmitModel({ id, isEdit, name, model, apiUrl, apiKey, enabled });
}

function deleteModelConfirm(id) {
  openAdminModal('删除模型', '<p class="u-note-14">确定删除该模型吗？删除后它将不参与识别兜底。</p>',
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-danger" data-act="doDeleteModel" data-arg1="' + escapeHtml(id) + '">确认删除</button>'
  );
}
function adminSetModelTestBusy(id, busy) {
  document.querySelectorAll('#aimodels-tbody button[data-action="test"]').forEach(function (button) {
    if (button.dataset.id === String(id)) { button.disabled = !!busy; button.textContent = busy ? '测试中...' : '测试'; }
  });
}

// ====== 知识分享管理 ======
let ksAdminTab = 'articles';
let ksAdminCommentFilter = '';

function renderKnowledge() {
  const el = document.getElementById('view-knowledge');
  if (!el) return;
  if (ksAdminTab === 'permissions') ksAdminTab = 'articles';
  el.innerHTML =
    '<div class="ks-admin-tabs">' +
      '<button class="ks-admin-tab ' + (ksAdminTab === 'articles' ? 'active' : '') + '" data-tab="articles">文章管理</button>' +
      '<button class="ks-admin-tab ' + (ksAdminTab === 'comments' ? 'active' : '') + '" data-tab="comments">评论管理</button>' +
    '</div>' +
    '<div id="ks-admin-body"></div>';
  el.querySelectorAll('.ks-admin-tab').forEach(function (b) {
    b.addEventListener('click', function () { ksAdminTab = b.dataset.tab; renderKnowledge(); });
  });
  if (ksAdminTab === 'comments') ksRenderKsComments();
  else ksRenderKsArticles();
}

async function ksRenderKsArticles() {
  const body = document.getElementById('ks-admin-body');
  if (!body) return;
  let html = '<div class="filter-bar">' +
    '<select id="ks-ad-status" class="u-input-sm">' +
      '<option value="">全部状态</option><option value="published">已发布</option><option value="draft">草稿</option></select>' +
    '<button class="btn btn-primary btn-sm" id="ks-ad-search">筛选</button>' +
    '<span class="ks-ad-count" id="ks-ad-count"></span></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>编号</th><th>标题</th><th>分类</th><th>状态</th><th>作者</th><th>阅读</th><th>发布时间</th><th>操作</th></tr></thead>' +
    '<tbody id="ks-ad-tbody"><tr><td colspan="8" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  body.innerHTML = html;
  document.getElementById('ks-ad-search').addEventListener('click', function () {
    ksLoadKsArticles(document.getElementById('ks-ad-status').value);
  });
  ksLoadKsArticles('');
}

function adminPaintKsArticles(d) {
  const tbody = document.getElementById('ks-ad-tbody'); if (!tbody) return;
  const count = document.getElementById('ks-ad-count');
    if (count) count.textContent = '共 ' + d.total + ' 篇';
  if (!d.list.length) { tbody.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell">暂无文章</td></tr>'; return; }
    tbody.innerHTML = d.list.map(function (a) {
      const created = (a.published_at || a.updated_at || '').toString().replace('T', ' ').slice(0, 19);
      const statusTag = a.status === 'draft' ? '<span class="tag tag-over">草稿</span>' : '<span class="tag tag-ok">已发布</span>';
      return '<tr>' +
        '<td>' + a.id + '</td>' +
        '<td>' + escapeHtml(a.title || '无标题') + '</td>' +
        '<td>' + escapeHtml(a.category_name || '未分类') + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td>' + escapeHtml(a.author_username || '') + '</td>' +
        '<td>' + (a.view_count || 0) + '</td>' +
        '<td>' + created + '</td>' +
        '<td class="biz-table-nowrap">' +
          '<button class="btn btn-sm ' + (a.status === 'draft' ? 'btn-success' : 'btn-warning') + '" data-act="status" data-id="' + a.id + '" data-cur="' + a.status + '">' + (a.status === 'draft' ? '发布' : '撤回') + '</button> ' +
          '<button class="btn btn-sm btn-danger" data-act="del" data-id="' + a.id + '">删除</button>' +
        '</td></tr>';
    }).join('');
    tbody.querySelectorAll('button[data-act]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        const id = btn.dataset.id, act = btn.dataset.act;
        if (act === 'del') {
          if (!await projectConfirm('确定删除这篇文章？', { title: '删除文章', confirmText: '删除', danger: true })) return;
          await window.adminDeleteKsArticle(id);
        } else if (act === 'status') {
          await window.adminToggleKsArticleStatus(id, btn.dataset.cur);
        }
      });
    });
}
function adminPaintKsArticlesError() {
  const tbody = document.getElementById('ks-ad-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}

async function ksRenderKsComments() {
  const body = document.getElementById('ks-admin-body');
  if (!body) return;
  body.innerHTML = '<div class="filter-bar">' +
    '<input id="ks-cm-article" placeholder="按文章编号筛选（可选）" class="u-input-sm">' +
    '<button class="btn btn-primary btn-sm" id="ks-cm-search">筛选</button>' +
    '<span class="ks-ad-count" id="ks-cm-count"></span></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>编号</th><th>文章</th><th>评论人</th><th>内容</th><th>回复对象</th><th>时间</th><th>操作</th></tr></thead>' +
    '<tbody id="ks-cm-tbody"><tr><td colspan="7" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  document.getElementById('ks-cm-search').addEventListener('click', function () {
    ksLoadKsComments(document.getElementById('ks-cm-article').value.trim());
  });
  ksLoadKsComments('');
}

function adminPaintKsComments(d) {
  const tbody = document.getElementById('ks-cm-tbody'); if (!tbody) return;
  const count = document.getElementById('ks-cm-count');
    if (count) count.textContent = '共 ' + d.total + ' 条';
  if (!d.list.length) { tbody.innerHTML = '<tr><td colspan="7" class="biz-table-state-cell">暂无评论</td></tr>'; return; }
    tbody.innerHTML = d.list.map(function (c) {
      const t = (c.created_at || '').toString().replace('T', ' ').slice(0, 19);
      const reply = c.parent_id ? ('#' + c.parent_id) : '—';
      return '<tr>' +
        '<td>' + c.id + '</td>' +
        '<td>' + escapeHtml(c.article_title || ('#' + c.article_id)) + '</td>' +
        '<td>' + escapeHtml(c.nickname) + '</td>' +
        '<td class="biz-table-note-cell biz-table-note-cell--360">' + escapeHtml(c.content) + '</td>' +
        '<td>' + reply + '</td>' +
        '<td>' + t + '</td>' +
        '<td><button class="btn btn-sm btn-danger" data-id="' + c.id + '">删除</button></td></tr>';
    }).join('');
    tbody.querySelectorAll('button[data-id]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        if (!await projectConfirm('确定删除这条评论？', { title: '删除评论', confirmText: '删除', danger: true })) return;
        await window.adminDeleteKsComment(btn.dataset.id);
      });
    });
}
function adminPaintKsCommentsError() {
  const tbody = document.getElementById('ks-cm-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}

async function ksRenderKsPermissions() {
  const body = document.getElementById('ks-admin-body');
  if (!body) return;
  body.innerHTML = '<div class="filter-bar">' +
    '<input id="ks-per-search" placeholder="搜索账号" data-style="padding:5px 9px;border:1px solid #e0e0e0;border-radius:6px;font-size:13px;width:180px;">' +
    '<button class="btn btn-primary btn-sm" id="ks-per-go">搜索</button>' +
    '<span class="ks-ad-count">管理员默认拥有写权限</span></div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>账号</th><th>角色</th><th>状态</th><th>投资笔记写权限</th><th>操作</th></tr></thead>' +
    '<tbody id="ks-per-tbody"><tr><td colspan="5" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  document.getElementById('ks-per-go').addEventListener('click', function () {
    ksLoadKsPermissions(document.getElementById('ks-per-search').value.trim());
  });
  ksLoadKsPermissions('');
}

function adminPaintKsPermissions(d) {
  const tbody = document.getElementById('ks-per-tbody'); if (!tbody) return;
  if (!d.list.length) { tbody.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell">暂无用户</td></tr>'; return; }
    tbody.innerHTML = d.list.map(function (u) {
      const isAdmin = u.role === 'admin';
      const enabled = isAdmin || u.knowledge_enabled;
      const roleTag = isAdmin ? '<span class="tag tag-a">管理员</span>' : '<span class="tag">普通用户</span>';
      const statusTag = (u.status && u.status !== 'active') ? '<span class="tag tag-over">已禁用</span>' : '<span class="tag tag-ok">正常</span>';
      const permTag = enabled ? '<span class="tag tag-ok">可写</span>' : '<span class="tag tag-over">不可写</span>';
      const toggleBtn = isAdmin
        ? '<button class="btn btn-sm btn-outline" disabled>管理员默认开启</button>'
        : '<button class="btn btn-sm ' + (enabled ? 'btn-warning' : 'btn-success') + '" data-act="toggle" data-username="' + escapeHtml(u.username) + '" data-cur="' + (enabled ? '1' : '0') + '">' + (enabled ? '关闭写权限' : '开启写权限') + '</button>';
      return '<tr>' +
        '<td>' + escapeHtml(u.username) + '</td>' +
        '<td>' + roleTag + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td>' + permTag + '</td>' +
        '<td>' + toggleBtn + '</td></tr>';
    }).join('');
    tbody.querySelectorAll('button[data-act="toggle"]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        await window.adminToggleKsUserPermission(btn.dataset.username, btn.dataset.cur);
      });
    });
}
function adminPaintKsPermissionsError() {
  const tbody = document.getElementById('ks-per-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell biz-table-error">加载失败</td></tr>';
}

// ====== 套利审核 ======
const ARB_MARKET_LABELS = { CN: 'A股', HK: '港股', A: 'A股', H: '港股', US: '美股' };
const ARB_STRATEGY_LABELS = {
  a_cash_offer: 'A股现金要约',
  a_share_swap: 'A股换股合并',
  hk_privatisation: '港股私有化',
  hk_rights: '港股供股权'
};
const ARB_EVENT_STATUS_LABELS = {
  proposed: '方案提议',
  in_progress: '进行中',
  completed: '已完成',
  terminated: '已终止',
  expired: '已过期'
};
const ARB_REVIEW_STATUS_LABELS = {
  pending: '待审核',
  approved: '已通过',
  rejected: '已驳回'
};
function arbMarketLabel(v) { return ARB_MARKET_LABELS[String(v || '').toUpperCase()] || (v || '—'); }
function arbStrategyLabel(v) { return ARB_STRATEGY_LABELS[v] || (v ? '其他套利事件' : '—'); }
function arbEventStatusLabel(v) { return ARB_EVENT_STATUS_LABELS[v] || (v ? '处理中' : '—'); }
function arbReviewStatusTag(v) {
  const label = ARB_REVIEW_STATUS_LABELS[v] || '待审核';
  const cls = v === 'approved' ? 'tag-ok' : (v === 'rejected' ? 'tag-over' : 'tag-a');
  return '<span class="tag ' + cls + '">' + escapeHtml(label) + '</span>';
}

async function renderArbitrage() {
  const el = document.getElementById('view-arbitrage');
  if (!el) return;
  const curSt = (window.adminArbCandidatesState && window.adminArbCandidatesState.status) || 'approved';
  el.innerHTML =
    '<div class="admin-toolbar-row">' +
      '<div class="admin-segmented" role="tablist">' +
        '<button type="button" class="admin-seg-btn' + (curSt === 'approved' ? ' active' : '') + '" data-arb-tab="approved" data-act="adminArbStatusFilterChange" data-arg1="approved">已通过</button>' +
        '<button type="button" class="admin-seg-btn' + (curSt === 'pending' ? ' active' : '') + '" data-arb-tab="pending" data-act="adminArbStatusFilterChange" data-arg1="pending">待审核</button>' +
        '<button type="button" class="admin-seg-btn' + (curSt === 'rejected' ? ' active' : '') + '" data-arb-tab="rejected" data-act="adminArbStatusFilterChange" data-arg1="rejected">已驳回</button>' +
      '</div>' +
      '<div class="u-flex-center u-gap-8">' +
        '<span id="arb-admin-meta" class="u-fs-12 u-c-muted"></span>' +
        '<button class="btn btn-sm btn-primary" data-act="adminArbSync">手动同步公告</button>' +
      '</div>' +
    '</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr>' +
      '<th>编号</th><th>市场</th><th>类型</th><th>证券</th><th>事件进展</th><th>审核状态</th><th>公告日</th><th>操作</th>' +
    '</tr></thead><tbody id="arb-admin-tbody"><tr><td colspan="8" class="biz-table-state-cell">加载中...</td></tr></tbody></table></div>';
  loadArbCandidates();
}

function adminPaintArbCandidates(d, curStatus) {
  const tb = document.getElementById('arb-admin-tbody'); if (!tb) return;
  const activeSt = curStatus || (window.adminArbCandidatesState && window.adminArbCandidatesState.status) || 'approved';
  document.querySelectorAll('[data-arb-tab]').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.arbTab === activeSt);
  });
  const meta = document.getElementById('arb-admin-meta');
  if (meta) meta.textContent = '共 ' + (d.total || 0) + ' 条事件';
  if (!d.rows || !d.rows.length) {
    tb.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell">当前筛选下暂无套利事件</td></tr>';
    return;
  }
  tb.innerHTML = d.rows.map(function (c) {
    return '<tr>' +
      '<td>' + c.case_id + '</td>' +
      '<td>' + escapeHtml(arbMarketLabel(c.market)) + '</td>' +
      '<td title="' + escapeHtml(c.strategy_type || '') + '">' + escapeHtml(arbStrategyLabel(c.strategy_type)) + '</td>' +
      '<td>' + escapeHtml(c.canonical_code || '') + ' ' + escapeHtml(c.name || '') + '</td>' +
      '<td><span class="tag">' + escapeHtml(arbEventStatusLabel(c.event_status)) + '</span></td>' +
      '<td>' + arbReviewStatusTag(c.review_status) + '</td>' +
      '<td>' + (c.announced_at ? String(c.announced_at).slice(0, 10) : '') + '</td>' +
      '<td class="biz-table-nowrap">' +
        '<button class="btn btn-sm btn-success" data-act="adminArbReview" data-arg1="' + c.case_id + '" data-arg2="approved">通过</button> ' +
        '<button class="btn btn-sm btn-danger" data-act="adminArbReview" data-arg1="' + c.case_id + '" data-arg2="rejected">驳回</button> ' +
        '<button class="btn btn-sm btn-ghost" data-act="adminArbDetail" data-arg1="' + c.case_id + '">详情</button>' +
      '</td>' +
    '</tr>';
  }).join('');
}
function adminPaintArbCandidatesError(error) {
  const tb = document.getElementById('arb-admin-tbody'); if (!tb) return;
  tb.innerHTML = '<tr><td colspan="8" class="biz-table-state-cell biz-table-error">加载失败：' + escapeHtml(error.message) + '</td></tr>';
}

function adminPaintArbDetail(caseId, d) {
    var docs = (d.documents || []).map(function (doc) {
      return '<div data-style="padding:4px 0;border-bottom:1px solid #eee;font-size:13px;">' +
        '<span class="u-c-dim">' + (doc.announced_at ? String(doc.announced_at).slice(0, 10) : '') + '</span> ' +
        escapeHtml(doc.title || '') + '</div>';
    }).join('');
    openAdminModal('套利事件 #' + caseId,
      '<div data-style="max-height:400px;overflow-y:auto;">' +
      '<p><b>证券：</b>' + escapeHtml(d.canonical_code || '') + ' ' + escapeHtml(d.name || '') + '（' + escapeHtml(arbMarketLabel(d.market)) + '）</p>' +
      '<p><b>类型：</b>' + escapeHtml(arbStrategyLabel(d.strategy_type)) + '</p>' +
      '<p><b>状态：</b>' + escapeHtml(arbEventStatusLabel(d.event_status)) + ' / ' + escapeHtml(ARB_REVIEW_STATUS_LABELS[d.review_status] || '待审核') + '</p>' +
      '<p><b>说明：</b>' + escapeHtml(d.description || '—') + '</p>' +
      '<h4 data-style="margin:12px 0 4px;">关联公告记录</h4>' + (docs || '<p class="u-c-muted">暂无关联公告</p>') +
      '</div>',
      '<button class="btn btn-sm btn-primary" data-act="openArbEditForm" data-arg1="' + caseId + '">编辑条款</button>' +
      '<button class="btn btn-sm btn-ghost" data-act="closeAdminModal">关闭</button>'
    );
}


// 编辑套利事件条款（证券 / 价格 / 比例 / 日期），保存时 PATCH 到后端
function adminPaintArbEditForm(caseId, d) {
  const v = function (x) { return x == null ? '' : x; };
  const g = function (label, id, type, step) {
    const t = type || 'text';
    const s = step ? (' step="' + step + '"') : '';
    return '<div class="form-group"><label>' + label + '</label><input id="' + id + '" type="' + t + '"' + s + ' class="u-input"></div>';
  };
  const sel = function (label, id, opts, cur, labelMap) {
    let o = '';
    opts.forEach(function (x) {
      const text = (labelMap && labelMap[x]) ? labelMap[x] : x;
      o += '<option value="' + escapeHtml(x) + '"' + (x === cur ? ' selected' : '') + '>' + escapeHtml(text) + '</option>';
    });
    return '<div class="form-group"><label>' + label + '</label><select id="' + id + '" class="u-input">' + o + '</select></div>';
  };
  const body =
    '<div data-style="max-height:62vh;overflow:auto;padding-right:4px;">' +
      sel('套利类型', 'arb-edit-strategy_type', ['a_cash_offer', 'a_share_swap', 'hk_privatisation', 'hk_rights'], d.strategy_type, ARB_STRATEGY_LABELS) +
      sel('事件进展', 'arb-edit-event_status', ['proposed', 'in_progress', 'completed', 'terminated', 'expired'], d.event_status, ARB_EVENT_STATUS_LABELS) +
      sel('审核状态', 'arb-edit-review_status', ['pending', 'approved', 'rejected'], d.review_status, ARB_REVIEW_STATUS_LABELS) +
      g('现金对价', 'arb-edit-offer_price', 'number', '0.0001') +
      g('现金选择权价', 'arb-edit-cash_choice_price', 'number', '0.0001') +
      g('供股价', 'arb-edit-subscription_price', 'number', '0.0001') +
      g('换股比例', 'arb-edit-swap_ratio', 'number', '0.00000001') +
      g('现金补偿', 'arb-edit-cash_component', 'number', '0.0001') +
      g('每新股所需供股权数', 'arb-edit-rights_units_per_new_share', 'number', '1') +
      g('供股比例(分子)', 'arb-edit-rights_ratio_numerator', 'number', '1') +
      g('供股比例(分母)', 'arb-edit-rights_ratio_denominator', 'number', '1') +
      g('参考证券代码', 'arb-edit-reference_instrument_code') +
      g('供股权代码', 'arb-edit-rights_instrument_code') +
      g('要约人', 'arb-edit-offeror') +
      g('持股比例%', 'arb-edit-offeror_holding_pct', 'number', '0.01') +
      g('公告日', 'arb-edit-announced_at', 'date') +
      g('预计完成', 'arb-edit-expected_completion_date', 'date') +
      g('供股交易开始', 'arb-edit-rights_trade_start', 'date') +
      g('供股交易结束', 'arb-edit-rights_trade_end', 'date') +
      g('缴款截止', 'arb-edit-payment_deadline', 'date') +
      g('上市日', 'arb-edit-listing_date', 'date') +
      '<div class="form-group"><label>描述</label><textarea id="arb-edit-description" rows="3" class="u-input">' + escapeHtml(v(d.description)) + '</textarea></div>' +
    '</div>';
  openAdminModal('编辑条款 #' + caseId, body,
    '<button class="btn btn-outline" data-act="closeAdminModal">取消</button>' +
    '<button class="btn btn-primary" data-act="submitArbEdit" data-arg1="' + caseId + '">保存</button>');
  const setVal = function (id, val) { const el = document.getElementById(id); if (el) el.value = v(val); };
  setVal('arb-edit-offer_price', d.offer_price);
  setVal('arb-edit-cash_choice_price', d.cash_choice_price);
  setVal('arb-edit-subscription_price', d.subscription_price);
  setVal('arb-edit-swap_ratio', d.swap_ratio);
  setVal('arb-edit-cash_component', d.cash_component);
  setVal('arb-edit-rights_units_per_new_share', d.rights_units_per_new_share);
  setVal('arb-edit-rights_ratio_numerator', d.rights_ratio_numerator);
  setVal('arb-edit-rights_ratio_denominator', d.rights_ratio_denominator);
  setVal('arb-edit-reference_instrument_code', d.ref_code);
  setVal('arb-edit-rights_instrument_code', d.rights_code);
  setVal('arb-edit-offeror', d.offeror);
  setVal('arb-edit-offeror_holding_pct', d.offeror_holding_pct);
  setVal('arb-edit-announced_at', d.announced_at ? String(d.announced_at).slice(0, 10) : '');
  setVal('arb-edit-expected_completion_date', d.expected_completion_date ? String(d.expected_completion_date).slice(0, 10) : '');
  setVal('arb-edit-rights_trade_start', d.rights_trade_start ? String(d.rights_trade_start).slice(0, 10) : '');
  setVal('arb-edit-rights_trade_end', d.rights_trade_end ? String(d.rights_trade_end).slice(0, 10) : '');
  setVal('arb-edit-payment_deadline', d.payment_deadline ? String(d.payment_deadline).slice(0, 10) : '');
  setVal('arb-edit-listing_date', d.listing_date ? String(d.listing_date).slice(0, 10) : '');
}

async function submitArbEdit(caseId) {
  const numOrNull = function (id) { const el = document.getElementById(id); if (!el || el.value === '' || el.value == null) return null; const n = Number(el.value); return isNaN(n) ? null : n; };
  const strOrNull = function (id) { const el = document.getElementById(id); if (!el || el.value.trim() === '') return null; return el.value.trim(); };
  const dateOrNull = function (id) { const el = document.getElementById(id); if (!el || el.value === '') return null; return el.value; };
  const body = {
    strategy_type: strOrNull('arb-edit-strategy_type'),
    event_status: strOrNull('arb-edit-event_status'),
    review_status: strOrNull('arb-edit-review_status'),
    offer_price: numOrNull('arb-edit-offer_price'),
    cash_choice_price: numOrNull('arb-edit-cash_choice_price'),
    subscription_price: numOrNull('arb-edit-subscription_price'),
    swap_ratio: numOrNull('arb-edit-swap_ratio'),
    cash_component: numOrNull('arb-edit-cash_component'),
    rights_units_per_new_share: numOrNull('arb-edit-rights_units_per_new_share'),
    rights_ratio_numerator: numOrNull('arb-edit-rights_ratio_numerator'),
    rights_ratio_denominator: numOrNull('arb-edit-rights_ratio_denominator'),
    reference_instrument_code: strOrNull('arb-edit-reference_instrument_code'),
    rights_instrument_code: strOrNull('arb-edit-rights_instrument_code'),
    offeror: strOrNull('arb-edit-offeror'),
    offeror_holding_pct: numOrNull('arb-edit-offeror_holding_pct'),
    announced_at: dateOrNull('arb-edit-announced_at'),
    expected_completion_date: dateOrNull('arb-edit-expected_completion_date'),
    rights_trade_start: dateOrNull('arb-edit-rights_trade_start'),
    rights_trade_end: dateOrNull('arb-edit-rights_trade_end'),
    payment_deadline: dateOrNull('arb-edit-payment_deadline'),
    listing_date: dateOrNull('arb-edit-listing_date'),
    description: strOrNull('arb-edit-description'),
  };
  return window.adminSubmitArbEdit(caseId, body);
}

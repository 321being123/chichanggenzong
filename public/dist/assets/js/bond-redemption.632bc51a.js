// 强赎监控：只读服务端统一状态视图，不在浏览器端重新计算触发条件。
// 可转债强赎监控 View（批次4：View／Presenter 分离）。
// 职责：只做渲染、筛选与格式化，并把用户操作上报给全局入口；取数与列表状态在 presenters/bond-redemption-presenter.js。
// 约定：本文件不直接发请求（静态门禁 frontend_api_client 校验），也不决定何时采集。
var BOND_REDEMPTION_REFRESH_MS = 15 * 60 * 1000;

function bondRedemptionText(value) { return value === null || value === undefined || value === '' ? '—' : String(value); }
function bondRedemptionNum(value, digits) {
  if (value === null || value === undefined || value === '') return '—';
  var n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits == null ? 2 : digits) : '—';
}
function bondRedemptionPct(value) {
  if (value === null || value === undefined || value === '') return '—';
  var n = Number(value);
  return Number.isFinite(n) ? (n * 100).toFixed(1) + '%' : '—';
}
function bondRedemptionDate(value) {
  if (!value) return '—';
  var text = String(value);
  var iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return iso[1] + '年' + iso[2].padStart(2, '0') + '月' + iso[3].padStart(2, '0') + '日';
  var date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  var values = {};
  parts.forEach(function (part) { values[part.type] = part.value; });
  return values.year + '年' + values.month + '月' + values.day + '日';
}
// 反馈 F-06：实施公告已存在但日期未解析 ≠ 没有实施公告。这两种要分开显示。
function bondRedemptionPendingImplementationParse(row) {
  if (!row) return false;
  var flagged = row.pending_parse === true
    || (row.diagnostics && row.diagnostics.pending_parse === true)
    || (row.announcement_details && row.announcement_details.pending_parse === true);
  if (!flagged) return false;
  return !row.last_trade_date || !row.last_conversion_date;
}
// 反馈 F-06（第三轮）：公告性质单独判断——提前强赎(early)/到期兑付(maturity)/赎回方式待确认(unconfirmed)。
function bondRedemptionCallKind(row) {
  if (!row) return null;
  var details = row.announcement_details || row.decision_details || null;
  if (details && details.call_kind) return String(details.call_kind);
  return row.call_kind ? String(row.call_kind) : null;
}
function bondRedemptionIsDecidedPendingDates(row) {
  return Boolean(
    row
    && row.business_status === 'announced'
    && row.official_status === 'exercise'
    && !row.last_trade_date
    && !row.last_conversion_date
  );
}
function bondRedemptionStatus(value, row) {
  var labels = { announced: '已公告强赎', maturity_redeem: '已公告到期兑付', redemption_unconfirmed: '赎回方式待确认', met_pending: '已满足待确认', near: '接近触发', maturity_near: '临近到期', tracking: '跟踪中', waived: '不提前赎回', completed: '已完成', inactive: '已失效', not_active: '暂不适用', incomplete: '数据不完整' };
  var cls = String(value || 'incomplete').replace(/[^a-z_]/g, '');
  var kind = bondRedemptionCallKind(row);
  var pendingParse = bondRedemptionPendingImplementationParse(row);
  var label;
  if (value === 'maturity_redeem') label = '已公告到期兑付';
  else if (value === 'redemption_unconfirmed') label = '赎回方式待确认';
  else if (value === 'incomplete' || value === 'implementation') {
    // 公告性质与解析进度分别判断：只有提前赎回才能显示「已决定强赎」，到期兑付/待确认保持各自中性名称。
    if (kind === 'maturity') label = '已公告到期兑付';
    else if (kind === 'unconfirmed') label = '赎回方式待确认';
    else if (kind === 'early') label = '已决定强赎';
    else label = labels[value] || '数据不完整';
  } else if (value === 'announced') {
    if (kind === 'maturity') label = '已公告到期兑付';
    else if (kind === 'unconfirmed') label = '赎回方式待确认';
    else label = bondRedemptionIsDecidedPendingDates(row) ? '已决定强赎' : labels[value];
  } else {
    label = labels[value] || '数据不完整';
  }
  if (pendingParse && ['announced', 'implementation', 'incomplete', 'maturity_redeem', 'redemption_unconfirmed'].indexOf(value) >= 0) {
    label = label + ' · 实施公告待解析';
  }
  var missing = row && row.diagnostics && Array.isArray(row.diagnostics.missing_dates) ? row.diagnostics.missing_dates : [];
  var warning = missing.length
    ? '<span class="bond-redemption-data-warning" title="' + escapeHtml('行情/停牌证据缺失：' + missing.join('、')) + '">行情/停牌证据缺失：' + escapeHtml(missing.join('、')) + '</span>'
    : '';
  return '<span class="bond-redemption-status bond-redemption-status-' + cls + '">' + escapeHtml(label) + '</span>' + warning;
}
function bondRedemptionApplyFilters() {
  var search = String((document.getElementById('bond-redemption-search') || {}).value || '').trim().toLowerCase();
  var status = String((document.getElementById('bond-redemption-status') || {}).value || '');
  bondRedemptionState.filtered = bondRedemptionState.rows.filter(function (row) {
    var hit = !search || [row.security_code, row.ts_code, row.bond_name, row.stock_code, row.stock_name].some(function (v) { return String(v || '').toLowerCase().indexOf(search) >= 0; });
    return hit && (!status || row.business_status === status);
  });
  bondRedemptionRender();
}
function bondRedemptionCell(row, key) {
  if (key === 'security_code' || key === 'bond_name') {
    // 强赎监控的 business_status 就是强赎业务状态，与上市列表同源；名称旁用它出同一个红叹号，便于扫视。
    var lifecycle = key === 'bond_name' ? bondLifecycleMark({
      call_status: row.business_status,
      maturity_date: row.maturity_date,
      official_status: row.official_status,
      last_trade_date: row.last_trade_date,
      last_conversion_date: row.last_conversion_date,
      // 反馈 F-06（第二轮）：名称旁的待解析标记必须拿到 pending_parse，否则 incomplete 状态下不出标记。
      pending_parse: row.pending_parse === true
        || (row.decision_details && row.decision_details.pending_parse === true)
        || (row.announcement_details && row.announcement_details.pending_parse === true),
      call_kind: bondRedemptionCallKind(row)
    }) : '';
    return '<span class="bond-redemption-link" data-act="bondRedemptionJump" data-arg1="' + escapeHtml(row.ts_code || row.security_code) + '">' + escapeHtml(bondRedemptionText(row[key])) + '</span>' + lifecycle;
  }
  if (key === 'stock_name' && row.stock_code) {
    return '<span class="bond-redemption-link" data-act="bondRedemptionJump" data-arg1="' + escapeHtml(row.stock_code) + '" title="查看正股证券分析">' + escapeHtml(bondRedemptionText(row[key])) + '</span>';
  }
  if (key === 'business_status') return bondRedemptionStatus(row[key], row);
  if (key === 'distance_to_trigger_pct') return escapeHtml(bondRedemptionPct(row[key]));
  if (key === 'bond_close' && row.market_quote) {
    var quote = row.market_quote;
    return escapeHtml(bondRedemptionNum(quote.price, 2))
      + (quote.change == null ? '' : ' (' + escapeHtml(bondRedemptionNum(quote.change, 2)) + '%)');
  }
  if (key === 'bond_close' || key === 'stock_close' || key === 'current_conv_price' || key === 'trigger_price') return escapeHtml(bondRedemptionNum(row[key], 2));
  if (key === 'remain_size') return escapeHtml(bondRedemptionNum(row[key], 3));
  if ((key === 'last_trade_date' || key === 'last_conversion_date') && !row[key]) {
    if (bondRedemptionPendingImplementationParse(row)) {
      return '<span class="bond-redemption-date-pending bond-redemption-date-pending-parse">实施公告待解析</span>';
    }
    if (row.business_status === 'announced' && row.official_status === 'exercise') {
      return '<span class="bond-redemption-date-pending">待实施公告披露</span>';
    }
  }
  if (key.indexOf('date') >= 0 || key === 'trade_date') return escapeHtml(bondRedemptionDate(row[key]));
  if (key === 'matched_days') {
    if (row.business_status === 'waived' || row.calculated_status === 'not_active') return '不适用';
    if (!row.required_days) return '—';
    var progress = '已满足 ' + bondRedemptionText(row.matched_days) + ' 天 / 需 ' + bondRedemptionText(row.required_days) + ' 天';
    return escapeHtml(progress + (row.observation_days ? '（' + row.observation_days + ' 个交易日观察窗口）' : ''));
  }
  return escapeHtml(bondRedemptionText(row[key]));
}
var BOND_REDEMPTION_COLUMNS = [
  ['business_status','状态'],['security_code','代码'],['bond_name','转债名称'],['bond_close','转债价'],['stock_name','正股'],['stock_close','正股价'],
  ['current_conv_price','转股价'],['trigger_price','强赎触发价'],['distance_to_trigger_pct','距触发'],['matched_days','触发进度'],
  ['last_trade_date','停止交易日'],['last_conversion_date','停止转股日'],['remain_size','剩余规模(亿元)'],['maturity_date','到期日']
];
function bondRedemptionRender() {
  var el = document.getElementById('bond-redemption-table'), visible = document.getElementById('bond-redemption-visible');
  if (visible) visible.textContent = bondRedemptionState.filtered.length + ' / ' + bondRedemptionState.rows.length + ' 条';
  if (!el) return;
  if (!bondRedemptionState.filtered.length) { el.innerHTML = '<div class="bond-redemption-empty">暂无符合条件的数据</div>'; return; }
  var head = BOND_REDEMPTION_COLUMNS.map(function (col) { return '<th>' + escapeHtml(col[1]) + '</th>'; }).join('');
  var body = bondRedemptionState.filtered.map(function (row) {
    var rowAttr = typeof bondHeldRowAttr === 'function' ? bondHeldRowAttr(row) : '';
    return '<tr' + rowAttr + '>' + BOND_REDEMPTION_COLUMNS.map(function (col) { return '<td>' + bondRedemptionCell(row, col[0]) + '</td>'; }).join('') + '</tr>';
  }).join('');
  el.innerHTML = '<div class="biz-table-scroll"><table class="biz-table"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  if (window.BusinessTable) window.BusinessTable.attach(el, { page: '#sub-bond-redemption', top: '#main-bond-safety > .bond-header' });
}
function bondRedemptionRenderSummary(summary) {
  document.querySelectorAll('[data-call-status]').forEach(function (el) { el.textContent = String((summary || {})[el.dataset.callStatus] || 0); });
}
function bondRedemptionJump(code) {
  if (typeof openSecurityAnalysis === 'function') openSecurityAnalysis(code);
  else if (typeof switchMain === 'function') switchMain('stock-analysis');
}
// View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
function bondRedemptionShowUpdated(data) {
  var updated = document.getElementById('bond-redemption-updated');
  if (updated) updated.textContent = data.trade_date
    ? '数据日期：' + bondRedemptionDate(data.trade_date) + '（' + bondRedemptionState.rows.length + ' 条）' + (data.stale ? ' · 强赎状态待更新' : '')
    : '暂无数据';
}

function bondRedemptionShowError(error) {
  var updated = document.getElementById('bond-redemption-updated');
  var table = document.getElementById('bond-redemption-table');
  if (table && !bondRedemptionState.rows.length) table.innerHTML = '<div class="bond-redemption-empty">数据加载失败：' + escapeHtml(error.message || error) + '</div>';
  if (updated) updated.textContent = '读取失败';
}

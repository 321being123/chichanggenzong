// 打新日历 View（批次4：View／Presenter 分离）。
// 职责：只做渲染、格式化与用户操作上报；取数、状态与响应序号在 presenters/ipo-presenter.js。
// 依赖：utils.js 的 escapeHtml()

// 时间戳统一转上海时区显示（避免直接截 ISO 串导致差 8 小时）。
function ipoTimeText(v) {
  if (!v) return '';
  if (window.CoreDate && CoreDate.dateTimeInZone) {
    var t = CoreDate.dateTimeInZone(v, 'Asia/Shanghai');
    if (t) return t;
  }
  return String(v).replace('T', ' ').slice(0, 16);
}

function ipoFmt(v, unit) {
  if (v === null || v === undefined || v === '') return '-';
  if (typeof v === 'string' && (/^nan$/i.test(v.trim()) || /^NaN$/i.test(v.trim()))) return '-';
  if (typeof v === 'number' && !isFinite(v)) return '-';
  if (v instanceof Date) v = v.toISOString().slice(0, 10);  // 防御：pg DATE 可能返回 Date 对象
  return unit ? (v + unit) : v;
}

// 数字保留固定小数位（如发行规模保留3位）
function ipoNumFixed(v, d) {
  if (v === null || v === undefined || v === '') return '-';
  var n = Number(v);
  if (isNaN(n) || !isFinite(n)) return '-';
  return n.toFixed(d);
}

// 交易所标识：北交所=京 / 上交所=沪 / 深交所=深（用于名称前缀）
function ipoExchange(code) {
  var c = String(code || '').trim();
  if (/\.HK$/i.test(c)) return '港';
  if (/^(8|92|43|87|83|88|89)/.test(c)) return '京';   // 北交所
  if (/^(6|11|5)/.test(c)) return '沪';                 // 沪市（含科创板688 / 转债11x）
  return '深';                                          // 深市（0/3/12x 等）
}

function ipoExBadge(code) {
  var ex = ipoExchange(code);
  var color = ex === '京' ? '#e8830c' : (ex === '沪' ? '#d93025' : '#1a8a3a');
  return '<span data-style="display:inline-block;min-width:18px;text-align:center;font-size:11px;color:#fff;background:' +
    color + ';border-radius:3px;padding:0 4px;margin-right:5px;font-weight:600;">' + ex + '</span>';
}

// 板块标识：新债按其代码段对应的正股板块判断。
function ipoBoard(code, type) {
  var c = String(code || '').trim();
  if (type === '新债') {
    if (/^118/.test(c)) return '科创板';
    if (/^123/.test(c)) return '创业板';
    if (/^(110|111|113)/.test(c)) return '沪市主板';
    if (/^(127|128)/.test(c)) return '深市主板';
    return '';
  }
  if (/^688/.test(c)) return '科创板';
  if (/^(300|301)/.test(c)) return '创业板';
  if (/^(000|001|002|003)/.test(c)) return '深市主板';
  if (/^(600|601|603|605)/.test(c)) return '沪市主板';
  return '';
}

function ipoBoardBadge(code, type) {
  var board = ipoBoard(code, type);
  if (!board) return '';
  return ' <span data-style="display:inline-block;font-size:10px;color:#666;background:#f1f3f4;border-radius:3px;padding:1px 5px;margin-left:4px;vertical-align:1px;">' +
    escapeHtml(board) + '</span>';
}

// 名称 + 交易所前缀
function ipoNameCell(name, code) {
  return ipoExBadge(code) + escapeHtml(name || '-');
}

function ipoHkStageLabel(status, offerPhase) {
  var phaseLabels = {
    upcoming: '待申购',
    open: '申购中',
    closed: '已截止待配发',
    priced: '已定价待配发',
    allotted: '已配发待上市',
    listed: '已上市',
    pending_window: '待招股窗口',
    not_applicable: '非公开发售',
    postponed: '已延期',
    cancelled: '已取消'
  };
  var phaseLabel = phaseLabels[String(offerPhase || '').toLowerCase()];
  if (phaseLabel) return phaseLabel;
  var labels = {
    active: '申购中',
    offer_open: '申购中',
    offer_close: '申购结束',
    priced: '已定价',
    allotted: '已配售',
    listed: '已上市',
    introduction: '介绍上市',
    gem_transfer: 'GEM转主板',
    de_spac: 'De-SPAC交易',
    postponed: '已延期',
    withdrawn: '已撤回',
    cancelled: '已取消'
  };
  return labels[String(status || '').toLowerCase()] || '待确认';
}

function ipoHkNameCell(name, code) {
  var raw = String(name || '').trim();
  var display = raw || '名称待补';
  var suffix = raw && !/[\u3400-\u9fff]/.test(raw) ? '（中文名待补）' : '';
  return ipoExBadge(code) + escapeHtml(display + suffix);
}

function ipoIntegerCell(v) {
  if (v === null || v === undefined || v === '') return '<span>待补全</span>';
  var n = Number(v);
  if (!isFinite(n)) return '<span>待补全</span>';
  return String(Math.round(n));
}

function ipoHkAllotmentCell(it) {
  var date = it.allotment_date ? escapeHtml(String(it.allotment_date).slice(0, 10)) : '';
  var rate = it.online_lottery_rate !== null && it.online_lottery_rate !== undefined && it.online_lottery_rate !== ''
    ? '一手中签率 ' + ipoNumFixed(it.online_lottery_rate, 2) + '%'
    : '';
  if (!date && !rate) {
    var phase = String(it.offer_phase || '').toLowerCase();
    if (phase === 'postponed') return '<span>全球发售及上市已延期</span>';
    if (it.expected_allotment_date && /^\d{4}-\d{2}-\d{2}$/.test(String(it.expected_allotment_date))) {
      return '<span>预计 ' + escapeHtml(String(it.expected_allotment_date)) + ' 公布配发结果</span>';
    }
    if (phase === 'listed') return '<span>已上市，配发资料待补</span>';
    return phase === 'closed' || phase === 'priced'
      ? '<span>待官方配发公告</span>'
      : '<span>尚未到配发阶段</span>';
  }
  return [date, rate].filter(Boolean).join('<br>');
}

function ipoHkOversubscriptionCell(it) {
  if (it.public_oversubscription === null || it.public_oversubscription === undefined || it.public_oversubscription === '') {
    var phase = String(it.offer_phase || '').toLowerCase();
    if (phase === 'postponed') return '<span>发售延期，无官方最终倍数</span>';
    return phase === 'closed' || phase === 'priced' || phase === 'allotted'
      ? '<span>待官方配发公告</span>'
      : '<span>尚未到最终结果</span>';
  }
  var n = Number(it.public_oversubscription);
  if (!isFinite(n) || n <= 0) return '<span>待官方配发公告</span>';
  var qualifier = String(it.public_oversubscription_qualifier || '').toLowerCase() === 'or_more' ? '≥' : '';
  return qualifier + n.toFixed(2) + '倍';
}

function ipoHkSignalCell(it, field, label) {
  var stage = String(it.offer_phase || it.ipo_status || '').toLowerCase();
  var signal = it && it[field];
  if (!signal || typeof signal !== 'object') signal = {};
  var multiple = signal.multiple;
  var amount = signal.amount_hkd;
  var hasMultiple = multiple !== null && multiple !== undefined && multiple !== '' && isFinite(Number(multiple)) && Number(multiple) > 0;
  var hasAmount = amount !== null && amount !== undefined && amount !== '' && isFinite(Number(amount)) && Number(amount) > 0;
  if (!hasMultiple && !hasAmount) {
    return stage === 'active' || stage === 'offer_open' || stage === 'open' || stage === 'upcoming'
      ? '<span>暂无可验证数据</span>' : '<span>—</span>';
  }
  var sourceMap = { livermore: '利弗莫尔', 'vbkr-public': '华盛（捷利数据）', 'futu-public': '富途公开页', 'hkipox-public': 'HKIPOx参考' };
  var source = sourceMap[String(signal.source || '')] || String(signal.source || '外部来源');
  var values = [];
  if (hasMultiple) values.push(Number(multiple).toFixed(2) + '倍');
  if (hasAmount) values.push('金额 ' + fmtGroupedNumber(amount, 2, { trimZeros: true }) + '港元');
  var sourceTime = ipoTimeText(signal.source_observed_at);
  var collectedTime = ipoTimeText(signal.collected_at);
  var timeLines = [];
  if (sourceTime) timeLines.push('来源时间 ' + escapeHtml(sourceTime));
  if (collectedTime) timeLines.push('本地采集 ' + escapeHtml(collectedTime));
  return escapeHtml(source + label + ' ' + values.join(' / ')) +
    (timeLines.length ? '<br><small class="u-c-muted">' + timeLines.join('<br>') + '</small>' : '');
}

function ipoHkListingCell(it) {
  var expected = String(it && it.expected_listing_date || '').slice(0, 10);
  if ((it && it.listing_date_is_estimated) && /^\d{4}-\d{2}-\d{2}$/.test(expected)) {
    return '<span>预计 ' + escapeHtml(expected) + '</span>';
  }
  var actual = String(it && it.listing_date || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(actual)) return escapeHtml(actual);
  return /^\d{4}-\d{2}-\d{2}$/.test(expected)
    ? '<span>预计 ' + escapeHtml(expected) + '</span>' : '<span>待补</span>';
}

function ipoHkIssuePriceCell(it) {
  var finalPrice = Number(it && it.issue_price_final);
  if (isFinite(finalPrice) && finalPrice > 0) return ipoNumFixed(finalPrice, 3) + '（最终）';
  var high = Number(it && it.issue_price_high);
  var low = Number(it && it.issue_price_low);
  var priceType = String(it && it.prospectus_price_type || '').toLowerCase();
  if (priceType === 'maximum_only' && isFinite(high) && high > 0) {
    return '最高 ' + ipoNumFixed(high, 3) + '（非最终价）';
  }
  if (isFinite(low) && low > 0 && isFinite(high) && high > 0) {
    return ipoNumFixed(low, 3) + '–' + ipoNumFixed(high, 3) + '（招股价）';
  }
  return '<span>待补</span>';
}

function ipoHkFactStatusCell(it) {
  var ipoStatus = String(it && it.ipo_status || '').toLowerCase();
  if (ipoStatus === 'introduction' || ipoStatus === 'gem_transfer' || ipoStatus === 'de_spac') {
    return '<span class="u-c-dim">不适用普通 IPO 资料</span>';
  }
  if (ipoStatus === 'postponed') return '<span class="u-c-dim">发售已延期，等待新安排</span>';
  var status = String(it && it.data_completeness && it.data_completeness.status || '').toLowerCase();
  if (status === 'complete') return '<span class="u-c-good">关键事实已核实</span>';
  if (status === 'pending_not_due') return '<span class="u-c-dim">等待下一阶段官方结果</span>';
  return '<span data-style="color:#a15c00;">官方资料待补</span>';
}

function ipoHkSubscriptionCell(it) {
  return ipoHkSignalCell(it, 'current_subscription_signal', '申购');
}

function ipoHkOfferWindowCell(it) {
  var open = it && it.offer_open_date ? String(it.offer_open_date).slice(0, 10) : '';
  var close = it && it.offer_close_date ? String(it.offer_close_date).slice(0, 10) : '';
  if (open && close) return escapeHtml(open + ' 至 ' + close);
  return ipoPending(open || close);
}

function ipoHkLiveOversubscriptionCell(it) {
  // 兼容旧调用点：旧列实际展示的是预计孖展，统一转到明确的孖展字段。
  return ipoHkSignalCell(it, 'current_margin_signal', '预计孖展');
}

function ipoHkGreenshoeCell(it) {
  var details = it && it.greenshoe_details;
  if (!details || typeof details !== 'object' || !Object.keys(details).length) return '<span>待确认</span>';
  var status = String(details.status || '').toLowerCase();
  var labels = {
    exercised: '已行使',
    not_exercised: '未行使',
    not_available: '无绿鞋保护',
    no_over_allocation: '未启动',
    over_allocated: '保护中',
    not_disclosed: '未披露'
  };
  var label = it.greenshoe_assessment || labels[status] || '待确认';
  var extras = [];
  var shares = Number(details.overAllocatedShares);
  if (isFinite(shares) && shares > 0) extras.push('超配' + fmtGroupedNumber(Math.round(shares), 0) + '股');
  var ratioRaw = it && it.greenshoe_protection_ratio;
  var ratio = (ratioRaw === null || ratioRaw === undefined || ratioRaw === '') ? Number.NaN : Number(ratioRaw);
  if (!isFinite(ratio)) {
    var detailRatioRaw = details.protectionRatioPct;
    ratio = (detailRatioRaw === null || detailRatioRaw === undefined || detailRatioRaw === '') ? Number.NaN : Number(detailRatioRaw);
  }
  if (isFinite(ratio) && ratio >= 0) extras.push('绿鞋/公开发售 ' + ratio.toFixed(2) + '%');
  if (extras.length) label += '（' + extras.join('，') + '）';
  return escapeHtml(label);
}

// 涨跌颜色（红涨绿跌）
function ipoPctCell(val, decimals) {
  if (val === null || val === undefined || val === '') return '<span>-</span>';
  var n = Number(val);
  if (isNaN(n)) return '<span>-</span>';
  var s = (n >= 0 ? '+' : '') + n.toFixed(decimals || 2) + '%';
  var cls = n >= 0 ? 'positive' : 'negative';
  return '<span class="' + cls + '">' + s + '</span>';
}

// 新股历史预测涨幅：有预测且有证券代码时，点击进入该股票的打新详情。
function ipoStockPredictionCell(it) {
  var context = it && it.prediction_context && typeof it.prediction_context === 'object' ? it.prediction_context : {};
  var cell = it.has_prediction ? ipoPctCell(it.pred_return) : '无历史预测';
  if (it.has_prediction && context.prediction_range_low != null && context.prediction_range_high != null) {
    cell += '<br><small data-style="color:#6e6e6e;white-space:nowrap;">区间 ' +
      escapeHtml(String(context.prediction_range_low) + '%～' + String(context.prediction_range_high) + '%') + '</small>';
  }
  if (!it.has_prediction || !it.security_code) return cell;
  return '<a href="ipo-report.html?code=' + encodeURIComponent(it.security_code) +
    '" target="_blank" rel="noopener" data-style="color:#1a73e8;text-decoration:none;white-space:nowrap;" title="查看打新详情">' +
    cell + '</a>';
}

// 中签率：数据单位为百分比(如 0.05 表示 0.05%)，转为"万分之几" = 值×100，保留3位小数。
function ipoWanfenCell(v) {
  if (v === null || v === undefined || v === '') return '<span>-</span>';
  var n = Number(v);
  if (isNaN(n)) return '<span>-</span>';
  var wan = n * 100; // 万分之
  // 中签率不可能为 0，库里的 0 只代表"尚未公布"的占位，不能显示成"万分之 0"。
  if (wan === 0) return '<span>待补全</span>';
  var s = wan.toFixed(3);
  return '<span>' + s + '</span>';
}

function ipoPending(v, formatter) {
  if (v === null || v === undefined || v === '') return '<span>待补全</span>';
  return formatter ? formatter(v) : ipoFmt(v);
}

function ipoBondField(it, field, value, formatter) {
  if (value !== null && value !== undefined && value !== '') {
    return formatter ? formatter(value) : ipoFmt(value);
  }
  var status = it.field_status && it.field_status[field];
  if (status === 'pending') return '<span>待公告</span>';
  if (status === 'missing') return '<span>待补全</span>';
  return '<span>-</span>';
}

function ipoFirstDayStatus(it) {
  if (it.first_day_basis === 'intraday') return ipoPctCell(it.first_day_return) + ipoFirstDayQuoteLabel(it);
  if (it.ld_close_change !== null && it.ld_close_change !== undefined && it.ld_close_change !== '') {
    return ipoPctCell(it.ld_close_change);
  }
  if (it.history_stage === 'subscribed') return '<span>待上市</span>';
  var listing = String(it.listing_date || '').slice(0, 10);
  if (it.first_day_refresh_failed) return '<span>报价暂不可用</span>';
  var today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  return listing === today ? '<span>等待首日报价</span>' : '<span>待补全</span>';
}

function ipoFirstDayQuoteLabel(it) {
  if (it.first_day_basis !== 'intraday' || !it.first_day_quote_time) return '';
  var time = new Date(it.first_day_quote_time).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  return '<span data-style="display:block;color:#6e6e6e;font-size:11px;">' + (it.first_day_refresh_failed ? '刷新失败 · ' : it.first_day_quote_stale ? '行情延迟 · ' : '盘中 · ')
    + escapeHtml(time) + '</span>';
}

function ipoFirstDayProfitCell(it, fallback) {
  var profit = it.first_day_profit != null ? it.first_day_profit : fallback;
  return ipoFmt(profit == null ? null : ipoNumFixed(profit, 2)) + ipoFirstDayQuoteLabel(it);
}

function ipoListingReminderButton(it) {
  if (!it) return '-';
  var code = String(it.security_code || it.code || '').trim();
  if (/\.HK$/i.test(code) || /^\d{1,5}$/.test(code)) return '-';
  var listing = String(it.listing_date || '').slice(0, 10);
  var today = _ipoTodayStr();
  if (listing && !it.listing_date_is_estimated && !it.is_estimated && listing < today) {
    return '<span class="u-c-muted u-fs-11">提醒完成</span>';
  }
  var instId = it.instrument_id != null ? String(it.instrument_id).trim() : '';
  if (!/^\d+$/.test(instId)) return '<span class="u-c-muted u-fs-11">-</span>';
  var subscribed = typeof window.ipoIsListingReminderSubscribed === 'function' && window.ipoIsListingReminderSubscribed(instId);
  var label = subscribed ? '已订阅 · 取消提醒' : '🔔 上市提醒';
  var cls = subscribed ? 'btn btn-outline btn-xs active' : 'btn btn-outline btn-xs';
  var hint = (listing && !it.listing_date_is_estimated && !it.is_estimated)
    ? '<span class="u-c-muted u-fs-11" data-style="margin-left:4px;">预计 ' + escapeHtml(listing) + '</span>' : '';
  return '<button type="button" class="' + cls + '" data-act="ipoToggleListingReminder" data-arg1="' + escapeHtml(instId) + '" data-arg2="' + (subscribed ? '1' : '0') + '">' + label + '</button>' + hint;
}

function ipoHistoryListingCell(it) {
  var listing = String(it.listing_date || '').slice(0, 10);
  if (listing) return escapeHtml(listing);
  if (it.history_stage === 'subscribed') return '<span>待上市</span>';
  return '<span>待补全</span>';
}

// 方案进展：只显示当前所处的一个阶段（董事会预案→发行公告→申购日→上市日 中的“一个”）。
// 阶段优先级（进度从高到低）：上市日 > 申购日 > 发行公告 > 董事会预案。
// 日期字段：listing_date=上市日 / onl_date=申购日 / ann_date=发行公告日(申购日前)
//   注意：res_ann_date 是「发行结果公告日」(申购日之后，用于股东配售率/中签率公告)，
//        不是进展公告日，绝不作为「方案进展」日期展示（否则会出现未来日期）。
function _ipoProgress(it) {
  function ymd(s) {
    s = String(s || '');
    if (s.length >= 10) return s.slice(0, 10);
    if (/^\d{8}$/.test(s)) return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6);
    return '';
  }
  var today = _ipoTodayStr().replace(/-/g, '');   // YYYYMMDD，用于比较
  var ld = ymd(it.listing_date);
  var od = ymd(it.onl_date);
  var ad = ymd(it.ann_date);
  if (ld) return { stage: '上市日', date: ld, color: '#137333' };
  // 已有申购日且未上市 → 当前处于「申购」阶段（含即将申购），显示申购日而非发行公告
  if (od) return { stage: '申购日', date: od, color: '#d93025' };
  if (ad) return { stage: '发行公告', date: ad, color: '#1a73e8' };
  return { stage: '董事会预案', date: ad, color: '#5f6368' };
}

function ipoCurrentStage(it) {
  var p = _ipoProgress(it);
  return '<span data-style="font-size:11px;color:' + p.color + ';font-weight:600;white-space:nowrap;">' + p.stage + '</span>';
}

// 进展公告日：展示「当前所处阶段」对应的日期（绝不用未来的发行结果公告日）
function ipoProgressDate(it) {
  var p = _ipoProgress(it);
  return p.date ? p.date : '-';
}

// 发行结果公告是否已出（res_ann_date 存在且 <= 今天）：股东配售率/上网上限此时才公布
function ipoAnnounced(it) {
  var s = String(it.res_ann_date || '').replace(/-/g, '').trim();
  if (s.length !== 8) return false;
  return s <= _ipoTodayStr().replace(/-/g, '');
}

// 股东配售率(%)：= 股东优先配售总规模(张) / (发行规模(亿)×1e6) ×100%；任一缺失则 -
// （1亿 = 1e8元 = 1e6张，故发行规模(亿)换算成张 = issue_size × 1e6）
function ipoShdRatioPct(it) {
  var s = Number(it.shd_ration_size), sz = Number(it.issue_size);
  if (!isFinite(s) || !isFinite(sz) || sz === 0) return '-';
  return (s / (sz * 1e6) * 100).toFixed(2) + '%';
}

// 配售10张所需股数：= 1000 / 每股配售(元/股)；缺失则 -
function ipoShdShares(it) {
  var r = Number(it.shd_ration_ratio);
  if (!isFinite(r) || r === 0) return '-';
  return String(Math.round(1000 / r));
}

function ipoTable(headers, rows, opts) {
  var h = '<div class="biz-table-scroll"><table class="biz-table">';
  h += '<thead><tr>';
  headers.forEach(function (hh) { h += ipoHistoryHeaderCell(hh); });
  h += '</tr></thead><tbody>';
  (rows || []).forEach(function (row) {
    h += '<tr>';
    row.forEach(function (c) { h += '<td>' + c + '</td>'; });
    h += '</tr>';
  });
  h += '</tbody></table></div>';
  return h;
}

function ipoHistoryHeaderCell(label) {
  return '<th>' + escapeHtml(label) + '</th>';
}

// 打新建议：从日报 md 的「📋 结论」段解析 **上市**/**打新** 两组条目
function ipoNormalizeDate(value) {
  var text = String(value || '').replace(/-/g, '').slice(0, 8);
  return /^\d{8}$/.test(text) ? text.slice(0, 4) + '-' + text.slice(4, 6) + '-' + text.slice(6) : '';
}

function ipoRenderAdviceStatus(title, message) {
  return '<div class="table-wrap ipo-advice-status">' +
    '<div class="table-header"><h3>' + escapeHtml(title) + '</h3></div>' +
    '<div class="ipo-content" data-style="padding:14px 18px;color:#8a6d3b;background:#fffaf0;">' + escapeHtml(message) + '</div></div>';
}

// 打新建议统一显示“名称-市场板块”；兼容历史日报中的旧板块文案。
function ipoAdviceMarketBoard(code) {
  var c = String(code || '').trim().split('.')[0];
  if (/^(920|82|83|87|88|89|43)/.test(c)) return '京市主板';
  if (/^(688|118)/.test(c)) return '沪市科创板';
  if (/^(300|301|123)/.test(c)) return '深市创业板';
  if (/^(600|601|603|605|110|111|113)/.test(c)) return '沪市主板';
  if (/^(000|001|002|003|127|128)/.test(c)) return '深市主板';
  return '';
}

function ipoIsBondCode(code) {
  var c = String(code || '').trim().split('.')[0];
  return /^(110|111|113|118|123|127|128)\d{3}$/.test(c);
}

function ipoBondDisplayName(name, code) {
  var c = String(code || '').trim().split('.')[0];
  if (c === '123285') return '润禾转02';
  var text = String(name || '').trim();
  if (!/^为[“‘"']/.test(text)) return text || '-';
  return text.replace(/^为[“‘"']\s*/, '').replace(/[”’"']$/, '').trim() || '-';
}

function ipoAdviceItemLabel(item, groupHead, summary) {
  var text = String(item || '').replace(
    /，可能区间-?\d+(?:\.\d+)?%～-?\d+(?:\.\d+)?%（(?:发行公告版|发行结果版|上市前版|研究估算)）/g,
    ''
  );
  var open = text.indexOf('（');
  if (open < 0) return text;
  var head = text.slice(0, open);
  var detail = text.slice(open);
  var suffixMatch = head.match(/^(.*?)-(沪市主板|深市主板|沪市科创板|深市创业板|京市主板|沪市|深市|京市|科创板|创业板|北交所)$/);
  var name = suffixMatch ? suffixMatch[1] : head;
  var oldLabel = suffixMatch ? suffixMatch[2] : '';
  var keys = groupHead === '上市' ? ['list_stocks', 'list_bonds'] : ['apply_stocks', 'apply_bonds'];
  var rows = [];
  (keys || []).forEach(function (key) {
    if (summary && Array.isArray(summary[key])) rows = rows.concat(summary[key]);
  });
  var row = rows.find(function (candidate) {
    var candidateName = String(candidate && (candidate.name || candidate.security_name) || '');
    if (candidateName === name) return true;
    var candidateCode = candidate && (candidate.code || candidate.security_code || candidate.secu_code);
    return ipoIsBondCode(candidateCode) && ipoBondDisplayName(candidateName, candidateCode) === ipoBondDisplayName(name, candidateCode);
  });
  var code = row && (row.code || row.security_code || row.secu_code);
  var isBond = ipoIsBondCode(code);
  var displayName = isBond ? ipoBondDisplayName(name, code) : name;
  if (groupHead === '上市' && isBond) {
    // 已生成的日报也经过这里。只给转债预计价格补充提示文字。
    detail = detail.replace(/^（((?:🔥\s*)?妖债，)?(\d+(?:\.\d+)?元左右)(?=[，）])/, '（$1预计上市价格$2');
  }
  var label = ipoAdviceMarketBoard(code);
  if (!label) {
    label = {
      '科创板': '沪市科创板', '创业板': '深市创业板', '北交所': '京市主板',
      '沪市': '沪市主板', '深市': '深市主板', '京市': '京市主板'
    }[oldLabel] || oldLabel;
  }
  if (!label) return text;
  return displayName + '-' + label + detail;
}

function ipoRenderAdvice(md, context) {
  context = context || {};
  if (!md) return ipoRenderAdviceStatus('打新建议暂不可用', '当前没有可展示的日报建议。');
  var reportDate = ipoNormalizeDate(context.reportDate);
  var calendar = Array.isArray(context.calendar) ? context.calendar : null;
  var summary = context.summary || {};
  var summaryKeys = ['apply_stocks', 'apply_bonds', 'list_stocks', 'list_bonds'];
  var emptyReport = summaryKeys.every(function (key) {
    return Array.isArray(summary[key]) && summary[key].length === 0;
  });
  var today = _ipoTodayStr();
  if (reportDate && calendar && !calendar.some(function (day) { return String(day.date || '').slice(0, 10) === reportDate; })
      && !(emptyReport && reportDate >= today)) {
    return ipoRenderAdviceStatus('打新建议暂不可用', '日报日期 ' + reportDate + ' 已落后于当前打新日历，旧建议已隐藏，等待最新日报生成。');
  }
  var lines = String(md).split('\n');
  var start = -1;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('##') === 0 && lines[i].indexOf('结论') >= 0) { start = i + 1; break; }
  }
  if (start < 0) {
    return emptyReport && reportDate >= today
      ? ipoRenderAdviceStatus('打新建议', reportDate + ' 没有打新建议的股和债。')
      : '';
  }
  var groups = [];        // [{head, items:[]}]
  var cur = null;
  for (var j = start; j < lines.length; j++) {
    var ln = lines[j].trim();
    if (ln === '---' || ln.indexOf('## ') === 0) break;   // 结论段结束
    if (!ln) continue;
    var mHead = ln.match(/^\*\*(.+?)\*\*$/);              // **上市** / **打新**
    if (mHead) { cur = { head: mHead[1], items: [] }; groups.push(cur); continue; }
    var mItem = ln.match(/^-\s+(.+)$/);                   // - 条目
    if (mItem && cur) { cur.items.push(mItem[1]); }
  }
  if (!groups.length) {
    if (emptyReport && reportDate >= today) {
      return ipoRenderAdviceStatus('打新建议', reportDate + ' 没有打新建议的股和债。');
    }
    return ipoRenderAdviceStatus('打新建议', reportDate ? reportDate + ' 暂无申购或上市建议。' : '当前暂无申购或上市建议。');
  }
  var html = '<div class="table-wrap">';
  html += '<div class="table-header"><h3>打新建议</h3>' + (reportDate ? '<span class="u-fs-12 u-c-muted">建议日期：' + escapeHtml(reportDate) + '</span>' : '') + '</div>';
  html += '<div class="ipo-content" data-style="padding:14px 18px;">';
  groups.forEach(function (g) {
    html += '<div class="u-mb-8"><span data-style="font-size:13px;color:#333;font-weight:400;">' + escapeHtml(g.head) + '</span></div>';
    html += '<ul data-style="margin:0 0 10px;padding-left:22px;">';
    g.items.forEach(function (it) {
      html += '<li data-style="margin-bottom:4px;color:#333;font-size:13px;">' + escapeHtml(ipoAdviceItemLabel(it, g.head, summary));
      html += '</li>';
    });
    html += '</ul>';
  });
  html += '</div></div>';
  return html;
}

// ========== 打新日历（中间区域，按日期分组） ==========
function ipoRenderCalendar(calendar, pendingHkStocks) {
  calendar = Array.isArray(calendar) ? calendar : [];
  pendingHkStocks = Array.isArray(pendingHkStocks) ? pendingHkStocks : [];
  if (!calendar.length && !pendingHkStocks.length) {
    return '<div class="empty-state"><div class="icon">📅</div>目前没有日期已确认的申购或上市安排</div>';
  }
  var todayStr = _ipoTodayStr();
  var html = '';
  calendar.forEach(function (day) {
    // 正常日期分组
    var applyN = (day.apply_stocks || []).length + (day.apply_bonds || []).length;
    var listN = (day.list_stocks || []).length + (day.list_bonds || []).length;
    if (applyN === 0 && listN === 0) return;

    var isToday = (day.date === todayStr);
    var dateStyle = isToday
      ? 'font-size:15px;font-weight:700;color:#fff;background:#d93025;border-radius:6px;padding:2px 8px;'
      : 'font-size:15px;font-weight:700;color:#1a1a2e;';
    html += '<div class="u-group-head">';
    html += '<span data-style="' + dateStyle + '">' + escapeHtml(day.date) + '</span>';
    if (isToday) html += '<span data-style="font-size:12px;color:#d93025;font-weight:600;">今天</span>';
    html += '<span class="u-fs-12 u-c-muted">' + escapeHtml(day.weekday || '') + '</span>';
    html += '<span data-style="font-size:12px;color:#bbb;">申购 ' + applyN + ' · 上市 ' + listN + '</span>';
    html += '</div>';

    if (applyN > 0) {
      var applyItems = [];
      (day.apply_stocks || []).forEach(function (it) { applyItems.push({ type: '新股', name: it.name, code: it.code, instrument_id: it.instrument_id, listing_date: it.listing_date, is_estimated: it.is_estimated }); });
      (day.apply_bonds || []).forEach(function (it) { applyItems.push({ type: '新债', name: it.name, code: it.code }); });
      html += ipoCalendarRow('申购', applyItems, '#d93025');
    }
    if (listN > 0) {
      var listItems = [];
      (day.list_stocks || []).forEach(function (it) { listItems.push({ type: '新股', name: it.name, code: it.code, instrument_id: it.instrument_id, listing_date: day.date, is_estimated: it.is_estimated }); });
      (day.list_bonds || []).forEach(function (it) { listItems.push({ type: '新债', name: it.name, code: it.code }); });
      html += ipoCalendarRow('上市', listItems, '#137333');
    }
  });
  if (pendingHkStocks.length) {
    html += '<div class="u-group-head">';
    html += '<span data-style="font-size:15px;font-weight:700;color:#a15c00;">官方资料待补</span>';
    html += '<span class="u-fs-12 u-c-muted">' + pendingHkStocks.length + ' 只，暂无可确认日期</span></div>';
    html += ipoCalendarRow('待补', pendingHkStocks.map(function (it) {
      return { type: '新股', name: it.name, code: it.code };
    }), '#a15c00');
  }
  return html;
}

// 本地日期字符串 YYYY-MM-DD（避免 toISOString 的 UTC 偏移）
function _ipoTodayStr() {
  var d = new Date();
  var m = String(d.getMonth() + 1).padStart(2, '0');
  var day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

function ipoCalendarRow(label, items, color) {
  // 每只股票或转债单独一行，避免同一天多只横向挤在一起
  var html = '<div class="ipo-calendar-group" data-style="padding:5px 0 5px 18px;border-left:3px solid #eef1f6;margin-left:4px;font-size:13px;">';
  html += '<div data-style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">';
  html += '<span data-style="display:inline-block;min-width:34px;text-align:center;font-size:11px;color:#fff;background:' + color + ';border-radius:4px;padding:1px 4px;">' + escapeHtml(label) + '</span>';
  html += '<span data-style="color:#666;font-size:12px;">' + items.length + ' 只</span></div>';
  items.forEach(function (it) {
    var rawName = String(it.name || '');
    var calendarName = it.type === '新债'
      ? ipoBondDisplayName(rawName, it.code)
      : (String(it.code || '').toUpperCase().indexOf('.HK') >= 0 && !/[\u3400-\u9fff]/.test(rawName) ? '中文名待补' : (it.name || '-'));
    html += '<div class="ipo-calendar-security" data-style="padding:3px 0 3px 42px;">' + ipoExBadge(it.code) + '<b>' + escapeHtml(calendarName) + '</b> <span class="u-c-muted">' + escapeHtml(it.code || '') + '</span>';
    html += ' <span data-style="color:#bbb;font-size:11px;">' + escapeHtml(it.type) + '</span>';
    if (it.is_estimated) html += ' <span data-style="color:#a15c00;font-size:11px;">预计</span>';
    html += ipoBoardBadge(it.code, it.type);
    html += ' <a href="ipo-report.html?code=' + encodeURIComponent(it.code || '') + '" target="_blank" data-style="color:#1a73e8;text-decoration:none;white-space:nowrap;margin-left:6px;">查看详情</a>';
    if (it.type === '新股' && it.instrument_id) html += ' ' + ipoListingReminderButton(it);
    html += '</div>';
  });
  html += '</div>';
  return html;
}

function ipoRenderHistory(type, rows) {
  if (!rows.length) return '<div class="empty-state">暂无打新历史记录</div>';

  if (type === 'bond') {
    // 集思录式可转债详细列（来源：Tushare cb_issue + cb_basic + cb_rating）
    var headers = [
      '代码', '名称', '方案进展', '进展公告日', '发行规模(亿)', '评级',
      '股东配售率', '配售10张所需股数',
      '网上上限(亿)', '申请户数(万)',
      '预测涨幅%', '上市涨幅%'
    ];
    var r2 = rows.map(function (it) {
      // 进展公告日 = 当前阶段日期（绝不用未来的发行结果公告日）
      var progDate = ipoProgressDate(it);
      // 发行结果公告是否已出：网上上限此时才公布
      var announced = ipoAnnounced(it);
      // 股东配售率(%)：已公告(res_ann_date<=今天)且 shd_ration_size 为真实张数(>100)时显示；
      // 真实值来自巨潮《发行结果公告》回填（placeholder 占位值不显示）
      var shdReal = Number(it.shd_ration_size);
      var shdPct = (announced && isFinite(shdReal) && shdReal > 100) ? ipoShdRatioPct(it) : '-';

      return [
        escapeHtml(it.security_code || ''),
        ipoNameCell(it.security_name, it.security_code),
        ipoCurrentStage(it),                       // 方案进展：当前所处的一个阶段
        progDate,                                  // 进展公告日 = 当前阶段日期
        ipoNumFixed(it.issue_size, 3),             // 发行规模(亿元)，保留3位小数
        it.rating ? escapeHtml(it.rating) : '-',   // 评级（已知则显示，无则 -）
        shdPct,                                   // 股东配售率(%)：= shd_ration_size/(issue_size×1e6)×100
        ipoShdShares(it),                          // 配售10张所需股数 = 1000/每股配售额(元)
        ipoBondField(it, 'onl_size', it.onl_size), // 网上上限(亿)：结果公告后才应出现
        ipoBondField(it, 'onl_pch_num', it.onl_pch_num, function (v) {
          return ipoNumFixed(v, 2) + (ipoExchange(it.security_code) === '深' ? '（估算）' : '');
        }),                                        // 申请户数(万)
        ipoPctCell(it.pred_return),               // 预测涨幅%：模型预测上市涨幅（无预测则显示 -）
        ipoPctCell(it.first_day_return)            // 上市涨幅% = 上市首日收盘 - 100
      ];
    });
    return ipoTable(headers, r2, { scroll: true });
  }

  if (type === 'hk_stock') {
    var hkHeaders = ['代码', '名称', '阶段', '公开发售', '配售结果', '申购期认购倍数（参考）', '申购期预计孖展倍数（每日）', '最终超额认购倍数', '绿鞋判断', '利弗莫尔暗盘涨幅', '富途暗盘涨幅', '上市日', '招股价/最终发行价（港元）', '每手股数', '每手资金（港元）', '申请费用（含佣金及征费，港元）', '预测涨幅', '实际涨幅', '单签收益（港元）', '资料状态'];
    var hkRows = rows.map(function (it) {
      return [
        escapeHtml(it.security_code || ''), ipoHkNameCell(it.security_name_cn || it.security_name, it.security_code),
        ipoHkStageLabel(it.ipo_status, it.offer_phase), ipoHkOfferWindowCell(it), ipoHkAllotmentCell(it),
        ipoHkSubscriptionCell(it), ipoHkLiveOversubscriptionCell(it), ipoHkOversubscriptionCell(it), ipoHkGreenshoeCell(it),
        ipoPctCell(it.livermore_grey_market_change_pct), ipoPctCell(it.futu_grey_market_change_pct),
        ipoHkListingCell(it), ipoHkIssuePriceCell(it),
        ipoPending(it.lot_size_shares, ipoIntegerCell), ipoPending(it.lot_amount_hkd, function (v) { return ipoNumFixed(v, 2); }),
        ipoPending(it.application_fee_hkd, function (v) { return ipoNumFixed(v, 2); }),
        ipoPctCell(it.pred_return), it.first_day_basis === 'intraday' ? ipoPctCell(it.first_day_return) + ipoFirstDayQuoteLabel(it) : ipoPctCell(it.actual_return), ipoFirstDayProfitCell(it, it.lot_profit),
        ipoHkFactStatusCell(it)
      ];
    });
    return ipoTable(hkHeaders, hkRows, { scroll: true });
  }

  // 新股历史（集思录式列）
  var headers = [
    '代码', '名称', '申购日期', '上市日', '上市提醒', '发行价', '发行PE', '行业PE', '行业',
    '发行总数(万股)', '网上发行量(万股)', '顶格申购上限(万股)', '顶格申购需配市值(万)',
    '中签率(万分之)', '募资(亿)', '公开发行市值(亿)', '预测涨幅%', '首日涨幅%', '单签收益(元)'
  ];
  var r3 = rows.map(function (it) {
    // 单签收益 = 500股 × 发行价 × 首日涨幅%
    var profit = null;
    if (it.issue_price && it.ld_close_change != null) {
      profit = Math.round(it.issue_price * it.ld_close_change / 100 * 500 * 100) / 100;
    }
    // total_shares/online_shares 库内为万股；subscribe_upper_limit 库内为顶格申购上限(万股)
    var total10k = (it.total_shares != null && it.total_shares !== 0) ? it.total_shares : null;
    var upperWan = (it.subscribe_upper_limit != null && it.subscribe_upper_limit !== 0) ? it.subscribe_upper_limit : null;
    // 需配市值(万)：仅沪深(沪/深)为市值申购，每1万市值可申1000股 → 顶格(万股) × 10
    // 京(北交所)为资金申购、无持仓市值要求 → 该列不适用，标记为 -
    var mvWan = null;
    if (upperWan != null && ipoExchange(it.security_code) !== '京') {
      mvWan = Math.round(upperWan * 10 * 100) / 100;
    }
    return [
      escapeHtml(it.security_code || ''),
      ipoNameCell(it.security_name, it.security_code),
      ipoPending(it.ipo_date),
      ipoHistoryListingCell(it),
      ipoListingReminderButton(it),
      ipoPending(it.issue_price),
      it.issue_pe != null ? ipoFmt(it.issue_pe) : (it.issue_pe_status === 'loss' ? '亏损' : '待补全'),
      ipoPending(it.industry_pe),
      ipoPending(it.industry),
      ipoPending(total10k),
      ipoPending(it.online_shares),
      ipoPending(upperWan),
      ipoPending(mvWan),
      ipoPending(it.online_lottery_rate, ipoWanfenCell),
      ipoPending(it.fund_raised),
      ipoPending(it.circulation_mv, function (v) { return ipoNumFixed(v, 2); }),
      ipoStockPredictionCell(it),
      ipoFirstDayStatus(it),
      ipoFirstDayProfitCell(it, profit)
    ];
  });
  return ipoTable(headers, r3, { scroll: true });
}

function ipoSwitchHist(type) {
  if (window.SiteTelemetry) window.SiteTelemetry.trackEvent('filter_apply', { page_key: 'ipo.calendar', module: 'ipo', entry: 'history', properties: { filter_name: 'history_' + type } });
  return ipoLoadHistory(type);
}

// View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
function ipoPaintAdviceResult(rep, cal) {
  var adv = document.getElementById('ipo-advice');
  if (adv) adv.innerHTML = ipoRenderAdvice(rep && rep.md, {
    reportDate: rep && rep.report_date,
    summary: rep && rep.summary,
    calendar: cal && cal.calendar
  });
}

function ipoPaintAdviceError() {
  var advError = document.getElementById('ipo-advice');
  if (advError) advError.innerHTML = ipoRenderAdviceStatus('打新建议暂不可用', '日报读取失败，请稍后重试或在后台补跑打新日报。');
}

function ipoPaintCalendarLoading(market) {
  document.querySelectorAll('[data-ipo-market]').forEach(function (b) {
    b.classList.toggle('active', b.getAttribute('data-ipo-market') === market);
  });
  var calendar = document.getElementById('ipo-calendar');
  if (calendar) calendar.innerHTML = '<div class="empty-state">加载中...</div>';
}

function ipoPaintCalendarResult(d) {
  var calendar = document.getElementById('ipo-calendar');
  if (calendar) calendar.innerHTML = ipoRenderCalendar(d.calendar || [], d.pending_hk_stocks || []);
}

function ipoPaintCalendarError(e) {
  var calendar = document.getElementById('ipo-calendar');
  if (calendar) calendar.innerHTML = '<div class="empty-state">加载失败：' + escapeHtml(e.message || String(e)) + '</div>';
}

function ipoPaintHistoryLoading(type, silent) {
  document.querySelectorAll('[data-ipo-hist]').forEach(function (b) {
    b.classList.toggle('active', b.getAttribute('data-ipo-hist') === type);
  });
  var el = document.getElementById('ipo-history');
  var oldScroll = el && el.querySelector('.biz-table-scroll');
  var scrollLeft = oldScroll ? oldScroll.scrollLeft : 0;
  var refreshButton = document.getElementById('ipo-refresh-history');
  if (refreshButton) { refreshButton.hidden = type === 'bond'; refreshButton.disabled = true; }
  if (el && !silent) el.innerHTML = '<div class="empty-state">加载中...</div>';
  return scrollLeft;
}

function ipoJumpHistoryPage(type) {
  var inp = document.getElementById('ipo-history-jump-input');
  if (!inp) return;
  var p = parseInt(inp.value, 10);
  if (isNaN(p)) return;
  var pageSize = Math.max(parseInt(inp.getAttribute('data-ipo-page-size'), 10) || 200, 1);
  var totalPages = Math.max(parseInt(inp.getAttribute('data-ipo-total-pages'), 10) || 1, 1);
  var targetPage = Math.min(Math.max(p, 1), totalPages);
  if (typeof ipoLoadHistoryPage === 'function') {
    ipoLoadHistoryPage(type, (targetPage - 1) * pageSize);
  }
}
window.ipoJumpHistoryPage = ipoJumpHistoryPage;

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !window.__ipoPagerKeyBound) {
  window.__ipoPagerKeyBound = true;
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || !e.target || e.target.id !== 'ipo-history-jump-input') return;
    var type = e.target.getAttribute('data-ipo-jump-type');
    if (type) {
      e.preventDefault();
      ipoJumpHistoryPage(type);
    }
  });
}

function ipoPaintHistoryResult(type, d, pageOffset, pageSize, silent, scrollLeft) {
  var el = document.getElementById('ipo-history');
  if (el) {
    var html = ipoRenderHistory(type, d.rows || []);
    if ((type === 'hk_stock' || type === 'stock') && Number(d.total) > 0) {
      var total = Number(d.total);
      var size = Math.max(Number(pageSize) || 200, 1);
      var totalPages = Math.max(1, Math.ceil(total / size));
      var currentPage = Math.min(totalPages, Math.max(1, Math.floor((Number(pageOffset) || 0) / size) + 1));
      var prevOffset = Math.max(0, (currentPage - 2) * size);
      var nextOffset = Math.min((totalPages - 1) * size, currentPage * size);
      var lastOffset = (totalPages - 1) * size;
      html += '<div class="earnings-pager ipo-history-pagination">' +
        '<button type="button" class="btn btn-sm btn-outline" data-act="ipoLoadHistoryPage" data-arg1="' + escapeHtml(type) + '" data-arg2="0"' + (currentPage <= 1 ? ' disabled' : '') + '>首页</button>' +
        '<button type="button" class="btn btn-sm btn-outline" data-act="ipoLoadHistoryPage" data-arg1="' + escapeHtml(type) + '" data-arg2="' + prevOffset + '"' + (currentPage <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<span class="pager-info">第 ' + currentPage + ' / ' + totalPages + ' 页　共 ' + total + ' 条</span>' +
        '<button type="button" class="btn btn-sm btn-outline" data-act="ipoLoadHistoryPage" data-arg1="' + escapeHtml(type) + '" data-arg2="' + nextOffset + '"' + (currentPage >= totalPages ? ' disabled' : '') + '>下一页</button>' +
        '<button type="button" class="btn btn-sm btn-outline" data-act="ipoLoadHistoryPage" data-arg1="' + escapeHtml(type) + '" data-arg2="' + lastOffset + '"' + (currentPage >= totalPages ? ' disabled' : '') + '>尾页</button>' +
        '<span class="pager-jump">跳至 <input type="number" id="ipo-history-jump-input" data-ipo-jump-type="' + escapeHtml(type) + '" data-ipo-page-size="' + size + '" data-ipo-total-pages="' + totalPages + '" min="1" max="' + totalPages + '" value="' + currentPage + '"> 页 ' +
        '<button type="button" class="btn btn-sm btn-outline" data-act="ipoJumpHistoryPage" data-arg1="' + escapeHtml(type) + '">跳转</button></span>' +
        '</div>';
    }
    el.innerHTML = html;
    if (window.BusinessTable) window.BusinessTable.attach(el, { page: '#main-ipo', top: '.nav' });
    var newScroll = el.querySelector('.biz-table-scroll');
    if (silent && newScroll) newScroll.scrollLeft = scrollLeft;
  }
}

function ipoPaintHistoryError(e, silent) {
  var el = document.getElementById('ipo-history');
  if (el && !silent) el.innerHTML = '<div class="empty-state">加载失败：' + escapeHtml(e.message || String(e)) + '</div>';
}

function ipoPaintHistoryDone() {
  var refreshButton = document.getElementById('ipo-refresh-history');
  if (refreshButton) refreshButton.disabled = false;
}
